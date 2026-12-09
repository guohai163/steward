package platform

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"steward/internal/auth"
)

func auditKind(e Event) string {
	switch {
	case strings.HasSuffix(e.Action, ".denied"):
		return "异常请求"
	case strings.HasPrefix(e.Action, "auth."):
		return "身份认证"
	case strings.Contains(e.Action, "index"):
		return "索引任务"
	case e.Action == "upload" || e.Action == "download" || strings.HasPrefix(e.Action, "s3."):
		return "文件访问"
	case strings.HasPrefix(e.Action, "key.check."), strings.Contains(e.Action, "ticket") || strings.Contains(e.Action, "/keys") || strings.Contains(e.Action, "/grants"):
		return "访问控制"
	case e.Result == "blocked":
		return "异常请求"
	default:
		return "管理操作"
	}
}
func listAudit(r *http.Request, u auth.User, st *State) (any, error) {
	p := r.URL.Query()
	query := strings.ToLower(p.Get("q"))
	events := []Event{}
	var since time.Time
	if v := p.Get("days"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 3650 {
			return nil, bad(400, "无效的时间范围。")
		}
		since = time.Now().AddDate(0, 0, -n)
	}
	all := hasMenu(st, u, "audit") && p.Get("scope") != "mine"
	for i := len(st.Events) - 1; i >= 0; i-- {
		ev := st.Events[i]
		if !all && (ev.KeyID == "" || st.Keys[ev.KeyID].OwnerID != u.ID) {
			continue
		}
		ev.Kind = auditKind(ev)
		if key := p.Get("keyId"); key != "" && key != ev.KeyID {
			continue
		}
		if v := p.Get("result"); v != "" && v != ev.Result {
			continue
		}
		if v := p.Get("kind"); v != "" && v != ev.Kind {
			continue
		}
		if ev.At.Before(since) || !strings.Contains(strings.ToLower(strings.Join([]string{ev.Action, ev.Actor, ev.Target, ev.IP, ev.KeyID, ev.ID, ev.Detail}, " ")), query) {
			continue
		}
		events = append(events, ev)
	}
	total := len(events)
	if raw := p.Get("page"); raw != "" {
		page, err := strconv.Atoi(raw)
		if err != nil || page < 1 || page > 10000000 {
			return nil, bad(400, "页码无效。")
		}
		start := min((page-1)*20, total)
		events = events[start:min(start+20, total)]
	}
	return map[string]any{"events": events, "total": total}, nil
}
