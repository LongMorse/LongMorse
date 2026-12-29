package admin_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func setupAdminTestEnv(t *testing.T, pluginHandler http.HandlerFunc) (*admin.Service, *sqlite.Store, *httptest.Server, *config.PluginsConfig, *error) {
	t.Helper()
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "longmorse.db"))
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close() //nolint:errcheck // test cleanup
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	srv := httptest.NewServer(pluginHandler)
	t.Cleanup(srv.Close)

	pluginsCfg := config.PluginsConfig{
		SchemaVersion: 1,
		Plugins: []config.PluginConfig{
			{ID: "private-src", Endpoint: srv.URL, Visibility: config.VisibilityAdminGated, Enabled: true},
		},
	}
	var pluginsErr error

	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})
	manifests := pluginproxy.NewManifestCache(validator, logger)
	hasher := auth.NewPasswordHasherWithOptions(4, time.Second, 1024, 1, 1)

	svc := admin.NewService(admin.Dependencies{
		Users:     st,
		Sessions:  st,
		Grants:    st,
		Outbox:    st,
		Hasher:    hasher,
		Manifests: manifests,
		Logger:    logger,
		LoadPlugins: func() (config.PluginsConfig, error) {
			if pluginsErr != nil {
				return config.PluginsConfig{}, pluginsErr
			}
			return pluginsCfg, nil
		},
		SignalReload: func(string) error { return nil },
	})
	return svc, st, srv, &pluginsCfg, &pluginsErr
}

func lifecycleManifestHandler(t *testing.T, deleteCalls *atomic.Int32) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/manifest":
			raw, err := json.Marshal(map[string]any{
				"apiVersion":                   1,
				"id":                           "private-src",
				"version":                      "0.1.0",
				"displayName":                  "Private",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser":    true,
				"capabilities": map[string]any{
					"browse":          true,
					"search":          false,
					"localExtensions": []string{},
					"userCleanup":     true,
				},
			})
			if err != nil {
				panic(err)
			}
			w.Header().Set("Content-Type", "application/json")
			if _, wErr := w.Write(raw); wErr != nil {
				t.Errorf("write manifest: %v", wErr)
			}
		case r.Method == http.MethodDelete && len(r.URL.Path) > len("/v1/users/"):
			deleteCalls.Add(1)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}
}

func assertInvalidPluginsSplit(t *testing.T, ctx context.Context, svc *admin.Service) {
	t.Helper()
	if _, err := svc.DisableUser(ctx, "alice"); err != nil {
		t.Fatalf("DisableUser must succeed despite invalid plugins.json: %v", err)
	}
	if _, err := svc.EnableUser(ctx, "alice"); err != nil {
		t.Fatalf("EnableUser must succeed despite invalid plugins.json: %v", err)
	}
	if _, err := svc.ResetPassword(ctx, "alice", "new valid password 123"); err != nil {
		t.Fatalf("ResetPassword must succeed despite invalid plugins.json: %v", err)
	}
	revokeRes, err := svc.RevokeGrant(ctx, "private-src", "alice")
	if err != nil || !revokeRes.Enqueued || revokeRes.Warning == "" {
		t.Fatalf("RevokeGrant with invalid plugins.json: %+v / %v", revokeRes, err)
	}
	pending, err := svc.ListCleanupOutbox(ctx)
	if err != nil || len(pending) != 1 {
		t.Fatalf("ListCleanupOutbox = %+v / %v", pending, err)
	}

	// Plugin-dependent commands must fail fast while plugins.json is invalid.
	if _, err := svc.DeleteUser(ctx, "alice"); err == nil {
		t.Fatal("expected DeleteUser to fail fast on invalid plugins.json")
	}
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "alice"}); err == nil {
		t.Fatal("expected AddGrant to fail fast on invalid plugins.json")
	}
	if _, err := svc.PluginStatus(ctx, false, ""); err == nil {
		t.Fatal("expected PluginStatus to fail fast on invalid plugins.json")
	}
	if _, err := svc.FlushCleanupOutbox(ctx); err == nil {
		t.Fatal("expected FlushCleanupOutbox to fail fast on invalid plugins.json")
	}
}

