package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

type adminHTTPTestHarness struct {
	srv        *httpapi.Server
	handler    http.Handler
	st         *sqlite.Store
	hasher     *auth.PasswordHasher
	logBuf     *bytes.Buffer
	clockNow   *time.Time
	mu         sync.Mutex
	pluginsCfg config.PluginsConfig
	reloadErr  error
}

func newAdminHTTPHarness(t *testing.T, pluginHandler http.HandlerFunc) *adminHTTPTestHarness {
	t.Helper()
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "admin-http.db"))
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close() //nolint:errcheck // test cleanup
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	pluginSrv := httptest.NewServer(pluginHandler)
	t.Cleanup(pluginSrv.Close)

	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	var logBuf bytes.Buffer
	logger := obs.NewLogger(&logBuf).WithClock(func() time.Time { return now })
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	manifests := pluginproxy.NewManifestCache(validator, logger).WithClock(func() time.Time { return now })
	proxy := pluginproxy.NewProxy(manifests)
	hasher := auth.NewPasswordHasherWithOptions(4, time.Second, 1024, 1, 1)

	h := &adminHTTPTestHarness{
		st:       st,
		hasher:   hasher,
		logBuf:   &logBuf,
		clockNow: &now,
		pluginsCfg: config.PluginsConfig{
			SchemaVersion: 1,
			Plugins: []config.PluginConfig{
				{ID: "plug-a", Endpoint: pluginSrv.URL, Visibility: config.VisibilityAdminGated, Enabled: true},
			},
		},
	}

	var apiSrv *httpapi.Server
	adminSvc := admin.NewService(admin.Dependencies{
		Users:     st,
		Sessions:  st,
		Grants:    st,
		Outbox:    st,
		Honeypot:  st,
		Hasher:    hasher,
		Manifests: manifests,
		Logger:    logger,
		Clock:     func() time.Time { return now },
		LoadPlugins: func() (config.PluginsConfig, error) {
			return apiSrv.CurrentPlugins(), nil
		},
		ReloadPlugins: func(string) (config.PluginsConfig, error) {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.reloadErr != nil {
				return config.PluginsConfig{}, h.reloadErr
			}
			apiSrv.ReloadPlugins(h.pluginsCfg)
			return h.pluginsCfg, nil
		},
	})

	staticFS := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><html><body>App</body></html>")},
		"styles.css":          {Data: []byte("body{margin:0}")},
		".gitkeep":            {Data: []byte("")},
		".hidden/secret.js":   {Data: []byte("secret()")},
		"admin/index.html":    {Data: []byte("<!doctype html><html><body>Admin</body></html>")},
		"admin/admin.css":     {Data: []byte("body{color:#fff}")},
		"admin/admin.js":      {Data: []byte("console.log('admin');")},
		"admin/.secret.js":    {Data: []byte("bad()")},
		"admin/notes.txt":     {Data: []byte("not-allowlisted")},
		"admin/.sub/asset.js": {Data: []byte("bad()")},
	}

	apiSrv = httpapi.NewServer(httpapi.Options{
		Users:              st,
		Sessions:           st,
		Grants:             st,
		Sync:               st,
		Hasher:             hasher,
		Manifests:          manifests,
		Proxy:              proxy,
		Admin:              adminSvc,
		Logger:             logger,
		Plugins:            h.pluginsCfg,
		MaxActiveThreads:   10,
		InsecureDevCookies: false,
		StaticFS:           staticFS,
		Clock:              func() time.Time { return now },
	})
	h.srv = apiSrv
	h.handler = apiSrv.Handler()
	return h
}

