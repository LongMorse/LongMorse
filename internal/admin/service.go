// Package admin implements LongMorse's shared administrative operations
// behind typed JSON-serializable DTOs.
package admin

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
)

const leasePollInterval = 50 * time.Millisecond

// CreateUserInput holds parameters for CreateUser.
type CreateUserInput struct {
	Username string `json:"username"`
	Role     string `json:"role"`
	Password string `json:"password"`
	Email    string `json:"email,omitempty"`
}

// AddGrantInput holds parameters for AddGrant.
type AddGrantInput struct {
	PluginID string `json:"pluginId"`
	Username string `json:"username"`
	Note     string `json:"note"`
}

// RevokeGrantResult summarizes RevokeGrant and optional immediate HTTP cleanup.
type RevokeGrantResult struct {
	PluginID string            `json:"pluginId"`
	UserID   string            `json:"userId"`
	Enqueued bool              `json:"enqueued"`
	Cleanup  *CleanupStats     `json:"cleanup,omitempty"`
	Warning  string            `json:"warning,omitempty"`
	Job      *store.CleanupJob `json:"job,omitempty"`
}

// DeleteUserResult summarizes DeleteUser and immediate plugin cleanup.
type DeleteUserResult struct {
	UserID  string       `json:"userId"`
	Cleanup CleanupStats `json:"cleanup"`
}

// PluginListResult combines configured plugins.json entries and orphaned SQLite plugin IDs.
type PluginListResult struct {
	Configured []config.PluginConfig `json:"configured"`
	Orphaned   []string              `json:"orphaned"`
}

// PluginProbeStatus describes one configured plugin's live status.
type PluginProbeStatus struct {
	ID         string `json:"id"`
	Endpoint   string `json:"endpoint"`
	Visibility string `json:"visibility"`
	Enabled    bool   `json:"enabled"`
	Status     string `json:"status"`
	Version    string `json:"version,omitempty"`
	Error      string `json:"error,omitempty"`
}

// PluginStatusResult summarizes live status across configured plugins.
type PluginStatusResult struct {
	Plugins    []PluginProbeStatus `json:"plugins"`
	AllHealthy bool                `json:"allHealthy"`
}

// Dependencies holds injected dependencies for constructing a Service.
type Dependencies struct {
	Users           store.UserStore
	Sessions        store.SessionStore
	Grants          store.GrantStore
	Outbox          store.CleanupOutboxStore
	Honeypot        store.HoneypotStore
	OnHoneypotClear func(ip string)
	Hasher          *auth.PasswordHasher
	Manifests       *pluginproxy.ManifestCache
	Logger          *obs.Logger
	LoadPlugins     func() (config.PluginsConfig, error)
	ReloadPlugins   func(pidfile string) (config.PluginsConfig, error)
	SignalReload    func(pidfile string) error
	Clock           func() time.Time
}

// Service implements all administrative operations across CLI and HTTP Admin API.
type Service struct {
	users           store.UserStore
	sessions        store.SessionStore
	grants          store.GrantStore
	outbox          store.CleanupOutboxStore
	honeypot        store.HoneypotStore
	onHoneypotClear func(ip string)
	hasher          *auth.PasswordHasher
	manifests       *pluginproxy.ManifestCache
	cleanup         *CleanupRunner
	logger          *obs.Logger
	loadPlugins     func() (config.PluginsConfig, error)
	reloadPlugins   func(pidfile string) (config.PluginsConfig, error)
	signalReload    func(pidfile string) error
	now             func() time.Time
}

// NewService constructs a Service from deps.
func NewService(deps Dependencies) *Service {
	clock := deps.Clock
	if clock == nil {
		clock = time.Now
	}
	sig := deps.SignalReload
	if sig == nil {
		sig = SignalReload
	}
	runner := NewCleanupRunner(deps.Outbox, deps.Logger).WithClock(clock)
	return &Service{
		users:           deps.Users,
		sessions:        deps.Sessions,
		grants:          deps.Grants,
		outbox:          deps.Outbox,
		honeypot:        deps.Honeypot,
		onHoneypotClear: deps.OnHoneypotClear,
		hasher:          deps.Hasher,
		manifests:       deps.Manifests,
		cleanup:         runner,
		logger:          deps.Logger,
		loadPlugins:     deps.LoadPlugins,
		reloadPlugins:   deps.ReloadPlugins,
		signalReload:    sig,
		now:             clock,
	}
}

