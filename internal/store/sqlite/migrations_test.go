package sqlite_test

import (
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

var secretColumnTokens = []string{
	"secret",
	"token",
	"password",
	"credential",
	"private_key",
	"refresh",
}

var createTableBlockRe = regexp.MustCompile(`(?is)CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s*\((.*?)\);`)

func checkMigrationSecretColumns(migrations []sqlite.Migration) []string {
	var violations []string
	for _, m := range migrations {
		for _, match := range createTableBlockRe.FindAllStringSubmatch(m.SQL, -1) {
			violations = append(violations, checkCreateTableBody(m.Name, match[1], match[2])...)
		}
	}
	return violations
}

func checkCreateTableBody(migrationName, tableName, body string) []string {
	var violations []string
	for _, rawLine := range strings.Split(body, "\n") {
		colName, ok := secretColumnViolation(rawLine)
		if ok {
			violations = append(violations, tableName+"."+colName+" (migration "+migrationName+")")
		}
	}
	return violations
}

func secretColumnViolation(rawLine string) (string, bool) {
	line := strings.TrimSpace(rawLine)
	if line == "" || strings.HasPrefix(line, "--") || strings.Contains(line, "-- allowlist-plaintext:") {
		return "", false
	}
	if isSQLConstraintLine(strings.ToUpper(line)) {
		return "", false
	}
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return "", false
	}
	colName := strings.ToLower(strings.Trim(fields[0], `"`))
	if !isSecretColumnName(colName) ||
		strings.HasSuffix(colName, "_hash") ||
		strings.HasSuffix(colName, "_ciphertext") {
		return "", false
	}
	return colName, true
}

func isSQLConstraintLine(upper string) bool {
	for _, prefix := range []string{"PRIMARY KEY", "UNIQUE", "FOREIGN KEY", "CHECK", "CONSTRAINT"} {
		if strings.HasPrefix(upper, prefix) {
			return true
		}
	}
	return false
}

func isSecretColumnName(col string) bool {
	for _, tok := range secretColumnTokens {
		if strings.Contains(col, tok) {
			return true
		}
	}
	return false
}

func TestMigrationSecretColumnNamingCheck(t *testing.T) {
	// 80/20 developer/agent guardrail: catches accidental plaintext secret columns early.
	if violations := checkMigrationSecretColumns(sqlite.Migrations()); len(violations) > 0 {
		t.Fatalf("migration secret-column naming violations: %v", violations)
	}

	syntheticBad := []sqlite.Migration{
		{
			Version: 99,
			Name:    "bad_secret",
			SQL:     "CREATE TABLE bad (id TEXT PRIMARY KEY,\napi_token TEXT NOT NULL,\npassword_hash TEXT,\nsecret_ciphertext TEXT);",
		},
	}
	violations := checkMigrationSecretColumns(syntheticBad)
	if len(violations) != 1 || !strings.Contains(violations[0], "bad.api_token") {
		t.Fatalf("expected synthetic bad.api_token violation, got %v", violations)
	}
}

func TestMigrationsTablesIndexesAndPragmas(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "longmorse.db")
	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() {
		if closeErr := st.Close(); closeErr != nil {
			t.Errorf("Close: %v", closeErr)
		}
	})

	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate first pass: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate second pass (idempotent): %v", err)
	}

	var fk int
	if err := st.DB().QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		t.Fatalf("PRAGMA foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Fatalf("foreign_keys = %d, want 1", fk)
	}

	var journal string
	if err := st.DB().QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&journal); err != nil {
		t.Fatalf("PRAGMA journal_mode: %v", err)
	}
	if strings.ToLower(journal) != "wal" {
		t.Fatalf("journal_mode = %q, want wal", journal)
	}

	expectedTables := []string{
		"schema_migrations",
		"users",
		"auth_identities",
		"sessions",
		"plugin_grants",
		"user_settings",
		"listening_threads",
		"plugin_cleanup_outbox",
		"email_verification_tokens",
	}
	for _, tbl := range expectedTables {
		if !sqliteMasterExists(t, st, "table", tbl) {
			t.Fatalf("expected table %s to exist", tbl)
		}
	}

	expectedIndexes := []string{
		"idx_sessions_user_expires",
		"idx_listening_threads_user_deleted_updated",
		"idx_cleanup_outbox_due",
		"idx_cleanup_outbox_plugin_user",
		"idx_users_email_unique",
		"idx_users_pending",
		"idx_email_tokens_user_purpose",
		"idx_email_tokens_expires",
	}
	for _, idx := range expectedIndexes {
		if !sqliteMasterExists(t, st, "index", idx) {
			t.Fatalf("expected index %s to exist", idx)
		}
	}
}

