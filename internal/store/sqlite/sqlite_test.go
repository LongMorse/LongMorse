package sqlite_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func openMigratedTempStore(t *testing.T) (*sqlite.Store, string) {
	t.Helper()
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
		t.Fatalf("Migrate: %v", err)
	}
	return st, dbPath
}

func mustHash(t *testing.T, raw string) store.PasswordHash {
	t.Helper()
	h, err := store.NewPasswordHash(raw)
	if err != nil {
		t.Fatalf("NewPasswordHash: %v", err)
	}
	return h
}

func TestUsersSessionsAndDeleteCascade(t *testing.T) {
	ctx := context.Background()
	st, _ := openMigratedTempStore(t)
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)

	alice, err := st.CreateLocalUser(ctx, "alice", store.RoleUser, mustHash(t, "hash-1"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}
	if _, err := st.CreateLocalUser(ctx, "alice", store.RoleUser, mustHash(t, "hash-2")); !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected ErrConflict on duplicate username, got %v", err)
	}

	withAuth, err := st.GetUserByUsername(ctx, "alice")
	if err != nil || withAuth.User.UserID != alice.UserID || withAuth.PasswordHash.Raw() != "hash-1" {
		t.Fatalf("GetUserByUsername: %+v / %v", withAuth, err)
	}
	if _, err := st.GetUserByUsername(ctx, "nobody"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if got, err := st.GetUserByID(ctx, alice.UserID); err != nil || got.Username != "alice" {
		t.Fatalf("GetUserByID: %+v / %v", got, err)
	}
	if err := st.SetUserStatus(ctx, alice.UserID, store.StatusDisabled); err != nil {
		t.Fatalf("SetUserStatus: %v", err)
	}
	if err := st.UpdateLocalPassword(ctx, alice.UserID, mustHash(t, "hash-new")); err != nil {
		t.Fatalf("UpdateLocalPassword: %v", err)
	}
	users, err := st.ListUsers(ctx)
	if err != nil || len(users) != 1 || users[0].Status != store.StatusDisabled {
		t.Fatalf("ListUsers: %+v / %v", users, err)
	}

	assertSessionLifecycle(t, ctx, st, alice.UserID, now)
	assertDeleteUserGrantCascade(t, ctx, st, alice.UserID, now)
}

func assertDeleteUserGrantCascade(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	// Grant + delete user cascades and enqueues cleanup jobs.
	if err := st.GrantPlugin(ctx, "private-plugin", userID, "vip", now); err != nil {
		t.Fatalf("GrantPlugin: %v", err)
	}
	jobs, err := st.DeleteUserAndEnqueueCleanup(ctx, userID, []string{"private-plugin", "auth-plugin", "private-plugin"}, now)
	if err != nil || len(jobs) != 2 {
		t.Fatalf("DeleteUserAndEnqueueCleanup = %+v / %v, want 2 deduplicated jobs", jobs, err)
	}
	if has, err := st.HasActiveGrant(ctx, "private-plugin", userID); err != nil || has {
		t.Fatalf("expected cascaded grant deletion, got has=%v err=%v", has, err)
	}
}

func assertSessionLifecycle(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	// Sessions: create, resolve, extend, revoke other, sweep.
	if err := st.CreateSession(ctx, "sess-1", userID, now, now.Add(30*24*time.Hour)); err != nil {
		t.Fatalf("CreateSession 1: %v", err)
	}
	if err := st.CreateSession(ctx, "sess-2", userID, now, now.Add(30*24*time.Hour)); err != nil {
		t.Fatalf("CreateSession 2: %v", err)
	}
	if p, err := st.GetSession(ctx, "sess-1", now.Add(time.Hour)); err != nil || p.UserID != userID {
		t.Fatalf("GetSession: %+v / %v", p, err)
	}
	if err := st.ExtendSession(ctx, "sess-1", now.Add(60*24*time.Hour)); err != nil {
		t.Fatalf("ExtendSession: %v", err)
	}
	if err := st.RevokeOtherSessions(ctx, userID, "sess-1", now.Add(time.Minute)); err != nil {
		t.Fatalf("RevokeOtherSessions: %v", err)
	}
	if _, err := st.GetSession(ctx, "sess-2", now.Add(2*time.Minute)); !errors.Is(err, apperr.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on revoked session, got %v", err)
	}
	if err := st.RevokeSession(ctx, "sess-1", now.Add(2*time.Minute)); err != nil {
		t.Fatalf("RevokeSession: %v", err)
	}
	swept, err := st.SweepExpiredSessions(ctx, now.Add(61*24*time.Hour), now.Add(10*24*time.Hour))
	if err != nil || swept != 2 {
		t.Fatalf("SweepExpiredSessions = %d / %v, want 2", swept, err)
	}
}

