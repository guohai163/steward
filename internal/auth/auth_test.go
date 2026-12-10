package auth

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPasswordAndAuthenticatorFormat(t *testing.T) {
	base := strings.Repeat("A", 28) + "a1!中"
	if !validPassword(base) || validPassword(base+"x") || validPassword(strings.Replace(base, "!", " ", 1)) || validPassword(strings.Repeat("a", 32)) {
		t.Fatal("password complexity or character count incorrect")
	}
	// RFC 6238's first SHA-1 vector truncated to six digits.
	if code := totpCode([]byte("12345678901234567890"), 1); code != "287082" {
		t.Fatal("TOTP truncation differs from standard")
	}
	enrollment := Enrollment{TOTPSecret: base32Secret.EncodeToString([]byte("12345678901234567890"))}
	if code, err := enrollment.TOTPCode(time.Unix(59, 0)); err != nil || code != "287082" {
		t.Fatal("enrollment code differs from standard", err)
	}
	if _, err := (Enrollment{}).TOTPCode(time.Now()); err == nil {
		t.Fatal("accepted empty enrollment secret")
	}
	seen := make(map[string]bool)
	for i := 0; i < 100; i++ {
		password := GeneratePassword()
		if !validPassword(password) || seen[password] {
			t.Fatal("generated password violates policy or repeats")
		}
		seen[password] = true
	}
}

func TestPersistentEnrollmentSessionsAndReplay(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000000, 0)
	s.now = func() time.Time { return now }
	pass := "Q!9a" + strings.Repeat("b", 28)
	admin, err := s.Bootstrap("管理员", "admin@example.test", pass, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bootstrap("另一个", "a@example.test", pass, ""); err != errInitialized {
		t.Fatal("accepted second bootstrap", err)
	}
	verified := map[string]bool{}
	s.Audit = func(r *http.Request, id, act, target string, ok bool) {
		verified[act] = ok
		if id != "" {
			s.User(id)
		} // audit hook may query store
	}
	mux := http.NewServeMux()
	s.Register(mux)
	request := func(method, path string, body any, cookie *http.Cookie, code int) *httptest.ResponseRecorder {
		t.Helper()
		payload, _ := json.Marshal(body)
		r := httptest.NewRequest(method, "/api/v1/"+path, bytes.NewReader(payload))
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s %s got %d, expected %d", method, path, w.Code, code)
		}
		return w
	}
	login := func(en Enrollment, status int) *httptest.ResponseRecorder {
		t.Helper()
		secret, err := base32Secret.DecodeString(en.TOTPSecret)
		if err != nil {
			t.Fatal(err)
		}
		return request("POST", "auth/login", map[string]string{"email": en.User.Email, "password": pass, "otp": totpCode(secret, now.Unix()/30)}, nil, status)
	}

	request("GET", "auth/me", nil, nil, 401)
	request("GET", "users", nil, nil, 401)
	token := login(admin, 200).Result().Cookies()[0]
	if !token.Secure || !token.HttpOnly || token.SameSite != http.SameSiteStrictMode || token.MaxAge != int(sessionLifetime.Seconds()) {
		t.Fatal("missing session cookie attributes")
	}
	request("GET", "auth/me", nil, token, 200)
	request("POST", "users", map[string]string{"name": "用户", "email": "person@example.test", "password": pass, "role": "admin"}, token, 400)
	res := request("POST", "users", map[string]string{"name": "用户", "email": "person@example.test", "password": pass}, token, 201)
	var member Enrollment
	if err := json.Unmarshal(res.Body.Bytes(), &member); err != nil {
		t.Fatal(err)
	}
	if member.User.Role != "member" || member.User.TOTP || member.TOTPSecret == "" || member.User.ID == "" {
		t.Fatal("invalid member enrollment")
	}
	if !verified["user.create"] {
		t.Fatal("missing creation event")
	}
	list := request("GET", "users", nil, token, 200).Body.String()
	if strings.Contains(list, member.TOTPSecret) || strings.Contains(list, "hash") || strings.Contains(list, "seed") {
		t.Fatal("list leaks credentials")
	}

	memberCookie := login(member, 200).Result().Cookies()[0]
	if !verified["auth.login"] {
		t.Fatal("missing successful login event")
	}
	request("GET", "users", nil, memberCookie, 403)
	login(member, 401)
	if verified["auth.login"] {
		t.Fatal("missing failed login event")
	}
	request("POST", "auth/logout", nil, memberCookie, 204)
	if !verified["auth.logout"] {
		t.Fatal("missing logout event")
	}
	request("GET", "auth/me", nil, memberCookie, 401)

	file := filepath.Join(dir, "accounts.json")
	raw, err := os.ReadFile(file)
	if err != nil || bytes.Contains(raw, []byte(pass)) || bytes.Contains(raw, []byte(token.Value)) {
		t.Fatal("password or session token persisted")
	}
	info, err := os.Stat(file)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("account data permissions")
	}
	restarted, err := Open(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	mux = http.NewServeMux()
	restarted.now = func() time.Time { return now }
	restarted.Register(mux)
	request("GET", "auth/me", nil, token, 401)
	login(admin, 401) // Saved time step prevents reuse after restart.
	now = now.Add(30 * time.Second)
	fresh := login(admin, 200).Result().Cookies()[0]
	now = now.Add(sessionLifetime)
	request("GET", "auth/me", nil, fresh, 401)
}

func TestLimiterAndAtomicBootstrap(t *testing.T) {
	dir := t.TempDir()
	a, err := Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	b, err := Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000000, 0)
	a.now = func() time.Time { return now }
	for i := 0; i < 6; i++ {
		if !a.reserveAttempt("member@example.test", "192.0.2.1") {
			t.Fatal("short window")
		}
	}
	if a.reserveAttempt("member@example.test", "192.0.2.2") {
		t.Fatal("account rate limit bypassed")
	}
	for i := 0; i < 30; i++ {
		if !a.reserveAttempt(string(rune(i)), "192.0.2.3") {
			t.Fatal("short IP window")
		}
	}
	if a.reserveAttempt("other@example.test", "192.0.2.3") {
		t.Fatal("IP rate limit bypassed")
	}
	now = now.Add(attemptInterval)
	if !a.reserveAttempt("member@example.test", "192.0.2.1") {
		t.Fatal("rate limit did not expire")
	}
	p := "Aa1!" + strings.Repeat("x", 28)
	if _, err := a.Bootstrap("A", "a@example.test", p, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Bootstrap("B", "b@example.test", p, ""); err != errInitialized {
		t.Fatal("stale process overwrote first account", err)
	}
}
