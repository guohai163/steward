// Package objects stores quarantined uploads and immutable, content-addressed
// file bodies. Object keys, access policies and ownership belong to the catalog.
package objects

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"
)

var (
	ErrTooLarge     = errors.New("object exceeds upload size limit")
	ErrRejected     = errors.New("no allowed file header matched")
	ErrNotInspected = errors.New("object has not passed inspection")
)

const maxStaged = 8

type Store struct {
	root  *os.Root
	slots chan struct{}
}

func New(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	if err := checkDirectory(os.Lstat(dir)); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	for _, name := range []string{"quarantine", "blobs"} {
		if err := root.Mkdir(name, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			root.Close()
			return nil, err
		}
		if err := checkDirectory(root.Lstat(name)); err != nil {
			root.Close()
			return nil, err
		}
	}
	store := &Store{root: root, slots: make(chan struct{}, maxStaged)}
	if err := store.syncDir("."); err != nil {
		root.Close()
		return nil, err
	}
	return store, nil
}

func checkDirectory(info fs.FileInfo, err error) error {
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0022 != 0 {
		return fmt.Errorf("%s must be a directory writable only by its owner", info.Name())
	}
	return nil
}

func (s *Store) Close() error { return s.root.Close() }

// CleanQuarantine recovers temporary objects after an unclean shutdown.
// The caller must exclusively own the data directory and call it before serving.
func (s *Store) CleanQuarantine() error {
	entries, err := fs.ReadDir(s.root.FS(), "quarantine")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasPrefix(entry.Name(), "upload-") {
			continue
		}
		if err := s.root.Remove(path.Join("quarantine", entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

type HeaderRule struct {
	ID        string
	MIME      string
	Offset    int64
	Signature []byte
}

type Staged struct {
	store *Store
	name  string
	hash  string
	size  int64

	mu        sync.Mutex
	approved  bool
	discarded bool
	published bool
	marker    string
}

func (u *Staged) SHA256() string { return u.hash }
func (u *Staged) Size() int64    { return u.size }

type uploadReader struct {
	ctx context.Context
	src io.Reader
}

func (r uploadReader) Read(buf []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.src.Read(buf)
}

// Stage copies at most maxBytes to disk and calculates the digest during the
// same pass. Always defer Discard on success, including after publication.
func (s *Store) Stage(ctx context.Context, src io.Reader, maxBytes int64) (*Staged, error) {
	if maxBytes < 0 {
		return nil, errors.New("upload limit must be nonnegative")
	}
	select {
	case s.slots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	name := "quarantine/upload-" + rand.Text()
	staged := &Staged{store: s, name: name}
	f, err := s.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		<-s.slots
		return nil, err
	}
	hash := sha256.New()
	reader := uploadReader{ctx: ctx, src: src}
	n, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(reader, maxBytes))
	if err == nil && n == maxBytes {
		var extra [1]byte
		switch _, readErr := io.ReadFull(reader, extra[:]); readErr {
		case nil:
			err = ErrTooLarge
		case io.EOF:
		default:
			err = readErr
		}
	}
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		err = f.Chmod(0400)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return nil, errors.Join(err, staged.Discard())
	}
	staged.hash = hex.EncodeToString(hash.Sum(nil))
	staged.size = n
	return staged, nil
}

// InspectHeaders applies the selected allowlist directly to the staged bytes.
// Running another inspection invalidates any previous approval.
func (u *Staged) InspectHeaders(rules []HeaderRule) (HeaderRule, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.approved = false
	if u.discarded || u.published {
		return HeaderRule{}, fs.ErrClosed
	}
	f, err := u.store.root.Open(u.name)
	if err != nil {
		return HeaderRule{}, err
	}
	defer f.Close()
	for _, rule := range rules {
		if len(rule.Signature) == 0 || rule.Offset < 0 || rule.Offset > u.size-int64(len(rule.Signature)) {
			continue
		}
		buf := make([]byte, len(rule.Signature))
		if _, err := f.ReadAt(buf, rule.Offset); err != nil {
			return HeaderRule{}, err
		}
		if bytes.Equal(buf, rule.Signature) {
			u.approved = true
			return rule, nil
		}
	}
	return HeaderRule{}, ErrRejected
}

// Publish installs an approved file using a non-replacing hard link. A
// preexisting blob can be reused only when its content matches the digest.
func (u *Staged) Publish() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.published {
		return nil
	}
	if u.discarded {
		return fs.ErrClosed
	}
	if !u.approved {
		return ErrNotInspected
	}
	// Rename keeps a private hard link to the exact inode we are about to
	// publish. Persist this recovery record before modifying the blobs directory.
	if u.marker == "" {
		marker := "quarantine/pending-" + u.hash + "-" + strings.TrimPrefix(u.name, "quarantine/upload-")
		if err := u.store.root.Rename(u.name, marker); err != nil {
			return err
		}
		u.marker = marker
	}
	if err := u.store.syncDir("quarantine"); err != nil {
		return err
	}
	err := u.store.root.Link(u.marker, "blobs/"+u.hash)
	if errors.Is(err, fs.ErrExist) {
		err = u.verifyExisting()
	}
	if err != nil {
		return err
	}
	err = u.store.syncDir("blobs")
	if err == nil {
		u.published = true
	}
	return err
}

func (u *Staged) verifyExisting() error {
	f, err := u.store.Open(u.hash)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return err
	}
	if n != u.size || hex.EncodeToString(h.Sum(nil)) != u.hash {
		return errors.New("existing blob failed digest verification")
	}
	return nil
}

// Discard unlinks only the private quarantine entry. Published blobs may be
// shared by multiple catalog records and are retained.
func (u *Staged) Discard() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.discarded {
		return nil
	}
	err := u.store.root.Remove(u.name)
	u.discarded = true
	<-u.store.slots
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// Open reads a published body by the digest obtained from an authorized
// catalog entry. Logical bucket or object paths are never filesystem paths.
func (s *Store) Open(digest string) (*os.File, error) {
	if len(digest) != sha256.Size*2 || digest != strings.ToLower(digest) {
		return nil, fs.ErrInvalid
	}
	if _, err := hex.DecodeString(digest); err != nil {
		return nil, fs.ErrInvalid
	}
	name := "blobs/" + digest
	info, err := s.root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	return s.root.Open(name)
}
