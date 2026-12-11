package httpapi

import (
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
	if ua.User.Status != store.StatusActive {
		return apperr.Forbidden("account_disabled", "account is disabled")
	}

	if _, err := s.sessionMgr.Issue(r.Context(), w, ua.User.UserID); err != nil {
		return err
	}
	if s.logger != nil {
		s.logger.Audit("auth_login", "userId", ua.User.UserID, "username", ua.User.Username, "ip", ip)
	}

	return writeJSON(w, http.StatusOK, map[string]any{
		"principal": authz.Principal{
			Authenticated: true,
			UserID:        ua.User.UserID,
			Username:      ua.User.Username,
			Role:          ua.User.Role,
		},
	})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) error {
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	if cookie, err := r.Cookie(config.SessionCookieName); err == nil && cookie.Value != "" {
		if revErr := s.sessions.RevokeSession(r.Context(), auth.HashSessionToken(cookie.Value), s.now().UTC()); revErr != nil {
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
		s.logger.Audit("auth_password_change", "userId", principal.UserID)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
