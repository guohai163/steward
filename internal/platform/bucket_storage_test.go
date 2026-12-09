package platform

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
)

type backendTransport func(*http.Request) (*http.Response, error)

func (f backendTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func mockBackend(t *testing.T, fn backendTransport) {
	t.Helper()
	old := s3HTTP
	s3HTTP = &http.Client{Transport: fn}
	t.Cleanup(func() { s3HTTP = old })
}
func s3Response(code int, body, tag string) *http.Response {
	h := http.Header{}
	if tag != "" {
		h.Set("ETag", tag)
	}
	return &http.Response{StatusCode: code, Header: h, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}
}
func TestRemoteReadWriteUsesSignedScopedRequests(t *testing.T) {
	b := Bucket{Mode: "remote", PhysicalBucket: "design", Endpoint: "https://backend.local", Region: "us-east-1", AccessKey: "test-ak", SecretKey: "test-sk"}
	payload := "example"
	d := sha256.Sum256([]byte(payload))
	f := File{Path: "相册/a + b.png", Size: int64(len(payload)), Hash: hex.EncodeToString(d[:]), MIME: "image/png"}
	mockBackend(t, func(r *http.Request) (*http.Response, error) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=test-ak/") || r.URL.Path != "/design/"+f.Path || !strings.Contains(r.URL.EscapedPath(), "%2B") {
			t.Error("wrong signature, bucket or escaped object path")
		}
		if r.Method == "PUT" {
			body, _ := io.ReadAll(r.Body)
			if string(body) != payload || r.Header.Get("If-None-Match") != "*" || r.Header.Get("X-Amz-Content-Sha256") != f.Hash {
				t.Error("unsafe remote write")
			}
			return s3Response(200, "", `"v1"`), nil
		}
		if r.Header.Get("If-Match") != `"v1"` {
			t.Error("missing snapshot version")
		}
		if r.Method == "GET" {
			return s3Response(200, payload, `"v1"`), nil
		}
		return s3Response(204, "", ""), nil
	})
	var err error
	f.ETag, err = putRemote(t.Context(), b, f, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	body, err := openRemote(t.Context(), b, f)
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	data, _ := io.ReadAll(body)
	if string(data) != payload {
		t.Fatal("wrong download")
	}
	if err = deleteRemoteIfMatch(t.Context(), b, f, f.ETag); err != nil {
		t.Fatal(err)
	}
}
func TestRemoteIndexKeepsLastCompleteSnapshot(t *testing.T) {
	dir := t.TempDir()
	users, err := auth.Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(dir, "shared"))
	if err != nil {
		t.Fatal(err)
	}
	defer blobs.Close()
	server, err := Open(dir, users, blobs, 1024)
	if err != nil {
		t.Fatal(err)
	}
	b := Bucket{Mode: "remote", ID: "remote-bucket", Name: "media.proxy", PhysicalBucket: "physical", Endpoint: "https://downstream.local", AccessKey: "test", SecretKey: "secret", Region: "us-east-1", IndexMinutes: 1}
	server.state.Buckets[b.ID] = b
	server.state.Files[b.ID] = map[string]File{}
	xmlObject := func(key string) string {
		return "<Contents><Key>" + key + "</Key><Size>30</Size><LastModified>2026-01-01T01:02:03Z</LastModified><ETag>&quot;tag&quot;</ETag></Contents>"
	}
	mode := "success"
	entered := make(chan struct{})
	mockBackend(t, func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/physical" || r.URL.Query().Get("list-type") != "2" {
			t.Errorf("unexpected S3 list request %s", r.URL.Path)
		}
		if mode == "cancel" {
			close(entered)
			<-r.Context().Done()
			return nil, r.Context().Err()
		}
		if mode == "empty" {
			return s3Response(200, "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", ""), nil
		}
		if r.URL.Query().Get("continuation-token") == "" {
			return s3Response(200, "<ListBucketResult><EncodingType>url</EncodingType>"+xmlObject("sub%2Fa+b.jpg")+"<IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken></ListBucketResult>", ""), nil
		}
		if mode == "error" {
			return s3Response(503, "", ""), nil
		}
		return s3Response(200, "<ListBucketResult>"+xmlObject("z.png")+"</ListBucketResult>", ""), nil
	})
	run := func(cancel bool) {
		t.Helper()
		server.mu.Lock()
		d, e := server.draft()
		if e != nil {
			server.mu.Unlock()
			t.Fatal(e)
		}
		e = server.enqueueIndex(d, b.ID, "admin")
		if e == nil {
			e = server.save(d)
		}
		job := server.bucketJobs[b.ID]
		server.mu.Unlock()
		if e != nil {
			t.Fatal(e)
		}
		if cancel {
			select {
			case <-entered:
				job.cancel()
			case <-time.After(2 * time.Second):
				t.Fatal("index did not start")
			}
		}
		select {
		case <-job.done:
		case <-time.After(2 * time.Second):
			t.Fatal("index did not finish")
		}
	}
	run(false)
	saved := server.state.Buckets[b.ID].LastIndexedAt
	if saved == nil || len(server.state.Files[b.ID]) != 2 || server.state.Files[b.ID]["sub/a+b.jpg"].DiscoveredAt.IsZero() {
		t.Fatal("incomplete paginated index")
	}
	for _, step := range []struct{ mode, status string }{{"error", "failed"}, {"cancel", "cancelled"}} {
		mode = step.mode
		run(mode == "cancel")
		current := server.state.Buckets[b.ID]
		if current.IndexStatus != step.status || !current.LastIndexedAt.Equal(*saved) || len(server.state.Files[b.ID]) != 2 {
			t.Fatalf("lost previous snapshot on %s", step.mode)
		}
	}
	// The startup recovery accepts metadata-only remote objects without local SHA-256 blobs.
	if err = server.recoverStores(); err != nil {
		t.Fatal(err)
	}
	// Repeat both the populated snapshot and a subsequent empty snapshot.
	// Only the first observation counts toward gross additions.
	for _, step := range []struct {
		mode    string
		balance int64
	}{{"success", 60}, {"empty", 0}, {"empty", 0}} {
		mode = step.mode
		run(false)
		row := usageTrend(server.state, b.ID, 1, time.Now())[0]
		if row.Count != 2 || row.Bytes != 60 || row.TotalBytes != step.balance || row.NetBytes != step.balance {
			t.Fatalf("wrong usage after %s index: %+v", mode, row)
		}
	}
}

