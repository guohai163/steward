// Package auth manages Steward's single-server accounts and browser sessions.
package auth

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/mail"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"steward/internal/postgres"
)

const passwordIterations = 600000
const sessionLifetime = 8 * time.Hour

type User struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Email   string `json:"email"`
	Role    string `json:"role"`
	Enabled bool   `json:"enabled"`
	TOTP    bool   `json:"totp"`
}

type Enrollment struct {
	User       User   `json:"user"`
	TOTPSecret string `json:"totpSecret"`
}

type account struct {
	RecoveryHashes []string `json:"recoveryHashes,omitempty"`
	User
	Salt       []byte `json:"salt"`
	Hash       []byte `json:"hash"`
	Iterations int    `json:"iterations"`
	Seed       []byte `json:"seed"`
	LastStep   int64  `json:"lastStep"`
}

type session struct {
	userID string
	expiry time.Time
}

type attemptWindow struct {
	until time.Time
	count int
}

type Store struct {
	pendingRebind map[[32]byte]pendingRebind
	Manage        func(User, *http.Request) bool
	pg            *postgres.Store
	mu            sync.Mutex
	path          string
	secure        bool
	accounts      map[string]account   // normalized email
	sessions      map[[32]byte]session // hash of opaque cookie
	attempts      map[string]attemptWindow
	hashSlots     chan struct{}
	now           func() time.Time

	// Audit is configured before serving HTTP. No passwords, OTPs or session tokens are passed to it.
	Audit func(r *http.Request, actorID, action, target string, success bool)
}

func newStore(secureCookies bool) *Store {
	return &Store{
		secure:   secureCookies,
		accounts: make(map[string]account), sessions: make(map[[32]byte]session),
		attempts: make(map[string]attemptWindow), hashSlots: make(chan struct{}, 4), now: time.Now,
	}
}

func Open(dataDir string, secureCookies bool) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, err
	}
	s := newStore(secureCookies)
	s.path = filepath.Join(dataDir, "accounts.json")
	raw, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &s.accounts); err != nil {
		return nil, fmt.Errorf("读取账户库: %w", err)
	}
	if len(s.accounts) == 0 {
		return nil, errors.New("已有账户库缺少账户")
	}
	for email, a := range s.accounts {
		if a.Email != email || a.ID == "" || len(a.Hash) != 32 || len(a.Salt) < 16 || len(a.Seed) < 16 || a.Iterations != passwordIterations {
			return nil, errors.New("账户库记录无效")
		}
	}
	return s, nil
}

func (s *Store) Users() []User {
	s.mu.Lock()
	defer s.mu.Unlock()
	users := make([]User, 0, len(s.accounts))
	for _, a := range s.accounts {
		users = append(users, a.User)
	}
	sort.Slice(users, func(i, j int) bool { return users[i].Email < users[j].Email })
	return users
}

func (s *Store) User(id string) (User, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, a := range s.accounts {
		if a.ID == id {
			return a.User, true
		}
	}
	return User{}, false
}

var errStorage = errors.New("保存账户失败")
var errDuplicate = errors.New("邮箱已注册")
var errInitialized = errors.New("管理员已初始化")

// save writes a complete replacement before committing the in-memory snapshot.
// The first writer links exclusively so concurrent bootstrap commands cannot overwrite credentials.
func (s *Store) save(a account) error {
	if s.pg != nil {
		return s.savePostgres(a)
	}
	next := maps.Clone(s.accounts)
	for email, existing := range next {
		if existing.ID == a.ID && email != a.Email {
			delete(next, email)
		}
	}
	next[a.Email] = a
	file, err := os.CreateTemp(filepath.Dir(s.path), ".accounts-")
	if err != nil {
		return fmt.Errorf("%w: %w", errStorage, err)
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(next)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		if len(s.accounts) == 0 {
			err = os.Link(file.Name(), s.path)
			if errors.Is(err, os.ErrExist) {
				return errInitialized
			}
		} else {
			err = os.Rename(file.Name(), s.path)
		}
	}
	if err != nil {
		return fmt.Errorf("%w: %w", errStorage, err)
	}
	s.accounts = next
	return nil
}

func validPassword(password string) bool {
	if !utf8.ValidString(password) || utf8.RuneCountInString(password) != 32 {
		return false
	}
	var lower, upper, digit, symbol bool
	for _, r := range password {
		if unicode.IsSpace(r) || !unicode.IsPrint(r) {
			return false
		}
		lower = lower || unicode.IsLower(r)
		upper = upper || unicode.IsUpper(r)
		digit = digit || unicode.IsDigit(r)
		symbol = symbol || unicode.IsPunct(r) || unicode.IsSymbol(r)
	}
	return lower && upper && digit && symbol
}

// GeneratePassword returns a random 32-character password matching the account policy.
func GeneratePassword() string {
	for {
		password := base64.RawStdEncoding.EncodeToString(randomBytes(24))
		if validPassword(password) {
			return password
		}
	}
}

var base32Secret = base32.StdEncoding.WithPadding(base32.NoPadding)

func randomBytes(size int) []byte {
	b := make([]byte, size)
	rand.Read(b)
	return b
}

func passwordHash(password string, salt []byte, rounds int) []byte {
	result, err := pbkdf2.Key(sha256.New, password, salt, rounds, 32)
	if err != nil {
		panic(err)
	} // Inputs and derived key size are validated constants.
	return result
}

func (s *Store) Bootstrap(name, email, password, totpSecret string) (Enrollment, error) {
	return s.create(name, email, password, totpSecret, "admin")
}

func (s *Store) create(name, email, password, seed, role string) (Enrollment, error) {
	name = strings.TrimSpace(name)
	email = strings.ToLower(strings.TrimSpace(email))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || len(email) > 254 || name == "" || utf8.RuneCountInString(name) > 100 {
		return Enrollment{}, errors.New("请输入有效的姓名和邮箱")
	}
	if !validPassword(password) {
		return Enrollment{}, errors.New("密码需要恰好 32 个字符，包含大小写字母、数字、符号，且不含空白")
	}
	secret := randomBytes(20)
	if seed != "" {
		secret, err = base32Secret.DecodeString(strings.TrimRight(strings.ToUpper(strings.TrimSpace(seed)), "="))
		if err != nil || len(secret) < 16 || len(secret) > 64 {
			return Enrollment{}, errors.New("TOTP 密钥需要有效 Base32 编码，经解码后为 16 至 64 字节")
		}
	}
	a := account{User: User{ID: base64.RawURLEncoding.EncodeToString(randomBytes(16)), Name: name, Email: email, Role: role, Enabled: true},
		Salt: randomBytes(16), Iterations: passwordIterations, Seed: secret, LastStep: -1}
	a.Hash = passwordHash(password, a.Salt, a.Iterations)
	s.mu.Lock()
	defer s.mu.Unlock()
	if role == "admin" && len(s.accounts) > 0 {
		return Enrollment{}, errInitialized
	}
	if _, exists := s.accounts[email]; exists {
		return Enrollment{}, errDuplicate
	}
	if err := s.save(a); err != nil {
		return Enrollment{}, err
	}
	return Enrollment{User: a.User, TOTPSecret: base32Secret.EncodeToString(secret)}, nil
}
