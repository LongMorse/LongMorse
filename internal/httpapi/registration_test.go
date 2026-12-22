package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

type stubMailer struct {
	mu   sync.Mutex
	sent []stubEmail
	err  error
}

type stubEmail struct {
	to      string
	subject string
	body    string
}

func (m *stubMailer) Send(_ context.Context, to, subject, body string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	m.sent = append(m.sent, stubEmail{to: to, subject: subject, body: body})
	return nil
}

func newRegHarness(t *testing.T, enabled bool) (*http.ServeMux, http.Handler, *stubMailer, *sqlite.Store, *bytes.Buffer) {
	t.Helper()
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "reg-http.db"))
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() }) //nolint:errcheck // test cleanup
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	var logBuf bytes.Buffer
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	logger := obs.NewLogger(&logBuf).WithClock(func() time.Time { return now })
	mailer := &stubMailer{}
	hasher := auth.NewPasswordHasherWithOptions(4, time.Second, 1024, 1, 1)
	staticFS := fstest.MapFS{"index.html": {Data: []byte("<!doctype html><html><body>OK</body></html>")}}
	srv := httpapi.NewServer(httpapi.Options{
		Users:               st,
		Sessions:            st,
		Grants:              st,
		Sync:                st,
		Registration:        st,
		Mailer:              mailer,
		RegistrationEnabled: enabled,
		PublicOrigin:        "https://lm.example",
		Hasher:              hasher,
		UnauthHasher:        hasher,
		Logger:              logger,
		StaticFS:            staticFS,
		Clock:               func() time.Time { return now },
	})
	return nil, srv.Handler(), mailer, st, &logBuf
}

