// Package tck implements the black-box Plugin Conformance Test Kit (TCK)
// validating external server plugins against LongMorse's four-part contract.
package tck

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/google/uuid"
)

// Conformance check result statuses.
const (
	StatusPass = "pass"
	StatusFail = "fail"
	StatusSkip = "skip"

	defaultTimeout = 10 * time.Second
	defaultUserID  = "tck-user-1"
	defaultLang    = "en"
	maxBrowseDepth = 5
)

var (
	bcp47Re            = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)
	errRedirectBlocked = errors.New("plugin upstream redirect blocked")
)

// Config configures one TCK conformance run against a server plugin base URL.
type Config struct {
	BaseURL  string
	Timeout  time.Duration
	UserID   string
	Language string
}

// CheckResult holds the outcome of one conformance check.
type CheckResult struct {
	Name       string `json:"name"`
	Status     string `json:"status"`
	Detail     string `json:"detail,omitempty"`
	DurationMs int64  `json:"durationMs"`
}

// Report summarizes all conformance checks for a target plugin.
type Report struct {
	Target      string        `json:"target"`
	Passed      bool          `json:"passed"`
	Unreachable bool          `json:"unreachable,omitempty"`
	Checks      []CheckResult `json:"checks"`
}

// Runner executes black-box plugin conformance assertions.
type Runner struct {
	baseURL   string
	userID    string
	language  string
	validator *contracts.Validator
	client    *http.Client
}

// NewRunner validates cfg and constructs a TCK Runner.
func NewRunner(cfg Config) (*Runner, error) {
	baseURL, err := normalizeBaseURL(cfg.BaseURL)
	if err != nil {
		return nil, err
	}
	timeout := cfg.Timeout
	if timeout == 0 {
		timeout = defaultTimeout
	}
	if timeout < 0 {
		return nil, fmt.Errorf("timeout must be positive")
	}
	userID := strings.TrimSpace(cfg.UserID)
	if userID == "" {
		userID = defaultUserID
	}
	lang := strings.TrimSpace(cfg.Language)
	if lang == "" {
		lang = defaultLang
	}
	if !bcp47Re.MatchString(lang) {
		return nil, fmt.Errorf("invalid BCP-47 language tag %q", lang)
	}

	validator, err := contracts.NewValidator()
	if err != nil {
		return nil, fmt.Errorf("init contract validator: %w", err)
	}

	client := &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errRedirectBlocked
		},
	}
	return &Runner{
		baseURL:   baseURL,
		userID:    userID,
		language:  lang,
		validator: validator,
		client:    client,
	}, nil
}

// Run executes all conformance checks sequentially and returns the structured Report.
func (r *Runner) Run(ctx context.Context) Report {
	report := Report{
		Target: r.baseURL,
		Passed: true,
	}

	healthRes, unreachable := r.runTimed("healthz", func() (string, error) {
		return r.checkHealthz(ctx)
	})
	report.Checks = append(report.Checks, healthRes)
	if unreachable {
		report.Passed = false
		report.Unreachable = true
		return report
	}
	if healthRes.Status == StatusFail {
		report.Passed = false
	}

	var manifest *contracts.PluginManifest
	manifestRes, _ := r.runTimed("manifest", func() (string, error) {
		m, detail, err := r.checkManifest(ctx)
		manifest = m
		return detail, err
	})
	report.Checks = append(report.Checks, manifestRes)
	if manifestRes.Status == StatusFail {
		report.Passed = false
	}

	var browseResValue browseResult
	browseRes, _ := r.runTimed("browse", func() (string, error) {
		br, err := r.checkBrowse(ctx, manifest)
		browseResValue = br
		return br.detail, err
	})
	report.Checks = append(report.Checks, browseRes)
	if browseRes.Status == StatusFail {
		report.Passed = false
	}

	r.runRemainingChecks(ctx, &report, manifest, browseResValue)
	return report
}

