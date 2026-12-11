package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"steward/internal/auth"
)

func TestBootstrapAdminRejectsInvalidSetup(t *testing.T) {
	for _, test := range []struct {
		name, email, legacy, want string
	}{
		{"missing email", "", "", "STEWARD_ADMIN_EMAIL"},
		{"blank email", "  ", "", "STEWARD_ADMIN_EMAIL"},
		{"invalid email", "invalid", "", "有效的姓名和邮箱"},
		{"legacy accounts", "admin@example.test", "accounts.json", "migrate"},
		{"legacy catalog", "admin@example.test", "catalog.json", "migrate"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("STEWARD_ADMIN_EMAIL", test.email)
			data := t.TempDir()
			users, err := auth.Open(data, false)
			if err != nil {
				t.Fatal(err)
			}
			if test.legacy != "" {
				if err := os.WriteFile(filepath.Join(data, test.legacy), []byte("{}"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			var output bytes.Buffer
			err = bootstrapAdmin(users, data, &output)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("expected %q, got %v", test.want, err)
			}
			if output.Len() != 0 || len(users.Users()) != 0 {
				t.Fatal("failed bootstrap emitted credentials or created an account")
			}
		})
	}
}

func TestLocalRequestBoundary(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	app := acceptHosts(next, "", nil)
	for _, test := range []struct {
		host, origin string
		status       int
	}{
		{"127.0.0.1:8080", "http://127.0.0.1:8080", 204},
		{"localhost:5173", "http://localhost:5173", 204},
		{"[::1]:8080", "", 204},
		{"outside.example", "", 403},
		{"localhost:8080", "http://evil.example", 403},
	} {
		r := httptest.NewRequest("POST", "/", nil)
		r.Host = test.host
		if test.origin != "" {
			r.Header.Set("Origin", test.origin)
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Fatalf("host=%s origin=%s: got %d want %d", test.host, test.origin, w.Code, test.status)
		}
	}
	for _, addr := range []string{"0.0.0.0:8080", ":8080", "outside.example:8080", "[::]:8080"} {
		if _, err := listenAddress(addr, false); err == nil {
			t.Errorf("accepted listener %q", addr)
		}
	}
	host, err := proxyHost("https://storage.example:8443")
	if err != nil {
		t.Fatal(err)
	}
	for requestHost, status := range map[string]int{"storage.example:8443": 204, "storage.example": 403, "unconfigured.example:8443": 403} {
		req := httptest.NewRequest("PUT", "/s3/bucket/key", nil)
		req.Host = requestHost
		w := httptest.NewRecorder()
		acceptHosts(next, host, nil).ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("proxy host %s: got %d want %d", requestHost, w.Code, status)
		}
	}
}

func TestContainerRequestBoundary(t *testing.T) {
	if addr, err := listenAddress("0.0.0.0:8080", true); err != nil || addr != "0.0.0.0:8080" {
		t.Fatalf("container listener = %q, %v", addr, err)
	}
	if _, err := listenAddress(":8080", true); err == nil {
		t.Fatal("accepted ambiguous container listener")
	}

	const publicHost = "storage.example:8443"
	const client = "198.51.100.4"
	for _, tt := range []struct {
		host, peer, want string
	}{
		{publicHost, "172.20.0.1:3000", client + ":0"},
		{publicHost, "172.20.0.3:3000", "172.20.0.3:3000"},
		{publicHost, "127.0.0.1:3000", client + ":0"},
		{"localhost:8080", "172.20.0.1:3000", "172.20.0.1:3000"},
	} {
		next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.RemoteAddr != tt.want {
				t.Errorf("host %s, peer %s: remote addr %q, want %q", tt.host, tt.peer, r.RemoteAddr, tt.want)
			}
			w.WriteHeader(http.StatusNoContent)
		})
		r := httptest.NewRequest(http.MethodGet, "http://"+tt.host+"/live", nil)
		r.RemoteAddr = tt.peer
		r.Header.Set("X-Real-IP", client)
		w := httptest.NewRecorder()
		acceptHosts(next, publicHost, net.ParseIP("172.20.0.1")).ServeHTTP(w, r)
		if w.Code != http.StatusNoContent {
			t.Errorf("host %s, peer %s: status %d", tt.host, tt.peer, w.Code)
		}
	}
}

