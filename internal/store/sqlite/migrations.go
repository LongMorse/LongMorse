package sqlite

import (
	"context"
	"fmt"
)

// Migration defines one forward-only SQLite schema migration.
type Migration struct {
	Version int
	Name    string
	SQL     string
}

var schemaMigrations = []Migration{
	{
		Version: 1,
		Name:    "initial_core_schema",
		SQL: `
CREATE TABLE users (
	user_id TEXT PRIMARY KEY,
	username TEXT UNIQUE NOT NULL,
	role TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE auth_identities (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
	provider TEXT NOT NULL,
	subject TEXT NOT NULL,
	password_hash TEXT,
	created_at TEXT NOT NULL,
	UNIQUE(provider, subject)
);

CREATE TABLE sessions (
	session_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
	created_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	revoked_at TEXT
);

CREATE INDEX idx_sessions_user_expires ON sessions(user_id, expires_at);

CREATE TABLE plugin_grants (
	plugin_id TEXT NOT NULL,
	user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
	note TEXT NOT NULL DEFAULT '',
	granted_at TEXT NOT NULL,
	PRIMARY KEY(plugin_id, user_id)
);

CREATE TABLE user_settings (
	user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
	payload_json TEXT NOT NULL,
	revision INTEGER NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE listening_threads (
	user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
	thread_id TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	revision INTEGER NOT NULL,
	deleted_at TEXT,
	updated_at TEXT NOT NULL,
	PRIMARY KEY(user_id, thread_id)
);

CREATE INDEX idx_listening_threads_user_deleted_updated ON listening_threads(user_id, deleted_at, updated_at);

CREATE TABLE plugin_cleanup_outbox (
	cleanup_id INTEGER PRIMARY KEY,
	plugin_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at TEXT NOT NULL,
	locked_until TEXT,
	last_error TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);

CREATE INDEX idx_cleanup_outbox_due ON plugin_cleanup_outbox(next_attempt_at, locked_until);
CREATE INDEX idx_cleanup_outbox_plugin_user ON plugin_cleanup_outbox(plugin_id, user_id);
`,
	},
	{
		Version: 2,
		Name:    "email_self_registration",
		SQL: `
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN email_verified_at TEXT;

CREATE UNIQUE INDEX idx_users_email_unique
    ON users(email) WHERE email IS NOT NULL;
CREATE INDEX idx_users_pending
    ON users(user_id) WHERE status = 'pending';

CREATE TABLE email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
);

CREATE INDEX idx_email_tokens_user_purpose
    ON email_verification_tokens(user_id, purpose);
CREATE INDEX idx_email_tokens_expires
    ON email_verification_tokens(expires_at);
`,
	},
	{
		Version: 3,
		Name:    "honeypot_blocks",
		SQL: `
CREATE TABLE honeypot_blocks (
    ip TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL
);

CREATE INDEX idx_honeypot_blocks_expires
    ON honeypot_blocks(expires_at);
`,
	},
}

// Migrations returns a defensive copy of all registered SQLite migrations.
func Migrations() []Migration {
	out := make([]Migration, len(schemaMigrations))
	copy(out, schemaMigrations)
	return out
}

// Migrate applies any pending forward SQLite migrations idempotently.
func (s *Store) Migrate(ctx context.Context) error {
	const createTableSQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
	version INTEGER PRIMARY KEY,
	applied_at TEXT NOT NULL
);`
	if _, err := s.db.ExecContext(ctx, createTableSQL); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}

	applied, err := s.appliedMigrationVersions(ctx)
	if err != nil {
		return err
	}

	for _, m := range schemaMigrations {
		if applied[m.Version] {
			continue
		}
		if err := s.applyMigration(ctx, m); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) appliedMigrationVersions(ctx context.Context) (map[int]bool, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return nil, fmt.Errorf("query schema_migrations: %w", err)
	}
	versions := make(map[int]bool)
	var retErr error
	defer closeRows(rows, &retErr)

	for rows.Next() {
		var v int
		if err := rows.Scan(&v); err != nil {
			return nil, fmt.Errorf("scan schema_migrations version: %w", err)
		}
		versions[v] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate schema_migrations: %w", err)
	}
	return versions, retErr
}

func (s *Store) applyMigration(ctx context.Context, m Migration) (retErr error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin migration %d (%s): %w", m.Version, m.Name, err)
	}
	defer rollbackTx(tx, &retErr)

	if _, err := tx.ExecContext(ctx, m.SQL); err != nil {
		return fmt.Errorf("execute migration %d (%s): %w", m.Version, m.Name, err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
		m.Version, formatTS(s.now()),
	); err != nil {
		return fmt.Errorf("record migration %d (%s): %w", m.Version, m.Name, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migration %d (%s): %w", m.Version, m.Name, err)
	}
	return nil
}
