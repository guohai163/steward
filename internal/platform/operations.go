package platform

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"steward/internal/auth"
)

type NotificationSettings struct {
	Host              string `json:"host"`
	Port              int    `json:"port"`
	Encryption        string `json:"encryption"`
	Username          string `json:"username"`
	From              string `json:"from"`
	Recipients        string `json:"recipients"`
	CredentialSet     bool   `json:"credentialSet"`
	CapacityEnabled   bool   `json:"capacityEnabled"`
	Threshold         int    `json:"threshold"`
	IndexFailure      bool   `json:"indexFailure"`
	MaliciousRequests bool   `json:"maliciousRequests"`
}

func (st *State) initFeatures() {
	if st.Models == nil {
		st.Models = map[string]InspectionModel{}
	}
	if st.Prompts == nil {
		st.Prompts = defaultPrompts()
	}
	if st.ModelSecrets == nil {
		st.ModelSecrets = map[string]string{}
	}
	if st.S3Secrets == nil {
		st.S3Secrets = map[string]string{}
	}
	if st.AlertState == nil {
		st.AlertState = map[string]string{}
	}
	if st.Notifications.Threshold == 0 {
		st.Notifications = NotificationSettings{Port: 587, Encryption: "STARTTLS", Threshold: 85, CapacityEnabled: true, IndexFailure: true, MaliciousRequests: true}
	}
}

type alert struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Detail   string `json:"detail"`
	BucketID string `json:"bucketId,omitempty"`
}

func alerts(st *State, now time.Time) []alert {
	result := []alert{}
	for _, b := range st.Buckets {
		if b.Disabled {
			continue
		}
		var used int64
		for _, f := range st.Files[b.ID] {
			used += f.Size
		}
		if st.Notifications.CapacityEnabled && b.Quota > 0 && float64(used)/float64(b.Quota) >= float64(st.Notifications.Threshold)/100 {
			result = append(result, alert{"quota/" + b.ID, "桶容量告警", fmt.Sprintf("%s 已使用 %.1f%% 配额", b.Name, 100*float64(used)/float64(b.Quota)), b.ID})
		}
		if st.Notifications.IndexFailure && b.IndexStatus == "failed" {
			result = append(result, alert{"index/" + b.ID, "远程桶索引失败", b.Name + " " + b.IndexError, b.ID})
		}
	}
	if st.Notifications.MaliciousRequests {
		for i := len(st.Events) - 1; i >= 0; i-- {
			e := st.Events[i]
			if e.At.Before(now.Add(-time.Hour)) {
				break
			}
			if e.Result == "blocked" && !strings.HasPrefix(e.Action, "smtp.") {
				result = append(result, alert{"requests", "异常请求告警", fmt.Sprintf("%s · %s · %s", e.IP, e.Action, e.Detail), ""})
				break
			}
		}
	}
	slices.SortFunc(result, func(a, b alert) int { return strings.Compare(a.ID, b.ID) })
	return result
}

type dayUsage struct {
	NetBytes   int64  `json:"netBytes"`
	Date       string `json:"date"`
	Count      int    `json:"count"`
	Bytes      int64  `json:"bytes"`
	TotalBytes int64  `json:"totalBytes"`
}

