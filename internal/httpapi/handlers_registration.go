package httpapi

import (
	"errors"
	"net/http"
	"strings"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/mail"
	"github.com/LongMorse/LongMorse/internal/store"
)

type registerRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Email    string `json:"email"`
}

type verifyEmailRequest struct {
	Token string `json:"token"`
}

type passwordResetRequest struct {
	Identifier string `json:"identifier"`
}

type passwordResetConfirmRequest struct {
	Token       string `json:"token"`
	NewPassword string `json:"newPassword"`
}

const globalMailLimiterKey = "global_outbound_mail"

func (s *Server) ensureRegistrationEnabled() error {
	if !s.registrationEnabled || s.registration == nil || s.mailer == nil {
		return apperr.NotFound("not found")
	}
	return nil
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) error {
	if err := s.ensureRegistrationEnabled(); err != nil {
		return err
	}
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	ip := auth.ClientIP(r, s.trustedProxies)
	if allowed, retry := s.registerIPLimiter.Allow(ip); !allowed {
		s.alertRateLimit("register", ip)
		return apperr.RateLimited(retry, "too many registration attempts from this IP")
	}

	var req registerRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}
	username, err := auth.NormalizeUsername(req.Username)
	if err != nil {
		return err
	}
	email, err := auth.NormalizeEmail(req.Email)
	if err != nil {
		return err
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		return err
	}

	pwHash, err := s.unauthHasher.Hash(r.Context(), req.Password)
	if err != nil {
		return err
	}
	rawToken, tokenHash, err := auth.GenerateOpaqueToken()
	if err != nil {
		return err
	}

	now := s.now().UTC()
	expiresAt := now.Add(config.EmailVerifyTokenTTL)
	allowResend := func() bool {
		ok, _ := s.recipientMailLimiter.Allow(email)
		return ok
	}

	user, err := s.registration.CreatePendingLocalUser(r.Context(), username, email, pwHash, tokenHash, now, expiresAt, allowResend)
	if errors.Is(err, store.ErrEmailTaken) || errors.Is(err, store.ErrPendingResendThrottled) {
		return writeJSON(w, http.StatusAccepted, map[string]string{"status": "verification_sent"})
	}
	isResend := errors.Is(err, store.ErrPendingResent)
	if err != nil && !isResend {
		return err
	}

	if err := s.deliverVerificationEmail(r, user, email, rawToken, isResend); err != nil {
		return err
	}
	if s.logger != nil {
		s.logger.Audit("auth_register_pending", "userId", user.UserID, "username", user.Username, "resend", isResend, "ip", ip)
	}
	return writeJSON(w, http.StatusAccepted, map[string]string{"status": "verification_sent"})
}

func (s *Server) deliverVerificationEmail(r *http.Request, user store.User, email, rawToken string, isResend bool) error {
	if allowed, retry := s.globalMailLimiter.Allow(globalMailLimiterKey); !allowed {
		if isResend {
			if s.logger != nil {
				s.logger.Warn("registration_resend_global_rate_limited", "userId", user.UserID)
			}
			return nil
		}
		s.rollbackPendingUser(r, user.UserID)
		return apperr.New(apperr.ErrUpstreamUnavailable, "mail_unavailable", "verification email service is temporarily busy").WithStatus(http.StatusServiceUnavailable).WithRetryAfter(retry)
	}

	locale := resolveEmailLocale(r.Header.Get("Accept-Language"))
	subject, body := mail.FormatVerificationEmail(locale, s.publicOrigin, user.Username, rawToken)
	sendErr := s.mailer.Send(r.Context(), email, subject, body)
	if sendErr == nil {
		return nil
	}
	if s.logger != nil {
		s.logger.Error("registration_email_send_failed", "userId", user.UserID, "resend", isResend, "error", sendErr.Error())
	}
	if isResend {
		return nil
	}
	s.rollbackPendingUser(r, user.UserID)
	apiErr := apperr.New(apperr.ErrUpstreamUnavailable, "mail_unavailable", "unable to send verification email right now").WithStatus(http.StatusServiceUnavailable)
	if errors.Is(sendErr, mail.ErrBusy) {
		apiErr = apiErr.WithRetryAfter(config.Argon2RetryAfterSeconds)
	}
	return apiErr
}

func (s *Server) rollbackPendingUser(r *http.Request, userID string) {
	if err := s.registration.DeletePendingUser(r.Context(), userID); err != nil && s.logger != nil {
		s.logger.Warn("rollback_pending_user_failed", "userId", userID, "error", err.Error())
	}
}