func assertActiveLeaseConflict(t *testing.T, ctx context.Context, st *sqlite.Store, pluginsCfg *config.PluginsConfig, userID string) {
	t.Helper()
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	if _, err := st.RevokePluginAndEnqueueCleanup(ctx, "private-src", userID, true, now); err != nil {
		t.Fatalf("RevokePluginAndEnqueueCleanup: %v", err)
	}
	if _, err := st.ClaimDue(ctx, 1, now, now.Add(config.OutboxLeaseDuration)); err != nil {
		t.Fatalf("ClaimDue: %v", err)
	}
	var clockCalls atomic.Int32
	leaseSvc := admin.NewService(admin.Dependencies{
		Users:  st,
		Grants: st,
		Outbox: st,
		Hasher: auth.NewPasswordHasherWithOptions(4, time.Second, 1024, 1, 1),
		LoadPlugins: func() (config.PluginsConfig, error) {
			return *pluginsCfg, nil
		},
		Clock: func() time.Time {
			if clockCalls.Add(1) <= 2 {
				return now
			}
			return now.Add(config.GrantLeaseWaitTimeout + time.Second)
		},
	})
	if err := leaseSvc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "bob"}); !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected ErrConflict when cleanup lease stays active, got %v", err)
	}
}

func assertDeprovisionLifecycle(t *testing.T, ctx context.Context, svc *admin.Service, pluginsCfg *config.PluginsConfig) {
	t.Helper()
	if _, err := svc.DeprovisionPlugin(ctx, "private-src"); !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected ErrConflict deprovisioning active plugin, got %v", err)
	}
	pluginsCfg.Plugins = nil
	listRes, err := svc.ListPlugins(ctx)
	if err != nil || len(listRes.Orphaned) != 1 || listRes.Orphaned[0] != "private-src" {
		t.Fatalf("ListPlugins orphaned = %+v / %v", listRes, err)
	}
	deprov, err := svc.DeprovisionPlugin(ctx, "private-src")
	if err != nil || deprov.OutboxDeleted != 1 {
		t.Fatalf("DeprovisionPlugin = %+v / %v", deprov, err)
	}
}

func TestAdminServiceLifecycleAndDependencySplit(t *testing.T) {
	ctx := context.Background()
	var deleteCalls atomic.Int32

	svc, st, _, pluginsCfg, pluginsErr := setupAdminTestEnv(t, lifecycleManifestHandler(t, &deleteCalls))

	alice, err := svc.CreateUser(ctx, admin.CreateUserInput{
		Username: "alice",
		Role:     store.RoleUser,
		Password: "correct horse battery staple",
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "alice", Note: "beta"}); err != nil {
		t.Fatalf("AddGrant: %v", err)
	}
	grants, err := svc.ListGrants(ctx, "alice", "")
	if err != nil || len(grants) != 1 {
		t.Fatalf("ListGrants: %+v / %v", grants, err)
	}

	// Simulate invalid plugins.json: SQLite-only commands MUST succeed, plugin-dependent commands MUST fail fast.
	*pluginsErr = errors.New("invalid plugins.json syntax")
	assertInvalidPluginsSplit(t, ctx, svc)

	// Restore valid plugins.json and flush outbox.
	*pluginsErr = nil
	flushStats, err := svc.FlushCleanupOutbox(ctx)
	if err != nil || flushStats.Succeeded != 1 || deleteCalls.Load() != 1 {
		t.Fatalf("FlushCleanupOutbox = %+v / %v (calls=%d)", flushStats, err, deleteCalls.Load())
	}

	// PluginStatus --refresh succeeds and reports AllHealthy=true.
	statusRes, err := svc.PluginStatus(ctx, true, "")
	if err != nil || !statusRes.AllHealthy || len(statusRes.Plugins) != 1 {
		t.Fatalf("PluginStatus: %+v / %v", statusRes, err)
	}

	// Re-grant and verify DeleteUser triggers immediate cleanup.
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "alice"}); err != nil {
		t.Fatalf("re-grant: %v", err)
	}
	if _, err := svc.ListUsers(ctx); err != nil {
		t.Fatalf("ListUsers: %v", err)
	}
	delRes, err := svc.DeleteUser(ctx, "alice")
	if err != nil || delRes.UserID != alice.UserID || delRes.Cleanup.Succeeded != 1 {
		t.Fatalf("DeleteUser = %+v / %v", delRes, err)
	}

	// CreateUser validation errors.
	if _, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: "bob", Role: "super", Password: "valid password 123"}); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid role, got %v", err)
	}

	// Re-grant and verify active lease collision returns ErrConflict without waiting 3s via clock advance.
	bob, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: "bob", Password: "bob password valid"})
	if err != nil {
		t.Fatalf("CreateUser bob: %v", err)
	}
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "bob"}); err != nil {
		t.Fatalf("AddGrant bob: %v", err)
	}
	assertActiveLeaseConflict(t, ctx, st, pluginsCfg, bob.UserID)

	// Deprovision fails while plugin is enabled, succeeds after plugin removed from pluginsCfg.
	assertDeprovisionLifecycle(t, ctx, svc, pluginsCfg)
}

