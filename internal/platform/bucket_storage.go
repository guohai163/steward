package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
)

type bucketInput struct {
	Name, Description, Mode, DiskID, LocalPath, Endpoint, Region, PhysicalBucket, AccessKey, SecretKey *string
	Quota                                                                                              *int64
	Enabled                                                                                            *bool
	IndexMinutes                                                                                       *int
}

func adminBucketFields(v *bucketView, b Bucket) {
	v.DiskID, v.LocalPath = b.DiskID, b.LocalPath
	if v.Mode == "local" && v.DiskID == "" {
		v.DiskID = "data"
	}
	v.Endpoint, v.Region, v.PhysicalBucket = b.Endpoint, b.Region, b.PhysicalBucket
	v.CredentialSet = b.AccessKey != "" && b.SecretKey != ""
	v.IndexError, v.IndexMinutes = b.IndexError, b.IndexMinutes
}

func saveBucketConfig(r *http.Request, st *State, id string) (any, error) {
	var in bucketInput
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	b := Bucket{ID: newID(), Mode: "local", Grants: map[string]string{}, GroupGrants: map[string]string{}}
	if id != "" {
		var ok bool
		b, ok = st.Buckets[id]
		if !ok {
			return nil, bad(404, "桶不存在。")
		}
		if b.Mode == "" {
			b.Mode = "local"
		}
	}
	// Location is stable because existing files and grants point to this bucket.
	for _, pair := range []struct {
		src   *string
		dst   *string
		fixed bool
	}{
		{in.Name, &b.Name, false}, {in.Description, &b.Description, false}, {in.Mode, &b.Mode, true}, {in.DiskID, &b.DiskID, true}, {in.LocalPath, &b.LocalPath, true}, {in.Endpoint, &b.Endpoint, true}, {in.Region, &b.Region, false}, {in.PhysicalBucket, &b.PhysicalBucket, true}, {in.AccessKey, &b.AccessKey, false}, {in.SecretKey, &b.SecretKey, false},
	} {
		if pair.src == nil {
			continue
		}
		v := strings.TrimSpace(*pair.src)
		if id != "" && pair.fixed && v != *pair.dst {
			return nil, bad(400, "已有桶的存储位置不可修改。")
		}
		*pair.dst = v
	}
	if !bucketNamePattern.MatchString(b.Name) {
		return nil, bad(400, "桶名须为 3–63 位小写字母、数字、点或短横线。")
	}
	for otherID, other := range st.Buckets {
		if otherID != b.ID && b.Name == other.Name {
			return nil, bad(409, "桶名称已存在。")
		}
	}
	if in.Quota != nil {
		b.Quota = *in.Quota
		if b.Quota < 0 {
			return nil, bad(400, "桶配额不能为负数。")
		}
		if b.Quota > 0 {
			var used int64
			for _, f := range st.Files[b.ID] {
				used += f.Size
			}
			if b.Quota < used {
				return nil, bad(409, "配额不能小于已使用容量。")
			}
		}
	}
	if in.Enabled != nil {
		b.Disabled = !*in.Enabled
	}
	switch b.Mode {
	case "local":
		if b.AccessKey != "" || b.SecretKey != "" || b.Endpoint != "" || b.PhysicalBucket != "" || in.IndexMinutes != nil {
			return nil, bad(400, "本地桶只需指定磁盘和受控目录。")
		}
		if id == "" {
			if b.DiskID == "" {
				b.DiskID = "data"
			}
			if b.LocalPath == "" {
				b.LocalPath = b.Name
			}
		}
		if b.LocalPath != "" && !validPath(b.LocalPath) {
			return nil, bad(400, "本地目录须为挂载根下的相对路径。")
		}
	case "remote":
		if b.DiskID != "" || b.LocalPath != "" {
			return nil, bad(400, "远程桶不使用本地挂载目录。")
		}
		u, e := url.Parse(b.Endpoint)
		if e != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
			return nil, bad(400, "Endpoint 须为 HTTP(S) 服务根地址。")
		}
		b.Endpoint = strings.TrimSuffix(b.Endpoint, "/")
		if !bucketNamePattern.MatchString(b.PhysicalBucket) || b.Region == "" || b.AccessKey == "" || b.SecretKey == "" {
			return nil, bad(400, "请指定物理桶、区域及完整的访问凭据。")
		}
		if id == "" {
			b.IndexStatus = "pending"
			b.IndexMinutes = 15
		}
		if in.IndexMinutes != nil {
			b.IndexMinutes = *in.IndexMinutes
		}
		if b.IndexMinutes < 1 || b.IndexMinutes > 43200 {
			return nil, bad(400, "索引间隔须为 1–43200 分钟。")
		}
	default:
		return nil, bad(400, "未知桶类型。")
	}
	st.Buckets[b.ID] = b
	if st.Files[b.ID] == nil {
		st.Files[b.ID] = make(map[string]File)
	}
	view := bucketSummary(b, st.Files[b.ID], "readwrite")
	adminBucketFields(&view, b)
	return view, nil
}
func (s *Server) createManagedBucket(r *http.Request, user auth.User, st *State) (any, error) {
	view, err := createBucket(r, user, st)
	if err != nil {
		return nil, err
	}
	b := st.Buckets[view.(bucketView).ID]
	if b.Mode == "local" {
		store, done, err := s.prepareBucketStore(b, true)
		if err != nil {
			return nil, err
		}
		_ = store
		done()
	}
	return view, nil
}

