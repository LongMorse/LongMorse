package httpapi

import (
	"errors"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strings"

	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/store"
)

const adminDocCSP = mainDocCSP + "; base-uri 'none'; form-action 'self'"

var adminPluginIDRe = regexp.MustCompile(config.PluginIDPattern)

type adminRoute struct {
	pattern string
	op      admin.OperationName
	handler appHandler
}

func (s *Server) adminAPIRoutes() []adminRoute {
	return []adminRoute{
		{pattern: "GET /admin/api/users", op: admin.OpListUsers, handler: s.handleAdminListUsers},
		{pattern: "POST /admin/api/users", op: admin.OpCreateUser, handler: s.handleAdminCreateUser},
		{pattern: "POST /admin/api/users/{username}/disable", op: admin.OpDisableUser, handler: s.handleAdminDisableUser},
		{pattern: "POST /admin/api/users/{username}/enable", op: admin.OpEnableUser, handler: s.handleAdminEnableUser},
		{pattern: "DELETE /admin/api/users/{username}", op: admin.OpDeleteUser, handler: s.handleAdminDeleteUser},
		{pattern: "POST /admin/api/users/{username}/reset-password", op: admin.OpResetPassword, handler: s.handleAdminResetPassword},
		{pattern: "POST /admin/api/users/{username}/set-email", op: admin.OpSetUserEmail, handler: s.handleAdminSetUserEmail},
		{pattern: "GET /admin/api/grants", op: admin.OpListGrants, handler: s.handleAdminListGrants},
		{pattern: "POST /admin/api/grants", op: admin.OpAddGrant, handler: s.handleAdminAddGrant},
		{pattern: "DELETE /admin/api/grants/{pluginId}/{username}", op: admin.OpRevokeGrant, handler: s.handleAdminRevokeGrant},
		{pattern: "GET /admin/api/plugins", op: admin.OpListPlugins, handler: s.handleAdminListPlugins},
		{pattern: "GET /admin/api/plugins/status", op: admin.OpPluginStatus, handler: s.handleAdminPluginStatus},
		{pattern: "POST /admin/api/plugins/status/refresh", op: admin.OpPluginStatus, handler: s.handleAdminPluginStatusRefresh},
		{pattern: "GET /admin/api/cleanup", op: admin.OpListCleanupOutbox, handler: s.handleAdminListCleanup},
		{pattern: "POST /admin/api/cleanup/flush", op: admin.OpFlushCleanupOutbox, handler: s.handleAdminFlushCleanup},
		{pattern: "GET /admin/api/honeypot", op: admin.OpListHoneypotBlocks, handler: s.handleAdminListHoneypot},
		{pattern: "POST /admin/api/honeypot/clear", op: admin.OpClearHoneypotBlocks, handler: s.handleAdminClearHoneypot},
	}
}

func (s *Server) registerAdminRoutes() {
	for _, rt := range s.adminAPIRoutes() {
		s.mux.Handle(rt.pattern, s.adapt(rt.handler))
	}
	s.mux.Handle("GET /admin", s.adapt(s.handleAdminRedirect))
	s.mux.Handle("GET /admin/{$}", s.adapt(s.handleAdminIndex))
	s.mux.Handle("GET /admin/{path...}", s.adapt(s.handleAdminAsset))
}

func (s *Server) requireAdmin(w http.ResponseWriter, r *http.Request) (store.SessionPrincipal, error) {
	if s.admin == nil {
		return store.SessionPrincipal{}, apperr.NotFound("admin API disabled")
	}
	principal, ok, _, err := s.sessionMgr.AuthenticateRequest(r.Context(), w, r)
	if err != nil {
		return store.SessionPrincipal{}, err
	}
	if !ok {
		return store.SessionPrincipal{}, apperr.Unauthorized("unauthorized", "authentication required")
	}
	if principal.Role != store.RoleAdmin {
		return store.SessionPrincipal{}, apperr.Forbidden("forbidden", "administrator role required")
	}
	return principal, nil
}

func (s *Server) prepareAdminRead(w http.ResponseWriter, r *http.Request) (store.SessionPrincipal, error) {
	principal, err := s.requireAdmin(w, r)
	if err != nil {
		return store.SessionPrincipal{}, err
	}
	if allowed, retry := s.adminReadLimiter.Allow(principal.UserID); !allowed {
		return store.SessionPrincipal{}, apperr.RateLimited(retry, "too many admin read requests")
	}
	return principal, nil
}

