package auth

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"net/mail"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

const recoveryLength = 19 // "RC-" and 16 base32 characters (80 random bits).
type pendingRebind struct {
	uid      string
	seed     []byte
	until    time.Time
	attempts int
}

func recoveryHash(code string) string {
	h := sha256.Sum256([]byte(strings.ToUpper(code)))
	return hex.EncodeToString(h[:])
}

// consumeFactor mutates only a candidate account. The caller holds the store
// lock and persists the new state before granting a session or changing MFA.
func consumeFactor(a *account, code string, now time.Time) bool {
	if len(code) == 6 {
		step, ok := matchingStep(a.Seed, code, now, a.LastStep)
		if ok {
			a.LastStep = step
		}
		return ok
	}
	if len(code) != recoveryLength {
		return false
	}
	h := recoveryHash(code)
	for i, value := range a.RecoveryHashes {
		if subtle.ConstantTimeCompare([]byte(value), []byte(h)) == 1 {
			a.RecoveryHashes = slices.Delete(slices.Clone(a.RecoveryHashes), i, i+1)
			return true
		}
	}
	return false
}

func (s *Store) registerAccountRoutes(mux *http.ServeMux) {
	mux.HandleFunc("PUT /api/v1/users/{id}", s.editAccount)
	mux.HandleFunc("POST /api/v1/account/totp/start", s.accountSecurity)
	mux.HandleFunc("POST /api/v1/account/totp/confirm", s.confirmRebind)
	mux.HandleFunc("POST /api/v1/account/recovery-codes", s.accountSecurity)
}

func (s *Store) clearSessions(id string, except [32]byte) {
	for hash, session := range s.sessions {
		if session.userID == id && hash != except {
			delete(s.sessions, hash)
			delete(s.pendingRebind, hash)
		}
	}
}

type updateAccount struct {
	Name, Email, Role string
	Enabled           *bool
}

func (s *Store) editAccount(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.Require(w, r, true)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var in updateAccount
	if !decode(w, r, &in) {
		s.audit(r, actor.ID, "user.update", id, false)
		return
	}
	updated, status, err := s.updateAccount(actor, id, in)
	s.audit(r, actor.ID, "user.update", id, err == nil)
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	respond(w, 200, updated)
}