func postJSONCSRF(h http.Handler, path, body, lang string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LongMorse-CSRF", "1")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	if lang != "" {
		req.Header.Set("Accept-Language", lang)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

var tokenRe = regexp.MustCompile(`\?(?:verify|reset)=([A-Za-z0-9_-]+)`)

func TestRegistrationDisabledReturns404(t *testing.T) {
	_, h, _, _, _ := newRegHarness(t, false)
	for _, p := range []string{"/auth/register", "/auth/verify-email", "/auth/password-reset/request", "/auth/password-reset/confirm"} {
		rec := postJSONCSRF(h, p, `{}`, "")
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: got %d, want 404", p, rec.Code)
		}
	}
	req := httptest.NewRequest(http.MethodGet, "/api/me/bootstrap", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"registrationEnabled":false`) {
		t.Fatalf("unexpected bootstrap response: %d %s", rec.Code, rec.Body.String())
	}
}

func TestRegistrationVerifyResetAndReferrerPolicy(t *testing.T) {
	_, h, mailer, _, _ := newRegHarness(t, true)

	// HTML includes Referrer-Policy: no-referrer.
	htmlReq := httptest.NewRequest(http.MethodGet, "/", nil)
	htmlRec := httptest.NewRecorder()
	h.ServeHTTP(htmlRec, htmlReq)
	if htmlRec.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("missing Referrer-Policy: no-referrer, got %q", htmlRec.Header().Get("Referrer-Policy"))
	}

	// Register in Spanish.
	rec := postJSONCSRF(h, "/auth/register", `{"username":"alice","password":"correct-horse-battery","email":"alice@example.com"}`, "es-ES,es;q=0.9")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("register got %d: %s", rec.Code, rec.Body.String())
	}
	if len(mailer.sent) != 1 || !strings.Contains(mailer.sent[0].subject, "Verifica") {
		t.Fatalf("expected Spanish verification email, got %+v", mailer.sent)
	}

	// Pending user login rejected with 403 email_not_verified after password check.
	loginRec := postJSONCSRF(h, "/auth/login", `{"username":"alice","password":"correct-horse-battery"}`, "")
	if loginRec.Code != http.StatusForbidden || !strings.Contains(loginRec.Body.String(), "email_not_verified") {
		t.Fatalf("pending login got %d: %s", loginRec.Code, loginRec.Body.String())
	}

	// Duplicate email with different username returns 202 without sending another email.
	dupEmail := postJSONCSRF(h, "/auth/register", `{"username":"alice2","password":"correct-horse-battery","email":"alice@example.com"}`, "")
	if dupEmail.Code != http.StatusAccepted || len(mailer.sent) != 1 {
		t.Fatalf("duplicate email got %d mails=%d", dupEmail.Code, len(mailer.sent))
	}

	// Extract verify token and verify -> 200 with session cookie.
	m := tokenRe.FindStringSubmatch(mailer.sent[0].body)
	if len(m) != 2 {
		t.Fatalf("no verify token in email body: %s", mailer.sent[0].body)
	}
	vRec := postJSONCSRF(h, "/auth/verify-email", `{"token":"`+m[1]+`"}`, "")
	if vRec.Code != http.StatusOK || vRec.Header().Get("Set-Cookie") == "" {
		t.Fatalf("verify got %d cookie=%q body=%s", vRec.Code, vRec.Header().Get("Set-Cookie"), vRec.Body.String())
	}
	var vp struct {
		Principal struct {
			Username string `json:"username"`
		} `json:"principal"`
	}
	if err := json.Unmarshal(vRec.Body.Bytes(), &vp); err != nil || vp.Principal.Username != "alice" {
		t.Fatalf("unexpected verify payload: %s", vRec.Body.String())
	}

	// Password reset request -> always 202.
	rRec := postJSONCSRF(h, "/auth/password-reset/request", `{"identifier":"alice@example.com"}`, "en")
	if rRec.Code != http.StatusAccepted || len(mailer.sent) != 2 {
		t.Fatalf("reset request got %d mails=%d", rRec.Code, len(mailer.sent))
	}
	rm := tokenRe.FindStringSubmatch(mailer.sent[1].body)
	if len(rm) != 2 {
		t.Fatalf("no reset token in email body: %s", mailer.sent[1].body)
	}

	// Confirm reset -> 204 without Set-Cookie.
	cRec := postJSONCSRF(h, "/auth/password-reset/confirm", `{"token":"`+rm[1]+`","newPassword":"new-correct-horse-battery"}`, "")
	if cRec.Code != http.StatusNoContent || cRec.Header().Get("Set-Cookie") != "" {
		t.Fatalf("reset confirm got %d cookie=%q body=%s", cRec.Code, cRec.Header().Get("Set-Cookie"), cRec.Body.String())
	}
}

func TestRegistrationSecurityBoundaries(t *testing.T) {
	_, h, mailer, st, logBuf := newRegHarness(t, true)

	// 1. CSRF enforcement on all 4 new endpoints.
	for _, p := range []string{"/auth/register", "/auth/verify-email", "/auth/password-reset/request", "/auth/password-reset/confirm"} {
		req := httptest.NewRequest(http.MethodPost, p, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "csrf_failed") {
			t.Errorf("%s without CSRF got %d: %s", p, rec.Code, rec.Body.String())
		}
	}

	// 2. Register user; wrong password on pending account MUST return 401 (not 403 email_not_verified).
	const email = "secuser@example.com"
	reg := postJSONCSRF(h, "/auth/register", `{"username":"secuser","password":"correct-horse-battery","email":"`+email+`"}`, "en")
	if reg.Code != http.StatusAccepted || len(mailer.sent) != 1 {
		t.Fatalf("register got %d mails=%d body=%s", reg.Code, len(mailer.sent), reg.Body.String())
	}
	verifyTok := tokenRe.FindStringSubmatch(mailer.sent[0].body)[1]

	wrongPw := postJSONCSRF(h, "/auth/login", `{"username":"secuser","password":"wrong-password-attempt"}`, "")
	if wrongPw.Code != http.StatusUnauthorized || strings.Contains(wrongPw.Body.String(), "email_not_verified") {
		t.Fatalf("wrong password on pending user leaked status: %d %s", wrongPw.Code, wrongPw.Body.String())
	}

	// 3. Cross-purpose rejection: verify token rejected on password-reset/confirm.
	cross1 := postJSONCSRF(h, "/auth/password-reset/confirm", `{"token":"`+verifyTok+`","newPassword":"another-valid-password"}`, "")
	if cross1.Code != http.StatusBadRequest || !strings.Contains(cross1.Body.String(), "invalid_or_expired_token") {
		t.Fatalf("verify token accepted on reset confirm: %d %s", cross1.Code, cross1.Body.String())
	}

	// 4. Verify once -> 200 with session cookie; replay -> 400.
	vOK := postJSONCSRF(h, "/auth/verify-email", `{"token":"`+verifyTok+`"}`, "")
	if vOK.Code != http.StatusOK || len(vOK.Result().Cookies()) == 0 {
		t.Fatalf("verify failed: %d %s", vOK.Code, vOK.Body.String())
	}
	sessionCookie := vOK.Result().Cookies()[0]
	vReplay := postJSONCSRF(h, "/auth/verify-email", `{"token":"`+verifyTok+`"}`, "")
	if vReplay.Code != http.StatusBadRequest || !strings.Contains(vReplay.Body.String(), "invalid_or_expired_token") {
		t.Fatalf("replayed verify token accepted: %d %s", vReplay.Code, vReplay.Body.String())
	}

	// 5. Taken active username with different email -> 409 username_taken.
	dupUser := postJSONCSRF(h, "/auth/register", `{"username":"secuser","password":"correct-horse-battery","email":"other@example.com"}`, "")
	if dupUser.Code != http.StatusConflict || !strings.Contains(dupUser.Body.String(), "username_taken") {
		t.Fatalf("duplicate username got %d: %s", dupUser.Code, dupUser.Body.String())
	}

	// 6. Password reset revokes existing session cookie and does not accept old password.
	rReq := postJSONCSRF(h, "/auth/password-reset/request", `{"identifier":"secuser"}`, "en")
	if rReq.Code != http.StatusAccepted || len(mailer.sent) != 2 {
		t.Fatalf("reset request got %d mails=%d", rReq.Code, len(mailer.sent))
	}
	resetTok := tokenRe.FindStringSubmatch(mailer.sent[1].body)[1]

	// Cross-purpose: reset token rejected on verify-email.
	cross2 := postJSONCSRF(h, "/auth/verify-email", `{"token":"`+resetTok+`"}`, "")
	if cross2.Code != http.StatusBadRequest {
		t.Fatalf("reset token accepted on verify-email: %d %s", cross2.Code, cross2.Body.String())
	}

	rConfirm := postJSONCSRF(h, "/auth/password-reset/confirm", `{"token":"`+resetTok+`","newPassword":"brand-new-strong-pass"}`, "")
	if rConfirm.Code != http.StatusNoContent || rConfirm.Header().Get("Set-Cookie") != "" {
		t.Fatalf("reset confirm got %d cookie=%q", rConfirm.Code, rConfirm.Header().Get("Set-Cookie"))
	}

	// Old session cookie is now unauthenticated on /api/me/bootstrap.
	bReq := httptest.NewRequest(http.MethodGet, "/api/me/bootstrap", nil)
	bReq.AddCookie(sessionCookie)
	bRec := httptest.NewRecorder()
	h.ServeHTTP(bRec, bReq)
	if !strings.Contains(bRec.Body.String(), `"authenticated":false`) {
		t.Fatalf("old session stayed authenticated after reset: %s", bRec.Body.String())
	}

	// Old password fails; new password succeeds.
	oldLogin := postJSONCSRF(h, "/auth/login", `{"username":"secuser","password":"correct-horse-battery"}`, "")
	if oldLogin.Code != http.StatusUnauthorized {
		t.Fatalf("old password succeeded after reset: %d", oldLogin.Code)
	}
	newLogin := postJSONCSRF(h, "/auth/login", `{"username":"secuser","password":"brand-new-strong-pass"}`, "")
	if newLogin.Code != http.StatusOK {
		t.Fatalf("new password failed after reset: %d %s", newLogin.Code, newLogin.Body.String())
	}

	// 7. Unknown/malformed reset identifier returns uniform 202 without sending email.
	sentBefore := len(mailer.sent)
	for _, id := range []string{"nobody", "nobody@example.com"} {
		rec := postJSONCSRF(h, "/auth/password-reset/request", `{"identifier":"`+id+`"}`, "")
		if rec.Code != http.StatusAccepted {
			t.Errorf("unknown reset %q got %d, want 202", id, rec.Code)
		}
	}
	if len(mailer.sent) != sentBefore {
		t.Fatalf("unexpected email sent for unknown/invalid identifiers: %d -> %d", sentBefore, len(mailer.sent))
	}

	// 8. SMTP failure on new register rolls back pending row and returns 503.
	mailer.err = context.DeadlineExceeded
	failReg := postJSONCSRF(h, "/auth/register", `{"username":"rollbackme","password":"correct-horse-battery","email":"rollback@example.com"}`, "")
	if failReg.Code != http.StatusServiceUnavailable {
		t.Fatalf("SMTP failure got %d, want 503: %s", failReg.Code, failReg.Body.String())
	}
	if _, err := st.GetUserByUsername(context.Background(), "rollbackme"); err == nil {
		t.Fatal("expected pending user rolled back after SMTP failure")
	}

	// 9. Structured logs must never contain raw email addresses or raw tokens.
	logs := logBuf.String()
	for _, secretVal := range []string{email, "rollback@example.com", verifyTok, resetTok} {
		if strings.Contains(logs, secretVal) {
			t.Fatalf("structured logs leaked sensitive value %q:\n%s", secretVal, logs)
		}
	}
}

func TestRegistrationRateLimitAndAlertDeduplication(t *testing.T) {
	_, h, _, _, logBuf := newRegHarness(t, true)
	var got429 bool
	for i := 0; i < 6; i++ {
		rec := postJSONCSRF(h, "/auth/register", `{"username":"rluser","password":"correct-horse-battery","email":"rl@example.com"}`, "")
		if rec.Code == http.StatusTooManyRequests {
			got429 = true
			if rec.Header().Get("Retry-After") == "" {
				t.Fatal("expected Retry-After header on 429")
			}
		}
	}
	if !got429 {
		t.Fatal("expected 429 after exceeding registration IP rate limit")
	}
	if count := strings.Count(logBuf.String(), `"alert_event":"auth_rate_limit_hit"`); count != 1 {
		t.Fatalf("expected exactly 1 cooldown-deduplicated auth_rate_limit_hit alert, got %d:\n%s", count, logBuf.String())
	}
}
