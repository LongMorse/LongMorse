package pluginproxy_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
)

func buildManifestJSON(id, workerPath, workerHash string, minSchema int, requiresAuth bool) []byte {
	m := map[string]any{
		"apiVersion":                   1,
		"id":                           id,
		"version":                      "0.1.0",
		"displayName":                  "Test Plugin",
		"minCoreDocumentSchemaVersion": minSchema,
		"maxCoreDocumentSchemaVersion": 1,
		"requiresAuthenticatedUser":    requiresAuth,
		"capabilities": map[string]any{
			"browse":          true,
			"search":          true,
			"localExtensions": []string{".txt"},
			"userCleanup":     false,
		},
	}
	if workerPath != "" {
		m["clientPlugin"] = map[string]any{
			"entry":  workerPath,
			"sha256": workerHash,
			"assets": []string{workerPath},
		}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return raw
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func mustLoadAtomicString(t *testing.T, v *atomic.Value) string {
	t.Helper()
	s, ok := v.Load().(string)
	if !ok {
		t.Fatalf("expected string in atomic.Value")
	}
	return s
}

func mustWriteTestResp(t *testing.T, w http.ResponseWriter, b []byte) {
	t.Helper()
	if _, err := w.Write(b); err != nil {
		t.Errorf("write test response: %v", err)
	}
}

func TestManifestCacheETagCompatibilityAndRewrite(t *testing.T) {
	ctx := context.Background()
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	var logBuf bytes.Buffer
	logger := obs.NewLogger(&logBuf)

	var manifestHits atomic.Int32
	var manifestID atomic.Value
	manifestID.Store("sample-text")
	workerHash := sha256Hex("console.log('worker v1');")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/manifest" {
			http.NotFound(w, r)
			return
		}
		manifestHits.Add(1)
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Content-Type", "application/json")
		id := mustLoadAtomicString(t, &manifestID)
		mustWriteTestResp(t, w, buildManifestJSON(id, "/v1/client/worker.v1.js", workerHash, 1, false))
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	cache := pluginproxy.NewManifestCache(validator, logger).WithClock(func() time.Time { return now })
	cfg := config.PluginConfig{ID: "sample-text", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}

	st := cache.Get(ctx, cfg)
	if st.Status != pluginproxy.StatusReady || st.BundleHash != workerHash[:16] {
		t.Fatalf("unexpected manifest state: %+v", st)
	}

	// Second Get within TTL uses cache without network hit.
	_ = cache.Get(ctx, cfg)
	if manifestHits.Load() != 1 {
		t.Fatalf("expected 1 manifest hit within TTL, got %d", manifestHits.Load())
	}

	// After TTL, Refresh/Get sends If-None-Match and handles 304.
	now = now.Add(config.ManifestReadyTTL + time.Second)
	st2 := cache.Get(ctx, cfg)
	if st2.Status != pluginproxy.StatusReady || manifestHits.Load() != 2 {
		t.Fatalf("expected 304 refresh hit=2, got status=%s hits=%d", st2.Status, manifestHits.Load())
	}

	rewritten := pluginproxy.RewriteClientPlugin("sample-text", st2.Manifest.ClientPlugin)
	wantEntry := "/plugins/sample-text/client/" + workerHash[:16] + "/worker.v1.js"
	if rewritten == nil || rewritten.Entry != wantEntry {
		t.Fatalf("RewriteClientPlugin = %+v, want entry %q", rewritten, wantEntry)
	}

	// Mismatched manifest.id vs plugins.json.id -> StatusIncompatible.
	manifestID.Store("different-id")
	cache.InvalidateAll()
	stBad := cache.Get(ctx, cfg)
	if stBad.Status != pluginproxy.StatusIncompatible {
		t.Fatalf("expected StatusIncompatible when manifest.id != cfg.id, got %+v", stBad)
	}
}

func assertBrowseRequestHeaders(t *testing.T, r *http.Request) {
	t.Helper()
	if r.Header.Get("X-LongMorse-Evil") != "" {
		t.Fatalf("inbound X-LongMorse-* header not stripped")
	}
	if r.Header.Get("X-LongMorse-User-Id") != "u-1" || r.Header.Get("X-LongMorse-Role") != "user" {
		t.Fatalf("unexpected injected identity headers: uid=%q role=%q",
			r.Header.Get("X-LongMorse-User-Id"), r.Header.Get("X-LongMorse-Role"))
	}
	if r.Header.Get("X-LongMorse-Language") != "es-MX" {
		t.Fatalf("expected X-LongMorse-Language=es-MX, got %q", r.Header.Get("X-LongMorse-Language"))
	}
	if r.URL.Query().Get("sample-text.edition") != "classic" {
		t.Fatalf("expected content-variant query param forwarded, got %q", r.URL.RawQuery)
	}
}

func newProxyBehaviorTestServer(t *testing.T, currentHash, currentWorker *atomic.Value) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			h := mustLoadAtomicString(t, currentHash)
			wp := mustLoadAtomicString(t, currentWorker)
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, buildManifestJSON("sample-text", "/v1/client/"+wp, h, 1, false))
		case "/v1/browse":
			assertBrowseRequestHeaders(t, r)
			http.SetCookie(w, &http.Cookie{Name: "evil", Value: "1"})
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, []byte(`{"nodes":[]}`))
		case "/v1/search":
			w.Header().Set("Location", "http://169.254.169.254/latest")
			w.WriteHeader(http.StatusFound)
		case "/v1/content/book/part-1/ch-2":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			mustWriteTestResp(t, w, []byte("chapter body"))
		case "/v1/client/worker.v1.js":
			if mustLoadAtomicString(t, currentWorker) != "worker.v1.js" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			mustWriteTestResp(t, w, []byte("export default 1;"))
		case "/v1/client/badmime.js":
			w.Header().Set("Content-Type", "text/html")
			mustWriteTestResp(t, w, []byte("<script>alert(1)</script>"))
		default:
			http.NotFound(w, r)
		}
	}))
}

