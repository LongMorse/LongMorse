// Package httpapi wires LongMorse's HTTP endpoints, middleware, static PWA
// delivery, and central domain-error mapping.
package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/mail"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/google/uuid"
)

const mainDocCSP = "default-src 'self'; script-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'"

// Options configures the HTTP server dependencies and policy limits.
type Options struct {
	Users               store.UserStore
	Sessions            store.SessionStore
	Grants              store.GrantStore
	Sync                store.SyncStore
	Registration        store.RegistrationStore
	Honeypot            store.HoneypotStore
	Mailer              mail.Sender
	RegistrationEnabled bool
	PublicOrigin        string
	HoneypotPath        string
	Hasher              *auth.PasswordHasher
	UnauthHasher        *auth.PasswordHasher
	Manifests           *pluginproxy.ManifestCache
	Proxy               *pluginproxy.Proxy
	Admin               *admin.Service
	Logger              *obs.Logger
	Plugins             config.PluginsConfig
	TrustedProxies      []netip.Prefix
	MaxActiveThreads    int
	InsecureDevCookies  bool
	StaticFS            fs.FS
	Clock               func() time.Time
}

// Server serves LongMorse's public HTTP listener on :8080.
type Server struct {
	users               store.UserStore
	sessions            store.SessionStore
	grants              store.GrantStore
	syncStore           store.SyncStore
	registration        store.RegistrationStore
	honeypotStore       store.HoneypotStore
	mailer              mail.Sender
	registrationEnabled bool
	publicOrigin        string
	honeypotPath        string
	honeypot            *honeypotBlocklist
	hasher              *auth.PasswordHasher
	unauthHasher        *auth.PasswordHasher
	sessionMgr          *auth.SessionManager
	authorizer          *authz.Authorizer
	manifests           *pluginproxy.ManifestCache
	proxy               *pluginproxy.Proxy
	admin               *admin.Service
	logger              *obs.Logger
	trustedProxies      []netip.Prefix
	maxActiveThreads    int
	insecureDevCookies  bool
	staticFS            fs.FS
	now                 func() time.Time

	loginIPLimiter       *auth.Limiter
	loginUserLimiter     *auth.Limiter
	pwChangeLimiter      *auth.Limiter
	syncUserLimiter      *auth.Limiter
	adminReadLimiter     *auth.Limiter
	adminMutateLimiter   *auth.Limiter
	adminPasswordLimiter *auth.Limiter
	registerIPLimiter    *auth.Limiter
	verifyConfirmLimiter *auth.Limiter
	passwordResetLimiter *auth.Limiter
	recipientMailLimiter *auth.Limiter
	globalMailLimiter    *auth.Limiter

	pluginsMu sync.RWMutex
	plugins   config.PluginsConfig

	mux *http.ServeMux
}

type appHandler func(w http.ResponseWriter, r *http.Request) error

