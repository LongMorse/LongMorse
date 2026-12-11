//go:build integration

package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
	"github.com/LongMorse/LongMorse/internal/tck"
	"github.com/LongMorse/LongMorse/web"
)

func mustCloseBody(t *testing.T, resp *http.Response) {
	t.Helper()
	if err := resp.Body.Close(); err != nil {
		t.Fatalf("close response body: %v", err)
	}
}

func TestPluginTCKAndEndToEndHTTPProxyAndSync(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	const workerJS = `self.onmessage = () => {};`
	workerSum := sha256.Sum256([]byte(workerJS))
	workerSHA := hex.EncodeToString(workerSum[:])

	var mu sync.Mutex
	var lastContentLang string
	var lastVariantParam string

	mockPlugin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && (r.URL.Path == "/v1/healthz" || r.URL.Path == "/healthz"):
			w.Header().Set("Content-Type", "application/json")
			if _, err := w.Write([]byte(`{"status":"ok"}`)); err != nil {
				t.Errorf("write healthz: %v", err)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `"v1"`)
			if r.Header.Get("If-None-Match") == `"v1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			manifest := map[string]any{
				"apiVersion":                   1,
				"id":                           "e2e-src",
				"version":                      "1.0.0",
				"displayName":                  "E2E Source",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser":    false,
				"capabilities": map[string]any{
					"browse":          true,
					"search":          true,
					"localExtensions": []string{".txt"},
					"userCleanup":     true,
				},
				"clientPlugin": map[string]any{
					"entry":  "/v1/client/worker.js",
					"sha256": workerSHA,
					"assets": []string{"/v1/client/worker.js"},
				},
			}
			if err := json.NewEncoder(w).Encode(manifest); err != nil {
				t.Errorf("encode manifest: %v", err)
			}
		case r.Method == http.MethodGet && (r.URL.Path == "/v1/browse" || r.URL.Path == "/v1/search"):
			w.Header().Set("Content-Type", "application/json")
			resp := map[string]any{
				"nodes": []map[string]any{
					{
						"id":               "work-1/ch-1",
						"kind":             "unit",
						"title":            "Chapter One",
						"workId":           "work-1",
						"workTitle":        "Sample Work",
						"language":         "en",
						"role":             "bodymatter",
						"contentType":      "application/vnd.longmorse.doc+json",
						"byteSizeEstimate": 256,
						"downloadable":     true,
					},
				},
			}
			if err := json.NewEncoder(w).Encode(resp); err != nil {
				t.Errorf("encode browse: %v", err)
			}
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/content/"):
			mu.Lock()
			lastContentLang = r.Header.Get("X-LongMorse-Language")
			lastVariantParam = r.URL.Query().Get("e2e-src.edition")
			mu.Unlock()

			// When leakCookie=1 is requested by the proxy test, verify core proxy strips Set-Cookie.
			if r.URL.Query().Get("leakCookie") == "1" {
				http.SetCookie(w, &http.Cookie{Name: "upstream_leak", Value: "bad"})
			}
			w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
			unitID := strings.TrimPrefix(r.URL.Path, "/v1/content/")
			doc := map[string]any{
				"schemaVersion": 1,
				"pluginId":      "e2e-src",
				"unitId":        unitID,
				"parserVersion": 1,
				"language":      "en",
				"title":         "Chapter One",
				"role":          "bodymatter",
				"blocks": []map[string]any{
					{
						"blockId": "b1",
						"kind":    "prose",
						"runs": []map[string]any{
							{"kind": "text", "text": "Hello E2E integration test."},
						},
					},
				},
				"warnings": []string{},
			}
			if err := json.NewEncoder(w).Encode(doc); err != nil {
				t.Errorf("encode content: %v", err)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/v1/client/worker.js":
			w.Header().Set("Content-Type", "application/javascript")
			if _, err := w.Write([]byte(workerJS)); err != nil {
				t.Errorf("write worker.js: %v", err)
			}
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/users/"):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockPlugin.Close()

	// 1. Verify standalone TCK passes against the mock server plugin.
	runner, err := tck.NewRunner(tck.Config{BaseURL: mockPlugin.URL, Language: "en"})
	if err != nil {
		t.Fatalf("tck.NewRunner: %v", err)
	}
	report := runner.Run(ctx)
	if !report.Passed {
		t.Fatalf("expected TCK to pass against mock plugin, got report: %+v", report)
	}

	// 2. Wire full httpapi.Server with WAL SQLite, embedded web assets, and proxy.
	dbPath := filepath.Join(t.TempDir(), "e2e.db")
	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer func() {
		if closeErr := st.Close(); closeErr != nil {
			t.Errorf("close store: %v", closeErr)
		}
	}()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("st.Migrate: %v", err)
	}

	hasher := auth.NewPasswordHasherWithOptions(2, time.Second, 16*1024, 1, 1)
	pwHash, err := hasher.Hash(ctx, "integrationpw123")
	if err != nil {
		t.Fatalf("hash password: %v", err)
	}
	if _, err := st.CreateLocalUser(ctx, "bob", store.RoleUser, pwHash); err != nil {
		t.Fatalf("CreateLocalUser bob: %v", err)
	}

	allowlist, err := config.ParseURLAllowlist("http://127.0.0.1:*")
	if err != nil {
		t.Fatalf("ParseURLAllowlist: %v", err)
	}
	pluginsRaw, err := json.Marshal(config.PluginsConfig{
		SchemaVersion: 1,
		Plugins: []config.PluginConfig{
			{
				ID:         "e2e-src",
				Endpoint:   mockPlugin.URL,
				Visibility: config.VisibilityPublic,
				Enabled:    true,
			},
			{
				ID:         "gated-src",
				Endpoint:   mockPlugin.URL,
				Visibility: config.VisibilityAdminGated,
				Enabled:    true,
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal plugins config: %v", err)
	}
	pluginsCfg, err := config.ParsePluginsConfig(pluginsRaw, allowlist)
	if err != nil {
		t.Fatalf("ParsePluginsConfig: %v", err)
	}

	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("contracts.NewValidator: %v", err)
	}
	staticFS, err := fs.Sub(web.DistFS, "dist")
	if err != nil {
		t.Fatalf("fs.Sub: %v", err)
	}
	logger := obs.NewLogger(io.Discard)
	manifests := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(manifests)

	apiSrv := httpapi.NewServer(httpapi.Options{
		Users:              st,
		Sessions:           st,
		Grants:             st,
		Sync:               st,
		Hasher:             hasher,
		Manifests:          manifests,
		Proxy:              proxy,
		Logger:             logger,
		Plugins:            pluginsCfg,
		InsecureDevCookies: true,
		StaticFS:           staticFS,
	})
	coreSrv := httptest.NewServer(apiSrv.Handler())
	defer coreSrv.Close()

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New: %v", err)
	}
	client := &http.Client{Jar: jar}

	// Bootstrap reveals public e2e-src with hashed worker URL, hides admin-gated plugin.
	bootResp, err := client.Get(coreSrv.URL + "/api/me/bootstrap")
	if err != nil {
		t.Fatalf("GET bootstrap: %v", err)
	}
	defer mustCloseBody(t, bootResp)

	var bootData struct {
		AllowedPlugins []struct {
			ID           string `json:"id"`
			Status       string `json:"status"`
			ClientPlugin struct {
				Entry string `json:"entry"`
			} `json:"clientPlugin"`
		} `json:"allowedPlugins"`
	}
	if err := json.NewDecoder(bootResp.Body).Decode(&bootData); err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	if len(bootData.AllowedPlugins) != 1 || bootData.AllowedPlugins[0].ID != "e2e-src" {
		t.Fatalf("unexpected bootstrap allowedPlugins: %+v", bootData.AllowedPlugins)
	}
	workerURL := coreSrv.URL + bootData.AllowedPlugins[0].ClientPlugin.Entry

	// Worker asset has CSP with 'wasm-unsafe-eval' and connect-src 'none'.
	wResp, err := client.Get(workerURL)
	if err != nil {
		t.Fatalf("GET worker asset: %v", err)
	}
	mustCloseBody(t, wResp)
	csp := wResp.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "'wasm-unsafe-eval'") || !strings.Contains(csp, "connect-src 'none'") {
		t.Fatalf("unexpected worker CSP header: %q", csp)
	}

	// Mismatched hash triggers 410 Gone stale_plugin_bundle.
	staleResp, err := client.Get(coreSrv.URL + "/plugins/e2e-src/client/deadbeefdeadbeef/worker.js")
	if err != nil {
		t.Fatalf("GET stale worker asset: %v", err)
	}
	mustCloseBody(t, staleResp)
	if staleResp.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone on stale hash, got %d", staleResp.StatusCode)
	}

	// Catch-all multi-segment unitId + content-variant query + header sanitization.
	req, err := http.NewRequest(http.MethodGet, coreSrv.URL+"/plugins/e2e-src/api/content/work-1/ch-1?e2e-src.edition=web&leakCookie=1", nil)
	if err != nil {
		t.Fatalf("NewRequest content: %v", err)
	}
	req.Header.Set("X-LongMorse-Language", "es-419")
	contentResp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET content: %v", err)
	}
	mustCloseBody(t, contentResp)
	if contentResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 content response, got %d", contentResp.StatusCode)
	}
	if len(contentResp.Header.Values("Set-Cookie")) != 0 {
		t.Fatalf("expected Set-Cookie stripped by core proxy, got %v", contentResp.Header.Values("Set-Cookie"))
	}
	mu.Lock()
	if lastContentLang != "es-419" || lastVariantParam != "web" {
		mu.Unlock()
		t.Fatalf("unexpected proxied headers/query: lang=%q edition=%q", lastContentLang, lastVariantParam)
	}
	mu.Unlock()

	// Unauthorized gated plugin returns 404 Not Found.
	gatedResp, err := client.Get(coreSrv.URL + "/plugins/gated-src/api/browse")
	if err != nil {
		t.Fatalf("GET gated plugin: %v", err)
	}
	mustCloseBody(t, gatedResp)
	if gatedResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on unauthorized gated plugin, got %d", gatedResp.StatusCode)
	}

	// Auth login -> sync thread PUT -> If-Match 412 -> DELETE 204.
	postReq := func(method, path, ifMatch string, body any) *http.Response {
		var buf io.Reader
		if body != nil {
			raw, marshalErr := json.Marshal(body)
			if marshalErr != nil {
				t.Fatalf("marshal body %s %s: %v", method, path, marshalErr)
			}
			buf = bytes.NewReader(raw)
		}
		r, reqErr := http.NewRequest(method, coreSrv.URL+path, buf)
		if reqErr != nil {
			t.Fatalf("NewRequest %s %s: %v", method, path, reqErr)
		}
		r.Header.Set("Origin", coreSrv.URL)
		r.Header.Set("X-LongMorse-CSRF", "1")
		if body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		if ifMatch != "" {
			r.Header.Set("If-Match", ifMatch)
		}
		resp, doErr := client.Do(r)
		if doErr != nil {
			t.Fatalf("%s %s failed: %v", method, path, doErr)
		}
		return resp
	}

	loginResp := postReq(http.MethodPost, "/auth/login", "", map[string]string{
		"username": "bob",
		"password": "integrationpw123",
	})
	mustCloseBody(t, loginResp)
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 login, got %d", loginResp.StatusCode)
	}

	putThreadResp := postReq(http.MethodPut, "/api/sync/threads/t1", `"rev-0"`, map[string]any{
		"payload": map[string]any{"unitId": "work-1/ch-1", "tokenIndex": 4},
	})
	mustCloseBody(t, putThreadResp)
	if putThreadResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 initial thread PUT, got %d", putThreadResp.StatusCode)
	}

	conflictResp := postReq(http.MethodPut, "/api/sync/threads/t1", `"rev-0"`, map[string]any{
		"payload": map[string]any{"unitId": "work-1/ch-1", "tokenIndex": 9},
	})
	mustCloseBody(t, conflictResp)
	if conflictResp.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 Precondition Failed, got %d", conflictResp.StatusCode)
	}

	delResp := postReq(http.MethodDelete, "/api/sync/threads/t1", "", nil)
	mustCloseBody(t, delResp)
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 DELETE thread, got %d", delResp.StatusCode)
	}
}
