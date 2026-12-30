package sqlite

import (
	"context"
	"fmt"
	"time"

	"github.com/LongMorse/LongMorse/internal/store"
)

// ListActiveHoneypotBlocks returns all IP blocks whose expires_at is after now.
func (s *Store) ListActiveHoneypotBlocks(ctx context.Context, now time.Time) (blocks []store.HoneypotBlock, retErr error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT ip, expires_at FROM honeypot_blocks WHERE expires_at > ?`,
		formatTS(now),
	)
	if err != nil {
		return nil, fmt.Errorf("list active honeypot blocks: %w", err)
	}
	defer func() {
		if closeErr := rows.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close honeypot blocks rows: %w", closeErr)
		}
	}()

	for rows.Next() {
		var (
			ip        string
			expiresTS string
		)
		if err := rows.Scan(&ip, &expiresTS); err != nil {
			return nil, fmt.Errorf("scan honeypot block: %w", err)
		}
		expiresAt, err := parseTS(expiresTS)
		if err != nil {
			return nil, err
		}
		blocks = append(blocks, store.HoneypotBlock{IP: ip, ExpiresAt: expiresAt})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate honeypot blocks: %w", err)
	}
	return blocks, nil
}

// UpsertHoneypotBlock inserts or extends a blocked IP entry.
func (s *Store) UpsertHoneypotBlock(ctx context.Context, ip string, expiresAt time.Time) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO honeypot_blocks (ip, expires_at) VALUES (?, ?)
		 ON CONFLICT(ip) DO UPDATE SET expires_at = excluded.expires_at`,
		ip, formatTS(expiresAt),
	)
	if err != nil {
		return fmt.Errorf("upsert honeypot block: %w", err)
	}
	return nil
}

// DeleteHoneypotBlock removes a single blocked IP entry.
func (s *Store) DeleteHoneypotBlock(ctx context.Context, ip string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM honeypot_blocks WHERE ip = ?`, ip); err != nil {
		return fmt.Errorf("delete honeypot block: %w", err)
	}
	return nil
}

// ClearHoneypotBlocks removes all blocked IP entries and returns the count deleted.
func (s *Store) ClearHoneypotBlocks(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM honeypot_blocks`)
	if err != nil {
		return 0, fmt.Errorf("clear honeypot blocks: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("clear honeypot blocks rows affected: %w", err)
	}
	return n, nil
}

// SweepExpiredHoneypotBlocks deletes all honeypot IP blocks expired at or before now.
func (s *Store) SweepExpiredHoneypotBlocks(ctx context.Context, now time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		`DELETE FROM honeypot_blocks WHERE expires_at <= ?`,
		formatTS(now),
	)
	if err != nil {
		return 0, fmt.Errorf("sweep expired honeypot blocks: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("sweep honeypot blocks rows affected: %w", err)
	}
	return n, nil
}