// CreateUser creates a local user account with validated username, role, and password.
func (s *Service) CreateUser(ctx context.Context, in CreateUserInput) (store.User, error) {
	username, err := auth.NormalizeUsername(in.Username)
	if err != nil {
		return store.User{}, err
	}
	role := in.Role
	if role == "" {
		role = store.RoleUser
	}
	if role != store.RoleUser && role != store.RoleAdmin {
		return store.User{}, apperr.InvalidInput("invalid_role", "role must be 'user' or 'admin'")
	}
	var email string
	if trimmed := strings.TrimSpace(in.Email); trimmed != "" {
		email, err = auth.NormalizeEmail(trimmed)
		if err != nil {
			return store.User{}, err
		}
	}
	hash, err := s.hasher.Hash(ctx, in.Password)
	if err != nil {
		return store.User{}, err
	}
	user, err := s.users.CreateLocalUser(ctx, username, role, hash)
	if err != nil {
		return store.User{}, err
	}
	if email != "" {
		if setErr := s.users.SetUserEmail(ctx, user.UserID, email); setErr != nil {
			_, _ = s.users.DeleteUserAndEnqueueCleanup(ctx, user.UserID, nil, s.now().UTC()) //nolint:errcheck // best-effort rollback on duplicate email
			return store.User{}, setErr
		}
		if refreshed, getErr := s.users.GetUserByID(ctx, user.UserID); getErr == nil {
			user = refreshed
		}
	}
	s.audit("admin_user_create", "userId", user.UserID, "username", user.Username, "role", user.Role, "hasEmail", email != "")
	return user, nil
}

// ListUsers lists all users (SQLite-only; never blocked by invalid plugins.json).
func (s *Service) ListUsers(ctx context.Context) ([]store.User, error) {
	users, err := s.users.ListUsers(ctx)
	if err != nil {
		return nil, err
	}
	if users == nil {
		users = make([]store.User, 0)
	}
	return users, nil
}

// DisableUser disables a user account (SQLite-only; never blocked by invalid plugins.json).
func (s *Service) DisableUser(ctx context.Context, username string) (store.User, error) {
	return s.setUserStatus(ctx, username, store.StatusDisabled, "admin_user_disable")
}

// EnableUser enables a user account (SQLite-only; never blocked by invalid plugins.json).
func (s *Service) EnableUser(ctx context.Context, username string) (store.User, error) {
	return s.setUserStatus(ctx, username, store.StatusActive, "admin_user_enable")
}

func (s *Service) setUserStatus(ctx context.Context, rawUsername, status, action string) (store.User, error) {
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return store.User{}, err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return store.User{}, err
	}
	if err := s.users.SetUserStatus(ctx, ua.User.UserID, status); err != nil {
		return store.User{}, err
	}
	if status == store.StatusDisabled {
		if err := s.revokeAllUserSessions(ctx, ua.User.UserID); err != nil {
			return store.User{}, err
		}
	}
	ua.User.Status = status
	s.audit(action, "userId", ua.User.UserID, "username", ua.User.Username)
	return ua.User, nil
}

// ResetPassword replaces a user's local password hash (SQLite-only) and revokes active sessions.
func (s *Service) ResetPassword(ctx context.Context, rawUsername, newPassword string) (store.User, error) {
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return store.User{}, err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return store.User{}, err
	}
	hash, err := s.hasher.Hash(ctx, newPassword)
	if err != nil {
		return store.User{}, err
	}
	if err := s.users.UpdateLocalPassword(ctx, ua.User.UserID, hash); err != nil {
		return store.User{}, err
	}
	if err := s.revokeAllUserSessions(ctx, ua.User.UserID); err != nil {
		return store.User{}, err
	}
	s.audit("admin_user_reset_password", "userId", ua.User.UserID, "username", ua.User.Username)
	return ua.User, nil
}

