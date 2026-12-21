package tck

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
)

var (
	staticModuleImportRe = regexp.MustCompile(`(?m)\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']`)
	dynamicImportRe      = regexp.MustCompile(`\bimport\s*\(\s*["']([^"']+)["']\s*\)`)
)

func (r *Runner) checkHealthz(ctx context.Context) (string, error) {
	resp, err := r.doRequest(ctx, http.MethodGet, "/v1/healthz", nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return "", err
	}
	if resp.statusCode != http.StatusOK {
		return "", fmt.Errorf("GET /v1/healthz returned HTTP %d, want 200", resp.statusCode)
	}
	return "200 OK", nil
}

func (r *Runner) checkManifest(ctx context.Context) (*contracts.PluginManifest, string, error) {
	resp, err := r.doRequest(ctx, http.MethodGet, "/v1/manifest", nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return nil, "", err
	}
	if resp.statusCode != http.StatusOK {
		return nil, "", fmt.Errorf("GET /v1/manifest returned HTTP %d, want 200", resp.statusCode)
	}
	if err := r.validator.ValidatePluginManifest(resp.body); err != nil {
		return nil, "", fmt.Errorf("manifest schema validation failed: %w", err)
	}

	var manifest contracts.PluginManifest
	if err := json.Unmarshal(resp.body, &manifest); err != nil {
		return nil, "", fmt.Errorf("decode manifest: %w", err)
	}
	if manifest.ClientPlugin != nil {
		if err := pluginproxy.ValidateClientBundlePaths(manifest.ClientPlugin); err != nil {
			return nil, "", err
		}
	}

	etag := strings.TrimSpace(resp.headers.Get("ETag"))
	if etag == "" {
		return nil, "", fmt.Errorf("GET /v1/manifest missing required ETag header")
	}
	condResp, err := r.doRequest(ctx, http.MethodGet, "/v1/manifest", map[string]string{"If-None-Match": etag}, config.ProxyMetadataMaxBytes)
	if err != nil {
		return nil, "", err
	}
	if condResp.statusCode != http.StatusNotModified {
		return nil, "", fmt.Errorf("GET /v1/manifest with If-None-Match=%s returned HTTP %d, want 304", etag, condResp.statusCode)
	}
	return &manifest, fmt.Sprintf("plugin %s v%s (ETag/304 verified)", manifest.ID, manifest.Version), nil
}

type browseResult struct {
	unitID        string
	detail        string
	sawOnDemand   bool
	workRefs      []string
	facetOptionID string
}

func (r *Runner) checkBrowse(ctx context.Context, manifest *contracts.PluginManifest) (browseResult, error) {
	seenRefs := make(map[string]bool)
	res, err := r.browseNode(ctx, "", 0, seenRefs)
	if err != nil {
		return browseResult{}, err
	}
	if res.sawOnDemand && (manifest == nil || !manifest.Capabilities.WorkOutline) {
		return browseResult{}, fmt.Errorf("/v1/browse emitted acquisition=\"on-demand\" node without capabilities.workOutline=true in manifest")
	}
	if res.facetOptionID != "" {
		if err := r.verifyFacetBrowse(ctx, res.facetOptionID); err != nil {
			return browseResult{}, err
		}
		res.detail += "; facet verified"
	}
	return res, nil
}

func (r *Runner) browseNode(ctx context.Context, nodeID string, depth int, seenRefs map[string]bool) (browseResult, error) {
	br, pathAndQuery, err := r.fetchBrowsePage(ctx, nodeID)
	if err != nil {
		return browseResult{}, err
	}
	out := collectBrowsePage(br.Nodes, depth, seenRefs)
	out.facetOptionID = pickFacetOptionID(br.Facets)
	if out.unitID != "" {
		return out, nil
	}
	return r.descendBrowseGroup(ctx, br.Nodes, pathAndQuery, depth, seenRefs, out)
}

