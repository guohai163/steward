// Package platform coordinates local object references, access grants and their audit trail.
package platform

import (
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
)

type File struct {
	Inspection   string    `json:"inspection,omitempty"`
	ETag         string    `json:"etag,omitempty"`
	DiscoveredAt time.Time `json:"discoveredAt,omitzero"`
	Path         string    `json:"path"`
	Hash         string    `json:"hash"`
	MIME         string    `json:"mime"`
	OwnerID      string    `json:"ownerId"`
	Size         int64     `json:"size"`
	CreatedAt    time.Time `json:"createdAt"`
}
type Event struct {
	Review *Review   `json:"review,omitempty"`
	Kind   string    `json:"kind,omitempty"`
	ID     string    `json:"id"`
	At     time.Time `json:"at"`
	Actor  string    `json:"actor"`
	Action string    `json:"action"`
	Target string    `json:"target"`
	Result string    `json:"result"`
	Detail string    `json:"detail"`
	IP     string    `json:"ip"`
	KeyID  string    `json:"keyId,omitempty"`
}
type State struct {
	DailyUsage    usageHistory
	Models        map[string]InspectionModel
	Prompts       map[string]InspectionPrompt
	ModelSecrets  map[string]string
	S3Secrets     map[string]string
	Notifications NotificationSettings
	SMTPPassword  string
	AlertState    map[string]string
	Version       int
	Buckets       map[string]Bucket
	Groups        map[string]Group
	Rules         map[string]Rule
	Files         map[string]map[string]File
	Keys          map[string]Key
	SecretHashes  map[string]string
	Events        []Event
}
type Server struct {
	inflight map[string]Review
	pg       interface {
		Tx(func(*sql.Tx) error) error
		Writable() error
	}
	bucketJobs  map[string]*bucketIndexJob
	mu          sync.Mutex
	state       *State
	catalogPath string
	auth        *auth.Store
	blobs       *objects.Store
	maxUpload   int64
	tickets     map[string]ticket
}

func newServer(dataDir string, users *auth.Store, blobs *objects.Store, maxUpload int64) (*Server, error) {
	if maxUpload <= 0 {
		return nil, errors.New("max upload bytes must be positive")
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, err
	}
	return &Server{catalogPath: filepath.Join(dataDir, "catalog.json"), auth: users, blobs: blobs, maxUpload: maxUpload, tickets: make(map[string]ticket)}, nil
}

func emptyState() *State {
	st := &State{Version: 1, Buckets: map[string]Bucket{}, Groups: map[string]Group{}, Rules: defaultRules(), Files: map[string]map[string]File{}, Keys: map[string]Key{}, SecretHashes: map[string]string{}, Events: []Event{}}
	st.initFeatures()
	return st
}
func readCatalog(path string) (*State, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var st State
	if err = json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("read catalog: %w", err)
	}
	if st.Version != 1 || st.Buckets == nil || st.Groups == nil || st.Files == nil || st.Keys == nil || st.SecretHashes == nil || st.Rules == nil {
		return nil, errors.New("invalid Steward catalog")
	}
	st.initFeatures()
	return &st, nil
}
func Open(dataDir string, users *auth.Store, blobs *objects.Store, maxUpload int64) (*Server, error) {
	s, err := newServer(dataDir, users, blobs, maxUpload)
	if err != nil {
		return nil, err
	}
	st, err := readCatalog(s.catalogPath)
	if errors.Is(err, os.ErrNotExist) {
		pending, err := blobs.HasPendingPublications()
		if err != nil {
			return nil, err
		}
		if pending {
			return nil, errors.New("pending object publications require the original catalog")
		}
		st = emptyState()
		if err = s.save(st); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	s.state = st
	return s.finishOpen()
}
func (s *Server) finishOpen() (*Server, error) {
	if s.state.DailyUsage == nil {
		next := *s.state
		if err := s.save(&next); err != nil {
			return nil, err
		}
	}

	if err := s.recoverStores(); err != nil {
		return nil, err
	}
	s.auth.Manage = func(u auth.User, r *http.Request) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return mayManage(s.state, u, r)
	}
	s.auth.Audit = func(r *http.Request, actor, action, target string, success bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		ev := event(r, actor, action, target, "")
		if !success {
			ev.Result = "blocked"
		}
		if err := s.recordLocked(ev); err != nil {
			log.Printf("persist auth audit: %v", err)
		}
	}
	return s, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	s.auth.Register(mux)
	s.registerAdmin(mux)
	s.registerKeys(mux)
	mux.HandleFunc("POST /api/v1/keys/{id}/check", s.checkKey)
	s.registerInspection(mux)
	s.registerS3(mux)
	s.registerOperations(mux)
	mux.HandleFunc("POST /api/v1/rules/verify", s.probeHeader)
	s.registerIdentity(mux)
	mux.HandleFunc("POST /api/v1/tickets", s.issueTicket)
	mux.HandleFunc("POST /api/v1/transfer", s.transfer)
	s.handle(mux, "GET /api/v1/audits", false, listAudit)
	return mux
}