// SetUserEmail sets (or clears when empty/whitespace) a user's email address (SQLite-only).
func (s *Service) SetUserEmail(ctx context.Context, rawUsername, rawEmail string) (store.User, error) {
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return store.User{}, err
	}
	trimmed := strings.TrimSpace(rawEmail)
	var email string
	if trimmed != "" {
		email, err = auth.NormalizeEmail(trimmed)
		if err != nil {
			return store.User{}, err
		}
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return store.User{}, err
	}
	if err := s.users.SetUserEmail(ctx, ua.User.UserID, email); err != nil {
		return store.User{}, err
	}
	updated, err := s.users.GetUserByID(ctx, ua.User.UserID)
	if err != nil {
		return store.User{}, err
	}
	s.audit("admin_user_set_email", "userId", updated.UserID, "username", updated.Username, "cleared", email == "")
	return updated, nil
}

func (s *Service) revokeAllUserSessions(ctx context.Context, userID string) error {
	if s.sessions == nil {
		return nil
	}
	revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), config.CleanupMarkTimeout)
	defer cancel()
	return s.sessions.RevokeOtherSessions(revokeCtx, userID, "", s.now().UTC())
}

// DeleteUser validates plugins.json, deletes the user (cascading grants/sessions/sync),
// enqueues cleanup outbox jobs, and executes parallel immediate cleanup.
func (s *Service) DeleteUser(ctx context.Context, rawUsername string) (DeleteUserResult, error) {
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return DeleteUserResult{}, err
	}
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return DeleteUserResult{}, err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return DeleteUserResult{}, err
	}

	grants, err := s.grants.ListGrants(ctx, store.GrantFilter{UserID: ua.User.UserID})
	if err != nil {
		return DeleteUserResult{}, err
	}
	cleanupIDs := s.collectUserCleanupPluginIDs(ctx, pluginsCfg, grants)

	jobs, err := s.users.DeleteUserAndEnqueueCleanup(ctx, ua.User.UserID, cleanupIDs, s.now().UTC())
	if err != nil {
		return DeleteUserResult{}, err
	}

	stats := s.cleanup.ExecuteImmediate(ctx, jobs, pluginsCfg)
	s.audit("admin_user_delete", "userId", ua.User.UserID, "username", ua.User.Username, "jobs", len(jobs))
	return DeleteUserResult{UserID: ua.User.UserID, Cleanup: stats}, nil
}

func (s *Service) collectUserCleanupPluginIDs(ctx context.Context, pluginsCfg config.PluginsConfig, grants []store.PluginGrant) []string {
	seen := make(map[string]bool)
	var ids []string

	for _, g := range grants {
		cfg, ok := pluginsCfg.ByID(g.PluginID)
		var cfgPtr *config.PluginConfig
		if ok {
			cfgPtr = &cfg
		}
		if s.needsCleanup(ctx, g.PluginID, cfgPtr, seen) {
			seen[g.PluginID] = true
			ids = append(ids, g.PluginID)
		}
	}
	for _, cfg := range pluginsCfg.Plugins {
		if cfg.Enabled && cfg.Visibility == config.VisibilityAuthenticated {
			c := cfg
			if s.needsCleanup(ctx, cfg.ID, &c, seen) {
				seen[cfg.ID] = true
				ids = append(ids, cfg.ID)
			}
		}
	}
	return ids
}

func (s *Service) needsCleanup(ctx context.Context, pluginID string, cfg *config.PluginConfig, seen map[string]bool) bool {
	if seen[pluginID] {
		return false
	}
	if cfg == nil || s.manifests == nil {
		return true
	}
	state := s.manifests.Get(ctx, *cfg)
	if state.Manifest != nil && !state.Manifest.Capabilities.UserCleanup {
		return false
	}
	return true
}

