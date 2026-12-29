package auth_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

func TestUsernameAndPasswordValidation(t *testing.T) {
	u, err := auth.NormalizeUsername("  Alice_01.test ")
	if err != nil || u != "alice_01.test" {
		t.Fatalf("NormalizeUsername = %q / %v", u, err)
	}
	for _, bad := range []string{"ab", "bad user", "user!@#", strings.Repeat("a", 65)} {
		if _, err := auth.NormalizeUsername(bad); !errors.Is(err, apperr.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for username %q, got %v", bad, err)
		}
	}

	if err := auth.ValidatePassword("twelve chars"); err != nil {
		t.Fatalf("expected 12-char password valid: %v", err)
	}
	if err := auth.ValidatePassword("short"); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for short password, got %v", err)
	}
	if err := auth.ValidatePassword(strings.Repeat("a", config.MaxPasswordBytes+1)); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized password, got %v", err)
	}
}

func assertSemaphoreSaturation(t *testing.T, ctx context.Context) {
	t.Helper()
	satHasher := auth.NewPasswordHasherWithOptions(4, 30*time.Millisecond, 64*1024, 3, 1)
	satHash, err := satHasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("sat Hash: %v", err)
	}

	var wg sync.WaitGroup
	results := make(chan error, 6)
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, vErr := satHasher.Verify(ctx, "correct horse battery staple", satHash)
			results <- vErr
		}()
	}
	wg.Wait()
	close(results)

	busyCount := 0
	for rErr := range results {
		if errors.Is(rErr, apperr.ErrAuthBusy) {
			busyCount++
			mapped := apperr.MapHTTP(rErr, "req-busy")
			if mapped.Status != http.StatusServiceUnavailable || mapped.RetryAfter != config.Argon2RetryAfterSeconds {
				t.Fatalf("unexpected AuthBusy mapping: %+v", mapped)
			}
		} else if rErr != nil {
			t.Fatalf("unexpected non-busy verify error: %v", rErr)
		}
	}
	if busyCount == 0 {
		t.Fatal("expected at least one ErrAuthBusy under semaphore saturation")
	}
}

func TestPasswordHasherAndSemaphoreSaturation(t *testing.T) {
	ctx := context.Background()
	hasher := auth.NewPasswordHasher()

	hash, err := hasher.Hash(ctx, "correct horse battery staple")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	ok, err := hasher.Verify(ctx, "correct horse battery staple", hash)
	if err != nil || !ok {
		t.Fatalf("Verify valid = %v / %v", ok, err)
	}
	ok, err = hasher.Verify(ctx, "wrong password here", hash)
	if err != nil || ok {
		t.Fatalf("Verify invalid = %v / %v", ok, err)
	}
	if err := hasher.VerifyDummy(ctx, "some password"); err != nil {
		t.Fatalf("VerifyDummy: %v", err)
	}

	// Test bounded 4-slot semaphore saturation returning 503 ErrAuthBusy (Retry-After: 5).
	assertSemaphoreSaturation(t, ctx)
}

type fakeSessionStore struct {
	mu          sync.Mutex
	sessions    map[string]store.SessionPrincipal
	extendCalls int
}

func (f *fakeSessionStore) CreateSession(_ context.Context, sessionHash, userID string, _, expiresAt time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sessions == nil {
		f.sessions = make(map[string]store.SessionPrincipal)
	}
	f.sessions[sessionHash] = store.SessionPrincipal{
		SessionHash: sessionHash,
		UserID:      userID,
		Username:    "alice",
		Role:        store.RoleUser,
		Status:      store.StatusActive,
		ExpiresAt:   expiresAt,
	}
	return nil
}

func (f *fakeSessionStore) GetSession(_ context.Context, sessionHash string, now time.Time) (store.SessionPrincipal, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, ok := f.sessions[sessionHash]
	if !ok || !p.ExpiresAt.After(now) {
		return store.SessionPrincipal{}, apperr.Unauthorized("invalid_session", "invalid")
	}
	return p, nil
}

func (f *fakeSessionStore) ExtendSession(_ context.Context, sessionHash string, newExpiresAt time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.extendCalls++
	p := f.sessions[sessionHash]
	p.ExpiresAt = newExpiresAt
	f.sessions[sessionHash] = p
	return nil
}

func (f *fakeSessionStore) RevokeSession(context.Context, string, time.Time) error { return nil }
func (f *fakeSessionStore) RevokeOtherSessions(context.Context, string, string, time.Time) error {
	return nil
}
func (f *fakeSessionStore) SweepExpiredSessions(context.Context, time.Time, time.Time) (int64, error) {
	return 0, nil
}

