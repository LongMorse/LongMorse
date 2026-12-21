package pluginproxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/authz"
	"github.com/LongMorse/LongMorse/internal/config"
)

const (
	workerCSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'"
	staleMsg  = "Plugin worker bundle updated; refresh and retry."
)

var bcp47Re = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)

// Proxy forwards authorized core traffic to configured server plugins.
type Proxy struct {
	cache         *ManifestCache
	metaClient    *http.Client
	contentClient *http.Client
	transport     *http.Transport
}

// NewProxy constructs a hardened Proxy sharing cache's transport/manifest state.
func NewProxy(cache *ManifestCache) *Proxy {
	contentTr := newPluginTransport()
	contentTr.ResponseHeaderTimeout = config.ProxyContentIdleTimeout
	return &Proxy{
		cache:         cache,
		transport:     contentTr,
		metaClient:    newNoRedirectClient(cache.transport, config.ProxyMetadataTimeout),
		contentClient: newNoRedirectClient(contentTr, 0),
	}
}

// InvalidateConnections closes idle proxy connections (used on SIGHUP).
func (p *Proxy) InvalidateConnections() {
	p.transport.CloseIdleConnections()
}

// ResolveLanguage determines the validated BCP-47 language from X-LongMorse-Language
// or Accept-Language, falling back to "en".
func ResolveLanguage(r *http.Request) string {
	if explicit := strings.TrimSpace(r.Header.Get("X-LongMorse-Language")); explicit != "" {
		if bcp47Re.MatchString(explicit) {
			return explicit
		}
	}
	if accept := r.Header.Get("Accept-Language"); accept != "" {
		for _, part := range strings.Split(accept, ",") {
			tag := strings.TrimSpace(strings.SplitN(part, ";", 2)[0])
			if bcp47Re.MatchString(tag) {
				return tag
			}
		}
	}
	return "en"
}

// ValidateRelativePathSegment rejects empty paths, leading slashes, backslashes,
// parent traversal, empty segments, query/fragment markers, or control characters.
func ValidateRelativePathSegment(rel string) error {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.HasSuffix(rel, "/") {
		return apperr.InvalidInput("invalid_path", "invalid plugin path segment")
	}
	for i := 0; i < len(rel); i++ {
		if rel[i] < 0x20 || rel[i] == 0x7f {
			return apperr.InvalidInput("invalid_path", "control character in plugin path")
		}
	}
	if strings.Contains(rel, "\\") || strings.ContainsAny(rel, "?#") {
		return apperr.InvalidInput("invalid_path", "disallowed character in plugin path")
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return apperr.InvalidInput("invalid_path", "invalid traversal or empty segment in plugin path")
		}
	}
	return nil
}

// ProxyBrowse proxies GET /plugins/{id}/api/browse -> GET /v1/browse.
func (p *Proxy) ProxyBrowse(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID string) error {
	return p.proxyMetadataRoute(w, r, cfg, principal, requestID, "/v1/browse")
}

// ProxySearch proxies GET /plugins/{id}/api/search -> GET /v1/search.
func (p *Proxy) ProxySearch(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID string) error {
	return p.proxyMetadataRoute(w, r, cfg, principal, requestID, "/v1/search")
}

// ProxyOutline proxies GET /plugins/{id}/api/outline/{workRef...} -> GET /v1/outline/{workRef...}.
func (p *Proxy) ProxyOutline(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID, workRef string) error {
	if err := ValidateRelativePathSegment(workRef); err != nil {
		return err
	}
	return p.proxyMetadataRoute(w, r, cfg, principal, requestID, "/v1/outline/"+escapePathSegments(workRef))
}

// HelpMaxBytes bounds proxied plugin /v1/help responses (64 KiB).
const HelpMaxBytes int64 = 64 * 1024

// ProxyHelp proxies GET /plugins/{id}/api/help -> GET /v1/help.
func (p *Proxy) ProxyHelp(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID string) error {
	return p.proxyMetadataRouteWithLimit(w, r, cfg, principal, requestID, "/v1/help", HelpMaxBytes)
}

func (p *Proxy) proxyMetadataRoute(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID, upstreamPath string) error {
	return p.proxyMetadataRouteWithLimit(w, r, cfg, principal, requestID, upstreamPath, config.ProxyMetadataMaxBytes)
}

func (p *Proxy) proxyMetadataRouteWithLimit(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID, upstreamPath string, maxBytes int64) error {
	if err := p.ensureCompatible(r.Context(), cfg); err != nil {
		return err
	}
	target := cfg.Endpoint + upstreamPath
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	resp, err := p.doUpstream(r.Context(), r, target, principal, requestID, p.metaClient, true)
	if err != nil {
		return err
	}
	var closeErr error
	defer closeBody(resp.Body, &closeErr)

	raw, err := readCappedBody(resp.Body, maxBytes)
	if err != nil {
		return apperr.UpstreamBadGateway("upstream_payload_too_large", "Plugin metadata response exceeded size limit.")
	}
	copySafeHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(raw) //nolint:errcheck // response write errors handled by http.Server
	return closeErr
}