// AddGrant validates plugins.json, waits up to GrantLeaseWaitTimeout for any active
// cleanup lease to clear, and grants pluginID to username.
func (s *Service) AddGrant(ctx context.Context, in AddGrantInput) error {
	if len(in.Note) > config.MaxGrantNoteBytes {
		return apperr.InvalidInput("invalid_grant_note", fmt.Sprintf("grant note must be at most %d bytes", config.MaxGrantNoteBytes))
	}
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return err
	}
	if _, ok := pluginsCfg.ByID(in.PluginID); !ok {
		return apperr.NotFound(fmt.Sprintf("plugin %q is not configured in plugins.json", in.PluginID))
	}
	username, err := auth.NormalizeUsername(in.Username)
	if err != nil {
		return err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return err
	}
	if err := s.waitForCleanupLease(ctx, in.PluginID, ua.User.UserID); err != nil {
		return err
	}
	if err := s.grants.GrantPlugin(ctx, in.PluginID, ua.User.UserID, in.Note, s.now().UTC()); err != nil {
		return err
	}
	s.audit("admin_grant_add", "pluginId", in.PluginID, "userId", ua.User.UserID)
	return nil
}

func (s *Service) waitForCleanupLease(ctx context.Context, pluginID, userID string) error {
	deadline := s.now().Add(config.GrantLeaseWaitTimeout)
	for {
		active, err := s.outbox.HasActiveLease(ctx, pluginID, userID, s.now().UTC())
		if err != nil {
			return err
		}
		if !active {
			return nil
		}
		if !s.now().Before(deadline) {
			return apperr.Conflict("cleanup_lease_active", "plugin cleanup is currently in flight; retry grant shortly")
		}
		timer := time.NewTimer(leasePollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

// RevokeGrant removes a grant in SQLite (never blocked by invalid plugins.json) and
// enqueues + attempts immediate cleanup when plugins.json is available.
func (s *Service) RevokeGrant(ctx context.Context, pluginID, rawUsername string) (RevokeGrantResult, error) {
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return RevokeGrantResult{}, err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		return RevokeGrantResult{}, err
	}

	pluginsCfg, pluginErr := s.loadPlugins()
	enqueue := s.shouldEnqueueRevokeCleanup(ctx, pluginID, pluginsCfg, pluginErr)

	job, err := s.grants.RevokePluginAndEnqueueCleanup(ctx, pluginID, ua.User.UserID, enqueue, s.now().UTC())
	if err != nil {
		return RevokeGrantResult{}, err
	}

	res := RevokeGrantResult{
		PluginID: pluginID,
		UserID:   ua.User.UserID,
		Enqueued: job != nil,
		Job:      job,
	}
	if job != nil && pluginErr != nil {
		res.Warning = fmt.Sprintf("skipped immediate HTTP cleanup because plugins.json is invalid: %v", pluginErr)
	} else if job != nil {
		stats := s.cleanup.ExecuteImmediate(ctx, []store.CleanupJob{*job}, pluginsCfg)
		res.Cleanup = &stats
	}

	s.audit("admin_grant_revoke", "pluginId", pluginID, "userId", ua.User.UserID, "enqueued", res.Enqueued)
	return res, nil
}

func (s *Service) shouldEnqueueRevokeCleanup(ctx context.Context, pluginID string, pluginsCfg config.PluginsConfig, pluginErr error) bool {
	if pluginErr != nil || s.manifests == nil {
		return true
	}
	cfg, ok := pluginsCfg.ByID(pluginID)
	if !ok {
		return true
	}
	if state, cached := s.manifests.CachedSnapshot(pluginID); cached && state.Manifest != nil {
		return state.Manifest.Capabilities.UserCleanup
	}
	state := s.manifests.Get(ctx, cfg)
	if state.Manifest != nil {
		return state.Manifest.Capabilities.UserCleanup
	}
	return true
}

// ListGrants lists grants filtered optionally by username and/or pluginID (SQLite-only).
func (s *Service) ListGrants(ctx context.Context, rawUsername, pluginID string) ([]store.PluginGrant, error) {
	userID, found, err := s.resolveOptionalUserID(ctx, rawUsername)
	if err != nil {
		return nil, err
	}
	if !found {
		return make([]store.PluginGrant, 0), nil
	}
	grants, err := s.grants.ListGrants(ctx, store.GrantFilter{UserID: userID, PluginID: pluginID})
	if err != nil {
		return nil, err
	}
	if grants == nil {
		grants = make([]store.PluginGrant, 0)
	}
	return grants, nil
}

func (s *Service) resolveOptionalUserID(ctx context.Context, rawUsername string) (string, bool, error) {
	if rawUsername == "" {
		return "", true, nil
	}
	username, err := auth.NormalizeUsername(rawUsername)
	if err != nil {
		return "", false, err
	}
	ua, err := s.users.GetUserByUsername(ctx, username)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return "", false, nil
		}
		return "", false, err
	}
	return ua.User.UserID, true, nil
}

