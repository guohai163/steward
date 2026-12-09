package platform_test

import (
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/platform"
)

func TestInspectionManagerCanBindModelWithoutReadingPrivateConfiguration(t *testing.T) {
	dir := t.TempDir()
	users, err := auth.Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(dir, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { blobs.Close() })
	s, err := platform.Open(dir, users, blobs, 4096)
	if err != nil {
		t.Fatal(err)
	}
	pwd := "Ax7!" + strings.Repeat("q", 28)
	e, err := users.Bootstrap("Admin", "root@example.test", pwd, "")
	if err != nil {
		t.Fatal(err)
	}
	admin := login(t, s.Handler(), e, pwd, time.Now())
	u := decode[auth.Enrollment](t, admin.json(t, "POST", "/users", map[string]string{"name": "Review", "email": "review@example.test", "password": pwd}))
	review := login(t, s.Handler(), u, pwd, time.Now())
	if resp := review.json(t, "GET", "/prompts/models", nil); resp.Code != http.StatusForbidden {
		t.Fatalf("member model selector returned %d", resp.Code)
	}
	accepted(t, admin.json(t, "POST", "/groups", map[string]any{"name": "核查", "memberIds": []string{u.User.ID}, "permissions": []string{"inspection"}}))
	model := decode[platform.InspectionModel](t, admin.json(t, "POST", "/models", map[string]any{"name": "审核运行", "model": "internal-vision", "kind": "multimodal", "endpoint": "https://example.invalid/v1/chat/completions", "credential": "only-for-contract", "enabled": true}))
	if resp := review.json(t, "GET", "/models", nil); resp.Code != http.StatusForbidden {
		t.Fatal("full model list leaked")
	}
	opts := decode[struct{ Models []map[string]any }](t, review.json(t, "GET", "/prompts/models", nil))
	if len(opts.Models) != 1 || opts.Models[0]["id"] != model.ID || len(opts.Models[0]) != 4 || opts.Models[0]["enabled"] != true {
		t.Fatal("invalid model selector response")
	}
	prompts := decode[struct{ Prompts []platform.InspectionPrompt }](t, review.json(t, "GET", "/prompts", nil))
	if len(prompts.Prompts) != 3 {
		t.Fatal("disabled presets are hidden from review manager")
	}
	p := platform.InspectionPrompt{Name: "本地策略", ModelID: model.ID, ModelKind: "multimodal", Prompt: "review", Keywords: []string{"fixture"}, Enabled: true}
	accepted(t, review.json(t, "POST", "/prompts", p))
}