func assertProxyBrowseSearchContent(t *testing.T, proxy *pluginproxy.Proxy, cfg config.PluginConfig, user authz.Principal) *http.Request {
	t.Helper()
	// Browse: header stripping/injection, Accept-Language fallback, content-variant query param, Set-Cookie strip.
	reqBrowse := httptest.NewRequest(http.MethodGet, "/plugins/sample-text/api/browse?sample-text.edition=classic", nil)
	reqBrowse.Header.Set("X-LongMorse-Evil", "spoof")
	reqBrowse.Header.Set("X-LongMorse-User-Id", "spoof-uid")
	reqBrowse.Header.Set("Accept-Language", "es-MX, en;q=0.8")
	recBrowse := httptest.NewRecorder()
	if err := proxy.ProxyBrowse(recBrowse, reqBrowse, cfg, user, "req-b"); err != nil {
		t.Fatalf("ProxyBrowse: %v", err)
	}
	if recBrowse.Code != http.StatusOK || recBrowse.Header().Get("Set-Cookie") != "" {
		t.Fatalf("unexpected browse status=%d set-cookie=%q", recBrowse.Code, recBrowse.Header().Get("Set-Cookie"))
	}

	// Search returning 3xx redirect must fail with 502 ErrUpstreamBadGateway.
	reqSearch := httptest.NewRequest(http.MethodGet, "/plugins/sample-text/api/search?q=test", nil)
	if err := proxy.ProxySearch(httptest.NewRecorder(), reqSearch, cfg, user, "req-s"); !errors.Is(err, apperr.ErrUpstreamBadGateway) {
		t.Fatalf("expected ErrUpstreamBadGateway on 3xx redirect, got %v", err)
	}

	// Catch-all multi-segment unitId and invalid traversal rejection.
	reqContent := httptest.NewRequest(http.MethodGet, "/plugins/sample-text/api/content/book/part-1/ch-2", nil)
	recContent := httptest.NewRecorder()
	if err := proxy.ProxyContent(recContent, reqContent, cfg, user, "req-c", "book/part-1/ch-2"); err != nil {
		t.Fatalf("ProxyContent: %v", err)
	}
	if recContent.Body.String() != "chapter body" {
		t.Fatalf("unexpected content body: %q", recContent.Body.String())
	}
	if err := proxy.ProxyContent(httptest.NewRecorder(), reqContent, cfg, user, "req-bad", "book/../secret"); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for .. in unitId, got %v", err)
	}
	return reqBrowse
}