// NewServer constructs a fully wired HTTP API Server.
func NewServer(opts Options) *Server {
	clock := opts.Clock
	if clock == nil {
		clock = time.Now
	}
	maxThreads := opts.MaxActiveThreads
	if maxThreads <= 0 {
		maxThreads = config.DefaultMaxActiveThreads
	}

	unauthHasher := opts.UnauthHasher
	if unauthHasher == nil {
		unauthHasher = auth.NewPasswordHasherWithOptions(
			config.Argon2UnauthMaxConcurrent,
			config.Argon2AcquireTimeout,
			config.Argon2MemoryKiB,
			config.Argon2Time,
			config.Argon2Threads,
		)
	}

	s := &Server{
		users:                opts.Users,
		sessions:             opts.Sessions,
		grants:               opts.Grants,
		syncStore:            opts.Sync,
		registration:         opts.Registration,
		honeypotStore:        opts.Honeypot,
		mailer:               opts.Mailer,
		registrationEnabled:  opts.RegistrationEnabled,
		publicOrigin:         opts.PublicOrigin,
		honeypotPath:         opts.HoneypotPath,
		honeypot:             newHoneypotBlocklist(clock),
		hasher:               opts.Hasher,
		unauthHasher:         unauthHasher,
		sessionMgr:           auth.NewSessionManager(opts.Sessions, opts.InsecureDevCookies).WithClock(clock),
		authorizer:           authz.NewAuthorizer(opts.Grants),
		manifests:            opts.Manifests,
		proxy:                opts.Proxy,
		admin:                opts.Admin,
		logger:               opts.Logger,
		trustedProxies:       opts.TrustedProxies,
		maxActiveThreads:     maxThreads,
		insecureDevCookies:   opts.InsecureDevCookies,
		staticFS:             opts.StaticFS,
		now:                  clock,
		loginIPLimiter:       auth.NewLimiter(config.LoginRatePerMinPerIP, config.LoginBurstPerIP).WithClock(clock),
		loginUserLimiter:     auth.NewLimiter(config.LoginRatePerMinPerUser, config.LoginBurstPerUser).WithClock(clock),
		pwChangeLimiter:      auth.NewLimiter(config.PasswordChangeRatePerMin, config.PasswordChangeRatePerMin).WithClock(clock),
		syncUserLimiter:      auth.NewLimiter(config.SyncRatePerMinPerUser, config.SyncBurstPerUser).WithClock(clock),
		adminReadLimiter:     auth.NewLimiter(config.AdminReadRatePerMinPerUser, config.AdminReadBurstPerUser).WithClock(clock),
		adminMutateLimiter:   auth.NewLimiter(config.AdminMutateRatePerMinPerUser, config.AdminMutateBurstPerUser).WithClock(clock),
		adminPasswordLimiter: auth.NewLimiter(config.AdminPasswordRatePerMinPerUser, config.AdminPasswordBurstPerUser).WithClock(clock),
		registerIPLimiter:    auth.NewLimiter(config.RegisterRatePerMinPerIP, config.RegisterBurstPerIP).WithClock(clock),
		verifyConfirmLimiter: auth.NewLimiter(config.VerifyConfirmRatePerMinPerIP, config.VerifyConfirmBurstPerIP).WithClock(clock),
		passwordResetLimiter: auth.NewLimiter(config.PasswordResetRatePerMinPerIP, config.PasswordResetBurstPerIP).WithClock(clock),
		recipientMailLimiter: auth.NewLimiter(config.RecipientMailRatePerMin, config.RecipientMailBurst).WithClock(clock),
		globalMailLimiter:    auth.NewLimiter(config.GlobalMailRatePerMin, config.GlobalMailBurst).WithClock(clock),
		plugins:              opts.Plugins,
		mux:                  http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

// ReloadPlugins atomically swaps the active plugins.json policy and flushes plugin caches.
func (s *Server) ReloadPlugins(cfg config.PluginsConfig) {
	s.pluginsMu.Lock()
	s.plugins = cfg
	s.pluginsMu.Unlock()
	if s.manifests != nil {
		s.manifests.InvalidateAll()
	}
	if s.proxy != nil {
		s.proxy.InvalidateConnections()
	}
}

func (s *Server) currentPlugins() config.PluginsConfig {
	s.pluginsMu.RLock()
	defer s.pluginsMu.RUnlock()
	return s.plugins
}

// CurrentPlugins returns the active in-memory plugins.json policy.
func (s *Server) CurrentPlugins() config.PluginsConfig {
	return s.currentPlugins()
}

// Handler returns the root http.Handler wrapped with request ID and nosniff middleware.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqID := strings.TrimSpace(r.Header.Get("X-Request-ID"))
		if reqID == "" || len(reqID) > 128 {
			reqID = uuid.NewString()
		}
		ctx := obs.WithRequestID(r.Context(), reqID)
		w.Header().Set("X-Request-ID", reqID)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if s.handleHoneypotGate(w, r, reqID) {
			return
		}
		if isAdminHTTPPath(r.URL) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Add("Vary", "Cookie")
		}
		s.mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) handleHoneypotGate(w http.ResponseWriter, r *http.Request, reqID string) bool {
	if s.honeypotPath == "" || s.honeypot == nil {
		return false
	}
	clientIP := auth.ClientIP(r, s.trustedProxies)
	if s.honeypot.isBlocked(clientIP) {
		http.Error(w, "internal server error", http.StatusInternalServerError)
		return true
	}
	if matchesHoneypotPath(r.URL, s.honeypotPath) {
		s.recordHoneypotHit(r, clientIP, reqID)
		http.Error(w, "internal server error", http.StatusInternalServerError)
		return true
	}
	return false
}

