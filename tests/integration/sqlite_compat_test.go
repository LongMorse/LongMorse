//go:build integration

package integration_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func TestSQLiteWALCascadeBackupAndStoppedRestore(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "longmorse.db")

	st, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("st.Migrate: %v", err)
	}

	// Verify WAL journal mode is active.
	var journalMode string
	if err := st.DB().QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("expected journal_mode=wal, got %q", journalMode)
	}

	// Verify ON DELETE CASCADE clears sessions, grants, settings, and listening_threads.
	hasher := auth.NewPasswordHasherWithOptions(2, time.Second, 16*1024, 1, 1)
	pwHash, err := hasher.Hash(ctx, "validpassword123")
	if err != nil {
		t.Fatalf("hasher.Hash: %v", err)
	}
	cascadeUser, err := st.CreateLocalUser(ctx, "cascade_user", store.RoleUser, pwHash)
	if err != nil {
		t.Fatalf("CreateLocalUser cascade: %v", err)
	}
	now := time.Now().UTC()
	sessSum := sha256.Sum256([]byte("cascade-token"))
	sessHash := hex.EncodeToString(sessSum[:])
	if err := st.CreateSession(ctx, sessHash, cascadeUser.UserID, now, now.Add(24*time.Hour)); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := st.GrantPlugin(ctx, "sample-src", cascadeUser.UserID, "integration", now); err != nil {
		t.Fatalf("GrantPlugin: %v", err)
	}
	if _, err := st.PutSettings(ctx, cascadeUser.UserID, []byte(`{"pitchHz":620}`), now); err != nil {
		t.Fatalf("PutSettings: %v", err)
	}
	if _, err := st.PutThread(ctx, cascadeUser.UserID, "t-cas", 0, []byte(`{"wpm":22}`), 1000, 2000, now); err != nil {
		t.Fatalf("PutThread: %v", err)
	}
	if _, err := st.DeleteUserAndEnqueueCleanup(ctx, cascadeUser.UserID, []string{"sample-src"}, now); err != nil {
		t.Fatalf("DeleteUserAndEnqueueCleanup: %v", err)
	}

	for _, query := range []string{
		"SELECT COUNT(*) FROM sessions WHERE user_id = ?",
		"SELECT COUNT(*) FROM plugin_grants WHERE user_id = ?",
		"SELECT COUNT(*) FROM user_settings WHERE user_id = ?",
		"SELECT COUNT(*) FROM listening_threads WHERE user_id = ?",
	} {
		var count int
		if err := st.DB().QueryRowContext(ctx, query, cascadeUser.UserID).Scan(&count); err != nil {
			t.Fatalf("query cascade check %q: %v", query, err)
		}
		if count != 0 {
			t.Fatalf("expected 0 rows for %q after user delete, got %d", query, count)
		}
	}

	// Create keeper user and active thread, then run VACUUM INTO backup.
	keeper, err := st.CreateLocalUser(ctx, "keeper", store.RoleAdmin, pwHash)
	if err != nil {
		t.Fatalf("CreateLocalUser keeper: %v", err)
	}
	if _, err := st.PutThread(ctx, keeper.UserID, "t-keep", 0, []byte(`{"wpm":25}`), 1000, 2000, now); err != nil {
		t.Fatalf("PutThread keeper: %v", err)
	}

	snapPath := filepath.Join(dir, "backups", "snap.db")
	if err := st.BackupToFile(ctx, snapPath, now); err != nil {
		t.Fatalf("BackupToFile: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close primary store: %v", err)
	}

	// Verify snapshot opens cleanly on its own with intact rows.
	snapStore, err := sqlite.Open(ctx, snapPath)
	if err != nil {
		t.Fatalf("open snapshot: %v", err)
	}
	threads, err := snapStore.ListActiveThreads(ctx, keeper.UserID)
	if err != nil {
		t.Fatalf("snapStore.ListActiveThreads: %v", err)
	}
	if len(threads) != 1 || threads[0].ID != "t-keep" {
		t.Fatalf("unexpected threads in snapshot: %+v", threads)
	}
	if err := snapStore.Close(); err != nil {
		t.Fatalf("close snapshot store: %v", err)
	}

	// Optional cross-engine sqlite3 CLI `.dump` + restore check when installed on host.
	if sqliteBin, lookErr := exec.LookPath("sqlite3"); lookErr == nil {
		dumpOut, dumpErr := exec.CommandContext(ctx, sqliteBin, snapPath, ".dump").Output()
		if dumpErr != nil {
			t.Fatalf("sqlite3 .dump failed: %v", dumpErr)
		}
		cliRestored := filepath.Join(dir, "cli-restored.db")
		cmd := exec.CommandContext(ctx, sqliteBin, cliRestored)
		cmd.Stdin = strings.NewReader(string(dumpOut))
		if out, runErr := cmd.CombinedOutput(); runErr != nil {
			t.Fatalf("sqlite3 restore from dump failed: %v (%s)", runErr, string(out))
		}
		verifyCLI, err := sqlite.Open(ctx, cliRestored)
		if err != nil {
			t.Fatalf("reopen sqlite3-restored db: %v", err)
		}
		cliThreads, err := verifyCLI.ListActiveThreads(ctx, keeper.UserID)
		if err != nil || len(cliThreads) != 1 {
			t.Fatalf("expected 1 restored thread from sqlite3 dump, got %d (%v)", len(cliThreads), err)
		}
		if closeErr := verifyCLI.Close(); closeErr != nil {
			t.Fatalf("close cliVerify: %v", closeErr)
		}
	} else {
		t.Log("sqlite3 CLI not found on PATH; skipping cross-binary .dump step cleanly")
	}

	// Stopped restore: simulate stale -wal/-shm sidecars alongside main DB,
	// remove sidecars, restore snapshot bytes, and verify integrity_check == ok.
	if err := os.WriteFile(dbPath+"-wal", []byte("stale-wal-garbage"), 0o600); err != nil {
		t.Fatalf("write stale -wal: %v", err)
	}
	if err := os.WriteFile(dbPath+"-shm", []byte("stale-shm-garbage"), 0o600); err != nil {
		t.Fatalf("write stale -shm: %v", err)
	}
	if err := os.Remove(dbPath + "-wal"); err != nil {
		t.Fatalf("remove -wal: %v", err)
	}
	if err := os.Remove(dbPath + "-shm"); err != nil {
		t.Fatalf("remove -shm: %v", err)
	}
	snapBytes, err := os.ReadFile(snapPath)
	if err != nil {
		t.Fatalf("read snapPath: %v", err)
	}
	if err := os.WriteFile(dbPath, snapBytes, 0o600); err != nil {
		t.Fatalf("overwrite dbPath: %v", err)
	}

	restored, err := sqlite.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("reopen restored db: %v", err)
	}
	defer func() {
		if closeErr := restored.Close(); closeErr != nil {
			t.Fatalf("close restored db: %v", closeErr)
		}
	}()

	var integrity string
	if err := restored.DB().QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&integrity); err != nil {
		t.Fatalf("PRAGMA integrity_check: %v", err)
	}
	if integrity != "ok" {
		t.Fatalf("expected PRAGMA integrity_check=ok, got %q", integrity)
	}
	restoredThreads, err := restored.ListActiveThreads(ctx, keeper.UserID)
	if err != nil || len(restoredThreads) != 1 {
		t.Fatalf("expected 1 thread after stopped restore, got %d (%v)", len(restoredThreads), err)
	}
}
