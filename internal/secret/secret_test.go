package secret_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/LongMorse/LongMorse/internal/secret"
)

func TestSecretRedactionAndRefusals(t *testing.T) {
	const raw = "super-sensitive-smtp-password-123"
	s := secret.New(raw)

	if s.IsZero() {
		t.Fatal("expected non-empty secret")
	}
	if !secret.New("").IsZero() {
		t.Fatal("expected empty secret to report IsZero() == true")
	}
	if s.Raw() != raw {
		t.Fatalf("Raw() = %q, want %q", s.Raw(), raw)
	}
	if got := fmt.Sprintf("%s %v %#v", s, s, s); strings.Contains(got, raw) || got != "[REDACTED] [REDACTED] [REDACTED]" {
		t.Fatalf("formatting leaked secret or failed to redact: %q", got)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("check", "pw", s)
	if strings.Contains(logBuf.String(), raw) || !strings.Contains(logBuf.String(), "[REDACTED]") {
		t.Fatalf("slog output leaked secret or missed redaction: %s", logBuf.String())
	}

	if _, err := json.Marshal(s); err == nil {
		t.Fatal("expected MarshalJSON to refuse serializing secret.String")
	}
	if _, err := s.MarshalText(); err == nil {
		t.Fatal("expected MarshalText to refuse serializing secret.String")
	}
}