// migrateToVersion applies only registered migrations with Version <= maxVersion.
// Use this pattern for future v(N) -> v(N+1) upgrade tests.
func migrateToVersion(t *testing.T, st *sqlite.Store, maxVersion int) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.DB().ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS schema_migrations (
	version INTEGER PRIMARY KEY,
	applied_at TEXT NOT NULL
);`); err != nil {
		t.Fatalf("create schema_migrations: %v", err)
	}
	for _, m := range sqlite.Migrations() {
		if m.Version > maxVersion {
			continue
		}
		if _, err := st.DB().ExecContext(ctx, m.SQL); err != nil {
			t.Fatalf("apply migration %d (%s): %v", m.Version, m.Name, err)
		}
		if _, err := st.DB().ExecContext(ctx,
			`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
			m.Version, "2026-12-01T00:00:00.000000000Z",
		); err != nil {
			t.Fatalf("record migration %d: %v", m.Version, err)
		}
	}
}

func seedV1Users(t *testing.T, ctx context.Context, st *sqlite.Store) {
	t.Helper()
	const ts = "2026-12-01T00:00:00.000000000Z"
	for _, u := range []struct{ id, name, role string }{
		{"u-admin", "admin", store.RoleAdmin},
		{"u-alice", "alice", store.RoleUser},
	} {
		if _, err := st.DB().ExecContext(ctx,
			`INSERT INTO users (user_id, username, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
			u.id, u.name, u.role, store.StatusActive, ts, ts,
		); err != nil {
			t.Fatalf("seed v1 user %s: %v", u.name, err)
		}
		if _, err := st.DB().ExecContext(ctx,
			`INSERT INTO auth_identities (id, user_id, provider, subject, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			"id-"+u.id, u.id, store.ProviderLocal, u.name, "legacy-hash-"+u.name, ts,
		); err != nil {
			t.Fatalf("seed v1 identity %s: %v", u.name, err)
		}
	}
}

func assertTokenDeleteCascade(t *testing.T, ctx context.Context, st *sqlite.Store) {
	t.Helper()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO email_verification_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)`,
		"tok-cascade", "u-alice", store.TokenPurposeVerifyEmail, "2026-12-30T00:00:00.000000000Z",
	); err != nil {
		t.Fatalf("insert token: %v", err)
	}
	if _, err := st.DB().ExecContext(ctx, `DELETE FROM users WHERE user_id = ?`, "u-alice"); err != nil {
		t.Fatalf("delete user: %v", err)
	}
	var remaining int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(1) FROM email_verification_tokens WHERE token_hash = ?`, "tok-cascade").Scan(&remaining); err != nil {
		t.Fatalf("count remaining tokens: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected ON DELETE CASCADE to remove token, found %d", remaining)
	}
}

func TestMigrateV1ToV2PreservesExistingUsersAndIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "upgrade.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() {
		if closeErr := st.Close(); closeErr != nil {
			t.Errorf("Close: %v", closeErr)
		}
	})

	// 1. Seed a real v1 database with two pre-existing users (no email columns yet).
	migrateToVersion(t, st, 1)
	seedV1Users(t, ctx, st)

	// 2. Run Migrate to exercise the v1 -> v2 upgrade path, then confirm idempotency.
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate v1->v2: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate idempotent rerun: %v", err)
	}

	var maxVer, count int
	if err := st.DB().QueryRowContext(ctx, `SELECT MAX(version), COUNT(1) FROM schema_migrations`).Scan(&maxVer, &count); err != nil {
		t.Fatalf("query schema_migrations: %v", err)
	}
	wantVer := len(sqlite.Migrations())
	if maxVer != wantVer || count != wantVer {
		t.Fatalf("schema_migrations max=%d count=%d, want %d/%d", maxVer, count, wantVer, wantVer)
	}

	// 3. Pre-existing users remain readable with empty Email, nil EmailVerifiedAt, and preserved password hash.
	ua, err := st.GetUserByUsername(ctx, "admin")
	if err != nil {
		t.Fatalf("GetUserByUsername(admin): %v", err)
	}
	if ua.User.Email != "" || ua.User.EmailVerifiedAt != nil || ua.PasswordHash.Raw() != "legacy-hash-admin" {
		t.Fatalf("unexpected migrated admin user: %+v hash=%q", ua.User, ua.PasswordHash.Raw())
	}
	users, err := st.ListUsers(ctx)
	if err != nil || len(users) != 2 {
		t.Fatalf("ListUsers after upgrade = (%d, %v), want (2, nil)", len(users), err)
	}

	// 4. Deleting a user cascades to email_verification_tokens.
	assertTokenDeleteCascade(t, ctx, st)
}

func sqliteMasterExists(t *testing.T, st *sqlite.Store, kind, name string) bool {
	t.Helper()
	var count int
	if err := st.DB().QueryRowContext(
		context.Background(),
		`SELECT COUNT(1) FROM sqlite_master WHERE type = ? AND name = ?`,
		kind, name,
	).Scan(&count); err != nil {
		t.Fatalf("query sqlite_master for %s %s: %v", kind, name, err)
	}
	return count == 1
}