func newID() string {
	var bytes [16]byte
	rand.Read(bytes[:])
	return hex.EncodeToString(bytes[:])
}

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string     { return e.message }
func bad(status int, msg string) error { return &httpError{status, msg} }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if status != 204 {
		_ = json.NewEncoder(w).Encode(v)
	}
}
func fail(w http.ResponseWriter, err error) {
	var e *httpError
	if !errors.As(err, &e) {
		log.Printf("platform request: %v", err)
		e = &httpError{500, "服务器未能完成操作。"}
	}
	writeJSON(w, e.status, map[string]string{"error": e.message})
}
func decode(r *http.Request, dst any) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 65537))
	if err != nil || len(data) > 65536 {
		return bad(400, "请求内容过大或读取失败。")
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if dec.Decode(dst) != nil || dec.Decode(new(any)) != io.EOF {
		return bad(400, "请求 JSON 格式无效。")
	}
	return nil
}
func effective(st *State, u auth.User, b Bucket) string {
	if !u.Enabled || b.Disabled {
		return ""
	}
	if u.Role == "admin" {
		return "readwrite"
	}
	mode := b.Grants[u.ID]
	read, write := allows(mode, false), allows(mode, true)
	for id, g := range st.Groups {
		if !slices.Contains(g.MemberIDs, u.ID) {
			continue
		}
		mode = b.GroupGrants[id]
		read = read || allows(mode, false)
		write = write || allows(mode, true)
	}
	switch {
	case read && write:
		return "readwrite"
	case read:
		return "read"
	case write:
		return "write"
	default:
		return ""
	}
}
func allows(mode string, write bool) bool {
	return mode == "readwrite" || write && mode == "write" || !write && mode == "read"
}

func event(r *http.Request, actor, action, target, kid string) Event {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	return Event{ID: newID(), At: time.Now().UTC(), Actor: actor, Action: action, Target: target, KeyID: kid, Result: "success", IP: ip}
}

// Prepare a private copy only for mutations. Readers see an immutable committed snapshot.
func (s *Server) draft() (*State, error) {
	if s.pg != nil {
		if err := s.pg.Writable(); err != nil {
			return nil, err
		}
	}

	snapshot := *s.state
	snapshot.Events = nil
	snapshot.DailyUsage = nil
	encoded, err := json.Marshal(&snapshot)
	if err != nil {
		return nil, err
	}
	var st State
	err = json.Unmarshal(encoded, &st)
	// Both logs are immutable up to the committed slice length. Mutations
	// append under s.mu. Usage history is copy-on-write in updateUsage.
	st.Events, st.DailyUsage = s.state.Events, s.state.DailyUsage
	return &st, err
}
func (s *Server) save(st *State) error {
	updateUsage(s.state, st, time.Now())
	if s.pg != nil {
		if err := s.pg.Tx(func(tx *sql.Tx) error { return saveCatalog(tx, s.state, st) }); err != nil {
			return err
		}
		s.state = st
		return nil
	}

	f, err := os.CreateTemp(filepath.Dir(s.catalogPath), ".catalog-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = json.NewEncoder(f).Encode(st); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), s.catalogPath); err != nil {
		return err
	}
	s.state = st
	dir, err := os.Open(filepath.Dir(s.catalogPath))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
func (s *Server) recordLocked(ev Event) error {
	st := *s.state
	st.Events = append(st.Events, ev)
	if s.pg != nil {
		if err := s.pg.Tx(func(tx *sql.Tx) error { return appendEvent(tx, ev) }); err != nil {
			return err
		}
		s.state = &st
		return nil
	}
	return s.save(&st)
}

type endpoint func(*http.Request, auth.User, *State) (any, error)

func (s *Server) handle(mux *http.ServeMux, pattern string, admin bool, fn endpoint) {
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		u, ok := s.auth.Require(w, r, admin)
		if !ok {
			return
		}
		// Receive bounded control payloads before taking the catalog lock.
		if r.Method == "POST" || r.Method == "PUT" {
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 65536))
			if err != nil {
				fail(w, bad(400, "请求内容过大或读取失败。"))
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		v, err := s.invoke(pattern, admin, fn, r, u)
		if err != nil {
			fail(w, err)
			return
		}
		status := 200
		if r.Method == "POST" {
			status = 201
		}
		if v == nil {
			status = 204
		}
		writeJSON(w, status, v)
	})
}
func (s *Server) invoke(pattern string, admin bool, fn endpoint, r *http.Request, u auth.User) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Re-read the session and permissions after receiving a possibly slow body.
	current, ok := s.auth.Current(r)
	if !ok || current.ID != u.ID || (admin && !mayManage(s.state, current, r)) {
		return nil, s.rejectLocked(event(r, u.ID, "access.denied", r.URL.Path, ""), bad(403, "会话或权限已变更。"))
	}
	u = current
	if r.Method == "GET" || r.Method == "HEAD" {
		result, err := fn(r, u, s.state)
		if err != nil {
			return nil, s.rejectLocked(event(r, u.ID, pattern, r.URL.Path, ""), err)
		}
		return result, nil
	}
	st, err := s.draft()
	if err != nil {
		return nil, err
	}
	response, err := fn(r, u, st)
	kid := ""
	if strings.Contains(pattern, "/keys/") {
		kid = r.PathValue("id")
	}
	ev := event(r, u.ID, pattern, r.URL.Path, kid)
	if key, ok := response.(issuedKey); ok {
		ev.KeyID = key.Key.ID
		ev.Target = key.Key.BucketID
	}
	if err != nil {
		ev.Result = "blocked"
		ev.Detail = err.Error()
		if saveErr := s.recordLocked(ev); saveErr != nil {
			return nil, saveErr
		}
		return nil, err
	}
	st.Events = append(st.Events, ev)
	return response, s.save(st)
}
