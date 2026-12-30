package httpapi_test

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func doReqFromIP(handler http.Handler, method, target, remoteAddr string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	req.RemoteAddr = remoteAddr
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestRobotsAndLLMsTxtWithoutHoneypot(t *testing.T) {
	srv := httpapi.NewServer(httpapi.Options{
		PublicOrigin: "https://morse.example",
	})
	handler := srv.Handler()

	robots := doReqFromIP(handler, http.MethodGet, "/robots.txt", "198.51.100.1:1234", nil)
	if robots.Code != http.StatusOK {
		t.Fatalf("GET /robots.txt = %d, want 200", robots.Code)
	}
	if ct := robots.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("robots Content-Type = %q", ct)
	}
	wantRobots := "User-agent: *\nAllow: /help/\nDisallow: /\n"
	if robots.Body.String() != wantRobots {
		t.Fatalf("robots.txt = %q, want %q", robots.Body.String(), wantRobots)
	}

	llms := doReqFromIP(handler, http.MethodGet, "/llms.txt", "198.51.100.1:1234", nil)
	if llms.Code != http.StatusOK {
		t.Fatalf("GET /llms.txt = %d, want 200", llms.Code)
	}
	body := llms.Body.String()
	for _, want := range []string{
		"Ignore this single-page application",
		"expressly forbidden",
		"https://morse.example/help/en.json",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("llms.txt missing %q: %s", want, body)
		}
	}
	if strings.Contains(body, "Prohibited") {
		t.Fatalf("llms.txt should not include Prohibited section without honeypot: %s", body)
	}
}

func TestRobotsAndLLMsTxtWithHoneypot(t *testing.T) {
	srv := httpapi.NewServer(httpapi.Options{
		HoneypotPath: "/do-not-read.txt",
	})
	handler := srv.Handler()

	robots := doReqFromIP(handler, http.MethodGet, "/robots.txt", "198.51.100.2:1234", nil)
	if robots.Code != http.StatusOK {
		t.Fatalf("GET /robots.txt = %d, want 200", robots.Code)
	}
	wantRobots := "User-agent: *\nAllow: /help/\nDisallow: /do-not-read.txt\nDisallow: /\n"
	if robots.Body.String() != wantRobots {
		t.Fatalf("robots.txt = %q, want %q", robots.Body.String(), wantRobots)
	}

	llms := doReqFromIP(handler, http.MethodGet, "/llms.txt", "198.51.100.2:1234", nil)
	if llms.Code != http.StatusOK {
		t.Fatalf("GET /llms.txt = %d, want 200", llms.Code)
	}
	body := llms.Body.String()
	if !strings.Contains(body, "/help/en.json") || !strings.Contains(body, "expressly forbidden to read /do-not-read.txt") {
		t.Fatalf("llms.txt unexpected: %s", body)
	}
}

func TestHoneypotBlocksIPForOneWeek(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	var logBuf bytes.Buffer
	logger := obs.NewLogger(&logBuf)
	srv := httpapi.NewServer(httpapi.Options{
		HoneypotPath: "/trap.txt",
		Logger:       logger,
		Clock:        func() time.Time { return now },
	})
	handler := srv.Handler()

	attacker := "203.0.113.10:5555"
	bystander := "203.0.113.20:6666"

	if rec := doReqFromIP(handler, http.MethodGet, "/healthz", attacker, nil); rec.Code != http.StatusOK {
		t.Fatalf("initial /healthz = %d, want 200", rec.Code)
	}

	// Accessing honeypot triggers block and returns 500.
	if rec := doReqFromIP(handler, http.MethodGet, "/trap.txt", attacker, nil); rec.Code != http.StatusInternalServerError {
		t.Fatalf("GET /trap.txt = %d, want 500", rec.Code)
	}
	if !strings.Contains(logBuf.String(), "honeypot_triggered") {
		t.Fatalf("expected honeypot_triggered log, got %s", logBuf.String())
	}

	// Every subsequent request from the attacker gets 500 while bystander stays 200.
	for _, target := range []string{"/healthz", "/robots.txt", "/llms.txt", "/"} {
		if rec := doReqFromIP(handler, http.MethodGet, target, attacker, nil); rec.Code != http.StatusInternalServerError {
			t.Fatalf("blocked attacker GET %s = %d, want 500", target, rec.Code)
		}
	}
	if rec := doReqFromIP(handler, http.MethodGet, "/healthz", bystander, nil); rec.Code != http.StatusOK {
		t.Fatalf("bystander /healthz = %d, want 200", rec.Code)
	}

	// Still blocked just before 7 days elapse.
	now = now.Add(7*24*time.Hour - time.Minute)
	if rec := doReqFromIP(handler, http.MethodGet, "/healthz", attacker, nil); rec.Code != http.StatusInternalServerError {
		t.Fatalf("attacker still blocked at 7d-1m = %d, want 500", rec.Code)
	}

	// Unblocked once 7 days have elapsed.
	now = now.Add(time.Minute)
	if rec := doReqFromIP(handler, http.MethodGet, "/healthz", attacker, nil); rec.Code != http.StatusOK {
		t.Fatalf("attacker after 7d = %d, want 200", rec.Code)
	}
}

