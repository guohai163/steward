package main

import (
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var loginTokenPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

func configuredLoginPath(token string) (string, error) {
	if token == "" {
		return "", nil
	}
	if !loginTokenPattern.MatchString(token) {
		return "", errors.New("STEWARD_LOGIN_TOKEN 需要 32 个小写十六进制字符")
	}
	return "/login/" + token, nil
}

func openBuild(dir, data string) (*os.Root, error) {
	if dir == "" {
		return nil, nil
	}
	build, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, fmt.Errorf("前端构建目录不可用，请先执行 npm --prefix web run build，或使用 -web '' 仅启动 API: %w", err)
	}
	private, err := filepath.EvalSymlinks(data)
	if err != nil {
		return nil, err
	}
	build, err = filepath.Abs(build)
	if err != nil {
		return nil, err
	}
	private, err = filepath.Abs(private)
	if err != nil {
		return nil, err
	}
	if private == build || strings.HasPrefix(private, build+string(filepath.Separator)) || strings.HasPrefix(build, private+string(filepath.Separator)) {
		return nil, errors.New("前端构建目录与数据目录需分别存放")
	}
	root, err := os.OpenRoot(build)
	if err != nil {
		return nil, err
	}
	info, err := root.Stat("index.html")
	if err != nil || !info.Mode().IsRegular() {
		root.Close()
		return nil, errors.New("前端构建目录缺少有效的 index.html")
	}
	return root, nil
}

// Serve the React shell for its browser routes and Vite's assets from the build root.
func frontend(root *os.Root, loginPath string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		requestPath := r.URL.EscapedPath()
		var name string
		switch {
		case loginPath != "" && requestPath == loginPath:
			name = "index.html"
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("X-Robots-Tag", "noindex")
		case requestPath == "/", requestPath == "/demo", strings.HasPrefix(requestPath, "/demo/"),
			requestPath == "/live", strings.HasPrefix(requestPath, "/live/"):
			name = "index.html"
			w.Header().Set("Cache-Control", "no-cache")
		case strings.HasPrefix(requestPath, "/assets/"):
			name = strings.TrimPrefix(r.URL.Path, "/")
			if !fs.ValidPath(name) {
				http.NotFound(w, r)
				return
			}
		default:
			http.NotFound(w, r)
			return
		}
		if root == nil {
			http.Error(w, "当前仅启动了 API 服务", http.StatusServiceUnavailable)
			return
		}
		f, err := root.Open(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
	})
}
