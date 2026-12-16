// Package pluginproxy manages lazy TTL/singleflight plugin manifest caching
// and hardened reverse-proxying to external server plugin services.
package pluginproxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"golang.org/x/sync/singleflight"
)

// Plugin availability/compatibility statuses surfaced in /api/me/bootstrap and CLI.
const (
	StatusReady        = "ready"
	StatusUnavailable  = "unavailable"
	StatusIncompatible = "incompatible"
)

const bundleHashPrefixHexLen = 16

var errUpstreamRedirect = errors.New("upstream redirect blocked")

// ManifestState holds the cached /v1/manifest status for one configured plugin.
type ManifestState struct {
	PluginID   string
	Status     string
	Manifest   *contracts.PluginManifest
	BundleHash string
	ETag       string
	CheckedAt  time.Time
	Error      string
}

type manifestCacheEntry struct {
	state     ManifestState
	expiresAt time.Time
}

// ManifestCache caches /v1/manifest responses per plugin using lazy TTLs and singleflight.
type ManifestCache struct {
	validator *contracts.Validator
	client    *http.Client
	transport *http.Transport
	logger    *obs.Logger
	now       func() time.Time

	sf singleflight.Group

	mu      sync.RWMutex
	gen     uint64
	entries map[string]manifestCacheEntry
}

// NewManifestCache constructs a ManifestCache using canonical proxy timeouts and redirect blocking.
func NewManifestCache(validator *contracts.Validator, logger *obs.Logger) *ManifestCache {
	tr := newPluginTransport()
	return &ManifestCache{
		validator: validator,
		transport: tr,
		client:    newNoRedirectClient(tr, config.ProxyMetadataTimeout),
		logger:    logger,
		now:       time.Now,
		entries:   make(map[string]manifestCacheEntry),
	}
}

// WithClock overrides the clock used for cache TTLs (useful in tests).
func (c *ManifestCache) WithClock(fn func() time.Time) *ManifestCache {
	if fn != nil {
		c.now = fn
	}
	return c
}

// InvalidateAll clears cached manifests and closes idle upstream connections (used on reload).
func (c *ManifestCache) InvalidateAll() {
	c.mu.Lock()
	c.gen++
	c.entries = make(map[string]manifestCacheEntry)
	c.mu.Unlock()
	c.transport.CloseIdleConnections()
}

// Get returns a fresh cached ManifestState or fetches /v1/manifest under singleflight.
func (c *ManifestCache) Get(ctx context.Context, cfg config.PluginConfig) ManifestState {
	now := c.now()
	c.mu.RLock()
	entry, ok := c.entries[cfg.ID]
	c.mu.RUnlock()
	if ok && now.Before(entry.expiresAt) {
		return entry.state
	}
	return c.fetchSingleflight(ctx, cfg, false)
}

// Refresh forces a fresh /v1/manifest probe (preserving previous ETag for 304 checks).
func (c *ManifestCache) Refresh(ctx context.Context, cfg config.PluginConfig) ManifestState {
	return c.fetchSingleflight(ctx, cfg, true)
}

// CachedSnapshot returns the last cached ManifestState for cfg without network I/O, if any.
func (c *ManifestCache) CachedSnapshot(pluginID string) (ManifestState, bool) {
	c.mu.RLock()
	entry, ok := c.entries[pluginID]
	c.mu.RUnlock()
	if !ok {
		return ManifestState{}, false
	}
	return entry.state, true
}

func (c *ManifestCache) fetchSingleflight(ctx context.Context, cfg config.PluginConfig, force bool) ManifestState {
	if err := ctx.Err(); err != nil {
		return ManifestState{PluginID: cfg.ID, Status: StatusUnavailable, Error: err.Error()}
	}
	c.mu.RLock()
	startGen := c.gen
	c.mu.RUnlock()

	baseKey := cfg.ID
	if force {
		baseKey += "#refresh"
	}
	sfKey := fmt.Sprintf("%s#%d", baseKey, startGen)

	ch := c.sf.DoChan(sfKey, func() (any, error) {
		probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), config.ProxyMetadataTimeout)
		defer cancel()
		return c.probeManifest(probeCtx, cfg, startGen), nil
	})
	select {
	case res := <-ch:
		if res.Err != nil {
			return ManifestState{PluginID: cfg.ID, Status: StatusUnavailable, Error: res.Err.Error()}
		}
		state, ok := res.Val.(ManifestState)
		if !ok {
			return ManifestState{PluginID: cfg.ID, Status: StatusUnavailable, Error: "internal manifest probe error"}
		}
		return state
	case <-ctx.Done():
		return ManifestState{PluginID: cfg.ID, Status: StatusUnavailable, Error: ctx.Err().Error()}
	}
}

