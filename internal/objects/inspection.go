package objects

import (
	"io"
	"io/fs"
)

// InspectContent lends the immutable quarantine body to an internal inspector.
// Publication only becomes possible after the inspector returns successfully.
func (u *Staged) InspectContent(check func(io.Reader) error) error {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.approved = false
	if u.discarded || u.published {
		return fs.ErrClosed
	}
	if check == nil {
		return ErrNotInspected
	}
	file, err := u.store.root.Open(u.name)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := check(file); err != nil {
		return err
	}
	u.approved = true
	return nil
}

// OpenApproved returns the inspected immutable body for transfer to a remote bucket.
func (u *Staged) OpenApproved() (io.ReadCloser, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.approved || u.discarded {
		return nil, ErrNotInspected
	}
	return u.store.root.Open(u.name)
}