func TestSignalReloadProcVerification(t *testing.T) {
	procRoot := t.TempDir()
	pid1Dir := filepath.Join(procRoot, "1")
	pid42Dir := filepath.Join(procRoot, "42")
	for _, d := range []string{pid1Dir, pid42Dir} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
	}
	if err := os.WriteFile(filepath.Join(pid1Dir, "comm"), []byte("longmorse\n"), 0o600); err != nil {
		t.Fatalf("write comm 1: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pid42Dir, "comm"), []byte("bash\n"), 0o600); err != nil {
		t.Fatalf("write comm 42: %v", err)
	}

	var gotPID int
	var gotSig syscall.Signal
	err := admin.SignalReloadWithFS("", procRoot, func(pid int, sig syscall.Signal) error {
		gotPID = pid
		gotSig = sig
		return nil
	})
	if err != nil || gotPID != 1 || gotSig != syscall.SIGHUP {
		t.Fatalf("SignalReloadWithFS PID 1: pid=%d sig=%v err=%v", gotPID, gotSig, err)
	}

	pidfile := filepath.Join(t.TempDir(), "longmorse.pid")
	if err := os.WriteFile(pidfile, []byte("42\n"), 0o600); err != nil {
		t.Fatalf("write pidfile: %v", err)
	}
	if err := admin.SignalReloadWithFS(pidfile, procRoot, func(int, syscall.Signal) error { return nil }); err == nil {
		t.Fatal("expected SignalReloadWithFS to reject non-longmorse PID 42")
	}
}

func mustAdminTestHash(t *testing.T, raw string) store.PasswordHash {
	t.Helper()
	h, err := store.NewPasswordHash(raw)
	if err != nil {
		t.Fatalf("NewPasswordHash: %v", err)
	}
	return h
}

