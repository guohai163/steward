package objects

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"regexp"
)

// A marker is the original private file renamed immediately before publication.
// The inode relationship distinguishes an upload we published from an existing
// blob with the same name (including a shared or operator-supplied file).
var markerPattern = regexp.MustCompile(`^pending-([0-9a-f]{64})-[a-zA-Z2-7]{26,}$`)

func (s *Store) syncDir(name string) error {
	dir, err := s.root.Open(name)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func (s *Store) HasPendingPublications() (bool, error) {
	entries, err := fs.ReadDir(s.root.FS(), "quarantine")
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if markerPattern.MatchString(entry.Name()) {
			return true, nil
		}
	}
	return false, nil
}

// FinishPublication runs under the caller's catalog lock. referenced must cover
// all buckets in the committed catalog. If the commit's durability is unknown,
// leave the marker for recovery after restart instead.
func (u *Staged) FinishPublication(referenced bool) error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.marker == "" {
		return nil
	}
	if err := u.store.finishMarker(u.marker, u.hash, referenced); err != nil {
		return err
	}
	u.marker = ""
	u.approved = false
	u.published = referenced
	return nil
}

// RecoverPublications must run before accepting traffic, with exclusive
// ownership and a reference set from a successfully loaded, validated catalog.
func (s *Store) RecoverPublications(referenced map[string]bool) error {
	if referenced == nil {
		return errors.New("publication recovery requires catalog references")
	}
	entries, err := fs.ReadDir(s.root.FS(), "quarantine")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		parts := markerPattern.FindStringSubmatch(entry.Name())
		if parts == nil {
			continue
		}
		if err := s.finishMarker("quarantine/"+entry.Name(), parts[1], referenced[parts[1]]); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) finishMarker(marker, hash string, referenced bool) error {
	staged, err := s.root.Lstat(marker)
	if err != nil {
		return err
	}
	if !staged.Mode().IsRegular() {
		return fmt.Errorf("invalid publication marker for %s", hash)
	}
	name := "blobs/" + hash
	blob, err := s.root.Lstat(name)
	if err != nil && (!errors.Is(err, fs.ErrNotExist) || referenced) {
		return err
	}
	if err == nil && !blob.Mode().IsRegular() {
		return fmt.Errorf("invalid published object %s", hash)
	}
	if !referenced {
		if err == nil && os.SameFile(staged, blob) {
			if err := s.root.Remove(name); err != nil {
				return err
			}
		}
		// A previous removal could have succeeded before a failed directory
		// sync. Make absence durable before dropping the recovery record.
		if err := s.syncDir("blobs"); err != nil {
			return err
		}
	}
	if err := s.root.Remove(marker); err != nil {
		return err
	}
	return s.syncDir("quarantine")
}
