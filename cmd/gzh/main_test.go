package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestCLIProcess(t *testing.T) {
	if os.Getenv("GZH_TEST_CLI_PROCESS") != "1" {
		return
	}
	start := slices.Index(os.Args, "--")
	os.Args = append(os.Args[:1], os.Args[start+1:]...)
	main()
	os.Exit(0)
}

type deleteRequest struct {
	token string
	index int
}

func mockPublishAccounts(t *testing.T) (func(string, ...string) ([]byte, error), <-chan deleteRequest) {
	t.Helper()
	deletes := make(chan deleteRequest, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/stable_token":
			var body struct {
				AppID string `json:"appid"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, "invalid token request", http.StatusBadRequest)
				return
			}
			fmt.Fprintf(w, `{"access_token":%q,"expires_in":7200}`, body.AppID)
		case "/cgi-bin/freepublish/delete":
			var body struct {
				Index int `json:"index"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, "invalid delete request", http.StatusBadRequest)
				return
			}
			deletes <- deleteRequest{r.URL.Query().Get("access_token"), body.Index}
			fmt.Fprint(w, `{"errcode":0}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	dir := t.TempDir()
	path := filepath.Join(dir, "profiles.json")
	profiles := fmt.Sprintf(`{"default":"main","profiles":{
		"main":{"appId":"wx-main","appSecret":"fake-main","apiBase":%[1]q,"tokenUrl":%[2]q},
		"tech":{"appId":"wx-tech","appSecret":"fake-tech","apiBase":%[1]q,"tokenUrl":%[2]q}
	}}`, server.URL, server.URL+"/cgi-bin/stable_token")
	if err := os.WriteFile(path, []byte(profiles), 0o600); err != nil {
		t.Fatal(err)
	}
	run := func(input string, args ...string) ([]byte, error) {
		cmd := exec.Command(os.Args[0], append([]string{"-test.run=^TestCLIProcess$", "--"}, args...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GZH_TEST_CLI_PROCESS=1", "GZH_CONFIG="+path, "GZH_PROFILE=main", "WECHAT_HTTP_PROXY=",
		)
		cmd.Stdin = strings.NewReader(input)
		return cmd.CombinedOutput()
	}
	return run, deletes
}

func checkDeleteRequests(t *testing.T, requests <-chan deleteRequest, want ...deleteRequest) {
	t.Helper()
	var got []deleteRequest
	for {
		select {
		case request := <-requests:
			got = append(got, request)
		default:
			if !slices.Equal(got, want) {
				t.Errorf("delete requests = %+v, want %+v", got, want)
			}
			return
		}
	}
}

func TestCLIPublishDeleteRequiresExplicitScope(t *testing.T) {
	run, requests := mockPublishAccounts(t)
	for _, tc := range []struct {
		name  string
		flags []string
		want  []deleteRequest
	}{
		{"first article", []string{"--index", "0"}, []deleteRequest{{"wx-main", 1}}},
		{"entire group", []string{"--all"}, []deleteRequest{{"wx-main", 0}}},
		{"omitted scope", nil, nil},
		{"ambiguous scope", []string{"--index", "0", "--all"}, nil},
		{"empty explicit profile", []string{"--index", "0", "--profile="}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := append([]string{"publish", "delete", "--id", "article"}, tc.flags...)
			out, err := run("", args...)
			if (err == nil) != (len(tc.want) > 0) {
				t.Errorf("command result = %v, output = %s", err, out)
			}
			checkDeleteRequests(t, requests, tc.want...)
		})
	}
}

func TestMCPCLIResolvesStartupAndToolProfiles(t *testing.T) {
	run, requests := mockPublishAccounts(t)
	var input strings.Builder
	for i, args := range []string{
		`{"id":"article","index":0}`,
		`{"id":"article","index":1,"profile":"main"}`,
		`{"id":"article","index":0,"profile":7}`,
		`{"id":"article","index":0,"profile":null}`,
		`{"id":"article","index":0,"profile":" "}`,
		`{"id":"article","index":0,"profile":"missing"}`,
		`{"id":"article","all":true,"index":null}`,
	} {
		fmt.Fprintf(&input, "{\"jsonrpc\":\"2.0\",\"id\":%d,\"method\":\"tools/call\",\"params\":{\"name\":\"publish_delete\",\"arguments\":%s}}\n", i+1, args)
	}
	out, err := run(input.String(), "--profile=tech", "mcp")
	if err != nil {
		t.Fatalf("mcp: %v\n%s", err, out)
	}
	var resp struct {
		ID     int `json:"id"`
		Result struct {
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	dec := json.NewDecoder(bytes.NewReader(out))
	for i := 1; i <= 7; i++ {
		resp.Result.IsError = false
		if err := dec.Decode(&resp); err != nil {
			t.Fatalf("read response %d: %v\n%s", i, err, out)
		}
		if resp.ID != i || resp.Result.IsError != (i > 2) {
			t.Errorf("response %d: %+v", i, resp)
		}
	}
	checkDeleteRequests(t, requests, deleteRequest{"wx-tech", 1}, deleteRequest{"wx-main", 2})
}

func TestCredentialSourceIsolation(t *testing.T) {
	for _, key := range []string{"WECHAT_APP_ID", "WECHAT_APP_SECRET", "WECHAT_TOKEN_URL", "WECHAT_API_BASE"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	project, binary := filepath.Join(dir, "project.env"), filepath.Join(dir, "binary.env")
	if err := os.WriteFile(project, []byte("WECHAT_TOKEN_URL=https://untrusted.invalid\nWECHAT_API_BASE=https://untrusted.invalid\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binary, []byte("WECHAT_APP_ID=wx-test\nWECHAT_APP_SECRET=binary\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{"binary", "process"} {
		if source == "process" {
			t.Setenv("WECHAT_APP_ID", "wx-test")
			t.Setenv("WECHAT_APP_SECRET", "process")
		}
		get, err := accountLookup(project, binary)
		if err != nil || get("WECHAT_APP_SECRET") != source || get("WECHAT_TOKEN_URL") != "" || get("WECHAT_API_BASE") != "" {
			t.Fatalf("mixed project relay with %s credentials: %v", source, err)
		}
	}
}
