package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/google/uuid"
)

// CreatePendingLocalUser inserts a pending local user, identity, and verification
// token in a single transaction. Expired pending rows colliding on username or
// email are reclaimed first. Re-submitting an unexpired pending username with the
// matching normalized email invokes allowResend to decide whether to insert an
// additional verification token (preserving prior unused tokens and the original
// password hash).
func (s *Store) CreatePendingLocalUser(
	ctx context.Context,
	username, email string,
	passwordHash store.PasswordHash,
	verifyTokenHash string,
	now, expiresAt time.Time,
	allowResend func() bool,
) (_ store.User, retErr error) {
	if passwordHash.IsZero() {
		return store.User{}, apperr.InvalidInput("empty_password_hash", "password hash is required")
	}
	nowUTC := now.UTC()
	expiresUTC := expiresAt.UTC()
	nowTS := formatTS(nowUTC)
	expiresTS := formatTS(expiresUTC)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.User{}, fmt.Errorf("begin create pending user: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	// Reclaim expired pending rows colliding on username or email.
	if _, err := tx.ExecContext(ctx, `
DELETE FROM users
WHERE status = ?
  AND (username = ? OR email = ?)
  AND NOT EXISTS (
    SELECT 1 FROM email_verification_tokens t
    WHERE t.user_id = users.user_id
      AND t.purpose = ?
      AND t.expires_at > ?
  )`, store.StatusPending, username, email, store.TokenPurposeVerifyEmail, nowTS); err != nil {
		return store.User{}, fmt.Errorf("reclaim expired pending users: %w", err)
	}

	// Check username collision.
	existingUser, err := queryUserByFieldTx(ctx, tx, "username", username)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return store.User{}, err
	}
	if err == nil {
		return handleUsernameCollisionTx(ctx, tx, existingUser, email, verifyTokenHash, expiresTS, allowResend)
	}

	// Check email collision.
	if err := checkEmailCollisionTx(ctx, tx, email); err != nil {
		return store.User{}, err
	}

	userID := uuid.NewString()
	identityID := uuid.NewString()
	if err := insertPendingUserRowsTx(ctx, tx, userID, identityID, username, email, passwordHash.Raw(), verifyTokenHash, nowTS, expiresTS); err != nil {
		return store.User{}, err
	}

	if err := tx.Commit(); err != nil {
		return store.User{}, fmt.Errorf("commit create pending user: %w", err)
	}
	return store.User{
		UserID:    userID,
		Username:  username,
		Role:      store.RoleUser,
		Status:    store.StatusPending,
		Email:     email,
		CreatedAt: nowUTC,
		UpdatedAt: nowUTC,
	}, nil
}

func handleUsernameCollisionTx(
	ctx context.Context,
	tx *sql.Tx,
	existingUser store.User,
	email, verifyTokenHash, expiresTS string,
	allowResend func() bool,
) (store.User, error) {
	if existingUser.Status != store.StatusPending || existingUser.Email != email {
		return store.User{}, apperr.Conflict("username_taken", "username is already taken")
	}
	if allowResend == nil || !allowResend() {
		return existingUser, store.ErrPendingResendThrottled
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO email_verification_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)`,
		verifyTokenHash, existingUser.UserID, store.TokenPurposeVerifyEmail, expiresTS,
	); err != nil {
		return store.User{}, fmt.Errorf("insert resend verify token: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return store.User{}, fmt.Errorf("commit resend verify token: %w", err)
	}
	return existingUser, store.ErrPendingResent
}

func checkEmailCollisionTx(ctx context.Context, tx *sql.Tx, email string) error {
	var emailOwner string
	err := tx.QueryRowContext(ctx, `SELECT user_id FROM users WHERE email = ?`, email).Scan(&emailOwner)
	if err == nil {
		return store.ErrEmailTaken
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("check email collision: %w", err)
	}
	return nil
}

func insertPendingUserRowsTx(
	ctx context.Context,
	tx *sql.Tx,
	userID, identityID, username, email, pwHash, verifyTokenHash, nowTS, expiresTS string,
) error {
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO users (user_id, username, role, status, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		userID, username, store.RoleUser, store.StatusPending, email, nowTS, nowTS,
	); err != nil {
		if isUniqueConstraintErr(err) {
			return apperr.Conflict("username_taken", "username is already taken")
		}
		return fmt.Errorf("insert pending user: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO auth_identities (id, user_id, provider, subject, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		identityID, userID, store.ProviderLocal, username, pwHash, nowTS,
	); err != nil {
		return fmt.Errorf("insert pending auth_identity: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO email_verification_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)`,
		verifyTokenHash, userID, store.TokenPurposeVerifyEmail, expiresTS,
	); err != nil {
		return fmt.Errorf("insert verify email token: %w", err)
	}
	return nil
}

