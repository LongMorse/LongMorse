// Package store defines storage domain models and narrow repository
// interfaces separating application services from database dialects.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// Sentinel errors returned by RegistrationStore operations.
var (
	ErrEmailTaken             = errors.New("email address is already registered")
	ErrPendingResent          = errors.New("pending registration verification email resent")
	ErrPendingResendThrottled = errors.New("pending registration resend throttled")
)

// User roles, account statuses, auth identity providers, and email token purposes.
const (
	RoleUser  = "user"
	RoleAdmin = "admin"

	StatusActive   = "active"
	StatusDisabled = "disabled"
	StatusPending  = "pending"

	ProviderLocal = "local"

	TokenPurposeVerifyEmail   = "verify_email"
	TokenPurposePasswordReset = "password_reset"
)

// User represents a persisted LongMorse account.
type User struct {
	UserID          string     `json:"userId"`
	Username        string     `json:"username"`
	Role            string     `json:"role"`
	Status          string     `json:"status"`
	Email           string     `json:"email,omitempty"`
	EmailVerifiedAt *time.Time `json:"emailVerifiedAt,omitempty"`
	CreatedAt       time.Time  `json:"createdAt"`
	UpdatedAt       time.Time  `json:"updatedAt"`
}

// UserWithAuth bundles a User with its local PasswordHash for login verification.
type UserWithAuth struct {
	User         User
	PasswordHash PasswordHash
}

// SessionPrincipal represents an authenticated session resolved from a session token hash.
type SessionPrincipal struct {
	SessionHash string
	UserID      string
	Username    string
	Role        string
	Status      string
	ExpiresAt   time.Time
}

// GrantFilter scopes ListGrants queries by optional userID and/or pluginID.
type GrantFilter struct {
	UserID   string
	PluginID string
}

// PluginGrant represents an explicit per-user authorization grant for a plugin.
type PluginGrant struct {
	PluginID  string    `json:"pluginId"`
	UserID    string    `json:"userId"`
	Username  string    `json:"username"`
	Note      string    `json:"note"`
	GrantedAt time.Time `json:"grantedAt"`
}

// DeprovisionCounts reports SQLite rows purged when deprovisioning a retired plugin.
type DeprovisionCounts struct {
	GrantsDeleted int64 `json:"grantsDeleted"`
	OutboxDeleted int64 `json:"outboxDeleted"`
}