func assertProxyClientAssetsAnd410(t *testing.T, proxy *pluginproxy.Proxy, cfg config.PluginConfig, user authz.Principal, hashV1, hashV2 string, currentHash, currentWorker *atomic.Value) {
	t.Helper()
	// Client asset: valid hash returns JS + Worker CSP + immutable cache + nosniff.
	reqAsset := httptest.NewRequest(http.MethodGet, "/plugins/sample-text/client/"+hashV1[:16]+"/worker.v1.js", nil)
	recAsset := httptest.NewRecorder()
	if err := proxy.ProxyClientAsset(recAsset, reqAsset, cfg, user, "req-a1", hashV1[:16], "worker.v1.js"); err != nil {
		t.Fatalf("ProxyClientAsset v1: %v", err)
	}
	if csp := recAsset.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "connect-src 'none'") || !strings.Contains(csp, "'wasm-unsafe-eval'") {
		t.Fatalf("unexpected Worker CSP: %q", csp)
	}
	if recAsset.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}

	// Client asset with wrong MIME returns 502.
	if err := proxy.ProxyClientAsset(httptest.NewRecorder(), reqAsset, cfg, user, "req-mime", hashV1[:16], "badmime.js"); !errors.Is(err, apperr.ErrUpstreamBadGateway) {
		t.Fatalf("expected ErrUpstreamBadGateway for text/html worker asset, got %v", err)
	}

	// Simulate plugin upgrade: upstream returns 404 on old worker.v1.js while manifest hash moved to hashV2 -> 410 Gone!
	currentHash.Store(hashV2)
	currentWorker.Store("worker.v2.js")
	if err := proxy.ProxyClientAsset(httptest.NewRecorder(), reqAsset, cfg, user, "req-410", hashV1[:16], "worker.v1.js"); !errors.Is(err, apperr.ErrGone) {
		t.Fatalf("expected 410 ErrGone after upstream upgrade, got %v", err)
	}
	// Hash mismatch directly against cached manifest also returns 410 Gone.
	if err := proxy.ProxyClientAsset(httptest.NewRecorder(), reqAsset, cfg, user, "req-410-2", hashV1[:16], "worker.v2.js"); !errors.Is(err, apperr.ErrGone) {
		t.Fatalf("expected 410 ErrGone on hash mismatch, got %v", err)
	}
}

func assertProxyLanguageDownIncompatAndPaths(t *testing.T, proxy *pluginproxy.Proxy, reqBrowse *http.Request, user authz.Principal) {
	t.Helper()
	// Explicit X-LongMorse-Language header and WASM asset MIME check.
	reqLang := httptest.NewRequest(http.MethodGet, "/", nil)
	reqLang.Header.Set("X-LongMorse-Language", "fr-CA")
	if got := pluginproxy.ResolveLanguage(reqLang); got != "fr-CA" {
		t.Fatalf("ResolveLanguage = %q, want fr-CA", got)
	}
	reqBadLang := httptest.NewRequest(http.MethodGet, "/", nil)
	reqBadLang.Header.Set("X-LongMorse-Language", "not_valid!")
	if got := pluginproxy.ResolveLanguage(reqBadLang); got != "en" {
		t.Fatalf("ResolveLanguage invalid fallback = %q, want en", got)
	}

	// Unreachable plugin caches StatusUnavailable under negative TTL and rejects proxy calls with 503.
	downCfg := config.PluginConfig{ID: "down-src", Endpoint: "http://127.0.0.1:1", Visibility: config.VisibilityPublic, Enabled: true}
	if err := proxy.ProxyBrowse(httptest.NewRecorder(), reqBrowse, downCfg, user, "req-down"); !errors.Is(err, apperr.ErrUpstreamUnavailable) {
		t.Fatalf("expected ErrUpstreamUnavailable for down plugin, got %v", err)
	}
	proxy.InvalidateConnections()

	// Incompatible plugin checks: requiresAuthenticatedUser on public visibility and unsupported doc schema.
	incompatSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mustWriteTestResp(t, w, buildManifestJSON("incompat-src", "", "", 2, true))
	}))
	defer incompatSrv.Close()
	incompatCfg := config.PluginConfig{ID: "incompat-src", Endpoint: incompatSrv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	if err := proxy.ProxyBrowse(httptest.NewRecorder(), reqBrowse, incompatCfg, user, "req-inc"); !errors.Is(err, apperr.ErrUpstreamBadGateway) {
		t.Fatalf("expected ErrUpstreamBadGateway for incompatible plugin, got %v", err)
	}

	// Path segment rejections.
	for _, badPath := range []string{"", "/leading", "trailing/", "a//b", "a\\b", "a?b", "a#b", "a\x00b"} {
		if err := pluginproxy.ValidateRelativePathSegment(badPath); !errors.Is(err, apperr.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for path %q, got %v", badPath, err)
		}
	}
}