func (s *Server) registerBucketStorage(mux *http.ServeMux) {
	s.handle(mux, "PUT /api/v1/buckets/{id}", true, func(r *http.Request, _ auth.User, st *State) (any, error) {
		v, err := saveBucketConfig(r, st, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		b := st.Buckets[r.PathValue("id")]
		if job := s.bucketJobs[b.ID]; job != nil {
			job.cancel()
		}
		return v, nil
	})
	s.handle(mux, "GET /api/v1/disks", true, func(_ *http.Request, _ auth.User, _ *State) (any, error) {
		disks, err := s.listDisks()
		return map[string]any{"disks": disks}, err
	})
	// A slow downstream probe must not block unrelated reads or writes.
	mux.HandleFunc("POST /api/v1/buckets/{id}/test", s.testBucket)
	s.handle(mux, "POST /api/v1/buckets/{id}/index", true, func(r *http.Request, u auth.User, st *State) (any, error) {
		return nil, s.enqueueIndex(st, r.PathValue("id"), u.ID)
	})
	s.handle(mux, "DELETE /api/v1/buckets/{id}/index", true, func(r *http.Request, _ auth.User, _ *State) (any, error) {
		job := s.bucketJobs[r.PathValue("id")]
		if job == nil {
			return nil, bad(409, "该桶当前没有索引任务。")
		}
		job.cancel()
		return nil, nil
	})
}
func (s *Server) testBucket(w http.ResponseWriter, r *http.Request) {
	u, ok := s.auth.Require(w, r, true)
	if !ok {
		return
	}
	s.mu.Lock()
	b, ok := s.state.Buckets[r.PathValue("id")]
	s.mu.Unlock()
	if !ok {
		fail(w, bad(404, "桶不存在。"))
		return
	}
	var err error
	if b.Mode == "remote" {
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		_, err = listPage(ctx, b, "", 1)
	} else {
		_, done, e := s.bucketObjectStore(b)
		err = e
		if e == nil {
			done()
		}
	}
	ev := event(r, u.ID, "bucket.test", b.ID, "")
	if err != nil {
		ev.Result = "failure"
		ev.Detail = err.Error()
	}
	s.mu.Lock()
	saveErr := s.recordLocked(ev)
	s.mu.Unlock()
	if err != nil {
		fail(w, err)
		return
	}
	if saveErr != nil {
		fail(w, saveErr)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type disk struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	Capacity int64  `json:"capacity"`
	Free     int64  `json:"free"`
	Used     int64  `json:"used"`
}

func (s *Server) storageRoots() (map[string]string, error) {
	roots := map[string]string{}
	if env := os.Getenv("STEWARD_STORAGE_ROOTS"); env != "" {
		if err := json.Unmarshal([]byte(env), &roots); err != nil || roots == nil {
			return nil, errors.New("invalid STEWARD_STORAGE_ROOTS")
		}
	}
	if _, reserved := roots["data"]; reserved {
		return nil, errors.New("reserved mount ID data")
	}
	base, err := filepath.Abs(filepath.Dir(s.catalogPath))
	if err != nil {
		return nil, err
	}
	roots["data"] = filepath.Join(base, "bucket-data")
	for id, root := range roots {
		if id == "" || !filepath.IsAbs(root) {
			return nil, errors.New("storage root must be absolute with nonempty ID")
		}
	}
	return roots, nil
}
func (s *Server) listDisks() ([]disk, error) {
	roots, err := s.storageRoots()
	if err != nil {
		return nil, err
	}
	out := make([]disk, 0, len(roots))
	for id, root := range roots {
		path := root
		if id == "data" {
			path = filepath.Dir(root)
		}
		var stat syscall.Statfs_t
		if err := syscall.Statfs(path, &stat); err != nil {
			return nil, fmt.Errorf("read storage volume %s: %w", id, err)
		}
		out = append(out, disk{id, id, root, int64(stat.Blocks) * int64(stat.Bsize), int64(stat.Bavail) * int64(stat.Bsize), int64(stat.Blocks-stat.Bfree) * int64(stat.Bsize)})
	}
	slices.SortFunc(out, func(a, b disk) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}
func (s *Server) prepareBucketStore(b Bucket, create bool) (*objects.Store, func(), error) {
	roots, err := s.storageRoots()
	if err != nil {
		return nil, nil, err
	}
	root, ok := roots[b.DiskID]
	if !ok {
		return nil, nil, bad(400, "未知本地磁盘。")
	}
	if !validPath(b.LocalPath) || !validPath(b.ID) || strings.Contains(b.ID, "/") {
		return nil, nil, bad(400, "无效的本地桶目录。")
	}
	if create && b.DiskID == "data" {
		if err = os.MkdirAll(root, 0700); err != nil {
			return nil, nil, err
		}
	}
	dir := root
	for _, part := range append([]string{""}, append(strings.Split(b.LocalPath, "/"), b.ID)...) {
		dir = filepath.Join(dir, part)
		if create && part != "" {
			if err = os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				return nil, nil, err
			}
		}
		info, e := os.Lstat(dir)
		if e != nil {
			return nil, nil, e
		}
		if !info.IsDir() || info.Mode().Perm()&0022 != 0 {
			return nil, nil, bad(400, "桶挂载目录须为受控目录，且仅所有者可写。")
		}
	}
	blobs, e := objects.New(dir)
	if e != nil {
		return nil, nil, e
	}
	return blobs, func() { blobs.Close() }, nil
}
func (s *Server) bucketObjectStore(b Bucket) (*objects.Store, func(), error) {
	if b.Mode == "remote" || b.DiskID == "" {
		return s.blobs, func() {}, nil
	}
	return s.prepareBucketStore(b, false)
}
func (s *Server) recoverBucketStores() error {
	for _, b := range s.state.Buckets {
		if b.DiskID == "" || b.Mode == "remote" {
			continue
		}
		store, done, e := s.bucketObjectStore(b)
		if e != nil {
			return e
		}
		refs := map[string]bool{}
		for _, f := range s.state.Files[b.ID] {
			refs[f.Hash] = true
		}
		e = store.RecoverPublications(refs)
		if e == nil {
			e = store.CleanQuarantine()
		}
		done()
		if e != nil {
			return e
		}
	}
	return nil
}
