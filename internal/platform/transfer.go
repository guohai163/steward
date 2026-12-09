package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"path"
	"reflect"
	"strconv"
	"strings"
	"time"

	"steward/internal/objects"
	"steward/internal/postgres"
)

func (s *Server) consume(r *http.Request) (ticket, Key, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(bearer) > 128 {
		return ticket{}, Key{}, s.rejectLocked(event(r, "", "transfer.denied", "transfer", ""), bad(401, "请提供有效的单次票据。"))
	}
	hash := digest(bearer)
	t, ok := s.tickets[hash]
	if !ok {
		return ticket{}, Key{}, s.rejectLocked(event(r, "", "transfer.denied", "transfer", ""), bad(401, "票据无效或已使用。"))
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
		s.download(r.Context(), w, ev, t)
		return
	}
	f, err := s.receiveUpload(r.Context(), r.Body, ev, t, "")
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 201, f)
}
func (s *Server) receiveUpload(ctx context.Context, body io.Reader, ev Event, t ticket, expectedHash string) (File, error) {
	s.mu.Lock()
	key, err := s.authorize(s.state, t.ticketRequest)
	bucket := s.state.Buckets[key.BucketID]
	var plan AIPlan
	if err == nil && key.Inspection == "ai" {
		plan, err = selectedAI(s.state, key.PromptIDs)
	}
	s.mu.Unlock()
	reject := func(err error) (File, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		return File{}, s.rejectLocked(ev, err)
	}
	if err != nil {
		return reject(err)
	}
	store, done, err := s.bucketObjectStore(bucket)
	if err != nil {
		return reject(err)
	}
	defer done()
	staged, err := store.Stage(ctx, body, s.maxUpload)
	if err != nil {
		if errors.Is(err, objects.ErrTooLarge) {
			err = bad(413, "文件超出单次上传限制。")
		}
		return reject(err)
	}
	defer staged.Discard()
	if expectedHash != "" && staged.SHA256() != expectedHash {
		return reject(bad(400, "文件摘要与签名不匹配。"))
	}
	review := Review{BucketID: bucket.ID, File: File{Path: t.Path, Hash: staged.SHA256(), Size: staged.Size(), CreatedAt: time.Now().UTC(), OwnerID: key.OwnerID, Inspection: "pending"}}
	s.mu.Lock()
	if s.inflight == nil {
		s.inflight = map[string]Review{}
	}
	s.inflight[ev.ID] = review
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.inflight, ev.ID); s.mu.Unlock() }()
	var detected string
	if len(plan) > 0 {
		detected, err = plan.Inspect(ctx, staged)
		if err != nil {
			review.File.Inspection = "blocked"
			ev.Review = &review
			return reject(err)
		}
	}
	return s.finishUpload(ctx, ev, t, staged, detected, plan)
}
func (s *Server) finishUpload(ctx context.Context, ev Event, t ticket, staged *objects.Staged, detected string, plan AIPlan) (File, error) {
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
	var matched objects.HeaderRule
	if key.Inspection == "ai" {
		current, err := selectedAI(s.state, key.PromptIDs)
		if err != nil || len(plan) == 0 || !reflect.DeepEqual(current, plan) {
			return deny(bad(409, "审核配置已变更，请重试。"))
		}
		matched.MIME = detected
		matched.ID = "ai:" + strings.Join(key.PromptIDs, ",")
	} else {
		if plan != nil {
			return deny(bad(409, "审核配置已变更，请重试。"))
		}
		rules, err := headers(s.state, key.RuleIDs)
		if err != nil {
			return deny(err)
		}
		matched, err = staged.InspectHeaders(rules)
		if errors.Is(err, objects.ErrRejected) {
			ev.Review = &Review{BucketID: b.ID, File: File{Path: t.Path, Hash: staged.SHA256(), Size: staged.Size(), CreatedAt: time.Now().UTC(), OwnerID: key.OwnerID, Inspection: "blocked"}}
			return deny(bad(422, "文件头未匹配允许的类型。"))
		}
		if err != nil {
			return deny(err)
		}
	}
	st, err := s.draft()
	if err != nil {
		return File{}, err
	}
	f := File{Path: t.Path, Hash: staged.SHA256(), MIME: matched.MIME, OwnerID: key.OwnerID, Size: staged.Size(), CreatedAt: time.Now().UTC()}
	if st.Files[b.ID] == nil {
		st.Files[b.ID] = map[string]File{}
	}
	ev.Detail = fmt.Sprintf("%s · %d bytes · sha256 %s", matched.ID, f.Size, f.Hash)
	f.Inspection = "passed"
	st.Files[b.ID][t.Path] = f
	ev.Review = &Review{BucketID: b.ID, File: f}
	st.Events = append(st.Events, ev)
	if b.Mode == "remote" {
		body, err := staged.OpenApproved()
		if err != nil {
			return deny(err)
		}
		defer body.Close()
		etag, err := putRemote(ctx, b, f, body)
		if err != nil {
			return deny(err)
		}
		f.ETag = etag
		f.DiscoveredAt = f.CreatedAt
		st.Files[b.ID][f.Path] = f
		if err := s.save(st); err != nil {
			if s.state != st && !errors.Is(err, postgres.ErrCommitUnknown) {
				cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				err = errors.Join(err, deleteRemoteIfMatch(cleanup, b, f, etag))
			}
			return File{}, err
		}
		return f, nil
	}
	rollback := func() error {
		// A failed catalog write may concern a duplicate stored by another bucket.
		for id, entries := range s.state.Files {
			if b.DiskID != "" && id != b.ID || b.DiskID == "" && (s.state.Buckets[id].DiskID != "" || s.state.Buckets[id].Mode == "remote") {
				continue
			}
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
		if s.state != st && !errors.Is(err, postgres.ErrCommitUnknown) {
			// The catalog rejected this change. Existing references remain authoritative.
			return File{}, errors.Join(err, rollback())
		}
		// Keep the marker whenever the catalog may have committed. On restart,
		// the database determines whether this object still has a reference.
		return File{}, err
	}
	if err := staged.FinishPublication(true); err != nil {
		log.Printf("清理已提交对象 %s 的发布记录: %v", f.Hash, err)
	}
	return f, nil
}

func (s *Server) openData(ctx context.Context, ev Event, t ticket) (io.ReadCloser, File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key, err := s.authorize(s.state, t.ticketRequest)
	if err != nil {
		return nil, File{}, s.rejectLocked(ev, err)
	}
	return s.openFileLocked(ctx, ev, s.state.Buckets[key.BucketID], t.Path)
}
func (s *Server) openFileLocked(ctx context.Context, ev Event, b Bucket, name string) (io.ReadCloser, File, error) {
	f, ok := s.state.Files[b.ID][name]
	if !ok {
		return nil, File{}, s.rejectLocked(ev, bad(404, "文件不存在。"))
	}
	var blob io.ReadCloser
	var err error
	if b.Mode == "remote" {
		blob, err = openRemote(ctx, b, f)
	} else {
		var store *objects.Store
		var done func()
		store, done, err = s.bucketObjectStore(b)
		if err == nil {
			blob, err = store.Open(f.Hash)
			done()
		}
	}
	if err != nil {
		return nil, File{}, s.rejectLocked(ev, err)
	}
	ev.Detail = "授权读取 " + f.Path + " " + f.Hash
	if err = s.recordLocked(ev); err != nil {
		blob.Close()
		return nil, File{}, err
	}
	return blob, f, nil
}
func (s *Server) download(ctx context.Context, w http.ResponseWriter, ev Event, t ticket) {
	blob, f, err := s.openData(ctx, ev, t)
	if err != nil {
		fail(w, err)
		return
	}
	s.sendFile(w, ev, blob, f)
}
func (s *Server) sendFile(w http.ResponseWriter, ev Event, blob io.ReadCloser, f File) {
	defer blob.Close()
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(f.Path)}))
	w.Header().Set("Content-Type", f.MIME)
	w.Header().Set("Content-Length", strconv.FormatInt(f.Size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if _, err := io.Copy(w, blob); err != nil {
		s.interruptedDownload(ev, "download.interrupted")
	}
}

func (s *Server) interruptedDownload(ev Event, action string) {
	ev.ID, ev.At = newID(), time.Now().UTC()
	ev.Result, ev.Action, ev.Detail = "failure", action, "传输中断"
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recordLocked(ev); err != nil {
		log.Printf("persist interrupted download: %v", err)
	}
}