func TestCleanupBackoffAndOutboxRetry(t *testing.T) {
	if admin.NextBackoff(0) != 5*time.Minute || admin.NextBackoff(1) != 15*time.Minute ||
		admin.NextBackoff(2) != time.Hour || admin.NextBackoff(3) != 6*time.Hour ||
		admin.NextBackoff(10) != 24*time.Hour {
		t.Fatal("unexpected NextBackoff schedule")
	}

	ctx := context.Background()
	st, err := sqlite.Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close() //nolint:errcheck // test cleanup
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	u, err := st.CreateLocalUser(ctx, "zoe", store.RoleUser, mustAdminTestHash(t, "h"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}
	if _, err := st.DeleteUserAndEnqueueCleanup(ctx, u.UserID, []string{"down-plugin", "orphan-plugin"}, now); err != nil {
		t.Fatalf("DeleteUserAndEnqueueCleanup: %v", err)
	}

	downSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer downSrv.Close()

	var logBuf bytes.Buffer
	runner := admin.NewCleanupRunner(st, obs.NewLogger(&logBuf)).WithClock(func() time.Time {
		return now.Add(25 * time.Hour)
	})
	stats, err := runner.ProcessDueOutbox(ctx, config.PluginsConfig{
		SchemaVersion: 1,
		Plugins: []config.PluginConfig{
			{ID: "down-plugin", Endpoint: downSrv.URL, Visibility: config.VisibilityAdminGated, Enabled: true},
		},
	})
	if err != nil || stats.Claimed != 2 || stats.Failed != 1 || stats.Orphaned != 1 {
		t.Fatalf("unexpected ProcessDueOutbox stats: %+v / %v", stats, err)
	}
	if !bytes.Contains(logBuf.Bytes(), []byte(`"alert":true`)) {
		t.Fatalf("expected stuck/orphaned alert log, got: %s", logBuf.String())
	}

	// Test disabled plugin branch in ProcessDueOutbox and ExecuteImmediate.
	u2, err := st.CreateLocalUser(ctx, "yan", store.RoleUser, mustAdminTestHash(t, "h"))
	if err != nil {
		t.Fatalf("CreateLocalUser yan: %v", err)
	}
	jobs, err := st.DeleteUserAndEnqueueCleanup(ctx, u2.UserID, []string{"disabled-plugin"}, now)
	if err != nil {
		t.Fatalf("DeleteUserAndEnqueueCleanup yan: %v", err)
	}
	disabledCfg := config.PluginsConfig{
		SchemaVersion: 1,
		Plugins:       []config.PluginConfig{{ID: "disabled-plugin", Endpoint: downSrv.URL, Visibility: config.VisibilityPublic, Enabled: false}},
	}
	immStats := runner.ExecuteImmediate(ctx, jobs, disabledCfg)
	if immStats.Failed != 1 {
		t.Fatalf("expected ExecuteImmediate disabled plugin Failed=1, got %+v", immStats)
	}
	dueStats, err := runner.ProcessDueOutbox(ctx, disabledCfg)
	if err != nil || dueStats.Failed != 1 {
		t.Fatalf("expected ProcessDueOutbox disabled plugin Failed=1, got %+v / %v", dueStats, err)
	}
}

func staticManifestHandler(t *testing.T, displayName, version string, requiresAuth, userCleanup bool) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/manifest" {
			http.NotFound(w, r)
			return
		}
		raw, err := json.Marshal(map[string]any{
			"apiVersion": 1, "id": "private-src", "version": version, "displayName": displayName,
			"minCoreDocumentSchemaVersion": 1, "maxCoreDocumentSchemaVersion": 1, "requiresAuthenticatedUser": requiresAuth,
			"capabilities": map[string]any{"browse": true, "search": false, "localExtensions": []string{}, "userCleanup": userCleanup},
		})
		if err == nil {
			w.Header().Set("Content-Type", "application/json")
			if _, wErr := w.Write(raw); wErr != nil {
				t.Errorf("write manifest: %v", wErr)
			}
		}
	}
}

func assertNotFoundBranches(t *testing.T, ctx context.Context, svc *admin.Service) {
	t.Helper()
	if grants, err := svc.ListGrants(ctx, "nobody", ""); err != nil || len(grants) != 0 {
		t.Fatalf("ListGrants unknown user = %+v / %v", grants, err)
	}
	if _, err := svc.DisableUser(ctx, "nobody"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("DisableUser nobody = %v, want ErrNotFound", err)
	}
	if _, err := svc.EnableUser(ctx, "nobody"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("EnableUser nobody = %v, want ErrNotFound", err)
	}
	if _, err := svc.ResetPassword(ctx, "nobody", "valid password 123"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("ResetPassword nobody = %v, want ErrNotFound", err)
	}
	if _, err := svc.DeleteUser(ctx, "nobody"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("DeleteUser nobody = %v, want ErrNotFound", err)
	}
	if _, err := svc.RevokeGrant(ctx, "private-src", "nobody"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("RevokeGrant nobody = %v, want ErrNotFound", err)
	}
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "nonexistent", Username: "nobody"}); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("AddGrant unknown plugin = %v, want ErrNotFound", err)
	}
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "nobody"}); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("AddGrant unknown user = %v, want ErrNotFound", err)
	}
}

