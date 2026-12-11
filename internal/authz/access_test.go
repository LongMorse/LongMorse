package authz_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

type fakeGrantStore struct {
	granted map[string]bool
	err     error
}

func (f *fakeGrantStore) HasActiveGrant(_ context.Context, pluginID, userID string) (bool, error) {
	if f.err != nil {
		return false, f.err
	}
	return f.granted[pluginID+":"+userID], nil
}

func (f *fakeGrantStore) ListGrants(context.Context, store.GrantFilter) ([]store.PluginGrant, error) {
	return nil, nil
}
func (f *fakeGrantStore) GrantPlugin(context.Context, string, string, string, time.Time) error {
	return nil
}
func (f *fakeGrantStore) RevokePluginAndEnqueueCleanup(context.Context, string, string, bool, time.Time) (*store.CleanupJob, error) {
	return nil, nil
}
func (f *fakeGrantStore) ListOrphanedPluginIDs(context.Context, map[string]bool) ([]string, error) {
	return nil, nil
}
func (f *fakeGrantStore) DeprovisionPlugin(context.Context, string) (store.DeprovisionCounts, error) {
	return store.DeprovisionCounts{}, nil
}

func TestCanAccessPluginAndNonEnumeration(t *testing.T) {
	ctx := context.Background()
	az := authz.NewAuthorizer(&fakeGrantStore{
		granted: map[string]bool{"private-src:u-1": true},
	})

	plugins := config.PluginsConfig{
		SchemaVersion: 1,
		Plugins: []config.PluginConfig{
			{ID: "public-src", Endpoint: "http://p1:9001", Visibility: config.VisibilityPublic, Enabled: true},
			{ID: "auth-src", Endpoint: "http://p2:9002", Visibility: config.VisibilityAuthenticated, Enabled: true},
			{ID: "private-src", Endpoint: "http://p3:9003", Visibility: config.VisibilityAdminGated, Enabled: true},
			{ID: "disabled-src", Endpoint: "http://p4:9004", Visibility: config.VisibilityPublic, Enabled: false},
			{ID: "unknown-vis", Endpoint: "http://p5:9005", Visibility: "weird", Enabled: true},
		},
	}

	anon := authz.Principal{Authenticated: false}
	user1 := authz.Principal{Authenticated: true, UserID: "u-1", Username: "alice", Role: store.RoleUser}
	user2 := authz.Principal{Authenticated: true, UserID: "u-2", Username: "bob", Role: store.RoleUser}

	if _, err := az.RequirePluginAccess(ctx, plugins, "public-src", anon); err != nil {
		t.Fatalf("anonymous should access enabled public plugin: %v", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "auth-src", anon); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("anonymous on authenticated plugin: got %v, want ErrNotFound (404)", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "auth-src", user2); err != nil {
		t.Fatalf("authenticated user should access auth-src: %v", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "private-src", user2); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("ungranted user on admin-gated plugin: got %v, want ErrNotFound (404)", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "private-src", user1); err != nil {
		t.Fatalf("granted user should access private-src: %v", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "disabled-src", user1); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("disabled plugin: got %v, want ErrNotFound (404)", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "nonexistent", user1); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("unknown plugin: got %v, want ErrNotFound (404)", err)
	}
	if _, err := az.RequirePluginAccess(ctx, plugins, "unknown-vis", user1); !errors.Is(err, apperr.ErrNotFound) {
		t.Fatalf("unknown visibility: got %v, want ErrNotFound (404)", err)
	}

	boom := errors.New("db error")
	azErr := authz.NewAuthorizer(&fakeGrantStore{err: boom})
	if _, err := azErr.RequirePluginAccess(ctx, plugins, "private-src", user1); !errors.Is(err, boom) {
		t.Fatalf("expected propagated grant store error, got %v", err)
	}
}