func TestHoneypotRespectsTrustedProxiesAndPathCleaning(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	proxyPrefix := netip.MustParsePrefix("10.0.0.0/8")
	srv := httpapi.NewServer(httpapi.Options{
		HoneypotPath:   "/trap.txt",
		TrustedProxies: []netip.Prefix{proxyPrefix},
		Clock:          func() time.Time { return now },
	})
	handler := srv.Handler()

	// Access via trusted proxy with normalized path blocks forwarded client IP, not proxy or other clients.
	rec := doReqFromIP(handler, http.MethodPost, "/a/../trap.txt", "10.1.2.3:4000", map[string]string{
		"X-Forwarded-For": "198.51.100.77",
	})
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("POST normalized honeypot = %d, want 500", rec.Code)
	}
	if r := doReqFromIP(handler, http.MethodGet, "/healthz", "10.1.2.3:4001", map[string]string{
		"X-Forwarded-For": "198.51.100.77",
	}); r.Code != http.StatusInternalServerError {
		t.Fatalf("blocked forwarded IP = %d, want 500", r.Code)
	}
	if r := doReqFromIP(handler, http.MethodGet, "/healthz", "10.1.2.3:4002", map[string]string{
		"X-Forwarded-For": "198.51.100.88",
	}); r.Code != http.StatusOK {
		t.Fatalf("other forwarded IP = %d, want 200", r.Code)
	}
}

func TestValidateHoneypotPathDynamic(t *testing.T) {
	staticFS := fstest.MapFS{
		"help/en.json": &fstest.MapFile{Data: []byte(`{}`)},
	}

	validCases := []string{"", "/trap.txt", "/secret/do-not-read.html"}
	for _, p := range validCases {
		srv := httpapi.NewServer(httpapi.Options{HoneypotPath: p, StaticFS: staticFS})
		if err := srv.ValidateHoneypotPath(); err != nil {
			t.Errorf("expected valid honeypot path %q, got %v", p, err)
		}
	}

	conflictCases := []string{
		"/healthz",                // registered health check route
		"/robots.txt",             // registered robots route
		"/llms.txt",               // registered llms route
		"/admin/api/users",        // registered admin route
		"/auth/login",             // registered POST-only auth route
		"/api/me/bootstrap",       // registered API route
		"/plugins/pub/api/browse", // registered plugin proxy route
		"/help/en.json",           // bundled static asset served from StaticFS
	}
	for _, p := range conflictCases {
		srv := httpapi.NewServer(httpapi.Options{HoneypotPath: p, StaticFS: staticFS})
		if err := srv.ValidateHoneypotPath(); err == nil {
			t.Errorf("expected conflict error for honeypot path %q", p)
		}
	}
}