func TestProxyHeadersRedirectsCatchAllAnd410Recovery(t *testing.T) {
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})

	hashV1 := sha256Hex("worker-v1")
	hashV2 := sha256Hex("worker-v2")
	var currentHash atomic.Value
	currentHash.Store(hashV1)
	var currentWorker atomic.Value
	currentWorker.Store("worker.v1.js")

	srv := newProxyBehaviorTestServer(t, &currentHash, &currentWorker)
	defer srv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(cache)
	cfg := config.PluginConfig{ID: "sample-text", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	user := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}

	reqBrowse := assertProxyBrowseSearchContent(t, proxy, cfg, user)
	assertProxyClientAssetsAnd410(t, proxy, cfg, user, hashV1, hashV2, &currentHash, &currentWorker)
	assertProxyLanguageDownIncompatAndPaths(t, proxy, reqBrowse, user)
}

func TestProxyForwardsUserAgentAndRetryAfter(t *testing.T) {
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})

	var lastUA atomic.Value
	lastUA.Store("unset")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, buildManifestJSON("ua-src", "", "", 1, false))
		case "/v1/content/unit-ok":
			lastUA.Store(r.Header.Get("User-Agent"))
			w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
			mustWriteTestResp(t, w, []byte(`{"ok":true}`))
		case "/v1/content/unit-429":
			lastUA.Store(r.Header.Get("User-Agent"))
			http.SetCookie(w, &http.Cookie{Name: "bad", Value: "1"})
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "42")
			w.WriteHeader(http.StatusTooManyRequests)
			mustWriteTestResp(t, w, []byte(`{"error":{"code":"rate_limited","message":"slow down"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(cache)
	cfg := config.PluginConfig{ID: "ua-src", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	user := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}

	// 1. Browser User-Agent is forwarded verbatim.
	reqWithUA := httptest.NewRequest(http.MethodGet, "/plugins/ua-src/api/content/unit-ok", nil)
	reqWithUA.Header.Set("User-Agent", "Mozilla/5.0 TestBrowser")
	recWithUA := httptest.NewRecorder()
	if err := proxy.ProxyContent(recWithUA, reqWithUA, cfg, user, "req-ua1", "unit-ok"); err != nil {
		t.Fatalf("ProxyContent with UA: %v", err)
	}
	if got := mustLoadAtomicString(t, &lastUA); got != "Mozilla/5.0 TestBrowser" {
		t.Fatalf("upstream User-Agent = %q, want Mozilla/5.0 TestBrowser", got)
	}

	// 2. Omitted inbound User-Agent must NOT send Go-http-client/1.1.
	reqNoUA := httptest.NewRequest(http.MethodGet, "/plugins/ua-src/api/content/unit-429", nil)
	recNoUA := httptest.NewRecorder()
	if err := proxy.ProxyContent(recNoUA, reqNoUA, cfg, user, "req-ua2", "unit-429"); err != nil {
		t.Fatalf("ProxyContent 429: %v", err)
	}
	if got := mustLoadAtomicString(t, &lastUA); got != "" {
		t.Fatalf("upstream User-Agent when omitted = %q, want empty string", got)
	}
	if recNoUA.Code != http.StatusTooManyRequests || recNoUA.Header().Get("Retry-After") != "42" || recNoUA.Header().Get("Set-Cookie") != "" {
		t.Fatalf("unexpected 429 response headers: code=%d retry-after=%q set-cookie=%q",
			recNoUA.Code, recNoUA.Header().Get("Retry-After"), recNoUA.Header().Get("Set-Cookie"))
	}
}

func TestProxyOutlineFlows(t *testing.T) {
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})

	var seenPath atomic.Value
	var seenQuery atomic.Value
	var seenLang atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath.Store(r.URL.Path)
		seenQuery.Store(r.URL.RawQuery)
		seenLang.Store(r.Header.Get("X-LongMorse-Language"))
		switch r.URL.Path {
		case "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, buildManifestJSON("outline-src", "", "", 1, false))
		case "/v1/outline/ed-a", "/v1/outline/canon/ed-a":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, []byte(`{"workId":"ed-a","workTitle":"Edition A","nodes":[{"nodeId":"ed-a/u1","kind":"unit","title":"Ch 1","unitId":"ed-a/u1"}]}`))
		case "/v1/outline/too-big":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			mustWriteTestResp(t, w, bytes.Repeat([]byte("a"), config.ProxyMetadataMaxBytes+10))
		default:
			w.WriteHeader(http.StatusNotFound)
			mustWriteTestResp(t, w, []byte(`{"error":{"code":"not_found","message":"unknown workRef"}}`))
		}
	}))
	defer srv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(cache)
	cfg := config.PluginConfig{ID: "outline-src", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	user := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}

	// Single-segment workRef + query forwarding + X-LongMorse-Language.
	reqSingle := httptest.NewRequest(http.MethodGet, "/plugins/outline-src/api/outline/ed-a?outline-src.edition=ed-a", nil)
	reqSingle.Header.Set("X-LongMorse-Language", "es-MX")
	recSingle := httptest.NewRecorder()
	if err := proxy.ProxyOutline(recSingle, reqSingle, cfg, user, "req-o1", "ed-a"); err != nil {
		t.Fatalf("ProxyOutline single: %v", err)
	}
	if recSingle.Code != http.StatusOK || mustLoadAtomicString(t, &seenPath) != "/v1/outline/ed-a" ||
		mustLoadAtomicString(t, &seenQuery) != "outline-src.edition=ed-a" ||
		mustLoadAtomicString(t, &seenLang) != "es-MX" {
		t.Fatalf("unexpected single outline result: code=%d path=%q query=%q lang=%q",
			recSingle.Code, mustLoadAtomicString(t, &seenPath), mustLoadAtomicString(t, &seenQuery), mustLoadAtomicString(t, &seenLang))
	}

	// Multi-segment workRef.
	reqMulti := httptest.NewRequest(http.MethodGet, "/plugins/outline-src/api/outline/canon/ed-a", nil)
	recMulti := httptest.NewRecorder()
	if err := proxy.ProxyOutline(recMulti, reqMulti, cfg, user, "req-o2", "canon/ed-a"); err != nil {
		t.Fatalf("ProxyOutline multi: %v", err)
	}
	if recMulti.Code != http.StatusOK || mustLoadAtomicString(t, &seenPath) != "/v1/outline/canon/ed-a" {
		t.Fatalf("unexpected multi outline result: code=%d path=%q", recMulti.Code, mustLoadAtomicString(t, &seenPath))
	}

	// Invalid traversal rejected with ErrInvalidInput (400).
	if err := proxy.ProxyOutline(httptest.NewRecorder(), reqSingle, cfg, user, "req-obad", "../secret"); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal workRef, got %v", err)
	}

	// Exceeding ProxyMetadataMaxBytes rejected with ErrUpstreamBadGateway (502).
	reqBig := httptest.NewRequest(http.MethodGet, "/plugins/outline-src/api/outline/too-big", nil)
	if err := proxy.ProxyOutline(httptest.NewRecorder(), reqBig, cfg, user, "req-obig", "too-big"); !errors.Is(err, apperr.ErrUpstreamBadGateway) {
		t.Fatalf("expected ErrUpstreamBadGateway for >2MB outline response, got %v", err)
	}
}

type capturedCC struct {
	vals []string
}

func newCacheControlTestServer(t *testing.T, workerBody, workerHash string, lastCC *atomic.Value) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, buildManifestJSON("cc-src", "/v1/client/worker.js", workerHash, 1, false))
		case "/v1/browse", "/v1/search":
			lastCC.Store(capturedCC{vals: append([]string(nil), r.Header.Values("Cache-Control")...)})
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, []byte(`{"items":[]}`))
		case "/v1/outline/work-1":
			lastCC.Store(capturedCC{vals: append([]string(nil), r.Header.Values("Cache-Control")...)})
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, []byte(`{"workId":"work-1","workTitle":"Work 1","nodes":[]}`))
		case "/v1/content/unit-1":
			lastCC.Store(capturedCC{vals: append([]string(nil), r.Header.Values("Cache-Control")...)})
			w.Header().Set("Content-Type", "application/vnd.longmorse.doc+json")
			mustWriteTestResp(t, w, []byte(`{"ok":true}`))
		case "/v1/client/worker.js":
			lastCC.Store(capturedCC{vals: append([]string(nil), r.Header.Values("Cache-Control")...)})
			w.Header().Set("Content-Type", "application/javascript")
			mustWriteTestResp(t, w, []byte(workerBody))
		default:
			http.NotFound(w, r)
		}
	}))
}

func assertCapturedCacheControl(t *testing.T, lastCC *atomic.Value, want []string) {
	t.Helper()
	got, ok := lastCC.Load().(capturedCC)
	if !ok {
		t.Fatalf("missing captured Cache-Control")
	}
	if len(got.vals) != len(want) {
		t.Fatalf("upstream Cache-Control = %q, want %q", got.vals, want)
	}
	for i := range want {
		if got.vals[i] != want[i] {
			t.Fatalf("upstream Cache-Control[%d] = %q, want %q", i, got.vals[i], want[i])
		}
	}
}

func assertCacheControlRoutes(t *testing.T, proxy *pluginproxy.Proxy, cfg config.PluginConfig, user authz.Principal, lastCC *atomic.Value) {
	t.Helper()
	// 1. All /plugins/{id}/api/* routes forward canonical Cache-Control: no-cache.
	routes := []struct {
		name string
		call func(r *http.Request) error
		path string
	}{
		{name: "browse", path: "/plugins/cc-src/api/browse", call: func(r *http.Request) error {
			return proxy.ProxyBrowse(httptest.NewRecorder(), r, cfg, user, "req-cc-b")
		}},
		{name: "search", path: "/plugins/cc-src/api/search?q=test", call: func(r *http.Request) error {
			return proxy.ProxySearch(httptest.NewRecorder(), r, cfg, user, "req-cc-s")
		}},
		{name: "outline", path: "/plugins/cc-src/api/outline/work-1", call: func(r *http.Request) error {
			return proxy.ProxyOutline(httptest.NewRecorder(), r, cfg, user, "req-cc-o", "work-1")
		}},
		{name: "content", path: "/plugins/cc-src/api/content/unit-1", call: func(r *http.Request) error {
			return proxy.ProxyContent(httptest.NewRecorder(), r, cfg, user, "req-cc-c", "unit-1")
		}},
	}
	for _, rt := range routes {
		t.Run("route_"+rt.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, rt.path, nil)
			req.Header.Set("Cache-Control", "no-cache")
			if err := rt.call(req); err != nil {
				t.Fatalf("proxy %s: %v", rt.name, err)
			}
			assertCapturedCacheControl(t, lastCC, []string{"no-cache"})
		})
	}
}

func assertCacheControlHeaderCases(t *testing.T, proxy *pluginproxy.Proxy, cfg config.PluginConfig, user authz.Principal, lastCC *atomic.Value) {
	t.Helper()
	// 2. Directive matching on /plugins/{id}/api/browse: whitelisted exact directive vs rejected tokens.
	cases := []struct {
		name    string
		headers []string
		want    []string
	}{
		{name: "exact_mixed_case", headers: []string{"NO-CACHE"}, want: []string{"no-cache"}},
		{name: "multi_directive", headers: []string{"max-age=0, no-cache, no-store"}, want: []string{"no-cache"}},
		{name: "multi_header", headers: []string{"max-age=0", " no-cache "}, want: []string{"no-cache"}},
		{name: "quoted_escape_before_nocache", headers: []string{`foo="a\\", no-cache`}, want: []string{"no-cache"}},
		{name: "omitted", headers: nil, want: nil},
		{name: "no_store_rejected", headers: []string{"no-store"}, want: nil},
		{name: "max_age_zero_rejected", headers: []string{"max-age=0"}, want: nil},
		{name: "public_rejected", headers: []string{"public"}, want: nil},
		{name: "field_qualified_nocache_rejected", headers: []string{`no-cache="Set-Cookie"`}, want: nil},
		{name: "parameterized_nocache_rejected", headers: []string{"no-cache=1"}, want: nil},
		{name: "quoted_smuggled_nocache_rejected", headers: []string{`foo="a, no-cache, b"`}, want: nil},
		{name: "escaped_quote_smuggled_rejected", headers: []string{`foo="a\"b, no-cache"`}, want: nil},
	}
	for _, tc := range cases {
		t.Run("header_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/plugins/cc-src/api/browse", nil)
			for _, v := range tc.headers {
				req.Header.Add("Cache-Control", v)
			}
			if err := proxy.ProxyBrowse(httptest.NewRecorder(), req, cfg, user, "req-cc-hdr"); err != nil {
				t.Fatalf("ProxyBrowse: %v", err)
			}
			assertCapturedCacheControl(t, lastCC, tc.want)
		})
	}
}

func TestProxyCacheControlNoCacheForwarding(t *testing.T) {
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})

	workerBody := "console.log('worker');"
	workerHash := sha256Hex(workerBody)
	var lastCC atomic.Value
	srv := newCacheControlTestServer(t, workerBody, workerHash, &lastCC)
	defer srv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(cache)
	cfg := config.PluginConfig{ID: "cc-src", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	user := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}

	assertCacheControlRoutes(t, proxy, cfg, user, &lastCC)
	assertCacheControlHeaderCases(t, proxy, cfg, user, &lastCC)

	// 3. ProxyClientAsset must NOT forward Cache-Control: no-cache.
	reqAsset := httptest.NewRequest(http.MethodGet, "/plugins/cc-src/client/"+workerHash[:16]+"/worker.js", nil)
	reqAsset.Header.Set("Cache-Control", "no-cache")
	recAsset := httptest.NewRecorder()
	if err := proxy.ProxyClientAsset(recAsset, reqAsset, cfg, user, "req-cc-asset", workerHash[:16], "worker.js"); err != nil {
		t.Fatalf("ProxyClientAsset: %v", err)
	}
	if recAsset.Code != http.StatusOK {
		t.Fatalf("ProxyClientAsset status = %d, want 200", recAsset.Code)
	}
	assertCapturedCacheControl(t, &lastCC, nil)
}

func TestManifestCacheEpochIsolationAndCallerCancel(t *testing.T) {
	ctx := context.Background()
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})
	workerHash := sha256Hex("console.log('epoch');")

	blockOld := make(chan struct{})
	oldStarted := make(chan struct{})
	oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/manifest" {
			http.NotFound(w, r)
			return
		}
		select {
		case <-oldStarted:
		default:
			close(oldStarted)
		}
		<-blockOld
		w.Header().Set("Content-Type", "application/json")
		mustWriteTestResp(t, w, buildManifestJSON("ep-src", "/v1/client/old.js", workerHash, 1, false))
	}))
	defer oldSrv.Close()

	newSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/manifest" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		mustWriteTestResp(t, w, buildManifestJSON("ep-src", "/v1/client/new.js", workerHash, 1, false))
	}))
	defer newSrv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	oldCfg := config.PluginConfig{ID: "ep-src", Endpoint: oldSrv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	newCfg := config.PluginConfig{ID: "ep-src", Endpoint: newSrv.URL, Visibility: config.VisibilityPublic, Enabled: true}

	// Start slow pre-reload probe from a caller that disconnects early.
	cancelCtx, cancel := context.WithCancel(ctx)
	oldErrCh := make(chan pluginproxy.ManifestState, 1)
	go func() {
		oldErrCh <- cache.Get(cancelCtx, oldCfg)
	}()
	<-oldStarted
	cancel()

	canceledState := <-oldErrCh
	if canceledState.Status != pluginproxy.StatusUnavailable {
		t.Fatalf("disconnected caller got %+v, want unavailable", canceledState)
	}

	// Reload while old background probe is still blocked -> new Get must NOT coalesce onto old probe.
	cache.InvalidateAll()
	newState := cache.Get(ctx, newCfg)
	if newState.Status != pluginproxy.StatusReady || newState.Manifest == nil || newState.Manifest.ClientPlugin == nil || newState.Manifest.ClientPlugin.Entry != "/v1/client/new.js" {
		close(blockOld)
		t.Fatalf("expected fresh manifest from newCfg, got %+v", newState)
	}

	// Finish old probe; stale write must be ignored because epoch changed.
	close(blockOld)
	time.Sleep(30 * time.Millisecond)
	cached, ok := cache.CachedSnapshot("ep-src")
	if !ok || cached.Manifest == nil || cached.Manifest.ClientPlugin.Entry != "/v1/client/new.js" {
		t.Fatalf("expected post-reload cache entry preserved, got ok=%v %+v", ok, cached)
	}
}

func newScopedSearchTestServer(t *testing.T, mode, gotRawQuery *atomic.Value) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/manifest":
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, buildManifestJSON("epub", "", "", 1, false))
		case "/v1/browse":
			http.SetCookie(w, &http.Cookie{Name: "ignored", Value: "1"})
			w.Header().Set("Content-Type", "application/json")
			switch mustLoadAtomicString(t, mode) {
			case "expired":
				w.WriteHeader(http.StatusGone)
				mustWriteTestResp(t, w, []byte(`{"error":{"code":"browse_token_expired","message":"This view expired."}}`))
			case "throttled":
				w.Header().Set("Retry-After", "45")
				w.WriteHeader(http.StatusTooManyRequests)
				mustWriteTestResp(t, w, []byte(`{"error":{"code":"rate_limited","message":"Too many requests."}}`))
			case "unavailable":
				w.Header().Set("Retry-After", "5")
				w.WriteHeader(http.StatusServiceUnavailable)
				mustWriteTestResp(t, w, []byte(`{"error":{"code":"upstream_unavailable","message":"Warming catalog."}}`))
			default:
				mustWriteTestResp(t, w, []byte(`{"nodes":[]}`))
			}
		case "/v1/search":
			gotRawQuery.Store(r.URL.RawQuery)
			w.Header().Set("Content-Type", "application/json")
			mustWriteTestResp(t, w, []byte(`{"nodes":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
}

func assertBrowseStatusPropagation(t *testing.T, proxy *pluginproxy.Proxy, cfg config.PluginConfig, user authz.Principal, mode *atomic.Value) {
	t.Helper()
	// 410 browse_token_expired, 429 + Retry-After, and 503 + Retry-After pass through verbatim with Set-Cookie stripped.
	for _, tc := range []struct {
		mode       string
		wantStatus int
		wantRetry  string
		wantBody   string
	}{
		{mode: "expired", wantStatus: http.StatusGone, wantBody: `"browse_token_expired"`},
		{mode: "throttled", wantStatus: http.StatusTooManyRequests, wantRetry: "45", wantBody: `"rate_limited"`},
		{mode: "unavailable", wantStatus: http.StatusServiceUnavailable, wantRetry: "5", wantBody: `"upstream_unavailable"`},
	} {
		mode.Store(tc.mode)
		reqBrowse := httptest.NewRequest(http.MethodGet, "/plugins/epub/api/browse?node=n/opds-main/abc123", nil)
		recBrowse := httptest.NewRecorder()
		if err := proxy.ProxyBrowse(recBrowse, reqBrowse, cfg, user, "req-"+tc.mode); err != nil {
			t.Fatalf("ProxyBrowse(%s) unexpected error: %v", tc.mode, err)
		}
		if recBrowse.Code != tc.wantStatus {
			t.Fatalf("ProxyBrowse(%s) status = %d, want %d", tc.mode, recBrowse.Code, tc.wantStatus)
		}
		if recBrowse.Header().Get("Set-Cookie") != "" {
			t.Fatalf("ProxyBrowse(%s) leaked Set-Cookie header", tc.mode)
		}
		if recBrowse.Header().Get("Retry-After") != tc.wantRetry {
			t.Fatalf("ProxyBrowse(%s) Retry-After = %q, want %q", tc.mode, recBrowse.Header().Get("Retry-After"), tc.wantRetry)
		}
		if !strings.Contains(recBrowse.Body.String(), tc.wantBody) {
			t.Fatalf("ProxyBrowse(%s) body %q missing %s", tc.mode, recBrowse.Body.String(), tc.wantBody)
		}
	}
}

func TestProxySearchScopedParamsAndStatusPropagation(t *testing.T) {
	validator, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	logger := obs.NewLogger(&bytes.Buffer{})
	var mode atomic.Value
	mode.Store("ok")
	var gotRawQuery atomic.Value

	srv := newScopedSearchTestServer(t, &mode, &gotRawQuery)
	defer srv.Close()

	cache := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(cache)
	cfg := config.PluginConfig{ID: "epub", Endpoint: srv.URL, Visibility: config.VisibilityPublic, Enabled: true}
	user := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}

	// Scoped search forwards dot-less scope and field_* params verbatim.
	reqSearch := httptest.NewRequest(http.MethodGet, "/plugins/epub/api/search?scope=opds-main&field_author=Austin&field_title=Pride", nil)
	recSearch := httptest.NewRecorder()
	if err := proxy.ProxySearch(recSearch, reqSearch, cfg, user, "req-scoped"); err != nil {
		t.Fatalf("ProxySearch: %v", err)
	}
	if recSearch.Code != http.StatusOK {
		t.Fatalf("ProxySearch status = %d, want 200", recSearch.Code)
	}
	if got := mustLoadAtomicString(t, &gotRawQuery); got != "scope=opds-main&field_author=Austin&field_title=Pride" {
		t.Fatalf("forwarded search raw query = %q", got)
	}

	assertBrowseStatusPropagation(t, proxy, cfg, user, &mode)
}
