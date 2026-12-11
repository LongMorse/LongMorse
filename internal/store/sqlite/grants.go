package sqlite

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/store"
)

// ListGrants lists plugin grants filtered optionally by userID and/or pluginID.
func (s *Store) ListGrants(ctx context.Context, filter store.GrantFilter) (_ []store.PluginGrant, retErr error) {
	var where []string
	var args []any
	if filter.UserID != "" {
		where = append(where, "g.user_id = ?")
		args = append(args, filter.UserID)
	}
	if filter.PluginID != "" {
		where = append(where, "g.plugin_id = ?")
		args = append(args, filter.PluginID)
	}

	q := `SELECT g.plugin_id, g.user_id, u.username, g.note, g.granted_at
FROM plugin_grants g
JOIN users u ON u.user_id = g.user_id`
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	q += " ORDER BY g.plugin_id ASC, u.username ASC"

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("list grants: %w", err)
	}
	defer closeRows(rows, &retErr)

	var grants []store.PluginGrant
	for rows.Next() {
		var (
			g         store.PluginGrant
			grantedTS string
		)
		if err := rows.Scan(&g.PluginID, &g.UserID, &g.Username, &g.Note, &grantedTS); err != nil {
			return nil, fmt.Errorf("scan grant: %w", err)
		}
		if g.GrantedAt, err = parseTS(grantedTS); err != nil {
			return nil, err
		}
		grants = append(grants, g)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate grants: %w", err)
	}
	return grants, nil
}

// HasActiveGrant reports whether userID holds an explicit grant for pluginID.
func (s *Store) HasActiveGrant(ctx context.Context, pluginID, userID string) (bool, error) {
	var count int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(1) FROM plugin_grants WHERE plugin_id = ? AND user_id = ?`,
		pluginID, userID,
	).Scan(&count)
	if err != nil {
		return false, fmt.Errorf("check active grant: %w", err)
	}
	return count > 0, nil
}

// GrantPlugin deletes idle pending cleanup outbox rows and upserts a grant in one transaction.
func (s *Store) GrantPlugin(ctx context.Context, pluginID, userID, note string, now time.Time) (retErr error) {
	nowTS := formatTS(now)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin grant plugin: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM plugin_cleanup_outbox WHERE plugin_id = ? AND user_id = ? AND (locked_until IS NULL OR locked_until <= ?)`,
		pluginID, userID, nowTS,
	); err != nil {
		return fmt.Errorf("clear idle outbox rows before grant: %w", err)
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO plugin_grants (plugin_id, user_id, note, granted_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (plugin_id, user_id) DO UPDATE SET note = excluded.note, granted_at = excluded.granted_at`,
		pluginID, userID, note, nowTS,
	); err != nil {
		return fmt.Errorf("upsert plugin_grant: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit grant plugin: %w", err)
	}
	return nil
}

// RevokePluginAndEnqueueCleanup removes a user's plugin grant and optionally enqueues cleanup.
func (s *Store) RevokePluginAndEnqueueCleanup(ctx context.Context, pluginID, userID string, enqueue bool, now time.Time) (_ *store.CleanupJob, retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin revoke plugin: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	res, err := tx.ExecContext(ctx,
		`DELETE FROM plugin_grants WHERE plugin_id = ? AND user_id = ?`,
		pluginID, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("delete plugin_grant: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, fmt.Errorf("revoke rows affected: %w", err)
	}
	if n == 0 {
		return nil, apperr.NotFound("plugin grant not found")
	}

	var job *store.CleanupJob
	if enqueue {
		jobs, err := insertCleanupJobs(ctx, tx, userID, []string{pluginID}, now)
		if err != nil {
			return nil, err
		}
		if len(jobs) > 0 {
			j := jobs[0]
			job = &j
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit revoke plugin: %w", err)
	}
	return job, nil
}

// ListOrphanedPluginIDs returns distinct plugin_id values found in plugin_grants or
// plugin_cleanup_outbox that are absent from configuredIDs.
func (s *Store) ListOrphanedPluginIDs(ctx context.Context, configuredIDs map[string]bool) (_ []string, retErr error) {
	const q = `
SELECT DISTINCT plugin_id FROM plugin_grants
UNION
SELECT DISTINCT plugin_id FROM plugin_cleanup_outbox
ORDER BY plugin_id ASC`
	rows, err := s.db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("list distinct plugin ids: %w", err)
	}
	defer closeRows(rows, &retErr)

	var orphaned []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan plugin id: %w", err)
		}
		if !configuredIDs[id] {
			orphaned = append(orphaned, id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate distinct plugin ids: %w", err)
	}
	return orphaned, nil
}

// DeprovisionPlugin deletes plugin_grants and orphaned plugin_cleanup_outbox rows
// for a retired plugin without modifying listening_threads.
func (s *Store) DeprovisionPlugin(ctx context.Context, pluginID string) (_ store.DeprovisionCounts, retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("begin deprovision plugin: %w", err)
	}
	defer rollbackTx(tx, &retErr)

	grantRes, err := tx.ExecContext(ctx, `DELETE FROM plugin_grants WHERE plugin_id = ?`, pluginID)
	if err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("delete grants for %s: %w", pluginID, err)
	}
	grantsDeleted, err := grantRes.RowsAffected()
	if err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("deprovision grants rows affected: %w", err)
	}

	outboxRes, err := tx.ExecContext(ctx, `DELETE FROM plugin_cleanup_outbox WHERE plugin_id = ?`, pluginID)
	if err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("delete outbox for %s: %w", pluginID, err)
	}
	outboxDeleted, err := outboxRes.RowsAffected()
	if err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("deprovision outbox rows affected: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return store.DeprovisionCounts{}, fmt.Errorf("commit deprovision plugin: %w", err)
	}
	return store.DeprovisionCounts{
		GrantsDeleted: grantsDeleted,
		OutboxDeleted: outboxDeleted,
	}, nil
}
