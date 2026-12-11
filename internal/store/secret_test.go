package store_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/LongMorse/LongMorse/internal/store"
)

func TestPasswordHashRedactionAndGuards(t *testing.T) {
	if _, err := store.NewPasswordHash(""); err == nil {
		t.Fatal("expected error for empty PasswordHash")
	}

	var zero store.PasswordHash
	if !zero.IsZero() {
		t.Fatal("expected zero value IsZero=true")
	}

	secret := "$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA"
	h, err := store.NewPasswordHash(secret)
	if err != nil {
		t.Fatalf("NewPasswordHash failed: %v", err)
	}
	if h.IsZero() || h.Raw() != secret {
		t.Fatalf("unexpected Raw() or IsZero()")
	}

	if got := fmt.Sprint(h); got != "[REDACTED]" {
		t.Fatalf("Sprint = %q, want [REDACTED]", got)
	}
	if got := fmt.Sprintf("%#v", h); got != "[REDACTED]" {
		t.Fatalf("GoString = %q, want [REDACTED]", got)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("check", "passwordHash", h)
	if strings.Contains(logBuf.String(), secret) || !strings.Contains(logBuf.String(), "[REDACTED]") {
		t.Fatalf("slog output leaked or missed redaction: %s", logBuf.String())
	}

	if _, err := json.Marshal(struct {
		Hash store.PasswordHash `json:"hash"`
	}{Hash: h}); err == nil {
		t.Fatal("expected json.Marshal to fail for PasswordHash")
	}

	if _, err := h.MarshalText(); err == nil {
		t.Fatal("expected MarshalText to fail for PasswordHash")
	}
}
