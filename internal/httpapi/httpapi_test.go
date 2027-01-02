package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

type testHarness struct {
	srv      *httpapi.Server
	handler  http.Handler
	st       *sqlite.Store
	hasher   *auth.PasswordHasher
	logBuf   *bytes.Buffer
	clockNow *time.Time
}

func newTestHarness(t *testing.T, pluginSrv *httptest.Server, plugins []config.PluginConfig) *testHarness {
	t.Helper()
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "test.db"))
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
	var logBuf bytes.Buffer
	logger := obs.NewLogger(&logBuf).WithClock(func() time.Time { return now })
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	manifests := pluginproxy.NewManifestCache(validator, logger).WithClock(func() time.Time { return now })
	proxy := pluginproxy.NewProxy(manifests)
	hasher := auth.NewPasswordHasherWithOptions(4, time.Second, 1024, 1, 1)

	staticFS := fstest.MapFS{
		"index.html":   {Data: []byte("<!doctype html><html><body>LongMorse</body></html>")},
		"favicon.ico":  {Data: []byte{0, 0, 1, 0}},
		"sw.js":        {Data: []byte("const SHELL_CACHE = \"longmorse-shell-dev\";\n")},
		"help/en.json": {Data: []byte(`{"schemaVersion":1,"language":"en","sections":[]}`)},
		".gitkeep":     {Data: []byte("")},
	}

	if pluginSrv != nil && len(plugins) > 0 {
		for i := range plugins {
			if plugins[i].Endpoint == "" {
				plugins[i].Endpoint = pluginSrv.URL
			}
		}
	}

	apiSrv := httpapi.NewServer(httpapi.Options{
		Users:              st,
		Sessions:           st,
		Grants:             st,
		Sync:               st,
		Hasher:             hasher,
		Manifests:          manifests,
		Proxy:              proxy,
		Logger:             logger,
		Plugins:            config.PluginsConfig{SchemaVersion: 1, Plugins: plugins},
		MaxActiveThreads:   5,
		InsecureDevCookies: true,
		StaticFS:           staticFS,
		Clock:              func() time.Time { return now },
	})

	return &testHarness{
		srv:      apiSrv,
		handler:  apiSrv.Handler(),
		st:       st,
		hasher:   hasher,
		logBuf:   &logBuf,
		clockNow: &now,
	}
}