func assertSignalReloadErrors(t *testing.T) {
	t.Helper()
	if err := admin.SignalReloadWithFS(filepath.Join(t.TempDir(), "missing.pid"), t.TempDir(), func(int, syscall.Signal) error { return nil }); err == nil {
		t.Fatal("expected error for missing pidfile")
	}
	badPIDFile := filepath.Join(t.TempDir(), "bad.pid")
	if err := os.WriteFile(badPIDFile, []byte("not-a-pid"), 0o600); err != nil {
		t.Fatalf("write bad.pid: %v", err)
	}
	if err := admin.SignalReloadWithFS(badPIDFile, t.TempDir(), func(int, syscall.Signal) error { return nil }); err == nil {
		t.Fatal("expected error for invalid PID")
	}
}

func assertRevokeGrantNoCleanup(t *testing.T, ctx context.Context) {
	t.Helper()
	noCleanupSvc, _, _, _, _ := setupAdminTestEnv(t, staticManifestHandler(t, "NoClean", "0.1.0", false, false))
	if _, err := noCleanupSvc.CreateUser(ctx, admin.CreateUserInput{Username: "uc", Password: "valid password 123"}); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for short username, got %v", err)
	}
	if _, err := noCleanupSvc.CreateUser(ctx, admin.CreateUserInput{Username: "userclean", Password: "valid password 123"}); err != nil {
		t.Fatalf("CreateUser userclean: %v", err)
	}
	if err := noCleanupSvc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "userclean"}); err != nil {
		t.Fatalf("AddGrant userclean: %v", err)
	}
	if _, err := noCleanupSvc.PluginStatus(ctx, false, ""); err != nil {
		t.Fatalf("PluginStatus: %v", err)
	}
	revRes, err := noCleanupSvc.RevokeGrant(ctx, "private-src", "userclean")
	if err != nil || revRes.Enqueued {
		t.Fatalf("expected Enqueued=false when userCleanup=false, got %+v / %v", revRes, err)
	}
}

func TestAdminErrorBranches(t *testing.T) {
	ctx := context.Background()
	svc, _, _, pluginsCfg, _ := setupAdminTestEnv(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})

	assertNotFoundBranches(t, ctx, svc)
	statusRes, err := svc.PluginStatus(ctx, false, "")
	if err != nil || statusRes.AllHealthy {
		t.Fatalf("expected AllHealthy=false when plugin returns 500, got %+v / %v", statusRes, err)
	}
	pluginsCfg.Plugins[0].Enabled = false
	if _, err := svc.DeprovisionPlugin(ctx, "private-src"); err != nil {
		t.Fatalf("DeprovisionPlugin disabled plugin = %v", err)
	}

	assertSignalReloadErrors(t)
	assertRevokeGrantNoCleanup(t, ctx)
}

func assertEmptyListSlices(t *testing.T, ctx context.Context, svc *admin.Service) {
	t.Helper()
	if users, err := svc.ListUsers(ctx); err != nil || users == nil || len(users) != 0 {
		t.Fatalf("ListUsers empty = %#v / %v", users, err)
	}
	if grants, err := svc.ListGrants(ctx, "missing", ""); err != nil || grants == nil || len(grants) != 0 {
		t.Fatalf("ListGrants unknown = %#v / %v", grants, err)
	}
	if jobs, err := svc.ListCleanupOutbox(ctx); err != nil || jobs == nil || len(jobs) != 0 {
		t.Fatalf("ListCleanupOutbox empty = %#v / %v", jobs, err)
	}
}

