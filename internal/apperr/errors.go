// Package apperr defines domain sentinel errors, structured application errors,
// and consistent HTTP error-envelope mapping for LongMorse.
package apperr

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"strconv"
)

// Domain sentinel errors mapped at the HTTP boundary.
var (
	ErrInvalidInput        = errors.New("invalid input")
	ErrUnauthorized        = errors.New("unauthorized")
	ErrForbidden           = errors.New("forbidden")
	ErrNotFound            = errors.New("not found")
	ErrConflict            = errors.New("conflict")
	ErrGone                = errors.New("gone")
	ErrPayloadTooLarge     = errors.New("payload too large")
	ErrRateLimited         = errors.New("rate limited")
	ErrAuthBusy            = errors.New("auth busy")
	ErrUpstreamBadGateway  = errors.New("upstream bad gateway")
	ErrUpstreamUnavailable = errors.New("upstream unavailable")
)

const authBusyRetryAfterSeconds = 5

// Error is a structured domain error carrying an HTTP status, machine-readable
// error code, safe client-facing message, optional Retry-After seconds, and
// optional extra top-level JSON fields (such as "serverThread" on HTTP 412).
type Error struct {
	Kind       error
	Status     int
	Code       string
	Message    string
	RetryAfter int
	Extra      map[string]any
	Cause      error
}

// Error returns a formatted error message for logs and debugging.
func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Cause != nil {
		return fmt.Sprintf("%s: %s: %v", e.Code, e.Message, e.Cause)
	}
	if e.Code != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	return e.Message
}

// Unwrap returns both the sentinel Kind and underlying Cause for errors.Is / errors.As.
func (e *Error) Unwrap() []error {
	if e == nil {
		return nil
	}
	var errs []error
	if e.Kind != nil {
		errs = append(errs, e.Kind)
	}
	if e.Cause != nil {
		errs = append(errs, e.Cause)
	}
	return errs
}

// New constructs an *Error backed by the given sentinel kind.
func New(kind error, code, message string) *Error {
	return &Error{
		Kind:    kind,
		Status:  defaultStatusForKind(kind),
		Code:    code,
		Message: message,
	}
}

// Wrap constructs an *Error wrapping an underlying cause.
func Wrap(kind error, code, message string, cause error) *Error {
	err := New(kind, code, message)
	err.Cause = cause
	return err
}

// WithStatus overrides the HTTP status code for this error and returns it.
func (e *Error) WithStatus(status int) *Error {
	e.Status = status
	return e
}

// WithRetryAfter sets Retry-After (in seconds) on the error and returns it.
func (e *Error) WithRetryAfter(seconds int) *Error {
	e.RetryAfter = seconds
	return e
}

// WithExtra attaches an extra top-level JSON field for HTTP responses (e.g. "serverThread").
func (e *Error) WithExtra(key string, val any) *Error {
	if e.Extra == nil {
		e.Extra = make(map[string]any)
	}
	e.Extra[key] = val
	return e
}

// Convenience constructors for common domain errors.

func InvalidInput(code, message string) *Error {
	return New(ErrInvalidInput, code, message)
}

func UnsupportedMediaType(message string) *Error {
	return New(ErrInvalidInput, "unsupported_media_type", message).WithStatus(http.StatusUnsupportedMediaType)
}

func QuotaExceeded(message string) *Error {
	return New(ErrInvalidInput, "thread_quota_exceeded", message).WithStatus(http.StatusUnprocessableEntity)
}

func Unauthorized(code, message string) *Error {
	return New(ErrUnauthorized, code, message)
}

func Forbidden(code, message string) *Error {
	return New(ErrForbidden, code, message)
}

func NotFound(message string) *Error {
	return New(ErrNotFound, "not_found", message)
}

func Conflict(code, message string) *Error {
	return New(ErrConflict, code, message)
}

func PreconditionFailed(message string, serverThread any) *Error {
	err := New(ErrConflict, "precondition_failed", message).WithStatus(http.StatusPreconditionFailed)
	if serverThread != nil {
		return err.WithExtra("serverThread", serverThread)
	}
	return err
}

func Gone(code, message string) *Error {
	return New(ErrGone, code, message)
}

func PayloadTooLarge(message string) *Error {
	return New(ErrPayloadTooLarge, "payload_too_large", message)
}

func RateLimited(retryAfterSeconds int, message string) *Error {
	return New(ErrRateLimited, "rate_limited", message).WithRetryAfter(retryAfterSeconds)
}

func AuthBusy() *Error {
	return New(ErrAuthBusy, "auth_busy", "Authentication service busy; please retry.").WithRetryAfter(authBusyRetryAfterSeconds)
}