func (s *Server) recordHoneypotHit(r *http.Request, clientIP, reqID string) {
	expiresAt := s.honeypot.block(clientIP)
	if s.honeypotStore != nil && !expiresAt.IsZero() {
		if err := s.honeypotStore.UpsertHoneypotBlock(r.Context(), clientIP, expiresAt.UTC()); err != nil && s.logger != nil {
			s.logger.Warn("honeypot_persist_failed", "requestId", reqID, "clientIp", clientIP, "error", err.Error())
		}
	}
	if s.logger != nil {
		s.logger.Warn("honeypot_triggered", "requestId", reqID, "clientIp", clientIP, "method", r.Method, "path", r.URL.Path)
	}
}

func isAdminHTTPPath(u *url.URL) bool {
	if u == nil {
		return false
	}
	cleanedRaw := path.Clean("/" + u.Path)
	if cleanedRaw == "/admin" || strings.HasPrefix(cleanedRaw, "/admin/") {
		return true
	}
	cleanedEsc := path.Clean("/" + u.EscapedPath())
	return cleanedEsc == "/admin" || strings.HasPrefix(cleanedEsc, "/admin/")
}

func (s *Server) registerRoutes() {
	s.mux.Handle("GET /healthz", s.adapt(s.handleHealthz))
	s.mux.Handle("GET /robots.txt", s.adapt(s.handleRobotsTxt))
	s.mux.Handle("GET /llms.txt", s.adapt(s.handleLLMsTxt))
	s.mux.Handle("POST /auth/login", s.adapt(s.handleLogin))
	s.mux.Handle("POST /auth/logout", s.adapt(s.handleLogout))
	s.mux.Handle("POST /auth/password", s.adapt(s.handleChangePassword))
	s.mux.Handle("POST /auth/register", s.adapt(s.handleRegister))
	s.mux.Handle("POST /auth/verify-email", s.adapt(s.handleVerifyEmail))
	s.mux.Handle("POST /auth/password-reset/request", s.adapt(s.handlePasswordResetRequest))
	s.mux.Handle("POST /auth/password-reset/confirm", s.adapt(s.handlePasswordResetConfirm))
	s.mux.Handle("GET /api/me/bootstrap", s.adapt(s.handleBootstrap))

	s.mux.Handle("GET /api/sync/settings", s.adapt(s.handleGetSettings))
	s.mux.Handle("PUT /api/sync/settings", s.adapt(s.handlePutSettings))
	s.mux.Handle("GET /api/sync/threads", s.adapt(s.handleListThreads))
	s.mux.Handle("GET /api/sync/threads/{id}", s.adapt(s.handleGetThread))
	s.mux.Handle("PUT /api/sync/threads/{id}", s.adapt(s.handlePutThread))
	s.mux.Handle("DELETE /api/sync/threads/{id}", s.adapt(s.handleDeleteThread))

	s.mux.Handle("GET /plugins/{id}/api/browse", s.adapt(s.handlePluginBrowse))
	s.mux.Handle("GET /plugins/{id}/api/search", s.adapt(s.handlePluginSearch))
	s.mux.Handle("GET /plugins/{id}/api/help", s.adapt(s.handlePluginHelp))
	s.mux.Handle("GET /plugins/{id}/api/outline/{workRef...}", s.adapt(s.handlePluginOutline))
	s.mux.Handle("GET /plugins/{id}/api/content/{unitId...}", s.adapt(s.handlePluginContent))
	s.mux.Handle("GET /plugins/{id}/client/{hash}/{path...}", s.adapt(s.handlePluginClientAsset))

	s.registerAdminRoutes()

	s.mux.Handle("GET /", s.adapt(s.handleStatic))
}

