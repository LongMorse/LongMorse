package config

import (
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
)

// AllowlistPattern represents one parsed `http://<host-glob>:<port-or-glob>` rule.
type AllowlistPattern struct {
	HostGlob string
	PortGlob string
}

// URLAllowlist enforces SSRF bounds on configured server plugin endpoints.
type URLAllowlist struct {
	patterns []AllowlistPattern
}

// ParseURLAllowlist parses LONGMORSE_PLUGIN_URL_ALLOWLIST (`http://<host-glob>:<port-or-glob>`).
// An empty raw string returns an empty URLAllowlist without error.
func ParseURLAllowlist(raw string) (*URLAllowlist, error) {
	if strings.TrimSpace(raw) == "" {
		return &URLAllowlist{}, nil
	}

	parts := strings.Split(raw, ",")
	patterns := make([]AllowlistPattern, 0, len(parts))
	for _, part := range parts {
		pat, err := parseAllowlistPattern(strings.TrimSpace(part))
		if err != nil {
			return nil, err
		}
		patterns = append(patterns, pat)
	}
	return &URLAllowlist{patterns: patterns}, nil
}

// Empty reports whether any allowlist patterns are configured.
func (a *URLAllowlist) Empty() bool {
	return a == nil || len(a.patterns) == 0
}

// Patterns returns a defensive copy of the parsed allowlist patterns.
func (a *URLAllowlist) Patterns() []AllowlistPattern {
	if a == nil {
		return nil
	}
	out := make([]AllowlistPattern, len(a.patterns))
	copy(out, a.patterns)
	return out
}

// Allows checks whether rawURL is a valid HTTP plugin base URL permitted by the allowlist.
func (a *URLAllowlist) Allows(rawURL string) error {
	if a.Empty() {
		return fmt.Errorf("plugin URL allowlist is required when plugins are configured")
	}
	if err := checkSafeURLChars(rawURL); err != nil {
		return err
	}
	if !strings.HasPrefix(strings.ToLower(rawURL), "http://") {
		return fmt.Errorf("plugin endpoint %q must use http:// scheme", rawURL)
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("parse plugin endpoint %q: %w", rawURL, err)
	}
	if err := validateParsedEndpoint(parsed, rawURL); err != nil {
		return err
	}

	host := strings.ToLower(parsed.Hostname())
	port := parsed.Port()
	if port == "" {
		port = "80"
	}

	for _, pat := range a.patterns {
		if matchGlob(pat.HostGlob, host) && matchGlob(pat.PortGlob, port) {
			return nil
		}
	}
	return fmt.Errorf("plugin endpoint %q is not permitted by plugin URL allowlist", rawURL)
}

func validateParsedEndpoint(parsed *url.URL, rawURL string) error {
	if parsed.Scheme != "http" {
		return fmt.Errorf("plugin endpoint %q must use http scheme", rawURL)
	}
	if parsed.User != nil {
		return fmt.Errorf("plugin endpoint %q must not contain userinfo", rawURL)
	}
	if parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
		return fmt.Errorf("plugin endpoint %q must not contain query or fragment", rawURL)
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return fmt.Errorf("plugin endpoint %q must not contain a path", rawURL)
	}
	if parsed.Hostname() == "" {
		return fmt.Errorf("plugin endpoint %q missing hostname", rawURL)
	}
	if p := parsed.Port(); p != "" {
		if err := validateNumericPort(p); err != nil {
			return fmt.Errorf("plugin endpoint %q: %w", rawURL, err)
		}
	}
	return nil
}

func parseAllowlistPattern(entry string) (AllowlistPattern, error) {
	if entry == "" {
		return AllowlistPattern{}, fmt.Errorf("empty entry in plugin URL allowlist")
	}
	if err := checkSafeURLChars(entry); err != nil {
		return AllowlistPattern{}, fmt.Errorf("invalid allowlist pattern %q: %w", entry, err)
	}
	if !strings.HasPrefix(strings.ToLower(entry), "http://") {
		return AllowlistPattern{}, fmt.Errorf("allowlist pattern %q must start with http://", entry)
	}
	hostPort := entry[len("http://"):]
	if strings.Contains(hostPort, "/") {
		return AllowlistPattern{}, fmt.Errorf("allowlist pattern %q must not include a path", entry)
	}

	host, port, err := net.SplitHostPort(hostPort)
	if err != nil {
		return AllowlistPattern{}, fmt.Errorf("allowlist pattern %q must be http://<host-glob>:<port-or-glob>: %w", entry, err)
	}
	if host == "" || port == "" {
		return AllowlistPattern{}, fmt.Errorf("allowlist pattern %q missing host or port", entry)
	}
	if !strings.Contains(port, "*") {
		if err := validateNumericPort(port); err != nil {
			return AllowlistPattern{}, fmt.Errorf("allowlist pattern %q: %w", entry, err)
		}
	}
	return AllowlistPattern{
		HostGlob: strings.ToLower(host),
		PortGlob: port,
	}, nil
}

func checkSafeURLChars(s string) error {
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b < 0x20 || b == 0x7f {
			return fmt.Errorf("contains control character")
		}
	}
	if strings.Contains(s, "@") {
		return fmt.Errorf("must not contain '@' userinfo")
	}
	if strings.Contains(s, "\\") || strings.Contains(s, "..") {
		return fmt.Errorf("must not contain path traversal or backslashes")
	}
	if strings.ContainsAny(s, "?#") {
		return fmt.Errorf("must not contain query or fragment")
	}
	return nil
}

func validateNumericPort(port string) error {
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return fmt.Errorf("invalid port %q", port)
	}
	return nil
}

// matchGlob matches pattern (supporting '*' wildcards) against target.
func matchGlob(pattern, target string) bool {
	if pattern == "*" {
		return true
	}
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == target
	}
	if !strings.HasPrefix(target, parts[0]) {
		return false
	}
	rest := target[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		if parts[i] == "" {
			continue
		}
		idx := strings.Index(rest, parts[i])
		if idx < 0 {
			return false
		}
		rest = rest[idx+len(parts[i]):]
	}
	return strings.HasSuffix(rest, parts[len(parts)-1])
}
