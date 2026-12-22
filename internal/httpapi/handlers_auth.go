package httpapi

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type passwordChangeRequest struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}

	var req loginRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}

	ip := auth.ClientIP(r, s.trustedProxies)
	if allowed, retry := s.loginIPLimiter.Allow(ip); !allowed {
		return apperr.RateLimited(retry, "too many login attempts from this IP")
	}

	username, err := auth.NormalizeUsername(req.Username)
	if err != nil {
		return err
	}
	if allowed, retry := s.loginUserLimiter.Allow(username); !allowed {
		return apperr.RateLimited(retry, "too many login attempts for this username")
	}

	ua, err := s.users.GetUserByUsername(r.Context(), username)
	if errors.Is(err, apperr.ErrNotFound) {
		if dummyErr := s.hasher.VerifyDummy(r.Context(), req.Password); dummyErr != nil {
			return dummyErr
		}
		return apperr.Unauthorized("invalid_credentials", "invalid username or password")
	}
	if err != nil {
		return err
	}

	ok, err := s.hasher.Verify(r.Context(), req.Password, ua.PasswordHash)
	if err != nil {
		return err
	}
	if !ok {
		return apperr.Unauthorized("invalid_credentials", "invalid username or password")
	}
	user, err := s.recheckLoginUser(r.Context(), username, ua.PasswordHash)
	if err != nil {
		return err
	}

	if _, err := s.sessionMgr.Issue(r.Context(), w, user.UserID); err != nil {
		return err
	}
	if s.logger != nil {
		s.logger.Audit("auth_login", "userId", user.UserID, "username", user.Username, "ip", ip)
	}

	return writeJSON(w, http.StatusOK, map[string]any{
		"principal": authz.Principal{
			Authenticated: true,
			UserID:        user.UserID,
			Username:      user.Username,
			Role:          user.Role,
		},
	})
}

func (s *Server) recheckLoginUser(ctx context.Context, username string, verifiedHash store.PasswordHash) (store.User, error) {
	freshUA, err := s.users.GetUserByUsername(ctx, username)
	if errors.Is(err, apperr.ErrNotFound) {
		return store.User{}, apperr.Unauthorized("invalid_credentials", "invalid username or password")
	}
	if err != nil {
		return store.User{}, err
	}
	if subtle.ConstantTimeCompare([]byte(freshUA.PasswordHash.Raw()), []byte(verifiedHash.Raw())) != 1 {
		return store.User{}, apperr.Unauthorized("invalid_credentials", "invalid username or password")
	}
	if freshUA.User.Status == store.StatusPending {
		return store.User{}, apperr.Forbidden("email_not_verified", "please verify your email address before signing in")
	}
	if freshUA.User.Status != store.StatusActive {
		return store.User{}, apperr.Forbidden("account_disabled", "account is disabled")
	}
	return freshUA.User, nil
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	if cookie, err := r.Cookie(config.SessionCookieName); err == nil && cookie.Value != "" {
		if revErr := s.sessions.RevokeSession(r.Context(), auth.HashOpaqueToken(cookie.Value), s.now().UTC()); revErr != nil {
			return revErr
		}
	}
	s.sessionMgr.ClearCookie(w)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	principal, ok, _, err := s.sessionMgr.AuthenticateRequest(r.Context(), w, r)
	if err != nil {
		return err
	}
	if !ok {
		return apperr.Unauthorized("unauthorized", "authentication required")
	}
	if allowed, retry := s.pwChangeLimiter.Allow(principal.UserID); !allowed {
		return apperr.RateLimited(retry, "too many password change attempts")
	}

	var req passwordChangeRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}
	if err := auth.ValidatePassword(req.NewPassword); err != nil {
		return err
	}

	ua, err := s.users.GetUserByUsername(r.Context(), principal.Username)
	if err != nil {
		return err
	}
	matched, err := s.hasher.Verify(r.Context(), req.CurrentPassword, ua.PasswordHash)
	if err != nil {
		return err
	}
	if !matched {
		return apperr.Unauthorized("invalid_credentials", "current password is incorrect")
	}

	newHash, err := s.hasher.Hash(r.Context(), req.NewPassword)
	if err != nil {
		return err
	}
	if err := s.users.UpdateLocalPassword(r.Context(), principal.UserID, newHash); err != nil {
		return err
	}
	if err := s.sessions.RevokeOtherSessions(r.Context(), principal.UserID, principal.SessionHash, s.now().UTC()); err != nil {
		return err
	}
	if s.logger != nil {
		s.logger.Audit("auth_password_change", "userId", principal.UserID, "username", principal.Username)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
