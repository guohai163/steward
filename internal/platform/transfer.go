package platform

import (
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"steward/internal/objects"
)

func (s *Server) consume(r *http.Request) (ticket, Key, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(bearer) > 128 {
		return ticket{}, Key{}, bad(401, "请提供有效的单次票据。")
	}
	hash := digest(bearer)
	t, ok := s.tickets[hash]
	if !ok {
		return ticket{}, Key{}, bad(401, "票据无效或已使用。")
	}
	delete(s.tickets, hash)
	key := s.state.Keys[t.KeyID]
	ev := event(r, key.OwnerID, t.Operation, t.Path, t.KeyID)
	if !time.Now().Before(t.Until) {
		return t, key, s.rejectLocked(ev, bad(401, "票据已过期。"))
	}
	key, err := s.authorize(s.state, t.ticketRequest)
	if err != nil {
		return t, key, s.rejectLocked(ev, err)
	}
	return t, key, nil
}

func (s *Server) transfer(w http.ResponseWriter, r *http.Request) {
	t, key, err := s.consume(r)
	if err != nil {
		fail(w, err)
		return
	}
	ev := event(r, key.OwnerID, t.Operation, t.Path, key.ID)
	if t.Operation == "download" {
		s.download(w, ev, t)
		return
	}
	staged, err := s.blobs.Stage(r.Context(), r.Body, s.maxUpload)
	if err != nil {
		if errors.Is(err, objects.ErrTooLarge) {
			err = bad(413, "文件超出单次上传限制。")
		}
		s.mu.Lock()
		err = s.rejectLocked(ev, err)
		s.mu.Unlock()
		fail(w, err)
		return
	}
	defer staged.Discard()
	f, err := s.publish(ev, t, staged)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 201, f)
}

func (s *Server) publish(ev Event, t ticket, staged *objects.Staged) (File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	deny := func(err error) (File, error) { return File{}, s.rejectLocked(ev, err) }
	// A slow upload may outlive its key or a grant/rule change. Revalidate immediately before publication.
	key, err := s.authorize(s.state, t.ticketRequest)
	if err != nil {
		return deny(err)
	}
	files := s.state.Files[key.BucketID]
	if _, exists := files[t.Path]; exists {
		return deny(bad(409, "同名文件已存在。"))
	}
	b := s.state.Buckets[key.BucketID]
	if b.Quota > 0 {
		remaining := b.Quota
		for _, file := range files {
			remaining -= file.Size
		}
		if staged.Size() > remaining {
			return deny(bad(409, "存储桶剩余配额不足。"))
		}
	}
	rules, err := headers(s.state, key.RuleIDs)
	if err != nil {
		return deny(err)
	}
	matched, err := staged.InspectHeaders(rules)
	if errors.Is(err, objects.ErrRejected) {
		return deny(bad(422, "文件头未匹配允许的类型。"))
	}
	if err != nil {
		return deny(err)
	}
	st, err := s.draft()
	if err != nil {
		return File{}, err
	}
	f := File{Path: t.Path, Hash: staged.SHA256(), MIME: matched.MIME, OwnerID: key.OwnerID, Size: staged.Size(), CreatedAt: time.Now().UTC()}
	if st.Files[b.ID] == nil {
		st.Files[b.ID] = map[string]File{}
	}
	st.Files[b.ID][t.Path] = f
	ev.Detail = fmt.Sprintf("%s · %d bytes · sha256 %s", matched.ID, f.Size, f.Hash)
	st.Events = append(st.Events, ev)
	rollback := func() error {
		// A failed catalog write may concern a duplicate stored by another bucket.
		for _, entries := range s.state.Files {
			for _, existing := range entries {
				if existing.Hash == f.Hash {
					return staged.FinishPublication(true)
				}
			}
		}
		return staged.FinishPublication(false)
	}
	if err := staged.Publish(); err != nil {
		return deny(errors.Join(err, rollback()))
	}
	if err := s.save(st); err != nil {
		if s.state != st {
			// Rename has not committed. The old catalog and reference set are definitive.
			return File{}, errors.Join(err, rollback())
		}
		// If rename succeeded but the directory sync failed, leave the durable
		// marker. Recovery follows whichever catalog survived the restart.
		return File{}, err
	}
	if err := staged.FinishPublication(true); err != nil {
		log.Printf("清理已提交对象 %s 的发布记录: %v", f.Hash, err)
	}
	return f, nil
}

func (s *Server) openDownload(ev Event, t ticket) (*os.File, File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key, err := s.authorize(s.state, t.ticketRequest)
	if err != nil {
		return nil, File{}, s.rejectLocked(ev, err)
	}
	f, ok := s.state.Files[key.BucketID][t.Path]
	if !ok {
		return nil, File{}, s.rejectLocked(ev, bad(404, "文件不存在。"))
	}
	blob, err := s.blobs.Open(f.Hash)
	if err != nil {
		return nil, File{}, s.rejectLocked(ev, err)
	}
	ev.Detail = "授权读取 sha256 " + f.Hash
	if err := s.recordLocked(ev); err != nil {
		blob.Close()
		return nil, File{}, err
	}
	return blob, f, nil
}
func (s *Server) download(w http.ResponseWriter, ev Event, t ticket) {
	blob, f, err := s.openDownload(ev, t)
	if err != nil {
		fail(w, err)
		return
	}
	defer blob.Close()
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(f.Path)}))
	w.Header().Set("Content-Type", f.MIME)
	w.Header().Set("Content-Length", strconv.FormatInt(f.Size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if _, err := io.Copy(w, blob); err != nil {
		ev.Result = "failure"
		ev.Action = "download.interrupted"
		ev.Detail = "传输中断"
		s.mu.Lock()
		defer s.mu.Unlock()
		_ = s.recordLocked(ev)
	}
}