func TestSessionManagerSlidingExtension(t *testing.T) {
	ctx := context.Background()
	fs := &fakeSessionStore{}
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	mgr := auth.NewSessionManager(fs, false).WithClock(func() time.Time { return now })

	rec := httptest.NewRecorder()
	if _, err := mgr.Issue(ctx, rec, "u-1"); err != nil {
		t.Fatalf("Issue: %v", err)
	}
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteLaxMode {
		t.Fatalf("unexpected cookie attributes: %+v", cookies)
	}

	// Within 1 day: must skip DB ExtendSession write.
	now = now.Add(12 * time.Hour)
	req1 := httptest.NewRequest(http.MethodGet, "/api/me/bootstrap", nil)
	req1.AddCookie(cookies[0])
	rec1 := httptest.NewRecorder()
	p, ok, had, err := mgr.AuthenticateRequest(ctx, rec1, req1)
	if err != nil || !ok || !had || p.UserID != "u-1" {
		t.Fatalf("AuthenticateRequest 12h: %+v ok=%v had=%v err=%v", p, ok, had, err)
	}
	if fs.extendCalls != 0 || len(rec1.Result().Cookies()) != 0 {
		t.Fatalf("expected 0 extendCalls and no Set-Cookie within 1 day, got extend=%d cookies=%d", fs.extendCalls, len(rec1.Result().Cookies()))
	}

	// Over 1 day old: must slide ExpiresAt and re-send Set-Cookie.
	now = now.Add(13 * time.Hour) // total 25h
	req2 := httptest.NewRequest(http.MethodGet, "/api/me/bootstrap", nil)
	req2.AddCookie(cookies[0])
	rec2 := httptest.NewRecorder()
	p2, ok, had, err := mgr.AuthenticateRequest(ctx, rec2, req2)
	if err != nil || !ok || !had || !p2.ExpiresAt.Equal(now.Add(config.SessionTTL)) {
		t.Fatalf("AuthenticateRequest 25h: %+v ok=%v had=%v err=%v", p2, ok, had, err)
	}
	if fs.extendCalls != 1 || len(rec2.Result().Cookies()) != 1 {
		t.Fatalf("expected 1 extendCall and 1 Set-Cookie after >1 day, got extend=%d cookies=%d", fs.extendCalls, len(rec2.Result().Cookies()))
	}

	// ClearCookie sets MaxAge=-1.
	recClear := httptest.NewRecorder()
	mgr.ClearCookie(recClear)
	cleared := recClear.Result().Cookies()
	if len(cleared) != 1 || cleared[0].MaxAge != -1 {
		t.Fatalf("expected cleared cookie MaxAge=-1, got %+v", cleared)
	}
}

func assertCheckCSRF(t *testing.T) {
	t.Helper()
	reqOK := httptest.NewRequest(http.MethodPost, "/auth/login", nil)
	reqOK.Host = "longmorse.net"
	reqOK.Header.Set("X-LongMorse-CSRF", "1")
	reqOK.Header.Set("Sec-Fetch-Site", "same-origin")
	reqOK.Header.Set("Origin", "https://longmorse.net")
	if err := auth.CheckCSRF(reqOK); err != nil {
		t.Fatalf("CheckCSRF valid failed: %v", err)
	}

	reqMissingHeader := httptest.NewRequest(http.MethodPost, "/auth/login", nil)
	reqMissingHeader.Header.Set("Sec-Fetch-Site", "same-origin")
	if err := auth.CheckCSRF(reqMissingHeader); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("expected ErrForbidden when X-LongMorse-CSRF missing, got %v", err)
	}

	reqCrossSite := httptest.NewRequest(http.MethodPost, "/auth/login", nil)
	reqCrossSite.Header.Set("X-LongMorse-CSRF", "1")
	reqCrossSite.Header.Set("Sec-Fetch-Site", "cross-site")
	if err := auth.CheckCSRF(reqCrossSite); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("expected ErrForbidden on cross-site, got %v", err)
	}

	reqBadOrigin := httptest.NewRequest(http.MethodPost, "/auth/login", nil)
	reqBadOrigin.Host = "longmorse.net"
	reqBadOrigin.Header.Set("X-LongMorse-CSRF", "1")
	reqBadOrigin.Header.Set("Origin", "https://evil.example")
	if err := auth.CheckCSRF(reqBadOrigin); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("expected ErrForbidden on Origin mismatch, got %v", err)
	}
}

