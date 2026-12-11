package sqlite

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

// GetSettings returns the user's synced settings blob, or Revision=0 if none exists yet.
func (s *Store) GetSettings(ctx context.Context, userID string) (store.SettingsRecord, error) {
	const q = `SELECT revision, payload_json, updated_at FROM user_settings WHERE user_id = ?`
	var (
		rec       store.SettingsRecord
		payload   string
		updatedTS string
	)
	err := s.db.QueryRowContext(ctx, q, userID).Scan(&rec.Revision, &payload, &updatedTS)
	if errors.Is(err, sql.ErrNoRows) {
		return store.SettingsRecord{Revision: 0}, nil
	}
	if err != nil {
		return store.SettingsRecord{}, fmt.Errorf("query user_settings: %w", err)
	}
	if rec.UpdatedAt, err = parseTS(updatedTS); err != nil {
		return store.SettingsRecord{}, err
	}
	rec.PayloadJSON = json.RawMessage(payload)
	return rec, nil
}

// PutSettings unconditionally updates (latest-wins) the user's synced settings blob.
func (s *Store) PutSettings(ctx context.Context, userID string, payloadJSON []byte, now time.Time) (store.SettingsRecord, error) {
	nowUTC := now.UTC()
	nowTS := formatTS(nowUTC)
	const q = `
INSERT INTO user_settings (user_id, payload_json, revision, updated_at)
VALUES (?, ?, 1, ?)
ON CONFLICT (user_id) DO UPDATE SET
	payload_json = excluded.payload_json,
	revision = user_settings.revision + 1,
	updated_at = excluded.updated_at
RETURNING revision`

	var rev int64
	if err := s.db.QueryRowContext(ctx, q, userID, string(payloadJSON), nowTS).Scan(&rev); err != nil {
		return store.SettingsRecord{}, fmt.Errorf("upsert user_settings: %w", err)
	}
	return store.SettingsRecord{
		Revision:    rev,
		PayloadJSON: bytes.Clone(payloadJSON),
		UpdatedAt:   nowUTC,
	}, nil
}

// ListActiveThreads returns all non-deleted threads for userID ordered by updated_at desc.
func (s *Store) ListActiveThreads(ctx context.Context, userID string) (_ []store.ThreadRecord, retErr error) {
	const q = `
SELECT thread_id, revision, payload_json, updated_at
FROM listening_threads
WHERE user_id = ? AND deleted_at IS NULL
ORDER BY updated_at DESC, thread_id ASC`

	rows, err := s.db.QueryContext(ctx, q, userID)
	if err != nil {
		return nil, fmt.Errorf("list active threads: %w", err)
	}
	defer closeRows(rows, &retErr)

	var threads []store.ThreadRecord
	for rows.Next() {
		var (
			rec       store.ThreadRecord
			payload   string
			updatedTS string
		)
		if err := rows.Scan(&rec.ID, &rec.Revision, &payload, &updatedTS); err != nil {
			return nil, fmt.Errorf("scan active thread: %w", err)
		}
		if rec.UpdatedAt, err = parseTS(updatedTS); err != nil {
			return nil, err
		}
		rec.PayloadJSON = json.RawMessage(payload)
		threads = append(threads, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate active threads: %w", err)
	}
	return threads, nil
}

// GetThread retrieves a single thread record for userID, returning ErrGone if soft-deleted
// or ErrNotFound if absent.
func (s *Store) GetThread(ctx context.Context, userID, threadID string) (store.ThreadRecord, error) {
	rec, found, err := scanThreadRow(s.db.QueryRowContext(ctx,
		`SELECT thread_id, revision, payload_json, deleted_at, updated_at FROM listening_threads WHERE user_id = ? AND thread_id = ?`,
		userID, threadID,
	))
	if err != nil {
		return store.ThreadRecord{}, fmt.Errorf("query thread: %w", err)
	}
	if !found {
		return store.ThreadRecord{}, apperr.NotFound("thread not found")
	}
	if rec.Deleted() {
		return store.ThreadRecord{}, apperr.Gone("thread_deleted", "thread has been deleted")
	}
	return rec, nil
}

// PutThread performs optimistic-concurrency create/update with active quota checks
// and oldest-tombstone pruning when total rows exceed maxTotal.
func (s *Store) PutThread(ctx context.Context, userID, threadID string, expectedRev int64, payloadJSON []byte, maxActive, maxTotal int, now time.Time) (_ store.ThreadPutResult, retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("begin put thread: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	existing, found, err := scanThreadRow(tx.QueryRowContext(ctx,
		`SELECT thread_id, revision, payload_json, deleted_at, updated_at FROM listening_threads WHERE user_id = ? AND thread_id = ?`,
		userID, threadID,
	))
	if err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("query existing thread: %w", err)
	}

	var res store.ThreadPutResult
	if !found {
		res, err = insertThreadTx(ctx, tx, userID, threadID, expectedRev, payloadJSON, maxActive, maxTotal, now)
	} else {
		res, err = updateThreadTx(ctx, tx, userID, existing, expectedRev, payloadJSON, maxTotal, now)
	}
	if err != nil {
		return store.ThreadPutResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("commit put thread: %w", err)
	}
	return res, nil
}