func (r *Runner) fetchBrowsePage(ctx context.Context, nodeID string) (contracts.BrowseResponse, string, error) {
	pathAndQuery := "/v1/browse"
	if nodeID != "" {
		pathAndQuery += "?node=" + url.QueryEscape(nodeID)
	}
	resp, err := r.doRequest(ctx, http.MethodGet, pathAndQuery, nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return contracts.BrowseResponse{}, "", err
	}
	if resp.statusCode != http.StatusOK {
		return contracts.BrowseResponse{}, "", fmt.Errorf("GET %s returned HTTP %d, want 200", pathAndQuery, resp.statusCode)
	}
	if err := r.validator.ValidateBrowseResponse(resp.body); err != nil {
		return contracts.BrowseResponse{}, "", fmt.Errorf("%s schema validation failed: %w", pathAndQuery, err)
	}
	var br contracts.BrowseResponse
	if err := json.Unmarshal(resp.body, &br); err != nil {
		return contracts.BrowseResponse{}, "", fmt.Errorf("decode BrowseResponse: %w", err)
	}
	if len(br.Nodes) == 0 {
		return contracts.BrowseResponse{}, "", fmt.Errorf("%s returned empty nodes list", pathAndQuery)
	}
	return br, pathAndQuery, nil
}

func collectBrowsePage(nodes []contracts.BrowseNode, depth int, seenRefs map[string]bool) browseResult {
	var out browseResult
	for _, n := range nodes {
		if n.Acquisition == "on-demand" {
			out.sawOnDemand = true
		}
		if ref := browseOutlineRef(n); ref != "" && !seenRefs[ref] && len(out.workRefs) < 2 {
			seenRefs[ref] = true
			out.workRefs = append(out.workRefs, ref)
		}
		if out.unitID == "" && n.Kind == "unit" {
			out.unitID = n.ID
			out.detail = fmt.Sprintf("discovered unit %q at depth %d", n.ID, depth)
		}
	}
	return out
}

func (r *Runner) descendBrowseGroup(ctx context.Context, nodes []contracts.BrowseNode, pathAndQuery string, depth int, seenRefs map[string]bool, parent browseResult) (browseResult, error) {
	if depth >= maxBrowseDepth {
		return browseResult{}, fmt.Errorf("no playable unit node found within browse depth %d", maxBrowseDepth)
	}
	for _, n := range nodes {
		if n.Kind != "group" {
			continue
		}
		child, err := r.browseNode(ctx, n.ID, depth+1, seenRefs)
		if err != nil {
			return browseResult{}, err
		}
		return mergeBrowseResults(parent, child), nil
	}
	return browseResult{}, fmt.Errorf("no unit or group nodes found at %s", pathAndQuery)
}

func mergeBrowseResults(parent, child browseResult) browseResult {
	child.sawOnDemand = child.sawOnDemand || parent.sawOnDemand
	if child.facetOptionID == "" {
		child.facetOptionID = parent.facetOptionID
	}
	for _, ref := range parent.workRefs {
		if len(child.workRefs) >= 2 {
			break
		}
		child.workRefs = appendUniqueRef(child.workRefs, ref)
	}
	return child
}

func browseOutlineRef(n contracts.BrowseNode) string {
	isLib := n.LibraryEntry != nil && *n.LibraryEntry
	if !isLib && n.Acquisition != "on-demand" {
		return ""
	}
	if isLib {
		return n.ID
	}
	if n.WorkRef != "" {
		return n.WorkRef
	}
	return n.WorkID
}

func appendUniqueRef(refs []string, candidate string) []string {
	for _, existing := range refs {
		if existing == candidate {
			return refs
		}
	}
	return append(refs, candidate)
}

func (r *Runner) checkOutline(ctx context.Context, workRefs []string) (string, string, error) {
	if len(workRefs) == 0 {
		return "", "", fmt.Errorf("capabilities.workOutline is true but no on-demand or libraryEntry workRef was discovered in /v1/browse")
	}

	seenNodeIDs := make(map[string]string)
	var firstUnitID string
	checked := 0
	for i := 0; i < len(workRefs) && checked < 2; i++ {
		unitFromOutline, err := r.verifySingleOutline(ctx, workRefs[i], seenNodeIDs)
		if err != nil {
			return "", "", err
		}
		if firstUnitID == "" {
			firstUnitID = unitFromOutline
		}
		checked++
	}

	probeResp, err := r.doRequest(ctx, http.MethodGet, "/v1/outline/nonexistent-tck-probe-404", nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return "", "", err
	}
	if probeResp.statusCode != http.StatusNotFound {
		return "", "", fmt.Errorf("unknown /v1/outline/* workRef returned HTTP %d, want 404", probeResp.statusCode)
	}
	return firstUnitID, fmt.Sprintf("validated %d work outline(s) (%d unique nodeIds) + 404 probe", checked, len(seenNodeIDs)), nil
}

