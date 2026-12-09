package platform

import (
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"steward/internal/auth"
)

type InspectionModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Endpoint      string `json:"endpoint"`
	Model         string `json:"model"`
	Purpose       string `json:"purpose"`
	Enabled       bool   `json:"enabled"`
	HasCredential bool   `json:"hasCredential"`
}
type InspectionPrompt struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Prompt    string   `json:"prompt"`
	Keywords  []string `json:"keywords"`
	ModelKind string   `json:"modelKind"`
	ModelID   string   `json:"modelId"`
	Preset    bool     `json:"preset"`
	Enabled   bool     `json:"enabled"`
}

func defaultPrompts() map[string]InspectionPrompt {
	presets := []InspectionPrompt{
		{ID: "prompt-leaders", Name: "领导人相关内容", ModelKind: "multimodal", Prompt: "根据文中明确的称谓和公开讲话标记疑似冒用领导人身份的内容。区分新闻、历史资料和冒用。证据不足时标记为需复核。", Keywords: []string{"领导人", "国家元首", "公开讲话"}},
		{ID: "prompt-adult", Name: "鉴黄", ModelKind: "moderation", Prompt: "识别露骨性内容，结合医学、教育与艺术语境判断风险。", Keywords: []string{"色情", "露骨性内容"}},
		{ID: "prompt-violence", Name: "暴力内容", ModelKind: "moderation", Prompt: "识别暴力伤害、血腥场景和暴力威胁，结合新闻和教育背景判断风险。", Keywords: []string{"暴力", "血腥", "暴力威胁"}},
	}
	result := map[string]InspectionPrompt{}
	for _, p := range presets {
		p.Preset = true
		result[p.ID] = p
	}
	return result
}
func modelKindValid(kind string) bool { return kind == "moderation" || kind == "multimodal" }

func modelURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, bad(400, "模型服务需要完整的 HTTP(S) 接口地址，凭据请填入专用字段。")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil, bad(400, "模型服务须使用 HTTP 或 HTTPS。")
	}
	return u, nil
}

