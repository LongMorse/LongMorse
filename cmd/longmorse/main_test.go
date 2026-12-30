package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func mustWriteBytes(t *testing.T, w http.ResponseWriter, b []byte) {
	t.Helper()
	if _, err := w.Write(b); err != nil {
		t.Errorf("write response: %v", err)
	}
}

func newMockAdminPluginServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/manifest":
			raw, err := json.Marshal(map[string]any{
				"apiVersion":                   1,
				"id":                           "sample-text",
				"version":                      "0.1.0",
				"displayName":                  "Sample",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser":    false,
				"capabilities": map[string]any{
					"browse": true, "search": false, "localExtensions": []string{".txt"}, "userCleanup": true,
				},
			})
			if err != nil {
				t.Errorf("marshal manifest: %v", err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			mustWriteBytes(t, w, raw)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
}

func runCLI(args []string, stdin string) (int, string, string) {
	var out, errBuf bytes.Buffer
	code := run(args, strings.NewReader(stdin), &out, &errBuf)
	return code, out.String(), errBuf.String()
}

func writeTestPluginsJSON(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestCLIMainAdminAndBackup(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "longmorse.db")
	pluginsPath := filepath.Join(tmp, "plugins.json")

	pluginSrv := newMockAdminPluginServer(t)
	defer pluginSrv.Close()

	// Allow dynamic test server port.
	allowlist := pluginSrv.URL
	validPlugins := `{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"` + pluginSrv.URL + `","visibility":"public","enabled":true}]}`
	writeTestPluginsJSON(t, pluginsPath, validPlugins)

	if code, _, _ := runCLI([]string{}, ""); code != exitUsage {
		t.Fatalf("empty args exit=%d, want %d", code, exitUsage)
	}
	if code, _, _ := runCLI([]string{"help"}, ""); code != exitOK {
		t.Fatalf("help exit=%d, want %d", code, exitOK)
	}

	// Create admin user via piped stdin password.
	code, outStr, errStr := runCLI([]string{
		"admin", "user", "create",
		"--db", dbPath, "--plugins", pluginsPath, "--plugin-url-allowlist", allowlist,
		"--username", "admin1", "--role", "admin",
	}, "super secret password\n")
	if code != exitOK || !strings.Contains(outStr, `"username": "admin1"`) {
		t.Fatalf("admin user create code=%d out=%s err=%s", code, outStr, errStr)
	}

	// List users and disable user even when plugins.json is temporarily invalid.
	writeTestPluginsJSON(t, pluginsPath, `{invalid`)
	code, outStr, errStr = runCLI([]string{
		"admin", "user", "disable", "--db", dbPath, "--plugins", pluginsPath, "admin1",
	}, "")
	if code != exitOK || !strings.Contains(outStr, `"status": "disabled"`) {
		t.Fatalf("admin user disable with invalid plugins.json code=%d out=%s err=%s", code, outStr, errStr)
	}

	// Restore valid plugins.json, check plugin status, and run db backup (file + stdout).
	writeTestPluginsJSON(t, pluginsPath, validPlugins)
	code, outStr, errStr = runCLI([]string{
		"admin", "plugin", "status", "--db", dbPath, "--plugins", pluginsPath, "--plugin-url-allowlist", allowlist,
	}, "")
	if code != exitOK || !strings.Contains(outStr, `"allHealthy": true`) {
		t.Fatalf("admin plugin status code=%d out=%s err=%s", code, outStr, errStr)
	}

	assertCLIBackup(t, tmp, dbPath)
}

func assertCLIBackup(t *testing.T, tmp, dbPath string) {
	t.Helper()
	snapPath := filepath.Join(tmp, "snap.db")
	if code, _, errStr := runCLI([]string{"db", "backup", "--db", dbPath, snapPath}, ""); code != exitOK {
		t.Fatalf("db backup file code=%d err=%s", code, errStr)
	}
	if _, err := os.Stat(snapPath); err != nil {
		t.Fatalf("expected snapshot at %s: %v", snapPath, err)
	}

	code, outStr, errStr := runCLI([]string{"db", "backup", "--db", dbPath}, "")
	if code != exitOK || !strings.HasPrefix(outStr, "SQLite format 3\x00") {
		t.Fatalf("db backup stdout code=%d len=%d err=%s", code, len(outStr), errStr)
	}
}

func TestServeRegistrationValidation(t *testing.T) {
	t.Setenv("LONGMORSE_REGISTRATION_ENABLED", "true")
	t.Setenv("LONGMORSE_PUBLIC_ORIGIN", "")
	t.Setenv("LONGMORSE_SMTP_FROM", "")
	var out, errBuf bytes.Buffer
	if code := run([]string{"serve"}, strings.NewReader(""), &out, &errBuf); code != exitUsage {
		t.Fatalf("expected exitUsage (%d) when registration enabled without origin/from, got %d (%s)", exitUsage, code, errBuf.String())
	}
}

func TestInitAlertsLoggerFailSafe(t *testing.T) {
	badPath := filepath.Join(t.TempDir(), "alerts.json")
	if err := os.WriteFile(badPath, []byte(`{invalid json`), 0o600); err != nil {
		t.Fatalf("write bad alerts.json: %v", err)
	}
	var out, errBuf bytes.Buffer
	logger, cleanup, code := initAlertsLogger(badPath, &out, &errBuf)
	defer cleanup()
	if code != exitOK || logger == nil {
		t.Fatalf("expected fail-safe exitOK with usable logger, got code=%d logger=%v", code, logger)
	}
	if !strings.Contains(out.String(), `"alerts_config_invalid"`) {
		t.Fatalf("expected alerts_config_invalid error log, got: %s", out.String())
	}
}

func TestCLIMainHoneypotListAndClear(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "longmorse.db")
	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	expires := time.Now().UTC().Add(24 * time.Hour)
	if err := st.UpsertHoneypotBlock(ctx, "198.51.100.1", expires); err != nil {
		t.Fatalf("UpsertHoneypotBlock 1: %v", err)
	}
	if err := st.UpsertHoneypotBlock(ctx, "198.51.100.2", expires); err != nil {
		t.Fatalf("UpsertHoneypotBlock 2: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	code, outStr, errStr := runCLI([]string{"admin", "honeypot", "list", "--db", dbPath}, "")
	if code != exitOK || !strings.Contains(outStr, "198.51.100.1") || !strings.Contains(outStr, "198.51.100.2") {
		t.Fatalf("honeypot list code=%d out=%s err=%s", code, outStr, errStr)
	}

	code, outStr, errStr = runCLI([]string{"admin", "honeypot", "clear", "--db", dbPath, "--ip", "198.51.100.1"}, "")
	if code != exitOK || !strings.Contains(outStr, `"deleted": 1`) || !strings.Contains(errStr, "restart longmorse serve") {
		t.Fatalf("honeypot clear single code=%d out=%s err=%s", code, outStr, errStr)
	}

	code, outStr, errStr = runCLI([]string{"admin", "honeypot", "list", "--db", dbPath}, "")
	if code != exitOK || strings.Contains(outStr, "198.51.100.1") || !strings.Contains(outStr, "198.51.100.2") {
		t.Fatalf("honeypot list after single clear code=%d out=%s err=%s", code, outStr, errStr)
	}

	code, outStr, errStr = runCLI([]string{"admin", "honeypot", "clear", "--db", dbPath}, "")
	if code != exitOK || !strings.Contains(outStr, `"deleted": 1`) || !strings.Contains(errStr, "restart longmorse serve") {
		t.Fatalf("honeypot clear all code=%d out=%s err=%s", code, outStr, errStr)
	}

	code, outStr, errStr = runCLI([]string{"admin", "honeypot", "list", "--db", dbPath}, "")
	if code != exitOK || strings.TrimSpace(outStr) != "[]" {
		t.Fatalf("honeypot list after clear all code=%d out=%s err=%s", code, outStr, errStr)
	}
}

func TestRunMaintenanceTickSweepsHoneypotBlocks(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "longmorse.db")
	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() {
		if closeErr := st.Close(); closeErr != nil {
			t.Errorf("close store: %v", closeErr)
		}
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	var logBuf bytes.Buffer
	logger := obs.NewLogger(&logBuf)
	cleanup := admin.NewCleanupRunner(st, logger).WithClock(func() time.Time { return now })
	apiSrv := httpapi.NewServer(httpapi.Options{
		HoneypotPath: "/trap.txt",
		Honeypot:     st,
		Logger:       logger,
		Clock:        func() time.Time { return now },
	})
	handler := apiSrv.Handler()

	// Trigger a honeypot block for attacker; confirm blocked in both memory and SQLite.
	req := httptest.NewRequest(http.MethodGet, "/trap.txt", nil)
	req.RemoteAddr = "203.0.113.42:5555"
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("GET /trap.txt = %d, want 500", rec.Code)
	}

	// Add an already-expired block alongside an active block directly in SQLite.
	if err := st.UpsertHoneypotBlock(ctx, "203.0.113.43", now.Add(10*24*time.Hour)); err != nil {
		t.Fatalf("UpsertHoneypotBlock active: %v", err)
	}

	// Advance mocked clock past 7 days (attacker expired, .43 still active) and tick.
	now = now.Add(7*24*time.Hour + time.Minute)
	runMaintenanceTickAt(ctx, st, cleanup, apiSrv, logger, now)

	// SQLite retains only the unexpired entry.
	active, err := st.ListActiveHoneypotBlocks(ctx, now.Add(-24*time.Hour))
	if err != nil {
		t.Fatalf("ListActiveHoneypotBlocks: %v", err)
	}
	if len(active) != 1 || active[0].IP != "203.0.113.43" {
		t.Fatalf("expected only 203.0.113.43 after maintenance sweep, got %+v", active)
	}

	// In-memory cache evicted attacker so /healthz returns 200.
	healthReq := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	healthReq.RemoteAddr = "203.0.113.42:5556"
	healthRec := httptest.NewRecorder()
	handler.ServeHTTP(healthRec, healthReq)
	if healthRec.Code != http.StatusOK {
		t.Fatalf("attacker GET /healthz after maintenance tick = %d, want 200", healthRec.Code)
	}
}
