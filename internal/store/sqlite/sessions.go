package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/store"
)

// CreateSession stores a newly created session hash.
func (s *Store) CreateSession(ctx context.Context, sessionHash, userID string, now, expiresAt time.Time) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO sessions (session_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
		sessionHash, userID, formatTS(now), formatTS(expiresAt),
	)
	if err != nil {
		return fmt.Errorf("insert session: %w", err)
	}
	return nil
}

// GetSession resolves an active, non-revoked, non-expired session and its user principal.
func (s *Store) GetSession(ctx context.Context, sessionHash string, now time.Time) (store.SessionPrincipal, error) {
	const q = `
SELECT s.session_hash, u.user_id, u.username, u.role, u.status, s.expires_at
FROM sessions s
JOIN users u ON u.user_id = s.user_id
WHERE s.session_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`

	var (
		principal store.SessionPrincipal
		expiresTS string
	)
	err := s.db.QueryRowContext(ctx, q, sessionHash, formatTS(now)).Scan(
		&principal.SessionHash,
		&principal.UserID,
		&principal.Username,
		&principal.Role,
		&principal.Status,
		&expiresTS,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return store.SessionPrincipal{}, apperr.Unauthorized("invalid_session", "session is invalid or expired")
	}
	if err != nil {
		return store.SessionPrincipal{}, fmt.Errorf("query session: %w", err)
	}
	if principal.ExpiresAt, err = parseTS(expiresTS); err != nil {
		return store.SessionPrincipal{}, err
	}
	return principal, nil
}

// ExtendSession slides expires_at forward for an active session.
func (s *Store) ExtendSession(ctx context.Context, sessionHash string, newExpiresAt time.Time) error {
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET expires_at = ? WHERE session_hash = ? AND revoked_at IS NULL`,
		formatTS(newExpiresAt), sessionHash,
	)
	if err != nil {
		return fmt.Errorf("extend session: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("extend session rows affected: %w", err)
	}
	if n == 0 {
		return apperr.NotFound("session not found")
	}
	return nil
}

// RevokeSession marks a session as revoked at now.
func (s *Store) RevokeSession(ctx context.Context, sessionHash string, now time.Time) error {
	if _, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL`,
		formatTS(now), sessionHash,
	); err != nil {
		return fmt.Errorf("revoke session: %w", err)
	}
	return nil
}

// RevokeOtherSessions revokes all active sessions for userID except keepSessionHash.
func (s *Store) RevokeOtherSessions(ctx context.Context, userID, keepSessionHash string, now time.Time) error {
	if _, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND session_hash <> ? AND revoked_at IS NULL`,
		formatTS(now), userID, keepSessionHash,
	); err != nil {
		return fmt.Errorf("revoke other sessions: %w", err)
	}
	return nil
}

// SweepExpiredSessions deletes expired sessions and old revoked sessions.
func (s *Store) SweepExpiredSessions(ctx context.Context, now, revokedCutoff time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		`DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)`,
		formatTS(now), formatTS(revokedCutoff),
	)
	if err != nil {
		return 0, fmt.Errorf("sweep expired sessions: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("sweep sessions rows affected: %w", err)
	}
	return n, nil
}
