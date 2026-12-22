package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
	"golang.org/x/crypto/argon2"
)

var usernameRe = regexp.MustCompile(config.UsernamePattern)

// NormalizeUsername trims, lowercases, and validates raw against UsernamePattern.
func NormalizeUsername(raw string) (string, error) {
	norm := strings.ToLower(strings.TrimSpace(raw))
	if !usernameRe.MatchString(norm) {
		return "", apperr.InvalidInput("invalid_username", "username must be 3-64 characters matching [a-z0-9._-]")
	}
	return norm, nil
}

// NormalizeEmail trims, lowercases, and validates a bare email address.
func NormalizeEmail(raw string) (string, error) {
	norm := strings.ToLower(strings.TrimSpace(raw))
	if norm == "" || len(norm) > config.MaxEmailBytes || strings.ContainsAny(norm, "\r\n") {
		return "", apperr.InvalidInput("invalid_email", "please enter a valid email address")
	}
	addr, err := mail.ParseAddress(norm)
	if err != nil || addr.Name != "" || addr.Address != norm {
		return "", apperr.InvalidInput("invalid_email", "please enter a valid email address")
	}
	at := strings.LastIndexByte(norm, '@')
	if at <= 0 || at == len(norm)-1 || !strings.Contains(norm[at+1:], ".") {
		return "", apperr.InvalidInput("invalid_email", "please enter a valid email address")
	}
	return norm, nil
}

// ValidatePassword checks rune minimum and byte maximum without character-class rules.
func ValidatePassword(password string) error {
	if utf8.RuneCountInString(password) < config.MinPasswordRunes {
		return apperr.InvalidInput("invalid_password", fmt.Sprintf("password must be at least %d characters", config.MinPasswordRunes))
	}
	if len(password) > config.MaxPasswordBytes {
		return apperr.InvalidInput("invalid_password", fmt.Sprintf("password must be at most %d bytes", config.MaxPasswordBytes))
	}
	return nil
}

// PasswordHasher hashes and verifies Argon2id passwords under a bounded concurrency semaphore.
type PasswordHasher struct {
	sem            chan struct{}
	acquireTimeout time.Duration
	timeCost       uint32
	memoryKiB      uint32
	threads        uint8
	keyLen         uint32
	saltLen        int
	dummyHash      string
}

// NewPasswordHasher constructs a PasswordHasher using canonical server defaults.
func NewPasswordHasher() *PasswordHasher {
	return NewPasswordHasherWithOptions(
		config.Argon2MaxConcurrent,
		config.Argon2AcquireTimeout,
		config.Argon2MemoryKiB,
		config.Argon2Time,
		config.Argon2Threads,
	)
}

// NewPasswordHasherWithOptions constructs a PasswordHasher with explicit tuning (useful in tests).
func NewPasswordHasherWithOptions(maxConcurrent int, acquireTimeout time.Duration, memoryKiB, timeCost uint32, threads uint8) *PasswordHasher {
	if maxConcurrent <= 0 {
		maxConcurrent = config.Argon2MaxConcurrent
	}
	salt := make([]byte, config.Argon2SaltLen)
	dummyKey := argon2.IDKey([]byte("dummy-password-for-timing"), salt, timeCost, memoryKiB, threads, config.Argon2KeyLen)
	return &PasswordHasher{
		sem:            make(chan struct{}, maxConcurrent),
		acquireTimeout: acquireTimeout,
		timeCost:       timeCost,
		memoryKiB:      memoryKiB,
		threads:        threads,
		keyLen:         config.Argon2KeyLen,
		saltLen:        config.Argon2SaltLen,
		dummyHash:      formatPHC(timeCost, memoryKiB, threads, salt, dummyKey),
	}
}