// ProxyContent proxies GET /plugins/{id}/api/content/{unitId...} -> GET /v1/content/{unitId...}.
func (p *Proxy) ProxyContent(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID, unitID string) error {
	if err := ValidateRelativePathSegment(unitID); err != nil {
		return err
	}
	if err := p.ensureCompatible(r.Context(), cfg); err != nil {
		return err
	}

	target := cfg.Endpoint + "/v1/content/" + escapePathSegments(unitID)
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	resp, err := p.doUpstream(r.Context(), r, target, principal, requestID, p.contentClient, true)
	if err != nil {
		return err
	}
	var closeErr error
	defer closeBody(resp.Body, &closeErr)

	copySafeHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	return copyWithIdleTimeout(w, resp.Body, config.ProxyContentMaxBytes, config.ProxyContentIdleTimeout)
}

// ProxyClientAsset serves /plugins/{id}/client/{hash}/{path...} with bundle hash verification,
// 410 Gone recovery on upgrade, strict JS/WASM MIME checking, and Worker HTTP CSP.
func (p *Proxy) ProxyClientAsset(w http.ResponseWriter, r *http.Request, cfg config.PluginConfig, principal authz.Principal, requestID, reqHash, assetPath string) error {
	if err := ValidateRelativePathSegment(assetPath); err != nil {
		return err
	}

	state := p.cache.Get(r.Context(), cfg)
	if state.Status == StatusIncompatible {
		return apperr.UpstreamBadGateway("plugin_incompatible", "Plugin manifest is incompatible with core.")
	}
	if state.Status != StatusReady || state.Manifest == nil || state.Manifest.ClientPlugin == nil {
		return apperr.UpstreamUnavailable("plugin_unavailable", "Plugin client bundle unavailable.")
	}
	if state.BundleHash != reqHash {
		p.cache.Refresh(r.Context(), cfg)
		return apperr.Gone("stale_plugin_bundle", staleMsg)
	}

	target := cfg.Endpoint + "/v1/client/" + escapePathSegments(assetPath)
	resp, err := p.doUpstream(r.Context(), r, target, principal, requestID, p.metaClient, false)
	if err != nil {
		return err
	}
	var closeErr error
	defer closeBody(resp.Body, &closeErr)

	if resp.StatusCode == http.StatusNotFound {
		refreshed := p.cache.Refresh(r.Context(), cfg)
		if refreshed.BundleHash != reqHash {
			return apperr.Gone("stale_plugin_bundle", staleMsg)
		}
		return apperr.NotFound("plugin asset not found")
	}
	if resp.StatusCode != http.StatusOK {
		return apperr.UpstreamBadGateway("upstream_asset_error", fmt.Sprintf("Plugin asset returned HTTP %d.", resp.StatusCode))
	}

	ct := resp.Header.Get("Content-Type")
	if !isAllowedWorkerMIME(ct) {
		return apperr.UpstreamBadGateway("invalid_worker_mime", "Plugin client asset has disallowed Content-Type.")
	}

	raw, err := readCappedBody(resp.Body, config.ProxyClientAssetMaxBytes)
	if err != nil {
		return apperr.UpstreamBadGateway("upstream_payload_too_large", "Plugin client asset exceeded 5 MB limit.")
	}

	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("Content-Security-Policy", workerCSP)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw) //nolint:errcheck // response write errors handled by http.Server
	return closeErr
}

func (p *Proxy) ensureCompatible(ctx context.Context, cfg config.PluginConfig) error {
	state := p.cache.Get(ctx, cfg)
	if state.Status == StatusIncompatible {
		return apperr.UpstreamBadGateway("plugin_incompatible", "Plugin manifest is incompatible with core.")
	}
	if state.Status != StatusReady {
		return apperr.UpstreamUnavailable("plugin_unavailable", "Plugin is currently unavailable.")
	}
	return nil
}

func (p *Proxy) doUpstream(ctx context.Context, inbound *http.Request, target string, principal authz.Principal, requestID string, client *http.Client, allowNoCache bool) (*http.Response, error) {
	lang := ResolveLanguage(inbound)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, apperr.InvalidInput("invalid_upstream_url", "invalid plugin target URL")
	}

	copySafeRequestHeaders(req.Header, inbound.Header, allowNoCache)
	injectCoreHeaders(req.Header, principal, lang, requestID)

	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, errUpstreamRedirect) {
			return nil, apperr.UpstreamBadGateway("upstream_redirect_blocked", "Upstream plugin redirect blocked.")
		}
		if tr, ok := client.Transport.(*http.Transport); ok {
			tr.CloseIdleConnections()
		}
		return nil, apperr.Wrap(apperr.ErrUpstreamUnavailable, "plugin_unavailable", "Plugin upstream request failed.", err)
	}
	if resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest && resp.StatusCode != http.StatusNotModified {
		var closeErr error
		closeBody(resp.Body, &closeErr)
		return nil, apperr.UpstreamBadGateway("upstream_redirect_blocked", "Upstream plugin redirect blocked.")
	}
	return resp, nil
}

