package objects

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
)

func newStore(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return s, dir
}

func stage(t *testing.T, s *Store, data string) *Staged {
	t.Helper()
	u, err := s.Stage(t.Context(), strings.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := u.Discard(); err != nil {
			t.Error(err)
		}
	})
	return u
}

var pdfRule = HeaderRule{ID: "pdf", MIME: "application/pdf", Offset: 2, Signature: []byte("%PDF-")}

const sample = "01%PDF-test"

func TestIsolationAndPublication(t *testing.T) {
	s, dir := newStore(t)
	u := stage(t, s, sample)
	if u.SHA256() != fmt.Sprintf("%x", sha256.Sum256([]byte(sample))) || u.Size() != int64(len(sample)) {
		t.Fatal("incorrect identity or size")
	}
	if _, err := s.Open(u.SHA256()); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("unpublished blob visible: %v", err)
	}
	if err := u.Publish(); !errors.Is(err, ErrNotInspected) {
		t.Fatalf("publication accepted without inspection: %v", err)
	}
	if got, err := u.InspectHeaders([]HeaderRule{pdfRule}); err != nil || got.ID != pdfRule.ID {
		t.Fatalf("inspection %v: %v", got, err)
	}
	if _, err := u.InspectHeaders(nil); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	if err := u.Publish(); !errors.Is(err, ErrNotInspected) {
		t.Fatalf("stale approval: %v", err)
	}
	if _, err := u.InspectHeaders([]HeaderRule{pdfRule}); err != nil {
		t.Fatal(err)
	}
	if err := u.Publish(); err != nil {
		t.Fatal(err)
	}
	if err := u.Publish(); err != nil {
		t.Fatal(err)
	}
	if err := u.FinishPublication(true); err != nil {
		t.Fatal(err)
	}
	if err := u.Discard(); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(filepath.Join(dir, "quarantine"))
	if err != nil || len(files) != 0 {
		t.Fatalf("leftover staging files: %v, %v", files, err)
	}
	f, err := s.Open(u.SHA256())
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil || string(data) != sample {
		t.Fatalf("got %q: %v", data, err)
	}
}

func TestBoundsAndCleanup(t *testing.T) {
	s, dir := newStore(t)
	for _, tc := range []struct {
		src   io.Reader
		limit int64
		want  error
	}{
		{strings.NewReader("1"), 0, ErrTooLarge},
		{strings.NewReader(sample), int64(len(sample) - 1), ErrTooLarge},
		{iotest.ErrReader(io.ErrUnexpectedEOF), 4, io.ErrUnexpectedEOF},
	} {
		if _, err := s.Stage(t.Context(), tc.src, tc.limit); !errors.Is(err, tc.want) {
			t.Errorf("got %v, want %v", err, tc.want)
		}
	}
	files, err := os.ReadDir(filepath.Join(dir, "quarantine"))
	if err != nil || len(files) != 0 {
		t.Fatalf("leftover staging files: %v, %v", files, err)
	}
	for range maxStaged {
		stage(t, s, "")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.Stage(ctx, strings.NewReader("z"), 1); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestConcurrentPublicationDoesNotReplace(t *testing.T) {
	s, dir := newStore(t)
	var wg sync.WaitGroup
	var digest string
	for range 4 {
		u := stage(t, s, sample)
		digest = u.SHA256()
		wg.Go(func() {
			if _, err := u.InspectHeaders([]HeaderRule{pdfRule}); err != nil {
				t.Error(err)
				return
			}
			if err := u.Publish(); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	files, err := os.ReadDir(filepath.Join(dir, "blobs"))
	if err != nil || len(files) != 1 || files[0].Name() != digest {
		t.Fatalf("unexpected blobs %v: %v", files, err)
	}
	u := stage(t, s, sample+"2")
	if _, err := u.InspectHeaders([]HeaderRule{pdfRule}); err != nil {
		t.Fatal(err)
	}
	conflict := filepath.Join(dir, "blobs", u.SHA256())
	if err := os.WriteFile(conflict, []byte("corrupt-existing"), 0400); err != nil {
		t.Fatal(err)
	}
	if err := u.Publish(); err == nil {
		t.Fatal("existing corrupt blob silently reused")
	}
	got, err := os.ReadFile(conflict)
	if err != nil || string(got) != "corrupt-existing" {
		t.Fatal("existing blob replaced", err)
	}
}

func TestRecoveryAndControlledPaths(t *testing.T) {
	s, dir := newStore(t)
	if _, err := s.Open("../quarantine/upload-abc"); !errors.Is(err, fs.ErrInvalid) {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "quarantine", "upload-interrupted"), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.CleanQuarantine(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "quarantine", "upload-interrupted")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal(err)
	}
	for _, sub := range []string{"blobs", "quarantine"} {
		base := t.TempDir()
		if err := os.Symlink(t.TempDir(), filepath.Join(base, sub)); err != nil {
			t.Fatal(err)
		}
		if other, err := New(base); err == nil {
			other.Close()
			t.Fatalf("accepted symlink for %s", sub)
		}
	}
}

func TestInvalidHeaders(t *testing.T) {
	s, _ := newStore(t)
	u := stage(t, s, sample)
	for _, rule := range []HeaderRule{
		{}, {Offset: -1, Signature: []byte("1")}, {Offset: 200, Signature: []byte("1")},
		{Offset: 0, Signature: []byte("%PDF-")}, {Offset: 9, Signature: []byte("long suffix")},
	} {
		if _, err := u.InspectHeaders([]HeaderRule{rule}); !errors.Is(err, ErrRejected) {
			t.Fatalf("rule %+v: %v", rule, err)
		}
	}
}

func TestRecoveryAfterInterruptedPublication(t *testing.T) {
	s, dir := newStore(t)
	stageApproved := func(data string) *Staged {
		t.Helper()
		u := stage(t, s, data)
		if _, err := u.InspectHeaders([]HeaderRule{pdfRule}); err != nil {
			t.Fatal(err)
		}
		if err := u.Publish(); err != nil {
			t.Fatal(err)
		}
		if err := u.Discard(); err != nil {
			t.Fatal(err)
		}
		return u
	}
	committed := stageApproved(sample)
	orphan := stageApproved(sample + "orphan")
	duplicate := stageApproved(sample)
	// A preexisting file with the right digest at its path but another inode
	// must remain untouched even when a duplicate upload never commits.
	preexisting := sample + "operator"
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(preexisting)))
	if err := os.WriteFile(filepath.Join(dir, "blobs", digest), []byte(preexisting), 0400); err != nil {
		t.Fatal(err)
	}
	stageApproved(preexisting)
	if err := s.CleanQuarantine(); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.HasPendingPublications(); err != nil || !pending {
		t.Fatal("lost publication journal", err)
	}
	references := map[string]bool{duplicate.SHA256(): true}
	if err := s.RecoverPublications(nil); err == nil {
		t.Fatal("accepted missing catalog")
	}
	if err := s.RecoverPublications(references); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.HasPendingPublications(); err != nil || pending {
		t.Fatal("leftover publication journals", err)
	}
	if _, err := s.Open(orphan.SHA256()); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("orphan survived", err)
	}
	for _, id := range []string{committed.SHA256(), digest} {
		f, err := s.Open(id)
		if err != nil {
			t.Fatal("referenced or preexisting file removed", err)
		}
		f.Close()
	}
	if err := s.RecoverPublications(references); err != nil {
		t.Fatal(err)
	}
}
