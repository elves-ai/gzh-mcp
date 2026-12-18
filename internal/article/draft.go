package article

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/PuerkitoBio/goquery"
	xhtml "golang.org/x/net/html"
)

var draftID = regexp.MustCompile(`^[\w-]+$`)
var draftSrc = regexp.MustCompile(`(?i)[\s/]src\s*=`)

// ReadDraft loads a wechat-official-account package offline. Unlike template
// imports, content is already the complete article, including the outer style.
func ReadDraft(path string, opts Options) (*Bundle, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(abs)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1_000_000 {
		return nil, fmt.Errorf("draft.json 必须是 1 MB 以内的普通文件")
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	var p struct {
		Title, Author, Digest, Content, Cover string
		ThumbMediaID                          string `json:"thumb_media_id"`
		Images                                map[string]string
	}
	p.Images = make(map[string]string)
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		return nil, fmt.Errorf("解析 draft.json：%w", err)
	}
	if !utf8.Valid(raw) || dec.Decode(new(any)) != io.EOF || p.Images == nil {
		return nil, fmt.Errorf("draft.json 格式错误")
	}
	b := &Bundle{
		AssetsRoot: dir,
		Title:      firstNonEmpty(opts.Title, p.Title),
		Author:     firstNonEmpty(opts.Author, p.Author),
		Digest:     firstNonEmpty(opts.Digest, p.Digest),
	}
	if b.Title == "" || utf8.RuneCountInString(b.Title) > 32 || utf8.RuneCountInString(b.Author) > 16 || utf8.RuneCountInString(b.Digest) > 120 {
		return nil, fmt.Errorf("draft.json 需标题，标题/作者/摘要上限为 32/16/120 字")
	}
	if (p.Cover == "") == (p.ThumbMediaID == "") || (p.ThumbMediaID != "" && !draftID.MatchString(p.ThumbMediaID)) {
		return nil, fmt.Errorf("draft.json 需提供 cover 或 thumb_media_id，二者只能选一")
	}
	if cover := firstNonEmpty(opts.CoverPath, p.Cover); cover != "" {
		b.CoverPath, err = draftImage(dir, cover, 10_000_000)
		if err != nil {
			return nil, err
		}
	} else if p.ThumbMediaID != "" {
		b.ThumbMediaID = p.ThumbMediaID
	} else {
		return nil, fmt.Errorf("draft.json 封面不能为空")
	}
	b.HTML, err = draftHTML(dir, p.Content, p.Images)
	if err != nil {
		return nil, err
	}
	return b, nil
}

func draftImage(dir, name string, limit int64) (string, error) {
	if !filepath.IsLocal(name) || strings.ContainsAny(name, `/\:`) {
		return "", fmt.Errorf("草稿图片只允许同目录文件名：%q", name)
	}
	path := filepath.Join(dir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() >= limit {
		return "", fmt.Errorf("图片 %q 必须是小于 %d 字节的普通文件", name, limit)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	_, format, err := image.DecodeConfig(f)
	ext := strings.ToLower(filepath.Ext(name))
	if err != nil || !(format == "png" && ext == ".png" || format == "jpeg" && (ext == ".jpg" || ext == ".jpeg")) {
		return "", fmt.Errorf("图片 %q 需为扩展名匹配的 PNG/JPEG", name)
	}
	return path, nil
}

func draftHTML(dir, content string, images map[string]string) (string, error) {
	if utf8.RuneCountInString(content) >= 20_000 || strings.Contains(content, "〔插图") {
		return "", fmt.Errorf("草稿正文超限或包含未替换的插图占位")
	}
	// Even Token() discards duplicate attributes. Inspect Raw before parsing.
	z := xhtml.NewTokenizer(strings.NewReader(content))
	for tt := z.Next(); tt != xhtml.ErrorToken; tt = z.Next() {
		if tt != xhtml.StartTagToken && tt != xhtml.SelfClosingTagToken {
			continue
		}
		raw := string(z.Raw())
		token := z.Token()
		if token.Data == "img" && len(draftSrc.FindAllStringIndex(raw, 2)) != 1 {
			return "", fmt.Errorf("正文图片须有且仅有一个 src")
		}
		for _, a := range token.Attr {
			if strings.HasPrefix(a.Key, "on") || a.Key == "style" && reDangerousCSS.MatchString(a.Val) || a.Key == "href" && !reHTTPURL.MatchString(a.Val) {
				return "", fmt.Errorf("草稿正文包含不安全的属性：%s", a.Key)
			}
		}
	}
	if z.Err() != io.EOF {
		return "", z.Err()
	}
	doc, err := goquery.NewDocumentFromReader(strings.NewReader("<body>" + content + "</body>"))
	if err != nil {
		return "", err
	}
	body := doc.Find("body")
	if body.Find(unsafeElements+", [data-src], [srcset], [src]:not(img), [background], [poster]").Length() != 0 {
		return "", fmt.Errorf("草稿正文包含不支持的标签或图片属性")
	}
	resolved := make(map[string]string)
	for _, node := range body.Find("img").Nodes {
		img := doc.FindNodes(node)
		src, _ := img.Attr("src")
		id, ok := strings.CutPrefix(src, "asset:")
		if !ok || !draftID.MatchString(id) || images[id] == "" {
			return "", fmt.Errorf("草稿正文图片缺少合法的 images 映射：%q", id)
		}
		if resolved[id] == "" {
			resolved[id], err = draftImage(dir, images[id], 1_000_000)
			if err != nil {
				return "", err
			}
		}
		img.SetAttr("src", resolved[id])
	}
	if len(resolved) != len(images) || len(resolved) == 0 && strings.TrimSpace(body.Text()) == "" {
		return "", fmt.Errorf("草稿正文为空或 images 含未引用的附件")
	}
	sanitize(body)
	return body.Html()
}