func (s *Server) prepareAdminMutate(w http.ResponseWriter, r *http.Request, expectJSON, passwordOp bool) (store.SessionPrincipal, error) {
	if s.admin == nil {
		return store.SessionPrincipal{}, apperr.NotFound("admin API disabled")
	}
	if err := auth.CheckAdminCSRF(r, s.insecureDevCookies); err != nil {
		return store.SessionPrincipal{}, err
	}
	principal, err := s.requireAdmin(w, r)
	if err != nil {
		return store.SessionPrincipal{}, err
	}
	if expectJSON {
		if err := requireJSONContentType(r); err != nil {
			return store.SessionPrincipal{}, err
		}
	}
	limiter := s.adminMutateLimiter
	if passwordOp {
		limiter = s.adminPasswordLimiter
	}
	if allowed, retry := limiter.Allow(principal.UserID); !allowed {
		return store.SessionPrincipal{}, apperr.RateLimited(retry, "too many admin mutation requests")
	}
	return principal, nil
}

func requireJSONContentType(r *http.Request) error {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		return apperr.UnsupportedMediaType("Content-Type must be application/json")
	}
	return nil
}

func (s *Server) auditAdminAction(r *http.Request, op admin.OperationName, principal store.SessionPrincipal, extra ...any) {
	if s.logger == nil {
		return
	}
	args := []any{
		"op", string(op),
		"actorUserId", principal.UserID,
		"actorUsername", principal.Username,
		"ip", auth.ClientIP(r, s.trustedProxies),
		"requestId", obs.RequestIDFromContext(r.Context()),
		"via", "http_admin",
	}
	args = append(args, extra...)
	s.logger.Audit("http_admin_action", args...)
}

type adminCreateUserRequest struct {
	Username string `json:"username"`
	Role     string `json:"role"`
	Password string `json:"password"`
	Email    string `json:"email,omitempty"`
}

type adminResetPasswordRequest struct {
	Password string `json:"password"`
}

type adminSetEmailRequest struct {
	Email string `json:"email"`
}

type adminAddGrantRequest struct {
	PluginID string `json:"pluginId"`
	Username string `json:"username"`
	Note     string `json:"note"`
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminRead(w, r)
	if err != nil {
		return err
	}
	users, err := s.admin.ListUsers(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{
		"users":           users,
		"currentUsername": principal.Username,
	})
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, true, true)
	if err != nil {
		return err
	}
	var req adminCreateUserRequest
	if err := decodeJSONBody(w, r, config.MaxAdminBodyBytes, &req); err != nil {
		return err
	}
	user, err := s.admin.CreateUser(r.Context(), admin.CreateUserInput(req))
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpCreateUser, principal, "targetUserId", user.UserID, "targetUsername", user.Username, "role", user.Role)
	return writeJSON(w, http.StatusCreated, map[string]any{"user": user})
}

func (s *Server) handleAdminDisableUser(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	target, err := auth.NormalizeUsername(r.PathValue("username"))
	if err != nil {
		return err
	}
	if target == principal.Username {
		return apperr.Conflict("cannot_modify_self", "cannot disable the currently signed-in admin account via Web UI")
	}
	user, err := s.admin.DisableUser(r.Context(), target)
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpDisableUser, principal, "targetUserId", user.UserID, "targetUsername", user.Username)
	return writeJSON(w, http.StatusOK, map[string]any{"user": user})
}

func (s *Server) handleAdminEnableUser(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	user, err := s.admin.EnableUser(r.Context(), r.PathValue("username"))
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpEnableUser, principal, "targetUserId", user.UserID, "targetUsername", user.Username)
	return writeJSON(w, http.StatusOK, map[string]any{"user": user})
}

