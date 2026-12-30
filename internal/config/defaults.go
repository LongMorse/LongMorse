// Package config defines canonical LongMorse server constants, environment
// configuration, plugin endpoint allowlist validation, and plugins.json parsing.
package config

import (
	"fmt"
	"net/mail"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/secret"
)

// Core runtime defaults and environment variable names.
const (
	DefaultListenAddr       = ":8080"
	DefaultDBPath           = "/data/longmorse.db"
	DefaultPluginsFile      = "/config/plugins.json"
	DefaultMaxActiveThreads = 1000
	DefaultSMTPHost         = "localhost"
	DefaultSMTPPort         = 587

	EnvListenAddr          = "LONGMORSE_LISTEN_ADDR"
	EnvDBPath              = "LONGMORSE_DB_PATH"
	EnvPluginsFile         = "LONGMORSE_PLUGINS_FILE"
	EnvPluginURLAllowlist  = "LONGMORSE_PLUGIN_URL_ALLOWLIST"
	EnvPIDFile             = "LONGMORSE_PIDFILE"
	EnvTrustedProxies      = "LONGMORSE_TRUSTED_PROXIES"
	EnvInsecureDevCookies  = "LONGMORSE_INSECURE_DEV_COOKIES"
	EnvMaxActiveThreads    = "LONGMORSE_MAX_ACTIVE_THREADS"
	EnvRegistrationEnabled = "LONGMORSE_REGISTRATION_ENABLED"
	EnvPublicOrigin        = "LONGMORSE_PUBLIC_ORIGIN"
	EnvSMTPFrom            = "LONGMORSE_SMTP_FROM"
	EnvSMTPHost            = "LONGMORSE_SMTP_HOST"
	EnvSMTPPort            = "LONGMORSE_SMTP_PORT"
	EnvSMTPUser            = "LONGMORSE_SMTP_USER"
	EnvSMTPPassword        = "LONGMORSE_SMTP_PASSWORD"
	EnvAlertsFile          = "LONGMORSE_ALERTS_FILE"
	EnvHoneypotPath        = "LONGMORSE_HONEYPOT_PATH"
)

// Schema and identifier validation constants.
const (
	CoreDocSchemaVersion = 1
	PluginsSchemaVersion = 1
	PluginIDPattern      = "^[a-z0-9][a-z0-9-]{1,62}$"
	UsernamePattern      = "^[a-z0-9._-]{3,64}$"
)

// Password and Argon2id parameters.
const (
	MinPasswordRunes          = 12
	MaxPasswordBytes          = 128
	Argon2Time                = 2
	Argon2MemoryKiB           = 64 * 1024
	Argon2Threads             = 1
	Argon2KeyLen              = 32
	Argon2SaltLen             = 16
	Argon2MaxConcurrent       = 4
	Argon2UnauthMaxConcurrent = 2
	Argon2AcquireTimeout      = 500 * time.Millisecond
	Argon2RetryAfterSeconds   = 5
)

// Email verification, password reset, and SMTP delivery constants.
const (
	EmailVerifyTokenTTL    = 24 * time.Hour
	PasswordResetTokenTTL  = 1 * time.Hour
	UsedTokenRetention     = 7 * 24 * time.Hour
	SMTPMaxConcurrent      = 4
	SMTPDialTimeout        = 10 * time.Second
	SMTPTransactionTimeout = 10 * time.Second
	SMTPImplicitTLSPort    = 465
	MaxEmailBytes          = 254
)

// Sliding session cookie constants.
const (
	SessionCookieName    = "longmorse_session"
	SessionTTL           = 30 * 24 * time.Hour
	SessionSlideInterval = 24 * time.Hour
)

// In-memory token-bucket rate-limit constants.
const (
	LoginRatePerMinPerIP           = 10
	LoginBurstPerIP                = 5
	LoginRatePerMinPerUser         = 5
	LoginBurstPerUser              = 5
	PasswordChangeRatePerMin       = 5
	SyncRatePerMinPerUser          = 120
	SyncBurstPerUser               = 30
	AdminReadRatePerMinPerUser     = 120
	AdminReadBurstPerUser          = 30
	AdminMutateRatePerMinPerUser   = 30
	AdminMutateBurstPerUser        = 10
	AdminPasswordRatePerMinPerUser = 10
	AdminPasswordBurstPerUser      = 5
	RegisterRatePerMinPerIP        = 5
	RegisterBurstPerIP             = 3
	VerifyConfirmRatePerMinPerIP   = 10
	VerifyConfirmBurstPerIP        = 5
	PasswordResetRatePerMinPerIP   = 5
	PasswordResetBurstPerIP        = 3
	RecipientMailRatePerMin        = 2
	RecipientMailBurst             = 2
	GlobalMailRatePerMin           = 60
	GlobalMailBurst                = 20
)

