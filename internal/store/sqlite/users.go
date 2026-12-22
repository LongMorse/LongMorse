package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/google/uuid"
)

// CreateLocalUser creates a user and its local password identity in one transaction.
func (s *Store) CreateLocalUser(ctx context.Context, username, role string, passwordHash store.PasswordHash) (_ store.User, retErr error) {
	if passwordHash.IsZero() {
		return store.User{}, apperr.InvalidInput("empty_password_hash", "password hash is required")
	}
	now := s.now().UTC()
	nowTS := formatTS(now)
	userID := uuid.NewString()
	identityID := uuid.NewString()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.User{}, fmt.Errorf("begin create local user: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO users (user_id, username, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		userID, username, role, store.StatusActive, nowTS, nowTS,
	); err != nil {
		if isUniqueConstraintErr(err) {
			return store.User{}, apperr.Conflict("username_taken", "username is already taken")
		}
		return store.User{}, fmt.Errorf("insert user: %w", err)
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO auth_identities (id, user_id, provider, subject, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		identityID, userID, store.ProviderLocal, username, passwordHash.Raw(), nowTS,
	); err != nil {
		if isUniqueConstraintErr(err) {
			return store.User{}, apperr.Conflict("identity_exists", "local identity already exists")
		}
		return store.User{}, fmt.Errorf("insert auth_identity: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return store.User{}, fmt.Errorf("commit create local user: %w", err)
	}

	return store.User{
		UserID:    userID,
		Username:  username,
		Role:      role,
		Status:    store.StatusActive,
		CreatedAt: now,
		UpdatedAt: now,
	}, nil
}

// GetUserByUsername fetches a user and its local PasswordHash by normalized username.
func (s *Store) GetUserByUsername(ctx context.Context, username string) (store.UserWithAuth, error) {
	const q = `
SELECT u.user_id, u.username, u.role, u.status, COALESCE(u.email, ''), u.email_verified_at, u.created_at, u.updated_at, COALESCE(a.password_hash, '')
FROM users u
LEFT JOIN auth_identities a ON a.user_id = u.user_id AND a.provider = ?
WHERE u.username = ?`

	var (
		u                   store.User
		verifiedTS          sql.NullString
		createdTS, updateTS string
		rawHash             string
	)
	err := s.db.QueryRowContext(ctx, q, store.ProviderLocal, username).Scan(
		&u.UserID, &u.Username, &u.Role, &u.Status, &u.Email, &verifiedTS, &createdTS, &updateTS, &rawHash,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return store.UserWithAuth{}, apperr.NotFound("user not found")
	}
	if err != nil {
		return store.UserWithAuth{}, fmt.Errorf("query user by username: %w", err)
	}
	if err := applyUserTimestamps(&u, verifiedTS, createdTS, updateTS); err != nil {
		return store.UserWithAuth{}, err
	}

	var hash store.PasswordHash
	if rawHash != "" {
		if hash, err = store.NewPasswordHash(rawHash); err != nil {
			return store.UserWithAuth{}, err
		}
	}
	return store.UserWithAuth{User: u, PasswordHash: hash}, nil
}

// GetUserByID fetches a user by immutable userID.
func (s *Store) GetUserByID(ctx context.Context, userID string) (store.User, error) {
	const q = `SELECT user_id, username, role, status, COALESCE(email, ''), email_verified_at, created_at, updated_at FROM users WHERE user_id = ?`
	var (
		u                   store.User
		verifiedTS          sql.NullString
		createdTS, updateTS string
	)
	err := s.db.QueryRowContext(ctx, q, userID).Scan(
		&u.UserID, &u.Username, &u.Role, &u.Status, &u.Email, &verifiedTS, &createdTS, &updateTS,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return store.User{}, apperr.NotFound("user not found")
	}
	if err != nil {
		return store.User{}, fmt.Errorf("query user by id: %w", err)
	}
	if err := applyUserTimestamps(&u, verifiedTS, createdTS, updateTS); err != nil {
		return store.User{}, err
	}
	return u, nil
}

// ListUsers returns all users ordered by username.
func (s *Store) ListUsers(ctx context.Context) (_ []store.User, retErr error) {
	const q = `SELECT user_id, username, role, status, COALESCE(email, ''), email_verified_at, created_at, updated_at FROM users ORDER BY username ASC`
	rows, err := s.db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("list users: %w", err)
	}
	defer closeRows(rows, &retErr)

	var users []store.User
	for rows.Next() {
		var (
			u                   store.User
			verifiedTS          sql.NullString
			createdTS, updateTS string
		)
		if err := rows.Scan(&u.UserID, &u.Username, &u.Role, &u.Status, &u.Email, &verifiedTS, &createdTS, &updateTS); err != nil {
			return nil, fmt.Errorf("scan user: %w", err)
		}
		if err := applyUserTimestamps(&u, verifiedTS, createdTS, updateTS); err != nil {
			return nil, err
		}
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate users: %w", err)
	}
	return users, nil
}

func applyUserTimestamps(u *store.User, verifiedTS sql.NullString, createdTS, updateTS string) error {
	var err error
	if verifiedTS.Valid && verifiedTS.String != "" {
		t, err := parseTS(verifiedTS.String)
		if err != nil {
			return err
		}
		u.EmailVerifiedAt = &t
	}
	if u.CreatedAt, err = parseTS(createdTS); err != nil {
		return err
	}
	if u.UpdatedAt, err = parseTS(updateTS); err != nil {
		return err
	}
	return nil
}

// SetUserStatus updates a user's active/disabled status.
func (s *Store) SetUserStatus(ctx context.Context, userID, status string) error {
	res, err := s.db.ExecContext(ctx,
		`UPDATE users SET status = ?, updated_at = ? WHERE user_id = ?`,
		status, formatTS(s.now()), userID,
	)
	if err != nil {
		return fmt.Errorf("update user status: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("user status rows affected: %w", err)
	}
	if n == 0 {
		return apperr.NotFound("user not found")
	}
	return nil
}

// SetUserEmail sets (or clears when empty) a user's email address. Setting a
// non-empty email marks email_verified_at to now; clearing it resets both columns to NULL.
func (s *Store) SetUserEmail(ctx context.Context, userID, email string) error {
	nowTS := formatTS(s.now().UTC())
	var (
		res sql.Result
		err error
	)
	if email == "" {
		res, err = s.db.ExecContext(ctx,
			`UPDATE users SET email = NULL, email_verified_at = NULL, updated_at = ? WHERE user_id = ?`,
			nowTS, userID,
		)
	} else {
		res, err = s.db.ExecContext(ctx,
			`UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE user_id = ?`,
			email, nowTS, nowTS, userID,
		)
	}
	if err != nil {
		if isUniqueConstraintErr(err) {
			return apperr.Conflict("email_taken", "email address is already assigned to another user")
		}
		return fmt.Errorf("update user email: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("user email rows affected: %w", err)
	}
	if n == 0 {
		return apperr.NotFound("user not found")
	}
	return nil
}

// UpdateLocalPassword replaces a user's local Argon2id password hash.
func (s *Store) UpdateLocalPassword(ctx context.Context, userID string, passwordHash store.PasswordHash) (retErr error) {
	if passwordHash.IsZero() {
		return apperr.InvalidInput("empty_password_hash", "password hash is required")
	}
	nowTS := formatTS(s.now())

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin update local password: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	res, err := tx.ExecContext(ctx,
		`UPDATE auth_identities SET password_hash = ? WHERE user_id = ? AND provider = ?`,
		passwordHash.Raw(), userID, store.ProviderLocal,
	)
	if err != nil {
		return fmt.Errorf("update auth_identities password: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("password rows affected: %w", err)
	}
	if n == 0 {
		return apperr.NotFound("local auth identity not found")
	}

	if _, err := tx.ExecContext(ctx, `UPDATE users SET updated_at = ? WHERE user_id = ?`, nowTS, userID); err != nil {
		return fmt.Errorf("touch user updated_at: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit update local password: %w", err)
	}
	return nil
}

// DeleteUserAndEnqueueCleanup deletes the user (cascading SQLite rows) and enqueues
// plugin_cleanup_outbox jobs for cleanupPluginIDs in one transaction.
func (s *Store) DeleteUserAndEnqueueCleanup(ctx context.Context, userID string, cleanupPluginIDs []string, now time.Time) (_ []store.CleanupJob, retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin delete user: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	res, err := tx.ExecContext(ctx, `DELETE FROM users WHERE user_id = ?`, userID)
	if err != nil {
		return nil, fmt.Errorf("delete user: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, fmt.Errorf("delete user rows affected: %w", err)
	}
	if n == 0 {
		return nil, apperr.NotFound("user not found")
	}

	jobs, err := insertCleanupJobs(ctx, tx, userID, cleanupPluginIDs, now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit delete user: %w", err)
	}
	return jobs, nil
}

func insertCleanupJobs(ctx context.Context, tx *sql.Tx, userID string, pluginIDs []string, now time.Time) ([]store.CleanupJob, error) {
	nowUTC := now.UTC()
	nowTS := formatTS(nowUTC)
	seen := make(map[string]bool, len(pluginIDs))
	jobs := make([]store.CleanupJob, 0, len(pluginIDs))

	for _, pluginID := range pluginIDs {
		if pluginID == "" || seen[pluginID] {
			continue
		}
		seen[pluginID] = true

		res, err := tx.ExecContext(ctx,
			`INSERT INTO plugin_cleanup_outbox (plugin_id, user_id, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, 0, ?, '', ?)`,
			pluginID, userID, nowTS, nowTS,
		)
		if err != nil {
			return nil, fmt.Errorf("enqueue cleanup outbox for %s: %w", pluginID, err)
		}
		id, err := res.LastInsertId()
		if err != nil {
			return nil, fmt.Errorf("cleanup outbox last insert id: %w", err)
		}
		jobs = append(jobs, store.CleanupJob{
			CleanupID:     id,
			PluginID:      pluginID,
			UserID:        userID,
			Attempts:      0,
			NextAttemptAt: nowUTC,
			CreatedAt:     nowUTC,
		})
	}
	return jobs, nil
}