func assertDisableRevokesSessionsOnCancel(t *testing.T, ctx context.Context, svc *admin.Service, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	if err := st.CreateSession(ctx, "sess-1", userID, now, now.Add(time.Hour)); err != nil {
		t.Fatalf("CreateSession sess-1: %v", err)
	}
	cancelSvcCtx, cancelDisable := context.WithCancel(ctx)
	disValidator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	cancelUserStore := &cancelOnSetStatusUserStore{UserStore: st, onAfterSet: cancelDisable}
	svcCancelDisable := admin.NewService(admin.Dependencies{
		Users:     cancelUserStore,
		Sessions:  st,
		Grants:    st,
		Outbox:    st,
		Hasher:    auth.NewPasswordHasherWithOptions(2, time.Second, 1024, 1, 1),
		Manifests: pluginproxy.NewManifestCache(disValidator, obs.NewLogger(&bytes.Buffer{})),
		Logger:    obs.NewLogger(&bytes.Buffer{}),
	})
	if _, err := svcCancelDisable.DisableUser(cancelSvcCtx, "carol"); err != nil {
		t.Fatalf("DisableUser: %v", err)
	}
	if _, err := st.GetSession(ctx, "sess-1", now); !errors.Is(err, apperr.ErrUnauthorized) {
		t.Fatalf("expected sess-1 revoked on DisableUser, got %v", err)
	}
	if _, err := svc.EnableUser(ctx, "carol"); err != nil {
		t.Fatalf("EnableUser: %v", err)
	}
	if _, err := st.GetSession(ctx, "sess-1", now); !errors.Is(err, apperr.ErrUnauthorized) {
		t.Fatalf("re-enabling user must not resurrect sess-1, got %v", err)
	}
}

func assertPluginStatusReloadAndCancel(t *testing.T, ctx context.Context, st *sqlite.Store, serverURL string) {
	t.Helper()
	var reloadCalls atomic.Int32
	var allowLoad atomic.Bool
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})
	manifests := pluginproxy.NewManifestCache(validator, logger)
	singleReadCfg := config.PluginsConfig{
		SchemaVersion: 1,
		Plugins:       []config.PluginConfig{{ID: "private-src", Endpoint: serverURL, Visibility: config.VisibilityAdminGated, Enabled: true}},
	}
	svcReload := admin.NewService(admin.Dependencies{
		Users:     st,
		Sessions:  st,
		Grants:    st,
		Outbox:    st,
		Hasher:    auth.NewPasswordHasherWithOptions(2, time.Second, 1024, 1, 1),
		Manifests: manifests,
		Logger:    logger,
		LoadPlugins: func() (config.PluginsConfig, error) {
			if !allowLoad.Load() {
				t.Fatal("LoadPlugins must not be called when ReloadPlugins handles refresh=true")
			}
			return singleReadCfg, nil
		},
		ReloadPlugins: func(string) (config.PluginsConfig, error) {
			reloadCalls.Add(1)
			manifests.InvalidateAll()
			return singleReadCfg, nil
		},
	})
	res, err := svcReload.PluginStatus(ctx, true, "")
	if err != nil || reloadCalls.Load() != 1 || !res.AllHealthy || res.Plugins[0].Version != "0.2.0" {
		t.Fatalf("PluginStatus ReloadPlugins = %+v calls=%d err=%v", res, reloadCalls.Load(), err)
	}

	// Cancelled PluginStatus returns ctx.Err() rather than partial zero-value slots.
	allowLoad.Store(true)
	canceledCtx, cancelProbe := context.WithCancel(ctx)
	cancelProbe()
	if _, err := svcReload.PluginStatus(canceledCtx, false, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from PluginStatus, got %v", err)
	}
}