func (r *Runner) verifySingleOutline(ctx context.Context, ref string, seenNodeIDs map[string]string) (string, error) {
	if err := pluginproxy.ValidateRelativePathSegment(ref); err != nil {
		return "", fmt.Errorf("outline workRef %q invalid: %w", ref, err)
	}
	pathAndQuery := "/v1/outline/" + escapeSegments(ref)
	resp, err := r.doRequest(ctx, http.MethodGet, pathAndQuery, nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return "", err
	}
	if resp.statusCode != http.StatusOK {
		return "", fmt.Errorf("GET %s returned HTTP %d, want 200", pathAndQuery, resp.statusCode)
	}
	if err := r.validator.ValidateWorkOutlineResponse(resp.body); err != nil {
		return "", fmt.Errorf("%s schema validation failed: %w", pathAndQuery, err)
	}
	var outline contracts.WorkOutlineResponse
	if err := json.Unmarshal(resp.body, &outline); err != nil {
		return "", fmt.Errorf("decode WorkOutlineResponse %s: %w", pathAndQuery, err)
	}
	return collectOutlineNodeIDs(ref, outline.Nodes, seenNodeIDs)
}

func unitFetchRef(n contracts.CatalogTreeNode) string {
	if n.Kind != "unit" {
		return ""
	}
	if n.PluginRef != "" {
		return n.PluginRef
	}
	return n.UnitID
}

func collectOutlineNodeIDs(workRef string, nodes []contracts.CatalogTreeNode, seen map[string]string) (string, error) {
	var firstUnit string
	for _, n := range nodes {
		if prevWork, exists := seen[n.NodeID]; exists {
			return "", fmt.Errorf("duplicate CatalogTreeNode.nodeId %q (seen in %q and %q); nodeId must be unique across all works", n.NodeID, prevWork, workRef)
		}
		seen[n.NodeID] = workRef
		if firstUnit == "" {
			firstUnit = unitFetchRef(n)
		}
		if len(n.Children) == 0 {
			continue
		}
		childUnit, err := collectOutlineNodeIDs(workRef, n.Children, seen)
		if err != nil {
			return "", err
		}
		if firstUnit == "" {
			firstUnit = childUnit
		}
	}
	return firstUnit, nil
}

func pickFacetOptionID(facets []contracts.BrowseFacetGroup) string {
	var fallback string
	for _, grp := range facets {
		for _, opt := range grp.Options {
			if opt.ID == "" {
				continue
			}
			if fallback == "" {
				fallback = opt.ID
			}
			if opt.Active == nil || !*opt.Active {
				return opt.ID
			}
		}
	}
	return fallback
}

func (r *Runner) verifyFacetBrowse(ctx context.Context, optionID string) error {
	pathAndQuery := "/v1/browse?node=" + url.QueryEscape(optionID)
	resp, err := r.doRequest(ctx, http.MethodGet, pathAndQuery, nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return err
	}
	if resp.statusCode == http.StatusOK {
		if err := r.validator.ValidateBrowseResponse(resp.body); err != nil {
			return fmt.Errorf("%s facet schema validation failed: %w", pathAndQuery, err)
		}
		return nil
	}
	if resp.statusCode == http.StatusGone {
		var errEnv struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(resp.body, &errEnv); err != nil {
			return fmt.Errorf("%s returned HTTP 410 with invalid JSON error body: %w", pathAndQuery, err)
		}
		if errEnv.Error.Code != "browse_token_expired" {
			return fmt.Errorf("%s returned HTTP 410 with error.code=%q, want %q", pathAndQuery, errEnv.Error.Code, "browse_token_expired")
		}
		return nil
	}
	return fmt.Errorf("GET %s returned HTTP %d, want 200 or 410", pathAndQuery, resp.statusCode)
}