func insertThreadTx(ctx context.Context, tx *sql.Tx, userID, threadID string, expectedRev int64, payloadJSON []byte, maxActive, maxTotal int, now time.Time) (store.ThreadPutResult, error) {
	nowUTC := now.UTC()
	if expectedRev != 0 {
		deletedAt := nowUTC
		conflict := store.ThreadRecord{
			ID:          threadID,
			Revision:    0,
			PayloadJSON: json.RawMessage(`{}`),
			DeletedAt:   &deletedAt,
			UpdatedAt:   nowUTC,
		}
		return store.ThreadPutResult{Conflict: &conflict}, nil
	}

	var activeCount int
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(1) FROM listening_threads WHERE user_id = ? AND deleted_at IS NULL`,
		userID,
	).Scan(&activeCount); err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("count active threads: %w", err)
	}
	if activeCount >= maxActive {
		return store.ThreadPutResult{}, apperr.QuotaExceeded("active listening thread limit reached")
	}

	nowTS := formatTS(nowUTC)
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO listening_threads (user_id, thread_id, payload_json, revision, deleted_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?)`,
		userID, threadID, string(payloadJSON), nowTS,
	); err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("insert thread: %w", err)
	}

	if err := pruneExcessTombstonesTx(ctx, tx, userID, maxTotal); err != nil {
		return store.ThreadPutResult{}, err
	}

	return store.ThreadPutResult{
		Record: store.ThreadRecord{
			ID:          threadID,
			Revision:    1,
			PayloadJSON: bytes.Clone(payloadJSON),
			UpdatedAt:   nowUTC,
		},
		CrossedQuotaAlert: crossedQuotaThreshold(activeCount, activeCount+1, maxActive),
	}, nil
}

func updateThreadTx(ctx context.Context, tx *sql.Tx, userID string, existing store.ThreadRecord, expectedRev int64, payloadJSON []byte, maxTotal int, now time.Time) (store.ThreadPutResult, error) {
	if existing.Deleted() || existing.Revision != expectedRev {
		conflict := existing
		return store.ThreadPutResult{Conflict: &conflict}, nil
	}

	nowUTC := now.UTC()
	newRev := existing.Revision + 1
	if _, err := tx.ExecContext(ctx,
		`UPDATE listening_threads SET payload_json = ?, revision = ?, updated_at = ? WHERE user_id = ? AND thread_id = ?`,
		string(payloadJSON), newRev, formatTS(nowUTC), userID, existing.ID,
	); err != nil {
		return store.ThreadPutResult{}, fmt.Errorf("update thread: %w", err)
	}

	if err := pruneExcessTombstonesTx(ctx, tx, userID, maxTotal); err != nil {
		return store.ThreadPutResult{}, err
	}

	return store.ThreadPutResult{
		Record: store.ThreadRecord{
			ID:          existing.ID,
			Revision:    newRev,
			PayloadJSON: bytes.Clone(payloadJSON),
			UpdatedAt:   nowUTC,
		},
	}, nil
}