func (c *ManifestCache) probeManifest(ctx context.Context, cfg config.PluginConfig, startGen uint64) ManifestState {
	now := c.now().UTC()
	prev, hasPrev := c.CachedSnapshot(cfg.ID)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.Endpoint+"/v1/manifest", nil)
	if err != nil {
		return c.storeNegative(cfg.ID, prev, hasPrev, now, StatusUnavailable, err.Error(), startGen)
	}
	req.Header.Set("X-LongMorse-Core-Doc-Schema", strconv.Itoa(config.CoreDocSchemaVersion))
	if hasPrev && prev.ETag != "" {
		req.Header.Set("If-None-Match", prev.ETag)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		c.transport.CloseIdleConnections()
		return c.storeNegative(cfg.ID, prev, hasPrev, now, StatusUnavailable, err.Error(), startGen)
	}
	var closeErr error
	defer closeBody(resp.Body, &closeErr)

	if resp.StatusCode == http.StatusNotModified && hasPrev && prev.Manifest != nil {
		state := prev
		state.CheckedAt = now
		if newETag := strings.TrimSpace(resp.Header.Get("ETag")); newETag != "" {
			state.ETag = newETag
		}
		c.storeEntry(cfg.ID, state, now.Add(ttlForStatus(state.Status)), startGen)
		return state
	}

	if resp.StatusCode != http.StatusOK {
		return c.storeNegative(cfg.ID, prev, hasPrev, now, StatusUnavailable, fmt.Sprintf("manifest HTTP %d", resp.StatusCode), startGen)
	}

	raw, err := readCappedBody(resp.Body, config.ProxyMetadataMaxBytes)
	if err != nil {
		return c.storeNegative(cfg.ID, prev, hasPrev, now, StatusUnavailable, err.Error(), startGen)
	}

	state := c.evaluateManifest(cfg, raw, strings.TrimSpace(resp.Header.Get("ETag")), now)
	c.storeEntry(cfg.ID, state, now.Add(ttlForStatus(state.Status)), startGen)
	return state
}

func (c *ManifestCache) evaluateManifest(cfg config.PluginConfig, raw []byte, etag string, now time.Time) ManifestState {
	if err := c.validator.ValidatePluginManifest(raw); err != nil {
		c.logIncompatible(cfg.ID, err.Error())
		return ManifestState{PluginID: cfg.ID, Status: StatusIncompatible, CheckedAt: now, Error: err.Error()}
	}

	var manifest contracts.PluginManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		c.logIncompatible(cfg.ID, err.Error())
		return ManifestState{PluginID: cfg.ID, Status: StatusIncompatible, CheckedAt: now, Error: err.Error()}
	}

	if reason := checkCompatibility(cfg, &manifest); reason != "" {
		c.logIncompatible(cfg.ID, reason)
		return ManifestState{PluginID: cfg.ID, Status: StatusIncompatible, Manifest: &manifest, ETag: etag, CheckedAt: now, Error: reason}
	}

	bundleHash := ""
	if manifest.ClientPlugin != nil && len(manifest.ClientPlugin.SHA256) >= bundleHashPrefixHexLen {
		bundleHash = manifest.ClientPlugin.SHA256[:bundleHashPrefixHexLen]
	}
	return ManifestState{
		PluginID:   cfg.ID,
		Status:     StatusReady,
		Manifest:   &manifest,
		BundleHash: bundleHash,
		ETag:       etag,
		CheckedAt:  now,
	}
}

func checkCompatibility(cfg config.PluginConfig, m *contracts.PluginManifest) string {
	if m.ID != cfg.ID {
		return fmt.Sprintf("manifest id %q does not match plugins.json id %q", m.ID, cfg.ID)
	}
	if m.MinCoreDocumentSchemaVersion > config.CoreDocSchemaVersion || m.MaxCoreDocumentSchemaVersion < config.CoreDocSchemaVersion {
		return fmt.Sprintf("unsupported document schema range %d..%d (core supports %d)",
			m.MinCoreDocumentSchemaVersion, m.MaxCoreDocumentSchemaVersion, config.CoreDocSchemaVersion)
	}
	if m.RequiresAuthenticatedUser && cfg.Visibility == config.VisibilityPublic {
		return "requiresAuthenticatedUser=true conflicts with visibility=public"
	}
	if m.ClientPlugin != nil {
		if err := ValidateClientBundlePaths(m.ClientPlugin); err != nil {
			return err.Error()
		}
	}
	return ""
}

