package obs_test

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/obs"
)

func TestLoggerAuditAndLevels(t *testing.T) {
	var buf bytes.Buffer
	logger := obs.NewLogger(&buf)

	logger.Info("boot", "listen", ":8080")
	logger.Warn("cache_miss", "plugin", "sample-text")
	logger.Error("upstream_failed", "status", 502)
	logger.Audit("user_create", "username", "alice", "role", "user")

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("got %d log lines, want 4:\n%s", len(lines), buf.String())
	}

	var auditEntry map[string]any
	if err := json.Unmarshal([]byte(lines[3]), &auditEntry); err != nil {
		t.Fatalf("unmarshal audit log: %v", err)
	}
	if auditEntry["audit"] != true || auditEntry["action"] != "user_create" || auditEntry["username"] != "alice" {
		t.Fatalf("unexpected audit entry: %+v", auditEntry)
	}
}

func TestLoggerAlertCooldownAndReset(t *testing.T) {
	var buf bytes.Buffer
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	logger := obs.NewLogger(&buf).WithClock(func() time.Time { return now })

	cooldown := 24 * time.Hour
	if !logger.Alert("thread_quota_80", "u-1", "user reached 80% active thread quota", cooldown, "active", 800) {
		t.Fatal("expected first alert to emit")
	}
	if logger.Alert("thread_quota_80", "u-1", "duplicate within cooldown", cooldown) {
		t.Fatal("expected second alert within cooldown to be suppressed")
	}
	if !logger.Alert("thread_quota_80", "u-2", "different subject should emit", cooldown) {
		t.Fatal("expected distinct subject alert to emit")
	}

	now = now.Add(24*time.Hour + time.Second)
	if !logger.Alert("thread_quota_80", "u-1", "re-emit after cooldown", cooldown) {
		t.Fatal("expected alert to re-emit after cooldown elapsed")
	}

	logger.ResetAlert("thread_quota_80", "u-1")
	if !logger.Alert("thread_quota_80", "u-1", "edge-triggered after reset", cooldown) {
		t.Fatal("expected alert to emit immediately after ResetAlert")
	}

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("got %d alert lines, want 4", len(lines))
	}
	var entry map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &entry); err != nil {
		t.Fatalf("unmarshal alert line: %v", err)
	}
	if entry["alert"] != true || entry["alert_event"] != "thread_quota_80" || entry["alert_subject"] != "u-1" {
		t.Fatalf("unexpected alert payload: %+v", entry)
	}
}

func TestRequestIDContext(t *testing.T) {
	if obs.RequestIDFromContext(nil) != "" { //nolint:staticcheck // deliberately testing nil context safety
		t.Fatal("expected empty string for nil context")
	}
	ctx := context.Background()
	if obs.RequestIDFromContext(ctx) != "" {
		t.Fatal("expected empty string when missing")
	}
	ctx = obs.WithRequestID(ctx, "req-xyz")
	if got := obs.RequestIDFromContext(ctx); got != "req-xyz" {
		t.Fatalf("got %q, want req-xyz", got)
	}
}
