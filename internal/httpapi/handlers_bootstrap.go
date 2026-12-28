package httpapi

import (
	"encoding/json"
	"net/http"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
)

type bootstrapPluginDTO struct {
	ID                   string                        `json:"id"`
	DisplayName          string                        `json:"displayName"`
	Version              string                        `json:"version,omitempty"`
	OutlineSchemaVersion int                           `json:"outlineSchemaVersion,omitempty"`
	Status               string                        `json:"status"`
	Capabilities         *contracts.PluginCapabilities `json:"capabilities,omitempty"`
	SettingsSchema       json.RawMessage               `json:"settingsSchema,omitempty"`
	ClientPlugin         *contracts.ClientPluginBundle `json:"clientPlugin,omitempty"`
}

type bootstrapResponseDTO struct {
	Authenticated        bool                 `json:"authenticated"`
	Principal            *authz.Principal     `json:"principal"`
	CoreDocSchemaVersion int                  `json:"coreDocSchemaVersion"`
	RegistrationEnabled  bool                 `json:"registrationEnabled"`
	AllowedPlugins       []bootstrapPluginDTO `json:"allowedPlugins"`
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) error {
	sp, authenticated, hadCookie, err := s.sessionMgr.AuthenticateRequest(r.Context(), w, r)
	if err != nil {
		return err
	}

	var principalPtr *authz.Principal
	azPrincipal := authz.Principal{Authenticated: false}
	if authenticated {
		p := authz.Principal{
			Authenticated: true,
			UserID:        sp.UserID,
			Username:      sp.Username,
			Role:          sp.Role,
		}
		principalPtr = &p
		azPrincipal = p
	} else if hadCookie {
		// Clear expired/invalid cookie while returning 200 authenticated:false so public plugins work.
		s.sessionMgr.ClearCookie(w)
	}

	pluginsCfg := s.currentPlugins()
	allowed := make([]bootstrapPluginDTO, 0, len(pluginsCfg.Plugins))
	for _, cfg := range pluginsCfg.Plugins {
		ok, err := s.authorizer.CanAccessPlugin(r.Context(), cfg, azPrincipal)
		if err != nil {
			return err
		}
		if !ok {
			continue
		}
		allowed = append(allowed, s.buildBootstrapPlugin(r, cfg))
	}

	return writeJSON(w, http.StatusOK, bootstrapResponseDTO{
		Authenticated:        authenticated,
		Principal:            principalPtr,
		CoreDocSchemaVersion: config.CoreDocSchemaVersion,
		RegistrationEnabled:  s.registrationEnabled,
		AllowedPlugins:       allowed,
	})
}

func (s *Server) buildBootstrapPlugin(r *http.Request, cfg config.PluginConfig) bootstrapPluginDTO {
	if s.manifests == nil {
		return bootstrapPluginDTO{
			ID:          cfg.ID,
			DisplayName: cfg.ID,
			Status:      pluginproxy.StatusUnavailable,
		}
	}

	st := s.manifests.Get(r.Context(), cfg)
	if st.Manifest == nil {
		return bootstrapPluginDTO{
			ID:          cfg.ID,
			DisplayName: cfg.ID,
			Status:      st.Status,
		}
	}

	caps := st.Manifest.Capabilities
	dto := bootstrapPluginDTO{
		ID:                   cfg.ID,
		DisplayName:          st.Manifest.DisplayName,
		Version:              st.Manifest.Version,
		OutlineSchemaVersion: st.Manifest.OutlineSchemaVersion,
		Status:               st.Status,
		Capabilities:         &caps,
	}
	if st.Status == pluginproxy.StatusReady {
		if len(st.Manifest.SettingsSchema) > 0 {
			dto.SettingsSchema = st.Manifest.SettingsSchema
		}
		if st.Manifest.ClientPlugin != nil {
			dto.ClientPlugin = pluginproxy.RewriteClientPlugin(cfg.ID, st.Manifest.ClientPlugin)
		}
	}
	return dto
}
