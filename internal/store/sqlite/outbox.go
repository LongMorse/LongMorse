package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/store"
)

// ClaimDue atomically claims up to limit due cleanup outbox rows under a lockUntil lease.
func (s *Store) ClaimDue(ctx context.Context, limit int, now, lockUntil time.Time) (_ []store.CleanupJob, retErr error) {
	if limit <= 0 {
		return nil, nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin claim due outbox: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	ids, err := selectDueIDsTx(ctx, tx, limit, now)
	if err != nil || len(ids) == 0 {
		return nil, err
	}

	if err := lockOutboxIDsTx(ctx, tx, ids, now, lockUntil); err != nil {
		return nil, err
	}

	jobs, err := fetchOutboxByIDsTx(ctx, tx, ids)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit claim due outbox: %w", err)
	}
	return jobs, nil
}

func selectDueIDsTx(ctx context.Context, tx *sql.Tx, limit int, now time.Time) (_ []int64, retErr error) {
	nowTS := formatTS(now)
	rows, err := tx.QueryContext(ctx,
		`SELECT cleanup_id FROM plugin_cleanup_outbox
		 WHERE next_attempt_at <= ? AND (locked_until IS NULL OR locked_until <= ?)
		 ORDER BY next_attempt_at ASC, cleanup_id ASC
		 LIMIT ?`,
		nowTS, nowTS, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("select due outbox ids: %w", err)
	}
	defer closeRows(rows, &retErr)

	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan due outbox id: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate due outbox ids: %w", err)
	}
	return ids, nil
}

func lockOutboxIDsTx(ctx context.Context, tx *sql.Tx, ids []int64, now, lockUntil time.Time) error {
	placeholders, idArgs := inPlaceholders(ids)
	args := make([]any, 0, len(idArgs)+2)
	args = append(args, formatTS(lockUntil))
	args = append(args, idArgs...)
	args = append(args, formatTS(now))

	q := fmt.Sprintf(
		`UPDATE plugin_cleanup_outbox SET locked_until = ? WHERE cleanup_id IN (%s) AND (locked_until IS NULL OR locked_until <= ?)`,
		placeholders,
	)
	if _, err := tx.ExecContext(ctx, q, args...); err != nil {
		return fmt.Errorf("lock claimed outbox rows: %w", err)
	}
	return nil
}

func fetchOutboxByIDsTx(ctx context.Context, tx *sql.Tx, ids []int64) (_ []store.CleanupJob, retErr error) {
	placeholders, idArgs := inPlaceholders(ids)
	q := fmt.Sprintf(
		`SELECT cleanup_id, plugin_id, user_id, attempts, next_attempt_at, locked_until, last_error, created_at
		 FROM plugin_cleanup_outbox
		 WHERE cleanup_id IN (%s)
		 ORDER BY next_attempt_at ASC, cleanup_id ASC`,
		placeholders,
	)
	rows, err := tx.QueryContext(ctx, q, idArgs...)
	if err != nil {
		return nil, fmt.Errorf("fetch claimed outbox rows: %w", err)
	}
	defer closeRows(rows, &retErr)

	return scanCleanupJobs(rows)
}

// MarkSuccess deletes a completed cleanup outbox job.
func (s *Store) MarkSuccess(ctx context.Context, cleanupID int64) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM plugin_cleanup_outbox WHERE cleanup_id = ?`, cleanupID); err != nil {
		return fmt.Errorf("mark outbox success: %w", err)
	}
	return nil
}

// MarkRetry releases the claim lease and schedules the next retry attempt.
func (s *Store) MarkRetry(ctx context.Context, cleanupID int64, nextAttemptAt time.Time, lastError string) error {
	if _, err := s.db.ExecContext(ctx,
		`UPDATE plugin_cleanup_outbox
		 SET attempts = attempts + 1, next_attempt_at = ?, locked_until = NULL, last_error = ?
		 WHERE cleanup_id = ?`,
		formatTS(nextAttemptAt), lastError, cleanupID,
	); err != nil {
		return fmt.Errorf("mark outbox retry: %w", err)
	}
	return nil
}

// HasActiveLease reports whether an active cleanup lease exists for (pluginID, userID).
func (s *Store) HasActiveLease(ctx context.Context, pluginID, userID string, now time.Time) (bool, error) {
	var count int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(1) FROM plugin_cleanup_outbox WHERE plugin_id = ? AND user_id = ? AND locked_until IS NOT NULL AND locked_until > ?`,
		pluginID, userID, formatTS(now),
	).Scan(&count)
	if err != nil {
		return false, fmt.Errorf("check active outbox lease: %w", err)
	}
	return count > 0, nil
}

// ListPending returns all pending cleanup jobs ordered by cleanup_id.
func (s *Store) ListPending(ctx context.Context) (_ []store.CleanupJob, retErr error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT cleanup_id, plugin_id, user_id, attempts, next_attempt_at, locked_until, last_error, created_at
		 FROM plugin_cleanup_outbox
		 ORDER BY cleanup_id ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list pending outbox jobs: %w", err)
	}
	defer closeRows(rows, &retErr)

	return scanCleanupJobs(rows)
}

func scanCleanupJobs(rows *sql.Rows) ([]store.CleanupJob, error) {
	var jobs []store.CleanupJob
	for rows.Next() {
		var (
			job       store.CleanupJob
			nextTS    string
			lockedTS  sql.NullString
			createdTS string
		)
		if err := rows.Scan(
			&job.CleanupID, &job.PluginID, &job.UserID, &job.Attempts,
			&nextTS, &lockedTS, &job.LastError, &createdTS,
		); err != nil {
			return nil, fmt.Errorf("scan cleanup job: %w", err)
		}
		var err error
		if job.NextAttemptAt, err = parseTS(nextTS); err != nil {
			return nil, err
		}
		if lockedTS.Valid && lockedTS.String != "" {
			t, parseErr := parseTS(lockedTS.String)
			if parseErr != nil {
				return nil, parseErr
			}
			job.LockedUntil = &t
		}
		if job.CreatedAt, err = parseTS(createdTS); err != nil {
			return nil, err
		}
		jobs = append(jobs, job)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate cleanup jobs: %w", err)
	}
	return jobs, nil
}

func inPlaceholders(ids []int64) (string, []any) {
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}
	return strings.Join(placeholders, ","), args
}