func copySafeRequestHeaders(dst, src http.Header, allowNoCache bool) {
	for k, vals := range src {
		lower := strings.ToLower(k)
		if strings.HasPrefix(lower, "x-longmorse-") || lower == "cookie" || lower == "authorization" {
			continue
		}
		if lower == "accept" || lower == "if-none-match" {
			for _, v := range vals {
				dst.Add(k, v)
			}
		}
	}
	if allowNoCache && hasNoCacheDirective(src.Values("Cache-Control")) {
		dst.Set("Cache-Control", "no-cache")
	}
	// Forward client User-Agent verbatim, or explicitly set "" to suppress Go's default User-Agent.
	dst.Set("User-Agent", strings.TrimSpace(src.Get("User-Agent")))
}

func hasNoCacheDirective(values []string) bool {
	for _, raw := range values {
		for _, directive := range splitCacheControlDirectives(raw) {
			if strings.EqualFold(strings.TrimSpace(directive), "no-cache") {
				return true
			}
		}
	}
	return false
}

func splitCacheControlDirectives(raw string) []string {
	var directives []string
	start := 0
	inQuotes := false
	escaped := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if escaped {
			escaped = false
			continue
		}
		if inQuotes && ch == '\\' {
			escaped = true
			continue
		}
		if ch == '"' {
			inQuotes = !inQuotes
			continue
		}
		if !inQuotes && ch == ',' {
			directives = append(directives, raw[start:i])
			start = i + 1
		}
	}
	return append(directives, raw[start:])
}

func injectCoreHeaders(h http.Header, principal authz.Principal, lang, requestID string) {
	role := authz.RoleAnonymous
	if principal.Authenticated {
		h.Set("X-LongMorse-User-Id", principal.UserID)
		role = principal.Role
	}
	h.Set("X-LongMorse-Role", role)
	h.Set("X-LongMorse-Core-Doc-Schema", strconv.Itoa(config.CoreDocSchemaVersion))
	h.Set("X-LongMorse-Language", lang)
	if requestID != "" {
		h.Set("X-Request-ID", requestID)
	}
}

func copySafeHeaders(dst, src http.Header) {
	for _, k := range []string{"Content-Type", "ETag", "Cache-Control", "Retry-After"} {
		if v := src.Get(k); v != "" {
			dst.Set(k, v)
		}
	}
	dst.Del("Set-Cookie")
}

func isAllowedWorkerMIME(rawCT string) bool {
	mediaType, _, err := mime.ParseMediaType(rawCT)
	if err != nil {
		return false
	}
	switch strings.ToLower(mediaType) {
	case "application/javascript", "text/javascript", "application/wasm":
		return true
	default:
		return false
	}
}

func escapePathSegments(rel string) string {
	segs := strings.Split(rel, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return strings.Join(segs, "/")
}

type streamReadResult struct {
	n   int
	err error
}

func copyWithIdleTimeout(dst io.Writer, src io.Reader, maxBytes int64, idleTimeout time.Duration) error {
	buf := make([]byte, 32*1024)
	var written int64
	timer := time.NewTimer(idleTimeout)
	defer timer.Stop()

	ch := make(chan streamReadResult, 1)
	for {
		res, err := readChunkWithTimeout(src, buf, timer, idleTimeout, ch)
		if err != nil {
			return err
		}
		done, err := writeStreamChunk(dst, buf, res, &written, maxBytes)
		if err != nil {
			return err
		}
		if done {
			return nil
		}
	}
}

func writeStreamChunk(dst io.Writer, buf []byte, res streamReadResult, written *int64, maxBytes int64) (bool, error) {
	if res.n > 0 {
		*written += int64(res.n)
		if *written > maxBytes {
			return false, apperr.UpstreamBadGateway("upstream_payload_too_large", "Plugin content exceeded 50 MB limit.")
		}
		if _, wErr := dst.Write(buf[:res.n]); wErr != nil {
			return false, wErr
		}
	}
	if res.err == nil {
		return false, nil
	}
	if errors.Is(res.err, io.EOF) {
		return true, nil
	}
	return false, res.err
}

func readChunkWithTimeout(src io.Reader, buf []byte, timer *time.Timer, idleTimeout time.Duration, ch chan streamReadResult) (streamReadResult, error) {
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(idleTimeout)

	go func() {
		n, err := src.Read(buf)
		ch <- streamReadResult{n: n, err: err}
	}()

	select {
	case <-timer.C:
		return streamReadResult{}, apperr.UpstreamUnavailable("upstream_idle_timeout", "Plugin content stream timed out.")
	case res := <-ch:
		return res, nil
	}
}