func (s *Server) handleAdminDeleteUser(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	target, err := auth.NormalizeUsername(r.PathValue("username"))
	if err != nil {
		return err
	}
	if target == principal.Username {
		return apperr.Conflict("cannot_modify_self", "cannot delete the currently signed-in admin account via Web UI")
	}
	res, err := s.admin.DeleteUser(r.Context(), target)
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpDeleteUser, principal, "targetUserId", res.UserID, "targetUsername", target)
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminResetPassword(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, true, true)
	if err != nil {
		return err
	}
	var req adminResetPasswordRequest
	if err := decodeJSONBody(w, r, config.MaxAdminBodyBytes, &req); err != nil {
		return err
	}
	user, err := s.admin.ResetPassword(r.Context(), r.PathValue("username"), req.Password)
	if err != nil {
		return err
	}
	selfCleared := user.UserID == principal.UserID
	if selfCleared {
		s.sessionMgr.ClearCookie(w)
	}
	s.auditAdminAction(r, admin.OpResetPassword, principal, "targetUserId", user.UserID, "targetUsername", user.Username, "sessionCleared", selfCleared)
	return writeJSON(w, http.StatusOK, map[string]any{
		"user":           user,
		"sessionCleared": selfCleared,
	})
}

func (s *Server) handleAdminSetUserEmail(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, true, true)
	if err != nil {
		return err
	}
	var req adminSetEmailRequest
	if err := decodeJSONBody(w, r, config.MaxAdminBodyBytes, &req); err != nil {
		return err
	}
	user, err := s.admin.SetUserEmail(r.Context(), r.PathValue("username"), req.Email)
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpSetUserEmail, principal, "targetUserId", user.UserID, "targetUsername", user.Username, "cleared", user.Email == "")
	return writeJSON(w, http.StatusOK, map[string]any{
		"user": user,
	})
}

func (s *Server) handleAdminListGrants(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.prepareAdminRead(w, r); err != nil {
		return err
	}
	grants, err := s.admin.ListGrants(r.Context(), strings.TrimSpace(r.URL.Query().Get("user")), strings.TrimSpace(r.URL.Query().Get("plugin")))
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"grants": grants})
}

func (s *Server) handleAdminAddGrant(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, true, false)
	if err != nil {
		return err
	}
	var req adminAddGrantRequest
	if err := decodeJSONBody(w, r, config.MaxAdminBodyBytes, &req); err != nil {
		return err
	}
	trimmedPluginID := strings.TrimSpace(req.PluginID)
	if err := s.admin.AddGrant(r.Context(), admin.AddGrantInput{
		PluginID: trimmedPluginID,
		Username: req.Username,
		Note:     req.Note,
	}); err != nil {
		return err
	}
	normUser, err := auth.NormalizeUsername(req.Username)
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpAddGrant, principal, "pluginId", trimmedPluginID, "targetUsername", normUser)
	return writeJSON(w, http.StatusCreated, map[string]string{
		"status":   "granted",
		"pluginId": trimmedPluginID,
		"username": normUser,
	})
}

