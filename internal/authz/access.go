// Package authz implements centralized plugin authorization and 404 non-enumeration.
package authz

import (
	"context"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store"
)

// Principal describes the authenticated (or anonymous) caller identity.
type Principal struct {
	Authenticated bool   `json:"-"`
	UserID        string `json:"userId"`
	Username      string `json:"username"`
	Role          string `json:"role"`
}

// RoleAnonymous is injected in X-LongMorse-Role for anonymous public-plugin calls.
const RoleAnonymous = "anonymous"

// Authorizer enforces centralized CanAccessPlugin authorization checks.
type Authorizer struct {
	grants store.GrantStore
}

// NewAuthorizer constructs an Authorizer backed by grants.
func NewAuthorizer(grants store.GrantStore) *Authorizer {
	return &Authorizer{grants: grants}
}

// CanAccessPlugin evaluates whether p may access cfg.
func (a *Authorizer) CanAccessPlugin(ctx context.Context, cfg config.PluginConfig, p Principal) (bool, error) {
	if !cfg.Enabled {
		return false, nil
	}
	switch cfg.Visibility {
	case config.VisibilityPublic:
		return true, nil
	case config.VisibilityAuthenticated:
		return p.Authenticated, nil
	case config.VisibilityAdminGated:
		if !p.Authenticated || a.grants == nil {
			return false, nil
		}
		return a.grants.HasActiveGrant(ctx, cfg.ID, p.UserID)
	default:
		return false, nil
	}
}

// RequirePluginAccess returns cfg if p is authorized, or ErrNotFound (404) otherwise.
func (a *Authorizer) RequirePluginAccess(ctx context.Context, plugins config.PluginsConfig, pluginID string, p Principal) (config.PluginConfig, error) {
	cfg, ok := plugins.ByID(pluginID)
	if !ok {
		return config.PluginConfig{}, apperr.NotFound("plugin not found")
	}
	allowed, err := a.CanAccessPlugin(ctx, cfg, p)
	if err != nil {
		return config.PluginConfig{}, err
	}
	if !allowed {
		return config.PluginConfig{}, apperr.NotFound("plugin not found")
	}
	return cfg, nil
}
