package platform

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"io/fs"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode"

	"steward/internal/auth"
	"steward/internal/objects"
)

type keyDraft struct {
	Inspection string    `json:"inspection,omitempty"`
	PromptIDs  []string  `json:"promptIds,omitempty"`
	BucketID   string    `json:"bucketId"`
	Prefix     string    `json:"prefix"`
	Mode       string    `json:"mode"`
	Protocol   string    `json:"protocol"`
	RuleIDs    []string  `json:"ruleIds"`
	ExpiresAt  time.Time `json:"expiresAt"`
	Note       string    `json:"note"`
}
type Key struct {
	keyDraft
	ID        string     `json:"id"`
	OwnerID   string     `json:"ownerId"`
	CreatedAt time.Time  `json:"createdAt"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
}
type issuedKey struct {
	Key    Key    `json:"key"`
	Secret string `json:"secret"`
}

func digest(v string) string {
	hash := sha256.Sum256([]byte(v))
	return hex.EncodeToString(hash[:])
}
func validPath(p string) bool {
	return len(p) <= 1024 && p != "." && fs.ValidPath(p) && !strings.ContainsRune(p, '\\') && strings.IndexFunc(p, unicode.IsControl) < 0
}
func (s *Server) registerKeys(mux *http.ServeMux) {
	s.handle(mux, "GET /api/v1/keys", false, func(_ *http.Request, u auth.User, st *State) (any, error) {
		keys := []Key{}
		for _, k := range st.Keys {
			if k.OwnerID == u.ID {
				keys = append(keys, k)
			}
		}
		sort.Slice(keys, func(i, j int) bool { return keys[i].CreatedAt.After(keys[j].CreatedAt) })
		return map[string]any{"keys": keys}, nil
	})
	s.handle(mux, "POST /api/v1/keys", false, func(r *http.Request, u auth.User, st *State) (any, error) {
		var in keyDraft
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		in.Note = strings.TrimSpace(in.Note)
		if in.Note == "" || len(in.Note) > 512 || !in.ExpiresAt.After(time.Now()) {
			return nil, bad(400, "请填写用途及将来的过期时间。")
		}
		if in.Protocol != "post" && in.Protocol != "s3" {
			return nil, bad(400, "请选择 HTTP POST 或 S3 协议。")
		}
		prefix := strings.TrimSpace(in.Prefix)
		in.Prefix = strings.TrimSuffix(prefix, "/")
		if prefix != "" && !validPath(in.Prefix) {
			return nil, bad(400, "请填写有效的桶内相对目录。")
		}
		b, ok := st.Buckets[in.BucketID]
		if !ok {
			return nil, bad(404, "桶不存在。")
		}
		rights := effective(st, u, b)
		switch in.Mode {
		case "read", "write", "readwrite":
		default:
			return nil, bad(400, "无效 Key 权限。")
		}
		if allows(in.Mode, true) && !allows(rights, true) || allows(in.Mode, false) && !allows(rights, false) {
			return nil, bad(403, "Key 权限超出账户的桶授权。")
		}
		if allows(in.Mode, true) {
			if err := validateUploadPolicy(st, in); err != nil {
				return nil, err
			}
		} else {
			in.RuleIDs = []string{}
		}
		key := Key{keyDraft: in, ID: "STW" + newID(), CreatedAt: time.Now().UTC(), OwnerID: u.ID}
		secret := rand.Text() + rand.Text()
		st.Keys[key.ID] = key
		if in.Protocol == "s3" {
			st.S3Secrets[key.ID] = secret
		} else {
			st.SecretHashes[key.ID] = digest(secret)
		}
		return issuedKey{key, secret}, nil
	})
	s.handle(mux, "PUT /api/v1/keys/{id}", false, func(r *http.Request, u auth.User, st *State) (any, error) {
		key, ok := st.Keys[r.PathValue("id")]
		if !ok || key.OwnerID != u.ID {
			return nil, bad(404, "Key 不存在。")
		}
		if key.RevokedAt != nil || !time.Now().Before(key.ExpiresAt) {
			return nil, bad(409, "只能更改有效的 Key。")
		}
		var patch struct {
			Note               string
			ExpiresAt          time.Time
			Inspection         string
			RuleIDs, PromptIDs []string
		}
		if err := decode(r, &patch); err != nil {
			return nil, err
		}
		mode := effective(st, u, st.Buckets[key.BucketID])
		if allows(key.Mode, true) && !allows(mode, true) || allows(key.Mode, false) && !allows(mode, false) {
			return nil, bad(403, "当前桶授权不足。")
		}
		key.Note = strings.TrimSpace(patch.Note)
		if key.Note == "" || len(key.Note) > 512 || !patch.ExpiresAt.After(time.Now()) {
			return nil, bad(400, "请填写用途和有效的过期时间。")
		}
		key.ExpiresAt = patch.ExpiresAt
		key.Inspection, key.RuleIDs, key.PromptIDs = patch.Inspection, patch.RuleIDs, patch.PromptIDs
		if allows(key.Mode, true) {
			if err := validateUploadPolicy(st, key.keyDraft); err != nil {
				return nil, err
			}
		}
		st.Keys[key.ID] = key
		return key, nil
	})
	s.handle(mux, "DELETE /api/v1/keys/{id}", false, func(r *http.Request, u auth.User, st *State) (any, error) {
		id := r.PathValue("id")
		key, ok := st.Keys[id]
		if !ok || key.OwnerID != u.ID {
			return nil, bad(404, "Key 不存在。")
		}
		if key.RevokedAt == nil {
			now := time.Now().UTC()
			key.RevokedAt = &now
			st.Keys[id] = key
			delete(st.SecretHashes, id)
			delete(st.S3Secrets, id)
		}
		return nil, nil
	})
}

func headers(st *State, ids []string) ([]objects.HeaderRule, error) {
	if len(ids) == 0 || len(ids) > 128 {
		return nil, bad(400, "请为写入选择有效的文件头审核规则。")
	}
	rules := make([]objects.HeaderRule, 0, len(ids))
	for _, id := range ids {
		r, ok := st.Rules[id]
		if !ok || !r.Enabled {
			return nil, bad(403, "所选文件头规则不可用。")
		}
		sig, err := hex.DecodeString(r.Signature)
		if err != nil || len(sig) == 0 {
			return nil, bad(500, "无效的文件头配置。")
		}
		rules = append(rules, objects.HeaderRule{ID: id, MIME: r.MIME, Signature: sig, Offset: r.Offset})
	}
	return rules, nil
}

type ticketRequest struct {
	Protocol  string `json:"-"`
	KeyID     string `json:"keyId"`
	Path      string `json:"path"`
	Operation string `json:"operation"`
}
type ticket struct {
	ticketRequest
	Until time.Time
}

func (s *Server) authorize(st *State, req ticketRequest) (Key, error) {
	k, ok := st.Keys[req.KeyID]
	if !ok || k.RevokedAt != nil || !time.Now().Before(k.ExpiresAt) {
		return Key{}, bad(403, "Key 无效、已撤销或已过期。")
	}
	protocol := req.Protocol
	if protocol == "" {
		protocol = "post"
	}
	if k.Protocol != protocol {
		return Key{}, bad(403, "接入协议与 Key 不符。")
	}
	if !validPath(req.Path) {
		return Key{}, bad(400, "对象路径无效。")
	}
	if k.Prefix != "" && !strings.HasPrefix(req.Path, k.Prefix+"/") {
		return Key{}, bad(403, "对象路径超出授权目录。")
	}
	if req.Operation != "upload" && req.Operation != "download" {
		return Key{}, bad(400, "操作必须为 upload 或 download。")
	}
	write := req.Operation == "upload"
	user, ok := s.auth.User(k.OwnerID)
	b, exists := st.Buckets[k.BucketID]
	if !ok || !exists || !allows(k.Mode, write) || !allows(effective(st, user, b), write) {
		return Key{}, bad(403, "缺少对象访问权限。")
	}
	if write {
		if err := validateUploadPolicy(st, k.keyDraft); err != nil {
			return Key{}, err
		}
	}
	return k, nil
}

func (s *Server) issueTicket(w http.ResponseWriter, r *http.Request) {
	var in ticketRequest
	if err := decode(r, &in); err != nil {
		fail(w, err)
		return
	}
	token, expires, err := s.createTicket(r, in)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "expiresAt": expires})
}

func (s *Server) createTicket(r *http.Request, in ticketRequest) (string, time.Time, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var zero time.Time
	key, ok := s.state.Keys[in.KeyID]
	// Supplying Authorization explicitly selects credential authentication.
	if r.Header.Get("Authorization") != "" {
		id, secret, authOK := r.BasicAuth()
		expected := s.state.SecretHashes[in.KeyID]
		if !authOK || !ok || id != key.ID || subtle.ConstantTimeCompare([]byte(digest(secret)), []byte(expected)) != 1 {
			return "", zero, s.rejectLocked(event(r, "", "ticket.denied", "tickets", ""), bad(401, "Key 凭据无效。"))
		}
	} else {
		user, loggedIn := s.auth.Current(r)
		if !loggedIn {
			return "", zero, s.rejectLocked(event(r, "", "ticket.denied", "tickets", ""), bad(401, "请登录或提供 Key 凭据。"))
		}
		if !ok || user.ID != key.OwnerID {
			return "", zero, s.rejectLocked(event(r, user.ID, "ticket.denied", "tickets", ""), bad(404, "Key 不存在。"))
		}
	}
	ev := event(r, key.OwnerID, "ticket."+in.Operation, in.Path, key.ID)
	if _, err := s.authorize(s.state, in); err != nil {
		return "", zero, s.rejectLocked(ev, err)
	}
	now := time.Now().UTC()
	for hash, t := range s.tickets {
		if !now.Before(t.Until) {
			delete(s.tickets, hash)
		}
	}
	if len(s.tickets) >= 10000 {
		return "", zero, bad(429, "尚未使用的票据过多，请稍后重试。")
	}
	until := now.Add(5 * time.Minute)
	if key.ExpiresAt.Before(until) {
		until = key.ExpiresAt
	}
	token := rand.Text() + rand.Text()
	if err := s.recordLocked(ev); err != nil {
		return "", zero, err
	}
	s.tickets[digest(token)] = ticket{in, until}
	return token, until, nil
}
func (s *Server) rejectLocked(ev Event, reason error) error {
	ev.Result = "blocked"
	ev.Detail = reason.Error()
	if err := s.recordLocked(ev); err != nil {
		return err
	}
	return reason
}

func validateUploadPolicy(st *State, key keyDraft) error {
	switch key.Inspection {
	case "ai":
		_, err := selectedAI(st, key.PromptIDs)
		return err
	case "header", "":
		_, err := headers(st, key.RuleIDs)
		return err
	default:
		return bad(400, "未知上传审核策略。")
	}
}
