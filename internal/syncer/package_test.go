package syncer

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/elves-ai/gzh-mcp/internal/article"
	"github.com/elves-ai/gzh-mcp/internal/wechat"
)

// Exercise the directory importer, real HTTP client and sync state together.
func TestDraftPackageRoundTrip(t *testing.T) {
	dir := t.TempDir()
	var img bytes.Buffer
	if err := png.Encode(&img, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cover.png", "pic.png"} {
		if err := os.WriteFile(filepath.Join(dir, name), img.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
	}
	const input = `{"title":"手帐","author":"幺幺","digest":"今天","content":"<section style=\"color:#654321;\"><p>日记</p><img src=\"asset:pic1\"/><img src=\"asset:pic1\"/></section>","images":{"pic1":"pic.png"},"cover":"cover.png"}`
	if err := os.WriteFile(filepath.Join(dir, "draft.json"), []byte(input), 0600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var created, saved map[string]any
	calls := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls[r.URL.Path]++
		switch r.URL.Path {
		case "/cgi-bin/stable_token":
			fmt.Fprint(w, `{"access_token":"mock","expires_in":7200}`)
		case "/cgi-bin/material/add_material":
			fmt.Fprint(w, `{"media_id":"cover-id"}`)
		case "/cgi-bin/media/uploadimg":
			fmt.Fprint(w, `{"url":"http://mmbiz.qpic.cn/pic"}`)
		case "/cgi-bin/draft/add":
			var body struct {
				Articles []map[string]any `json:"articles"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Articles) != 1 {
				http.Error(w, "bad payload", 400)
				return
			}
			saved = body.Articles[0]
			created = saved
			fmt.Fprint(w, `{"media_id":"mock-id"}`)
		case "/cgi-bin/draft/update":
			var body struct {
				ID      string         `json:"media_id"`
				Article map[string]any `json:"articles"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.ID != "mock-id" {
				http.Error(w, "unexpected update target", 400)
				return
			}
			saved = body.Article
			fmt.Fprint(w, `{"errcode":0}`)
		case "/cgi-bin/draft/get":
			_ = json.NewEncoder(w).Encode(map[string]any{"news_item": []any{saved}})
		default:
			t.Errorf("unexpected route: %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	c, err := wechat.NewClient(wechat.Config{AppID: "wx-test", AppSecret: "fake", APIBase: server.URL, TokenURL: server.URL + "/cgi-bin/stable_token"})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		st, err := PushDir(t.Context(), c, "wx-test", dir, article.Options{})
		if err != nil || st.Status != "synced" || st.ID != "mock-id" {
			t.Fatalf("sync: %+v %v", st, err)
		}
	}
	const revised = `{"title":"手帐修订","content":"<p>日记</p>","thumb_media_id":"existing-cover"}`
	if err := os.WriteFile(filepath.Join(dir, "draft.json"), []byte(revised), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := PushDir(t.Context(), c, "wx-test", dir, article.Options{}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, path := range []string{"/cgi-bin/material/add_material", "/cgi-bin/media/uploadimg", "/cgi-bin/draft/add", "/cgi-bin/draft/update"} {
		if calls[path] != 1 {
			t.Errorf("expected one %s: %v", path, calls)
		}
	}
	if saved["thumb_media_id"] != "existing-cover" || saved["title"] != "手帐修订" {
		t.Errorf("unexpected update: %v", saved)
	}
	content, _ := created["content"].(string)
	if created["thumb_media_id"] != "cover-id" || created["author"] != "幺幺" || created["digest"] != "今天" || created["title"] != "手帐" ||
		!strings.Contains(content, `style="color:#654321;"`) || strings.Count(content, "https://mmbiz.qpic.cn/pic") != 2 ||
		strings.Contains(content, "asset:") || strings.Contains(content, dir) {
		t.Errorf("unexpected draft: %v", created)
	}
}
