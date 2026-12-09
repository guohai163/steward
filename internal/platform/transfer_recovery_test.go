package platform

import (
	"errors"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
)

func TestCatalogCommitFailureReclaimsOnlyNewBlob(t *testing.T) {
	dir := t.TempDir()
	users, err := auth.Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	admin, err := users.Bootstrap("Root", "root@example.test", "Ax7!"+strings.Repeat("q", 28), "")
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(dir, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { blobs.Close() })
	s, err := Open(dir, users, blobs, 1024)
	if err != nil {
		t.Fatal(err)
	}
	for _, bucket := range []string{"origin", "copy"} {
		s.state.Buckets[bucket] = Bucket{ID: bucket, Name: bucket}
		s.state.Keys[bucket] = Key{ID: bucket, OwnerID: admin.User.ID, keyDraft: keyDraft{BucketID: bucket, Mode: "write", Protocol: "post", RuleIDs: []string{"header-pdf"}, ExpiresAt: time.Now().Add(time.Hour)}}
	}
	upload := func(bucket, name, body string) (string, error) {
		t.Helper()
		u, err := blobs.Stage(t.Context(), strings.NewReader(body), 1024)
		if err != nil {
			t.Fatal(err)
		}
		defer u.Discard()
		request := ticket{ticketRequest: ticketRequest{KeyID: bucket, Path: name, Operation: "upload"}}
		_, err = s.publish(Event{}, request, u)
		return u.SHA256(), err
	}
	shared, err := upload("origin", "one.pdf", "%PDF-shared")
	if err != nil {
		t.Fatal(err)
	}
	s.catalogPath = filepath.Join(dir, "missing-parent", "catalog.json")
	if _, err := upload("copy", "two.pdf", "%PDF-shared"); err == nil {
		t.Fatal("expected catalog save failure")
	}
	f, err := blobs.Open(shared)
	if err != nil {
		t.Fatal("lost shared body", err)
	}
	f.Close()
	fresh, err := upload("copy", "new.pdf", "%PDF-new")
	if err == nil {
		t.Fatal("expected catalog save failure")
	}
	if _, err := blobs.Open(fresh); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("unreferenced body remained", err)
	}
	if len(s.state.Files["copy"]) != 0 {
		t.Fatal("uncommitted metadata became visible")
	}
	if marked, err := blobs.HasPendingPublications(); err != nil || marked {
		t.Fatal("pending markers after completed rollback", err)
	}
}