func TestAdminSessionRevocationSliceNormalizationAndBounds(t *testing.T) {
	ctx := context.Background()
	svc, st, srv, _, _ := setupAdminTestEnv(t, staticManifestHandler(t, "Private", "0.2.0", true, false))

	// Empty list slices must be non-nil so JSON marshals [] rather than null.
	assertEmptyListSlices(t, ctx, svc)

	u, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: "carol", Role: store.RoleUser, Password: "correct horse battery staple"})
	if err != nil {
		t.Fatalf("CreateUser carol: %v", err)
	}
	now := time.Now().UTC()

	// DisableUser must revoke sessions even if request ctx cancels right after SetUserStatus commits.
	assertDisableRevokesSessionsOnCancel(t, ctx, svc, st, u.UserID, now)

	// ResetPassword must revoke active sessions.
	if err := st.CreateSession(ctx, "sess-2", u.UserID, now, now.Add(time.Hour)); err != nil {
		t.Fatalf("CreateSession sess-2: %v", err)
	}
	if _, err := svc.ResetPassword(ctx, "carol", "a brand new strong passphrase"); err != nil {
		t.Fatalf("ResetPassword: %v", err)
	}
	if _, err := st.GetSession(ctx, "sess-2", now); !errors.Is(err, apperr.ErrUnauthorized) {
		t.Fatalf("expected sess-2 revoked on ResetPassword, got %v", err)
	}

	// Grant note > MaxGrantNoteBytes must fail with ErrInvalidInput.
	tooLongNote := string(bytes.Repeat([]byte("n"), config.MaxGrantNoteBytes+1))
	if err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: "private-src", Username: "carol", Note: tooLongNote}); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for long grant note, got %v", err)
	}

	// ReloadPlugins hook used cleanly for in-process single-read PluginStatus(refresh=true).
	assertPluginStatusReloadAndCancel(t, ctx, st, srv.URL)
}

func TestCleanupRunnerChunkCapAndBudgetTimeout(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "chunk.db"))
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close() //nolint:errcheck // test cleanup
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	for i := range 52 {
		uname := "u_" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		u, err := st.CreateLocalUser(ctx, uname, store.RoleUser, mustAdminTestHash(t, "h"))
		if err != nil {
			t.Fatalf("CreateLocalUser %s: %v", uname, err)
		}
		if _, err := st.DeleteUserAndEnqueueCleanup(ctx, u.UserID, []string{"p1"}, now); err != nil {
			t.Fatalf("DeleteUserAndEnqueueCleanup %s: %v", uname, err)
		}
	}

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	runner := admin.NewCleanupRunner(st, obs.NewLogger(&bytes.Buffer{})).WithClock(func() time.Time { return now })
	cfg := config.PluginsConfig{
		SchemaVersion: 1,
		Plugins:       []config.PluginConfig{{ID: "p1", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}},
	}

	// Verify 50-job batch cap across 4-wide chunks: first pass claims/completes exactly 50, second gets remaining 2.
	stats1, err := runner.ProcessDueOutbox(ctx, cfg)
	if err != nil || stats1.Claimed != 50 || stats1.Succeeded != 50 || calls.Load() != 50 {
		t.Fatalf("first batch = %+v calls=%d err=%v, want Claimed=50 Succeeded=50", stats1, calls.Load(), err)
	}
	stats2, err := runner.ProcessDueOutbox(ctx, cfg)
	if err != nil || stats2.Claimed != 2 || stats2.Succeeded != 2 {
		t.Fatalf("second batch = %+v err=%v, want Claimed=2 Succeeded=2", stats2, err)
	}

	// Simulate mid-ClaimDue flush budget expiry after 1 chunk: must return prior stats with nil error.
	stub := &stubDeadlineOutbox{
		jobsByCall: [][]store.CleanupJob{{
			{CleanupID: 1, PluginID: "p1", UserID: "u1", CreatedAt: now},
			{CleanupID: 2, PluginID: "p1", UserID: "u2", CreatedAt: now},
			{CleanupID: 3, PluginID: "p1", UserID: "u3", CreatedAt: now},
			{CleanupID: 4, PluginID: "p1", UserID: "u4", CreatedAt: now},
		}},
		waitBudgetOnSecondCall: true,
	}
	stubRunner := admin.NewCleanupRunner(stub, obs.NewLogger(&bytes.Buffer{})).
		WithClock(func() time.Time { return now }).
		WithFlushBudget(30 * time.Millisecond)
	resStub, err := stubRunner.ProcessDueOutbox(ctx, cfg)
	if err != nil || resStub.Claimed != 4 || resStub.Succeeded != 4 {
		t.Fatalf("stub runner = %+v err=%v", resStub, err)
	}
}

type stubDeadlineOutbox struct {
	mu                     sync.Mutex
	calls                  int
	jobsByCall             [][]store.CleanupJob
	waitBudgetOnSecondCall bool
}