func doAdminReq(t *testing.T, h http.Handler, method, target, body string, cookies []*http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var bodyReader *bytes.Reader
	if body != "" {
		bodyReader = bytes.NewReader([]byte(body))
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, bodyReader)
	if req.URL.Host == "" {
		req.Host = "longmorse.local:8443"
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if (method == http.MethodPost || method == http.MethodPut || method == http.MethodDelete) && headers == nil {
		req.Header.Set("X-LongMorse-CSRF", "1")
		req.Header.Set("Origin", "https://longmorse.local:8443")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func loginTestUser(t *testing.T, handler http.Handler, username, password string) []*http.Cookie {
	t.Helper()
	rec := doAdminReq(t, handler, http.MethodPost, "https://longmorse.local:8443/auth/login",
		`{"username":"`+username+`","password":"`+password+`"}`, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("login %s = %d %s", username, rec.Code, rec.Body.String())
	}
	return rec.Result().Cookies()
}

func adminCSRFHeaders(hasBody bool) map[string]string {
	h := map[string]string{
		"X-LongMorse-CSRF": "1",
		"Sec-Fetch-Site":   "same-origin",
		"Origin":           "https://longmorse.local:8443",
	}
	if hasBody {
		h["Content-Type"] = "application/json"
	}
	return h
}

func assertRespCodeAndContains(t *testing.T, label string, rec *httptest.ResponseRecorder, wantCode int, wantSubstr ...string) {
	t.Helper()
	if rec.Code != wantCode {
		t.Fatalf("%s = %d %s, want %d", label, rec.Code, rec.Body.String(), wantCode)
	}
	body := rec.Body.String()
	for _, s := range wantSubstr {
		if !strings.Contains(body, s) {
			t.Fatalf("%s body %s missing %q", label, body, s)
		}
	}
}

func assertNoStoreVaryCookie(t *testing.T, label string, rec *httptest.ResponseRecorder) {
	t.Helper()
	cc := rec.Header().Get("Cache-Control")
	vary := rec.Header().Get("Vary")
	if cc != "no-store" || !strings.Contains(vary, "Cookie") {
		t.Fatalf("%s missing no-store/Vary: cc=%q vary=%q", label, cc, vary)
	}
}

func newAdminPluginHandler(t *testing.T) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/manifest":
			raw, err := json.Marshal(map[string]any{
				"apiVersion":                   1,
				"id":                           "plug-a",
				"version":                      "0.3.0",
				"displayName":                  "Plug A",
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
				t.Errorf("marshal manifest: %v", err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if _, wErr := w.Write(raw); wErr != nil {
				t.Errorf("write manifest: %v", wErr)
			}
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/users/"):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}
}

func assertAdminHTMLSecurityHeaders(t *testing.T, path string, hdr http.Header) {
	t.Helper()
	if !strings.Contains(hdr.Get("Content-Type"), "text/html") ||
		hdr.Get("X-Frame-Options") != "DENY" ||
		hdr.Get("Referrer-Policy") != "no-referrer" ||
		!strings.Contains(hdr.Get("Content-Security-Policy"), "form-action 'self'") {
		t.Fatalf("anon HTML %s missing security headers: %+v", path, hdr)
	}
}

func assertAdminAnonymousAndNonAdminRejected(t *testing.T, h *adminHTTPTestHarness, pw string) {
	t.Helper()
	// 1. Anonymous & non-admin rejections on /admin, /admin/, /admin/admin.js, and /admin/api/*.
	for _, tc := range []struct {
		path   string
		isHTML bool
	}{
		{"/admin", true},
		{"/admin/", true},
		{"/admin/index.html", true},
		{"/admin/admin.js", false},
		{"/admin/api/users", false},
	} {
		recAnon := doAdminReq(t, h.handler, http.MethodGet, tc.path, "", nil, nil)
		assertRespCodeAndContains(t, "anon GET "+tc.path, recAnon, http.StatusUnauthorized)
		assertNoStoreVaryCookie(t, "anon GET "+tc.path, recAnon)
		if recAnon.Header().Get("WWW-Authenticate") != "" {
			t.Fatalf("anon GET %s must not emit WWW-Authenticate", tc.path)
		}
		if tc.isHTML {
			assertAdminHTMLSecurityHeaders(t, tc.path, recAnon.Header())
		}
	}

	userCookies := loginTestUser(t, h.handler, "plainuser", pw)
	for _, target := range []string{"/admin", "/admin/", "/admin/admin.js", "/admin/api/users"} {
		recUser := doAdminReq(t, h.handler, http.MethodGet, target, "", userCookies, nil)
		assertRespCodeAndContains(t, "non-admin GET "+target, recUser, http.StatusForbidden)
	}
}

func assertAdminCSRFBeforeSessionExtension(t *testing.T, h *adminHTTPTestHarness, adminCookies []*http.Cookie) {
	t.Helper()
	// 2. CSRF runs BEFORE session extension (slid cookie must NOT extend or emit Set-Cookie on CSRF failure).
	*h.clockNow = h.clockNow.Add(25 * time.Hour)
	recBadCSRF := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, map[string]string{
		"X-LongMorse-CSRF": "1",
		"Sec-Fetch-Site":   "same-site", // rejected by CheckAdminCSRF
	})
	assertRespCodeAndContains(t, "same-site POST", recBadCSRF, http.StatusForbidden, `"csrf_failed"`)
	if len(recBadCSRF.Result().Cookies()) != 0 {
		t.Fatalf("CSRF failure must NOT emit Set-Cookie, got %+v", recBadCSRF.Result().Cookies())
	}
}

func assertAdminAssetsAndStaticIsolation(t *testing.T, h *adminHTTPTestHarness, adminCookies []*http.Cookie) {
	t.Helper()
	// 3. Valid admin HTML/asset access & security headers; handleStatic isolates admin/ & dotfiles.
	recRedir := doAdminReq(t, h.handler, http.MethodGet, "/admin", "", adminCookies, nil)
	if recRedir.Code != http.StatusTemporaryRedirect || recRedir.Header().Get("Location") != "/admin/" || recRedir.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("GET /admin redirect = %d loc=%q headers=%+v", recRedir.Code, recRedir.Header().Get("Location"), recRedir.Header())
	}
	recIdx := doAdminReq(t, h.handler, http.MethodGet, "/admin/", "", adminCookies, nil)
	assertRespCodeAndContains(t, "GET /admin/", recIdx, http.StatusOK, "Admin")
	if !strings.Contains(recIdx.Header().Get("Content-Security-Policy"), "base-uri 'none'") {
		t.Fatalf("GET /admin/ missing base-uri CSP: %q", recIdx.Header().Get("Content-Security-Policy"))
	}
	for _, blocked := range []string{
		"/admin/.secret.js",
		"/admin/notes.txt",
		"/admin/.sub/asset.js",
		"/admin/%2e%2e/index.html",
		"/admin/%2findex.html",
		"/admin/api/plugins/status/refresh", // wrong-method GET falls to asset handler -> 404
		"/admin/api/unknown",
	} {
		recBlk := doAdminReq(t, h.handler, http.MethodGet, blocked, "", adminCookies, nil)
		assertRespCodeAndContains(t, "GET "+blocked, recBlk, http.StatusNotFound)
		assertNoStoreVaryCookie(t, "GET "+blocked, recBlk)
	}
	// Static root handleStatic must refuse admin/ and dot-directories.
	for _, staticBlk := range []struct {
		path     string
		wantCode int
	}{
		{"/admin/admin.js", http.StatusUnauthorized},
		{"/.hidden/secret.js", http.StatusNotFound},
		{"/.gitkeep", http.StatusNotFound},
	} {
		recS := doAdminReq(t, h.handler, http.MethodGet, staticBlk.path, "", nil, nil)
		assertRespCodeAndContains(t, "static GET "+staticBlk.path, recS, staticBlk.wantCode)
	}
}

func assertAdminMuxRedirectsAnd405(t *testing.T, h *adminHTTPTestHarness, adminCookies []*http.Cookie) {
	t.Helper()
	// ServeMux 301/307 and 405 responses under /admin* must still carry Cache-Control: no-store & Vary: Cookie.
	recClean := doAdminReq(t, h.handler, http.MethodGet, "http://longmorse.local:8443//admin/", "", adminCookies, nil)
	if recClean.Code != http.StatusMovedPermanently && recClean.Code != http.StatusTemporaryRedirect {
		t.Fatalf("GET //admin/ = %d headers=%+v", recClean.Code, recClean.Header())
	}
	assertNoStoreVaryCookie(t, "GET //admin/", recClean)
	for _, m405 := range []struct{ method, path string }{
		{http.MethodPut, "/admin/api/users"},
		{http.MethodPost, "/admin/"},
		{http.MethodPost, "/admin/api/plugins/plug-a/deprovision"},
	} {
		recM := doAdminReq(t, h.handler, m405.method, m405.path, "", adminCookies, adminCSRFHeaders(false))
		if recM.Code != http.StatusMethodNotAllowed && recM.Code != http.StatusNotFound {
			t.Fatalf("%s %s = %d, want 405/404", m405.method, m405.path, recM.Code)
		}
		if recM.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s cc=%q, want no-store", m405.method, m405.path, recM.Header().Get("Cache-Control"))
		}
	}
}

func assertAdminUsersAndGrantsCRUD(t *testing.T, h *adminHTTPTestHarness, adminCookies []*http.Cookie, pw string) {
	t.Helper()
	// 4. Users CRUD, 415 Media Type, Self-lockout 409, and all 14 endpoints.
	assertRespCodeAndContains(t, "GET /admin/api/users",
		doAdminReq(t, h.handler, http.MethodGet, "/admin/api/users", "", adminCookies, nil),
		http.StatusOK, `"currentUsername":"rootadmin"`)

	// Wrong Content-Type -> 415 unsupported_media_type.
	hdrBadCT := adminCSRFHeaders(true)
	hdrBadCT["Content-Type"] = "text/plain"
	assertRespCodeAndContains(t, "POST wrong Content-Type",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users", `{"username":"bob","role":"user","password":"`+pw+`"}`, adminCookies, hdrBadCT),
		http.StatusUnsupportedMediaType, `"unsupported_media_type"`)

	// Create user bob -> 201.
	assertRespCodeAndContains(t, "POST /admin/api/users",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users", `{"username":"bob","role":"user","password":"`+pw+`"}`, adminCookies, adminCSRFHeaders(true)),
		http.StatusCreated, `"username":"bob"`)

	// Self-disable / self-delete (including mixed-case target) -> 409 cannot_modify_self.
	assertRespCodeAndContains(t, "self-disable",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/RootAdmin/disable", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusConflict, `"cannot_modify_self"`)
	assertRespCodeAndContains(t, "self-delete",
		doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/users/RootAdmin", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusConflict, `"cannot_modify_self"`)

	// Disable / Enable bob.
	assertRespCodeAndContains(t, "disable bob",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/bob/disable", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK, `"status":"disabled"`)
	assertRespCodeAndContains(t, "enable bob",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/bob/enable", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK, `"status":"active"`)

	// Grants: trim PluginID, invalid plugin ID 400 on revoke, Add -> List -> Revoke.
	assertRespCodeAndContains(t, "revoke bad plugin ID",
		doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/grants/BAD_ID/bob", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusBadRequest)
	assertRespCodeAndContains(t, "POST /admin/api/grants",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/grants", `{"pluginId":" plug-a ","username":"Bob","note":"beta"}`, adminCookies, adminCSRFHeaders(true)),
		http.StatusCreated, `"pluginId":"plug-a"`, `"username":"bob"`)
	assertRespCodeAndContains(t, "GET /admin/api/grants",
		doAdminReq(t, h.handler, http.MethodGet, "/admin/api/grants?user=bob&plugin=plug-a", "", adminCookies, nil),
		http.StatusOK, `"plug-a"`)
	assertRespCodeAndContains(t, "DELETE /admin/api/grants",
		doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/grants/plug-a/bob", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK, `"enqueued":true`)
}

func assertAdminPluginsCleanupAndSelfReset(t *testing.T, h *adminHTTPTestHarness, adminCookies []*http.Cookie) {
	t.Helper()
	// Plugins & Status & Reload + 422 rollback on malformed plugins.json.
	assertRespCodeAndContains(t, "GET /admin/api/plugins",
		doAdminReq(t, h.handler, http.MethodGet, "/admin/api/plugins", "", adminCookies, nil),
		http.StatusOK, `"plug-a"`)
	assertRespCodeAndContains(t, "GET /admin/api/plugins/status",
		doAdminReq(t, h.handler, http.MethodGet, "/admin/api/plugins/status", "", adminCookies, nil),
		http.StatusOK, `"allHealthy":true`)
	h.mu.Lock()
	h.reloadErr = apperr.InvalidInput("invalid_plugins_config", "bad plugins.json").WithStatus(http.StatusUnprocessableEntity)
	h.mu.Unlock()
	assertRespCodeAndContains(t, "malformed refresh",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusUnprocessableEntity)
	h.mu.Lock()
	h.reloadErr = nil
	h.mu.Unlock()
	assertRespCodeAndContains(t, "POST /admin/api/plugins/status/refresh",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK, `"0.3.0"`)

	// Cleanup Outbox list & flush, Delete bob (advance test clock so 10-burst mutation bucket refills cleanly).
	*h.clockNow = h.clockNow.Add(time.Minute)
	assertRespCodeAndContains(t, "DELETE /admin/api/users/bob",
		doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/users/bob", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK)
	assertRespCodeAndContains(t, "GET /admin/api/cleanup",
		doAdminReq(t, h.handler, http.MethodGet, "/admin/api/cleanup", "", adminCookies, nil),
		http.StatusOK, `"jobs":[]`)
	assertRespCodeAndContains(t, "POST /admin/api/cleanup/flush",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/cleanup/flush", "", adminCookies, adminCSRFHeaders(false)),
		http.StatusOK, `"claimed":0`)

	// Set and clear email address via admin API.
	assertRespCodeAndContains(t, "set-email",
		doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/set-email", `{"email":"Root@Example.com"}`, adminCookies, adminCSRFHeaders(true)),
		http.StatusOK, `"email":"root@example.com"`)
	recClear := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/set-email",
		`{"email":""}`, adminCookies, adminCSRFHeaders(true))
	assertRespCodeAndContains(t, "clear email", recClear, http.StatusOK)
	if strings.Contains(recClear.Body.String(), `"email":`) {
		t.Fatalf("clear email = %d %s", recClear.Code, recClear.Body.String())
	}

	// Self-ResetPassword clears slid Set-Cookie header so only one expired cookie is returned + sessionCleared=true.
	*h.clockNow = h.clockNow.Add(48 * time.Hour)
	recSelfReset := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/reset-password",
		`{"password":"another strong passphrase"}`, adminCookies, adminCSRFHeaders(true))
	assertRespCodeAndContains(t, "self reset-password", recSelfReset, http.StatusOK, `"sessionCleared":true`)
	setCookies := recSelfReset.Result().Cookies()
	if len(setCookies) != 1 || setCookies[0].MaxAge != -1 {
		t.Fatalf("expected exactly one expired Set-Cookie on self-reset, got %+v", setCookies)
	}

	// Actor attribution logged on admin mutations.
	if !strings.Contains(h.logBuf.String(), `"actorUsername":"rootadmin"`) || !strings.Contains(h.logBuf.String(), `"via":"http_admin"`) {
		t.Fatalf("expected actor audit metadata in logs: %s", h.logBuf.String())
	}
}

func TestHTTPAdminAuthCSRFRoutesAndGuardrails(t *testing.T) {
	ctx := context.Background()
	h := newAdminHTTPHarness(t, newAdminPluginHandler(t))

	pw := "correct horse battery staple"
	pwHash, err := h.hasher.Hash(ctx, pw)
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if _, err := h.st.CreateLocalUser(ctx, "rootadmin", store.RoleAdmin, pwHash); err != nil {
		t.Fatalf("create rootadmin: %v", err)
	}
	if _, err := h.st.CreateLocalUser(ctx, "plainuser", store.RoleUser, pwHash); err != nil {
		t.Fatalf("create plainuser: %v", err)
	}

	assertAdminAnonymousAndNonAdminRejected(t, h, pw)

	adminCookies := loginTestUser(t, h.handler, "rootadmin", pw)
	assertAdminCSRFBeforeSessionExtension(t, h, adminCookies)
	assertAdminAssetsAndStaticIsolation(t, h, adminCookies)
	assertAdminMuxRedirectsAnd405(t, h, adminCookies)
	assertAdminUsersAndGrantsCRUD(t, h, adminCookies, pw)
	assertAdminPluginsCleanupAndSelfReset(t, h, adminCookies)
}

func TestHTTPAdminPasswordRateLimitAndDisabledFallback(t *testing.T) {
	ctx := context.Background()
	h := newAdminHTTPHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		http.NotFound(w, nil)
	})
	pw := "correct horse battery staple"
	pwHash, err := h.hasher.Hash(ctx, pw)
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if _, err := h.st.CreateLocalUser(ctx, "rootadmin", store.RoleAdmin, pwHash); err != nil {
		t.Fatalf("create rootadmin: %v", err)
	}
	cookies := loginTestUser(t, h.handler, "rootadmin", pw)

	// Burst limit on AdminPasswordRatePerMinPerUser = AdminPasswordBurstPerUser (5).
	hitRateLimit := false
	for i := range config.AdminPasswordBurstPerUser + 2 {
		uname := "u_rate_" + string(rune('a'+i))
		rec := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users",
			`{"username":"`+uname+`","role":"user","password":"`+pw+`"}`, cookies, adminCSRFHeaders(true))
		if rec.Code == http.StatusTooManyRequests {
			if rec.Header().Get("Retry-After") == "" {
				t.Fatal("expected Retry-After header on 429")
			}
			hitRateLimit = true
			break
		}
		if rec.Code != http.StatusCreated {
			t.Fatalf("unexpected create user status %d %s", rec.Code, rec.Body.String())
		}
	}
	if !hitRateLimit {
		t.Fatal("expected 429 rate_limited on admin password burst")
	}

	// Server constructed without Admin service safely returns 404 (not panic).
	noAdminHandler := httpapi.NewServer(httpapi.Options{
		Users:              h.st,
		Sessions:           h.st,
		Grants:             h.st,
		Sync:               h.st,
		Hasher:             h.hasher,
		InsecureDevCookies: true,
	}).Handler()
	if rec := doAdminReq(t, noAdminHandler, http.MethodGet, "/admin/api/users", "", nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("no-admin GET /admin/api/users = %d, want 404", rec.Code)
	}
	if rec := doAdminReq(t, noAdminHandler, http.MethodGet, "/admin/", "", nil, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("no-admin GET /admin/ = %d, want 404", rec.Code)
	}
	_ = errors.New
}