func metrics(r *http.Request, _ auth.User, st *State) (any, error) {
	id := r.URL.Query().Get("bucketId")
	if id != "" {
		if _, ok := st.Buckets[id]; !ok {
			return nil, bad(404, "桶不存在。")
		}
	}
	days := 7
	if v := r.URL.Query().Get("days"); v == "30" {
		days = 30
	} else if v != "" && v != "7" {
		return nil, bad(400, "支持最近 7 天或 30 天。")
	}
	now := time.Now().In(reportingZone)
	trend := usageTrend(st, id, days, now)
	rows := []bucketView{}
	var used int64
	var count int
	for _, b := range st.Buckets {
		if id != "" && b.ID != id {
			continue
		}
		rows = append(rows, bucketSummary(b, st.Files[b.ID], "readwrite"))
		for _, f := range st.Files[b.ID] {
			count++
			used += f.Size
		}
	}
	slices.SortFunc(rows, func(a, b bucketView) int { return strings.Compare(a.Name, b.Name) })
	return map[string]any{"buckets": rows, "bucketCount": len(rows), "bytes": used, "count": count, "today": trend[days-1], "trend": trend, "alerts": alerts(st, now)}, nil
}
func (s *Server) registerOperations(mux *http.ServeMux) {
	s.handle(mux, "GET /api/v1/monitor", true, metrics)
	s.handle(mux, "GET /api/v1/overview", true, metrics)
	s.handle(mux, "GET /api/v1/notifications", true, func(_ *http.Request, _ auth.User, st *State) (any, error) { return st.Notifications, nil })
	s.handle(mux, "PUT /api/v1/notifications", true, func(r *http.Request, _ auth.User, st *State) (any, error) {
		var in struct {
			NotificationSettings
			Password *string
		}
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		n := in.NotificationSettings
		if err := validateMail(n); err != nil {
			return nil, err
		}
		if st.Notifications.Host != n.Host || st.Notifications.Username != n.Username {
			st.SMTPPassword = ""
		}
		if in.Password != nil {
			st.SMTPPassword = *in.Password
		}
		n.CredentialSet = st.SMTPPassword != ""
		st.Notifications = n
		st.AlertState = map[string]string{}
		return n, nil
	})
	mux.HandleFunc("POST /api/v1/notifications/test", func(w http.ResponseWriter, r *http.Request) {
		u, ok := s.auth.Require(w, r, true)
		if !ok {
			return
		}
		s.mu.Lock()
		n, pwd := s.state.Notifications, s.state.SMTPPassword
		s.mu.Unlock()
		err := deliverMail(r.Context(), n, pwd, "Steward 测试告警", "这是一封来自 Steward 的 SMTP 连通性测试邮件。", nil)
		ev := event(r, u.ID, "smtp.test", n.Host, "")
		if err != nil {
			ev.Result = "failure"
			ev.Detail = "邮件投递失败"
		}
		s.mu.Lock()
		persist := s.recordLocked(ev)
		s.mu.Unlock()
		if persist != nil {
			fail(w, persist)
			return
		}
		if err != nil {
			fail(w, bad(502, "邮件投递失败，请检查地址、TLS、凭据和收件人。"))
			return
		}
		writeJSON(w, 200, map[string]bool{"sent": true})
	})
	mux.HandleFunc("GET /api/v1/buckets/{id}/download", func(w http.ResponseWriter, r *http.Request) {
		u, ok := s.auth.Require(w, r, false)
		if !ok {
			return
		}
		id, name := r.PathValue("id"), r.URL.Query().Get("path")
		ev := event(r, u.ID, "download", id+"/"+name, "")
		s.mu.Lock()
		b := s.state.Buckets[id]
		if !allows(effective(s.state, u, b), false) || b.ID == "" || !validPath(name) {
			err := s.rejectLocked(ev, bad(403, "没有对象读取权限。"))
			s.mu.Unlock()
			fail(w, err)
			return
		}
		body, f, err := s.openFileLocked(r.Context(), ev, b, name)
		s.mu.Unlock()
		if err != nil {
			fail(w, err)
			return
		}
		s.sendFile(w, ev, body, f)
	})
}
func (s *Server) StartWorkers(ctx context.Context) {
	done := make(chan struct{})
	go func() { defer close(done); s.StartBucketIndexer(ctx) }()
	defer func() { <-done }()
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		s.dispatchAlerts(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func (s *Server) dispatchAlerts(ctx context.Context) {
	s.deliverAlerts(ctx, func(ctx context.Context, n NotificationSettings, pwd, subject, body string) error {
		return deliverMail(ctx, n, pwd, subject, body, nil)
	})
}
func (s *Server) deliverAlerts(ctx context.Context, send func(context.Context, NotificationSettings, string, string, string) error) {
	s.mu.Lock()
	st := s.state
	n, pass := st.Notifications, st.SMTPPassword
	if n.Host == "" {
		s.mu.Unlock()
		return
	}
	active := alerts(st, time.Now())
	toSend := []alert{}
	for _, a := range active {
		if st.AlertState[a.ID] == "" {
			toSend = append(toSend, a)
		}
	}
	s.mu.Unlock()
	sent := map[string]string{}
	events := []Event{}
	for _, a := range toSend {
		if ctx.Err() != nil {
			return
		}
		ev := Event{ID: newID(), At: time.Now().UTC(), Actor: "system", Action: "smtp.alert", Target: a.ID, Result: "success"}
		if err := send(ctx, n, pass, a.Title, a.Detail); err != nil {
			ev.Result = "failure"
			ev.Detail = "告警邮件投递失败"
		} else {
			sent[a.ID] = ev.At.Format(time.RFC3339)
		}
		events = append(events, ev)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Notifications != n || s.state.SMTPPassword != pass {
		return
	}
	next := map[string]string{}
	for _, a := range active {
		if ts := sent[a.ID]; ts != "" {
			next[a.ID] = ts
		} else if ts := st.AlertState[a.ID]; ts != "" {
			next[a.ID] = ts
		}
	}
	if len(events) == 0 && len(next) == len(st.AlertState) {
		return
	}
	draft, err := s.draft()
	if err != nil {
		log.Printf("prepare alert results: %v", err)
		return
	}
	draft.AlertState = next
	draft.Events = append(draft.Events, events...)
	if err := s.save(draft); err != nil {
		log.Printf("persist alert results: %v", err)
	}
}