// DeleteThread soft-deletes a thread, honoring optional If-Match revision checks.
func (s *Store) DeleteThread(ctx context.Context, userID, threadID string, expectedRev *int64, now time.Time) (_ store.ThreadDeleteResult, retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.ThreadDeleteResult{}, fmt.Errorf("begin delete thread: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	existing, found, err := scanThreadRow(tx.QueryRowContext(ctx,
		`SELECT thread_id, revision, payload_json, deleted_at, updated_at FROM listening_threads WHERE user_id = ? AND thread_id = ?`,
		userID, threadID,
	))
	if err != nil {
		return store.ThreadDeleteResult{}, fmt.Errorf("query thread for delete: %w", err)
	}
	if !found || existing.Deleted() {
		if err := tx.Commit(); err != nil {
			return store.ThreadDeleteResult{}, fmt.Errorf("commit idempotent delete: %w", err)
		}
		return store.ThreadDeleteResult{}, nil
	}

	if expectedRev != nil && existing.Revision != *expectedRev {
		conflict := existing
		return store.ThreadDeleteResult{Conflict: &conflict}, nil
	}

	nowTS := formatTS(now)
	if _, err := tx.ExecContext(ctx,
		`UPDATE listening_threads SET payload_json = '{}', revision = revision + 1, deleted_at = ?, updated_at = ? WHERE user_id = ? AND thread_id = ?`,
		nowTS, nowTS, userID, threadID,
	); err != nil {
		return store.ThreadDeleteResult{}, fmt.Errorf("soft-delete thread: %w", err)
	}

	if err := pruneExcessTombstonesTx(ctx, tx, userID, config.MaxTotalThreadRowsPerUser); err != nil {
		return store.ThreadDeleteResult{}, err
	}

	if err := tx.Commit(); err != nil {
		return store.ThreadDeleteResult{}, fmt.Errorf("commit delete thread: %w", err)
	}
	return store.ThreadDeleteResult{}, nil
}

// SweepTombstones removes soft-deleted thread tombstones older than deletedBefore.
func (s *Store) SweepTombstones(ctx context.Context, deletedBefore time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		`DELETE FROM listening_threads WHERE deleted_at IS NOT NULL AND deleted_at <= ?`,
		formatTS(deletedBefore),
	)
	if err != nil {
		return 0, fmt.Errorf("sweep thread tombstones: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("sweep tombstones rows affected: %w", err)
	}
	return n, nil
}

func pruneExcessTombstonesTx(ctx context.Context, tx *sql.Tx, userID string, maxTotal int) error {
	if maxTotal <= 0 {
		return nil
	}
	var total int
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(1) FROM listening_threads WHERE user_id = ?`,
		userID,
	).Scan(&total); err != nil {
		return fmt.Errorf("count total user threads: %w", err)
	}
	if total <= maxTotal {
		return nil
	}

	excess := total - maxTotal
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM listening_threads WHERE user_id = ? AND thread_id IN (
			SELECT thread_id FROM listening_threads
			WHERE user_id = ? AND deleted_at IS NOT NULL
			ORDER BY deleted_at ASC, thread_id ASC
			LIMIT ?
		)`,
		userID, userID, excess,
	); err != nil {
		return fmt.Errorf("prune oldest thread tombstones: %w", err)
	}
	return nil
}

func crossedQuotaThreshold(prevActive, newActive, maxActive int) bool {
	if maxActive <= 0 {
		return false
	}
	prevReached := prevActive*100 >= maxActive*config.ThreadQuotaAlertPercent
	newReached := newActive*100 >= maxActive*config.ThreadQuotaAlertPercent
	return !prevReached && newReached
}

func scanThreadRow(row *sql.Row) (store.ThreadRecord, bool, error) {
	var (
		rec       store.ThreadRecord
		payload   string
		deletedTS sql.NullString
		updatedTS string
	)
	err := row.Scan(&rec.ID, &rec.Revision, &payload, &deletedTS, &updatedTS)
	if errors.Is(err, sql.ErrNoRows) {
		return store.ThreadRecord{}, false, nil
	}
	if err != nil {
		return store.ThreadRecord{}, false, err
	}
	if deletedTS.Valid && deletedTS.String != "" {
		t, parseErr := parseTS(deletedTS.String)
		if parseErr != nil {
			return store.ThreadRecord{}, false, parseErr
		}
		rec.DeletedAt = &t
	}
	var parseErr error
	if rec.UpdatedAt, parseErr = parseTS(updatedTS); parseErr != nil {
		return store.ThreadRecord{}, false, parseErr
	}
	rec.PayloadJSON = json.RawMessage(payload)
	return rec, true, nil
}
