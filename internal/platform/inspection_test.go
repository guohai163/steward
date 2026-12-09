package platform

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"steward/internal/auth"
	"steward/internal/objects"
)

// Use the real JSON/HTTP request contract without calling an external provider.
type fixtureTransport func(*http.Request) (*http.Response, error)

func (f fixtureTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAIInspectsWholeQuarantinedObject(t *testing.T) {
	blobs, err := objects.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { blobs.Close() })
	check := aiCheck{Prompt: InspectionPrompt{Name: "内容复核", Prompt: "policy fixture", Keywords: []string{"restricted"}}, Model: InspectionModel{ID: "m", Kind: "multimodal", Endpoint: "https://inspection.invalid/model", Model: "vision"}, Secret: "unit-test-only"}
	plan := AIPlan{check}
	savedClient := modelHTTP
	t.Cleanup(func() { modelHTTP = savedClient })
	var calls int
	reply := `{"choices":[{"finish_reason":"stop","message":{"content":"{\"flagged\":false}"}}]}`
	modelHTTP = &http.Client{Transport: fixtureTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("Authorization") != "Bearer unit-test-only" {
			t.Error("missing configured credential")
		}
		var form struct {
			Messages []struct {
				Role    string
				Content json.RawMessage
			}
			Model string
		}
		if err := json.NewDecoder(r.Body).Decode(&form); err != nil {
			t.Fatal(err)
		}
		if len(form.Messages) != 2 || form.Messages[0].Role != "system" || form.Messages[1].Role != "user" || bytes.Contains(form.Messages[0].Content, []byte("fixture input")) || !bytes.Contains(form.Messages[0].Content, []byte("policy fixture")) {
			t.Error("policy and file inputs not separated")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply)), Header: http.Header{}}, nil
	})}
	stage := func(body []byte) *objects.Staged {
		u, err := blobs.Stage(t.Context(), bytes.NewReader(body), maxAIInput)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { u.Discard() })
		return u
	}
	plain := stage([]byte("fixture input"))
	if mime, err := plan.Inspect(t.Context(), plain); err != nil || mime != "text/plain" {
		t.Fatal("text moderation", mime, err)
	}
	if err := plain.Publish(); err != nil {
		t.Fatal(err)
	}
	if err := plain.FinishPublication(true); err != nil {
		t.Fatal(err)
	}
	for _, body := range [][]byte{[]byte("example RESTRICTED"), {0, 1, 2, 3}} {
		u := stage(body)
		if _, err := plan.Inspect(t.Context(), u); err == nil {
			t.Fatal("expected rejection")
		}
		if !errors.Is(u.Publish(), objects.ErrNotInspected) {
			t.Fatal("rejected input approved")
		}
	}
	if calls != 1 {
		t.Errorf("local rejection made %d extra requests", calls-1)
	}
	reply = `{"choices":[{"finish_reason":"stop","message":{"content":"{\"flagged\":true}"}}]}`
	if _, err := plan.Inspect(t.Context(), stage([]byte("test"))); err == nil {
		t.Fatal("model rejection ignored")
	}
	png := stage([]byte("\x89PNG\r\n\x1a\nfixture"))
	reply = `{"choices":[{"finish_reason":"stop","message":{"content":"{\"flagged\":false}"}}]}`
	if _, err := plan.Inspect(t.Context(), png); err == nil {
		t.Fatal("image passed without OCR")
	}
	reply = `{"choices":[{"finish_reason":"stop","message":{"content":"{\"flagged\":false,\"ocrText\":\"restricted\"}"}}]}`
	if _, err := plan.Inspect(t.Context(), png); err == nil {
		t.Fatal("image keyword ignored")
	}
	reply = `{"choices":[{"finish_reason":"stop","message":{"content":"{\"flagged\":false,\"ocrText\":\"\"}"}}]}`
	if mime, err := plan.Inspect(t.Context(), png); err != nil || mime != "image/png" {
		t.Fatal(mime, err)
	}
}

func TestModelVerdictFailsClosed(t *testing.T) {
	for _, body := range []string{`{}`, `{"results":[]}`, `{"results":[{}]}`, `{"error":"invalid","results":[{"flagged":false}]}`, `{"results":[{"flagged":"false"}]}`} {
		if _, err := decodeVerdict("moderation", []byte(body)); err == nil {
			t.Error(body)
		}
	}
	if v, err := decodeVerdict("moderation", []byte(`{"results":[{"flagged":false,"categories":{"violence":false}}]}`)); err != nil || v.Flagged == nil || *v.Flagged {
		t.Fatal(err)
	}
	for _, wire := range []string{`{"choices":[{"finish_reason":"length","message":{"content":"{\"flagged\":false}"}}]}`, `{"choices":[{"finish_reason":"stop","message":{"refusal":"cannot inspect","content":"{\"flagged\":false}"}}]}`} {
		if _, err := decodeVerdict("multimodal", []byte(wire)); err == nil {
			t.Error("accepted incomplete response")
		}
	}
}

func TestModelAndPromptConfiguration(t *testing.T) {
	st := &State{Models: map[string]InspectionModel{}, ModelSecrets: map[string]string{}, Prompts: defaultPrompts()}
	admin := auth.User{Role: "admin"}
	call := func(id, body string) InspectionModel {
		r := httptest.NewRequest("POST", "/api/v1/models", strings.NewReader(body))
		r.SetPathValue("id", id)
		result, err := saveInspectionModel(r, admin, st)
		if err != nil {
			t.Fatal(err)
		}
		return result.(InspectionModel)
	}
	body := map[string]any{"name": "test", "kind": "multimodal", "endpoint": "https://inspection.invalid/chat", "model": "vision", "credential": "fixture-private", "enabled": true}
	request := func() string { b, _ := json.Marshal(body); return string(b) }
	m := call("", request())
	rendered, _ := json.Marshal(m)
	if !m.HasCredential || strings.Contains(string(rendered), "fixture-private") {
		t.Fatal("credential status/visibility")
	}
	delete(body, "credential")
	m = call(m.ID, request())
	if !m.HasCredential {
		t.Fatal("credential lost on edit")
	}
	p := st.Prompts["prompt-leaders"]
	p.Enabled = true
	p.ModelID = m.ID
	b, _ := json.Marshal(p)
	r := httptest.NewRequest("PUT", "/api/v1/prompts/"+p.ID, bytes.NewReader(b))
	r.SetPathValue("id", p.ID)
	if _, err := saveInspectionPrompt(r, admin, st); err != nil {
		t.Fatal(err)
	}
	plan, err := selectedAI(st, []string{p.ID})
	if err != nil || len(plan) != 1 || plan[0].Secret != "fixture-private" {
		t.Fatal("could not select active prompt")
	}
	body["endpoint"] = "https://other.invalid/chat"
	body["enabled"] = false
	m = call(m.ID, request())
	if m.HasCredential {
		t.Fatal("credential copied to another endpoint")
	}
	if _, err := selectedAI(st, []string{p.ID}); err == nil {
		t.Fatal("disabled model permitted")
	}
}
