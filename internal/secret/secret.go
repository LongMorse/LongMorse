// Package secret provides a stdlib-only opaque string wrapper whose formatting
// and marshaling methods redact or refuse to emit the underlying value.
package secret

import (
	"errors"
	"log/slog"
)

const redactedText = "[REDACTED]"

// String wraps a sensitive string so it is never accidentally logged or
// serialized to JSON or text.
type String struct {
	value string
}

// New wraps raw in a redacted String.
func New(raw string) String {
	return String{value: raw}
}

// Raw returns the underlying secret value for explicit use.
func (s String) Raw() string {
	return s.value
}

// IsZero reports whether the wrapped string is empty.
func (s String) IsZero() bool {
	return s.value == ""
}

// String implements fmt.Stringer without revealing the underlying secret.
func (s String) String() string {
	return redactedText
}

// GoString implements fmt.GoStringer without revealing the underlying secret.
func (s String) GoString() string {
	return redactedText
}

// LogValue implements slog.LogValuer without revealing the underlying secret.
func (s String) LogValue() slog.Value {
	return slog.StringValue(redactedText)
}

// MarshalJSON refuses to serialize String into JSON payloads.
func (s String) MarshalJSON() ([]byte, error) {
	return nil, errors.New("secret.String cannot be marshaled to JSON")
}

// MarshalText refuses to serialize String into text payloads.
func (s String) MarshalText() ([]byte, error) {
	return nil, errors.New("secret.String cannot be marshaled to text")
}