// ListPlugins returns configured plugins and orphaned SQLite plugin IDs.
func (s *Service) ListPlugins(ctx context.Context) (PluginListResult, error) {
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return PluginListResult{}, err
	}
	orphaned, err := s.grants.ListOrphanedPluginIDs(ctx, pluginsCfg.ConfiguredIDSet())
	if err != nil {
		return PluginListResult{}, err
	}
	configured := pluginsCfg.Plugins
	if configured == nil {
		configured = make([]config.PluginConfig, 0)
	}
	if orphaned == nil {
		orphaned = make([]string, 0)
	}
	return PluginListResult{
		Configured: configured,
		Orphaned:   orphaned,
	}, nil
}

// PluginStatus validates/reloads plugins.json when requested and probes all enabled plugins.
func (s *Service) PluginStatus(ctx context.Context, refresh bool, pidfile string) (PluginStatusResult, error) {
	pluginsCfg, err := s.resolvePluginsForStatus(refresh, pidfile)
	if err != nil {
		return PluginStatusResult{}, err
	}
	items, err := s.probePluginsConcurrent(ctx, pluginsCfg.Plugins, refresh)
	if err != nil {
		return PluginStatusResult{}, err
	}

	res := PluginStatusResult{
		Plugins:    items,
		AllHealthy: true,
	}
	for i, cfg := range pluginsCfg.Plugins {
		if cfg.Enabled && items[i].Status != pluginproxy.StatusReady {
			res.AllHealthy = false
			break
		}
	}
	return res, nil
}

func (s *Service) resolvePluginsForStatus(refresh bool, pidfile string) (config.PluginsConfig, error) {
	if refresh && s.reloadPlugins != nil {
		return s.reloadPlugins(pidfile)
	}
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return config.PluginsConfig{}, err
	}
	if refresh {
		if err := s.signalReload(pidfile); err != nil {
			return config.PluginsConfig{}, err
		}
		if s.manifests != nil {
			s.manifests.InvalidateAll()
		}
	}
	return pluginsCfg, nil
}

func (s *Service) probePluginsConcurrent(ctx context.Context, plugins []config.PluginConfig, refresh bool) ([]PluginProbeStatus, error) {
	items := make([]PluginProbeStatus, len(plugins))
	if len(plugins) == 0 {
		return items, nil
	}

	jobs := make(chan int, len(plugins))
	for i := range plugins {
		jobs <- i
	}
	close(jobs)

	workers := min(config.PluginProbeConcurrency, len(plugins))
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				if ctx.Err() != nil {
					return
				}
				items[idx] = s.probePluginStatus(ctx, plugins[idx], refresh)
			}
		}()
	}
	wg.Wait()

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

