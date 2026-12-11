package sqlite_test

import (
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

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
		matches := createTableBlockRe.FindAllStringSubmatch(m.SQL, -1)
		for _, match := range matches {
			tableName := match[1]
			body := match[2]
			for _, rawLine := range strings.Split(body, "\n") {
				line := strings.TrimSpace(rawLine)
				if line == "" || strings.HasPrefix(line, "--") {
					continue
				}
				upper := strings.ToUpper(line)
				if strings.HasPrefix(upper, "PRIMARY KEY") ||
					strings.HasPrefix(upper, "UNIQUE") ||
					strings.HasPrefix(upper, "FOREIGN KEY") ||
					strings.HasPrefix(upper, "CHECK") ||
					strings.HasPrefix(upper, "CONSTRAINT") {
					continue
				}
				if strings.Contains(line, "-- allowlist-plaintext:") {
					continue
				}
				fields := strings.Fields(line)
				if len(fields) == 0 {
					continue
				}
				colName := strings.ToLower(strings.Trim(fields[0], `"`))
				if isSecretColumnName(colName) &&
					!strings.HasSuffix(colName, "_hash") &&
					!strings.HasSuffix(colName, "_ciphertext") {
					violations = append(violations, tableName+"."+colName+" (migration "+m.Name+")")
				}
			}
		}
	}
	return violations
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
	}
	for _, idx := range expectedIndexes {
		if !sqliteMasterExists(t, st, "index", idx) {
			t.Fatalf("expected index %s to exist", idx)
		}
	}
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