func assertRateLimiter(t *testing.T) {
	t.Helper()
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	lim := auth.NewLimiter(60, 2).WithClock(func() time.Time { return now })
	if ok, _ := lim.Allow("k"); !ok {
		t.Fatal("first token should succeed")
	}
	if ok, _ := lim.Allow("k"); !ok {
		t.Fatal("second burst token should succeed")
	}
	if ok, retry := lim.Allow("k"); ok || retry < 1 {
		t.Fatalf("third immediate token should fail with retry>=1, got ok=%v retry=%d", ok, retry)
	}
	now = now.Add(time.Second)
	if ok, _ := lim.Allow("k"); !ok {
		t.Fatal("refilled token after 1s should succeed")
	}
}

func assertClientIP(t *testing.T) {
	t.Helper()
	reqDirect := httptest.NewRequest(http.MethodGet, "/", nil)
	reqDirect.RemoteAddr = "203.0.113.10:1234"
	reqDirect.Header.Set("X-Forwarded-For", "1.2.3.4")
	if ip := auth.ClientIP(reqDirect, nil); ip != "203.0.113.10" {
		t.Fatalf("untrusted remote should ignore XFF, got %q", ip)
	}
	trusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	reqProxied := httptest.NewRequest(http.MethodGet, "/", nil)
	reqProxied.RemoteAddr = "127.0.0.1:4321"
	reqProxied.Header.Set("X-Forwarded-For", "198.51.100.7, 127.0.0.2")
	if ip := auth.ClientIP(reqProxied, trusted); ip != "198.51.100.7" {
		t.Fatalf("expected XFF client IP 198.51.100.7, got %q", ip)
	}
	reqAllTrusted := httptest.NewRequest(http.MethodGet, "/", nil)
	reqAllTrusted.RemoteAddr = "127.0.0.1"
	reqAllTrusted.Header.Set("X-Forwarded-For", "bad-ip, 127.0.0.5")
	if ip := auth.ClientIP(reqAllTrusted, trusted); ip != "127.0.0.5" {
		t.Fatalf("expected fallback 127.0.0.5, got %q", ip)
	}
	// Forged leftmost XFF header line must not defeat proxy-appended second header line.
	reqMultiHdr := httptest.NewRequest(http.MethodGet, "/", nil)
	reqMultiHdr.RemoteAddr = "127.0.0.1:8080"
	reqMultiHdr.Header.Add("X-Forwarded-For", "10.8.0.5")
	reqMultiHdr.Header.Add("X-Forwarded-For", "203.0.113.99")
	if ip := auth.ClientIP(reqMultiHdr, trusted); ip != "203.0.113.99" {
		t.Fatalf("multi-header XFF client IP = %q, want 203.0.113.99", ip)
	}
	reqNoXFF := httptest.NewRequest(http.MethodGet, "/", nil)
	reqNoXFF.RemoteAddr = "invalid-addr"
	if ip := auth.ClientIP(reqNoXFF, trusted); ip != "invalid-addr" {
		t.Fatalf("expected raw invalid-addr fallback, got %q", ip)
	}
}

