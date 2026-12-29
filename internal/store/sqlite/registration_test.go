package sqlite_test

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func TestRegistrationStoreLifecycle(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }() //nolint:errcheck // test cleanup
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	hash1, err := store.NewPasswordHash("hash-1")
	if err != nil {
		t.Fatalf("NewPasswordHash 1: %v", err)
	}
	hash2, err := store.NewPasswordHash("hash-2")
	if err != nil {
		t.Fatalf("NewPasswordHash 2: %v", err)
	}

	// Create pending user.
	u1, err := st.CreatePendingLocalUser(ctx, "alice", "alice@example.com", hash1, "tok-hash-1", now, now.Add(24*time.Hour), func() bool { return true })
	if err != nil {
		t.Fatalf("CreatePendingLocalUser: %v", err)
	}
	if u1.Status != store.StatusPending || u1.Email != "alice@example.com" {
		t.Fatalf("unexpected pending user: %+v", u1)
	}

	assertPendingResendAndCollisions(t, ctx, st, now, hash2)
	assertVerifyAndPasswordReset(t, ctx, st, u1.UserID, now, hash1, hash2)
	assertSweepExpiredPending(t, ctx, st, now, hash1)
}

func assertPendingResendAndCollisions(t *testing.T, ctx context.Context, st *sqlite.Store, now time.Time, hash2 store.PasswordHash) {
	t.Helper()
	// Resend allowed: inserts second token without deleting first, keeps original password hash.
	_, err := st.CreatePendingLocalUser(ctx, "alice", "alice@example.com", hash2, "tok-hash-2", now.Add(time.Minute), now.Add(25*time.Hour), func() bool { return true })
	if !errors.Is(err, store.ErrPendingResent) {
		t.Fatalf("expected ErrPendingResent, got %v", err)
	}

	// Resend throttled: returns ErrPendingResendThrottled.
	_, err = st.CreatePendingLocalUser(ctx, "alice", "alice@example.com", hash2, "tok-hash-3", now.Add(2*time.Minute), now.Add(25*time.Hour), func() bool { return false })
	if !errors.Is(err, store.ErrPendingResendThrottled) {
		t.Fatalf("expected ErrPendingResendThrottled, got %v", err)
	}

	// Username collision with different email -> conflict.
	_, err = st.CreatePendingLocalUser(ctx, "alice", "other@example.com", hash2, "tok-hash-4", now, now.Add(24*time.Hour), func() bool { return true })
	if err == nil || !errors.Is(err, apperr.ErrConflict) {
		t.Fatalf("expected conflict on taken username, got %v", err)
	}

	// Email collision with different username -> ErrEmailTaken.
	_, err = st.CreatePendingLocalUser(ctx, "bob", "alice@example.com", hash2, "tok-hash-5", now, now.Add(24*time.Hour), func() bool { return true })
	if !errors.Is(err, store.ErrEmailTaken) {
		t.Fatalf("expected ErrEmailTaken, got %v", err)
	}
}

func assertVerifyAndPasswordReset(t *testing.T, ctx context.Context, st *sqlite.Store, userID string, now time.Time, hash1, hash2 store.PasswordHash) {
	t.Helper()
	// Consuming the FIRST token still works and activates the user.
	verified, err := st.ConsumeVerifyEmailToken(ctx, "tok-hash-1", now.Add(5*time.Minute))
	if err != nil {
		t.Fatalf("ConsumeVerifyEmailToken: %v", err)
	}
	if verified.Status != store.StatusActive || verified.EmailVerifiedAt == nil {
		t.Fatalf("expected active verified user, got %+v", verified)
	}

	// Second token was invalidated on consumption.
	if _, err := st.ConsumeVerifyEmailToken(ctx, "tok-hash-2", now.Add(6*time.Minute)); err == nil {
		t.Fatalf("expected second token to be invalidated")
	}

	// Password was preserved as hash1.
	ua, err := st.GetUserByUsername(ctx, "alice")
	if err != nil || ua.PasswordHash.Raw() != hash1.Raw() {
		t.Fatalf("expected original password hash preserved, got %v / %q", err, ua.PasswordHash.Raw())
	}

	// Lookup by email and username for reset.
	byEmail, err := st.GetActiveUserByIdentifierWithEmail(ctx, "alice@example.com")
	if err != nil || byEmail.UserID != userID {
		t.Fatalf("lookup by email failed: %v", err)
	}
	byName, err := st.GetActiveUserByIdentifierWithEmail(ctx, "alice")
	if err != nil || byName.UserID != userID {
		t.Fatalf("lookup by username failed: %v", err)
	}

	// Issue session, create reset token, consume reset token -> revokes session & updates password.
	if err := st.CreateSession(ctx, "sess-1", userID, now, now.Add(24*time.Hour)); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := st.CreatePasswordResetToken(ctx, userID, "rst-1", now, now.Add(time.Hour)); err != nil {
		t.Fatalf("CreatePasswordResetToken: %v", err)
	}
	if _, err := st.ConsumePasswordResetToken(ctx, "rst-1", hash2, now.Add(10*time.Minute)); err != nil {
		t.Fatalf("ConsumePasswordResetToken: %v", err)
	}
	if _, err := st.GetSession(ctx, "sess-1", now.Add(11*time.Minute)); !errors.Is(err, apperr.ErrUnauthorized) {
		t.Fatalf("expected session revoked after password reset, got %v", err)
	}
}