func TestInitLockAndStaticFiles(t *testing.T) {
	parent := t.TempDir()
	data := filepath.Join(parent, "data")
	lock, err := lockDataDir(data)
	if err != nil {
		t.Fatal(err)
	}
	if another, err := lockDataDir(data); err == nil {
		another.Close()
		t.Fatal("second lock succeeded")
	}
	lock.Close()
	t.Setenv("STEWARD_DATABASE_URL", "")
	if err := run(context.Background(), []string{"init", "-data", data, "-email", "test@example.test"}, strings.NewReader(""), io.Discard, io.Discard); err == nil || !strings.Contains(err.Error(), "STEWARD_DATABASE_URL") {
		t.Fatal("missing PostgreSQL configuration should fail", err)
	}
	if err := os.WriteFile(filepath.Join(data, "accounts.json"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	build := filepath.Join(parent, "build")
	if err := os.MkdirAll(filepath.Join(build, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(build, "index.html"), []byte("<p>test</p>"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(build, "assets", "app.js"), []byte("let a = 1"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(data, "accounts.json"), filepath.Join(build, "assets", "private")); err != nil {
		t.Fatal(err)
	}
	if _, err := openBuild(parent, data); err == nil {
		t.Fatal("accepted overlap")
	}
	root, err := openBuild(build, data)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const token = "0123456789abcdef0123456789abcdef"
	loginPath, err := configuredLoginPath(token)
	if err != nil || loginPath != "/login/"+token {
		t.Fatalf("configured login path = %q, %v", loginPath, err)
	}
	mux := http.NewServeMux()
	mux.Handle("/", frontend(root, loginPath))
	handler := acceptHosts(mux, "", nil)
	for _, test := range []struct {
		method string
		path   string
		status int
	}{
		{http.MethodGet, "/", 200},
		{http.MethodGet, "/demo", 200},
		{http.MethodGet, "/demo/", 200},
		{http.MethodGet, "/demo/admin/overview", 200},
		{http.MethodGet, "/live", 200},
		{http.MethodGet, "/live/keys", 200},
		{http.MethodGet, "/assets/app.js", 200},
		{http.MethodGet, loginPath, 200},
		{http.MethodHead, loginPath, 200},
		{http.MethodPost, loginPath, 404},
		{http.MethodGet, "/login", 404},
		{http.MethodGet, "/login/00000000000000000000000000000000", 404},
		{http.MethodGet, loginPath + "/", 404},
		{http.MethodGet, loginPath + "/child", 404},
		{http.MethodGet, "/login/%30" + token[1:], 404},
		{http.MethodGet, "/login%2F" + token, 404},
		{http.MethodGet, "/admin/overview", 404},
		{http.MethodGet, "/index.html", 404},
		{http.MethodGet, "/api/missing", 404},
		{http.MethodGet, "/accounts.json", 404},
		{http.MethodGet, "/assets/private", 404},
		{http.MethodGet, "/assets/", 404},
	} {
		r := httptest.NewRequest(test.method, "http://localhost"+test.path, nil)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Errorf("%s %s: got %d want %d", test.method, test.path, w.Code, test.status)
		}
		if test.path == loginPath && test.status == 200 {
			if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("X-Robots-Tag") != "noindex" {
				t.Errorf("login response headers = %v", w.Header())
			}
		}
		if strings.Contains(w.Body.String(), token) {
			t.Errorf("%s %s exposed the configured token in the response", test.method, test.path)
		}
	}
	w := httptest.NewRecorder()
	frontend(root, "").ServeHTTP(w, httptest.NewRequest(http.MethodGet, loginPath, nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("login with no configured token: got %d want 404", w.Code)
	}
}

func TestConfiguredLoginPath(t *testing.T) {
	if path, err := configuredLoginPath(""); path != "" || err != nil {
		t.Fatalf("disabled login path = %q, %v", path, err)
	}
	for _, invalid := range []string{"short-token", "0123456789ABCDEF0123456789ABCDEF", strings.Repeat("a", 32) + "\n"} {
		if _, err := configuredLoginPath(invalid); err == nil || strings.Contains(err.Error(), invalid) {
			t.Error("invalid login token should produce an error without printing its value")
		}
	}
}
