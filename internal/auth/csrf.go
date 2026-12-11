package auth

import (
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