func (s *Server) handleVerifyEmail(w http.ResponseWriter, r *http.Request) error {
	if err := s.ensureRegistrationEnabled(); err != nil {
		return err
	}
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	ip := auth.ClientIP(r, s.trustedProxies)
	if allowed, retry := s.verifyConfirmLimiter.Allow(ip); !allowed {
		s.alertRateLimit("verify_email", ip)
		return apperr.RateLimited(retry, "too many verification attempts from this IP")
	}

	var req verifyEmailRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}
	token := strings.TrimSpace(req.Token)
	if token == "" {
		return apperr.InvalidInput("invalid_or_expired_token", "verification token is invalid or expired")
	}

	tokenHash := auth.HashOpaqueToken(token)
	user, err := s.registration.ConsumeVerifyEmailToken(r.Context(), tokenHash, s.now().UTC())
	if err != nil {
		return err
	}

	if _, err := s.sessionMgr.Issue(r.Context(), w, user.UserID); err != nil {
		return err
	}
	if s.logger != nil {
		s.logger.Audit("auth_email_verified", "userId", user.UserID, "username", user.Username, "ip", ip)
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

func (s *Server) handlePasswordResetRequest(w http.ResponseWriter, r *http.Request) error {
	if err := s.ensureRegistrationEnabled(); err != nil {
		return err
	}
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	ip := auth.ClientIP(r, s.trustedProxies)
	if allowed, retry := s.passwordResetLimiter.Allow(ip); !allowed {
		s.alertRateLimit("password_reset_request", ip)
		return apperr.RateLimited(retry, "too many password reset requests from this IP")
	}

	var req passwordResetRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}
	rawID := strings.TrimSpace(req.Identifier)
	if rawID == "" {
		return apperr.InvalidInput("invalid_identifier", "username or email is required")
	}

	normalized, ok := normalizeResetIdentifier(rawID)
	if !ok {
		return writeJSON(w, http.StatusAccepted, map[string]string{"status": "reset_sent"})
	}

	user, err := s.registration.GetActiveUserByIdentifierWithEmail(r.Context(), normalized)
	if errors.Is(err, apperr.ErrNotFound) {
		return writeJSON(w, http.StatusAccepted, map[string]string{"status": "reset_sent"})
	}
	if err != nil {
		return err
	}

	if err := s.issueAndSendResetEmail(r, user); err != nil {
		return err
	}
	return writeJSON(w, http.StatusAccepted, map[string]string{"status": "reset_sent"})
}

func normalizeResetIdentifier(rawID string) (string, bool) {
	if strings.Contains(rawID, "@") {
		email, err := auth.NormalizeEmail(rawID)
		return email, err == nil
	}
	username, err := auth.NormalizeUsername(rawID)
	return username, err == nil
}

func (s *Server) issueAndSendResetEmail(r *http.Request, user store.User) error {
	if allowed, _ := s.recipientMailLimiter.Allow(user.Email); !allowed {
		return nil
	}
	if allowed, _ := s.globalMailLimiter.Allow(globalMailLimiterKey); !allowed {
		if s.logger != nil {
			s.logger.Warn("password_reset_global_rate_limited", "userId", user.UserID)
		}
		return nil
	}
	rawToken, tokenHash, err := auth.GenerateOpaqueToken()
	if err != nil {
		return err
	}
	now := s.now().UTC()
	if err := s.registration.CreatePasswordResetToken(r.Context(), user.UserID, tokenHash, now, now.Add(config.PasswordResetTokenTTL)); err != nil {
		return err
	}
	locale := resolveEmailLocale(r.Header.Get("Accept-Language"))
	subject, body := mail.FormatPasswordResetEmail(locale, s.publicOrigin, user.Username, rawToken)
	if sendErr := s.mailer.Send(r.Context(), user.Email, subject, body); sendErr != nil && s.logger != nil {
		s.logger.Error("password_reset_email_send_failed", "userId", user.UserID, "error", sendErr.Error())
	}
	return nil
}

func (s *Server) handlePasswordResetConfirm(w http.ResponseWriter, r *http.Request) error {
	if err := s.ensureRegistrationEnabled(); err != nil {
		return err
	}
	if err := auth.CheckCSRF(r); err != nil {
		return err
	}
	ip := auth.ClientIP(r, s.trustedProxies)
	if allowed, retry := s.verifyConfirmLimiter.Allow(ip); !allowed {
		s.alertRateLimit("password_reset_confirm", ip)
		return apperr.RateLimited(retry, "too many password reset attempts from this IP")
	}

	var req passwordResetConfirmRequest
	if err := decodeJSONBody(w, r, config.MaxAuthBodyBytes, &req); err != nil {
		return err
	}
	token := strings.TrimSpace(req.Token)
	if token == "" {
		return apperr.InvalidInput("invalid_or_expired_token", "reset token is invalid or expired")
	}
	if err := auth.ValidatePassword(req.NewPassword); err != nil {
		return err
	}

	newHash, err := s.unauthHasher.Hash(r.Context(), req.NewPassword)
	if err != nil {
		return err
	}
	tokenHash := auth.HashOpaqueToken(token)
	user, err := s.registration.ConsumePasswordResetToken(r.Context(), tokenHash, newHash, s.now().UTC())
	if err != nil {
		return err
	}

	if s.logger != nil {
		s.logger.Audit("auth_password_reset", "userId", user.UserID, "username", user.Username, "ip", ip)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) alertRateLimit(routeName, ip string) {
	if s.logger != nil {
		s.logger.Alert("auth_rate_limit_hit", routeName, "auth rate limit exceeded", config.QuotaAlertCooldown, "ip", ip)
	}
}

func resolveEmailLocale(acceptLanguage string) string {
	for _, part := range strings.Split(acceptLanguage, ",") {
		tag := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
		if tag == "" {
			continue
		}
		primary := strings.ToLower(strings.SplitN(tag, "-", 2)[0])
		if primary == "es" {
			return "es"
		}
		if primary == "en" {
			return "en"
		}
	}
	return "en"
}