func (s *Server) handleAdminRevokeGrant(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	pluginID := r.PathValue("pluginId")
	if !adminPluginIDRe.MatchString(pluginID) {
		return apperr.InvalidInput("invalid_plugin_id", "invalid plugin ID")
	}
	res, err := s.admin.RevokeGrant(r.Context(), pluginID, r.PathValue("username"))
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpRevokeGrant, principal, "pluginId", res.PluginID, "targetUserId", res.UserID, "enqueued", res.Enqueued)
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminListPlugins(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.prepareAdminRead(w, r); err != nil {
		return err
	}
	res, err := s.admin.ListPlugins(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminPluginStatus(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.prepareAdminRead(w, r); err != nil {
		return err
	}
	res, err := s.admin.PluginStatus(r.Context(), false, "")
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminPluginStatusRefresh(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	res, err := s.admin.PluginStatus(r.Context(), true, "")
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpPluginStatus, principal, "refresh", true, "allHealthy", res.AllHealthy)
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAdminListCleanup(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.prepareAdminRead(w, r); err != nil {
		return err
	}
	jobs, err := s.admin.ListCleanupOutbox(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs})
}

func (s *Server) handleAdminFlushCleanup(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	stats, err := s.admin.FlushCleanupOutbox(r.Context())
	if err != nil {
		return err
	}
	s.auditAdminAction(r, admin.OpFlushCleanupOutbox, principal, "claimed", stats.Claimed, "succeeded", stats.Succeeded, "failed", stats.Failed, "orphaned", stats.Orphaned)
	return writeJSON(w, http.StatusOK, stats)
}

func (s *Server) handleAdminListHoneypot(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.prepareAdminRead(w, r); err != nil {
		return err
	}
	blocks, err := s.admin.ListHoneypotBlocks(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"blocks": blocks})
}

func (s *Server) handleAdminClearHoneypot(w http.ResponseWriter, r *http.Request) error {
	principal, err := s.prepareAdminMutate(w, r, false, false)
	if err != nil {
		return err
	}
	var req struct {
		IP string `json:"ip"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSONBody(w, r, config.MaxAdminBodyBytes, &req); err != nil {
			return err
		}
	}
	targetIP := strings.TrimSpace(req.IP)
	deleted, err := s.admin.ClearHoneypotBlocks(r.Context(), targetIP)
	if err != nil {
		return err
	}
	s.EvictHoneypotBlock(targetIP)
	s.auditAdminAction(r, admin.OpClearHoneypotBlocks, principal, "ip", targetIP, "deleted", deleted)
	return writeJSON(w, http.StatusOK, map[string]any{"deleted": deleted})
}

func (s *Server) handleAdminRedirect(w http.ResponseWriter, r *http.Request) error {
	if s.admin == nil {
		return apperr.NotFound("admin API disabled")
	}
	if _, err := s.requireAdmin(w, r); err != nil {
		return writeAdminHTMLError(w, err)
	}
	setAdminHTMLSecurityHeaders(w)
	w.Header().Set("Location", "/admin/")
	w.WriteHeader(http.StatusTemporaryRedirect)
	return nil
}

func (s *Server) handleAdminIndex(w http.ResponseWriter, r *http.Request) error {
	if s.admin == nil {
		return apperr.NotFound("admin API disabled")
	}
	if _, err := s.requireAdmin(w, r); err != nil {
		return writeAdminHTMLError(w, err)
	}
	if s.staticFS == nil {
		return apperr.NotFound("not found")
	}
	setAdminHTMLSecurityHeaders(w)
	return s.serveFSFile(w, r, "admin/index.html", adminDocCSP)
}

func (s *Server) handleAdminAsset(w http.ResponseWriter, r *http.Request) error {
	if s.admin == nil {
		return apperr.NotFound("admin API disabled")
	}
	rawPath := r.PathValue("path")
	if _, err := s.requireAdmin(w, r); err != nil {
		if rawPath == "index.html" {
			return writeAdminHTMLError(w, err)
		}
		return err
	}
	if rawPath == "api" || strings.HasPrefix(rawPath, "api/") || !isValidAdminRelPath(rawPath) {
		return apperr.NotFound("not found")
	}
	cleaned := strings.TrimPrefix(path.Clean("/"+rawPath), "/")
	if !isAllowedAdminAsset(cleaned) || s.staticFS == nil {
		return apperr.NotFound("not found")
	}
	if cleaned == "index.html" {
		setAdminHTMLSecurityHeaders(w)
		return s.serveFSFile(w, r, "admin/index.html", adminDocCSP)
	}
	return s.serveFSFile(w, r, "admin/"+cleaned, "")
}

func isValidAdminRelPath(rawPath string) bool {
	if rawPath == "" || strings.Contains(rawPath, "\\") || strings.HasPrefix(rawPath, "/") || strings.HasSuffix(rawPath, "/") {
		return false
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == "" || strings.HasPrefix(seg, ".") {
			return false
		}
	}
	return true
}

func isAllowedAdminAsset(cleaned string) bool {
	if cleaned == "index.html" {
		return true
	}
	ext := path.Ext(cleaned)
	return ext == ".css" || ext == ".js"
}

func setAdminHTMLSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Security-Policy", adminDocCSP)
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func writeAdminHTMLError(w http.ResponseWriter, err error) error {
	var (
		status int
		title  string
		body   string
	)
	switch {
	case errors.Is(err, apperr.ErrUnauthorized):
		status = http.StatusUnauthorized
		title = "Sign In Required"
		body = "You must sign in as an administrator to access LongMorse Admin."
	case errors.Is(err, apperr.ErrForbidden):
		status = http.StatusForbidden
		title = "Administrator Access Required"
		body = "Your signed-in account does not have administrator permissions."
	default:
		return err
	}
	setAdminHTMLSecurityHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write([]byte("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>" + title + "</title></head><body><main><h1>" + title + "</h1><p>" + body + "</p><p><a href=\"/\">Return to LongMorse</a></p></main></body></html>")) //nolint:errcheck // response write errors handled by http.Server
	return nil
}