func (s *Server) adapt(fn appHandler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		err := fn(w, r)
		if err == nil {
			return
		}
		if apperr.IsClientCanceled(err) {
			return
		}
		reqID := obs.RequestIDFromContext(r.Context())
		mapped := apperr.WriteJSON(w, err, reqID)
		if mapped.Internal && s.logger != nil {
			s.logger.Error("unhandled_http_error", "requestId", reqID, "method", r.Method, "path", r.URL.Path, "error", err.Error())
		}
	})
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) error {
	return writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) error {
	if s.staticFS == nil || strings.Contains(r.URL.Path, "\\") {
		return apperr.NotFound("not found")
	}
	rawRel := strings.TrimPrefix(r.URL.Path, "/")
	if hasDotSegment(rawRel) {
		return apperr.NotFound("not found")
	}
	cleaned := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if cleaned == "" {
		cleaned = "index.html"
	}
	if cleaned == "admin" || strings.HasPrefix(cleaned, "admin/") {
		return apperr.NotFound("not found")
	}
	return s.serveFSFile(w, r, cleaned, mainDocCSP)
}

func ifNoneMatchMatches(headerVal, etag string) bool {
	if headerVal == "" || etag == "" {
		return false
	}
	target := strings.TrimPrefix(etag, "W/")
	for _, part := range strings.Split(headerVal, ",") {
		cand := strings.TrimSpace(part)
		if cand == "*" || strings.TrimPrefix(cand, "W/") == target {
			return true
		}
	}
	return false
}

func (s *Server) serveFSFile(w http.ResponseWriter, r *http.Request, cleaned, htmlCSP string) error {
	raw, err := fs.ReadFile(s.staticFS, cleaned)
	if err != nil {
		return apperr.NotFound("not found")
	}

	ext := path.Ext(cleaned)
	ct := mime.TypeByExtension(ext)
	if ct == "" && ext == ".ico" {
		ct = "image/x-icon"
	}
	if ct == "" {
		ct = "application/octet-stream"
	}
	if strings.HasPrefix(ct, "text/html") || strings.HasSuffix(cleaned, ".html") {
		if htmlCSP != "" {
			w.Header().Set("Content-Security-Policy", htmlCSP)
		}
		w.Header().Set("Referrer-Policy", "no-referrer")
		if ct == "application/octet-stream" {
			ct = "text/html; charset=utf-8"
		}
	}
	w.Header().Set("Content-Type", ct)
	if w.Header().Get("Cache-Control") == "" {
		w.Header().Set("Cache-Control", "no-cache")
		sum := sha256.Sum256(raw)
		etag := fmt.Sprintf(`"%x"`, sum[:16])
		w.Header().Set("ETag", etag)
		if r != nil && ifNoneMatchMatches(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return nil
		}
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw) //nolint:errcheck // response write errors handled by http.Server
	return nil
}

func hasDotSegment(relPath string) bool {
	if relPath == "" {
		return false
	}
	for _, seg := range strings.Split(relPath, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return apperr.PayloadTooLarge(fmt.Sprintf("request body exceeds %d byte limit", maxBytes))
		}
		return apperr.InvalidInput("invalid_json", "malformed JSON request body")
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return apperr.PayloadTooLarge(fmt.Sprintf("request body exceeds %d byte limit", maxBytes))
		}
		return apperr.InvalidInput("invalid_json", "unexpected trailing JSON data")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal response JSON: %w", err)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(raw) //nolint:errcheck // response write errors handled by http.Server
	return nil
}
