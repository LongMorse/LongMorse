package store

import (
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/secret"
)

// PasswordHash is an opaque wrapper around a stored password hash string so
// secrets are never accidentally logged or serialized to JSON/text.
type PasswordHash = secret.String

// NewPasswordHash constructs a validated PasswordHash from a non-empty hash string.
func NewPasswordHash(raw string) (PasswordHash, error) {
	if raw == "" {
		return PasswordHash{}, apperr.InvalidInput("empty_password_hash", "password hash must not be empty")
	}
	return secret.New(raw), nil
}
