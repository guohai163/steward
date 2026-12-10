package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"steward/internal/auth"
	"steward/internal/postgres"
)

func startBootstrapServer(t *testing.T, data string) (string, string, func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := run(ctx, []string{"serve", "-data", data, "-addr", "127.0.0.1:0", "-web", ""}, strings.NewReader(""), io.Discard, writer)
		writer.CloseWithError(err)
		done <- err
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			reader.Close()
			if err := <-done; err != nil {
				t.Error(err)
			}
		})
	}
	t.Cleanup(stop)
	var output strings.Builder
	scanner := bufio.NewScanner(reader)
	for scanner.Scan() {
		line := scanner.Text()
		output.WriteString(line + "\n")
		if address, ok := strings.CutPrefix(line, "Steward 服务已启动  "); ok {
			return strings.TrimSuffix(address, "/live"), output.String(), stop
		}
	}
	t.Fatalf("server exited before listening: %v", scanner.Err())
	return "", "", stop
}

func TestServeBootstrapsAdminPostgres(t *testing.T) {
	source := os.Getenv("STEWARD_TEST_DATABASE_URL")
	if source == "" {
		t.Skip("set STEWARD_TEST_DATABASE_URL to run with PostgreSQL")
	}
	adminDB, err := sql.Open("pgx", source)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { adminDB.Close() })
	databaseName := "steward_bootstrap_" + strings.ToLower(rand.Text())
	ident := pgx.Identifier{databaseName}.Sanitize()
	if _, err := adminDB.Exec("CREATE DATABASE " + ident); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := adminDB.Exec("DROP DATABASE " + ident); err != nil {
			t.Error(err)
		}
	})
	conf, err := pgx.ParseConfig(source)
	if err != nil {
		t.Fatal(err)
	}
	conf.Database = databaseName
	dsn := stdlib.RegisterConnConfig(conf)
	t.Cleanup(func() { stdlib.UnregisterConnConfig(dsn) })
	t.Setenv("STEWARD_DATABASE_URL", dsn)
	t.Setenv("STEWARD_ADMIN_EMAIL", " Admin@Example.Test ")
	t.Setenv("STEWARD_PUBLIC_ORIGIN", "")
	t.Setenv("STEWARD_TRUSTED_PROXY_IP", "")
	t.Setenv("STEWARD_STORAGE_ROOTS", "")
	data := filepath.Join(t.TempDir(), "data")
	address, output, stop := startBootstrapServer(t, data)
	if !strings.Contains(output, "管理员已自动创建：admin@example.test") {
		t.Fatal("missing normalized administrator email")
	}
	value := func(prefix string) string {
		t.Helper()
		for _, line := range strings.Split(output, "\n") {
			if v, ok := strings.CutPrefix(line, prefix); ok {
				return v
			}
		}
		t.Fatalf("missing bootstrap field %q", prefix)
		return ""
	}
	password := value("初始密码：")
	enrollment := auth.Enrollment{TOTPSecret: value("身份验证器设置密钥（Base32，30 秒，6 位）：")}
	loggedCode, expiry, ok := strings.Cut(value("当前 OTP 验证码："), "（有效至 ")
	if !ok {
		t.Fatal("missing OTP expiry")
	}
	expiresAt, err := time.Parse(time.RFC3339, strings.TrimSuffix(expiry, "）"))
	if err != nil {
		t.Fatal(err)
	}
	expectedCode, err := enrollment.TOTPCode(expiresAt.Add(-time.Second))
	if err != nil || loggedCode != expectedCode {
		t.Fatal("logged OTP does not match enrollment secret and expiry")
	}
	// The database lock must reject a second service even with a different data directory.
	if extra, err := postgres.Open(context.Background(), dsn); err == nil {
		extra.Close()
		t.Fatal("accepted a concurrent service for the same database")
	}
	stop()

	// A changed bootstrap email on restart must still load the original account.
	t.Setenv("STEWARD_ADMIN_EMAIL", "another@example.test")
	address, restartedOutput, stop := startBootstrapServer(t, data)
	if strings.Contains(restartedOutput, "管理员已自动创建") || strings.Contains(restartedOutput, password) || strings.Contains(restartedOutput, enrollment.TOTPSecret) || strings.Contains(restartedOutput, "OTP 验证码") {
		t.Fatal("restart repeated initialization credentials")
	}
	code, err := enrollment.TOTPCode(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(map[string]string{"email": "admin@example.test", "password": password, "otp": code})
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Post(address+"/api/v1/auth/login", "application/json", strings.NewReader(string(payload)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(resp.Cookies()) == 0 {
		t.Fatalf("generated credentials failed to log in after restart: status %d", resp.StatusCode)
	}
	stop()
	db, err := postgres.Open(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	users, err := auth.OpenPostgres(db, false)
	if err != nil {
		t.Fatal(err)
	}
	if got := users.Users(); len(got) != 1 || got[0].Email != "admin@example.test" || got[0].Role != "admin" || !got[0].TOTP {
		t.Fatal("bootstrap account or completed TOTP enrollment did not persist")
	}
}