// SettingsRecord holds user_settings sync state.
type SettingsRecord struct {
	Revision    int64           `json:"revision"`
	PayloadJSON json.RawMessage `json:"payloadJson"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

// ThreadRecord holds one listening_threads row (active or soft-deleted tombstone).
type ThreadRecord struct {
	ID          string          `json:"id"`
	Revision    int64           `json:"revision"`
	PayloadJSON json.RawMessage `json:"payloadJson"`
	DeletedAt   *time.Time      `json:"deletedAt,omitempty"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

// Deleted reports whether the thread record is currently a soft-deleted tombstone.
func (r ThreadRecord) Deleted() bool {
	return r.DeletedAt != nil
}

// ThreadPutResult reports either an accepted write or a 412 conflict snapshot.
type ThreadPutResult struct {
	Record            ThreadRecord
	Conflict          *ThreadRecord
	CrossedQuotaAlert bool
}

// ThreadDeleteResult reports either a completed soft-delete or a 412 conflict snapshot.
type ThreadDeleteResult struct {
	Conflict *ThreadRecord
}

// CleanupJob represents one row in plugin_cleanup_outbox.
type CleanupJob struct {
	CleanupID     int64      `json:"cleanupId"`
	PluginID      string     `json:"pluginId"`
	UserID        string     `json:"userId"`
	Attempts      int        `json:"attempts"`
	NextAttemptAt time.Time  `json:"nextAttemptAt"`
	LockedUntil   *time.Time `json:"lockedUntil,omitempty"`
	LastError     string     `json:"lastError"`
	CreatedAt     time.Time  `json:"createdAt"`
}

// UserStore manages users and local authentication identities.
type UserStore interface {
	CreateLocalUser(ctx context.Context, username, role string, passwordHash PasswordHash) (User, error)
	GetUserByUsername(ctx context.Context, username string) (UserWithAuth, error)
	GetUserByID(ctx context.Context, userID string) (User, error)
	ListUsers(ctx context.Context) ([]User, error)
	SetUserStatus(ctx context.Context, userID, status string) error
	SetUserEmail(ctx context.Context, userID, email string) error
	UpdateLocalPassword(ctx context.Context, userID string, passwordHash PasswordHash) error
	DeleteUserAndEnqueueCleanup(ctx context.Context, userID string, cleanupPluginIDs []string, now time.Time) ([]CleanupJob, error)
}

// SessionStore manages sliding browser sessions.
type SessionStore interface {
	CreateSession(ctx context.Context, sessionHash, userID string, now, expiresAt time.Time) error
	GetSession(ctx context.Context, sessionHash string, now time.Time) (SessionPrincipal, error)
	ExtendSession(ctx context.Context, sessionHash string, newExpiresAt time.Time) error
	RevokeSession(ctx context.Context, sessionHash string, now time.Time) error
	RevokeOtherSessions(ctx context.Context, userID, keepSessionHash string, now time.Time) error
	SweepExpiredSessions(ctx context.Context, now, revokedCutoff time.Time) (int64, error)
}

// GrantStore manages per-user plugin authorization grants and retired-plugin cleanup.
type GrantStore interface {
	ListGrants(ctx context.Context, filter GrantFilter) ([]PluginGrant, error)
	HasActiveGrant(ctx context.Context, pluginID, userID string) (bool, error)
	GrantPlugin(ctx context.Context, pluginID, userID, note string, now time.Time) error
	RevokePluginAndEnqueueCleanup(ctx context.Context, pluginID, userID string, enqueue bool, now time.Time) (*CleanupJob, error)
	ListOrphanedPluginIDs(ctx context.Context, configuredIDs map[string]bool) ([]string, error)
	DeprovisionPlugin(ctx context.Context, pluginID string) (DeprovisionCounts, error)
}

// SyncStore manages synced settings and per-thread ETag/revision persistence.
type SyncStore interface {
	GetSettings(ctx context.Context, userID string) (SettingsRecord, error)
	PutSettings(ctx context.Context, userID string, payloadJSON []byte, now time.Time) (SettingsRecord, error)
	ListActiveThreads(ctx context.Context, userID string) ([]ThreadRecord, error)
	GetThread(ctx context.Context, userID, threadID string) (ThreadRecord, error)
	PutThread(ctx context.Context, userID, threadID string, expectedRev int64, payloadJSON []byte, maxActive, maxTotal int, now time.Time) (ThreadPutResult, error)
	DeleteThread(ctx context.Context, userID, threadID string, expectedRev *int64, now time.Time) (ThreadDeleteResult, error)
	SweepTombstones(ctx context.Context, deletedBefore time.Time) (int64, error)
}

// CleanupOutboxStore manages durable DELETE /v1/users/{userId} outbox jobs.
type CleanupOutboxStore interface {
	ClaimDue(ctx context.Context, limit int, now, lockUntil time.Time) ([]CleanupJob, error)
	MarkSuccess(ctx context.Context, cleanupID int64) error
	MarkRetry(ctx context.Context, cleanupID int64, nextAttemptAt time.Time, lastError string) error
	HasActiveLease(ctx context.Context, pluginID, userID string, now time.Time) (bool, error)
	ListPending(ctx context.Context) ([]CleanupJob, error)
}

// RegistrationStore manages self-registration pending users, email verification
// tokens, and password-reset tokens.
type RegistrationStore interface {
	CreatePendingLocalUser(ctx context.Context, username, email string, passwordHash PasswordHash, verifyTokenHash string, now, expiresAt time.Time, allowResend func() bool) (User, error)
	DeletePendingUser(ctx context.Context, userID string) error
	ConsumeVerifyEmailToken(ctx context.Context, tokenHash string, now time.Time) (User, error)
	GetActiveUserByIdentifierWithEmail(ctx context.Context, identifier string) (User, error)
	CreatePasswordResetToken(ctx context.Context, userID, tokenHash string, now, expiresAt time.Time) error
	ConsumePasswordResetToken(ctx context.Context, tokenHash string, newHash PasswordHash, now time.Time) (User, error)
	SweepPendingAndTokens(ctx context.Context, now, usedTokenCutoff time.Time) (usersDeleted, tokensDeleted int64, err error)
}

// HoneypotBlock records a single blocked client IP and its expiry timestamp.
type HoneypotBlock struct {
	IP        string    `json:"ip"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// HoneypotStore persists IP blocks triggered by accessing LONGMORSE_HONEYPOT_PATH.
type HoneypotStore interface {
	ListActiveHoneypotBlocks(ctx context.Context, now time.Time) ([]HoneypotBlock, error)
	UpsertHoneypotBlock(ctx context.Context, ip string, expiresAt time.Time) error
	DeleteHoneypotBlock(ctx context.Context, ip string) error
	ClearHoneypotBlocks(ctx context.Context) (int64, error)
	SweepExpiredHoneypotBlocks(ctx context.Context, now time.Time) (int64, error)
}
