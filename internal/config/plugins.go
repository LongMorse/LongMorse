package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

// Plugin visibility levels configured in static plugins.json.
const (
	VisibilityPublic        = "public"
	VisibilityAuthenticated = "authenticated"
	VisibilityAdminGated    = "admin-gated"
)

var pluginIDRe = regexp.MustCompile(PluginIDPattern)

// PluginsConfig mirrors the static :ro plugins.json file.
type PluginsConfig struct {
	SchemaVersion int            `json:"schemaVersion"`
	Plugins       []PluginConfig `json:"plugins"`
}

// PluginConfig declares one external server plugin inside plugins.json.
type PluginConfig struct {
	ID         string `json:"id"`
	Endpoint   string `json:"endpoint"`
	Visibility string `json:"visibility"`
	Enabled    bool   `json:"enabled"`
}

// LoadPluginsConfig reads and validates plugins.json from disk.
func LoadPluginsConfig(path string, allowlist *URLAllowlist) (PluginsConfig, error) {
	raw, err := os.ReadFile(path) //nolint:gosec // path is explicit operator config file path
	if err != nil {
		return PluginsConfig{}, fmt.Errorf("read plugins config %s: %w", path, err)
	}
	return ParsePluginsConfig(raw, allowlist)
}

// ParsePluginsConfig strictly decodes and validates plugins.json bytes.
func ParsePluginsConfig(raw []byte, allowlist *URLAllowlist) (PluginsConfig, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()

	var cfg PluginsConfig
	if err := dec.Decode(&cfg); err != nil {
		return PluginsConfig{}, fmt.Errorf("decode plugins.json: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return PluginsConfig{}, fmt.Errorf("decode plugins.json: unexpected trailing JSON data")
	}

	if cfg.SchemaVersion != PluginsSchemaVersion {
		return PluginsConfig{}, fmt.Errorf("unsupported plugins.json schemaVersion %d (want %d)", cfg.SchemaVersion, PluginsSchemaVersion)
	}
	if len(cfg.Plugins) > 0 && allowlist.Empty() {
		return PluginsConfig{}, fmt.Errorf("LONGMORSE_PLUGIN_URL_ALLOWLIST must be set when plugins.json defines plugins")
	}

	seen := make(map[string]bool, len(cfg.Plugins))
	for i := range cfg.Plugins {
		if err := validatePluginEntry(&cfg.Plugins[i], seen, allowlist); err != nil {
			return PluginsConfig{}, err
		}
	}
	return cfg, nil
}

func validatePluginEntry(p *PluginConfig, seen map[string]bool, allowlist *URLAllowlist) error {
	if !pluginIDRe.MatchString(p.ID) {
		return fmt.Errorf("invalid plugin id %q", p.ID)
	}
	if seen[p.ID] {
		return fmt.Errorf("duplicate plugin id %q", p.ID)
	}
	seen[p.ID] = true

	switch p.Visibility {
	case VisibilityPublic, VisibilityAuthenticated, VisibilityAdminGated:
	default:
		return fmt.Errorf("plugin %q has invalid visibility %q", p.ID, p.Visibility)
	}

	if err := allowlist.Allows(p.Endpoint); err != nil {
		return fmt.Errorf("plugin %q endpoint invalid: %w", p.ID, err)
	}
	p.Endpoint = strings.TrimRight(p.Endpoint, "/")
	return nil
}

// ByID returns the configured PluginConfig for id, if present.
func (c PluginsConfig) ByID(id string) (PluginConfig, bool) {
	for _, p := range c.Plugins {
		if p.ID == id {
			return p, true
		}
	}
	return PluginConfig{}, false
}

// ConfiguredIDSet returns the set of all plugin IDs declared in plugins.json.
func (c PluginsConfig) ConfiguredIDSet() map[string]bool {
	out := make(map[string]bool, len(c.Plugins))
	for _, p := range c.Plugins {
		out[p.ID] = true
	}
	return out
}
