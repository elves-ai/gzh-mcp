package article

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func draftFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	var data bytes.Buffer
	if err := png.Encode(&data, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pic.png"), data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestReadDraftDir(t *testing.T) {
	dir := draftFixture(t)
	path := filepath.Join(dir, "draft.json")
	raw := `{"title":"日记","digest":"摘要","author":"幺幺","content":"<article style=\"padding:4px\"><h1>日记</h1><img src=\"asset:a\" style=\"width:100%\"><img src=\"asset:a\"></article>","images":{"a":"pic.png"},"cover":"pic.png"}`
	if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	b, err := ReadDir(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	a := b.ToWeChat()
	if a.Title != "日记" || a.Digest != "摘要" || a.Author != "幺幺" || !filepath.IsAbs(a.AssetsRoot) || a.CoverPath != filepath.Join(a.AssetsRoot, "pic.png") || strings.Count(a.HTML, a.CoverPath) != 2 || !strings.Contains(a.HTML, `<article style="padding:4px"><h1>日记</h1>`) || !strings.Contains(a.HTML, `style="width:100%"`) {
		t.Fatalf("unexpected article: %+v", a)
	}
	if err := os.WriteFile(path, []byte(`{"title":"标题","content":"正文","thumb_media_id":"perm_1-a"}`), 0600); err != nil {
		t.Fatal(err)
	}
	b, err = ReadDir(dir, Options{Author: "作者"})
	if err != nil || b.ToWeChat().ThumbMediaID != "perm_1-a" || b.Author != "作者" || b.CoverPath != "" {
		t.Fatalf("%+v %v", b, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "article.html"), []byte("<h1>标题</h1><p>正文</p>"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDir(dir, Options{}); err == nil {
		t.Fatal("accepted ambiguous package")
	}
}

func TestRejectInvalidDraft(t *testing.T) {
	dir := draftFixture(t)
	for name, changes := range map[string]map[string]any{
		"missing cover": {"cover": ""}, "two covers": {"thumb_media_id": "id"}, "invalid id": {"cover": "", "thumb_media_id": "a/b"},
		"title": {"title": strings.Repeat("文", 33)}, "author": {"author": strings.Repeat("文", 17)}, "digest": {"digest": strings.Repeat("文", 121)},
		"missing image": {"images": map[string]string{}}, "extra image": {"content": "正文"}, "traversal": {"cover": "../pic.png"},
		"absolute": {"cover": filepath.Join(dir, "pic.png")}, "windows path": {"images": map[string]string{"a": `..\pic.png`}},
		"duplicate src": {"content": `<img src="asset:a" src="asset:a">`}, "data-src": {"content": `<img src="asset:a" data-src="x">`},
		"remote": {"content": `<img src="https://example.org/x.png">`}, "event": {"content": `<img src="asset:a" onload="alert(1)">`},
		"script": {"content": `<img src="asset:a"><script>x</script>`}, "long": {"content": strings.Repeat("文", 20000), "images": map[string]string{}},
	} {
		t.Run(name, func(t *testing.T) {
			m := map[string]any{"title": "标题", "content": `<img src="asset:a">`, "images": map[string]string{"a": "pic.png"}, "cover": "pic.png"}
			for k, v := range changes {
				m[k] = v
			}
			data, err := json.Marshal(m)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "draft.json"), data, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadDir(dir, Options{}); err == nil {
				t.Fatal("accepted invalid package")
			}
		})
	}
}

func TestDraftImageLimits(t *testing.T) {
	dir := draftFixture(t)
	path := filepath.Join(dir, "pic.png")
	for _, limit := range []int64{1_000_000, 10_000_000} {
		if err := os.Truncate(path, limit); err != nil {
			t.Fatal(err)
		}
		if _, err := draftImage(dir, "pic.png", limit); err == nil {
			t.Fatal("accepted oversize image")
		}
	}
	if err := os.WriteFile(path, []byte("not png"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := draftImage(dir, "pic.png", 1_000_000); err == nil {
		t.Fatal("accepted non-image")
	}
	if err := os.Symlink(filepath.Join(draftFixture(t), "pic.png"), filepath.Join(dir, "link.png")); err != nil {
		t.Skip(err)
	}
	if _, err := draftImage(dir, "link.png", 1_000_000); err == nil {
		t.Fatal("accepted symlink")
	}
}