func assertCheckAdminCSRF(t *testing.T) {
	t.Helper()
	validAdminReq := func() *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/admin/api/users", nil)
		r.Host = "morse.example:8443"
		r.Header.Set("X-LongMorse-CSRF", "1")
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.Header.Set("Origin", "https://morse.example:8443")
		return r
	}
	if err := auth.CheckAdminCSRF(validAdminReq(), false); err != nil {
		t.Fatalf("valid CheckAdminCSRF failed: %v", err)
	}

	// Reject Sec-Fetch-Site: same-site.
	rSameSite := validAdminReq()
	rSameSite.Header.Set("Sec-Fetch-Site", "same-site")
	if err := auth.CheckAdminCSRF(rSameSite, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("same-site expected ErrForbidden, got %v", err)
	}

	// Reject duplicate or present-but-blank headers.
	rDup := validAdminReq()
	rDup.Header.Add("Sec-Fetch-Site", "same-origin")
	if err := auth.CheckAdminCSRF(rDup, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("duplicate header expected ErrForbidden, got %v", err)
	}
	rBlank := validAdminReq()
	rBlank.Header.Set("Origin", "   ")
	if err := auth.CheckAdminCSRF(rBlank, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("blank Origin expected ErrForbidden, got %v", err)
	}

	// Reject http Origin when allowHTTPOrigin=false; accept when true.
	rHTTP := httptest.NewRequest(http.MethodPost, "/admin/api/users", nil)
	rHTTP.Host = "localhost:8080"
	rHTTP.Header.Set("X-LongMorse-CSRF", "1")
	rHTTP.Header.Set("Origin", "http://localhost:8080")
	if err := auth.CheckAdminCSRF(rHTTP, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("http Origin with allowHTTPOrigin=false expected ErrForbidden, got %v", err)
	}
	if err := auth.CheckAdminCSRF(rHTTP, true); err != nil {
		t.Fatalf("http Origin with allowHTTPOrigin=true failed: %v", err)
	}

	// Reject userinfo/path in Origin and empty r.Host.
	rUserinfo := validAdminReq()
	rUserinfo.Header.Set("Origin", "https://user@morse.example:8443")
	if err := auth.CheckAdminCSRF(rUserinfo, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("userinfo Origin expected ErrForbidden, got %v", err)
	}
	rPathOrigin := validAdminReq()
	rPathOrigin.Header.Set("Origin", "https://morse.example:8443/sub")
	if err := auth.CheckAdminCSRF(rPathOrigin, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("path Origin expected ErrForbidden, got %v", err)
	}
	rEmptyHost := httptest.NewRequest(http.MethodPost, "/admin/api/users", nil)
	rEmptyHost.Host = ""
	rEmptyHost.Header.Set("X-LongMorse-CSRF", "1")
	rEmptyHost.Header.Set("Origin", "https://")
	if err := auth.CheckAdminCSRF(rEmptyHost, false); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("empty Host expected ErrForbidden, got %v", err)
	}

	// IPv6 default-port stripping: [2001:db8::443]:443 matches [2001:db8::443] cleanly.
	rIPv6 := httptest.NewRequest(http.MethodPost, "/admin/api/users", nil)
	rIPv6.Host = "[2001:db8::443]:443"
	rIPv6.Header.Set("X-LongMorse-CSRF", "1")
	rIPv6.Header.Set("Origin", "https://[2001:db8::443]")
	if err := auth.CheckAdminCSRF(rIPv6, false); err != nil {
		t.Fatalf("IPv6 default port match failed: %v", err)
	}
}

func TestCSRFAndRateLimiter(t *testing.T) {
	assertCheckCSRF(t)
	assertRateLimiter(t)
	assertClientIP(t)
	assertCheckAdminCSRF(t)
}

func assertMalformedPHC(t *testing.T, ctx context.Context, hasher *auth.PasswordHasher) {
	t.Helper()
	if ok, err := hasher.Verify(ctx, "pw", store.PasswordHash{}); err != nil || ok {
		t.Fatalf("zero PasswordHash Verify = %v / %v", ok, err)
	}
	for _, badPHC := range []string{
		"not-phc",
		"$argon2id$v=99$m=1024,t=1,p=1$c2FsdA$aGFzaA",
		"$argon2id$v=19$badparam$c2FsdA$aGFzaA",
		"$argon2id$v=19$m=abc,t=1,p=1$c2FsdA$aGFzaA",
		"$argon2id$v=19$x=1,t=1,p=1$c2FsdA$aGFzaA",
		"$argon2id$v=19$m=0,t=1,p=1$c2FsdA$aGFzaA",
		"$argon2id$v=19$m=1024,t=1,p=1$!!!$aGFzaA",
		"$argon2id$v=19$m=1024,t=1,p=1$c2FsdA$!!!",
	} {
		h, err := store.NewPasswordHash(badPHC)
		if err != nil {
			t.Fatalf("NewPasswordHash: %v", err)
		}
		if _, err := hasher.Verify(ctx, "pw", h); err == nil {
			t.Fatalf("expected error for malformed PHC %q", badPHC)
		}
	}
}

func assertSessionManagerEdgeCases(t *testing.T, ctx context.Context) {
	t.Helper()
	fs := &fakeSessionStore{sessions: map[string]store.SessionPrincipal{
		auth.HashOpaqueToken("disabled-tok"): {
			SessionHash: auth.HashOpaqueToken("disabled-tok"),
			UserID:      "u-dis",
			Status:      store.StatusDisabled,
			ExpiresAt:   time.Now().Add(time.Hour),
		},
	}}
	mgr := auth.NewSessionManager(fs, true)

	if _, ok, had, err := mgr.AuthenticateRequest(ctx, httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil)); err != nil || ok || had {
		t.Fatalf("expected no-cookie false/false/nil")
	}
	reqEmpty := httptest.NewRequest(http.MethodGet, "/", nil)
	reqEmpty.AddCookie(&http.Cookie{Name: config.SessionCookieName, Value: ""})
	if _, ok, had, err := mgr.AuthenticateRequest(ctx, httptest.NewRecorder(), reqEmpty); err != nil || ok || !had {
		t.Fatalf("expected empty-cookie false/true/nil")
	}
	reqDead := httptest.NewRequest(http.MethodGet, "/", nil)
	reqDead.AddCookie(&http.Cookie{Name: config.SessionCookieName, Value: "nonexistent"})
	if _, ok, had, err := mgr.AuthenticateRequest(ctx, httptest.NewRecorder(), reqDead); err != nil || ok || !had {
		t.Fatalf("expected unknown-cookie false/true/nil")
	}
	reqDis := httptest.NewRequest(http.MethodGet, "/", nil)
	reqDis.AddCookie(&http.Cookie{Name: config.SessionCookieName, Value: "disabled-tok"})
	if _, ok, had, err := mgr.AuthenticateRequest(ctx, httptest.NewRecorder(), reqDis); err != nil || ok || !had {
		t.Fatalf("expected disabled-user false/true/nil")
	}
}

