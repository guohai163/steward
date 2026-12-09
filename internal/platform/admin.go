package platform

import (
	"encoding/hex"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"steward/internal/auth"
)

type Bucket struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Quota       int64             `json:"quota"`
	Grants      map[string]string `json:"grants"`
	GroupGrants map[string]string `json:"groupGrants"`
}
type Group struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	MemberIDs []string `json:"memberIds"`
}
type Rule struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MIME      string `json:"mime"`
	Signature string `json:"signature"`
	Offset    int64  `json:"offset"`
	Enabled   bool   `json:"enabled"`
}

func defaultRules() map[string]Rule {
	rules := []Rule{
		{ID: "header-png", Name: "PNG 图片", MIME: "image/png", Signature: "89504E470D0A1A0A", Enabled: true},
		{ID: "header-jpeg", Name: "JPEG 图片", MIME: "image/jpeg", Signature: "FFD8FF", Enabled: true},
		{ID: "header-pdf", Name: "PDF 文档", MIME: "application/pdf", Signature: "255044462D", Enabled: true},
		{ID: "header-zip", Name: "ZIP 文件条目", MIME: "application/zip", Signature: "504B0304", Enabled: true},
	}
	out := make(map[string]Rule, len(rules))
	for _, rule := range rules {
		out[rule.ID] = rule
	}
	return out
}

func (s *Server) registerAdmin(mux *http.ServeMux) {
	s.handle(mux, "GET /api/v1/buckets", false, listBuckets)
	s.handle(mux, "POST /api/v1/buckets", true, createBucket)
	s.handle(mux, "GET /api/v1/buckets/{id}/grants", true, listGrants)
	s.handle(mux, "PUT /api/v1/buckets/{id}/grants", true, s.setGrant)
	s.handle(mux, "GET /api/v1/buckets/{id}/files", false, listFiles)
	s.handle(mux, "GET /api/v1/groups", true, listGroups)
	s.handle(mux, "POST /api/v1/groups", true, s.saveGroup)
	s.handle(mux, "PUT /api/v1/groups/{id}", true, s.saveGroup)
	s.handle(mux, "GET /api/v1/rules", false, listRules)
	s.handle(mux, "POST /api/v1/rules", true, saveRule)
	s.handle(mux, "PUT /api/v1/rules/{id}", true, saveRule)
}

type bucketView struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Quota  int64  `json:"quota"`
	Used   *int64 `json:"used,omitempty"`
	Count  *int   `json:"count,omitempty"`
	Mode   string `json:"mode"`
	Access string `json:"access"`
}

func bucketSummary(b Bucket, files map[string]File, mode string) bucketView {
	view := bucketView{ID: b.ID, Name: b.Name, Quota: b.Quota, Access: mode, Mode: "local"}
	if allows(mode, false) {
		count := len(files)
		var used int64
		for _, file := range files {
			used += file.Size
		}
		view.Count, view.Used = &count, &used
	}
	return view
}

func listBuckets(_ *http.Request, user auth.User, st *State) (any, error) {
	items := make([]bucketView, 0, len(st.Buckets))
	for _, b := range st.Buckets {
		access := effective(st, user, b)
		if access != "" {
			items = append(items, bucketSummary(b, st.Files[b.ID], access))
		}
	}
	slices.SortFunc(items, func(a, b bucketView) int { return strings.Compare(a.Name, b.Name) })
	return map[string]any{"buckets": items}, nil
}

var bucketNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)