func UpstreamBadGateway(code, message string) *Error {
	return New(ErrUpstreamBadGateway, code, message)
}

func UpstreamUnavailable(code, message string) *Error {
	return New(ErrUpstreamUnavailable, code, message)
}

// ErrorBody is the nested error object inside the canonical HTTP error envelope.
type ErrorBody struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	RequestID string `json:"requestId,omitempty"`
}

// Envelope is the canonical non-2xx HTTP error response envelope.
type Envelope struct {
	Error ErrorBody `json:"error"`
}

// HTTPMapping describes the HTTP response produced for a given error.
type HTTPMapping struct {
	Status     int
	Code       string
	Message    string
	RetryAfter int
	Extra      map[string]any
	Internal   bool
}

// IsClientCanceled reports whether err represents a client-canceled request context.
func IsClientCanceled(err error) bool {
	return errors.Is(err, context.Canceled)
}

// MapHTTP maps any error to a sanitized HTTPMapping suitable for HTTP responses.
func MapHTTP(err error, _ string) HTTPMapping {
	var appErr *Error
	if errors.As(err, &appErr) {
		status := appErr.Status
		if status == 0 {
			status = defaultStatusForKind(appErr.Kind)
		}
		code := appErr.Code
		if code == "" {
			code = defaultCodeForStatus(status)
		}
		msg := appErr.Message
		if msg == "" {
			msg = http.StatusText(status)
		}
		return HTTPMapping{
			Status:     status,
			Code:       code,
			Message:    msg,
			RetryAfter: appErr.RetryAfter,
			Extra:      maps.Clone(appErr.Extra),
			Internal:   status >= http.StatusInternalServerError && appErr.Kind == nil,
		}
	}

	if kind, ok := matchSentinel(err); ok {
		status := defaultStatusForKind(kind)
		return HTTPMapping{
			Status:  status,
			Code:    defaultCodeForStatus(status),
			Message: http.StatusText(status),
		}
	}

	return HTTPMapping{
		Status:   http.StatusInternalServerError,
		Code:     "internal_error",
		Message:  "Internal server error.",
		Internal: true,
	}
}

// WriteJSON writes the canonical JSON error envelope (plus any Extra fields) to w.
func WriteJSON(w http.ResponseWriter, err error, requestID string) HTTPMapping {
	mapped := MapHTTP(err, requestID)

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if requestID != "" {
		w.Header().Set("X-Request-ID", requestID)
	}
	if mapped.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(mapped.RetryAfter))
	}

	payload := map[string]any{
		"error": ErrorBody{
			Code:      mapped.Code,
			Message:   mapped.Message,
			RequestID: requestID,
		},
	}
	for k, v := range mapped.Extra {
		if k != "error" {
			payload[k] = v
		}
	}

	body, encErr := json.Marshal(payload)
	if encErr != nil {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"code":"internal_error","message":"Internal server error."}}`)) //nolint:errcheck // best-effort fallback on marshal failure
		return mapped
	}

	w.WriteHeader(mapped.Status)
	_, _ = w.Write(body) //nolint:errcheck // response write errors are handled by http.Server
	return mapped
}

var sentinelMappings = []struct {
	err    error
	status int
	code   string
}{
	{ErrInvalidInput, http.StatusBadRequest, "invalid_input"},
	{ErrUnauthorized, http.StatusUnauthorized, "unauthorized"},
	{ErrForbidden, http.StatusForbidden, "forbidden"},
	{ErrNotFound, http.StatusNotFound, "not_found"},
	{ErrConflict, http.StatusConflict, "conflict"},
	{ErrGone, http.StatusGone, "gone"},
	{ErrPayloadTooLarge, http.StatusRequestEntityTooLarge, "payload_too_large"},
	{ErrRateLimited, http.StatusTooManyRequests, "rate_limited"},
	{ErrAuthBusy, http.StatusServiceUnavailable, "auth_busy"},
	{ErrUpstreamBadGateway, http.StatusBadGateway, "upstream_bad_gateway"},
	{ErrUpstreamUnavailable, http.StatusServiceUnavailable, "plugin_unavailable"},
}

func matchSentinel(err error) (error, bool) {
	for _, m := range sentinelMappings {
		if errors.Is(err, m.err) {
			return m.err, true
		}
	}
	return nil, false
}

func defaultStatusForKind(kind error) int {
	for _, m := range sentinelMappings {
		if errors.Is(kind, m.err) {
			return m.status
		}
	}
	return http.StatusInternalServerError
}

func defaultCodeForStatus(status int) string {
	for _, m := range sentinelMappings {
		if m.status == status {
			return m.code
		}
	}
	return "internal_error"
}