func TestBucketControlledVolume(t *testing.T) {
	dir := t.TempDir()
	mount := filepath.Join(dir, "volume")
	if err := os.Mkdir(mount, 0700); err != nil {
		t.Fatal(err)
	}
	roots, _ := json.Marshal(map[string]string{"volume": mount})
	t.Setenv("STEWARD_STORAGE_ROOTS", string(roots))
	s := &Server{catalogPath: filepath.Join(dir, "catalog.json")}
	b := Bucket{ID: "bucket1", DiskID: "volume", LocalPath: "uploads/docs", Mode: "local"}
	store, done, err := s.prepareBucketStore(b, true)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	stage, err := store.Stage(context.Background(), bytes.NewReader([]byte("abc")), 3)
	if err != nil {
		t.Fatal(err)
	}
	defer stage.Discard()
	if _, err = stage.InspectHeaders([]objects.HeaderRule{{Signature: []byte("ab")}}); err != nil {
		t.Fatal(err)
	}
	if err = stage.Publish(); err != nil {
		t.Fatal(err)
	}
	if err = stage.FinishPublication(true); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(mount, b.LocalPath, b.ID, "blobs", stage.SHA256()))
	if err != nil || string(data) != "abc" {
		t.Fatal("local object on wrong volume", err)
	}
	b.LocalPath = "../outside"
	if _, _, err = s.prepareBucketStore(b, true); err == nil {
		t.Fatal("invalid mount relative path accepted")
	}
	disks, err := s.listDisks()
	if err != nil {
		t.Fatal(err)
	}
	if len(disks) != 2 || disks[0].Free <= 0 {
		t.Fatal(fmt.Sprint(disks))
	}
}
