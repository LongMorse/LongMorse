package apperr_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/LongMorse/LongMorse/internal/apperr"
)

func TestSentinelMappings(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid input", apperr.ErrInvalidInput, http.StatusBadRequest, "invalid_input"},
		{"unauthorized", apperr.ErrUnauthorized, http.StatusUnauthorized, "unauthorized"},
		{"forbidden", apperr.ErrForbidden, http.StatusForbidden, "forbidden"},
		{"not found", apperr.ErrNotFound, http.StatusNotFound, "not_found"},
		{"conflict", apperr.ErrConflict, http.StatusConflict, "conflict"},
		{"gone", apperr.ErrGone, http.StatusGone, "gone"},
		{"payload too large", apperr.ErrPayloadTooLarge, http.StatusRequestEntityTooLarge, "payload_too_large"},
		{"rate limited", apperr.ErrRateLimited, http.StatusTooManyRequests, "rate_limited"},
		{"auth busy", apperr.ErrAuthBusy, http.StatusServiceUnavailable, "auth_busy"},
		{"bad gateway", apperr.ErrUpstreamBadGateway, http.StatusBadGateway, "upstream_bad_gateway"},
		{"upstream unavailable", apperr.ErrUpstreamUnavailable, http.StatusServiceUnavailable, "plugin_unavailable"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wrapped := fmt.Errorf("context: %w", tc.err)
			mapped := apperr.MapHTTP(wrapped, "req-1")
			if mapped.Status != tc.wantStatus {
				t.Fatalf("status = %d, want %d", mapped.Status, tc.wantStatus)
			}
			if mapped.Internal {
				t.Fatalf("expected Internal=false for %s", tc.name)
			}
			if mapped.Code == "" || mapped.Message == "" {
				t.Fatalf("expected non-empty code and message, got %+v", mapped)
			}
		})
	}
}

func assertPreconditionFailedJSON(t *testing.T) {
	t.Helper()
	rec := httptest.NewRecorder()
	err := apperr.PreconditionFailed("Thread changed on server.", map[string]any{
		"id":       "t-1",
		"revision": 3,
	})
	mapped := apperr.WriteJSON(rec, err, "req-412")
	if mapped.Status != http.StatusPreconditionFailed || rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("got status %d/%d, want 412", mapped.Status, rec.Code)
	}
	if rec.Header().Get("X-Request-ID") != "req-412" {
		t.Fatalf("missing X-Request-ID header")
	}
	var body map[string]any
	if decErr := json.Unmarshal(rec.Body.Bytes(), &body); decErr != nil {
		t.Fatalf("unmarshal response: %v", decErr)
	}
	errObj, ok := body["error"].(map[string]any)
	if !ok || errObj["code"] != "precondition_failed" || errObj["requestId"] != "req-412" {
		t.Fatalf("unexpected error envelope: %+v", body)
	}
	if _, hasThread := body["serverThread"]; !hasThread {
		t.Fatalf("expected serverThread in 412 body: %+v", body)
	}
}

func assertQuotaAndAuthBusyJSON(t *testing.T) {
	t.Helper()
	rec := httptest.NewRecorder()
	apperr.WriteJSON(rec, apperr.QuotaExceeded("Too many active threads."), "req-422")
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("got %d, want 422", rec.Code)
	}

	recBusy := httptest.NewRecorder()
	apperr.WriteJSON(recBusy, apperr.AuthBusy(), "req-503")
	if recBusy.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", recBusy.Code)
	}
	if recBusy.Header().Get("Retry-After") != "5" {
		t.Fatalf("Retry-After = %q, want 5", recBusy.Header().Get("Retry-After"))
	}
}

func assertUnknownErrorRedacted(t *testing.T) {
	t.Helper()
	rec := httptest.NewRecorder()
	mapped := apperr.WriteJSON(rec, errors.New("sqlite: constraint failed: users.password_hash"), "req-500")
	if !mapped.Internal || rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected internal 500, got %+v / %d", mapped, rec.Code)
	}
	if rec.Body.String() == "" || contains(rec.Body.String(), "sqlite") {
		t.Fatalf("internal detail leaked: %s", rec.Body.String())
	}
}

