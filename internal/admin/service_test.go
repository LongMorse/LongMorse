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

func TestAdminServiceLifecycleAndDependencySplit(t *testing.T) {
	ctx := context.Background()
	var deleteCalls atomic.Int32

	svc, st, _, pluginsCfg, pluginsErr := setupAdminTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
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
	})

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

	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	if _, err := st.RevokePluginAndEnqueueCleanup(ctx, "private-src", bob.UserID, true, now); err != nil {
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

	// Deprovision fails while plugin is enabled, succeeds after plugin removed from pluginsCfg.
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

func TestAdminErrorBranches(t *testing.T) {
	ctx := context.Background()
	svc, _, _, pluginsCfg, _ := setupAdminTestEnv(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})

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
	statusRes, err := svc.PluginStatus(ctx, false, "")
	if err != nil || statusRes.AllHealthy {
		t.Fatalf("expected AllHealthy=false when plugin returns 500, got %+v / %v", statusRes, err)
	}
	pluginsCfg.Plugins[0].Enabled = false
	if _, err := svc.DeprovisionPlugin(ctx, "private-src"); err != nil {
		t.Fatalf("DeprovisionPlugin disabled plugin = %v", err)
	}

	// Test SignalReloadWithFS invalid PID / missing pidfile / signal error.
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

	// Test RevokeGrant when manifest declares userCleanup=false (no outbox job enqueued).
	noCleanupSvc, _, _, _, _ := setupAdminTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/manifest" {
			raw, err := json.Marshal(map[string]any{
				"apiVersion": 1, "id": "private-src", "version": "0.1.0", "displayName": "NoClean",
				"minCoreDocumentSchemaVersion": 1, "maxCoreDocumentSchemaVersion": 1, "requiresAuthenticatedUser": false,
				"capabilities": map[string]any{"browse": true, "search": false, "localExtensions": []string{}, "userCleanup": false},
			})
			if err == nil {
				w.Header().Set("Content-Type", "application/json")
				if _, wErr := w.Write(raw); wErr != nil {
					t.Errorf("write manifest: %v", wErr)
				}
			}
			return
		}
		http.NotFound(w, r)
	})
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
