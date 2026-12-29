package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/LongMorse/LongMorse/internal/tck"
)

func mustWriteMock(t *testing.T, w http.ResponseWriter, body string) {
	t.Helper()
	if _, err := w.Write([]byte(body)); err != nil {
		t.Errorf("write mock response: %v", err)
	}
}

func newConformantTCKServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/healthz":
			w.WriteHeader(http.StatusOK)
		case "/v1/manifest":
			if r.Header.Get("If-None-Match") == `"1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", `"1"`)
			w.Header().Set("Content-Type", "application/json")
			mustWriteMock(t, w, `{"apiVersion":1,"id":"sample-text","version":"0.1.0","displayName":"Sample","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"localExtensions":[],"userCleanup":false}}`)
		case "/v1/browse":
			w.Header().Set("Content-Type", "application/json")
			mustWriteMock(t, w, `{"nodes":[{"id":"u1","kind":"unit","title":"U1","workId":"w1","workTitle":"W1"}]}`)
		case "/v1/content/u1":
			w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
			mustWriteMock(t, w, `{"schemaVersion":1,"pluginId":"sample-text","unitId":"u1","parserVersion":1,"language":"en","title":"U1","role":"bodymatter","blocks":[{"blockId":"b1","kind":"divider"}],"warnings":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestTCKCLIMainExitCodes(t *testing.T) {
	var out, errBuf bytes.Buffer

	// Missing --url or invalid --language or extra positional arg -> exit 2.
	if code := run([]string{}, &out, &errBuf); code != exitUsage {
		t.Fatalf("missing --url exit = %d, want 2", code)
	}
	if code := run([]string{"--url", "http://127.0.0.1:8080", "--language", "bad!"}, &out, &errBuf); code != exitUsage {
		t.Fatalf("invalid --language exit = %d, want 2", code)
	}
	if code := run([]string{"--url", "http://127.0.0.1:8080", "extra"}, &out, &errBuf); code != exitUsage {
		t.Fatalf("extra arg exit = %d, want 2", code)
	}

	// Unreachable target -> exit 2.
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"--url", "http://127.0.0.1:1", "--timeout", "300ms"}, &out, &errBuf); code != exitUsage {
		t.Fatalf("unreachable exit = %d, want 2", code)
	}

	// Conformant server -> exit 0 (text and --json).
	goodSrv := newConformantTCKServer(t)
	defer goodSrv.Close()

	out.Reset()
	if code := run([]string{"--url", goodSrv.URL}, &out, &errBuf); code != exitPass || !strings.Contains(out.String(), "Result: PASS") {
		t.Fatalf("good text exit=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	out.Reset()
	if code := run([]string{"--url", goodSrv.URL, "--json"}, &out, &errBuf); code != exitPass {
		t.Fatalf("good json exit=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	var report tck.Report
	if err := json.Unmarshal(out.Bytes(), &report); err != nil || !report.Passed {
		t.Fatalf("unexpected JSON report: %v / %+v", err, report)
	}

	// Non-conformant server -> exit 1.
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/healthz" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer badSrv.Close()

	out.Reset()
	if code := run([]string{"--url", badSrv.URL}, &out, &errBuf); code != exitFail || !strings.Contains(out.String(), "Result: FAIL") {
		t.Fatalf("bad server exit=%d out=%s", code, out.String())
	}
}