func (s *stubDeadlineOutbox) ClaimDue(ctx context.Context, _ int, _, _ time.Time) ([]store.CleanupJob, error) {
	s.mu.Lock()
	idx := s.calls
	s.calls++
	wait := s.waitBudgetOnSecondCall
	s.mu.Unlock()
	if idx < len(s.jobsByCall) {
		return s.jobsByCall[idx], nil
	}
	if wait {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return nil, context.DeadlineExceeded
}

func (s *stubDeadlineOutbox) MarkSuccess(context.Context, int64) error { return nil }
func (s *stubDeadlineOutbox) MarkRetry(context.Context, int64, time.Time, string) error {
	return nil
}
func (s *stubDeadlineOutbox) HasActiveLease(context.Context, string, string, time.Time) (bool, error) {
	return false, nil
}
func (s *stubDeadlineOutbox) ListPending(context.Context) ([]store.CleanupJob, error) {
	return nil, nil
}

type cancelOnSetStatusUserStore struct {
	store.UserStore
	onAfterSet func()
}

func (c *cancelOnSetStatusUserStore) SetUserStatus(ctx context.Context, userID, status string) error {
	err := c.UserStore.SetUserStatus(ctx, userID, status)
	if err == nil && c.onAfterSet != nil {
		c.onAfterSet()
	}
	return err
}

func assertCreateUserDuplicateEmailRollback(t *testing.T, ctx context.Context, svc *admin.Service, st *sqlite.Store) {
	t.Helper()
	carol, err := svc.CreateUser(ctx, admin.CreateUserInput{
		Username: "carol",
		Role:     store.RoleUser,
		Password: "valid password 123",
		Email:    "  Carol@Example.com ",
	})
	if err != nil || carol.Email != "carol@example.com" || carol.EmailVerifiedAt == nil {
		t.Fatalf("CreateUser with email = (%+v, %v)", carol, err)
	}
	if _, err := svc.CreateUser(ctx, admin.CreateUserInput{
		Username: "dave",
		Role:     store.RoleUser,
		Password: "valid password 123",
		Email:    "carol@example.com",
	}); !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected conflict on duplicate create email, got %v", err)
	}
	if _, err := st.GetUserByUsername(ctx, "dave"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected dave rolled back after duplicate email conflict, got %v", err)
	}
}

func TestSetUserEmail(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "setemail.db"))
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer func() { _ = st.Close() }() //nolint:errcheck // test cleanup
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	hasher := auth.NewPasswordHasherWithOptions(2, time.Second, 1024, 1, 1)
	svc := admin.NewService(admin.Dependencies{
		Users:  st,
		Hasher: hasher,
	})
	if _, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: "alice", Role: store.RoleUser, Password: "valid password 123"}); err != nil {
		t.Fatalf("CreateUser alice: %v", err)
	}
	if _, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: "bob", Role: store.RoleUser, Password: "valid password 123"}); err != nil {
		t.Fatalf("CreateUser bob: %v", err)
	}

	updated, err := svc.SetUserEmail(ctx, "alice", "  Alice@Example.COM ")
	if err != nil {
		t.Fatalf("SetUserEmail: %v", err)
	}
	if updated.Email != "alice@example.com" || updated.EmailVerifiedAt == nil {
		t.Fatalf("unexpected updated user: %+v", updated)
	}
	if _, err := svc.SetUserEmail(ctx, "bob", "alice@example.com"); !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected conflict assigning duplicate email, got %v", err)
	}
	if _, err := svc.SetUserEmail(ctx, "bob", "not-an-email"); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected invalid input for bad email, got %v", err)
	}
	cleared, err := svc.SetUserEmail(ctx, "alice", "")
	if err != nil {
		t.Fatalf("clear email: %v", err)
	}
	if cleared.Email != "" || cleared.EmailVerifiedAt != nil {
		t.Fatalf("expected email cleared, got %+v", cleared)
	}

	// CreateUser with optional email sets it, and rolls back if email is already taken.
	assertCreateUserDuplicateEmailRollback(t, ctx, svc, st)
}