func (s *Store) updateAccount(actor User, id string, in updateAccount) (User, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var target account
	enabledAdmins := 0
	for _, a := range s.accounts {
		if a.ID == id {
			target = a
		}
		if a.Enabled && a.Role == "admin" {
			enabledAdmins++
		}
	}
	if target.ID == "" {
		return User{}, 404, errors.New("用户不存在")
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	name := strings.TrimSpace(in.Name)
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || len(email) > 254 || name == "" || utf8.RuneCountInString(name) > 100 || in.Enabled == nil || (in.Role != "member" && in.Role != "admin") {
		return User{}, 400, errors.New("请输入有效的姓名、邮箱、角色和状态")
	}
	currentActor, exists := s.accounts[actor.Email]
	if !exists || currentActor.ID != actor.ID || !currentActor.Enabled || (currentActor.Role != "admin" && (target.Role == "admin" || in.Role == "admin" || target.Email != email)) {
		return User{}, 403, errors.New("当前账户不能修改该身份或邮箱")
	}
	if target.Role == "admin" && target.Enabled && enabledAdmins == 1 && (!*in.Enabled || in.Role != "admin") {
		return User{}, 409, errors.New("需要保留至少一名已启用的管理员")
	}
	if other, exists := s.accounts[email]; exists && other.ID != id {
		return User{}, 409, errDuplicate
	}
	revoke := target.Role != in.Role || target.Enabled != *in.Enabled || target.Email != email
	target.Name, target.Email, target.Role, target.Enabled = name, email, in.Role, *in.Enabled
	if err := s.save(target); err != nil {
		return User{}, 500, errStorage
	}
	if revoke {
		s.clearSessions(id, [32]byte{})
	}
	return target.User, 200, nil
}

type securityProof struct{ Password, OTP string }

func sessionDigest(r *http.Request) [32]byte {
	c, _ := r.Cookie(cookieName)
	if c == nil {
		return [32]byte{}
	}
	return sha256.Sum256([]byte(c.Value))
}

func (s *Store) accountSecurity(w http.ResponseWriter, r *http.Request) {
	u, ok := s.Require(w, r, false)
	if !ok {
		return
	}
	var proof securityProof
	action := "account.recovery-codes"
	rebind := r.URL.Path == "/api/v1/account/totp/start"
	if rebind {
		action = "account.totp.start"
	}
	if !decode(w, r, &proof) {
		s.audit(r, u.ID, action, u.ID, false)
		return
	}
	result, status, err := s.startSecurity(u, sessionDigest(r), proof, rebind, clientIP(r))
	s.audit(r, u.ID, action, u.ID, err == nil)
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	respond(w, 200, result)
}

func (s *Store) startSecurity(u User, sessionID [32]byte, proof securityProof, rebind bool, ip string) (map[string]any, int, error) {
	if !s.reserveAttempt(u.Email, ip) {
		return nil, 429, errLimited
	}
	select {
	case s.hashSlots <- struct{}{}:
		defer func() { <-s.hashSlots }()
	default:
		return nil, 429, errLimited
	}
	s.mu.Lock()
	snapshot := s.accounts[u.Email]
	s.mu.Unlock()
	if snapshot.ID == "" || len(proof.Password) > 128 || subtle.ConstantTimeCompare(snapshot.Hash, passwordHash(proof.Password, snapshot.Salt, snapshot.Iterations)) != 1 {
		return nil, 403, errUnauthorized
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	a := s.accounts[u.Email]
	ss, ok := s.sessions[sessionID]
	if !ok || ss.userID != u.ID || !now.Before(ss.expiry) || a.ID != u.ID || !a.Enabled || !bytes.Equal(a.Hash, snapshot.Hash) || !consumeFactor(&a, proof.OTP, now) {
		return nil, 403, errUnauthorized
	}
	if rebind {
		if err := s.save(a); err != nil {
			return nil, 500, errStorage
		}
		if s.pendingRebind == nil {
			s.pendingRebind = map[[32]byte]pendingRebind{}
		}
		for k, p := range s.pendingRebind {
			if !now.Before(p.until) || p.uid == u.ID {
				delete(s.pendingRebind, k)
			}
		}
		seed := randomBytes(20)
		s.pendingRebind[sessionID] = pendingRebind{uid: u.ID, seed: seed, until: now.Add(10 * time.Minute)}
		return map[string]any{"totpSecret": base32Secret.EncodeToString(seed)}, 200, nil
	}
	codes := make([]string, 8)
	a.RecoveryHashes = make([]string, len(codes))
	for i := range codes {
		codes[i] = "RC-" + base32Secret.EncodeToString(randomBytes(10))
		a.RecoveryHashes[i] = recoveryHash(codes[i])
	}
	if err := s.save(a); err != nil {
		return nil, 500, errStorage
	}
	s.clearSessions(u.ID, sessionID)
	return map[string]any{"codes": codes}, 200, nil
}
func (s *Store) confirmRebind(w http.ResponseWriter, r *http.Request) {
	u, ok := s.Require(w, r, false)
	if !ok {
		return
	}
	var in struct{ OTP string }
	if !decode(w, r, &in) {
		s.audit(r, u.ID, "account.totp.confirm", u.ID, false)
		return
	}
	status, err := s.finishRebind(u, sessionDigest(r), in.OTP)
	s.audit(r, u.ID, "account.totp.confirm", u.ID, err == nil)
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	http.SetCookie(w, s.cookie("", -1))
	respond(w, 200, map[string]bool{"ok": true})
}
func (s *Store) finishRebind(u User, sessionID [32]byte, code string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pendingRebind[sessionID]
	ss := s.sessions[sessionID]
	now := s.now()
	a := s.accounts[u.Email]
	if !ok || p.uid != u.ID || ss.userID != u.ID || !a.Enabled || !now.Before(ss.expiry) || !now.Before(p.until) || p.attempts >= 5 {
		delete(s.pendingRebind, sessionID)
		return 403, errors.New("重绑会话已失效，请重新开始")
	}
	step, ok := matchingStep(p.seed, code, now, -1)
	if !ok {
		p.attempts++
		s.pendingRebind[sessionID] = p
		return 400, errors.New("新设备验证码无效")
	}
	a.Seed = p.seed
	a.LastStep = step
	a.TOTP = true
	a.RecoveryHashes = nil
	if err := s.save(a); err != nil {
		return 500, errStorage
	}
	s.clearSessions(u.ID, [32]byte{})
	delete(s.pendingRebind, sessionID)
	return 200, nil
}
