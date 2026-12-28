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

func TestAuthBootstrapAndStaticCSP(t *testing.T) {
	ctx := context.Background()
	workerRaw := "console.log('ok');"
	sum := sha256.Sum256([]byte(workerRaw))
	workerHash := hex.EncodeToString(sum[:])

	pluginSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		case "/v1/browse":
			w.Header().Set("Content-Type", "application/json")
			mustWriteHTTP(t, w, []byte(`{"nodes":[]}`))
		case "/v1/search":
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
	defer pluginSrv.Close()

	h := newTestHarness(t, pluginSrv, []config.PluginConfig{
		{ID: "sample-text", Endpoint: pluginSrv.URL, Visibility: config.VisibilityPublic, Enabled: true},
		{ID: "secret-src", Endpoint: "http://127.0.0.1:1", Visibility: config.VisibilityAdminGated, Enabled: true},
	})

	// Healthz & Static CSP & .gitkeep hidden.
	if rec := doReq(t, h.handler, http.MethodGet, "/healthz", "", nil, nil); rec.Code != http.StatusOK {
		t.Fatalf("/healthz = %d", rec.Code)
	}
	recIndex := doReq(t, h.handler, http.MethodGet, "/", "", nil, nil)
	if recIndex.Code != http.StatusOK || !strings.Contains(recIndex.Header().Get("Content-Security-Policy"), "script-src 'self'") {
		t.Fatalf("unexpected / response: code=%d csp=%q", recIndex.Code, recIndex.Header().Get("Content-Security-Policy"))
	}
	if recGitkeep := doReq(t, h.handler, http.MethodGet, "/.gitkeep", "", nil, nil); recGitkeep.Code != http.StatusNotFound {
		t.Fatalf(".gitkeep should be 404, got %d", recGitkeep.Code)
	}

	// Oversized auth body returns 413 Payload Too Large.
	bigBody := `{"username":"alice","password":"` + strings.Repeat("a", config.MaxAuthBodyBytes+10) + `"}`
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/login", bigBody, nil, nil); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized auth body = %d, want 413", rec.Code)
	}

	// Create user alice, login, bootstrap, change password, logout.
	pwHash, err := h.hasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	alice, err := h.st.CreateLocalUser(ctx, "alice", store.RoleUser, pwHash)
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	// Expired/invalid cookie on /api/me/bootstrap still returns 200 authenticated:false and clears cookie.
	recBootExpired := doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", []*http.Cookie{{Name: config.SessionCookieName, Value: "dead-cookie"}}, nil)
	if recBootExpired.Code != http.StatusOK || !strings.Contains(recBootExpired.Body.String(), `"authenticated":false`) {
		t.Fatalf("expired bootstrap = %d %s", recBootExpired.Code, recBootExpired.Body.String())
	}
	if len(recBootExpired.Result().Cookies()) != 1 || recBootExpired.Result().Cookies()[0].MaxAge != -1 {
		t.Fatalf("expected expired cookie cleared on bootstrap")
	}

	// Login with wrong password -> 401; valid password -> 200 + session cookie.
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"wrong password 123"}`, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("bad login = %d, want 401", rec.Code)
	}
	recLogin := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"correct horse battery staple"}`, nil, nil)
	if recLogin.Code != http.StatusOK {
		t.Fatalf("login = %d %s", recLogin.Code, recLogin.Body.String())
	}
	sessCookies := recLogin.Result().Cookies()
	if len(sessCookies) != 1 {
		t.Fatalf("expected session cookie")
	}

	// Bootstrap authenticated: sees sample-text (ready, rewritten worker URL), omits secret-src.
	recBoot := doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", sessCookies, nil)
	if recBoot.Code != http.StatusOK || strings.Contains(recBoot.Body.String(), "secret-src") || !strings.Contains(recBoot.Body.String(), "/plugins/sample-text/client/"+workerHash[:16]+"/worker.js") || !strings.Contains(recBoot.Body.String(), `"outlineSchemaVersion":2`) {
		t.Fatalf("unexpected auth bootstrap: %d %s", recBoot.Code, recBoot.Body.String())
	}

	// Unauthorized secret-src probe returns 404.
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/secret-src/api/browse", "", sessCookies, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unauthorized plugin probe = %d, want 404", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/secret-src/api/outline/ed-a", "", sessCookies, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unauthorized plugin outline probe = %d, want 404", rec.Code)
	}

	// Authorized plugin browse, search, outline, content, and traversal rejection.
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/browse", "", sessCookies, nil); rec.Code != http.StatusOK {
		t.Fatalf("plugin browse = %d", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/search?q=hi", "", sessCookies, nil); rec.Code != http.StatusOK {
		t.Fatalf("plugin search = %d", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/ed-a?sample-text.v=1", "", sessCookies, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"workId":"ed-a"`) {
		t.Fatalf("plugin single outline = %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/canon/ed-a", "", sessCookies, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"workId":"ed-a"`) {
		t.Fatalf("plugin multi outline = %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/canon%5Ced-a", "", sessCookies, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("backslash in outline path = %d, want 400", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/outline/%2e%2e/ed-a", "", sessCookies, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("encoded traversal in outline path = %d, want 400", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/content/book/ch-1", "", sessCookies, nil); rec.Code != http.StatusOK || rec.Body.String() != "hello" {
		t.Fatalf("plugin content = %d %q", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/api/content/book%5Cch-1", "", sessCookies, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("backslash in content path = %d, want 400", rec.Code)
	}
	// Unknown user dummy verify returns 401 and invalid JSON returns 400.
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"nobody","password":"correct horse battery staple"}`, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("unknown user login = %d, want 401", rec.Code)
	}
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/login", `{bad json`, nil, nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed json = %d, want 400", rec.Code)
	}

	// Worker asset gets Worker CSP (with wasm-unsafe-eval and connect-src 'none').
	recWorker := doReq(t, h.handler, http.MethodGet, "/plugins/sample-text/client/"+workerHash[:16]+"/worker.js", "", sessCookies, nil)
	if recWorker.Code != http.StatusOK || !strings.Contains(recWorker.Header().Get("Content-Security-Policy"), "'wasm-unsafe-eval'") {
		t.Fatalf("worker asset = %d csp=%q", recWorker.Code, recWorker.Header().Get("Content-Security-Policy"))
	}

	// Password change revokes other sessions.
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/password", `{"currentPassword":"correct horse battery staple","newPassword":"brand new password 123"}`, sessCookies, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("password change = %d %s", rec.Code, rec.Body.String())
	}

	// Logout clears cookie.
	recLogout := doReq(t, h.handler, http.MethodPost, "/auth/logout", "", sessCookies, nil)
	if recLogout.Code != http.StatusNoContent {
		t.Fatalf("logout = %d", recLogout.Code)
	}

	// Disabled account login returns 403.
	if err := h.st.SetUserStatus(ctx, alice.UserID, store.StatusDisabled); err != nil {
		t.Fatalf("SetUserStatus: %v", err)
	}
	if rec := doReq(t, h.handler, http.MethodPost, "/auth/login", `{"username":"alice","password":"brand new password 123"}`, nil, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("disabled login = %d, want 403", rec.Code)
	}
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

	// Initial GET settings returns revision 0, settings null.
	if rec := doReq(t, h.handler, http.MethodGet, "/api/sync/settings", "", cookies, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"revision":0`) {
		t.Fatalf("initial settings = %d %s", rec.Code, rec.Body.String())
	}
	// Unconditional PUT settings -> rev-1, If-None-Match -> 304.
	recPutSet := doReq(t, h.handler, http.MethodPut, "/api/sync/settings", `{"settings":{"wpm":22}}`, cookies, nil)
	if recPutSet.Code != http.StatusOK || recPutSet.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("put settings = %d etag=%q", recPutSet.Code, recPutSet.Header().Get("ETag"))
	}
	if rec304 := doReq(t, h.handler, http.MethodGet, "/api/sync/settings", "", cookies, map[string]string{"If-None-Match": `"rev-1"`}); rec304.Code != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", rec304.Code)
	}

	// Oversized settings body -> 413.
	bigSettings := `{"settings":{"pad":"` + strings.Repeat("x", config.MaxSettingsBodyBytes+10) + `"}}`
	if rec := doReq(t, h.handler, http.MethodPut, "/api/sync/settings", bigSettings, cookies, nil); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized settings = %d, want 413", rec.Code)
	}

	// Threads: PUT rev-0 -> 200 rev-1, GET single & list, missing If-Match -> 400, stale If-Match -> 412 with serverThread, DELETE idempotent/412.
	recT1 := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":1}}`, cookies, map[string]string{"If-Match": `"rev-0"`})
	if recT1.Code != http.StatusOK || recT1.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("put th-1 = %d %s", recT1.Code, recT1.Body.String())
	}
	if recGetT1 := doReq(t, h.handler, http.MethodGet, "/api/sync/threads/th-1", "", cookies, nil); recGetT1.Code != http.StatusOK || recGetT1.Header().Get("ETag") != `"rev-1"` {
		t.Fatalf("get th-1 = %d", recGetT1.Code)
	}
	if recList := doReq(t, h.handler, http.MethodGet, "/api/sync/threads", "", cookies, nil); recList.Code != http.StatusOK || !strings.Contains(recList.Body.String(), `"th-1"`) {
		t.Fatalf("list threads = %d %s", recList.Code, recList.Body.String())
	}
	if recNoIfMatch := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":1}}`, cookies, nil); recNoIfMatch.Code != http.StatusBadRequest {
		t.Fatalf("missing If-Match = %d, want 400", recNoIfMatch.Code)
	}
	bigThread := `{"payload":{"pad":"` + strings.Repeat("x", config.MaxThreadBodyBytes+10) + `"}}`
	if rec := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", bigThread, cookies, map[string]string{"If-Match": `"rev-1"`}); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized thread = %d, want 413", rec.Code)
	}
	rec412 := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/th-1", `{"payload":{"pos":2}}`, cookies, map[string]string{"If-Match": `"rev-0"`})
	if rec412.Code != http.StatusPreconditionFailed || !strings.Contains(rec412.Body.String(), `"serverThread"`) {
		t.Fatalf("expected 412 with serverThread, got %d %s", rec412.Code, rec412.Body.String())
	}
	recDel412 := doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, map[string]string{"If-Match": `"rev-9"`})
	if recDel412.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected delete 412, got %d", recDel412.Code)
	}
	if recDel := doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, map[string]string{"If-Match": `"rev-1"`}); recDel.Code != http.StatusNoContent {
		t.Fatalf("expected delete 204, got %d", recDel.Code)
	}
	// Repeat DELETE idempotently returns 204.
	if recDel2 := doReq(t, h.handler, http.MethodDelete, "/api/sync/threads/th-1", "", cookies, nil); recDel2.Code != http.StatusNoContent {
		t.Fatalf("expected repeat delete 204, got %d", recDel2.Code)
	}
	// GET deleted thread -> 410 Gone.
	if recGetDel := doReq(t, h.handler, http.MethodGet, "/api/sync/threads/th-1", "", cookies, nil); recGetDel.Code != http.StatusGone {
		t.Fatalf("expected 410 Gone, got %d", recGetDel.Code)
	}

	// Verify 80% quota alert (maxActiveThreads=5 -> 4th active thread triggers alert).
	for _, id := range []string{"a1", "a2", "a3", "a4"} {
		rec := doReq(t, h.handler, http.MethodPut, "/api/sync/threads/"+id, `{"payload":{"pos":0}}`, cookies, map[string]string{"If-Match": `"rev-0"`})
		if rec.Code != http.StatusOK {
			t.Fatalf("put %s = %d %s", id, rec.Code, rec.Body.String())
		}
	}
	if !strings.Contains(h.logBuf.String(), `"alert_event":"thread_quota_80"`) {
		t.Fatalf("expected thread_quota_80 alert in logs: %s", h.logBuf.String())
	}

	// Also verify ReloadPlugins swaps plugins cleanly.
	h.srv.ReloadPlugins(config.PluginsConfig{SchemaVersion: 1})
	if rec := doReq(t, h.handler, http.MethodGet, "/api/me/bootstrap", "", cookies, nil); rec.Code != http.StatusOK {
		t.Fatalf("bootstrap after reload = %d", rec.Code)
	}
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