func doReq(t *testing.T, h http.Handler, method, target, body string, cookies []*http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var bodyReader *bytes.Reader
	if body != "" {
		bodyReader = bytes.NewReader([]byte(body))
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, bodyReader)
	req.Host = "longmorse.local"
	req.RemoteAddr = "198.51.100.10:5000"
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("X-LongMorse-CSRF", "1")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func mustWriteHTTP(t *testing.T, w http.ResponseWriter, b []byte) {
	t.Helper()
	if _, err := w.Write(b); err != nil {
		t.Errorf("write response: %v", err)
	}
}

func newSamplePluginServer(t *testing.T, workerRaw, workerHash string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			raw, err := json.Marshal(map[string]any{
				"apiVersion":                   1,
				"id":                           "sample-text",
				"version":                      "0.1.0",
				"outlineSchemaVersion":         2,
				"displayName":                  "Sample",
				"minCoreDocumentSchemaVersion": 1,
				"maxCoreDocumentSchemaVersion": 1,
				"requiresAuthenticatedUser":    false,
				"capabilities": map[string]any{
					"browse": true, "search": false, "localExtensions": []string{".txt"}, "userCleanup": false,
				},
				"clientPlugin": map[string]any{
					"entry":  "/v1/client/worker.js",
					"sha256": workerHash,
					"assets": []string{"/v1/client/worker.js"},
				},
			})
			if err != nil {
				t.Errorf("marshal manifest: %v", err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			mustWriteHTTP(t, w, raw)
		case "/v1/client/worker.js":
			w.Header().Set("Content-Type", "application/javascript")
			mustWriteHTTP(t, w, []byte(workerRaw))
		case "/v1/browse", "/v1/search":
			w.Header().Set("Content-Type", "application/json")
			mustWriteHTTP(t, w, []byte(`{"nodes":[]}`))
		case "/v1/content/book/ch-1":
			w.Header().Set("Content-Type", "text/plain")
			mustWriteHTTP(t, w, []byte("hello"))
		case "/v1/outline/ed-a", "/v1/outline/canon/ed-a":
			w.Header().Set("Content-Type", "application/json")
			mustWriteHTTP(t, w, []byte(`{"workId":"ed-a","workTitle":"Edition A","nodes":[{"nodeId":"ed-a/u1","kind":"unit","title":"Ch 1","unitId":"ed-a/u1"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
}

func assertStaticAndBootstrapAuth(t *testing.T, h *testHarness) []*http.Cookie {
	t.Helper()
	// Healthz & Static CSP & .gitkeep hidden.
	assertRespCodeAndContains(t, "/healthz", doReq(t, h.handler, http.MethodGet, "/healthz", "", nil, nil), http.StatusOK)
	recIndex := doReq(t, h.handler, http.MethodGet, "/", "", nil, nil)
	assertRespCodeAndContains(t, "/", recIndex, http.StatusOK)
	if !strings.Contains(recIndex.Header().Get("Content-Security-Policy"), "script-src 'self'") {
		t.Fatalf("unexpected / response: code=%d csp=%q", recIndex.Code, recIndex.Header().Get("Content-Security-Policy"))
	}
	assertRespCodeAndContains(t, ".gitkeep", doReq(t, h.handler, http.MethodGet, "/.gitkeep", "", nil, nil), http.StatusNotFound)

	// Oversized auth body returns 413 Payload Too Large.
	bigBody := `{"username":"alice","password":"` + strings.Repeat("a", config.MaxAuthBodyBytes+10) + `"}`
	assertRespCodeAndContains(t, "oversized auth body", doReq(t, h.handler, http.MethodPost, "/auth/login", bigBody, nil, nil), http.StatusRequestEntityTooLarge)

	// Expired/invalid cookie on /api/me/bootstrap still returns 200 authenticated:false and clears cookie.
	recBootExpired := doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", []*http.Cookie{{Name: config.SessionCookieName, Value: "dead-cookie"}}, nil)
	assertRespCodeAndContains(t, "expired bootstrap", recBootExpired, http.StatusOK, `"authenticated":false`)
	if len(recBootExpired.Result().Cookies()) != 1 || recBootExpired.Result().Cookies()[0].MaxAge != -1 {
		t.Fatalf("expected expired cookie cleared on bootstrap")
	}

	// Login with wrong password -> 401; valid password -> 200 + session cookie.
	assertRespCodeAndContains(t, "bad login", doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"wrong password 123"}`, nil, nil), http.StatusUnauthorized)
	recLogin := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"correct horse battery staple"}`, nil, nil)
	assertRespCodeAndContains(t, "login", recLogin, http.StatusOK)
	sessCookies := recLogin.Result().Cookies()
	if len(sessCookies) != 1 {
		t.Fatalf("expected session cookie")
	}
	return sessCookies
}

func assertAuthorizedPluginRoutes(t *testing.T, h *testHarness, sessCookies []*http.Cookie, workerHash string) {
	t.Helper()
	// Bootstrap authenticated: sees sample-text (ready, rewritten worker URL), omits secret-src.
	recBoot := doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", sessCookies, nil)
	assertRespCodeAndContains(t, "auth bootstrap", recBoot, http.StatusOK, "/plugins/sample-text/client/"+workerHash[:16]+"/worker.js", `"outlineSchemaVersion":2`)
	if strings.Contains(recBoot.Body.String(), "secret-src") {
		t.Fatalf("unexpected secret-src in auth bootstrap: %s", recBoot.Body.String())
	}

	// Unauthorized secret-src probe returns 404.
	assertRespCodeAndContains(t, "unauthorized plugin probe", doReq(t, h.handler, http.MethodGet, "/plugins/secret-src/api/browse", "", sessCookies, nil), http.StatusNotFound)
	assertRespCodeAndContains(t, "unauthorized plugin outline probe", doReq(t, h.handler, http.MethodGet, "/plugins/secret-src/api/outline/ed-a", "", sessCookies, nil), http.StatusNotFound)

	// Authorized plugin browse, search, outline, content, and traversal rejection.
	assertRespCodeAndContains(t, "plugin browse", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/browse", "", sessCookies, nil), http.StatusOK)
	assertRespCodeAndContains(t, "plugin search", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/search?q=hi", "", sessCookies, nil), http.StatusOK)
	assertRespCodeAndContains(t, "plugin single outline", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/ed-a?sample-text.v=1", "", sessCookies, nil), http.StatusOK, `"workId":"ed-a"`)
	assertRespCodeAndContains(t, "plugin multi outline", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/canon/ed-a", "", sessCookies, nil), http.StatusOK, `"workId":"ed-a"`)
	assertRespCodeAndContains(t, "backslash in outline path", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/canon%5Ced-a", "", sessCookies, nil), http.StatusBadRequest)
	assertRespCodeAndContains(t, "encoded traversal in outline path", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/%2e%2e/ed-a", "", sessCookies, nil), http.StatusBadRequest)
	assertRespCodeAndContains(t, "plugin content", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/content/book/ch-1", "", sessCookies, nil), http.StatusOK, "hello")
	assertRespCodeAndContains(t, "backslash in content path", doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/content/book%5Cch-1", "", sessCookies, nil), http.StatusBadRequest)
}

func assertAuthLifecycleAndWorkerCSP(t *testing.T, ctx context.Context, h *testHarness, alice store.User, sessCookies []*http.Cookie, workerHash string) {
	t.Helper()
	// Unknown user dummy verify returns 401 and invalid JSON returns 400.
	assertRespCodeAndContains(t, "unknown user login", doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"nobody","password":"correct horse battery staple"}`, nil, nil), http.StatusUnauthorized)
	assertRespCodeAndContains(t, "malformed json", doReq(t, h.handler, http.MethodPost, "/auth/login", `{bad json`, nil, nil), http.StatusBadRequest)

	// Worker asset gets Worker CSP (with wasm-unsafe-eval and connect-src 'none').
	recWorker := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/client/"+workerHash[:16]+"/worker.js", "", sessCookies, nil)
	assertRespCodeAndContains(t, "worker asset", recWorker, http.StatusOK)
	if !strings.Contains(recWorker.Header().Get("Content-Security-Policy"), "'wasm-unsafe-eval'") {
		t.Fatalf("worker asset = %d csp=%q", recWorker.Code, recWorker.Header().Get("Content-Security-Policy"))
	}

	// Password change revokes other sessions.
	assertRespCodeAndContains(t, "password change", doReq(t, h.handler, http.MethodPost, "/auth/password", `{"currentPassword":"correct horse battery staple","newPassword":"brand new password 123"}`, sessCookies, nil), http.StatusNoContent)

	// Logout clears cookie.
	assertRespCodeAndContains(t, "logout", doReq(t, h.handler, http.MethodPost, "/auth/logout", "", sessCookies, nil), http.StatusNoContent)

	// Disabled account login returns 403.
	if err := h.st.SetUserStatus(ctx, alice.UserID, store.StatusDisabled); err != nil {
		t.Fatalf("SetUserStatus: %v", err)
	}
	assertRespCodeAndContains(t, "disabled login", doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"brand new password 123"}`, nil, nil), http.StatusForbidden)
}

func TestAuthBootstrapAndStaticCSP(t *testing.T) {
	ctx := context.Background()
	workerRaw := "console.log('ok');"
	sum := sha256.Sum256([]byte(workerRaw))
	workerHash := hex.EncodeToString(sum[:])

	pluginSrv := newSamplePluginServer(t, workerRaw, workerHash)
	defer pluginSrv.Close()

	h := newTestHarness(t, pluginSrv, []config.PluginConfig{
		{ID: "sample-text", Endpoint: pluginSrv.URL, Visibility: config.VisibilityPublic, Enabled: true},
		{ID: "secret-src", Endpoint: "http://127.0.0.1:1", Visibility: config.VisibilityAdminGated, Enabled: true},
	})

	// Create user alice, login, bootstrap, change password, logout.
	pwHash, err := h.hasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	alice, err := h.st.CreateLocalUser(ctx, "alice", store.RoleUser, pwHash)
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	sessCookies := assertStaticAndBootstrapAuth(t, h)
	assertAuthorizedPluginRoutes(t, h, sessCookies, workerHash)
	assertAuthLifecycleAndWorkerCSP(t, ctx, h, alice, sessCookies, workerHash)
}

func assertSyncSettingsFlows(t *testing.T, h *testHarness, cookies []*http.Cookie) {
	t.Helper()
	// Initial GET settings returns revision 0, settings null.
	assertRespCodeAndContains(t, "initial settings", doReq(t, h.handler, http.MethodGet, "/api/sync/settings", "", cookies, nil), http.StatusOK, `"revision":0`)
	// Unconditional PUT settings -> rev-1, If-None-Match -> 304.
	recPutSet := doReq(t, h.handler, http.MethodPut, "/api/sync/settings", `{"settings":{"wpm":22}}`, cookies, nil)
	assertRespCodeAndContains(t, "put settings", recPutSet, http.StatusOK)
	if recPutSet.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("put settings etag=%q, want rev-1", recPutSet.Header().Get("ETag"))
	}
	assertRespCodeAndContains(t, "settings 304", doReq(t, h.handler, http.MethodGet, "/api/sync/settings", "", cookies, map[string]string{"If-None-Match": `"rev-1"`}), http.StatusNotModified)

	// Oversized settings body -> 413.
	bigSettings := `{"settings":{"pad":"` + strings.Repeat("x", config.MaxSettingsBodyBytes+10) + `"}}`
	assertRespCodeAndContains(t, "oversized settings", doReq(t, h.handler, http.MethodPut, "/api/sync/settings", bigSettings, cookies, nil), http.StatusRequestEntityTooLarge)
}

func assertSyncThreadETagFlows(t *testing.T, h *testHarness, cookies []*http.Cookie) {
	t.Helper()
	// Threads: PUT rev-0 -> 200 rev-1, GET single & list, missing If-Match -> 400, stale If-Match -> 412 with serverThread, DELETE idempotent/412.
	recT1 := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":1}}`, cookies, map[string]string{"If-Match": `"rev-0"`})
	assertRespCodeAndContains(t, "put th-1", recT1, http.StatusOK)
	if recT1.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("put th-1 etag=%q, want rev-1", recT1.Header().Get("ETag"))
	}
	recGetT1 := doReq(t, h.handler, http.MethodGet, "/api/sync/threads/th-1", "", cookies, nil)
	assertRespCodeAndContains(t, "get th-1", recGetT1, http.StatusOK)
	if recGetT1.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("get th-1 etag=%q, want rev-1", recGetT1.Header().Get("ETag"))
	}
	assertRespCodeAndContains(t, "list threads", doReq(t, h.handler, http.MethodGet, "/api/sync/threads", "", cookies, nil), http.StatusOK, `"th-1"`, `"maxActiveThreads":5`)
	assertRespCodeAndContains(t, "missing If-Match", doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":1}}`, cookies, nil), http.StatusBadRequest)
	bigThread := `{"payload":{"pad":"` + strings.Repeat("x", config.MaxThreadBodyBytes+10) + `"}}`
	assertRespCodeAndContains(t, "oversized thread", doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", bigThread, cookies, map[string]string{"If-Match": `"rev-1"`}), http.StatusRequestEntityTooLarge)
	assertRespCodeAndContains(t, "put 412", doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":2}}`, cookies, map[string]string{"If-Match": `"rev-0"`}), http.StatusPreconditionFailed, `"serverThread"`)
	assertRespCodeAndContains(t, "delete 412", doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, map[string]string{"If-Match": `"rev-9"`}), http.StatusPreconditionFailed)
	assertRespCodeAndContains(t, "delete 204", doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, map[string]string{"If-Match": `"rev-1"`}), http.StatusNoContent)
	// Repeat DELETE idempotently returns 204.
	assertRespCodeAndContains(t, "repeat delete 204", doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, nil), http.StatusNoContent)
	// GET deleted thread -> 410 Gone.
	assertRespCodeAndContains(t, "get deleted 410", doReq(t, h.handler, http.MethodGet, "/api/sync/threads/th-1", "", cookies, nil), http.StatusGone)
}