func TestAuthErrorAndEdgeBranches(t *testing.T) {
	ctx := context.Background()
	hasher := auth.NewPasswordHasherWithOptions(0, 50*time.Millisecond, 1024, 1, 1)

	assertMalformedPHC(t, ctx, hasher)

	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := hasher.Hash(canceledCtx, "valid long password"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// SessionManager edge cases: no cookie, empty cookie, expired/invalid, disabled user.
	assertSessionManagerEdgeCases(t, ctx)

	// Concurrent session revocation between GetSession and ExtendSession yields unauthenticated, not ErrNotFound.
	oldTok := "revoked-mid-extend"
	oldHash := auth.HashOpaqueToken(oldTok)
	fsErr := &revokeOnExtendStore{
		fakeSessionStore: fakeSessionStore{
			sessions: map[string]store.SessionPrincipal{
				oldHash: {
					SessionHash: oldHash,
					UserID:      "u-rev",
					Role:        store.RoleUser,
					Status:      store.StatusActive,
					ExpiresAt:   time.Now().Add(time.Hour),
				},
			},
		},
	}
	mgrRev := auth.NewSessionManager(fsErr, true)
	reqRev := httptest.NewRequest(http.MethodGet, "/", nil)
	reqRev.AddCookie(&http.Cookie{Name: config.SessionCookieName, Value: oldTok})
	if _, ok, had, err := mgrRev.AuthenticateRequest(ctx, httptest.NewRecorder(), reqRev); err != nil || ok || !had {
		t.Fatalf("expected concurrent ExtendSession ErrNotFound -> false/true/nil, got ok=%v had=%v err=%v", ok, had, err)
	}

	// CheckCSRF missing both headers.
	reqNoOrigin := httptest.NewRequest(http.MethodPost, "/", nil)
	reqNoOrigin.Header.Set("X-LongMorse-CSRF", "1")
	if err := auth.CheckCSRF(reqNoOrigin); !errors.Is(err, apperr.ErrForbidden) {
		t.Fatalf("expected ErrForbidden when both Sec-Fetch-Site and Origin missing, got %v", err)
	}

	// Rate limiter defaults and stale bucket pruning across >10000 keys.
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	lim := auth.NewLimiter(0, 0).WithClock(func() time.Time { return now })
	for i := range 10001 {
		_, _ = lim.Allow(strings.Repeat("a", 1) + string(rune(i)))
	}
	now = now.Add(20 * time.Minute)
	if ok, _ := lim.Allow("fresh"); !ok {
		t.Fatal("expected Allow after stale bucket pruning")
	}
}

type revokeOnExtendStore struct {
	fakeSessionStore
}

func (r *revokeOnExtendStore) ExtendSession(context.Context, string, time.Time) error {
	return apperr.NotFound("session revoked")
}

func TestNormalizeEmail(t *testing.T) {
	valid := map[string]string{
		"  Alice@Example.COM  ": "alice@example.com",
		"user+tag@sub.dom.org":  "user+tag@sub.dom.org",
	}
	for in, want := range valid {
		got, err := auth.NormalizeEmail(in)
		if err != nil || got != want {
			t.Errorf("NormalizeEmail(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}
	invalid := []string{
		"",
		"   ",
		"not-an-email",
		"Alice <alice@example.com>",
		"alice@localhost",
		"alice@example.com\r\nBcc: evil@example.com",
		string(make([]byte, 250)) + "@a.co",
	}
	for _, in := range invalid {
		if _, err := auth.NormalizeEmail(in); err == nil {
			t.Errorf("NormalizeEmail(%q) succeeded, expected error", in)
		}
	}
}