// HTTP payload caps, thread quotas, and tombstone retention constants.
const (
	MaxSettingsBodyBytes      = 64 * 1024
	MaxThreadBodyBytes        = 16 * 1024
	MaxAuthBodyBytes          = 16 * 1024
	MaxAdminBodyBytes         = 16 * 1024
	MaxTotalThreadRowsPerUser = 2000
	ThreadQuotaAlertPercent   = 80
	TombstoneRetention        = 180 * 24 * time.Hour
	QuotaAlertCooldown        = 24 * time.Hour
)

// Plugin proxy and manifest cache constants.
const (
	ProxyMetadataTimeout     = 10 * time.Second
	ProxyMetadataMaxBytes    = 2 * 1024 * 1024
	ProxyContentIdleTimeout  = 30 * time.Second
	ProxyContentMaxBytes     = 50 * 1024 * 1024
	ProxyClientAssetMaxBytes = 5 * 1024 * 1024
	ManifestReadyTTL         = 60 * time.Second
	ManifestNegativeTTL      = 5 * time.Second
)

// Cleanup outbox, maintenance ticker, SQLite, and backup constants.
const (
	CleanupImmediateTimeout  = 3 * time.Second
	OutboxLeaseDuration      = 30 * time.Second
	GrantLeaseWaitTimeout    = 3 * time.Second
	MaintenanceTickInterval  = 5 * time.Minute
	OutboxStuckAlertAge      = 24 * time.Hour
	RevokedSessionRetention  = 7 * 24 * time.Hour
	SQLiteBusyTimeoutMs      = 5000
	BackupBusyTimeout        = 30 * time.Second
	BackupStaleTempAge       = 24 * time.Hour
	MaxGrantNoteBytes        = 512
	PluginProbeConcurrency   = 8
	CleanupWorkerConcurrency = 4
	CleanupFlushMaxDuration  = 20 * time.Second
	CleanupMarkTimeout       = 5 * time.Second
)

// ServerConfig holds resolved process configuration for longmorse.
type ServerConfig struct {
	ListenAddr          string
	DBPath              string
	PluginsFile         string
	PluginURLAllowlist  string
	PIDFile             string
	TrustedProxies      []netip.Prefix
	InsecureDevCookies  bool
	MaxActiveThreads    int
	RegistrationEnabled bool
	PublicOrigin        string
	SMTPFrom            string
	SMTPHost            string
	SMTPPort            int
	SMTPUser            string
	SMTPPassword        secret.String
	AlertsFile          string
	HoneypotPath        string
}

// DefaultServerConfig returns compiled-in default configuration values.
func DefaultServerConfig() ServerConfig {
	return ServerConfig{
		ListenAddr:       DefaultListenAddr,
		DBPath:           DefaultDBPath,
		PluginsFile:      DefaultPluginsFile,
		MaxActiveThreads: DefaultMaxActiveThreads,
		SMTPHost:         DefaultSMTPHost,
		SMTPPort:         DefaultSMTPPort,
	}
}

// ApplyEnv overlays environment variables onto cfg using lookup (e.g. os.LookupEnv).
func ApplyEnv(cfg *ServerConfig, lookup func(string) (string, bool)) error {
	applyStringEnv(lookup, EnvListenAddr, true, &cfg.ListenAddr)
	applyStringEnv(lookup, EnvDBPath, true, &cfg.DBPath)
	applyStringEnv(lookup, EnvPluginsFile, true, &cfg.PluginsFile)
	applyStringEnv(lookup, EnvPluginURLAllowlist, false, &cfg.PluginURLAllowlist)
	applyStringEnv(lookup, EnvPIDFile, false, &cfg.PIDFile)
	applyStringEnv(lookup, EnvPublicOrigin, false, &cfg.PublicOrigin)
	applyStringEnv(lookup, EnvSMTPFrom, false, &cfg.SMTPFrom)
	applyStringEnv(lookup, EnvSMTPHost, true, &cfg.SMTPHost)
	applyStringEnv(lookup, EnvSMTPUser, false, &cfg.SMTPUser)
	applyStringEnv(lookup, EnvAlertsFile, false, &cfg.AlertsFile)
	applyStringEnv(lookup, EnvHoneypotPath, false, &cfg.HoneypotPath)
	if err := validateHoneypotPath(cfg.HoneypotPath); err != nil {
		return fmt.Errorf("%s: %w", EnvHoneypotPath, err)
	}
	if v, ok := lookup(EnvSMTPPassword); ok {
		cfg.SMTPPassword = secret.New(v)
	}
	return applyParsedEnv(cfg, lookup)
}

func applyStringEnv(lookup func(string) (string, bool), key string, nonEmptyOnly bool, dst *string) {
	v, ok := lookup(key)
	if !ok {
		return
	}
	if nonEmptyOnly && v == "" {
		return
	}
	*dst = v
}

