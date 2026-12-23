package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ownwatch/ownwatch/internal/db"
	"golang.org/x/crypto/argon2"
)

const (
	SessionCookieName = "ownwatch_session"
	sessionTTL        = 14 * 24 * time.Hour
)

type Role string

const (
	RoleAdmin  Role = "Admin"
	RoleMember Role = "Member"
	RoleGuest  Role = "Guest"
)

type Principal struct {
	UserID               string
	Username             string
	DisplayName          string
	Role                 Role
	MaxConcurrentStreams int
	SessionID            string
	CSRFToken            string
}

// HashPassword hashes passwords using Argon2id with a 16-byte random salt.
func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	hash := argon2.IDKey([]byte(password), salt, 3, 64*1024, 2, 32)
	return fmt.Sprintf("argon2id$%s$%s", hex.EncodeToString(salt), hex.EncodeToString(hash)), nil
}

func VerifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 3 || parts[0] != "argon2id" {
		return false
	}
	salt, err := hex.DecodeString(parts[1])
	if err != nil {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil {
		return false
	}
	actual := argon2.IDKey([]byte(password), salt, 3, 64*1024, 2, uint32(len(expected)))
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func NewToken(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func IssueSession(store *db.Store, userID string, r *http.Request) (rawToken, csrfToken, sessionID string, err error) {
	rawToken, err = NewToken(32)
	if err != nil {
		return "", "", "", err
	}
	csrfToken, err = NewToken(16)
	if err != nil {
		return "", "", "", err
	}
	sid, err := NewToken(10)
	if err != nil {
		return "", "", "", err
	}
	sessionID = "ses-" + sid
	expires := time.Now().UTC().Add(sessionTTL).Format(time.RFC3339)

	_, err = store.Write.Exec(`
		INSERT INTO sessions (id, user_id, token_hash, csrf_token, user_agent, ip_address, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		sessionID, userID, HashToken(rawToken), csrfToken, r.UserAgent(), r.RemoteAddr, expires,
	)
	return rawToken, csrfToken, sessionID, err
}

func SetSessionCookie(w http.ResponseWriter, rawToken string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    rawToken,
		Path:     "/",
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func LookupSession(store *db.Store, rawToken string) (*Principal, error) {
	if rawToken == "" {
		return nil, errors.New("empty token")
	}
	row := store.Read.QueryRow(`
		SELECT s.id, s.csrf_token, s.expires_at, u.id, u.username, u.display_name, u.role, u.max_concurrent_streams
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = ?`, HashToken(rawToken))

	var p Principal
	var expiresRaw, roleStr string
	if err := row.Scan(&p.SessionID, &p.CSRFToken, &expiresRaw, &p.UserID, &p.Username, &p.DisplayName, &roleStr, &p.MaxConcurrentStreams); err != nil {
		return nil, err
	}
	exp, err := time.Parse(time.RFC3339, expiresRaw)
	if err != nil || time.Now().UTC().After(exp) {
		_, _ = store.Write.Exec("DELETE FROM sessions WHERE id = ?", p.SessionID)
		return nil, errors.New("session expired")
	}
	p.Role = Role(roleStr)
	_, _ = store.Write.Exec("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?", p.SessionID)
	return &p, nil
}

// RateLimiter protects login endpoints against credential stuffing.
type RateLimiter struct {
	mu       sync.Mutex
	attempts map[string]rateEntry
}

type rateEntry struct {
	count   int
	resetAt time.Time
}

func NewRateLimiter() *RateLimiter {
	return &RateLimiter{attempts: make(map[string]rateEntry)}
}

func (rl *RateLimiter) Allow(key string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	now := time.Now()
	entry, ok := rl.attempts[key]
	if !ok || now.After(entry.resetAt) {
		rl.attempts[key] = rateEntry{count: 1, resetAt: now.Add(5 * time.Minute)}
		return true
	}
	if entry.count >= 12 {
		return false
	}
	entry.count++
	rl.attempts[key] = entry
	return true
}

func (rl *RateLimiter) Reset(key string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.attempts, key)
}

func VerifyCSRF(r *http.Request, p *Principal) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	if strings.HasPrefix(strings.ToLower(r.Header.Get("Authorization")), "bearer ") {
		return true
	}
	provided := r.Header.Get("X-CSRF-Token")
	if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(p.CSRFToken)) == 1 {
		return true
	}
	return r.Header.Get("X-Requested-With") == "OwnWatch"
}
