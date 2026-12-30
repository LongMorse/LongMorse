// Package sqlite implements LongMorse's store interfaces over WAL-mode SQLite.
package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
	_ "modernc.org/sqlite" // Register pure-Go sqlite driver for CGO_ENABLED=0 builds.
)

const sqliteTimestampLayout = "2006-01-02T15:04:05.000000000Z"

// Compile-time interface assertions.
var (
	_ store.UserStore          = (*Store)(nil)
	_ store.SessionStore       = (*Store)(nil)
	_ store.GrantStore         = (*Store)(nil)
	_ store.SyncStore          = (*Store)(nil)
	_ store.CleanupOutboxStore = (*Store)(nil)
	_ store.HoneypotStore      = (*Store)(nil)
)

// Store implements LongMorse's storage interfaces over SQLite.
type Store struct {
	db     *sql.DB
	dbPath string
	now    func() time.Time
}

// Open opens (or creates) a WAL-mode SQLite database at dbPath with foreign keys enabled.
func Open(ctx context.Context, dbPath string) (*Store, error) {
	if dbPath == "" {
		return nil, fmt.Errorf("sqlite db path must not be empty")
	}
	if dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:") {
		dir := filepath.Dir(dbPath)
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, fmt.Errorf("create sqlite parent dir %s: %w", dir, err)
		}
	}

	dsn := buildDSN(dbPath)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %s: %w", dbPath, err)
	}
	db.SetMaxOpenConns(1)

	if err := db.PingContext(ctx); err != nil {
		if closeErr := db.Close(); closeErr != nil {
			return nil, fmt.Errorf("ping sqlite %s: %w", dbPath, errors.Join(err, closeErr))
		}
		return nil, fmt.Errorf("ping sqlite %s: %w", dbPath, err)
	}

	return &Store{
		db:     db,
		dbPath: dbPath,
		now:    time.Now,
	}, nil
}

// NewFromDB wraps an existing *sql.DB (used by unit tests with go-sqlmock).
func NewFromDB(db *sql.DB, dbPath string) *Store {
	return &Store{
		db:     db,
		dbPath: dbPath,
		now:    time.Now,
	}
}

// DB exposes the underlying *sql.DB handle.
func (s *Store) DB() *sql.DB {
	return s.db
}

// Close closes the underlying SQLite connection pool.
func (s *Store) Close() error {
	return s.db.Close()
}

func buildDSN(dbPath string) string {
	params := url.Values{}
	params.Add("_pragma", "foreign_keys(1)")
	params.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", config.SQLiteBusyTimeoutMs))
	params.Add("_pragma", "journal_mode(WAL)")
	params.Add("_pragma", "synchronous(NORMAL)")
	if strings.Contains(dbPath, "?") {
		return dbPath + "&" + params.Encode()
	}
	return dbPath + "?" + params.Encode()
}

func formatTS(t time.Time) string {
	return t.UTC().Format(sqliteTimestampLayout)
}

func parseTS(raw string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, fmt.Errorf("parse timestamp %q: %w", raw, err)
	}
	return t.UTC(), nil
}

func closeRows(rows *sql.Rows, retErr *error) {
	if err := rows.Close(); err != nil && *retErr == nil {
		*retErr = err
	}
}

func rollbackTx(tx *sql.Tx, retErr *error) {
	if err := tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) && *retErr == nil {
		*retErr = err
	}
}

func isUniqueConstraintErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "UNIQUE constraint failed") ||
		strings.Contains(msg, "constraint failed: UNIQUE")
}