func assertConvenienceHelpers(t *testing.T) {
	t.Helper()
	if !apperr.IsClientCanceled(fmt.Errorf("aborted: %w", context.Canceled)) {
		t.Fatal("expected IsClientCanceled true")
	}
	if apperr.IsClientCanceled(errors.New("other")) {
		t.Fatal("expected IsClientCanceled false")
	}
	helperCases := []struct {
		err        *apperr.Error
		wantStatus int
	}{
		{apperr.InvalidInput("bad", "bad"), http.StatusBadRequest},
		{apperr.Unauthorized("unauth", "unauth"), http.StatusUnauthorized},
		{apperr.Forbidden("forbid", "forbid"), http.StatusForbidden},
		{apperr.NotFound("missing"), http.StatusNotFound},
		{apperr.Conflict("conflict", "conflict"), http.StatusConflict},
		{apperr.Gone("stale_plugin_bundle", "gone"), http.StatusGone},
		{apperr.PayloadTooLarge("too big"), http.StatusRequestEntityTooLarge},
		{apperr.RateLimited(10, "slow down"), http.StatusTooManyRequests},
		{apperr.UpstreamBadGateway("upstream_redirect_blocked", "redirect"), http.StatusBadGateway},
		{apperr.UpstreamUnavailable("plugin_unavailable", "down"), http.StatusServiceUnavailable},
		{(&apperr.Error{Kind: apperr.ErrNotFound}).WithExtra("error", "ignored").WithExtra("k", "v"), http.StatusNotFound},
		{&apperr.Error{Kind: errors.New("unknown")}, http.StatusInternalServerError},
	}
	for _, hc := range helperCases {
		_ = hc.err.Error()
		rec := httptest.NewRecorder()
		mapped := apperr.WriteJSON(rec, hc.err, "req-helper")
		if mapped.Status != hc.wantStatus || rec.Code != hc.wantStatus {
			t.Fatalf("helper %+v got status %d/%d, want %d", hc.err, mapped.Status, rec.Code, hc.wantStatus)
		}
	}
	if got := (&apperr.Error{Message: "plain"}).Error(); got != "plain" {
		t.Fatalf("Error() = %q, want plain", got)
	}
	if mapped := apperr.MapHTTP(&apperr.Error{Message: "internal"}, "req-2"); !mapped.Internal || mapped.Status != http.StatusInternalServerError {
		t.Fatalf("expected Internal=true 500, got %+v", mapped)
	}
}

func TestStructuredConstructorsAndWriteJSON(t *testing.T) {
	cause := errors.New("secret sql detail")
	wrapped := apperr.Wrap(apperr.ErrUpstreamBadGateway, "upstream_redirect_blocked", "Plugin redirect blocked.", cause)
	if !errors.Is(wrapped, apperr.ErrUpstreamBadGateway) {
		t.Fatal("expected errors.Is(wrapped, ErrUpstreamBadGateway)")
	}
	if !errors.Is(wrapped, cause) {
		t.Fatal("expected errors.Is(wrapped, cause)")
	}
	if wrapped.Error() == "" {
		t.Fatal("expected non-empty Error() string")
	}

	var nilErr *apperr.Error
	if nilErr.Error() != "" || nilErr.Unwrap() != nil {
		t.Fatal("expected nil *Error to return empty string and nil Unwrap")
	}

	t.Run("412 with serverThread", assertPreconditionFailedJSON)
	t.Run("422 quota and 503 auth busy retry-after", assertQuotaAndAuthBusyJSON)
	t.Run("unknown error redacted as 500", assertUnknownErrorRedacted)
	t.Run("convenience helpers and cancel check", assertConvenienceHelpers)
}

func contains(s, substr string) bool {
	return len(s) >= len(substr) && (s == substr || len(substr) == 0 || indexString(s, substr) >= 0)
}

func indexString(s, substr string) int {
	for i := 0; i <= len(s)-len(substr); i++ {
		if s[i:i+len(substr)] == substr {
			return i
		}
	}
	return -1
}
