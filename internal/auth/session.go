// Package auth provides 30-day sliding sessions, username/password validation,
// semaphore-bounded Argon2id hashing, CSRF verification, and token-bucket rate limits.
package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

const sessionTokenBytes = 32

// GenerateSessionToken creates a random opaque cookie value and its SHA-256 hex digest.
func GenerateSessionToken() (raw, hash string, err error) {
	buf := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate session token: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashSessionToken(raw), nil
}

// HashSessionToken returns the hex-encoded SHA-256 hash of a raw session token.
func HashSessionToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// SessionManager issues, clears, and slides 30-day session cookies.
type SessionManager struct {
	sessions           store.SessionStore
	insecureDevCookies bool
	now                func() time.Time
}

// NewSessionManager constructs a SessionManager backed by sessions.
func NewSessionManager(sessions store.SessionStore, insecureDevCookies bool) *SessionManager {
	return &SessionManager{
		sessions:           sessions,
		insecureDevCookies: insecureDevCookies,
		now:                time.Now,
	}
}

// WithClock overrides the clock used for session timestamps (useful in tests).
func (m *SessionManager) WithClock(fn func() time.Time) *SessionManager {
	if fn != nil {
		m.now = fn
	}
	return m
}

// Issue creates a new session in store and writes the Set-Cookie header to w.
func (m *SessionManager) Issue(ctx context.Context, w http.ResponseWriter, userID string) (string, error) {
	raw, hash, err := GenerateSessionToken()
	if err != nil {
		return "", err
	}
	now := m.now().UTC()
	expiresAt := now.Add(config.SessionTTL)
	if err := m.sessions.CreateSession(ctx, hash, userID, now, expiresAt); err != nil {
		return "", err
	}
	m.setSessionCookie(w, raw, int(config.SessionTTL.Seconds()), expiresAt)
	return hash, nil
}

// ClearCookie writes an expired Set-Cookie header removing the browser session cookie.
func (m *SessionManager) ClearCookie(w http.ResponseWriter) {
	m.setSessionCookie(w, "", -1, time.Unix(0, 0).UTC())
}

// AuthenticateRequest resolves the session cookie from r and slides expiration if > 1 day old.
func (m *SessionManager) AuthenticateRequest(ctx context.Context, w http.ResponseWriter, r *http.Request) (principal store.SessionPrincipal, authenticated bool, hadCookie bool, err error) {
	cookie, err := r.Cookie(config.SessionCookieName)
	if errors.Is(err, http.ErrNoCookie) {
		return store.SessionPrincipal{}, false, false, nil
	}
	if err != nil {
		return store.SessionPrincipal{}, false, false, err
	}
	if cookie.Value == "" {
		return store.SessionPrincipal{}, false, true, nil
	}

	now := m.now().UTC()
	hash := HashSessionToken(cookie.Value)
	principal, err = m.sessions.GetSession(ctx, hash, now)
	if errors.Is(err, apperr.ErrUnauthorized) {
		return store.SessionPrincipal{}, false, true, nil
	}
	if err != nil {
		return store.SessionPrincipal{}, false, true, err
	}
	if principal.Status != store.StatusActive {
		return store.SessionPrincipal{}, false, true, nil
	}

	slideCutoff := config.SessionTTL - config.SessionSlideInterval
	if principal.ExpiresAt.Sub(now) <= slideCutoff {
		newExpiresAt := now.Add(config.SessionTTL)
		if err := m.sessions.ExtendSession(ctx, principal.SessionHash, newExpiresAt); err != nil {
			return store.SessionPrincipal{}, false, true, err
		}
		principal.ExpiresAt = newExpiresAt
		m.setSessionCookie(w, cookie.Value, int(config.SessionTTL.Seconds()), newExpiresAt)
	}
	return principal, true, true, nil
}

func (m *SessionManager) setSessionCookie(w http.ResponseWriter, value string, maxAge int, expires time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:     config.SessionCookieName,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		Expires:  expires,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   !m.insecureDevCookies,
	})
}
