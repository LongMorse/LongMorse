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

const opaqueTokenBytes = 32

// GenerateOpaqueToken creates a random 256-bit opaque token (unpadded base64url)
// and its hex-encoded SHA-256 digest.
func GenerateOpaqueToken() (raw, hash string, err error) {
	buf := make([]byte, opaqueTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate opaque token: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(buf)
	return raw, HashOpaqueToken(raw), nil
}

// HashOpaqueToken returns the hex-encoded SHA-256 hash of a raw opaque token.
func HashOpaqueToken(raw string) string {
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
	raw, hash, err := GenerateOpaqueToken()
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

// ClearCookie replaces any pending Set-Cookie header with an expired session cookie.
func (m *SessionManager) ClearCookie(w http.ResponseWriter) {
	w.Header().Del("Set-Cookie")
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
	hash := HashOpaqueToken(cookie.Value)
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

	ok, err := m.extendSessionIfDue(ctx, w, cookie.Value, now, &principal)
	if err != nil {
		return store.SessionPrincipal{}, false, true, err
	}
	if !ok {
		return store.SessionPrincipal{}, false, true, nil
	}
	return principal, true, true, nil
}

func (m *SessionManager) extendSessionIfDue(
	ctx context.Context,
	w http.ResponseWriter,
	cookieValue string,
	now time.Time,
	principal *store.SessionPrincipal,
) (bool, error) {
	slideCutoff := config.SessionTTL - config.SessionSlideInterval
	if principal.ExpiresAt.Sub(now) > slideCutoff {
		return true, nil
	}
	newExpiresAt := now.Add(config.SessionTTL)
	if err := m.sessions.ExtendSession(ctx, principal.SessionHash, newExpiresAt); err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	principal.ExpiresAt = newExpiresAt
	m.setSessionCookie(w, cookieValue, int(config.SessionTTL.Seconds()), newExpiresAt)
	return true, nil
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
