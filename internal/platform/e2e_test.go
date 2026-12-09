package platform_test

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/platform"
)

type client struct {
	handler http.Handler
	cookie  *http.Cookie
}

func (c client) json(t *testing.T, method, path string, input any) *httptest.ResponseRecorder {
	t.Helper()
	var body io.Reader
	if input != nil {
		encoded, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(encoded)
	}
	req := httptest.NewRequest(method, "/api/v1"+path, body)
	req.Header.Set("Content-Type", "application/json")
	if c.cookie != nil {
		req.AddCookie(c.cookie)
	}
	res := httptest.NewRecorder()
	c.handler.ServeHTTP(res, req)
	return res
}

func accepted(t *testing.T, res *httptest.ResponseRecorder) {
	t.Helper()
	if res.Code < 200 || res.Code >= 300 {
		t.Fatalf("expected success, got %d: %s", res.Code, res.Body.String())
	}
}

func denied(t *testing.T, res *httptest.ResponseRecorder) {
	t.Helper()
	if res.Code < 400 || res.Code >= 500 {
		t.Fatalf("expected a client error, got %d", res.Code)
	}
}

func decode[T any](t *testing.T, res *httptest.ResponseRecorder) T {
	t.Helper()
	accepted(t, res)
	var result T
	if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func otp(t *testing.T, secret string, at time.Time) string {
	t.Helper()
	raw, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.TrimRight(secret, "="))
	if err != nil {
		t.Fatal(err)
	}
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(at.Unix()/30))
	mac := hmac.New(sha1.New, raw)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 15
	code := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", code%1000000)
}

func login(t *testing.T, handler http.Handler, account auth.Enrollment, password string, at time.Time) client {
	t.Helper()
	c := client{handler: handler}
	result := c.json(t, "POST", "/auth/login", map[string]string{"email": account.User.Email, "password": password, "otp": otp(t, account.TOTPSecret, at)})
	accepted(t, result)
	cookies := result.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly {
		t.Fatal("expected HTTP-only session cookie")
	}
	c.cookie = cookies[0]
	return c
}

func (c client) ticket(t *testing.T, key, path, op string) string {
	t.Helper()
	response := c.json(t, "POST", "/tickets", map[string]string{"keyId": key, "path": path, "operation": op})
	value := decode[struct{ Token string }](t, response)
	if value.Token == "" {
		t.Fatal("missing ticket")
	}
	return value.Token
}

func transfer(handler http.Handler, token string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/v1/transfer", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/octet-stream")
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	return res
}

func TestMemberScopedTransfersAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	open := func() (*auth.Store, http.Handler) {
		users, err := auth.Open(dir, false)
		if err != nil {
			t.Fatal(err)
		}
		blobs, err := objects.New(filepath.Join(dir, "objects"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := blobs.Close(); err != nil {
				t.Error(err)
			}
		})
		server, err := platform.Open(dir, users, blobs, 1024)
		if err != nil {
			t.Fatal(err)
		}
		return users, server.Handler()
	}
	users, h := open()
	password := "Ax7!" + strings.Repeat("q", 28)
	root, err := users.Bootstrap("Root", "root@example.test", password, "")
	if err != nil {
		t.Fatal(err)
	}
	// The same time step cannot be used twice, including after a process restart.
	start := time.Now()
	admin := login(t, h, root, password, start)
	memberAccount := decode[auth.Enrollment](t, admin.json(t, "POST", "/users", map[string]string{"name": "Operator", "email": "operator@example.test", "password": password}))
	member := login(t, h, memberAccount, password, start)
	png := append([]byte{137, 80, 78, 71, 13, 10, 26, 10}, []byte("demo")...)
	bucket := decode[struct{ ID string }](t, admin.json(t, "POST", "/buckets", map[string]any{"name": "design-assets", "quota": len(png)}))
	group := decode[struct{ ID string }](t, admin.json(t, "POST", "/groups", map[string]any{"name": "Design", "memberIds": []string{memberAccount.User.ID}}))
	grantPath := "/buckets/" + bucket.ID + "/grants"
	keyRequest := map[string]any{"bucketId": bucket.ID, "prefix": "review", "mode": "readwrite", "protocol": "post", "note": "Review tool", "ruleIds": []string{"header-png"}, "expiresAt": time.Now().Add(24 * time.Hour).UTC()}
	denied(t, member.json(t, "POST", "/keys", keyRequest))
	accepted(t, admin.json(t, "PUT", grantPath, map[string]string{"groupId": group.ID, "mode": "write"}))
	accepted(t, admin.json(t, "PUT", grantPath, map[string]string{"userId": memberAccount.User.ID, "mode": "read"}))
	issued := decode[struct {
		Key    struct{ ID string }
		Secret string
	}](t, member.json(t, "POST", "/keys", keyRequest))
	if issued.Key.ID == "" || issued.Secret == "" {
		t.Fatal("expected a key and one-time secret")
	}
	id := issued.Key.ID
	path := "review/cover.png"
	denied(t, member.json(t, "POST", "/tickets", map[string]string{"keyId": id, "path": "review-other/cover.png", "operation": "upload"}))
	// Unreleased bytes cannot appear in the bucket when a rule rejects them.
	rejected := member.ticket(t, id, "review/invalid.png", "upload")
	denied(t, transfer(h, rejected, []byte("no matching file header")))
	preconfigured := member.ticket(t, id, path, "upload")
	rule := map[string]any{"name": "PNG 图片", "mime": "image/png", "signature": "89504E470D0A1A0A", "offset": 0, "enabled": false}
	accepted(t, admin.json(t, "PUT", "/rules/header-png", rule))
	denied(t, transfer(h, preconfigured, png))
	rule["enabled"] = true
	accepted(t, admin.json(t, "PUT", "/rules/header-png", rule))
	upload := member.ticket(t, id, path, "upload")
	accepted(t, transfer(h, upload, png))
	denied(t, transfer(h, upload, png))
	overQuota := member.ticket(t, id, "review/second.png", "upload")
	denied(t, transfer(h, overQuota, png))
	download := func(c client) {
		t.Helper()
		result := transfer(c.handler, c.ticket(t, id, path, "download"), nil)
		accepted(t, result)
		if !bytes.Equal(result.Body.Bytes(), png) {
			t.Fatalf("download length %d, expected %d", result.Body.Len(), len(png))
		}
	}
	download(member)
	// Revoking the inherited write grant must also affect a ticket already issued.
	pending := member.ticket(t, id, "review/late.png", "upload")
	accepted(t, admin.json(t, "PUT", grantPath, map[string]string{"groupId": group.ID, "mode": "none"}))
	denied(t, transfer(h, pending, png))
	denied(t, member.json(t, "POST", "/tickets", map[string]string{"keyId": id, "path": "review/late.png", "operation": "upload"}))
	filesPath := "/buckets/" + bucket.ID + "/files"
	verifyListing := func(c client) {
		t.Helper()
		body := decode[struct {
			Files []struct {
				Path string
				Size int
				Hash string
			}
		}](t, c.json(t, "GET", filesPath, nil))
		if len(body.Files) != 1 || body.Files[0].Path != path || body.Files[0].Size != len(png) || len(body.Files[0].Hash) != 64 {
			t.Fatal("visible metadata changed unexpectedly")
		}
	}
	verifyListing(member)
	_, reopened := open()
	oldSession := client{handler: reopened, cookie: member.cookie}
	denied(t, oldSession.json(t, "GET", "/auth/me", nil))
	// Advance one authenticator step to avoid replay on a restart within the same minute.
	member = login(t, reopened, memberAccount, password, time.Now().Add(30*time.Second))
	verifyListing(member)
	download(member)
	result := decode[struct {
		Events []struct {
			KeyID  string
			Result string
		}
	}](t, member.json(t, "GET", "/audits?keyId="+id, nil))
	successes, blocked := 0, 0
	for _, event := range result.Events {
		if event.KeyID != id {
			t.Fatal("unexpected audit scope")
		}
		switch event.Result {
		case "success":
			successes++
		case "blocked", "failure":
			blocked++
		}
	}
	if successes < 3 || blocked < 1 {
		t.Fatalf("expected successful and blocked operations, got %d / %d", successes, blocked)
	}
	last := member.ticket(t, id, path, "download")
	accepted(t, member.json(t, "DELETE", "/keys/"+id, nil))
	denied(t, transfer(reopened, last, nil))
	if res := member.json(t, "GET", "/keys", nil); strings.Contains(res.Body.String(), strconv.Quote(issued.Secret)) {
		t.Fatal("key list exposes secret")
	}
}
