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

func TestHTTPAdminAuthCSRFRoutesAndGuardrails(t *testing.T) {
	ctx := context.Background()
	h := newAdminHTTPHarness(t, func(w http.ResponseWriter, r *http.Request) {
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
	})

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
		if recAnon.Code != http.StatusUnauthorized {
			t.Fatalf("anon GET %s = %d, want 401", tc.path, recAnon.Code)
		}
		if recAnon.Header().Get("Cache-Control") != "no-store" || !strings.Contains(recAnon.Header().Get("Vary"), "Cookie") {
			t.Fatalf("anon GET %s missing no-store/Vary: cc=%q vary=%q", tc.path, recAnon.Header().Get("Cache-Control"), recAnon.Header().Get("Vary"))
		}
		if recAnon.Header().Get("WWW-Authenticate") != "" {
			t.Fatalf("anon GET %s must not emit WWW-Authenticate", tc.path)
		}
		if tc.isHTML {
			if !strings.Contains(recAnon.Header().Get("Content-Type"), "text/html") || recAnon.Header().Get("X-Frame-Options") != "DENY" || recAnon.Header().Get("Referrer-Policy") != "no-referrer" || !strings.Contains(recAnon.Header().Get("Content-Security-Policy"), "form-action 'self'") {
				t.Fatalf("anon HTML %s missing security headers: %+v", tc.path, recAnon.Header())
			}
		}
	}

	userCookies := loginTestUser(t, h.handler, "plainuser", pw)
	for _, target := range []string{"/admin", "/admin/", "/admin/admin.js", "/admin/api/users"} {
		recUser := doAdminReq(t, h.handler, http.MethodGet, target, "", userCookies, nil)
		if recUser.Code != http.StatusForbidden {
			t.Fatalf("non-admin GET %s = %d, want 403", target, recUser.Code)
		}
	}

	// 2. CSRF runs BEFORE session extension (slid cookie must NOT extend or emit Set-Cookie on CSRF failure).
	adminCookies := loginTestUser(t, h.handler, "rootadmin", pw)
	*h.clockNow = h.clockNow.Add(25 * time.Hour)
	recBadCSRF := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, map[string]string{
		"X-LongMorse-CSRF": "1",
		"Sec-Fetch-Site":   "same-site", // rejected by CheckAdminCSRF
	})
	if recBadCSRF.Code != http.StatusForbidden || !strings.Contains(recBadCSRF.Body.String(), `"csrf_failed"`) {
		t.Fatalf("same-site POST = %d %s, want 403 csrf_failed", recBadCSRF.Code, recBadCSRF.Body.String())
	}
	if len(recBadCSRF.Result().Cookies()) != 0 {
		t.Fatalf("CSRF failure must NOT emit Set-Cookie, got %+v", recBadCSRF.Result().Cookies())
	}

	// 3. Valid admin HTML/asset access & security headers; handleStatic isolates admin/ & dotfiles.
	recRedir := doAdminReq(t, h.handler, http.MethodGet, "/admin", "", adminCookies, nil)
	if recRedir.Code != http.StatusTemporaryRedirect || recRedir.Header().Get("Location") != "/admin/" || recRedir.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("GET /admin redirect = %d loc=%q headers=%+v", recRedir.Code, recRedir.Header().Get("Location"), recRedir.Header())
	}
	recIdx := doAdminReq(t, h.handler, http.MethodGet, "/admin/", "", adminCookies, nil)
	if recIdx.Code != http.StatusOK || !strings.Contains(recIdx.Body.String(), "Admin") || !strings.Contains(recIdx.Header().Get("Content-Security-Policy"), "base-uri 'none'") {
		t.Fatalf("GET /admin/ = %d %s", recIdx.Code, recIdx.Body.String())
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
		if recBlk.Code != http.StatusNotFound || recBlk.Header().Get("Cache-Control") != "no-store" || !strings.Contains(recBlk.Header().Get("Vary"), "Cookie") {
			t.Fatalf("GET %s = %d headers=%+v, want 404 + no-store", blocked, recBlk.Code, recBlk.Header())
		}
	}
	// Static root handleStatic must refuse admin/ and dot-directories.
	for _, staticBlk := range []string{"/admin/admin.js", "/.hidden/secret.js", "/.gitkeep"} {
		recS := doAdminReq(t, h.handler, http.MethodGet, staticBlk, "", nil, nil)
		if staticBlk == "/admin/admin.js" && recS.Code != http.StatusUnauthorized {
			t.Fatalf("anon /admin/admin.js = %d", recS.Code)
		}
		if staticBlk != "/admin/admin.js" && recS.Code != http.StatusNotFound {
			t.Fatalf("static GET %s = %d, want 404", staticBlk, recS.Code)
		}
	}

	// ServeMux 301/307 and 405 responses under /admin* must still carry Cache-Control: no-store & Vary: Cookie.
	recClean := doAdminReq(t, h.handler, http.MethodGet, "http://longmorse.local:8443//admin/", "", adminCookies, nil)
	if (recClean.Code != http.StatusMovedPermanently && recClean.Code != http.StatusTemporaryRedirect) || recClean.Header().Get("Cache-Control") != "no-store" || !strings.Contains(recClean.Header().Get("Vary"), "Cookie") {
		t.Fatalf("GET //admin/ = %d headers=%+v", recClean.Code, recClean.Header())
	}
	for _, m405 := range []struct{ method, path string }{
		{http.MethodPut, "/admin/api/users"},
		{http.MethodPost, "/admin/"},
		{http.MethodPost, "/admin/api/plugins/plug-a/deprovision"},
	} {
		recM := doAdminReq(t, h.handler, m405.method, m405.path, "", adminCookies, adminCSRFHeaders(false))
		if (recM.Code != http.StatusMethodNotAllowed && recM.Code != http.StatusNotFound) || recM.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s = %d cc=%q, want 405/404 + no-store", m405.method, m405.path, recM.Code, recM.Header().Get("Cache-Control"))
		}
	}

	// 4. Users CRUD, 415 Media Type, Self-lockout 409, and all 14 endpoints.
	recListUsers := doAdminReq(t, h.handler, http.MethodGet, "/admin/api/users", "", adminCookies, nil)
	if recListUsers.Code != http.StatusOK || !strings.Contains(recListUsers.Body.String(), `"currentUsername":"rootadmin"`) {
		t.Fatalf("GET /admin/api/users = %d %s", recListUsers.Code, recListUsers.Body.String())
	}

	// Wrong Content-Type -> 415 unsupported_media_type.
	hdrBadCT := adminCSRFHeaders(true)
	hdrBadCT["Content-Type"] = "text/plain"
	rec415 := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users", `{"username":"bob","role":"user","password":"`+pw+`"}`, adminCookies, hdrBadCT)
	if rec415.Code != http.StatusUnsupportedMediaType || !strings.Contains(rec415.Body.String(), `"unsupported_media_type"`) {
		t.Fatalf("POST wrong Content-Type = %d %s, want 415", rec415.Code, rec415.Body.String())
	}

	// Create user bob -> 201.
	recCreate := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users", `{"username":"bob","role":"user","password":"`+pw+`"}`, adminCookies, adminCSRFHeaders(true))
	if recCreate.Code != http.StatusCreated || !strings.Contains(recCreate.Body.String(), `"username":"bob"`) {
		t.Fatalf("POST /admin/api/users = %d %s", recCreate.Code, recCreate.Body.String())
	}

	// Self-disable / self-delete (including mixed-case target) -> 409 cannot_modify_self.
	if recSelfDis := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/RootAdmin/disable", "", adminCookies, adminCSRFHeaders(false)); recSelfDis.Code != http.StatusConflict || !strings.Contains(recSelfDis.Body.String(), `"cannot_modify_self"`) {
		t.Fatalf("self-disable = %d %s", recSelfDis.Code, recSelfDis.Body.String())
	}
	if recSelfDel := doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/users/RootAdmin", "", adminCookies, adminCSRFHeaders(false)); recSelfDel.Code != http.StatusConflict || !strings.Contains(recSelfDel.Body.String(), `"cannot_modify_self"`) {
		t.Fatalf("self-delete = %d %s", recSelfDel.Code, recSelfDel.Body.String())
	}

	// Disable / Enable bob.
	if recDis := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/bob/disable", "", adminCookies, adminCSRFHeaders(false)); recDis.Code != http.StatusOK || !strings.Contains(recDis.Body.String(), `"status":"disabled"`) {
		t.Fatalf("disable bob = %d %s", recDis.Code, recDis.Body.String())
	}
	if recEn := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/bob/enable", "", adminCookies, adminCSRFHeaders(false)); recEn.Code != http.StatusOK || !strings.Contains(recEn.Body.String(), `"status":"active"`) {
		t.Fatalf("enable bob = %d %s", recEn.Code, recEn.Body.String())
	}

	// Grants: trim PluginID, invalid plugin ID 400 on revoke, Add -> List -> Revoke.
	if recBadGrant := doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/grants/BAD_ID/bob", "", adminCookies, adminCSRFHeaders(false)); recBadGrant.Code != http.StatusBadRequest {
		t.Fatalf("revoke bad plugin ID = %d, want 400", recBadGrant.Code)
	}
	recAddG := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/grants", `{"pluginId":" plug-a ","username":"Bob","note":"beta"}`, adminCookies, adminCSRFHeaders(true))
	if recAddG.Code != http.StatusCreated || !strings.Contains(recAddG.Body.String(), `"pluginId":"plug-a"`) || !strings.Contains(recAddG.Body.String(), `"username":"bob"`) {
		t.Fatalf("POST /admin/api/grants = %d %s", recAddG.Code, recAddG.Body.String())
	}
	if recListG := doAdminReq(t, h.handler, http.MethodGet, "/admin/api/grants?user=bob&plugin=plug-a", "", adminCookies, nil); recListG.Code != http.StatusOK || !strings.Contains(recListG.Body.String(), `"plug-a"`) {
		t.Fatalf("GET /admin/api/grants = %d %s", recListG.Code, recListG.Body.String())
	}
	if recRevG := doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/grants/plug-a/bob", "", adminCookies, adminCSRFHeaders(false)); recRevG.Code != http.StatusOK || !strings.Contains(recRevG.Body.String(), `"enqueued":true`) {
		t.Fatalf("DELETE /admin/api/grants = %d %s", recRevG.Code, recRevG.Body.String())
	}

	// Plugins & Status & Reload + 422 rollback on malformed plugins.json.
	if recPl := doAdminReq(t, h.handler, http.MethodGet, "/admin/api/plugins", "", adminCookies, nil); recPl.Code != http.StatusOK || !strings.Contains(recPl.Body.String(), `"plug-a"`) {
		t.Fatalf("GET /admin/api/plugins = %d %s", recPl.Code, recPl.Body.String())
	}
	if recSt := doAdminReq(t, h.handler, http.MethodGet, "/admin/api/plugins/status", "", adminCookies, nil); recSt.Code != http.StatusOK || !strings.Contains(recSt.Body.String(), `"allHealthy":true`) {
		t.Fatalf("GET /admin/api/plugins/status = %d %s", recSt.Code, recSt.Body.String())
	}
	h.mu.Lock()
	h.reloadErr = apperr.InvalidInput("invalid_plugins_config", "bad plugins.json").WithStatus(http.StatusUnprocessableEntity)
	h.mu.Unlock()
	if recBadRel := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, adminCSRFHeaders(false)); recBadRel.Code != http.StatusUnprocessableEntity {
		t.Fatalf("malformed refresh = %d %s, want 422", recBadRel.Code, recBadRel.Body.String())
	}
	h.mu.Lock()
	h.reloadErr = nil
	h.mu.Unlock()
	if recGoodRel := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/plugins/status/refresh", "", adminCookies, adminCSRFHeaders(false)); recGoodRel.Code != http.StatusOK || !strings.Contains(recGoodRel.Body.String(), `"0.3.0"`) {
		t.Fatalf("POST /admin/api/plugins/status/refresh = %d %s", recGoodRel.Code, recGoodRel.Body.String())
	}

	// Cleanup Outbox list & flush, Delete bob (advance test clock so 10-burst mutation bucket refills cleanly).
	*h.clockNow = h.clockNow.Add(time.Minute)
	if recDelBob := doAdminReq(t, h.handler, http.MethodDelete, "/admin/api/users/bob", "", adminCookies, adminCSRFHeaders(false)); recDelBob.Code != http.StatusOK {
		t.Fatalf("DELETE /admin/api/users/bob = %d %s", recDelBob.Code, recDelBob.Body.String())
	}
	if recCL := doAdminReq(t, h.handler, http.MethodGet, "/admin/api/cleanup", "", adminCookies, nil); recCL.Code != http.StatusOK || !strings.Contains(recCL.Body.String(), `"jobs":[]`) {
		t.Fatalf("GET /admin/api/cleanup = %d %s", recCL.Code, recCL.Body.String())
	}
	if recCF := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/cleanup/flush", "", adminCookies, adminCSRFHeaders(false)); recCF.Code != http.StatusOK || !strings.Contains(recCF.Body.String(), `"claimed":0`) {
		t.Fatalf("POST /admin/api/cleanup/flush = %d %s", recCF.Code, recCF.Body.String())
	}

	// Set and clear email address via admin API.
	recEmail := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/set-email",
		`{"email":"Root@Example.com"}`, adminCookies, adminCSRFHeaders(true))
	if recEmail.Code != http.StatusOK || !strings.Contains(recEmail.Body.String(), `"email":"root@example.com"`) {
		t.Fatalf("set-email = %d %s", recEmail.Code, recEmail.Body.String())
	}
	recClear := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/set-email",
		`{"email":""}`, adminCookies, adminCSRFHeaders(true))
	if recClear.Code != http.StatusOK || strings.Contains(recClear.Body.String(), `"email":`) {
		t.Fatalf("clear email = %d %s", recClear.Code, recClear.Body.String())
	}

	// Self-ResetPassword clears slid Set-Cookie header so only one expired cookie is returned + sessionCleared=true.
	*h.clockNow = h.clockNow.Add(48 * time.Hour)
	recSelfReset := doAdminReq(t, h.handler, http.MethodPost, "/admin/api/users/rootadmin/reset-password",
		`{"password":"another strong passphrase"}`, adminCookies, adminCSRFHeaders(true))
	if recSelfReset.Code != http.StatusOK || !strings.Contains(recSelfReset.Body.String(), `"sessionCleared":true`) {
		t.Fatalf("self reset-password = %d %s", recSelfReset.Code, recSelfReset.Body.String())
	}
	setCookies := recSelfReset.Result().Cookies()
	if len(setCookies) != 1 || setCookies[0].MaxAge != -1 {
		t.Fatalf("expected exactly one expired Set-Cookie on self-reset, got %+v", setCookies)
	}

	// Actor attribution logged on admin mutations.
	if !strings.Contains(h.logBuf.String(), `"actorUsername":"rootadmin"`) || !strings.Contains(h.logBuf.String(), `"via":"http_admin"`) {
		t.Fatalf("expected actor audit metadata in logs: %s", h.logBuf.String())
	}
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