// ValidateClientBundlePaths ensures clientPlugin.entry and assets start with /v1/client/ cleanly.
func ValidateClientBundlePaths(cp *contracts.ClientPluginBundle) error {
	if cp == nil {
		return nil
	}
	if err := validateClientAssetURI(cp.Entry); err != nil {
		return fmt.Errorf("invalid clientPlugin.entry: %w", err)
	}
	for _, asset := range cp.Assets {
		if err := validateClientAssetURI(asset); err != nil {
			return fmt.Errorf("invalid clientPlugin.assets entry %q: %w", asset, err)
		}
	}
	return nil
}

func validateClientAssetURI(uri string) error {
	if !strings.HasPrefix(uri, "/v1/client/") {
		return fmt.Errorf("must start with /v1/client/")
	}
	rel := strings.TrimPrefix(uri, "/v1/client/")
	return ValidateRelativePathSegment(rel)
}

// RewriteClientPlugin rewrites /v1/client/... asset paths to /plugins/{id}/client/{hash}/...
func RewriteClientPlugin(pluginID string, cp *contracts.ClientPluginBundle) *contracts.ClientPluginBundle {
	if cp == nil || len(cp.SHA256) < bundleHashPrefixHexLen {
		return nil
	}
	bundleHash := cp.SHA256[:bundleHashPrefixHexLen]
	prefix := fmt.Sprintf("/plugins/%s/client/%s/", pluginID, bundleHash)
	rewritten := &contracts.ClientPluginBundle{
		Entry:  prefix + strings.TrimPrefix(cp.Entry, "/v1/client/"),
		SHA256: cp.SHA256,
		Assets: make([]string, len(cp.Assets)),
	}
	for i, asset := range cp.Assets {
		rewritten.Assets[i] = prefix + strings.TrimPrefix(asset, "/v1/client/")
	}
	return rewritten
}

func (c *ManifestCache) storeNegative(pluginID string, prev ManifestState, hasPrev bool, now time.Time, status, errMsg string, startGen uint64) ManifestState {
	state := ManifestState{
		PluginID:  pluginID,
		Status:    status,
		CheckedAt: now,
		Error:     errMsg,
	}
	if hasPrev && prev.Manifest != nil {
		state.Manifest = prev.Manifest
		state.BundleHash = prev.BundleHash
		state.ETag = prev.ETag
	}
	c.storeEntry(pluginID, state, now.Add(config.ManifestNegativeTTL), startGen)
	return state
}

func (c *ManifestCache) storeEntry(pluginID string, state ManifestState, expiresAt time.Time, startGen uint64) {
	c.mu.Lock()
	if c.gen == startGen {
		c.entries[pluginID] = manifestCacheEntry{state: state, expiresAt: expiresAt}
	}
	c.mu.Unlock()
}

func (c *ManifestCache) logIncompatible(pluginID, reason string) {
	if c.logger == nil {
		return
	}
	c.logger.Alert("plugin_incompatible", pluginID, "plugin manifest incompatible", config.QuotaAlertCooldown, "reason", reason)
}

func ttlForStatus(status string) time.Duration {
	if status == StatusReady {
		return config.ManifestReadyTTL
	}
	return config.ManifestNegativeTTL
}

func newPluginTransport() *http.Transport {
	return &http.Transport{
		Proxy:                 nil,
		MaxIdleConns:          32,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: config.ProxyMetadataTimeout,
	}
}

func newNoRedirectClient(tr *http.Transport, timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errUpstreamRedirect
		},
	}
}

func closeBody(body io.Closer, retErr *error) {
	if body == nil {
		return
	}
	if err := body.Close(); err != nil && *retErr == nil {
		*retErr = err
	}
}

func readCappedBody(r io.Reader, maxBytes int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, fmt.Errorf("upstream response exceeded %d bytes", maxBytes)
	}
	return raw, nil
}