func (s *Service) probePluginStatus(ctx context.Context, cfg config.PluginConfig, refresh bool) PluginProbeStatus {
	item := PluginProbeStatus{
		ID:         cfg.ID,
		Endpoint:   cfg.Endpoint,
		Visibility: cfg.Visibility,
		Enabled:    cfg.Enabled,
		Status:     "disabled",
	}
	if !cfg.Enabled || s.manifests == nil {
		return item
	}
	var st pluginproxy.ManifestState
	if refresh {
		st = s.manifests.Refresh(ctx, cfg)
	} else {
		st = s.manifests.Get(ctx, cfg)
	}
	item.Status = st.Status
	item.Error = st.Error
	if st.Manifest != nil {
		item.Version = st.Manifest.Version
	}
	return item
}

// DeprovisionPlugin deletes plugin_grants and orphaned plugin_cleanup_outbox rows
// for a retired/disabled plugin without modifying listening_threads.
func (s *Service) DeprovisionPlugin(ctx context.Context, pluginID string) (store.DeprovisionCounts, error) {
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return store.DeprovisionCounts{}, err
	}
	if cfg, ok := pluginsCfg.ByID(pluginID); ok && cfg.Enabled {
		return store.DeprovisionCounts{}, apperr.Conflict("plugin_still_active", "cannot deprovision an active enabled plugin")
	}
	counts, err := s.grants.DeprovisionPlugin(ctx, pluginID)
	if err != nil {
		return store.DeprovisionCounts{}, err
	}
	s.audit("admin_plugin_deprovision", "pluginId", pluginID, "grantsDeleted", counts.GrantsDeleted, "outboxDeleted", counts.OutboxDeleted)
	return counts, nil
}

// ListCleanupOutbox lists all pending plugin_cleanup_outbox rows (SQLite-only).
func (s *Service) ListCleanupOutbox(ctx context.Context) ([]store.CleanupJob, error) {
	jobs, err := s.outbox.ListPending(ctx)
	if err != nil {
		return nil, err
	}
	if jobs == nil {
		jobs = make([]store.CleanupJob, 0)
	}
	return jobs, nil
}

// FlushCleanupOutbox validates plugins.json and immediately runs due cleanup retries.
func (s *Service) FlushCleanupOutbox(ctx context.Context) (CleanupStats, error) {
	pluginsCfg, err := s.loadPlugins()
	if err != nil {
		return CleanupStats{}, err
	}
	return s.cleanup.ProcessDueOutbox(ctx, pluginsCfg)
}

// ListHoneypotBlocks returns all active (unexpired) honeypot IP blocks.
func (s *Service) ListHoneypotBlocks(ctx context.Context) ([]store.HoneypotBlock, error) {
	if s.honeypot == nil {
		return make([]store.HoneypotBlock, 0), nil
	}
	blocks, err := s.honeypot.ListActiveHoneypotBlocks(ctx, s.now().UTC())
	if err != nil {
		return nil, err
	}
	if blocks == nil {
		return make([]store.HoneypotBlock, 0), nil
	}
	return blocks, nil
}

// ClearHoneypotBlocks clears a single IP (when ip is non-empty) or all honeypot IP blocks.
func (s *Service) ClearHoneypotBlocks(ctx context.Context, ip string) (int64, error) {
	trimmed := strings.TrimSpace(ip)
	deleted, err := s.clearHoneypotStore(ctx, trimmed)
	if err != nil {
		return 0, err
	}
	if s.onHoneypotClear != nil {
		s.onHoneypotClear(trimmed)
	}
	s.audit("admin_honeypot_clear", "ip", trimmed, "deleted", deleted)
	return deleted, nil
}

func (s *Service) clearHoneypotStore(ctx context.Context, trimmedIP string) (int64, error) {
	if s.honeypot == nil {
		return 0, nil
	}
	if trimmedIP == "" {
		return s.honeypot.ClearHoneypotBlocks(ctx)
	}
	if err := s.honeypot.DeleteHoneypotBlock(ctx, trimmedIP); err != nil {
		return 0, err
	}
	return 1, nil
}

func (s *Service) audit(action string, args ...any) {
	if s.logger != nil {
		s.logger.Audit(action, args...)
	}
}
