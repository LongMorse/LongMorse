// Package config defines canonical LongMorse server constants, environment
// configuration, plugin endpoint allowlist validation, and plugins.json parsing.
package config

import (
	"fmt"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// Core runtime defaults and environment variable names.
const (
	DefaultListenAddr       = ":8080"
	DefaultDBPath           = "/data/longmorse.db"
	DefaultPluginsFile      = "/config/plugins.json"
	DefaultMaxActiveThreads = 1000

	EnvListenAddr         = "LONGMORSE_LISTEN_ADDR"
	EnvDBPath             = "LONGMORSE_DB_PATH"
	EnvPluginsFile        = "LONGMORSE_PLUGINS_FILE"
	EnvPluginURLAllowlist = "LONGMORSE_PLUGIN_URL_ALLOWLIST"
	EnvPIDFile            = "LONGMORSE_PIDFILE"
	EnvTrustedProxies     = "LONGMORSE_TRUSTED_PROXIES"
	EnvInsecureDevCookies = "LONGMORSE_INSECURE_DEV_COOKIES"
	EnvMaxActiveThreads   = "LONGMORSE_MAX_ACTIVE_THREADS"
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
	MinPasswordRunes        = 12
	MaxPasswordBytes        = 128
	Argon2Time              = 2
	Argon2MemoryKiB         = 64 * 1024
	Argon2Threads           = 1
	Argon2KeyLen            = 32
	Argon2SaltLen           = 16
	Argon2MaxConcurrent     = 4
	Argon2AcquireTimeout    = 500 * time.Millisecond
	Argon2RetryAfterSeconds = 5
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
	ListenAddr         string
	DBPath             string
	PluginsFile        string
	PluginURLAllowlist string
	PIDFile            string
	TrustedProxies     []netip.Prefix
	InsecureDevCookies bool
	MaxActiveThreads   int
}

// DefaultServerConfig returns compiled-in default configuration values.
func DefaultServerConfig() ServerConfig {
	return ServerConfig{
		ListenAddr:       DefaultListenAddr,
		DBPath:           DefaultDBPath,
		PluginsFile:      DefaultPluginsFile,
		MaxActiveThreads: DefaultMaxActiveThreads,
	}
}

// ApplyEnv overlays environment variables onto cfg using lookup (e.g. os.LookupEnv).
func ApplyEnv(cfg *ServerConfig, lookup func(string) (string, bool)) error {
	applyStringEnv(lookup, EnvListenAddr, true, &cfg.ListenAddr)
	applyStringEnv(lookup, EnvDBPath, true, &cfg.DBPath)
	applyStringEnv(lookup, EnvPluginsFile, true, &cfg.PluginsFile)
	applyStringEnv(lookup, EnvPluginURLAllowlist, false, &cfg.PluginURLAllowlist)
	applyStringEnv(lookup, EnvPIDFile, false, &cfg.PIDFile)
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
	if v, ok := lookup(EnvInsecureDevCookies); ok && strings.TrimSpace(v) != "" {
		b, err := strconv.ParseBool(strings.TrimSpace(v))
		if err != nil {
			return fmt.Errorf("%s: %w", EnvInsecureDevCookies, err)
		}
		cfg.InsecureDevCookies = b
	}
	if v, ok := lookup(EnvMaxActiveThreads); ok && strings.TrimSpace(v) != "" {
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n <= 0 {
			return fmt.Errorf("%s: must be a positive integer", EnvMaxActiveThreads)
		}
		cfg.MaxActiveThreads = n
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