func (r *Runner) runRemainingChecks(ctx context.Context, report *Report, manifest *contracts.PluginManifest, br browseResult) {
	unitID := br.unitID
	r.runOptionalCheck(report, "outline", manifest != nil && manifest.Capabilities.WorkOutline, "capabilities.workOutline is false or manifest failed", func() (string, error) {
		outlineUnit, detail, err := r.checkOutline(ctx, br.workRefs)
		if unitID == "" && outlineUnit != "" {
			unitID = outlineUnit
		}
		return detail, err
	})
	r.runOptionalCheck(report, "search", manifest != nil && manifest.Capabilities.Search, "capabilities.search is false or manifest failed", func() (string, error) {
		return r.checkSearch(ctx)
	})
	r.runOptionalCheck(report, "content", manifest != nil && unitID != "", "no playable unit discovered from /v1/browse or /v1/outline", func() (string, error) {
		return r.checkContent(ctx, manifest, unitID)
	})
	r.runOptionalCheck(report, "client_assets", manifest != nil && manifest.ClientPlugin != nil, "no clientPlugin declared", func() (string, error) {
		return r.checkClientAssets(ctx, manifest.ClientPlugin)
	})
	r.runOptionalCheck(report, "user_cleanup", manifest != nil && manifest.Capabilities.UserCleanup, "capabilities.userCleanup is false or manifest failed", func() (string, error) {
		return r.checkUserCleanup(ctx)
	})
	r.runOptionalCheck(report, "help", manifest != nil && manifest.Capabilities.Help, "capabilities.help is false or manifest failed", func() (string, error) {
		return r.checkHelp(ctx)
	})
}

func (r *Runner) runOptionalCheck(report *Report, name string, enabled bool, skipReason string, fn func() (string, error)) {
	if !enabled {
		report.Checks = append(report.Checks, CheckResult{Name: name, Status: StatusSkip, Detail: skipReason})
		return
	}
	res, _ := r.runTimed(name, fn)
	report.Checks = append(report.Checks, res)
	if res.Status == StatusFail {
		report.Passed = false
	}
}

func (r *Runner) runTimed(name string, fn func() (string, error)) (CheckResult, bool) {
	start := time.Now()
	detail, err := fn()
	dur := time.Since(start).Milliseconds()
	if err != nil {
		return CheckResult{
			Name:       name,
			Status:     StatusFail,
			Detail:     err.Error(),
			DurationMs: dur,
		}, isConnectionUnreachable(err)
	}
	return CheckResult{
		Name:       name,
		Status:     StatusPass,
		Detail:     detail,
		DurationMs: dur,
	}, false
}

type tckResponse struct {
	statusCode  int
	headers     http.Header
	body        []byte
	contentType string
}

func (r *Runner) doRequest(ctx context.Context, method, pathAndQuery string, extraHeaders map[string]string, maxBytes int64) (tckResponse, error) {
	req, err := http.NewRequestWithContext(ctx, method, r.baseURL+pathAndQuery, nil)
	if err != nil {
		return tckResponse{}, fmt.Errorf("build %s %s: %w", method, pathAndQuery, err)
	}
	req.Header.Set("X-LongMorse-User-Id", r.userID)
	req.Header.Set("X-LongMorse-Role", "user")
	req.Header.Set("X-LongMorse-Core-Doc-Schema", strconv.Itoa(config.CoreDocSchemaVersion))
	req.Header.Set("X-LongMorse-Language", r.language)
	req.Header.Set("X-Request-ID", uuid.NewString())
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return tckResponse{}, err
	}
	var closeErr error
	defer closeBody(resp.Body, &closeErr)

	if resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest && resp.StatusCode != http.StatusNotModified {
		return tckResponse{}, fmt.Errorf("%s %s returned unexpected redirect HTTP %d", method, pathAndQuery, resp.StatusCode)
	}
	if len(resp.Header.Values("Set-Cookie")) > 0 {
		return tckResponse{}, fmt.Errorf("%s %s emitted disallowed Set-Cookie header", method, pathAndQuery)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return tckResponse{}, fmt.Errorf("read %s %s response: %w", method, pathAndQuery, err)
	}
	if int64(len(raw)) > maxBytes {
		return tckResponse{}, fmt.Errorf("%s %s response exceeded %d bytes", method, pathAndQuery, maxBytes)
	}
	return tckResponse{
		statusCode:  resp.StatusCode,
		headers:     resp.Header.Clone(),
		body:        raw,
		contentType: resp.Header.Get("Content-Type"),
	}, closeErr
}

func closeBody(body io.Closer, retErr *error) {
	if body == nil {
		return
	}
	if err := body.Close(); err != nil && *retErr == nil {
		*retErr = err
	}
}

func normalizeBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("--url is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid --url %q: %w", raw, err)
	}
	if u.Scheme != "http" || u.Host == "" {
		return "", fmt.Errorf("--url %q must be http://<host>[:port]", raw)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("--url %q must not include userinfo, query, or fragment", raw)
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func isConnectionUnreachable(err error) bool {
	if err == nil || os.IsTimeout(err) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return !netErr.Timeout()
	}
	return false
}