func applyParsedEnv(cfg *ServerConfig, lookup func(string) (string, bool)) error {
	if v, ok := lookup(EnvTrustedProxies); ok && strings.TrimSpace(v) != "" {
		prefixes, err := ParseTrustedProxies(v)
		if err != nil {
			return fmt.Errorf("%s: %w", EnvTrustedProxies, err)
		}
		cfg.TrustedProxies = prefixes
	}
	if err := applyBoolEnv(lookup, EnvInsecureDevCookies, &cfg.InsecureDevCookies); err != nil {
		return err
	}
	if err := applyBoolEnv(lookup, EnvRegistrationEnabled, &cfg.RegistrationEnabled); err != nil {
		return err
	}
	if err := applyIntRangeEnv(lookup, EnvMaxActiveThreads, 1, 0, "must be a positive integer", &cfg.MaxActiveThreads); err != nil {
		return err
	}
	return applyIntRangeEnv(lookup, EnvSMTPPort, 1, 65535, "must be an integer between 1 and 65535", &cfg.SMTPPort)
}

func applyBoolEnv(lookup func(string) (string, bool), key string, dst *bool) error {
	v, ok := lookup(key)
	if !ok || strings.TrimSpace(v) == "" {
		return nil
	}
	b, err := strconv.ParseBool(strings.TrimSpace(v))
	if err != nil {
		return fmt.Errorf("%s: %w", key, err)
	}
	*dst = b
	return nil
}

func applyIntRangeEnv(lookup func(string) (string, bool), key string, minVal, maxVal int, errMsg string, dst *int) error {
	v, ok := lookup(key)
	if !ok || strings.TrimSpace(v) == "" {
		return nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || n < minVal || (maxVal > 0 && n > maxVal) {
		return fmt.Errorf("%s: %s", key, errMsg)
	}
	*dst = n
	return nil
}

// ValidateRegistrationConfig validates public origin and SMTP settings when
// self-registration is enabled. It returns nil immediately when disabled.
func ValidateRegistrationConfig(cfg ServerConfig) error {
	if !cfg.RegistrationEnabled {
		return nil
	}
	if err := validatePublicOrigin(cfg.PublicOrigin); err != nil {
		return fmt.Errorf("%s: %w", EnvPublicOrigin, err)
	}
	if err := validateSMTPFrom(cfg.SMTPFrom); err != nil {
		return fmt.Errorf("%s: %w", EnvSMTPFrom, err)
	}
	host := strings.TrimSpace(cfg.SMTPHost)
	if host == "" || strings.ContainsAny(host, " \t\r\n") {
		return fmt.Errorf("%s: must be a valid hostname or IP without whitespace", EnvSMTPHost)
	}
	if cfg.SMTPPort < 1 || cfg.SMTPPort > 65535 {
		return fmt.Errorf("%s: must be an integer between 1 and 65535", EnvSMTPPort)
	}
	hasUser := cfg.SMTPUser != ""
	hasPass := !cfg.SMTPPassword.IsZero()
	if hasUser != hasPass {
		return fmt.Errorf("%s and %s must both be set when using SMTP authentication", EnvSMTPUser, EnvSMTPPassword)
	}
	return nil
}

func validateHoneypotPath(raw string) error {
	if raw == "" {
		return nil
	}
	if !strings.HasPrefix(raw, "/") || raw == "/" {
		return fmt.Errorf("must start with '/' and not be root")
	}
	if strings.ContainsAny(raw, " \t\r\n\\?#") {
		return fmt.Errorf("must not contain whitespace, backslashes, query, or fragment")
	}
	if strings.Contains(raw, "..") {
		return fmt.Errorf("must not contain '..'")
	}
	return nil
}

func validatePublicOrigin(raw string) error {
	if raw == "" {
		return fmt.Errorf("is required when %s=true", EnvRegistrationEnabled)
	}
	if strings.ContainsAny(raw, " \t\r\n") {
		return fmt.Errorf("must not contain whitespace")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("scheme must be http or https")
	}
	if u.Host == "" {
		return fmt.Errorf("must include host")
	}
	if u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("must not include path, query, fragment, or trailing slash")
	}
	return nil
}

func validateSMTPFrom(raw string) error {
	if raw == "" {
		return fmt.Errorf("is required when %s=true", EnvRegistrationEnabled)
	}
	if strings.ContainsAny(raw, "\r\n") {
		return fmt.Errorf("must not contain CR or LF characters")
	}
	if _, err := mail.ParseAddress(raw); err != nil {
		return fmt.Errorf("invalid email address: %w", err)
	}
	return nil
}

// ParseTrustedProxies parses a comma-separated list of CIDR prefixes or single IP addresses.
func ParseTrustedProxies(raw string) ([]netip.Prefix, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	parts := strings.Split(raw, ",")
	prefixes := make([]netip.Prefix, 0, len(parts))
	for _, part := range parts {
		token := strings.TrimSpace(part)
		if token == "" {
			return nil, fmt.Errorf("empty CIDR entry in trusted proxies")
		}
		if strings.Contains(token, "/") {
			p, err := netip.ParsePrefix(token)
			if err != nil {
				return nil, fmt.Errorf("invalid CIDR %q: %w", token, err)
			}
			prefixes = append(prefixes, p)
			continue
		}
		addr, err := netip.ParseAddr(token)
		if err != nil {
			return nil, fmt.Errorf("invalid IP %q: %w", token, err)
		}
		prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return prefixes, nil
}