func createBucket(r *http.Request, _ auth.User, st *State) (any, error) {
	var in struct {
		Name  string `json:"name"`
		Quota int64  `json:"quota"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	name := strings.TrimSpace(in.Name)
	if !bucketNamePattern.MatchString(name) {
		return nil, bad(400, "桶名称须为 3–63 位小写字母、数字、点或短横线，首尾须为字母或数字。")
	}
	if in.Quota < 0 {
		return nil, bad(400, "桶配额不能为负数。")
	}
	for _, b := range st.Buckets {
		if b.Name == name {
			return nil, bad(409, "桶名称已存在。")
		}
	}
	b := Bucket{ID: newID(), Name: name, Quota: in.Quota, Grants: map[string]string{}, GroupGrants: map[string]string{}}
	st.Buckets[b.ID] = b
	st.Files[b.ID] = map[string]File{}
	return bucketSummary(b, nil, "readwrite"), nil
}

func listFiles(r *http.Request, user auth.User, st *State) (any, error) {
	b, ok := st.Buckets[r.PathValue("id")]
	if !ok {
		return nil, bad(404, "存储桶不存在。")
	}
	if !allows(effective(st, user, b), false) {
		return nil, bad(403, "没有读取此桶的权限。")
	}
	files := make([]File, 0, len(st.Files[b.ID]))
	for _, file := range st.Files[b.ID] {
		files = append(files, file)
	}
	slices.SortFunc(files, func(a, b File) int { return strings.Compare(a.Path, b.Path) })
	return map[string]any{"files": files}, nil
}

func listGrants(r *http.Request, _ auth.User, st *State) (any, error) {
	b, ok := st.Buckets[r.PathValue("id")]
	if !ok {
		return nil, bad(404, "存储桶不存在。")
	}
	return map[string]any{"grants": b.Grants, "groupGrants": b.GroupGrants}, nil
}

func (s *Server) setGrant(r *http.Request, user auth.User, st *State) (any, error) {
	b, ok := st.Buckets[r.PathValue("id")]
	if !ok {
		return nil, bad(404, "存储桶不存在。")
	}
	var in struct {
		UserID  string `json:"userId"`
		GroupID string `json:"groupId"`
		Mode    string `json:"mode"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if in.Mode != "read" && in.Mode != "write" && in.Mode != "readwrite" && in.Mode != "none" {
		return nil, bad(400, "无效的桶访问模式。")
	}
	if (in.UserID == "") == (in.GroupID == "") {
		return nil, bad(400, "请选择一个用户或一个用户组。")
	}
	if b.Grants == nil {
		b.Grants = map[string]string{}
	}
	if b.GroupGrants == nil {
		b.GroupGrants = map[string]string{}
	}
	target, grants := in.UserID, b.Grants
	if in.GroupID != "" {
		if _, ok := st.Groups[in.GroupID]; !ok {
			return nil, bad(404, "用户组不存在。")
		}
		target, grants = in.GroupID, b.GroupGrants
	} else if _, ok := s.auth.User(in.UserID); !ok {
		return nil, bad(404, "用户不存在。")
	}
	if in.Mode == "none" {
		delete(grants, target)
	} else {
		grants[target] = in.Mode
	}
	st.Buckets[b.ID] = b
	return listGrants(r, user, st)
}

func listGroups(_ *http.Request, _ auth.User, st *State) (any, error) {
	groups := slices.Collect(maps.Values(st.Groups))
	slices.SortFunc(groups, func(a, b Group) int { return strings.Compare(a.Name, b.Name) })
	if groups == nil {
		groups = []Group{}
	}
	return map[string]any{"groups": groups}, nil
}

func validLabel(name string) bool {
	return name != "" && strings.IndexFunc(name, unicode.IsControl) == -1
}

func (s *Server) saveGroup(r *http.Request, _ auth.User, st *State) (any, error) {
	var group Group
	if err := decode(r, &group); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	if group.ID != "" && group.ID != id {
		return nil, bad(400, "用户组 ID 由服务端分配，更新时须与路径一致。")
	}
	if id != "" {
		if _, ok := st.Groups[id]; !ok {
			return nil, bad(404, "用户组不存在。")
		}
	} else {
		id = newID()
	}
	group.ID = id
	group.Name = strings.TrimSpace(group.Name)
	if !validLabel(group.Name) {
		return nil, bad(400, "请输入有效的用户组名称。")
	}
	for _, other := range st.Groups {
		if other.ID != id && strings.EqualFold(other.Name, group.Name) {
			return nil, bad(409, "用户组名称已存在。")
		}
	}
	known := map[string]bool{}
	for _, user := range s.auth.Users() {
		known[user.ID] = true
	}
	slices.Sort(group.MemberIDs)
	group.MemberIDs = slices.Compact(group.MemberIDs)
	if group.MemberIDs == nil {
		group.MemberIDs = []string{}
	}
	for _, member := range group.MemberIDs {
		if !known[member] {
			return nil, bad(400, "用户组包含不存在的成员。")
		}
	}
	st.Groups[id] = group
	return group, nil
}

func listRules(_ *http.Request, user auth.User, st *State) (any, error) {
	rules := make([]Rule, 0, len(st.Rules))
	for _, rule := range st.Rules {
		if user.Role == "admin" || rule.Enabled {
			rules = append(rules, rule)
		}
	}
	slices.SortFunc(rules, func(a, b Rule) int { return strings.Compare(a.Name, b.Name) })
	return map[string]any{"rules": rules}, nil
}

var mediaTypePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$`)

func normalizeRule(rule Rule) (Rule, error) {
	rule.Name = strings.TrimSpace(rule.Name)
	if !validLabel(rule.Name) {
		return Rule{}, bad(400, "请输入有效的文件头规则名称。")
	}
	rule.MIME = strings.ToLower(strings.TrimSpace(rule.MIME))
	if !mediaTypePattern.MatchString(rule.MIME) {
		return Rule{}, bad(400, "请输入有效的 MIME 类型。")
	}
	parts := strings.Fields(rule.Signature)
	if len(parts) == 0 || rule.Offset < 0 {
		return Rule{}, bad(400, "请输入文件头签名和非负的字节偏移。")
	}
	for _, part := range parts {
		if _, err := hex.DecodeString(part); err != nil {
			return Rule{}, bad(400, "签名须由完整的十六进制字节组成。")
		}
	}
	rule.Signature = strings.ToUpper(strings.Join(parts, ""))
	return rule, nil
}

func saveRule(r *http.Request, _ auth.User, st *State) (any, error) {
	var input Rule
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	if input.ID != "" && input.ID != id {
		return nil, bad(400, "规则 ID 由服务端分配，更新时须与路径一致。")
	}
	if id != "" {
		if _, ok := st.Rules[id]; !ok {
			return nil, bad(404, "规则不存在。")
		}
	} else {
		id = newID()
	}
	rule, err := normalizeRule(input)
	if err != nil {
		return nil, err
	}
	for _, other := range st.Rules {
		if other.ID != id && strings.EqualFold(other.Name, rule.Name) {
			return nil, bad(409, "规则名称已存在。")
		}
	}
	rule.ID = id
	st.Rules[id] = rule
	return rule, nil
}