func TestGrantsOutboxAndDeprovision(t *testing.T) {
	ctx := context.Background()
	st, _ := openMigratedTempStore(t)
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)

	bob, err := st.CreateLocalUser(ctx, "bob", store.RoleUser, mustHash(t, "hash-bob"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	// Create a thread for bob to verify DeprovisionPlugin never touches listening_threads.
	if _, err := st.PutThread(ctx, bob.UserID, "th-1", 0, []byte(`{"workId":"w1"}`), 10, 20, now); err != nil {
		t.Fatalf("PutThread: %v", err)
	}

	if err := st.GrantPlugin(ctx, "p-one", bob.UserID, "note-1", now); err != nil {
		t.Fatalf("GrantPlugin: %v", err)
	}
	grants, err := st.ListGrants(ctx, store.GrantFilter{UserID: bob.UserID, PluginID: "p-one"})
	if err != nil || len(grants) != 1 || grants[0].Username != "bob" {
		t.Fatalf("ListGrants: %+v / %v", grants, err)
	}

	job, err := st.RevokePluginAndEnqueueCleanup(ctx, "p-one", bob.UserID, true, now)
	if err != nil || job == nil || job.PluginID != "p-one" {
		t.Fatalf("RevokePluginAndEnqueueCleanup: %+v / %v", job, err)
	}

	assertOutboxLeaseAndRetry(t, ctx, st, bob.UserID, job.CleanupID, now)
	assertOrphanDeprovision(t, ctx, st, bob.UserID, now)
}

func assertOutboxLeaseAndRetry(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, cleanupID int64, now time.Time) {
	t.Helper()
	// Claim due job with 30s lease and verify HasActiveLease.
	claimed, err := st.ClaimDue(ctx, 10, now.Add(time.Second), now.Add(31*time.Second))
	if err != nil || len(claimed) != 1 {
		t.Fatalf("ClaimDue: %+v / %v", claimed, err)
	}
	activeLease, err := st.HasActiveLease(ctx, "p-one", userID, now.Add(5*time.Second))
	if err != nil || !activeLease {
		t.Fatalf("HasActiveLease = %v / %v, want true", activeLease, err)
	}

	// Second ClaimDue while leased returns empty.
	claimed2, err := st.ClaimDue(ctx, 10, now.Add(5*time.Second), now.Add(35*time.Second))
	if err != nil || len(claimed2) != 0 {
		t.Fatalf("expected 0 claimed while leased, got %+v / %v", claimed2, err)
	}

	// MarkRetry releases lease and bumps attempts.
	if err := st.MarkRetry(ctx, cleanupID, now.Add(5*time.Minute), "503 down"); err != nil {
		t.Fatalf("MarkRetry: %v", err)
	}
	activeLease, err = st.HasActiveLease(ctx, "p-one", userID, now.Add(6*time.Second))
	if err != nil || activeLease {
		t.Fatalf("expected HasActiveLease=false after MarkRetry, got %v / %v", activeLease, err)
	}

	// GrantPlugin deletes idle pending outbox rows.
	if err := st.GrantPlugin(ctx, "p-one", userID, "re-granted", now.Add(10*time.Second)); err != nil {
		t.Fatalf("re-grant: %v", err)
	}
	pending, err := st.ListPending(ctx)
	if err != nil || len(pending) != 0 {
		t.Fatalf("expected idle outbox cleared on GrantPlugin, got %+v / %v", pending, err)
	}
}

func assertOrphanDeprovision(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	// Revoke again, check orphaned plugin IDs, and deprovision without touching listening_threads.
	job2, err := st.RevokePluginAndEnqueueCleanup(ctx, "p-one", userID, true, now.Add(time.Minute))
	if err != nil || job2 == nil {
		t.Fatalf("second revoke: %v", err)
	}
	if err := st.GrantPlugin(ctx, "p-retired", userID, "", now.Add(time.Minute)); err != nil {
		t.Fatalf("grant p-retired: %v", err)
	}
	orphaned, err := st.ListOrphanedPluginIDs(ctx, map[string]bool{"p-one": true})
	if err != nil || len(orphaned) != 1 || orphaned[0] != "p-retired" {
		t.Fatalf("ListOrphanedPluginIDs = %+v / %v", orphaned, err)
	}
	counts, err := st.DeprovisionPlugin(ctx, "p-retired")
	if err != nil || counts.GrantsDeleted != 1 {
		t.Fatalf("DeprovisionPlugin = %+v / %v", counts, err)
	}
	if err := st.MarkSuccess(ctx, job2.CleanupID); err != nil {
		t.Fatalf("MarkSuccess: %v", err)
	}
	activeThreads, err := st.ListActiveThreads(ctx, userID)
	if err != nil || len(activeThreads) != 1 {
		t.Fatalf("DeprovisionPlugin must not touch listening_threads, got %+v / %v", activeThreads, err)
	}
}

func TestSyncSettingsThreadsQuotasAndTombstones(t *testing.T) {
	ctx := context.Background()
	st, _ := openMigratedTempStore(t)
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)

	u, err := st.CreateLocalUser(ctx, "carol", store.RoleUser, mustHash(t, "hash-carol"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	assertSettingsLatestWins(t, ctx, st, u.UserID, now)
	assertThreadQuotaAndConflicts(t, ctx, st, u.UserID, now)
	assertThreadDeleteAndTombstones(t, ctx, st, u.UserID, now)
}

func assertSettingsLatestWins(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	rec0, err := st.GetSettings(ctx, userID)
	if err != nil || rec0.Revision != 0 {
		t.Fatalf("initial GetSettings = %+v / %v", rec0, err)
	}
	rec1, err := st.PutSettings(ctx, userID, []byte(`{"wpm":20}`), now)
	if err != nil || rec1.Revision != 1 {
		t.Fatalf("PutSettings 1 = %+v / %v", rec1, err)
	}
	rec2, err := st.PutSettings(ctx, userID, []byte(`{"wpm":25}`), now.Add(time.Second))
	if err != nil || rec2.Revision != 2 {
		t.Fatalf("PutSettings 2 = %+v / %v", rec2, err)
	}
}

func assertThreadQuotaAndConflicts(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	// PutThread create + update + 412 conflict + quota alert + maxActive.
	// Use maxActive=5 (80% threshold is 4) and maxTotal=6 to test threshold & pruning cleanly.
	for i := 1; i <= 4; i++ {
		id := "t-" + string(rune('0'+i))
		res, putErr := st.PutThread(ctx, userID, id, 0, []byte(`{"pos":0}`), 5, 6, now.Add(time.Duration(i)*time.Second))
		if putErr != nil || res.Conflict != nil || res.Record.Revision != 1 {
			t.Fatalf("PutThread %s: %+v / %v", id, res, putErr)
		}
		wantAlert := i == 4
		if res.CrossedQuotaAlert != wantAlert {
			t.Fatalf("PutThread %s CrossedQuotaAlert=%v, want %v", id, res.CrossedQuotaAlert, wantAlert)
		}
	}

	// Update t-1 from rev 1 -> rev 2.
	upRes, err := st.PutThread(ctx, userID, "t-1", 1, []byte(`{"pos":10}`), 5, 6, now.Add(10*time.Second))
	if err != nil || upRes.Conflict != nil || upRes.Record.Revision != 2 {
		t.Fatalf("update t-1: %+v / %v", upRes, err)
	}

	// Stale expectedRev=1 yields 412 conflict snapshot with rev 2.
	staleRes, err := st.PutThread(ctx, userID, "t-1", 1, []byte(`{"pos":99}`), 5, 6, now.Add(11*time.Second))
	if err != nil || staleRes.Conflict == nil || staleRes.Conflict.Revision != 2 {
		t.Fatalf("expected 412 conflict rev 2, got %+v / %v", staleRes, err)
	}

	// Nonexistent/swept row with expectedRev > 0 yields Conflict with rev 0, deleted=true, payload={}.
	sweptConflict, err := st.PutThread(ctx, userID, "t-swept", 3, []byte(`{"pos":5}`), 5, 6, now.Add(12*time.Second))
	if err != nil || sweptConflict.Conflict == nil || sweptConflict.Conflict.Revision != 0 || !sweptConflict.Conflict.Deleted() {
		t.Fatalf("expected swept 412 conflict, got %+v / %v", sweptConflict, err)
	}

	// Add 5th active thread (reaches maxActive=5), then 6th must fail with 422 ErrInvalidInput.
	if _, err := st.PutThread(ctx, userID, "t-5", 0, []byte(`{"pos":0}`), 5, 6, now.Add(13*time.Second)); err != nil {
		t.Fatalf("PutThread t-5: %v", err)
	}
	if _, err := st.PutThread(ctx, userID, "t-6", 0, []byte(`{"pos":0}`), 5, 6, now.Add(14*time.Second)); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected QuotaExceeded ErrInvalidInput, got %v", err)
	}
}

func assertThreadDeleteAndTombstones(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time) {
	t.Helper()
	// Delete with wrong If-Match returns Conflict; matching If-Match soft-deletes.
	badRev := int64(99)
	delConflict, err := st.DeleteThread(ctx, userID, "t-1", &badRev, now.Add(15*time.Second))
	if err != nil || delConflict.Conflict == nil || delConflict.Conflict.Revision != 2 {
		t.Fatalf("expected DeleteThread conflict rev 2, got %+v / %v", delConflict, err)
	}
	goodRev := int64(2)
	if delOK, err := st.DeleteThread(ctx, userID, "t-1", &goodRev, now.Add(16*time.Second)); err != nil || delOK.Conflict != nil {
		t.Fatalf("DeleteThread match: %+v / %v", delOK, err)
	}
	if _, err := st.GetThread(ctx, userID, "t-1"); !errors.Is(err, apperr.ErrGone) {
		t.Fatalf("expected ErrGone on deleted thread, got %v", err)
	}
	// Delete t-2 too, leaving 3 active + 2 tombstones = 5 rows.
	if _, err := st.DeleteThread(ctx, userID, "t-2", nil, now.Add(17*time.Second)); err != nil {
		t.Fatalf("DeleteThread t-2: %v", err)
	}
	// Insert t-6 and t-7 with maxTotal=6 -> triggers oldest tombstone pruning (t-1 deleted earliest).
	if _, err := st.PutThread(ctx, userID, "t-6", 0, []byte(`{"pos":0}`), 5, 6, now.Add(18*time.Second)); err != nil {
		t.Fatalf("PutThread t-6: %v", err)
	}
	if _, err := st.PutThread(ctx, userID, "t-7", 0, []byte(`{"pos":0}`), 5, 6, now.Add(19*time.Second)); err != nil {
		t.Fatalf("PutThread t-7: %v", err)
	}
	if _, err := st.GetThread(ctx, userID, "t-1"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected oldest tombstone t-1 pruned (ErrNotFound), got %v", err)
	}
	if _, err := st.GetThread(ctx, userID, "t-2"); !errors.Is(err, apperr.ErrGone) {
		t.Fatalf("expected newer tombstone t-2 kept (ErrGone), got %v", err)
	}

	// SweepTombstones removes remaining expired tombstone t-2.
	sweptCount, err := st.SweepTombstones(ctx, now.Add(20*time.Second))
	if err != nil || sweptCount != 1 {
		t.Fatalf("SweepTombstones = %d / %v, want 1", sweptCount, err)
	}
}

func TestBackupVacuumIntoAndStaleTempSweep(t *testing.T) {
	ctx := context.Background()
	st, dbPath := openMigratedTempStore(t)
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)

	u, err := st.CreateLocalUser(ctx, "dave", store.RoleAdmin, mustHash(t, "hash-dave"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if err := os.MkdirAll(backupDir, 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	// Create stale (>24h), fresh (<24h), and unrelated temp files.
	staleFile, freshFile, otherFile := seedBackupTempFiles(t, backupDir, now)

	snapPath := filepath.Join(backupDir, "snap.db")
	if err := st.BackupToFile(ctx, snapPath, now); err != nil {
		t.Fatalf("BackupToFile: %v", err)
	}

	if _, err := os.Stat(staleFile); !os.IsNotExist(err) {
		t.Fatalf("expected stale temp file removed, got err=%v", err)
	}
	if _, err := os.Stat(freshFile); err != nil {
		t.Fatalf("expected fresh temp file preserved, got err=%v", err)
	}
	if _, err := os.Stat(otherFile); err != nil {
		t.Fatalf("expected unrelated file preserved, got err=%v", err)
	}

	// Open snapshot and verify user data exists.
	snapStore, err := sqlite.Open(ctx, snapPath)
	if err != nil {
		t.Fatalf("Open snapshot: %v", err)
	}
	gotUser, err := snapStore.GetUserByID(ctx, u.UserID)
	if err != nil || gotUser.Username != "dave" {
		t.Fatalf("snapshot missing user dave: %+v / %v", gotUser, err)
	}
	if closeErr := snapStore.Close(); closeErr != nil {
		t.Fatalf("close snapStore: %v", closeErr)
	}

	// Also test BackupToWriter (stdout mode).
	var buf bytes.Buffer
	if err := st.BackupToWriter(ctx, &buf, now); err != nil {
		t.Fatalf("BackupToWriter: %v", err)
	}
	if !bytes.HasPrefix(buf.Bytes(), []byte("SQLite format 3\x00")) {
		t.Fatalf("BackupToWriter output does not start with SQLite header (len=%d)", buf.Len())
	}

	assertNoLeftoverBackupTemps(t, filepath.Dir(dbPath))
}

func seedBackupTempFiles(t *testing.T, backupDir string, now time.Time) (staleFile, freshFile, otherFile string) {
	t.Helper()
	staleFile = filepath.Join(backupDir, ".longmorse-backup-old.tmp")
	freshFile = filepath.Join(backupDir, ".longmorse-backup-fresh.tmp")
	otherFile = filepath.Join(backupDir, "keep-me.txt")
	for _, f := range []string{staleFile, freshFile, otherFile} {
		if err := os.WriteFile(f, []byte("tmp"), 0o600); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}
	oldTime := now.Add(-(config.BackupStaleTempAge + time.Hour))
	if err := os.Chtimes(staleFile, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes staleFile: %v", err)
	}
	return staleFile, freshFile, otherFile
}

func assertNoLeftoverBackupTemps(t *testing.T, dbDir string) {
	t.Helper()
	entries, err := os.ReadDir(dbDir)
	if err != nil {
		t.Fatalf("ReadDir db dir: %v", err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".longmorse-backup-") {
			t.Fatalf("leftover backup temp file in db dir: %s", e.Name())
		}
	}
}

func TestSQLMockErrorWrapping(t *testing.T) {
	ctx := context.Background()
	db, mock, err := sqlmock.New()
	if err != nil {
		t.Fatalf("sqlmock.New: %v", err)
	}
	t.Cleanup(func() {
		// sqlmock Close returns nil on clean closure.
		_ = db.Close() //nolint:errcheck // test cleanup
	})

	st := sqlite.NewFromDB(db, ":memory:")
	boom := errors.New("disk I/O error")
	now := time.Now().UTC()

	assertSQLMockUserSessionErrors(t, ctx, st, mock, boom, now)
	assertSQLMockOutboxGrantErrors(t, ctx, st, mock, boom, now)
	assertSQLMockThreadAndTxErrors(t, ctx, st, mock, boom, now)

	if err := mock.ExpectationsWereMet(); err != nil {
		t.Fatalf("unmet sqlmock expectations: %v", err)
	}
}

func assertSQLMockUserSessionErrors(t *testing.T, ctx context.Context, st *sqlite.Store, mock sqlmock.Sqlmock, boom error, now time.Time) {
	t.Helper()
	mock.ExpectQuery("SELECT u.user_id").WillReturnError(boom)
	if _, err := st.GetUserByUsername(ctx, "alice"); !errors.Is(err, boom) {
		t.Fatalf("GetUserByUsername error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT user_id, username").WillReturnError(boom)
	if _, err := st.ListUsers(ctx); !errors.Is(err, boom) {
		t.Fatalf("ListUsers error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("INSERT INTO sessions").WillReturnError(boom)
	if err := st.CreateSession(ctx, "h", "u", now, now); !errors.Is(err, boom) {
		t.Fatalf("CreateSession error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT revision, payload_json").WillReturnError(boom)
	if _, err := st.GetSettings(ctx, "u"); !errors.Is(err, boom) {
		t.Fatalf("GetSettings error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectBegin()
	mock.ExpectQuery("SELECT cleanup_id FROM plugin_cleanup_outbox").WillReturnError(boom)
	mock.ExpectRollback()
	if _, err := st.ClaimDue(ctx, 5, now, now.Add(time.Minute)); !errors.Is(err, boom) {
		t.Fatalf("ClaimDue error wrapping: got %v, want %v", err, boom)
	}

	if err := mock.ExpectationsWereMet(); err != nil {
		t.Fatalf("unmet sqlmock expectations: %v", err)
	}

	// Verify sql.ErrNoRows check path in GetUserByID with sqlmock too.
	mock.ExpectQuery("SELECT user_id, username").WillReturnError(sql.ErrNoRows)
	if _, err := st.GetUserByID(ctx, "missing"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}

	mock.ExpectExec("UPDATE users SET status").WillReturnError(boom)
	if err := st.SetUserStatus(ctx, "u1", store.StatusDisabled); !errors.Is(err, boom) {
		t.Fatalf("SetUserStatus error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("INSERT INTO user_settings").WillReturnError(boom)
	if _, err := st.PutSettings(ctx, "u1", []byte(`{}`), now); !errors.Is(err, boom) {
		t.Fatalf("PutSettings error wrapping: got %v, want %v", err, boom)
	}
}

func assertSQLMockOutboxGrantErrors(t *testing.T, ctx context.Context, st *sqlite.Store, mock sqlmock.Sqlmock, boom error, now time.Time) {
	t.Helper()
	mock.ExpectExec("DELETE FROM plugin_cleanup_outbox").WillReturnError(boom)
	if err := st.MarkSuccess(ctx, 1); !errors.Is(err, boom) {
		t.Fatalf("MarkSuccess error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("UPDATE plugin_cleanup_outbox").WillReturnError(boom)
	if err := st.MarkRetry(ctx, 1, now, "err"); !errors.Is(err, boom) {
		t.Fatalf("MarkRetry error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT COUNT\\(1\\) FROM plugin_cleanup_outbox").WillReturnError(boom)
	if _, err := st.HasActiveLease(ctx, "p1", "u1", now); !errors.Is(err, boom) {
		t.Fatalf("HasActiveLease error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT cleanup_id, plugin_id").WillReturnError(boom)
	if _, err := st.ListPending(ctx); !errors.Is(err, boom) {
		t.Fatalf("ListPending error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("UPDATE sessions SET expires_at").WillReturnError(boom)
	if err := st.ExtendSession(ctx, "s1", now); !errors.Is(err, boom) {
		t.Fatalf("ExtendSession error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("UPDATE sessions SET revoked_at = \\? WHERE session_hash").WillReturnError(boom)
	if err := st.RevokeSession(ctx, "s1", now); !errors.Is(err, boom) {
		t.Fatalf("RevokeSession error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("UPDATE sessions SET revoked_at = \\? WHERE user_id").WillReturnError(boom)
	if err := st.RevokeOtherSessions(ctx, "u1", "s1", now); !errors.Is(err, boom) {
		t.Fatalf("RevokeOtherSessions error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("DELETE FROM sessions").WillReturnError(boom)
	if _, err := st.SweepExpiredSessions(ctx, now, now); !errors.Is(err, boom) {
		t.Fatalf("SweepExpiredSessions error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT g.plugin_id").WillReturnError(boom)
	if _, err := st.ListGrants(ctx, store.GrantFilter{}); !errors.Is(err, boom) {
		t.Fatalf("ListGrants error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT COUNT\\(1\\) FROM plugin_grants").WillReturnError(boom)
	if _, err := st.HasActiveGrant(ctx, "p1", "u1"); !errors.Is(err, boom) {
		t.Fatalf("HasActiveGrant error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT DISTINCT plugin_id").WillReturnError(boom)
	if _, err := st.ListOrphanedPluginIDs(ctx, map[string]bool{}); !errors.Is(err, boom) {
		t.Fatalf("ListOrphanedPluginIDs error wrapping: got %v, want %v", err, boom)
	}
}

func assertSQLMockThreadAndTxErrors(t *testing.T, ctx context.Context, st *sqlite.Store, mock sqlmock.Sqlmock, boom error, now time.Time) {
	t.Helper()
	mock.ExpectBegin()
	mock.ExpectExec("DELETE FROM plugin_grants").WillReturnError(boom)
	mock.ExpectRollback()
	if _, err := st.DeprovisionPlugin(ctx, "p1"); !errors.Is(err, boom) {
		t.Fatalf("DeprovisionPlugin error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT thread_id, revision, payload_json, updated_at").WillReturnError(boom)
	if _, err := st.ListActiveThreads(ctx, "u1"); !errors.Is(err, boom) {
		t.Fatalf("ListActiveThreads error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectQuery("SELECT thread_id, revision, payload_json, deleted_at").WillReturnError(boom)
	if _, err := st.GetThread(ctx, "u1", "t1"); !errors.Is(err, boom) {
		t.Fatalf("GetThread error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("DELETE FROM listening_threads WHERE deleted_at").WillReturnError(boom)
	if _, err := st.SweepTombstones(ctx, now); !errors.Is(err, boom) {
		t.Fatalf("SweepTombstones error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectExec("CREATE TABLE IF NOT EXISTS schema_migrations").WillReturnError(boom)
	if err := st.Migrate(ctx); !errors.Is(err, boom) {
		t.Fatalf("Migrate error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectBegin()
	mock.ExpectExec("DELETE FROM plugin_cleanup_outbox").WillReturnError(boom)
	mock.ExpectRollback()
	if err := st.GrantPlugin(ctx, "p1", "u1", "", now); !errors.Is(err, boom) {
		t.Fatalf("GrantPlugin error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectBegin()
	mock.ExpectExec("DELETE FROM plugin_grants").WillReturnError(boom)
	mock.ExpectRollback()
	if _, err := st.RevokePluginAndEnqueueCleanup(ctx, "p1", "u1", true, now); !errors.Is(err, boom) {
		t.Fatalf("RevokePlugin error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectBegin()
	mock.ExpectQuery("SELECT thread_id, revision, payload_json, deleted_at").WillReturnError(boom)
	mock.ExpectRollback()
	if _, err := st.PutThread(ctx, "u1", "t1", 0, []byte(`{}`), 10, 20, now); !errors.Is(err, boom) {
		t.Fatalf("PutThread error wrapping: got %v, want %v", err, boom)
	}

	mock.ExpectBegin()
	mock.ExpectQuery("SELECT thread_id, revision, payload_json, deleted_at").WillReturnError(boom)
	mock.ExpectRollback()
	if _, err := st.DeleteThread(ctx, "u1", "t1", nil, now); !errors.Is(err, boom) {
		t.Fatalf("DeleteThread error wrapping: got %v, want %v", err, boom)
	}
}

func TestEdgeCasesNotFoundAndMemoryBackup(t *testing.T) {
	ctx := context.Background()
	if _, err := sqlite.Open(ctx, ""); err == nil {
		t.Fatal("expected Open empty path to fail")
	}

	st, err := sqlite.Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("Open :memory: failed: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close() //nolint:errcheck // test cleanup
	})
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate :memory: failed: %v", err)
	}

	now := time.Date(2026, 12, 11, 15, 0, 0, 0, time.UTC)
	assertEdgeNotFoundCases(t, ctx, st, now)
	assertTombstoneConflictAndMemoryBackup(t, ctx, st, now)
}

func assertEdgeNotFoundCases(t *testing.T, ctx context.Context, st *sqlite.Store, now time.Time) {
	t.Helper()
	if err := st.SetUserStatus(ctx, "missing", store.StatusDisabled); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on SetUserStatus, got %v", err)
	}
	if err := st.UpdateLocalPassword(ctx, "missing", mustHash(t, "h")); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on UpdateLocalPassword, got %v", err)
	}
	if err := st.UpdateLocalPassword(ctx, "missing", store.PasswordHash{}); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty password hash, got %v", err)
	}
	if _, err := st.CreateLocalUser(ctx, "z", store.RoleUser, store.PasswordHash{}); !errors.Is(err, apperr.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty password hash create, got %v", err)
	}
	if _, err := st.DeleteUserAndEnqueueCleanup(ctx, "missing", []string{"p"}, now); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on DeleteUserAndEnqueueCleanup, got %v", err)
	}
	if err := st.ExtendSession(ctx, "missing", now.Add(time.Hour)); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on ExtendSession, got %v", err)
	}
	if _, err := st.RevokePluginAndEnqueueCleanup(ctx, "p", "missing", false, now); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on RevokePluginAndEnqueueCleanup, got %v", err)
	}
	if _, err := st.GetThread(ctx, "u", "missing"); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on GetThread, got %v", err)
	}
	if res, err := st.DeleteThread(ctx, "u", "missing", nil, now); err != nil || res.Conflict != nil {
		t.Fatalf("expected idempotent DeleteThread on missing row, got %+v / %v", res, err)
	}
	if jobs, err := st.ClaimDue(ctx, 0, now, now); err != nil || len(jobs) != 0 {
		t.Fatalf("expected empty ClaimDue for limit=0, got %+v / %v", jobs, err)
	}
	if n, err := sqlite.SweepStaleBackupTemps(filepath.Join(t.TempDir(), "nonexistent"), now, time.Hour); err != nil || n != 0 {
		t.Fatalf("expected 0, nil for nonexistent backup dir, got %d / %v", n, err)
	}
}

func assertTombstoneConflictAndMemoryBackup(t *testing.T, ctx context.Context, st *sqlite.Store, now time.Time) {
	t.Helper()
	u, err := st.CreateLocalUser(ctx, "eve", store.RoleUser, mustHash(t, "hash-eve"))
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}
	if err := st.GrantPlugin(ctx, "p1", u.UserID, "", now); err != nil {
		t.Fatalf("GrantPlugin: %v", err)
	}
	if job, err := st.RevokePluginAndEnqueueCleanup(ctx, "p1", u.UserID, false, now); err != nil || job != nil {
		t.Fatalf("RevokePluginAndEnqueueCleanup enqueue=false: %+v / %v", job, err)
	}

	// PutThread onto a tombstone row yields 412 conflict even when expectedRev == 0.
	if _, err := st.PutThread(ctx, u.UserID, "t-del", 0, []byte(`{}`), 10, 20, now); err != nil {
		t.Fatalf("PutThread t-del: %v", err)
	}
	if _, err := st.DeleteThread(ctx, u.UserID, "t-del", nil, now.Add(time.Second)); err != nil {
		t.Fatalf("DeleteThread t-del: %v", err)
	}
	if res, err := st.PutThread(ctx, u.UserID, "t-del", 0, []byte(`{}`), 10, 20, now.Add(2*time.Second)); err != nil || res.Conflict == nil || !res.Conflict.Deleted() {
		t.Fatalf("expected tombstone conflict on PutThread, got %+v / %v", res, err)
	}

	// BackupToWriter on :memory: DB exercises backupTempDir() os.TempDir() path.
	var buf bytes.Buffer
	if err := st.BackupToWriter(ctx, &buf, now); err != nil {
		t.Fatalf("BackupToWriter :memory:: %v", err)
	}
	if !bytes.HasPrefix(buf.Bytes(), []byte("SQLite format 3\x00")) {
		t.Fatalf("invalid sqlite backup header")
	}
}
