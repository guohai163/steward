package platform

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"steward/internal/auth"
)

func adminReq(method, id, body string) *http.Request {
	r := httptest.NewRequest(method, "/api/v1", strings.NewReader(body))
	r.SetPathValue("id", id)
	return r
}

func TestBucketGrantsApplyToListingAndRead(t *testing.T) {
	st := &State{Buckets: map[string]Bucket{}, Files: map[string]map[string]File{}, Groups: map[string]Group{"ops": {ID: "ops", MemberIDs: []string{"m"}}}}
	admin := auth.User{ID: "a", Role: "admin", Enabled: true}
	member := auth.User{ID: "m", Role: "member", Enabled: true}
	s := &Server{}
	out, err := createBucket(adminReq("POST", "", `{"name":"data.local","quota":2048}`), admin, st)
	if err != nil {
		t.Fatal(err)
	}
	id := out.(bucketView).ID
	if _, err := createBucket(adminReq("POST", "", `{"name":"data.local"}`), admin, st); err == nil {
		t.Fatal("accepted duplicate bucket")
	}
	st.Files[id]["example"] = File{Path: "example", Size: 123}
	b := st.Buckets[id]
	b.Grants["m"] = "write"
	req := adminReq("GET", id, "")
	assertBucket := func(wantAccess string) {
		t.Helper()
		resp, err := listBuckets(req, member, st)
		if err != nil {
			t.Fatal(err)
		}
		rows := resp.(map[string]any)["buckets"].([]bucketView)
		if len(rows) != 1 || rows[0].Access != wantAccess {
			t.Fatalf("unexpected rows %+v", rows)
		}
		b, err := json.Marshal(rows[0])
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err = json.Unmarshal(b, &fields); err != nil {
			t.Fatal(err)
		}
		if wantAccess == "write" {
			if _, ok := fields["used"]; ok {
				t.Fatal("write-only response reveals usage")
			}
			if _, ok := fields["count"]; ok {
				t.Fatal("write-only response reveals file count")
			}
		} else if fields["used"] != float64(123) || fields["count"] != float64(1) {
			t.Fatalf("missing usage: %s", b)
		}
	}
	assertBucket("write")
	if _, err := (&Server{}).directory(req, member, st); err == nil {
		t.Fatal("write-only grant allowed listing files")
	}
	if _, err := s.setGrant(adminReq("PUT", id, `{"groupId":"ops","mode":"read"}`), admin, st); err != nil {
		t.Fatal(err)
	}
	assertBucket("readwrite")
	if _, err := (&Server{}).directory(req, member, st); err != nil {
		t.Fatal(err)
	}
	if _, err := s.setGrant(adminReq("PUT", id, `{"groupId":"ops","mode":"none"}`), admin, st); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Server{}).directory(req, member, st); err == nil {
		t.Fatal("revoked grant remained effective")
	}
}

func TestHeaderRuleCatalog(t *testing.T) {
	st := &State{Rules: defaultRules()}
	if len(st.Rules) != 4 {
		t.Fatalf("got %d presets", len(st.Rules))
	}
	admin := auth.User{Role: "admin", Enabled: true}
	input := `{"name":"Custom","mime":"Application/X-Custom","signature":"af 00","offset":4,"enabled":true}`
	resp, err := saveRule(adminReq("POST", "", input), admin, st)
	if err != nil {
		t.Fatal(err)
	}
	rule := resp.(Rule)
	if rule.MIME != "application/x-custom" || rule.Signature != "AF00" || rule.Offset != 4 {
		t.Fatalf("unexpected rule %+v", rule)
	}
	if _, err := saveRule(adminReq("POST", "", input), admin, st); err == nil {
		t.Fatal("accepted duplicate")
	}
	rule.Enabled = false
	body, _ := json.Marshal(rule)
	if _, err := saveRule(adminReq("PUT", rule.ID, string(body)), admin, st); err != nil {
		t.Fatal(err)
	}
	resp, err = listRules(adminReq("GET", "", ""), auth.User{Role: "member"}, st)
	if err != nil {
		t.Fatal(err)
	}
	if rows := resp.(map[string]any)["rules"].([]Rule); len(rows) != 4 {
		t.Fatal("disabled rule available", rows)
	}
	for _, sig := range []string{"F F", "zz", "", "AB 0"} {
		rule.Signature = sig
		if _, err := normalizeRule(rule); err == nil {
			t.Fatalf("accepted invalid signature %q", sig)
		}
	}
}

func TestGroupValidationAndUnknownPrincipals(t *testing.T) {
	users, err := auth.Open(t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{auth: users}
	st := &State{Groups: map[string]Group{}, Buckets: map[string]Bucket{"b": {ID: "b"}}}
	admin := auth.User{Role: "admin", Enabled: true}
	resp, err := s.saveGroup(adminReq("POST", "", `{"name":"编审","memberIds":[]}`), admin, st)
	if err != nil {
		t.Fatal(err)
	}
	g := resp.(Group)
	if _, err := s.saveGroup(adminReq("PUT", g.ID, `{"name":"运营","memberIds":["missing"]}`), admin, st); err == nil {
		t.Fatal("accepted unknown member")
	}
	if st.Groups[g.ID].Name != g.Name {
		t.Fatal("invalid edit modified group")
	}
	if _, err := s.saveGroup(adminReq("PUT", g.ID, `{"name":"运营","memberIds":[]}`), admin, st); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{"groupId":"missing","mode":"read"}`, `{"userId":"missing","mode":"read"}`, `{"userId":"x","groupId":"g","mode":"write"}`, `{"groupId":"g","mode":"admin"}`} {
		if _, err := s.setGrant(adminReq("PUT", "b", body), admin, st); err == nil {
			t.Fatalf("accepted invalid grant %s", body)
		}
	}
}