func assertSweepExpiredPending(t *testing.T, ctx context.Context, st *sqlite.Store, now time.Time, hash1 store.PasswordHash) {
	t.Helper()
	// Sweep expired pending user.
	_, err := st.CreatePendingLocalUser(ctx, "stale", "stale@example.com", hash1, "stale-tok", now, now.Add(time.Hour), func() bool { return true })
	if err != nil {
		t.Fatalf("create stale pending user: %v", err)
	}
	usersDel, tokensDel, err := st.SweepPendingAndTokens(ctx, now.Add(2*time.Hour), now)
	if err != nil {
		t.Fatalf("SweepPendingAndTokens: %v", err)
	}
	if usersDel != 1 || tokensDel < 1 {
		t.Fatalf("expected stale user and expired tokens swept, got users=%d tokens=%d", usersDel, tokensDel)
	}
}

func TestRegistrationStoreSecurityInvariants(t *testing.T) {
	ctx := context.Background()
	st, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "reg-sec.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = st.Close() }() //nolint:errcheck // test cleanup
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	hash1, err := store.NewPasswordHash("hash-1")
	if err != nil {
		t.Fatalf("NewPasswordHash: %v", err)
	}

	// DeletePendingUser removes pending row but refuses to delete an active user.
	active, err := st.CreateLocalUser(ctx, "activeuser", store.RoleUser, hash1)
	if err != nil {
		t.Fatalf("CreateLocalUser: %v", err)
	}
	assertDeletePendingInvariants(t, ctx, st, active.UserID, now, hash1)
	assertReclaimAndTokenPurposeInvariants(t, ctx, st, active.UserID, now, hash1)
}

func assertDeletePendingInvariants(t *testing.T, ctx context.Context, st *sqlite.Store, activeUserID string, now time.Time, hash1 store.PasswordHash) {
	t.Helper()
	if err := st.DeletePendingUser(ctx, activeUserID); err != nil {
		t.Fatalf("DeletePendingUser(active): %v", err)
	}
	if _, err := st.GetUserByID(ctx, activeUserID); err != nil {
		t.Fatalf("DeletePendingUser must not delete active user: %v", err)
	}

	pending, err := st.CreatePendingLocalUser(ctx, "tempuser", "temp@example.com", hash1, "temp-tok", now, now.Add(time.Hour), func() bool { return true })
	if err != nil {
		t.Fatalf("CreatePendingLocalUser: %v", err)
	}
	if err := st.DeletePendingUser(ctx, pending.UserID); err != nil {
		t.Fatalf("DeletePendingUser(pending): %v", err)
	}
	if _, err := st.GetUserByID(ctx, pending.UserID); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("expected pending user deleted, got %v", err)
	}
}

func assertReclaimAndTokenPurposeInvariants(t *testing.T, ctx context.Context, st *sqlite.Store, activeUserID string, now time.Time, hash1 store.PasswordHash) {
	t.Helper()
	// Expired pending user is reclaimed on fresh signup for the same username or email.
	if _, err := st.CreatePendingLocalUser(ctx, "reclaimme", "reclaim@example.com", hash1, "exp-tok", now, now.Add(time.Hour), func() bool { return true }); err != nil {
		t.Fatalf("create expiring pending user: %v", err)
	}
	if _, err := st.CreatePendingLocalUser(ctx, "reclaimme", "newemail@example.com", hash1, "fresh-tok", now.Add(2*time.Hour), now.Add(26*time.Hour), func() bool { return true }); err != nil {
		t.Fatalf("expected expired pending user reclaimed, got %v", err)
	}

	// Cross-purpose rejection: verify_email token rejected by ConsumePasswordResetToken.
	if _, err := st.ConsumePasswordResetToken(ctx, "fresh-tok", hash1, now.Add(3*time.Hour)); err == nil {
		t.Fatal("expected verify_email token rejected by ConsumePasswordResetToken")
	}

	// CreatePasswordResetToken invalidates prior unused reset tokens for the same user.
	if err := st.CreatePasswordResetToken(ctx, activeUserID, "rst-old", now, now.Add(time.Hour)); err != nil {
		t.Fatalf("CreatePasswordResetToken old: %v", err)
	}
	if err := st.CreatePasswordResetToken(ctx, activeUserID, "rst-new", now.Add(time.Minute), now.Add(time.Hour)); err != nil {
		t.Fatalf("CreatePasswordResetToken new: %v", err)
	}
	if _, err := st.ConsumePasswordResetToken(ctx, "rst-old", hash1, now.Add(2*time.Minute)); err == nil {
		t.Fatal("expected prior unused reset token invalidated")
	}
	if _, err := st.ConsumeVerifyEmailToken(ctx, "rst-new", now.Add(2*time.Minute)); err == nil {
		t.Fatal("expected password_reset token rejected by ConsumeVerifyEmailToken")
	}
	if _, err := st.ConsumePasswordResetToken(ctx, "rst-new", hash1, now.Add(2*time.Minute)); err != nil {
		t.Fatalf("expected latest reset token to succeed, got %v", err)
	}
}