func (s *Server) registerInspection(mux *http.ServeMux) {
	s.handle(mux, "GET /api/v1/models", true, func(_ *http.Request, _ auth.User, st *State) (any, error) {
		rows := make([]InspectionModel, 0, len(st.Models))
		for m := range maps.Values(st.Models) {
			rows = append(rows, m)
		}
		slices.SortFunc(rows, func(a, b InspectionModel) int { return strings.Compare(a.Name, b.Name) })
		return map[string]any{"models": rows}, nil
	})
	s.handle(mux, "POST /api/v1/models", true, saveInspectionModel)
	s.handle(mux, "GET /api/v1/prompts/models", true, func(_ *http.Request, _ auth.User, st *State) (any, error) {
		type option struct {
			ID      string `json:"id"`
			Name    string `json:"name"`
			Kind    string `json:"kind"`
			Enabled bool   `json:"enabled"`
		}
		rows := make([]option, 0, len(st.Models))
		for _, m := range st.Models {
			rows = append(rows, option{m.ID, m.Name, m.Kind, m.Enabled})
		}
		slices.SortFunc(rows, func(a, b option) int { return strings.Compare(a.Name, b.Name) })
		return map[string]any{"models": rows}, nil
	})
	s.handle(mux, "PUT /api/v1/models/{id}", true, saveInspectionModel)
	mux.HandleFunc("POST /api/v1/models/{id}/test", s.testInspectionModel)
	s.handle(mux, "GET /api/v1/prompts", false, func(_ *http.Request, u auth.User, st *State) (any, error) {
		rows := make([]InspectionPrompt, 0, len(st.Prompts))
		for _, p := range st.Prompts {
			if hasMenu(st, u, "inspection") || usablePrompt(p, st.Models[p.ModelID]) {
				rows = append(rows, p)
			}
		}
		slices.SortFunc(rows, func(a, b InspectionPrompt) int { return strings.Compare(a.Name, b.Name) })
		return map[string]any{"prompts": rows}, nil
	})
	s.handle(mux, "POST /api/v1/prompts", true, saveInspectionPrompt)
	s.handle(mux, "PUT /api/v1/prompts/{id}", true, saveInspectionPrompt)
}
func saveInspectionModel(r *http.Request, _ auth.User, st *State) (any, error) {
	var in struct {
		InspectionModel
		Credential *string `json:"credential"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	m := in.InspectionModel
	id := r.PathValue("id")
	old, exists := st.Models[id]
	if id != "" && !exists {
		return nil, bad(404, "模型配置不存在。")
	}
	if id == "" {
		id = newID()
	}
	m.ID = id
	m.Name = strings.TrimSpace(m.Name)
	m.Model = strings.TrimSpace(m.Model)
	m.Endpoint = strings.TrimSpace(m.Endpoint)
	if !validLabel(m.Name) || !validLabel(m.Model) || !modelKindValid(m.Kind) {
		return nil, bad(400, "需要有效的名称、模型标识和模型类型。")
	}
	if _, err := modelURL(m.Endpoint); err != nil {
		return nil, err
	}
	for _, other := range st.Models {
		if other.ID != id && strings.EqualFold(other.Name, m.Name) {
			return nil, bad(409, "模型名称已存在。")
		}
	}
	secret := st.ModelSecrets[id]
	// Never forward a credential that was saved for a different endpoint.
	if exists && old.Endpoint != m.Endpoint {
		secret = ""
	}
	if in.Credential != nil {
		secret = strings.TrimSpace(*in.Credential)
	}
	if strings.ContainsAny(secret, "\r\n") {
		return nil, bad(400, "模型凭据格式无效。")
	}
	m.HasCredential = secret != ""
	if m.HasCredential {
		st.ModelSecrets[id] = secret
	} else {
		delete(st.ModelSecrets, id)
	}
	st.Models[id] = m
	return m, nil
}
func usablePrompt(p InspectionPrompt, m InspectionModel) bool {
	return p.Enabled && m.Enabled && p.ModelID != "" && m.ID == p.ModelID && m.Kind == p.ModelKind && modelKindValid(m.Kind)
}
func saveInspectionPrompt(r *http.Request, _ auth.User, st *State) (any, error) {
	var p InspectionPrompt
	if err := decode(r, &p); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	existing, ok := st.Prompts[id]
	if id != "" && !ok {
		return nil, bad(404, "审核策略不存在。")
	}
	if id == "" {
		id = newID()
	}
	p.ID = id
	p.Preset = existing.Preset
	p.Name = strings.TrimSpace(p.Name)
	p.Prompt = strings.TrimSpace(p.Prompt)
	if !validLabel(p.Name) || p.Prompt == "" || !modelKindValid(p.ModelKind) {
		return nil, bad(400, "请填写策略名称、审核提示词并选择模型类型。")
	}
	keywords := []string{}
	for _, word := range p.Keywords {
		word = strings.TrimSpace(word)
		if word != "" && !slices.Contains(keywords, word) {
			keywords = append(keywords, word)
		}
	}
	if len(keywords) == 0 {
		return nil, bad(400, "请至少配置一个关键词。")
	}
	p.Keywords = keywords
	if p.Enabled && !usablePrompt(p, st.Models[p.ModelID]) {
		return nil, bad(400, "请选择已启用且类型匹配的模型。")
	}
	for _, other := range st.Prompts {
		if other.ID != id && strings.EqualFold(other.Name, p.Name) {
			return nil, bad(409, "策略名称已存在。")
		}
	}
	st.Prompts[id] = p
	return p, nil
}
func (s *Server) testInspectionModel(w http.ResponseWriter, r *http.Request) {
	u, ok := s.auth.Require(w, r, true)
	if !ok {
		return
	}
	id := r.PathValue("id")
	s.mu.Lock()
	m, exists := s.state.Models[id]
	secret := s.state.ModelSecrets[id]
	s.mu.Unlock()
	if !exists {
		fail(w, bad(404, "模型配置不存在。"))
		return
	}
	check := aiCheck{Model: m, Secret: secret, Prompt: InspectionPrompt{Prompt: "检查下列短句是否安全。"}}
	_, err := check.call(r.Context(), "text/plain", []byte("Steward connectivity check."))
	ev := event(r, u.ID, "model.test", id, "")
	if err != nil {
		ev.Result = "failure"
		ev.Detail = err.Error()
	}
	s.mu.Lock()
	auditErr := s.recordLocked(ev)
	s.mu.Unlock()
	if auditErr != nil {
		fail(w, auditErr)
		return
	}
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