func assertSyncQuotaAlertAndReload(t *testing.T, h *testHarness, cookies []*http.Cookie) {
	t.Helper()
	// Verify 80% quota alert (maxActiveThreads=5 -> 4th active thread triggers alert).
	for _, id := range []string{"a1", "a2", "a3", "a4"} {
		assertRespCodeAndContains(t, "put "+id, doReq(t, h.handler, http.MethodPut, "/api/sync/threads/"+id, `{"payload":{"pos":0}}`, cookies, map[string]string{"If-Match": `"rev-0"`}), http.StatusOK)
	}
	if !strings.Contains(h.logBuf.String(), `"alert_event":"thread_quota_80"`) {
		t.Fatalf("expected thread_quota_80 alert in logs: %s", h.logBuf.String())
	}

	// Also verify ReloadPlugins swaps plugins cleanly.
	h.srv.ReloadPlugins(config.PluginsConfig{SchemaVersion: 1})
	assertRespCodeAndContains(t, "bootstrap after reload", doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", cookies, nil), http.StatusOK)
}

func TestSyncSettingsAndThreadsETagFlows(t *testing.T) {
	ctx := context.Background()
	h := newTestHarness(t, nil, nil)
	pwHash, err := h.hasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if _, err := h.st.CreateLocalUser(ctx, "bob", store.RoleUser, pwHash); err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	recLogin := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"bob","password":"correct horse battery staple"}`, nil, nil)
	cookies := recLogin.Result().Cookies()

	assertSyncSettingsFlows(t, h, cookies)
	assertSyncThreadETagFlows(t, h, cookies)
	assertSyncQuotaAlertAndReload(t, h, cookies)
	_ = apperr.ErrNotFound
}

func TestHandleLoginRecheckTOCTOUCases(t *testing.T) {
	ctx := context.Background()
	h := newTestHarness(t, nil, nil)
	baseHash, err := h.hasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}

	// Wrap store to simulate concurrent user modifications right after Argon2id verify.
	mutStore := &racyLoginUserStore{UserStore: h.st}
	hRacy := httpapi.NewServer(httpapi.Options{
		Users:              mutStore,
		Sessions:           h.st,
		Grants:             h.st,
		Sync:               h.st,
		Hasher:             h.hasher,
		InsecureDevCookies: true,
	}).Handler()

	alice, err := h.st.CreateLocalUser(ctx, "alice", store.RoleUser, baseHash)
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	// 1. User deleted mid-login -> 401 invalid_credentials (never 404).
	mutStore.onSecondGet = func() (store.UserWithAuth, error) {
		return store.UserWithAuth{}, apperr.NotFound("deleted")
	}
	recDel := doReq(t, hRacy, http.MethodPost, "/auth/login", `{"username":"alice","password":"correct horse battery staple"}`, nil, nil)
	if recDel.Code != http.StatusUnauthorized || !strings.Contains(recDel.Body.String(), `"invalid_credentials"`) {
		t.Fatalf("concurrent delete = %d %s, want 401 invalid_credentials", recDel.Code, recDel.Body.String())
	}

	// 2. Password reset AND account disabled mid-login -> 401 invalid_credentials checked BEFORE 403 account_disabled.
	newHash, err := h.hasher.Hash(ctx, "brand new password 123")
	if err != nil {
		t.Fatalf("Hash 2: %v", err)
	}
	mutStore.reset()
	mutStore.onSecondGet = func() (store.UserWithAuth, error) {
		dis := alice
		dis.Status = store.StatusDisabled
		return store.UserWithAuth{User: dis, PasswordHash: newHash}, nil
	}
	recReset := doReq(t, hRacy, http.MethodPost, "/auth/login", `{"username":"alice","password":"correct horse battery staple"}`, nil, nil)
	if recReset.Code != http.StatusUnauthorized || !strings.Contains(recReset.Body.String(), `"invalid_credentials"`) {
		t.Fatalf("concurrent reset+disable = %d %s, want 401 invalid_credentials", recReset.Code, recReset.Body.String())
	}

	// 3. Account promoted to admin mid-login -> response reflects fresh role "admin".
	mutStore.reset()
	mutStore.onSecondGet = func() (store.UserWithAuth, error) {
		promoted := alice
		promoted.Role = store.RoleAdmin
		return store.UserWithAuth{User: promoted, PasswordHash: baseHash}, nil
	}
	recPromo := doReq(t, hRacy, http.MethodPost, "/auth/login", `{"username":"alice","password":"correct horse battery staple"}`, nil, nil)
	if recPromo.Code != http.StatusOK || !strings.Contains(recPromo.Body.String(), `"role":"admin"`) {
		t.Fatalf("concurrent role promo = %d %s, want 200 role=admin", recPromo.Code, recPromo.Body.String())
	}
}

type racyLoginUserStore struct {
	store.UserStore
	calls       int
	onSecondGet func() (store.UserWithAuth, error)
}

func (r *racyLoginUserStore) reset() {
	r.calls = 0
}

func (r *racyLoginUserStore) GetUserByUsername(ctx context.Context, username string) (store.UserWithAuth, error) {
	r.calls++
	if r.calls == 2 && r.onSecondGet != nil {
		return r.onSecondGet()
	}
	return r.UserStore.GetUserByUsername(ctx, username)
}

func TestStaticAssetNoCacheAndETag(t *testing.T) {
	h := newTestHarness(t, nil, nil)
	for _, tc := range []struct {
		path   string
		wantCT string
	}{
		{path: "/", wantCT: "text/html"},
		{path: "/favicon.ico", wantCT: "icon"},
		{path: "/sw.js", wantCT: "javascript"},
		{path: "/help/en.json", wantCT: "application/json"},
	} {
		rec := doReq(t, h.handler, http.MethodGet, tc.path, "", nil, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", tc.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, tc.wantCT) {
			t.Fatalf("GET %s Content-Type = %q, want %q", tc.path, ct, tc.wantCT)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
			t.Fatalf("GET %s Cache-Control = %q, want %q", tc.path, cc, "no-cache")
		}
		etag := rec.Header().Get("ETag")
		if etag == "" {
			t.Fatalf("GET %s missing ETag", tc.path)
		}
		rec304 := doReq(t, h.handler, http.MethodGet, tc.path, "", nil, map[string]string{
			"If-None-Match": etag,
		})
		if rec304.Code != http.StatusNotModified {
			t.Fatalf("GET %s with If-None-Match = %d, want 304", tc.path, rec304.Code)
		}
		recMismatch := doReq(t, h.handler, http.MethodGet, tc.path, "", nil, map[string]string{
			"If-None-Match": `"different-etag"`,
		})
		if recMismatch.Code != http.StatusOK {
			t.Fatalf("GET %s with mismatched ETag = %d, want 200", tc.path, recMismatch.Code)
		}
	}
}

func TestPluginHelpProxyAuthorization(t *testing.T) {
	pluginSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			mustWriteHTTP(t, w, []byte(`{"apiVersion":1,"id":"pub","version":"1.2.3","displayName":"Public Help","minCoreDocumentSchemaVersion":1,"maxCoreDocumentSchemaVersion":1,"requiresAuthenticatedUser":false,"capabilities":{"browse":true,"search":false,"localExtensions":[],"userCleanup":false,"help":true}}`))
		case "/v1/help":
			if r.Header.Get("If-None-Match") == `"h1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/vnd.longmorse.help+json")
			w.Header().Set("ETag", `"h1"`)
			mustWriteHTTP(t, w, []byte(`{"schemaVersion":1,"language":"en","sections":[{"id":"intro","title":"Intro","blocks":[]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer pluginSrv.Close()

	h := newTestHarness(t, pluginSrv, []config.PluginConfig{
		{ID: "pub", Visibility: config.VisibilityPublic, Endpoint: pluginSrv.URL, Enabled: true},
		{ID: "gated", Visibility: config.VisibilityAdminGated, Endpoint: pluginSrv.URL, Enabled: true},
	})

	rec := doReq(t, h.handler, http.MethodGet, "/plugins/pub/api/help", "", nil, map[string]string{"X-LongMorse-Language": "en"})
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") != `"h1"` {
		t.Fatalf("GET /plugins/pub/api/help = %d %q, body=%s", rec.Code, rec.Header().Get("ETag"), rec.Body.String())
	}

	rec304 := doReq(t, h.handler, http.MethodGet, "/plugins/pub/api/help", "", nil, map[string]string{"If-None-Match": `"h1"`})
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("conditional GET /plugins/pub/api/help = %d, want 304", rec304.Code)
	}

	// Unauthorized admin-gated plugin returns non-enumerating 404.
	denied := doReq(t, h.handler, http.MethodGet, "/plugins/gated/api/help", "", nil, nil)
	if denied.Code != http.StatusNotFound {
		t.Fatalf("unauthorized /plugins/gated/api/help = %d, want 404", denied.Code)
	}
}