// DeletePendingUser removes a pending user row (used to roll back on SMTP failure).
func (s *Store) DeletePendingUser(ctx context.Context, userID string) error {
	if _, err := s.db.ExecContext(ctx,
		`DELETE FROM users WHERE user_id = ? AND status = ?`,
		userID, store.StatusPending,
	); err != nil {
		return fmt.Errorf("delete pending user: %w", err)
	}
	return nil
}

// ConsumeVerifyEmailToken atomically marks a verification token used, activates
// the pending user, and invalidates any other unused verify_email tokens for that user.
func (s *Store) ConsumeVerifyEmailToken(ctx context.Context, tokenHash string, now time.Time) (_ store.User, retErr error) {
	nowUTC := now.UTC()
	nowTS := formatTS(nowUTC)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.User{}, fmt.Errorf("begin consume verify token: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	var userID string
	err = tx.QueryRowContext(ctx, `
SELECT t.user_id
FROM email_verification_tokens t
JOIN users u ON u.user_id = t.user_id
WHERE t.token_hash = ?
  AND t.purpose = ?
  AND t.used_at IS NULL
  AND t.expires_at > ?
  AND u.status = ?`,
		tokenHash, store.TokenPurposeVerifyEmail, nowTS, store.StatusPending,
	).Scan(&userID)
	if errors.Is(err, sql.ErrNoRows) {
		return store.User{}, apperr.InvalidInput("invalid_or_expired_token", "verification token is invalid or expired")
	}
	if err != nil {
		return store.User{}, fmt.Errorf("query verify email token: %w", err)
	}

	if _, err := tx.ExecContext(ctx,
		`UPDATE email_verification_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL`,
		nowTS, userID, store.TokenPurposeVerifyEmail,
	); err != nil {
		return store.User{}, fmt.Errorf("mark verify tokens used: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE users SET status = ?, email_verified_at = ?, updated_at = ? WHERE user_id = ?`,
		store.StatusActive, nowTS, nowTS, userID,
	); err != nil {
		return store.User{}, fmt.Errorf("activate verified user: %w", err)
	}

	u, err := queryUserByFieldTx(ctx, tx, "user_id", userID)
	if err != nil {
		return store.User{}, err
	}
	if err := tx.Commit(); err != nil {
		return store.User{}, fmt.Errorf("commit consume verify token: %w", err)
	}
	return u, nil
}

// GetActiveUserByIdentifierWithEmail looks up an active user with a non-empty
// email address by normalized email (if identifier contains "@") or username.
func (s *Store) GetActiveUserByIdentifierWithEmail(ctx context.Context, identifier string) (store.User, error) {
	col := "username"
	if strings.Contains(identifier, "@") {
		col = "email"
	}
	q := fmt.Sprintf(
		`SELECT user_id, username, role, status, COALESCE(email, ''), email_verified_at, created_at, updated_at FROM users WHERE %s = ? AND status = ? AND email IS NOT NULL AND email != ''`,
		col,
	)
	var (
		u                   store.User
		verifiedTS          sql.NullString
		createdTS, updateTS string
	)
	err := s.db.QueryRowContext(ctx, q, identifier, store.StatusActive).Scan(
		&u.UserID, &u.Username, &u.Role, &u.Status, &u.Email, &verifiedTS, &createdTS, &updateTS,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return store.User{}, apperr.ErrNotFound
	}
	if err != nil {
		return store.User{}, fmt.Errorf("query active user by %s: %w", col, err)
	}
	if err := applyUserTimestamps(&u, verifiedTS, createdTS, updateTS); err != nil {
		return store.User{}, err
	}
	return u, nil
}

// CreatePasswordResetToken invalidates prior unused password_reset tokens for
// userID and inserts the new hashed reset token.
func (s *Store) CreatePasswordResetToken(ctx context.Context, userID, tokenHash string, now, expiresAt time.Time) (retErr error) {
	nowTS := formatTS(now.UTC())
	expiresTS := formatTS(expiresAt.UTC())

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin create password reset token: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	if _, err := tx.ExecContext(ctx,
		`UPDATE email_verification_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL`,
		nowTS, userID, store.TokenPurposePasswordReset,
	); err != nil {
		return fmt.Errorf("invalidate prior reset tokens: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO email_verification_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)`,
		tokenHash, userID, store.TokenPurposePasswordReset, expiresTS,
	); err != nil {
		return fmt.Errorf("insert password reset token: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit create password reset token: %w", err)
	}
	return nil
}

// ConsumePasswordResetToken atomically consumes a reset token, updates the local
// Argon2id password hash, and revokes all active sessions for the user.
func (s *Store) ConsumePasswordResetToken(ctx context.Context, tokenHash string, newHash store.PasswordHash, now time.Time) (_ store.User, retErr error) {
	if newHash.IsZero() {
		return store.User{}, apperr.InvalidInput("empty_password_hash", "password hash is required")
	}
	nowTS := formatTS(now.UTC())

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.User{}, fmt.Errorf("begin consume reset token: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	var userID string
	err = tx.QueryRowContext(ctx, `
SELECT t.user_id
FROM email_verification_tokens t
JOIN users u ON u.user_id = t.user_id
WHERE t.token_hash = ?
  AND t.purpose = ?
  AND t.used_at IS NULL
  AND t.expires_at > ?
  AND u.status = ?`,
		tokenHash, store.TokenPurposePasswordReset, nowTS, store.StatusActive,
	).Scan(&userID)
	if errors.Is(err, sql.ErrNoRows) {
		return store.User{}, apperr.InvalidInput("invalid_or_expired_token", "reset token is invalid or expired")
	}
	if err != nil {
		return store.User{}, fmt.Errorf("query password reset token: %w", err)
	}

	if _, err := tx.ExecContext(ctx,
		`UPDATE email_verification_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL`,
		nowTS, userID, store.TokenPurposePasswordReset,
	); err != nil {
		return store.User{}, fmt.Errorf("mark reset tokens used: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE auth_identities SET password_hash = ? WHERE user_id = ? AND provider = ?`,
		newHash.Raw(), userID, store.ProviderLocal,
	); err != nil {
		return store.User{}, fmt.Errorf("update reset password hash: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE users SET updated_at = ? WHERE user_id = ?`,
		nowTS, userID,
	); err != nil {
		return store.User{}, fmt.Errorf("touch user updated_at on reset: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`,
		nowTS, userID,
	); err != nil {
		return store.User{}, fmt.Errorf("revoke sessions on reset: %w", err)
	}

	u, err := queryUserByFieldTx(ctx, tx, "user_id", userID)
	if err != nil {
		return store.User{}, err
	}
	if err := tx.Commit(); err != nil {
		return store.User{}, fmt.Errorf("commit consume reset token: %w", err)
	}
	return u, nil
}

// SweepPendingAndTokens deletes expired pending users (with no unexpired verify_email
// token) and expired or retention-past used tokens.
func (s *Store) SweepPendingAndTokens(ctx context.Context, now, usedTokenCutoff time.Time) (usersDeleted, tokensDeleted int64, err error) {
	nowTS := formatTS(now.UTC())
	cutoffTS := formatTS(usedTokenCutoff.UTC())

	uRes, err := s.db.ExecContext(ctx, `
DELETE FROM users
WHERE status = ?
  AND NOT EXISTS (
    SELECT 1 FROM email_verification_tokens t
    WHERE t.user_id = users.user_id
      AND t.purpose = ?
      AND t.expires_at > ?
  )`, store.StatusPending, store.TokenPurposeVerifyEmail, nowTS)
	if err != nil {
		return 0, 0, fmt.Errorf("sweep expired pending users: %w", err)
	}
	usersDeleted, err = uRes.RowsAffected()
	if err != nil {
		return 0, 0, fmt.Errorf("sweep pending users rows affected: %w", err)
	}

	tRes, err := s.db.ExecContext(ctx, `
DELETE FROM email_verification_tokens
WHERE expires_at <= ?
   OR (used_at IS NOT NULL AND used_at <= ?)`,
		nowTS, cutoffTS)
	if err != nil {
		return usersDeleted, 0, fmt.Errorf("sweep email tokens: %w", err)
	}
	tokensDeleted, err = tRes.RowsAffected()
	if err != nil {
		return usersDeleted, 0, fmt.Errorf("sweep email tokens rows affected: %w", err)
	}
	return usersDeleted, tokensDeleted, nil
}

func queryUserByFieldTx(ctx context.Context, tx *sql.Tx, col, val string) (store.User, error) {
	q := fmt.Sprintf(
		`SELECT user_id, username, role, status, COALESCE(email, ''), email_verified_at, created_at, updated_at FROM users WHERE %s = ?`,
		col,
	)
	var (
		u                   store.User
		verifiedTS          sql.NullString
		createdTS, updateTS string
	)
	err := tx.QueryRowContext(ctx, q, val).Scan(
		&u.UserID, &u.Username, &u.Role, &u.Status, &u.Email, &verifiedTS, &createdTS, &updateTS,
	)
	if err != nil {
		return store.User{}, err
	}
	if err := applyUserTimestamps(&u, verifiedTS, createdTS, updateTS); err != nil {
		return store.User{}, err
	}
	return u, nil
}
