package store

import (
	"errors"
	"log/slog"

	"github.com/LongMorse/LongMorse/internal/apperr"
)

const redactedText = "[REDACTED]"

// PasswordHash is an opaque wrapper around a stored password hash string so
// secrets are never accidentally logged or serialized to JSON/text.
type PasswordHash struct {
	value string
}

// NewPasswordHash constructs a validated PasswordHash from a non-empty hash string.
func NewPasswordHash(raw string) (PasswordHash, error) {
	if raw == "" {
		return PasswordHash{}, apperr.InvalidInput("empty_password_hash", "password hash must not be empty")
	}
	return PasswordHash{value: raw}, nil
}

// Raw returns the underlying hash string for password verification or DB persistence.
func (h PasswordHash) Raw() string {
	return h.value
}

// IsZero reports whether the PasswordHash is empty.
func (h PasswordHash) IsZero() bool {
	return h.value == ""
}

// String implements fmt.Stringer without revealing the underlying hash.
func (h PasswordHash) String() string {
	return redactedText
}

// GoString implements fmt.GoStringer without revealing the underlying hash.
func (h PasswordHash) GoString() string {
	return redactedText
}

// LogValue implements slog.LogValuer without revealing the underlying hash.
func (h PasswordHash) LogValue() slog.Value {
	return slog.StringValue(redactedText)
}

// MarshalJSON refuses to serialize PasswordHash into JSON payloads.
func (h PasswordHash) MarshalJSON() ([]byte, error) {
	return nil, errors.New("PasswordHash cannot be marshaled to JSON")
}

// MarshalText refuses to serialize PasswordHash into text payloads.
func (h PasswordHash) MarshalText() ([]byte, error) {
	return nil, errors.New("PasswordHash cannot be marshaled to text")
}
