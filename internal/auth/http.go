package auth

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func respond(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(body)
}
func fail(w http.ResponseWriter, code int, message string) {
	respond(w, code, map[string]string{"error": message})
}

func decode(w http.ResponseWriter, r *http.Request, dst any) bool {
	body := http.MaxBytesReader(w, r.Body, 8192)
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(w, http.StatusBadRequest, "请求需要有效的 JSON 对象")
		return false
	}
	return true
}

func (s *Store) audit(r *http.Request, userID, action, target string, ok bool) {
	if s.Audit != nil {
		s.Audit(r, userID, action, target, ok)
	}
}

func (s *Store) Register(mux *http.ServeMux) {
	s.registerAccountRoutes(mux)
	mux.HandleFunc("POST /api/v1/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/v1/auth/logout", s.handleLogout)
	mux.HandleFunc("GET /api/v1/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if user, ok := s.Require(w, r, false); ok {
			respond(w, http.StatusOK, map[string]User{"user": user})
		}
	})
	mux.HandleFunc("GET /api/v1/users", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.Require(w, r, true); ok {
			respond(w, http.StatusOK, map[string][]User{"users": s.Users()})
		}
	})
	mux.HandleFunc("POST /api/v1/users", s.handleCreate)
}

func (s *Store) handleLogin(w http.ResponseWriter, r *http.Request) {
	var input struct{ Email, Password, OTP string }
	if !decode(w, r, &input) {
		s.audit(r, "", "auth.login", "", false)
		return
	}
	user, token, err := s.login(input.Email, input.Password, input.OTP, clientIP(r))
	target := strings.ToLower(strings.TrimSpace(input.Email))
	if len(target) > 254 {
		target = ""
	}
	s.audit(r, user.ID, "auth.login", target, err == nil)
	switch {
	case errors.Is(err, errUnauthorized):
		fail(w, http.StatusUnauthorized, err.Error())
	case errors.Is(err, errLimited):
		w.Header().Set("Retry-After", "300")
		fail(w, http.StatusTooManyRequests, err.Error())
	case err != nil:
		fail(w, http.StatusInternalServerError, errStorage.Error())
	default:
		http.SetCookie(w, s.cookie(token, int(sessionLifetime.Seconds())))
		respond(w, http.StatusOK, map[string]User{"user": user})
	}
}

func (s *Store) handleLogout(w http.ResponseWriter, r *http.Request) {
	user, ok := s.Current(r)
	if c, err := r.Cookie(cookieName); err == nil {
		s.mu.Lock()
		delete(s.sessions, sha256.Sum256([]byte(c.Value)))
		s.mu.Unlock()
	}
	s.audit(r, user.ID, "auth.logout", user.Email, ok)
	http.SetCookie(w, s.cookie("", -1))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Store) handleCreate(w http.ResponseWriter, r *http.Request) {
	admin, ok := s.Require(w, r, true)
	if !ok {
		return
	}
	var input struct{ Name, Email, Password string }
	if !decode(w, r, &input) {
		s.audit(r, admin.ID, "user.create", "", false)
		return
	}
	enroll, err := s.create(input.Name, input.Email, input.Password, "", "member")
	s.audit(r, admin.ID, "user.create", input.Email, err == nil)
	switch {
	case errors.Is(err, errStorage):
		fail(w, http.StatusInternalServerError, errStorage.Error())
	case errors.Is(err, errDuplicate):
		fail(w, http.StatusConflict, err.Error())
	case err != nil:
		fail(w, http.StatusBadRequest, err.Error())
	default:
		respond(w, http.StatusCreated, enroll)
	}
}