func (r *Runner) checkSearch(ctx context.Context) (string, error) {
	resp, err := r.doRequest(ctx, http.MethodGet, "/v1/search?q=test", nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return "", err
	}
	if resp.statusCode != http.StatusOK {
		return "", fmt.Errorf("GET /v1/search returned HTTP %d, want 200", resp.statusCode)
	}
	if err := r.validator.ValidateBrowseResponse(resp.body); err != nil {
		return "", fmt.Errorf("/v1/search schema validation failed: %w", err)
	}
	var br contracts.BrowseResponse
	if err := json.Unmarshal(resp.body, &br); err != nil {
		return "", fmt.Errorf("decode /v1/search BrowseResponse: %w", err)
	}
	if optID := pickFacetOptionID(br.Facets); optID != "" {
		if err := r.verifyFacetBrowse(ctx, optID); err != nil {
			return "", err
		}
		return "search schema and facet valid", nil
	}
	return "search schema valid", nil
}

func (r *Runner) checkContent(ctx context.Context, manifest *contracts.PluginManifest, unitID string) (string, error) {
	if err := pluginproxy.ValidateRelativePathSegment(unitID); err != nil {
		return "", fmt.Errorf("browse unitId %q invalid: %w", unitID, err)
	}
	escaped := escapeSegments(unitID)
	resp, err := r.doRequest(ctx, http.MethodGet, "/v1/content/"+escaped, nil, config.ProxyContentMaxBytes)
	if err != nil {
		return "", err
	}
	if resp.statusCode != http.StatusOK {
		return "", fmt.Errorf("GET /v1/content/%s returned HTTP %d, want 200", unitID, resp.statusCode)
	}

	if manifest.ClientPlugin == nil {
		mediaType, _, parseErr := mime.ParseMediaType(resp.contentType)
		if parseErr != nil || mediaType != "application/vnd.longmorse.doc+json" {
			return "", fmt.Errorf("content without clientPlugin must have Content-Type application/vnd.longmorse.doc+json, got %q", resp.contentType)
		}
		if err := r.validator.ValidateLongMorseDocument(resp.body); err != nil {
			return "", fmt.Errorf("LongMorseDocument validation failed: %w", err)
		}
		return fmt.Sprintf("validated LongMorseDocument JSON for %q", unitID), nil
	}

	if len(resp.body) == 0 {
		return "", fmt.Errorf("GET /v1/content/%s returned empty byte stream", unitID)
	}
	return fmt.Sprintf("received %d-byte stream (%s) for %q", len(resp.body), resp.contentType, unitID), nil
}

func (r *Runner) checkClientAssets(ctx context.Context, cp *contracts.ClientPluginBundle) (string, error) {
	seen := make(map[string]bool)
	paths := make([]string, 0, 1+len(cp.Assets))
	paths = append(paths, cp.Entry)
	for _, a := range cp.Assets {
		if a != cp.Entry {
			paths = append(paths, a)
		}
	}

	for _, assetPath := range paths {
		if seen[assetPath] {
			continue
		}
		seen[assetPath] = true
		if err := r.verifySingleClientAsset(ctx, assetPath, assetPath == cp.Entry, cp.SHA256); err != nil {
			return "", err
		}
	}

	probeResp, err := r.doRequest(ctx, http.MethodGet, "/v1/client/nonexistent-tck-probe-404.js", nil, config.ProxyMetadataMaxBytes)
	if err != nil {
		return "", err
	}
	if probeResp.statusCode != http.StatusNotFound {
		return "", fmt.Errorf("unknown /v1/client/* path returned HTTP %d, want 404", probeResp.statusCode)
	}
	return fmt.Sprintf("verified %d worker asset(s) + 404 probe", len(seen)), nil
}

