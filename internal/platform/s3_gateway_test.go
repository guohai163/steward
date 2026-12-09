package platform

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"steward/internal/auth"
	"steward/internal/objects"
)

func TestS3SignedObjectWorkflow(t *testing.T) {
	data := t.TempDir()
	users, err := auth.Open(data, false)
	if err != nil {
		t.Fatal(err)
	}
	a, err := users.Bootstrap("Root", "root@example.test", "Ab7!"+strings.Repeat("q", 28), "")
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(data, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	defer blobs.Close()
	s, err := Open(data, users, blobs, 8192)
	if err != nil {
		t.Fatal(err)
	}
	key := Key{ID: "S3-fixture", OwnerID: a.User.ID, keyDraft: keyDraft{BucketID: "bucket", Prefix: "reports", Mode: "readwrite", Protocol: "s3", RuleIDs: []string{"header-pdf"}, ExpiresAt: time.Now().Add(time.Hour)}}
	s.state.Keys[key.ID] = key
	s.state.Buckets["bucket"] = Bucket{ID: "bucket", Name: "reports-bucket"}
	s.state.S3Secrets[key.ID] = "local-fixture-secret"
	sign := func(method, path string, body []byte, hash string, at time.Time) *http.Request {
		t.Helper()
		r := httptest.NewRequest(method, "http://localhost:8080/s3/"+path, bytes.NewReader(body))
		if hash == "" {
			digest := sha256.Sum256(body)
			hash = hex.EncodeToString(digest[:])
		}
		r.Header.Set("X-Amz-Content-Sha256", hash)
		creds := aws.Credentials{AccessKeyID: key.ID, SecretAccessKey: "local-fixture-secret"}
		if err := v4.NewSigner().SignHTTP(t.Context(), creds, r, hash, "s3", "us-east-1", at, func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true }); err != nil {
			t.Fatal(err)
		}
		return r
	}
	h := s.Handler()
	send := func(r *http.Request, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s returned %d, want %d: %s", r.Method, r.URL.Path, w.Code, status, w.Body.String())
		}
		return w
	}
	now := time.Now().UTC()
	pdf := []byte("%PDF-1.7\nexample")
	object := "reports-bucket/reports/%E6%96%87%20%E6%A1%A3.pdf"
	send(sign("PUT", object, pdf, "", now), 200)
	w := send(sign("GET", object, nil, "UNSIGNED-PAYLOAD", now), 200)
	if !bytes.Equal(w.Body.Bytes(), pdf) {
		t.Fatal("bytes changed")
	}
	w = send(sign("HEAD", object, nil, "", now), 200)
	if w.Body.Len() != 0 || w.Header().Get("Content-Type") != "application/pdf" {
		t.Fatal("incorrect HEAD response")
	}
	w = send(sign("GET", "reports-bucket?list-type=2&prefix=reports%2F", nil, "", now), 200)
	var listing s3Listing
	if err := xml.Unmarshal(w.Body.Bytes(), &listing); err != nil || len(listing.Contents) != 1 || listing.Contents[0].Key != "reports/文 档.pdf" {
		t.Fatalf("incorrect list: %+v, %v", listing, err)
	}
	send(sign("GET", "other-bucket/reports/test", nil, "", now), 403)
	send(sign("GET", "reports-bucket/reports-sibling/test", nil, "", now), 403)
	send(sign("GET", object, nil, "", now.Add(-time.Hour)), 403)
	send(sign("PUT", "reports-bucket/reports/missing.pdf", pdf, "UNSIGNED-PAYLOAD", now), 400)
	changed := sign("PUT", "reports-bucket/reports/missing.pdf", pdf, "", now)
	changed.Body = io.NopCloser(bytes.NewReader(append(bytes.Clone(pdf), 'X')))
	w = httptest.NewRecorder()
	h.ServeHTTP(w, changed)
	if w.Code < 400 {
		t.Fatal("accepted mismatched payload digest")
	}
	if _, ok := s.state.Files[key.BucketID]["reports/missing.pdf"]; ok {
		t.Fatal("mismatched object published")
	}
}
