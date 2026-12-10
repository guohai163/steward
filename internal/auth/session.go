package auth

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"
)

const cookieName = "steward_session"
const attemptInterval = 5 * time.Minute

var errUnauthorized = errors.New("邮箱、密码或动态验证码无效")
var errLimited = errors.New("尝试次数过多，请稍后再试")

// TOTPCode returns the enrollment's code at the given time without consuming it.
func (e Enrollment) TOTPCode(at time.Time) (string, error) {
	seed, err := base32Secret.DecodeString(e.TOTPSecret)
	if err != nil || len(seed) < 16 || len(seed) > 64 {
		return "", errors.New("TOTP 设置密钥无效")
	}
	return totpCode(seed, at.Unix()/30), nil
}

// totpCode is the six-digit SHA-1 authenticator profile with a 30 second period.
func totpCode(seed []byte, step int64) string {
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(step))
	mac := hmac.New(sha1.New, seed)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := int(sum[len(sum)-1] & 0x0f)
	value := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", value%1000000)
}

func matchingStep(seed []byte, otp string, now time.Time, last int64) (int64, bool) {
	current := now.Unix() / 30
	for step := current + 1; step >= current-1; step-- {
		if step > last && subtle.ConstantTimeCompare([]byte(totpCode(seed, step)), []byte(otp)) == 1 {
			return step, true
		}
	}
	return 0, false
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// reserveAttempt charges inbound attempts before password hashing, including concurrent requests.
func (s *Store) reserveAttempt(email, ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if len(s.attempts) >= 16384 {
		for key, w := range s.attempts {
			if !now.Before(w.until) {
				delete(s.attempts, key)
			}
		}
		if len(s.attempts) >= 16384 {
			return false
		}
	}
	keys := []struct {
		key   string
		limit int
	}{{"email:" + email, 6}, {"ip:" + ip, 30}}
	for _, item := range keys {
		w := s.attempts[item.key]
		if now.Before(w.until) && w.count >= item.limit {
			return false
		}
	}
	for _, item := range keys {
		w := s.attempts[item.key]
		if !now.Before(w.until) {
			w = attemptWindow{until: now.Add(attemptInterval)}
		}
		w.count++
		s.attempts[item.key] = w
	}
	return true
}

func (s *Store) login(email, password, otp, ip string) (User, string, error) {
	if len(email) > 254 || len(password) > 128 || (len(otp) != 6 && len(otp) != recoveryLength) {
		return User{}, "", errUnauthorized
	}
	email = strings.ToLower(strings.TrimSpace(email))
	if !s.reserveAttempt(email, ip) {
		return User{}, "", errLimited
	}
	select {
	case s.hashSlots <- struct{}{}:
		defer func() { <-s.hashSlots }()
	default:
		return User{}, "", errLimited
	}
	s.mu.Lock()
	a, exists := s.accounts[email]
	s.mu.Unlock()
	// Unknown accounts take the same password hashing path as known accounts.
	if !exists {
		a.Salt = make([]byte, 16)
		a.Iterations = passwordIterations
		a.Hash = make([]byte, 32)
	}
	derived := passwordHash(password, a.Salt, a.Iterations)
	if subtle.ConstantTimeCompare(a.Hash, derived) != 1 || !exists || !a.Enabled {
		return User{}, "", errUnauthorized
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	verifiedID := a.ID
	a = s.accounts[email]
	if a.ID != verifiedID || subtle.ConstantTimeCompare(a.Hash, derived) != 1 {
		return User{}, "", errUnauthorized
	}
	now := s.now()
	if !a.Enabled || !consumeFactor(&a, otp, now) {
		return User{}, "", errUnauthorized
	}
	a.TOTP = true
	if err := s.save(a); err != nil {
		return User{}, "", err
	}
	for digest, ss := range s.sessions {
		if !now.Before(ss.expiry) {
			delete(s.sessions, digest)
		}
	}
	token := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	s.sessions[sha256.Sum256([]byte(token))] = session{userID: a.ID, expiry: now.Add(sessionLifetime)}
	delete(s.attempts, "email:"+email)
	// Discount this successful attempt while keeping previous failures from this client.
	ipKey := "ip:" + ip
	if w := s.attempts[ipKey]; w.count > 0 {
		w.count--
		s.attempts[ipKey] = w
	}
	return a.User, token, nil
}

func (s *Store) cookie(token string, maxAge int) *http.Cookie {
	return &http.Cookie{Name: cookieName, Value: token, Path: "/", HttpOnly: true, Secure: s.secure,
		SameSite: http.SameSiteStrictMode, MaxAge: maxAge}
}

func (s *Store) Current(r *http.Request) (User, bool) {
	c, err := r.Cookie(cookieName)
	if err != nil || len(c.Value) != 43 {
		return User{}, false
	}
	digest := sha256.Sum256([]byte(c.Value))
	s.mu.Lock()
	defer s.mu.Unlock()
	ss, ok := s.sessions[digest]
	if !ok || !s.now().Before(ss.expiry) {
		delete(s.sessions, digest)
		return User{}, false
	}
	for _, a := range s.accounts {
		if a.ID == ss.userID && a.Enabled {
			return a.User, true
		}
	}
	return User{}, false
}

func (s *Store) Require(w http.ResponseWriter, r *http.Request, admin bool) (User, bool) {
	user, ok := s.Current(r)
	if !ok {
		fail(w, http.StatusUnauthorized, "请先登录")
		return User{}, false
	}
	if admin && user.Role != "admin" && (s.Manage == nil || !s.Manage(user, r)) {
		s.audit(r, user.ID, "access.denied", r.URL.Path, false)
		fail(w, http.StatusForbidden, "需要管理员权限")
		return User{}, false
	}
	return user, true
}
