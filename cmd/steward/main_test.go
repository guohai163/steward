package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalRequestBoundary(t *testing.T) {
	app := localRequests(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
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
		if _, err := listenAddress(addr); err == nil {
			t.Errorf("accepted listener %q", addr)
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
	t.Setenv("STEWARD_ADMIN_PASSWORD", "")
	t.Setenv("STEWARD_ADMIN_TOTP_SECRET", "")
	args := []string{"init", "-data", data, "-email", "test@example.test"}
	var out bytes.Buffer
	pass := "A!1a" + strings.Repeat("x", 28)
	if err := run(context.Background(), args, strings.NewReader(pass+"\n"), &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Base32") || strings.Contains(out.String(), pass) {
		t.Fatal("unexpected enrollment output")
	}
	if err := run(context.Background(), args, strings.NewReader(""), io.Discard, io.Discard); err == nil {
		t.Fatal("repeat init succeeded")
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
	for _, test := range []struct {
		path   string
		status int
	}{
		{"/live", 200}, {"/live/keys", 200}, {"/admin/overview", 200}, {"/assets/app.js", 200},
		{"/api/missing", 404}, {"/accounts.json", 404}, {"/assets/private", 404}, {"/assets/", 404},
	} {
		r := httptest.NewRequest("GET", test.path, nil)
		w := httptest.NewRecorder()
		frontend(root).ServeHTTP(w, r)
		if w.Code != test.status {
			t.Fatalf("%s: got %d want %d", test.path, w.Code, test.status)
		}
	}
}