// Hash generates a new Argon2id PasswordHash under the concurrency semaphore.
func (h *PasswordHasher) Hash(ctx context.Context, password string) (store.PasswordHash, error) {
	if err := ValidatePassword(password); err != nil {
		return store.PasswordHash{}, err
	}
	if err := h.acquire(ctx); err != nil {
		return store.PasswordHash{}, err
	}
	defer h.release()

	salt := make([]byte, h.saltLen)
	if _, err := rand.Read(salt); err != nil {
		return store.PasswordHash{}, fmt.Errorf("generate argon2 salt: %w", err)
	}
	key := argon2.IDKey([]byte(password), salt, h.timeCost, h.memoryKiB, h.threads, h.keyLen)
	return store.NewPasswordHash(formatPHC(h.timeCost, h.memoryKiB, h.threads, salt, key))
}

// Verify checks password against stored under the bounded Argon2id semaphore.
func (h *PasswordHasher) Verify(ctx context.Context, password string, stored store.PasswordHash) (bool, error) {
	if stored.IsZero() {
		return false, nil
	}
	mem, tCost, threads, salt, expected, err := parsePHC(stored.Raw())
	if err != nil {
		return false, err
	}
	if err := h.acquire(ctx); err != nil {
		return false, err
	}
	defer h.release()

	derived := argon2.IDKey([]byte(password), salt, tCost, mem, threads, uint32(len(expected)))
	return subtle.ConstantTimeCompare(derived, expected) == 1, nil
}

// VerifyDummy performs Argon2id work for unknown usernames so timing stays consistent.
func (h *PasswordHasher) VerifyDummy(ctx context.Context, password string) error {
	dummy, err := store.NewPasswordHash(h.dummyHash)
	if err != nil {
		return err
	}
	_, err = h.Verify(ctx, password, dummy)
	return err
}

func (h *PasswordHasher) acquire(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	timer := time.NewTimer(h.acquireTimeout)
	defer timer.Stop()

	select {
	case h.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return apperr.AuthBusy()
	}
}

func (h *PasswordHasher) release() {
	<-h.sem
}

func formatPHC(timeCost, memoryKiB uint32, threads uint8, salt, key []byte) string {
	b64Salt := base64.RawStdEncoding.EncodeToString(salt)
	b64Key := base64.RawStdEncoding.EncodeToString(key)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, memoryKiB, timeCost, threads, b64Salt, b64Key)
}

func parsePHC(encoded string) (memoryKiB, timeCost uint32, threads uint8, salt, key []byte, err error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return 0, 0, 0, nil, nil, fmt.Errorf("invalid argon2id PHC string")
	}
	if parts[2] != fmt.Sprintf("v=%d", argon2.Version) {
		return 0, 0, 0, nil, nil, fmt.Errorf("unsupported argon2id version %q", parts[2])
	}
	memoryKiB, timeCost, threads, err = parsePHCParams(parts[3])
	if err != nil {
		return 0, 0, 0, nil, nil, err
	}
	salt, err = base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return 0, 0, 0, nil, nil, fmt.Errorf("decode argon2 salt: %w", err)
	}
	key, err = base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return 0, 0, 0, nil, nil, fmt.Errorf("decode argon2 hash: %w", err)
	}
	return memoryKiB, timeCost, threads, salt, key, nil
}

func parsePHCParams(paramStr string) (memoryKiB, timeCost uint32, threads uint8, err error) {
	for _, kv := range strings.Split(paramStr, ",") {
		pair := strings.SplitN(kv, "=", 2)
		if len(pair) != 2 {
			return 0, 0, 0, fmt.Errorf("malformed argon2 param %q", kv)
		}
		val, parseErr := strconv.ParseUint(pair[1], 10, 32)
		if parseErr != nil {
			return 0, 0, 0, fmt.Errorf("invalid argon2 param %q: %w", kv, parseErr)
		}
		switch pair[0] {
		case "m":
			memoryKiB = uint32(val)
		case "t":
			timeCost = uint32(val)
		case "p":
			threads = uint8(val)
		default:
			return 0, 0, 0, fmt.Errorf("unknown argon2 param %q", pair[0])
		}
	}
	if memoryKiB == 0 || timeCost == 0 || threads == 0 {
		return 0, 0, 0, fmt.Errorf("missing required argon2 parameters")
	}
	return memoryKiB, timeCost, threads, nil
}
