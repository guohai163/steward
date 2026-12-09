package platform

import (
	"database/sql"
	"errors"
	"io/fs"
	"net/http"
	"path/filepath"
	"steward/internal/postgres"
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
		_, err = s.finishUpload(t.Context(), Event{}, request, u, "", nil)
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

type uncertainCatalog struct{ unknown bool }

func (c *uncertainCatalog) Tx(func(*sql.Tx) error) error {
	c.unknown = true
	return postgres.ErrCommitUnknown
}
func (c *uncertainCatalog) Writable() error {
	if c.unknown {
		return postgres.ErrCommitUnknown
	}
	return nil
}

func TestUncertainCommitPreservesPublishedObject(t *testing.T) {
	for _, mode := range []string{"local", "remote"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			users, err := auth.Open(dir, false)
			if err != nil {
				t.Fatal(err)
			}
			admin, err := users.Bootstrap("Root", "owner@example.test", "Strong!1"+strings.Repeat("x", 24), "")
			if err != nil {
				t.Fatal(err)
			}
			blobs, err := objects.New(filepath.Join(dir, "objects"))
			if err != nil {
				t.Fatal(err)
			}
			defer blobs.Close()
			s, err := Open(dir, users, blobs, 1024)
			if err != nil {
				t.Fatal(err)
			}
			s.pg = &uncertainCatalog{}
			b := Bucket{ID: "b", Name: "docs", Mode: mode, PhysicalBucket: "objects", Region: "us-east-1", Endpoint: "https://s3.example.test", AccessKey: "fixture", SecretKey: "fixture"}
			s.state.Buckets[b.ID] = b
			s.state.Keys["key"] = Key{ID: "key", OwnerID: admin.User.ID, keyDraft: keyDraft{BucketID: b.ID, Mode: "write", Protocol: "post", RuleIDs: []string{"header-pdf"}, ExpiresAt: time.Now().Add(time.Hour)}}
			puts := 0
			mockBackend(t, func(r *http.Request) (*http.Response, error) {
				if r.Method != "PUT" {
					t.Fatalf("unexpected compensation %s", r.Method)
				}
				puts++
				return s3Response(200, "", `"etag1"`), nil
			})
			stage, err := blobs.Stage(t.Context(), strings.NewReader("%PDF-unit-test"), 1024)
			if err != nil {
				t.Fatal(err)
			}
			_, err = s.finishUpload(t.Context(), Event{ID: "event"}, ticket{ticketRequest: ticketRequest{KeyID: "key", Path: "doc.pdf", Operation: "upload"}}, stage, "", nil)
			if !errors.Is(err, postgres.ErrCommitUnknown) {
				t.Fatal(err)
			}
			if err = stage.Discard(); err != nil {
				t.Fatal(err)
			}
			if _, ok := s.state.Files[b.ID]["doc.pdf"]; ok {
				t.Fatal("unconfirmed snapshot exposed")
			}
			if _, err = s.draft(); !errors.Is(err, postgres.ErrCommitUnknown) {
				t.Fatal("stale snapshot still writable")
			}
			if mode == "remote" {
				if puts != 1 {
					t.Fatal("unexpected number of remote writes", puts)
				}
				return
			}
			marked, err := blobs.HasPendingPublications()
			if err != nil || !marked {
				t.Fatal("lost recovery marker", err)
			}
			// Simulate restart after PG really committed: the reference now
			// protects the published bytes and resolves the uncertain marker.
			if err = blobs.RecoverPublications(map[string]bool{stage.SHA256(): true}); err != nil {
				t.Fatal(err)
			}
			f, err := blobs.Open(stage.SHA256())
			if err != nil {
				t.Fatal("lost durable content", err)
			}
			f.Close()
		})
	}
}