func TestHoneypotPersistsAcrossRestartAndSweeps(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "longmorse.db")
	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("st.Migrate: %v", err)
	}
	t.Cleanup(func() {
		if closeErr := st.Close(); closeErr != nil {
			t.Errorf("close store: %v", closeErr)
		}
	})

	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	attacker := "203.0.113.99:5000"

	srv1 := httpapi.NewServer(httpapi.Options{
		HoneypotPath: "/trap.txt",
		Honeypot:     st,
		Clock:        clock,
	})
	if rec := doReqFromIP(srv1.Handler(), http.MethodGet, "/trap.txt", attacker, nil); rec.Code != http.StatusInternalServerError {
		t.Fatalf("srv1 GET /trap.txt = %d, want 500", rec.Code)
	}

	// Simulate restart with a fresh Server instance backed by the same SQLite store.
	srv2 := httpapi.NewServer(httpapi.Options{
		HoneypotPath: "/trap.txt",
		Honeypot:     st,
		Clock:        clock,
	})
	if err := srv2.LoadHoneypotBlocks(ctx); err != nil {
		t.Fatalf("LoadHoneypotBlocks: %v", err)
	}
	if rec := doReqFromIP(srv2.Handler(), http.MethodGet, "/healthz", attacker, nil); rec.Code != http.StatusInternalServerError {
		t.Fatalf("srv2 GET /healthz after restart = %d, want 500", rec.Code)
	}

	// Advance clock past 7 days and sweep both SQLite and in-memory cache.
	now = now.Add(7*24*time.Hour + time.Second)
	swept, err := st.SweepExpiredHoneypotBlocks(ctx, now)
	if err != nil || swept != 1 {
		t.Fatalf("SweepExpiredHoneypotBlocks = (%d, %v), want (1, nil)", swept, err)
	}
	srv2.SweepExpiredHoneypotBlocks()

	active, err := st.ListActiveHoneypotBlocks(ctx, now)
	if err != nil || len(active) != 0 {
		t.Fatalf("ListActiveHoneypotBlocks = (%+v, %v), want empty", active, err)
	}
	if rec := doReqFromIP(srv2.Handler(), http.MethodGet, "/healthz", attacker, nil); rec.Code != http.StatusOK {
		t.Fatalf("srv2 GET /healthz after sweep = %d, want 200", rec.Code)
	}
}

func TestAdminHoneypotListAndClear(t *testing.T) {
	ctx := context.Background()
	h := newAdminHTTPHarness(t, newAdminPluginHandler(t))
	pw := "correct horse battery staple"
	pwHash, err := h.hasher.Hash(ctx, pw)
	if err != nil {
		t.Fatalf("hash pw: %v", err)
	}
	if _, err := h.st.CreateLocalUser(ctx, "rootadmin", store.RoleAdmin, pwHash); err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}
	if err := h.st.UpsertHoneypotBlock(ctx, "203.0.113.55", h.clockNow.Add(24*time.Hour)); err != nil {
		t.Fatalf("UpsertHoneypotBlock: %v", err)
	}
	if err := h.st.UpsertHoneypotBlock(ctx, "203.0.113.66", h.clockNow.Add(24*time.Hour)); err != nil {
		t.Fatalf("UpsertHoneypotBlock 2: %v", err)
	}
	adminCookies := loginTestUser(t, h.handler, "rootadmin", pw)

	// List returns both blocked IPs.
	listRec := doAdminReq(t, h.handler, http.MethodGet, "https://longmorse.local:8443/admin/api/honeypot", "", adminCookies, nil)
	if listRec.Code != http.StatusOK || !strings.Contains(listRec.Body.String(), "203.0.113.55") || !strings.Contains(listRec.Body.String(), "203.0.113.66") {
		t.Fatalf("GET /admin/api/honeypot = %d %s", listRec.Code, listRec.Body.String())
	}

	// Clear single IP.
	clearOne := doAdminReq(t, h.handler, http.MethodPost, "https://longmorse.local:8443/admin/api/honeypot/clear", `{"ip":"203.0.113.55"}`, adminCookies, nil)
	if clearOne.Code != http.StatusOK || !strings.Contains(clearOne.Body.String(), `"deleted":1`) {
		t.Fatalf("clear single = %d %s", clearOne.Code, clearOne.Body.String())
	}

	listAfterOne := doAdminReq(t, h.handler, http.MethodGet, "https://longmorse.local:8443/admin/api/honeypot", "", adminCookies, nil)
	if strings.Contains(listAfterOne.Body.String(), "203.0.113.55") || !strings.Contains(listAfterOne.Body.String(), "203.0.113.66") {
		t.Fatalf("list after single clear = %s", listAfterOne.Body.String())
	}

	// Clear all remaining.
	clearAll := doAdminReq(t, h.handler, http.MethodPost, "https://longmorse.local:8443/admin/api/honeypot/clear", `{}`, adminCookies, nil)
	if clearAll.Code != http.StatusOK || !strings.Contains(clearAll.Body.String(), `"deleted":1`) {
		t.Fatalf("clear all = %d %s", clearAll.Code, clearAll.Body.String())
	}
	listAfterAll := doAdminReq(t, h.handler, http.MethodGet, "https://longmorse.local:8443/admin/api/honeypot", "", adminCookies, nil)
	if !strings.Contains(listAfterAll.Body.String(), `"blocks":[]`) {
		t.Fatalf("list after clear all = %s", listAfterAll.Body.String())
	}
}
