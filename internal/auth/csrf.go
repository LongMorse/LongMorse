package auth

import (
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/LongMorse/LongMorse/internal/apperr"
)

// HeaderCSRF is the custom header required on all mutating HTTP routes.
const HeaderCSRF = "X-LongMorse-CSRF"

// CheckCSRF enforces X-LongMorse-CSRF: 1 paired with Sec-Fetch-Site or Origin validation.
func CheckCSRF(r *http.Request) error {
	if r.Header.Get(HeaderCSRF) != "1" {
		return apperr.Forbidden("csrf_failed", "missing required CSRF header")
	}

	secFetchSite := strings.TrimSpace(strings.ToLower(r.Header.Get("Sec-Fetch-Site")))
	origin := strings.TrimSpace(r.Header.Get("Origin"))

	if secFetchSite != "" {
		if secFetchSite != "same-origin" && secFetchSite != "same-site" {
			return apperr.Forbidden("csrf_failed", "cross-site request rejected")
		}
	}

	if origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || !strings.EqualFold(u.Host, r.Host) {
			return apperr.Forbidden("csrf_failed", "origin mismatch")
		}
	}

	if secFetchSite == "" && origin == "" {
		return apperr.Forbidden("csrf_failed", "missing Sec-Fetch-Site or Origin header")
	}
	return nil
}

// CheckAdminCSRF enforces strict single-header X-LongMorse-CSRF: 1 paired with
// same-origin Sec-Fetch-Site and/or scheme+host-verified Origin headers.
func CheckAdminCSRF(r *http.Request, allowHTTPOrigin bool) error {
	csrfVal, hasCSRF, err := singleHeaderValue(r, HeaderCSRF)
	if err != nil || !hasCSRF || csrfVal != "1" {
		return apperr.Forbidden("csrf_failed", "missing or invalid required CSRF header")
	}

	secFetchSite, hasSite, err := singleHeaderValue(r, "Sec-Fetch-Site")
	if err != nil {
		return err
	}
	if hasSite && strings.ToLower(secFetchSite) != "same-origin" {
		return apperr.Forbidden("csrf_failed", "cross-origin admin request rejected")
	}

	origin, hasOrigin, err := singleHeaderValue(r, "Origin")
	if err != nil {
		return err
	}
	if hasOrigin {
		if err := validateAdminOrigin(origin, r.Host, allowHTTPOrigin); err != nil {
			return err
		}
	}

	if !hasSite && !hasOrigin {
		return apperr.Forbidden("csrf_failed", "missing Sec-Fetch-Site or Origin header")
	}
	return nil
}

func singleHeaderValue(r *http.Request, name string) (val string, present bool, err error) {
	vals := r.Header.Values(name)
	if len(vals) == 0 {
		return "", false, nil
	}
	if len(vals) > 1 {
		return "", true, apperr.Forbidden("csrf_failed", "duplicate security header rejected")
	}
	trimmed := strings.TrimSpace(vals[0])
	if trimmed == "" {
		return "", true, apperr.Forbidden("csrf_failed", "empty security header rejected")
	}
	return trimmed, true, nil
}

func validateAdminOrigin(origin, reqHost string, allowHTTPOrigin bool) error {
	if strings.TrimSpace(reqHost) == "" {
		return apperr.Forbidden("csrf_failed", "missing Host header for Origin validation")
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return apperr.Forbidden("csrf_failed", "malformed Origin header")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && (!allowHTTPOrigin || scheme != "http") {
		return apperr.Forbidden("csrf_failed", "disallowed Origin scheme")
	}
	if !strings.EqualFold(stripDefaultPort(u.Host, scheme), stripDefaultPort(reqHost, scheme)) {
		return apperr.Forbidden("csrf_failed", "origin mismatch")
	}
	return nil
}

func stripDefaultPort(host, scheme string) string {
	h, port, err := net.SplitHostPort(strings.TrimSpace(host))
	if err != nil {
		return strings.ToLower(strings.TrimSpace(host))
	}
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		if strings.Contains(h, ":") {
			return "[" + strings.ToLower(h) + "]"
		}
		return strings.ToLower(h)
	}
	if strings.Contains(h, ":") {
		return "[" + strings.ToLower(h) + "]:" + port
	}
	return strings.ToLower(h) + ":" + port
}
