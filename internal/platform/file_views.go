package platform

import (
	"net/http"
	"slices"
	"strconv"
	"strings"

	"steward/internal/auth"
)

type Review struct {
	BucketID string `json:"bucketId"`
	File     File   `json:"file"`
}

// Only indexed or published metadata authorizes a download. Reviews provide a
// read-only status for the file browser while an object is held or rejected.
func (s *Server) directory(r *http.Request, user auth.User, st *State) (any, error) {
	id := r.PathValue("id")
	b, ok := st.Buckets[id]
	if !ok {
		return nil, bad(404, "桶不存在。")
	}
	if !allows(effective(st, user, b), false) {
		return nil, bad(403, "没有读取此桶的权限。")
	}
	p := r.URL.Query()
	latest := make(map[string]File, len(st.Files[id]))
	if p.Get("tree") == "1" || p.Get("inspection") != "" {
		for _, ev := range st.Events {
			if rev := ev.Review; rev != nil && rev.BucketID == id {
				// A later release supersedes the previous rejection even if a remote
				// object subsequently disappears from the next snapshot.
				if rev.File.Inspection == "blocked" {
					latest[rev.File.Path] = rev.File
				} else {
					delete(latest, rev.File.Path)
				}
			}
		}
		for _, rev := range s.inflight {
			if rev.BucketID == id {
				latest[rev.File.Path] = rev.File
			}
		}
	}
	for name, f := range st.Files[id] {
		if f.Inspection == "" {
			f.Inspection = "passed"
			if f.Hash == "" && b.Mode == "remote" {
				f.Inspection = "indexed"
			}
		}
		latest[name] = f
	}
	items := make([]File, 0, len(latest))
	folders := map[string]bool{}
	prefix := p.Get("prefix")
	if prefix != "" {
		prefix = strings.TrimSuffix(prefix, "/") + "/"
		if !validPath(strings.TrimSuffix(prefix, "/")) {
			return nil, bad(400, "目录无效。")
		}
	}
	query := strings.ToLower(p.Get("q"))
	status := p.Get("inspection")
	for name, f := range latest {
		if !strings.HasPrefix(name, prefix) || !strings.Contains(strings.ToLower(name), query) || status != "" && f.Inspection != status {
			continue
		}
		if tail := strings.TrimPrefix(name, prefix); strings.Contains(tail, "/") && p.Get("tree") == "1" && query == "" {
			folders[prefix+strings.SplitN(tail, "/", 2)[0]+"/"] = true
			continue
		}
		items = append(items, f)
	}
	slices.SortFunc(items, func(a, b File) int { return strings.Compare(a.Path, b.Path) })
	dirs := make([]string, 0, len(folders))
	for d := range folders {
		dirs = append(dirs, d)
	}
	slices.Sort(dirs)
	total := len(items)
	if v := p.Get("page"); v != "" {
		page, err := strconv.Atoi(v)
		if err != nil || page < 1 || page > 1e7 {
			return nil, bad(400, "页码无效。")
		}
		offset := min((page-1)*20, total)
		items = items[offset:min(offset+20, total)]
	}
	return map[string]any{"files": items, "directories": dirs, "total": total}, nil
}
func (s *Server) probeHeader(w http.ResponseWriter, r *http.Request) {
	u, ok := s.auth.Require(w, r, true)
	if !ok {
		return
	}
	stage, err := s.blobs.Stage(r.Context(), r.Body, s.maxUpload)
	if err != nil {
		fail(w, bad(400, "样本读取失败或超过大小限制。"))
		return
	}
	defer stage.Discard()
	s.mu.Lock()
	defer s.mu.Unlock()
	names := []string{}
	for id, rule := range s.state.Rules {
		if !rule.Enabled {
			continue
		}
		rs, err := headers(s.state, []string{id})
		if err != nil {
			fail(w, err)
			return
		}
		if _, err = stage.InspectHeaders(rs); err == nil {
			names = append(names, rule.Name)
		}
	}
	slices.Sort(names)
	ev := event(r, u.ID, "rules.verify", stage.SHA256(), "")
	if err := s.recordLocked(ev); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"matches": names})
}
