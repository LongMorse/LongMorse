package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
