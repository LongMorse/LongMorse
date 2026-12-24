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

func TestCLIMainAdminAndBackup(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "longmorse.db")
	pluginsPath := filepath.Join(tmp, "plugins.json")

	pluginSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
	defer pluginSrv.Close()

	// Allow dynamic test server port.
	allowlist := pluginSrv.URL
	if err := os.WriteFile(pluginsPath, []byte(`{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"`+pluginSrv.URL+`","visibility":"public","enabled":true}]}`), 0o600); err != nil {
		t.Fatalf("write plugins.json: %v", err)
	}

	var out, errBuf bytes.Buffer
	if code := run([]string{}, strings.NewReader(""), &out, &errBuf); code != exitUsage {
		t.Fatalf("empty args exit=%d, want %d", code, exitUsage)
	}
	if code := run([]string{"help"}, strings.NewReader(""), &out, &errBuf); code != exitOK {
		t.Fatalf("help exit=%d, want %d", code, exitOK)
	}

	// Create admin user via piped stdin password.
	out.Reset()
	errBuf.Reset()
	code := run([]string{
		"admin", "user", "create",
		"--db", dbPath, "--plugins", pluginsPath, "--plugin-url-allowlist", allowlist,
		"--username", "admin1", "--role", "admin",
	}, strings.NewReader("super secret password\n"), &out, &errBuf)
	if code != exitOK || !strings.Contains(out.String(), `"username": "admin1"`) {
		t.Fatalf("admin user create code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	// List users and disable user even when plugins.json is temporarily invalid.
	if err := os.WriteFile(pluginsPath, []byte(`{invalid`), 0o600); err != nil {
		t.Fatalf("write bad plugins.json: %v", err)
	}
	out.Reset()
	errBuf.Reset()
	code = run([]string{
		"admin", "user", "disable", "--db", dbPath, "--plugins", pluginsPath, "admin1",
	}, strings.NewReader(""), &out, &errBuf)
	if code != exitOK || !strings.Contains(out.String(), `"status": "disabled"`) {
		t.Fatalf("admin user disable with invalid plugins.json code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	// Restore valid plugins.json, check plugin status, and run db backup (file + stdout).
	if err := os.WriteFile(pluginsPath, []byte(`{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"`+pluginSrv.URL+`","visibility":"public","enabled":true}]}`), 0o600); err != nil {
		t.Fatalf("restore plugins.json: %v", err)
	}
	out.Reset()
	errBuf.Reset()
	code = run([]string{
		"admin", "plugin", "status", "--db", dbPath, "--plugins", pluginsPath, "--plugin-url-allowlist", allowlist,
	}, strings.NewReader(""), &out, &errBuf)
	if code != exitOK || !strings.Contains(out.String(), `"allHealthy": true`) {
		t.Fatalf("admin plugin status code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	snapPath := filepath.Join(tmp, "snap.db")
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"db", "backup", "--db", dbPath, snapPath}, strings.NewReader(""), &out, &errBuf); code != exitOK {
		t.Fatalf("db backup file code=%d err=%s", code, errBuf.String())
	}
	if _, err := os.Stat(snapPath); err != nil {
		t.Fatalf("expected snapshot at %s: %v", snapPath, err)
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"db", "backup", "--db", dbPath}, strings.NewReader(""), &out, &errBuf); code != exitOK || !bytes.HasPrefix(out.Bytes(), []byte("SQLite format 3\x00")) {
		t.Fatalf("db backup stdout code=%d len=%d err=%s", code, out.Len(), errBuf.String())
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
