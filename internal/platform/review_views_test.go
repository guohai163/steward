package platform_test

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/platform"
)

type modelTransport func(*http.Request) (*http.Response, error)

func (f modelTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestReviewViewsAndRevocation(t *testing.T) {
	dir := t.TempDir()
	users, err := auth.Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(dir, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { blobs.Close() })
	server, err := platform.Open(dir, users, blobs, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	password := "Z9!g" + strings.Repeat("d", 28)
	root, err := users.Bootstrap("Root", "root@example.test", password, "")
	if err != nil {
		t.Fatal(err)
	}
	admin := login(t, handler, root, password, time.Now())
	enroll := decode[auth.Enrollment](t, admin.json(t, "POST", "/users", map[string]string{"name": "Owner", "email": "owner@example.test", "password": password}))
	owner := login(t, handler, enroll, password, time.Now())
	type identifier struct{ ID string }
	bucket := decode[identifier](t, admin.json(t, "POST", "/buckets", map[string]any{"name": "review-bucket", "quota": 4096}))
	bucketPath := "/buckets/" + bucket.ID
	setGrant := func(t *testing.T, mode string) {
		t.Helper()
		accepted(t, admin.json(t, "PUT", bucketPath+"/grants", map[string]string{"userId": enroll.User.ID, "mode": mode}))
	}
	setGrant(t, "readwrite")
	model := decode[identifier](t, admin.json(t, "POST", "/models", map[string]any{"name": "Review test", "kind": "moderation", "endpoint": "https://review.example.test/model", "model": "test-moderation", "enabled": true}))
	prompt := decode[identifier](t, admin.json(t, "POST", "/prompts", map[string]any{"name": "Test policy", "modelId": model.ID, "modelKind": "moderation", "prompt": "Review this sample", "keywords": []string{"fixture-block"}, "enabled": true}))
	issue := func(t *testing.T, ai bool) string {
		t.Helper()
		in := map[string]any{"bucketId": bucket.ID, "mode": "readwrite", "protocol": "post", "note": "fixture", "expiresAt": time.Now().Add(time.Hour)}
		if ai {
			in["inspection"] = "ai"
			in["promptIds"] = []string{prompt.ID}
		} else {
			in["ruleIds"] = []string{"header-png"}
		}
		out := decode[struct{ Key identifier }](t, owner.json(t, "POST", "/keys", in))
		return out.Key.ID
	}
	files := func(t *testing.T, query string) []platform.File {
		t.Helper()
		return decode[struct{ Files []platform.File }](t, owner.json(t, "GET", bucketPath+"/files"+query, nil)).Files
	}
	missing := func(t *testing.T, path string, body []byte) {
		t.Helper()
		if res := owner.json(t, "GET", bucketPath+"/download?path="+path, nil); res.Code != http.StatusNotFound {
			t.Fatalf("unreleased object download status %d", res.Code)
		}
		f, err := blobs.Open(fmt.Sprintf("%x", sha256.Sum256(body)))
		if err == nil {
			f.Close()
			t.Fatal("unreleased bytes found in published store")
		}
		if !errors.Is(err, fs.ErrNotExist) {
			t.Fatal(err)
		}
	}
	for _, scenario := range []string{"revoke-key", "downgrade-grant"} {
		t.Run(scenario, func(t *testing.T) {
			setGrant(t, "readwrite")
			key := issue(t, true)
			body := []byte("ordinary text for " + scenario)
			path := "checks/" + scenario + ".txt"
			token := owner.ticket(t, key, path, "upload")
			entered, release := make(chan struct{}), make(chan struct{})
			var unblock sync.Once
			resume := func() { unblock.Do(func() { close(release) }) }
			original := http.DefaultTransport
			http.DefaultTransport = modelTransport(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "review.example.test" {
					return nil, fmt.Errorf("unexpected model host %q", r.URL.Host)
				}
				close(entered)
				select {
				case <-release:
				case <-r.Context().Done():
					return nil, r.Context().Err()
				}
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"results":[{"flagged":false}]}`))}, nil
			})
			var upload *httptest.ResponseRecorder
			done := make(chan struct{})
			go func() { defer close(done); upload = transfer(handler, token, body) }()
			defer func() { resume(); <-done; http.DefaultTransport = original }()
			select {
			case <-entered:
			case <-done:
				t.Fatalf("upload finished before model verdict: %d %s", upload.Code, upload.Body)
			case <-time.After(3 * time.Second):
				t.Fatal("did not enter model inspection")
			}
			pending := files(t, "?inspection=pending&prefix=checks")
			if len(pending) != 1 || pending[0].Path != path || pending[0].Inspection != "pending" {
				t.Fatalf("pending review not visible: %+v", pending)
			}
			if len(files(t, "")) != 0 {
				t.Fatal("default listing exposed an unreleased upload")
			}
			missing(t, path, body)
			if scenario == "revoke-key" {
				accepted(t, owner.json(t, "DELETE", "/keys/"+key, nil))
			} else {
				setGrant(t, "read")
			}
			resume()
			<-done
			if upload.Code != http.StatusForbidden {
				t.Fatalf("upload after withdrawal: %d %s", upload.Code, upload.Body)
			}
			missing(t, path, body)
			if len(files(t, "?inspection=pending")) != 0 || len(files(t, "")) != 0 {
				t.Fatal("aborted upload remains in catalog")
			}
		})
	}
	t.Run("owner-check-and-blocked-review", func(t *testing.T) {
		setGrant(t, "readwrite")
		key := issue(t, false)
		probe := map[string]string{"protocol": "post", "operation": "upload", "path": "checks/probe.png", "headerHex": "89504E470D0A1A0A"}
		checkPath := "/keys/" + key + "/check"
		if res := admin.json(t, "POST", checkPath, probe); res.Code != http.StatusNotFound {
			t.Fatal("non-owner checked another user's key", res.Code)
		}
		if out := decode[struct{ Result string }](t, owner.json(t, "POST", checkPath, probe)); out.Result != "success" {
			t.Fatal(out)
		}
		probe["headerHex"] = "0000"
		if out := decode[struct{ Result string }](t, owner.json(t, "POST", checkPath, probe)); out.Result != "blocked" {
			t.Fatal(out)
		}
		history := decode[struct{ Events []platform.Event }](t, owner.json(t, "GET", "/audits?keyId="+key, nil))
		seen := map[string]int{}
		for _, ev := range history.Events {
			if ev.Action == "key.check.upload" {
				if ev.KeyID != key || ev.Actor != enroll.User.ID || ev.Target != probe["path"] {
					t.Fatal("check event lost attribution")
				}
				seen[ev.Result]++
			}
		}
		if seen["success"] != 1 || seen["blocked"] != 1 {
			t.Fatalf("missing key check history: %v", seen)
		}
		path := "checks/blocked.png"
		body := []byte("not a PNG")
		if res := transfer(handler, owner.ticket(t, key, path, "upload"), body); res.Code != http.StatusUnprocessableEntity {
			t.Fatalf("head validation: %d", res.Code)
		}
		blocked := files(t, "?tree=1&prefix=checks&inspection=blocked")
		if len(blocked) != 1 || blocked[0].Path != path || blocked[0].Inspection != "blocked" {
			t.Fatalf("blocked filter: %+v", blocked)
		}
		if len(files(t, "")) != 0 {
			t.Fatal("blocked sample in downloadable list")
		}
		missing(t, path, body)
	})
}