func (r *Runner) verifySingleClientAsset(ctx context.Context, assetPath string, isEntry bool, expectedSHA256 string) error {
	resp, err := r.doRequest(ctx, http.MethodGet, assetPath, nil, config.ProxyClientAssetMaxBytes)
	if err != nil {
		return err
	}
	if resp.statusCode != http.StatusOK {
		return fmt.Errorf("GET %s returned HTTP %d, want 200", assetPath, resp.statusCode)
	}

	mediaType, _, err := mime.ParseMediaType(resp.contentType)
	if err != nil {
		return fmt.Errorf("%s invalid Content-Type %q: %w", assetPath, resp.contentType, err)
	}
	switch strings.ToLower(mediaType) {
	case "application/javascript", "text/javascript":
		if bare := FindBareSpecifiers(string(resp.body)); len(bare) > 0 {
			return fmt.Errorf("%s contains disallowed bare npm specifier(s): %v", assetPath, bare)
		}
	case "application/wasm":
	default:
		return fmt.Errorf("%s has disallowed Content-Type %q", assetPath, resp.contentType)
	}

	if isEntry {
		sum := sha256.Sum256(resp.body)
		actual := hex.EncodeToString(sum[:])
		if actual != expectedSHA256 {
			return fmt.Errorf("entry %s sha256 = %s, want %s", assetPath, actual, expectedSHA256)
		}
	}
	return nil
}

func (r *Runner) checkUserCleanup(ctx context.Context) (string, error) {
	target := "/v1/users/" + url.PathEscape(r.userID)
	for attempt := 1; attempt <= 2; attempt++ {
		resp, err := r.doRequest(ctx, http.MethodDelete, target, nil, config.ProxyMetadataMaxBytes)
		if err != nil {
			return "", err
		}
		switch resp.statusCode {
		case http.StatusOK, http.StatusNoContent, http.StatusNotFound:
		default:
			return "", fmt.Errorf("DELETE %s attempt %d returned HTTP %d, want 200/204/404", target, attempt, resp.statusCode)
		}
	}
	return "idempotent DELETE /v1/users/{userId} verified (2x)", nil
}

const maxHelpCheckBytes = 64 * 1024

func (r *Runner) checkHelp(ctx context.Context) (string, error) {
	resp, err := r.doRequest(ctx, http.MethodGet, "/v1/help", nil, maxHelpCheckBytes)
	if err != nil {
		return "", err
	}
	if resp.statusCode != http.StatusOK {
		return "", fmt.Errorf("GET /v1/help returned HTTP %d, want 200", resp.statusCode)
	}
	if err := r.validator.ValidateHelpDocument(resp.body); err != nil {
		return "", fmt.Errorf("/v1/help schema validation failed: %w", err)
	}
	if etag := strings.TrimSpace(resp.headers.Get("ETag")); etag != "" {
		resp304, err := r.doRequest(ctx, http.MethodGet, "/v1/help", map[string]string{"If-None-Match": etag}, maxHelpCheckBytes)
		if err != nil {
			return "", err
		}
		if resp304.statusCode != http.StatusNotModified {
			return "", fmt.Errorf("conditional GET /v1/help with ETag %s returned %d, want 304", etag, resp304.statusCode)
		}
	}
	return "HelpDocument validated (GET /v1/help)", nil
}

// FindBareSpecifiers returns any bare module specifiers (e.g. "htmlparser2")
// found in static or dynamic ES module import/export statements.
func FindBareSpecifiers(jsSource string) []string {
	var bare []string
	seen := make(map[string]bool)
	for _, re := range []*regexp.Regexp{staticModuleImportRe, dynamicImportRe} {
		for _, m := range re.FindAllStringSubmatch(jsSource, -1) {
			spec := m[1]
			if isBareSpecifier(spec) && !seen[spec] {
				seen[spec] = true
				bare = append(bare, spec)
			}
		}
	}
	return bare
}

func isBareSpecifier(spec string) bool {
	if strings.HasPrefix(spec, "./") ||
		strings.HasPrefix(spec, "../") ||
		strings.HasPrefix(spec, "/") ||
		strings.HasPrefix(spec, "http://") ||
		strings.HasPrefix(spec, "https://") ||
		strings.HasPrefix(spec, "data:") ||
		strings.HasPrefix(spec, "blob:") {
		return false
	}
	return spec != ""
}

func escapeSegments(rel string) string {
	segs := strings.Split(rel, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return strings.Join(segs, "/")
}
