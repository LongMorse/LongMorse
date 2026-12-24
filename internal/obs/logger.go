// Package obs provides structured JSON logging, audit events, and
// cooldown-throttled operational alert emission for LongMorse.
package obs

import (
	"context"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"
)

type requestIDKey struct{}

// WithRequestID stores a request ID in ctx.
func WithRequestID(ctx context.Context, requestID string) context.Context {
	return context.WithValue(ctx, requestIDKey{}, requestID)
}

// RequestIDFromContext retrieves the request ID stored in ctx, or "".
func RequestIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	id, ok := ctx.Value(requestIDKey{}).(string)
	if !ok {
		return ""
	}
	return id
}

type alertKey struct {
	event   string
	subject string
}

// Logger wraps slog with structured audit helpers and edge-triggered alert cooldowns.
type Logger struct {
	baseHandler slog.Handler
	slog        *slog.Logger
	now         func() time.Time
	mu          sync.Mutex
	lastAlerts  map[alertKey]time.Time
}

// NewLogger creates a JSON Logger writing to w (defaults to os.Stdout when nil).
func NewLogger(w io.Writer) *Logger {
	if w == nil {
		w = os.Stdout
	}
	handler := slog.NewJSONHandler(w, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	})
	return &Logger{
		baseHandler: handler,
		slog:        slog.New(handler),
		now:         time.Now,
		lastAlerts:  make(map[alertKey]time.Time),
	}
}

// WithNotifier attaches an optional asynchronous push-alert Notifier.
func (l *Logger) WithNotifier(n Notifier) *Logger {
	if n == nil {
		l.slog = slog.New(l.baseHandler)
		return l
	}
	l.slog = slog.New(&alertingHandler{next: l.baseHandler, notifier: n})
	return l
}

// WithClock overrides the clock used for alert cooldown evaluation (useful in tests).
func (l *Logger) WithClock(fn func() time.Time) *Logger {
	if fn != nil {
		l.now = fn
	}
	return l
}

// Info logs an informational structured event.
func (l *Logger) Info(msg string, args ...any) {
	l.slog.Info(msg, args...)
}

// Warn logs a warning structured event.
func (l *Logger) Warn(msg string, args ...any) {
	l.slog.Warn(msg, args...)
}

// Error logs an error structured event.
func (l *Logger) Error(msg string, args ...any) {
	l.slog.Error(msg, args...)
}

// Audit logs an authentication or administrative audit action.
func (l *Logger) Audit(action string, args ...any) {
	attrs := make([]any, 0, len(args)+4)
	attrs = append(attrs, "audit", true, "action", action)
	attrs = append(attrs, args...)
	l.slog.Info("audit", attrs...)
}

// Alert emits a structured `"alert": true` event if the per-(event, subject)
// cooldown has elapsed, returning true when emitted.
func (l *Logger) Alert(event, subject, msg string, cooldown time.Duration, args ...any) bool {
	now := l.now().UTC()
	key := alertKey{event: event, subject: subject}

	l.mu.Lock()
	last, seen := l.lastAlerts[key]
	if seen && cooldown > 0 && now.Sub(last) < cooldown {
		l.mu.Unlock()
		return false
	}
	l.lastAlerts[key] = now
	l.mu.Unlock()

	attrs := make([]any, 0, len(args)+6)
	attrs = append(attrs,
		"alert", true,
		"alert_event", event,
		"alert_subject", subject,
	)
	attrs = append(attrs, args...)
	l.slog.Error(msg, attrs...)
	return true
}

// ResetAlert clears any recorded cooldown for (event, subject) so the next
// failure condition fires immediately as an edge-triggered alert.
func (l *Logger) ResetAlert(event, subject string) {
	l.mu.Lock()
	delete(l.lastAlerts, alertKey{event: event, subject: subject})
	l.mu.Unlock()
}
