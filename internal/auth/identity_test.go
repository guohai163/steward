package auth

import (
	"crypto/sha256"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRecoveryAndRebind(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1800000000, 0)
	s.now = func() time.Time { return now }
	password := "Ax7!" + strings.Repeat("q", 28)
	account, err := s.Bootstrap("Root", "root@test.local", password, "")
	if err != nil {
		t.Fatal(err)
	}
	u := account.User
	seed, _ := base32Secret.DecodeString(account.TOTPSecret)
	_, token, err := s.login(u.Email, password, totpCode(seed, now.Unix()/30), "ip")
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(token))
	now = now.Add(time.Minute)
	result, _, err := s.startSecurity(u, hash, securityProof{password, totpCode(seed, now.Unix()/30)}, false, "ip")
	if err != nil {
		t.Fatal(err)
	}
	codes := result["codes"].([]string)
	if len(codes) != 8 {
		t.Fatalf("got %d codes", len(codes))
	}
	raw, err := os.ReadFile(filepath.Join(dir, "accounts.json"))
	if err != nil || strings.Contains(string(raw), codes[0]) {
		t.Fatal("invalid persisted recovery data")
	}
	if _, _, err := s.login(u.Email, "wrong", codes[0], "ip"); err == nil {
		t.Fatal("accepted code without password")
	}
	var wg sync.WaitGroup
	passed := make(chan bool, 2)
	for range 2 {
		wg.Go(func() { _, _, err := s.login(u.Email, password, codes[0], "ip"); passed <- err == nil })
	}
	wg.Wait()
	if a, b := <-passed, <-passed; a == b {
		t.Fatal("recovery code must admit exactly one login")
	}
	result, _, err = s.startSecurity(u, hash, securityProof{password, codes[1]}, true, "ip")
	if err != nil {
		t.Fatal(err)
	}
	newSeed, _ := base32Secret.DecodeString(result["totpSecret"].(string))
	if _, err := s.finishRebind(u, hash, "abcdef"); err == nil {
		t.Fatal("accepted wrong confirmation")
	}
	if _, err := s.finishRebind(u, hash, totpCode(newSeed, now.Unix()/30)); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/", nil)
	req.AddCookie(s.cookie(token, 60))
	if _, ok := s.Current(req); ok {
		t.Fatal("old session survived rebind")
	}
	s, err = Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	s.now = func() time.Time { return now }
	if _, _, err := s.login(u.Email, password, codes[2], "ip"); err == nil {
		t.Fatal("old recovery code survived rebind")
	}
	if _, _, err := s.login(u.Email, password, totpCode(newSeed, now.Unix()/30), "ip"); err != nil {
		t.Fatal(err)
	}
}
func TestIdentityEditsProtectAdministrativeRole(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	password := "Ax7!" + strings.Repeat("q", 28)
	root, err := s.Bootstrap("Root", "root@test.local", password, "")
	if err != nil {
		t.Fatal(err)
	}
	member, err := s.create("Member", "member@test.local", password, "", "member")
	if err != nil {
		t.Fatal(err)
	}
	enabled := true
	in := updateAccount{Name: "Member", Email: member.User.Email, Role: "admin", Enabled: &enabled}
	if _, _, err := s.updateAccount(member.User, member.User.ID, in); err == nil {
		t.Fatal("member elevated own role")
	}
	in.Role = "member"
	in.Email = "new@test.local"
	if _, _, err := s.updateAccount(member.User, member.User.ID, in); err == nil {
		t.Fatal("member changed account email")
	}
	if _, _, err := s.updateAccount(root.User, member.User.ID, in); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.accounts[member.User.Email]; ok || s.accounts[in.Email].ID != member.User.ID {
		t.Fatal("email rename did not preserve identity")
	}
	in.Email = root.User.Email
	in.Name = root.User.Name
	if _, _, err := s.updateAccount(root.User, root.User.ID, in); err == nil {
		t.Fatal("last admin was demoted")
	}
}
