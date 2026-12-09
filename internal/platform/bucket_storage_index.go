package platform

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"time"
)

type bucketIndexJob struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// Caller holds s.mu and will commit the draft before the worker can take its snapshot.
func (s *Server) enqueueIndex(st *State, id, actor string) error {
	b, ok := st.Buckets[id]
	if !ok {
		return bad(404, "桶不存在。")
	}
	if b.Mode != "remote" || b.Disabled {
		return bad(409, "只有已启用的远程桶可以索引。")
	}
	if s.bucketJobs == nil {
		s.bucketJobs = make(map[string]*bucketIndexJob)
	}
	if s.bucketJobs[id] != nil {
		return bad(409, "该桶正在索引。")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	job := &bucketIndexJob{cancel: cancel, done: make(chan struct{})}
	s.bucketJobs[id] = job
	now := time.Now().UTC()
	b.LastIndexAttempt = &now
	b.IndexStatus = "running"
	b.IndexError = ""
	st.Buckets[id] = b
	go s.performIndex(ctx, b, actor, job)
	return nil
}
func (s *Server) performIndex(ctx context.Context, b Bucket, actor string, job *bucketIndexJob) {
	defer close(job.done)
	defer job.cancel()
	s.mu.Lock()
	original, ok := s.state.Buckets[b.ID]
	if !ok || original.IndexStatus != "running" || original.LastIndexAttempt == nil || !original.LastIndexAttempt.Equal(*b.LastIndexAttempt) {
		delete(s.bucketJobs, b.ID)
		s.mu.Unlock()
		return
	}
	baseline := s.state.Files[b.ID]
	s.mu.Unlock()
	snapshot, scanErr := scanRemote(ctx, b)
	s.mu.Lock()
	defer s.mu.Unlock()
	defer delete(s.bucketJobs, b.ID)
	draft, e := s.draft()
	if e != nil {
		log.Printf("index: %v", e)
		return
	}
	current := draft.Buckets[b.ID]
	if ctx.Err() != nil {
		scanErr = ctx.Err()
	}
	now := time.Now().UTC()
	event := Event{ID: newID(), At: now, Actor: actor, Action: "bucket.index", Target: b.ID, Result: "success"}
	if scanErr != nil {
		current.IndexStatus = "failed"
		current.IndexError = scanErr.Error()
		if errors.Is(scanErr, context.Canceled) {
			current.IndexStatus = "cancelled"
			current.IndexError = "索引已取消。"
		}
		event.Result = "failure"
		event.Detail = current.IndexError
	} else {
		// Metadata is immutable after commit. Preserve files published while the list was in flight.
		for key, known := range s.state.Files[b.ID] {
			listed, found := snapshot[key]
			previous, existed := baseline[key]
			if !existed || previous.ETag != known.ETag || (found && listed.ETag == known.ETag && listed.Size == known.Size) {
				snapshot[key] = known
			}
		}
		for key, f := range snapshot {
			if f.DiscoveredAt.IsZero() {
				f.DiscoveredAt = now
				snapshot[key] = f
			}
		}
		current.IndexStatus = "ready"
		current.LastIndexedAt = &now
		current.IndexError = ""
		draft.Files[b.ID] = snapshot
		event.Detail = fmt.Sprintf("已索引 %d 个对象", len(snapshot))
	}
	draft.Buckets[b.ID] = current
	draft.Events = append(draft.Events, event)
	if e = s.save(draft); e != nil {
		log.Printf("index commit: %v", e)
	}
}
func (s *Server) StartBucketIndexer(ctx context.Context) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		s.scheduleBucketIndexes(time.Now())
		select {
		case <-ticker.C:
		case <-ctx.Done():
			s.mu.Lock()
			jobs := make([]*bucketIndexJob, 0, len(s.bucketJobs))
			for _, j := range s.bucketJobs {
				j.cancel()
				jobs = append(jobs, j)
			}
			s.mu.Unlock()
			for _, j := range jobs {
				<-j.done
			}
			return
		}
	}
}
func (s *Server) scheduleBucketIndexes(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, b := range s.state.Buckets {
		if b.Mode != "remote" || b.Disabled || s.bucketJobs[id] != nil {
			continue
		}
		if b.IndexStatus != "running" && b.LastIndexAttempt != nil && now.Sub(*b.LastIndexAttempt) < time.Duration(b.IndexMinutes)*time.Minute {
			continue
		}
		d, e := s.draft()
		if e == nil {
			e = s.enqueueIndex(d, id, "scheduler")
		}
		if e == nil {
			e = s.save(d)
		}
		if e != nil {
			log.Printf("schedule bucket index: %v", e)
		}
	}
}

func (s *Server) recoverStores() error {
	refs := map[string]bool{}
	for id, files := range s.state.Files {
		b, ok := s.state.Buckets[id]
		if !ok {
			return errors.New("unknown bucket in catalog")
		}
		for name, f := range files {
			if f.Path != name || !validPath(name) || f.Size < 0 {
				return errors.New("invalid file in catalog")
			}
			if b.Mode == "remote" && f.Hash == "" {
				continue
			}
			decoded, e := hex.DecodeString(f.Hash)
			if e != nil || len(decoded) != 32 || hex.EncodeToString(decoded) != f.Hash {
				return errors.New("invalid object reference in catalog")
			}
			if b.Mode != "remote" && b.DiskID == "" {
				refs[f.Hash] = true
			}
		}
	}
	if e := s.blobs.RecoverPublications(refs); e != nil {
		return e
	}
	if e := s.blobs.CleanQuarantine(); e != nil {
		return e
	}
	return s.recoverBucketStores()
}
