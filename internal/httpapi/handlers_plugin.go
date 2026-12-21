package httpapi

import (
	"net/http"
	"strings"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
)

func (s *Server) resolvePluginRequest(w http.ResponseWriter, r *http.Request) (config.PluginConfig, authz.Principal, string, error) {
	sp, authenticated, _, err := s.sessionMgr.AuthenticateRequest(r.Context(), w, r)
	if err != nil {
		return config.PluginConfig{}, authz.Principal{}, "", err
	}
	principal := authz.Principal{Authenticated: authenticated}
	if authenticated {
		principal.UserID = sp.UserID
		principal.Username = sp.Username
		principal.Role = sp.Role
	}

	pluginID := r.PathValue("id")
	cfg, err := s.authorizer.RequirePluginAccess(r.Context(), s.currentPlugins(), pluginID, principal)
	if err != nil {
		return config.PluginConfig{}, authz.Principal{}, "", err
	}
	return cfg, principal, obs.RequestIDFromContext(r.Context()), nil
}

func (s *Server) handlePluginBrowse(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	return s.proxy.ProxyBrowse(w, r, cfg, principal, reqID)
}

func (s *Server) handlePluginSearch(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	return s.proxy.ProxySearch(w, r, cfg, principal, reqID)
}

func (s *Server) handlePluginHelp(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	return s.proxy.ProxyHelp(w, r, cfg, principal, reqID)
}

func (s *Server) handlePluginOutline(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	workRef := r.PathValue("workRef")
	if err := checkRawCatchAll(r, "/plugins/"+cfg.ID+"/api/outline/", workRef); err != nil {
		return err
	}
	return s.proxy.ProxyOutline(w, r, cfg, principal, reqID, workRef)
}

func (s *Server) handlePluginContent(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	unitID := r.PathValue("unitId")
	if err := checkRawCatchAll(r, "/plugins/"+cfg.ID+"/api/content/", unitID); err != nil {
		return err
	}
	return s.proxy.ProxyContent(w, r, cfg, principal, reqID, unitID)
}

func (s *Server) handlePluginClientAsset(w http.ResponseWriter, r *http.Request) error {
	cfg, principal, reqID, err := s.resolvePluginRequest(w, r)
	if err != nil {
		return err
	}
	reqHash := r.PathValue("hash")
	assetPath := r.PathValue("path")
	if err := checkRawCatchAll(r, "/plugins/"+cfg.ID+"/client/"+reqHash+"/", assetPath); err != nil {
		return err
	}
	return s.proxy.ProxyClientAsset(w, r, cfg, principal, reqID, reqHash, assetPath)
}

func checkRawCatchAll(r *http.Request, prefix, resolved string) error {
	rawPath := r.URL.EscapedPath()
	if strings.HasPrefix(rawPath, prefix) {
		rawTail := strings.TrimPrefix(rawPath, prefix)
		if strings.Contains(rawTail, "//") || strings.Contains(rawTail, "..") || strings.Contains(strings.ToLower(rawTail), "%5c") {
			return apperr.InvalidInput("invalid_path", "invalid plugin path segment")
		}
	}
	return pluginproxy.ValidateRelativePathSegment(resolved)
}
