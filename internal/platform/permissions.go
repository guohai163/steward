package platform

import (
	"net/http"
	"slices"
	"strings"

	"steward/internal/auth"
)

var permissions = []string{"overview", "buckets", "users", "groups", "monitor", "audit", "models", "inspection", "notifications"}

func hasMenu(st *State, u auth.User, menu string) bool {
	if !u.Enabled {
		return false
	}
	if u.Role == "admin" {
		return true
	}
	for _, g := range st.Groups {
		if slices.Contains(g.MemberIDs, u.ID) && slices.Contains(g.Permissions, menu) {
			return true
		}
	}
	return false
}
func mayManage(st *State, u auth.User, r *http.Request) bool {
	path := strings.TrimPrefix(r.URL.Path, "/api/v1/")
	name, _, _ := strings.Cut(path, "/")
	switch name {
	case "rules", "prompts":
		name = "inspection"
	case "audits":
		name = "audit"
	case "disks":
		return hasMenu(st, u, "buckets") || hasMenu(st, u, "monitor") || hasMenu(st, u, "overview")
	case "groups":
		if r.Method == "GET" && hasMenu(st, u, "users") {
			return true
		}
	case "users":
		if r.Method == "GET" && hasMenu(st, u, "groups") {
			return true
		}
	case "buckets":
		if strings.HasSuffix(path, "/grants") {
			return hasMenu(st, u, "users") || hasMenu(st, u, "groups")
		}
	}
	return slices.Contains(permissions, name) && hasMenu(st, u, name)
}
func (s *Server) registerIdentity(mux *http.ServeMux) {
	s.handle(mux, "GET /api/v1/permissions", false, func(_ *http.Request, u auth.User, st *State) (any, error) {
		list := []string{}
		for _, p := range permissions {
			if hasMenu(st, u, p) {
				list = append(list, p)
			}
		}
		return map[string]any{"permissions": list}, nil
	})
}
func canDelegate(actor, previous, next string) bool {
	for _, write := range []bool{true, false} {
		if allows(next, write) && !allows(previous, write) && !allows(actor, write) {
			return false
		}
	}
	return true
}
func checkGroupUpdate(st *State, u auth.User, next Group) error {
	old := st.Groups[next.ID]
	addedMember := false
	for _, id := range next.MemberIDs {
		if !slices.Contains(old.MemberIDs, id) {
			addedMember = true
			break
		}
	}
	for _, p := range next.Permissions {
		if !slices.Contains(permissions, p) {
			return bad(400, "未知管理权限。")
		}
		if (addedMember || !slices.Contains(old.Permissions, p)) && !hasMenu(st, u, p) {
			return bad(403, "不能委派未获得的管理权限。")
		}
	}
	if addedMember && u.Role != "admin" {
		for _, b := range st.Buckets {
			if !canDelegate(effective(st, u, b), "", b.GroupGrants[next.ID]) {
				return bad(403, "不能委派未获得的桶权限。")
			}
		}
	}
	return nil
}
