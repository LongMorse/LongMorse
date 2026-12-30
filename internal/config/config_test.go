package config_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/LongMorse/LongMorse/internal/config"
)

func TestServerConfigAndEnv(t *testing.T) {
	cfg := config.DefaultServerConfig()
	if cfg.ListenAddr != config.DefaultListenAddr || cfg.MaxActiveThreads != config.DefaultMaxActiveThreads {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}

	env := map[string]string{
		config.EnvListenAddr:         "127.0.0.1:9090",
		config.EnvDBPath:             "/tmp/test.db",
		config.EnvPluginsFile:        "/tmp/plugins.json",
		config.EnvPluginURLAllowlist: "http://127.0.0.1:9001,http://*.svc.cluster.local:8080",
		config.EnvPIDFile:            "/run/longmorse.pid",
		config.EnvTrustedProxies:     "10.0.0.0/8,127.0.0.1",
		config.EnvInsecureDevCookies: "true",
		config.EnvMaxActiveThreads:   "500",
	}
	err := config.ApplyEnv(&cfg, func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	})
	if err != nil {
		t.Fatalf("ApplyEnv failed: %v", err)
	}
	if cfg.ListenAddr != "127.0.0.1:9090" || !cfg.InsecureDevCookies || cfg.MaxActiveThreads != 500 || len(cfg.TrustedProxies) != 2 {
		t.Fatalf("unexpected applied env config: %+v", cfg)
	}

	badEnvCases := []map[string]string{
		{config.EnvTrustedProxies: "not-an-ip"},
		{config.EnvTrustedProxies: "10.0.0.0/8,"},
		{config.EnvTrustedProxies: "10.0.0.0/99"},
		{config.EnvInsecureDevCookies: "maybe"},
		{config.EnvMaxActiveThreads: "0"},
		{config.EnvMaxActiveThreads: "abc"},
	}
	for _, bad := range badEnvCases {
		c := config.DefaultServerConfig()
		if err := config.ApplyEnv(&c, func(k string) (string, bool) {
			v, ok := bad[k]
			return v, ok
		}); err == nil {
			t.Fatalf("expected ApplyEnv error for %+v", bad)
		}
	}
}

func TestAllowlistValidation(t *testing.T) {
	empty, err := config.ParseURLAllowlist("")
	if err != nil || !empty.Empty() {
		t.Fatalf("expected empty allowlist without error, got %v / %v", empty, err)
	}
	if empty.Allows("http://sample-plugin:9000") == nil {
		t.Fatal("expected empty allowlist to reject endpoint")
	}

	badPatterns := []string{
		"http://sample:9000,",
		"https://sample:9000",
		"unix:///var/run/plugin.sock",
		"http://user@sample:9000",
		"http://sample:9000/path",
		"http://sample:9000?a=1",
		"http://sample:9000#frag",
		"http://sample",
		"http://sample:99999",
		"http://sample:0",
		"http://:9000",
		"http://sample:9000\x00",
	}
	for _, pat := range badPatterns {
		if _, err := config.ParseURLAllowlist(pat); err == nil {
			t.Fatalf("expected pattern %q to fail", pat)
		}
	}

	al, err := config.ParseURLAllowlist("http://sample-plugin:9001, http://*.svc.cluster.local:*, http://127.0.0.1:900*")
	if err != nil {
		t.Fatalf("ParseURLAllowlist failed: %v", err)
	}
	if len(al.Patterns()) != 3 {
		t.Fatalf("got %d patterns, want 3", len(al.Patterns()))
	}

	allowed := []string{
		"http://sample-plugin:9001",
		"http://sample-plugin:9001/",
		"http://ebook.ns.svc.cluster.local:8080",
		"http://ebook.ns.svc.cluster.local",
		"http://127.0.0.1:9005",
	}
	for _, u := range allowed {
		if err := al.Allows(u); err != nil {
			t.Fatalf("expected %q allowed, got error: %v", u, err)
		}
	}

	rejected := []string{
		"unix:///tmp/p.sock",
		"https://sample-plugin:9001",
		"http://user@sample-plugin:9001",
		"http://sample-plugin:9001/extra/path",
		"http://sample-plugin:9001/../escape",
		"http://sample-plugin:9001?foo=bar",
		"http://sample-plugin:9001#frag",
		"http://sample-plugin:9001\\bad",
		"http://other-plugin:9001",
		"http://sample-plugin:9002",
	}
	for _, u := range rejected {
		if err := al.Allows(u); err == nil {
			t.Fatalf("expected %q rejected", u)
		}
	}
}

func TestPluginsConfigParsing(t *testing.T) {
	al, err := config.ParseURLAllowlist("http://sample-plugin:9001,http://ebooks:9002")
	if err != nil {
		t.Fatalf("ParseURLAllowlist: %v", err)
	}

	// Zero plugins with empty allowlist must be accepted.
	emptyCfg, err := config.ParsePluginsConfig([]byte(`{"schemaVersion":1,"plugins":[]}`), &config.URLAllowlist{})
	if err != nil || len(emptyCfg.Plugins) != 0 {
		t.Fatalf("expected zero-plugin config to pass with empty allowlist: %v", err)
	}

	// Non-empty plugins with unset allowlist must fail fast.
	validRaw := []byte(`{
		"schemaVersion": 1,
		"plugins": [
			{"id":"sample-text","endpoint":"http://sample-plugin:9001/","visibility":"public","enabled":true},
			{"id":"standard-ebooks","endpoint":"http://ebooks:9002","visibility":"authenticated","enabled":false}
		]
	}`)
	if _, err := config.ParsePluginsConfig(validRaw, nil); err == nil {
		t.Fatal("expected error when plugins exist and allowlist is nil")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "plugins.json")
	if err := os.WriteFile(path, validRaw, 0o600); err != nil {
		t.Fatalf("write plugins.json: %v", err)
	}
	cfg, err := config.LoadPluginsConfig(path, al)
	if err != nil {
		t.Fatalf("LoadPluginsConfig: %v", err)
	}
	p, ok := cfg.ByID("sample-text")
	if !ok || p.Endpoint != "http://sample-plugin:9001" {
		t.Fatalf("unexpected ByID result: %+v (%v)", p, ok)
	}
	if _, ok := cfg.ByID("missing"); ok {
		t.Fatal("expected missing plugin false")
	}
	idSet := cfg.ConfiguredIDSet()
	if !idSet["sample-text"] || !idSet["standard-ebooks"] {
		t.Fatalf("unexpected ConfiguredIDSet: %+v", idSet)
	}

	invalidConfigs := []string{
		`{"schemaVersion":2,"plugins":[]}`,
		`{"schemaVersion":1,"plugins":[],"unknown":1}`,
		`{"schemaVersion":1,"plugins":[]} {"extra":true}`,
		`{"schemaVersion":1,"plugins":[{"id":"BAD","endpoint":"http://sample-plugin:9001","visibility":"public","enabled":true}]}`,
		`{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"http://sample-plugin:9001","visibility":"public","enabled":true},{"id":"sample-text","endpoint":"http://ebooks:9002","visibility":"public","enabled":true}]}`,
		`{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"http://sample-plugin:9001","visibility":"secret","enabled":true}]}`,
		`{"schemaVersion":1,"plugins":[{"id":"sample-text","endpoint":"http://disallowed:9999","visibility":"public","enabled":true}]}`,
	}
	for _, raw := range invalidConfigs {
		if _, err := config.ParsePluginsConfig([]byte(raw), al); err == nil {
			t.Fatalf("expected error for invalid plugins.json: %s", raw)
		}
	}

	if _, err := config.LoadPluginsConfig(filepath.Join(dir, "missing.json"), al); err == nil {
		t.Fatal("expected error for nonexistent plugins.json")
	}
}

func TestRegistrationConfigAndSecretRedaction(t *testing.T) {
	cfg := config.DefaultServerConfig()
	if cfg.RegistrationEnabled || cfg.SMTPHost != config.DefaultSMTPHost || cfg.SMTPPort != config.DefaultSMTPPort {
		t.Fatalf("unexpected registration defaults: %+v", cfg)
	}
	if err := config.ValidateRegistrationConfig(cfg); err != nil {
		t.Fatalf("disabled registration should bypass validation: %v", err)
	}

	env := map[string]string{
		config.EnvRegistrationEnabled: "true",
		config.EnvPublicOrigin:        "https://longmorse.example:8443",
		config.EnvSMTPFrom:            "LongMorse <noreply@longmorse.example>",
		config.EnvSMTPHost:            "smtp.longmorse.example",
		config.EnvSMTPPort:            "587",
		config.EnvSMTPUser:            "mailer",
		config.EnvSMTPPassword:        "super-secret-smtp-password",
	}
	if err := config.ApplyEnv(&cfg, func(k string) (string, bool) { v, ok := env[k]; return v, ok }); err != nil {
		t.Fatalf("ApplyEnv: %v", err)
	}
	if err := config.ValidateRegistrationConfig(cfg); err != nil {
		t.Fatalf("ValidateRegistrationConfig valid: %v", err)
	}
	if cfg.SMTPPassword.String() != "[REDACTED]" || cfg.SMTPPassword.GoString() != "[REDACTED]" {
		t.Fatalf("SMTPPassword was not redacted: %q / %q", cfg.SMTPPassword.String(), cfg.SMTPPassword.GoString())
	}
	if _, err := cfg.SMTPPassword.MarshalJSON(); err == nil {
		t.Fatalf("expected MarshalJSON error on SMTPPassword")
	}

	invalid := []func(*config.ServerConfig){
		func(c *config.ServerConfig) { c.PublicOrigin = "" },
		func(c *config.ServerConfig) { c.PublicOrigin = "ftp://example.com" },
		func(c *config.ServerConfig) { c.PublicOrigin = "https://example.com/" },
		func(c *config.ServerConfig) { c.PublicOrigin = "https://example.com/sub" },
		func(c *config.ServerConfig) { c.SMTPFrom = "" },
		func(c *config.ServerConfig) { c.SMTPFrom = "a@b.com\r\nX: y" },
		func(c *config.ServerConfig) { c.SMTPHost = "bad host" },
		func(c *config.ServerConfig) { c.SMTPPort = 0 },
		func(c *config.ServerConfig) {
			c.SMTPUser = "only-user"
			c.SMTPPassword = cfg.SMTPPassword
			c.SMTPUser = ""
		},
	}
	for i, mutate := range invalid {
		bad := cfg
		mutate(&bad)
		if err := config.ValidateRegistrationConfig(bad); err == nil {
			t.Errorf("case %d: expected validation error for %+v", i, bad)
		}
	}
}

func TestHoneypotPathValidation(t *testing.T) {
	valid := []string{"", "/trap.txt", "/secret/do-not-read.html"}
	for _, v := range valid {
		cfg := config.DefaultServerConfig()
		err := config.ApplyEnv(&cfg, func(k string) (string, bool) {
			if k == config.EnvHoneypotPath {
				return v, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("expected valid honeypot path %q, got error: %v", v, err)
		}
		if cfg.HoneypotPath != v {
			t.Fatalf("got HoneypotPath=%q, want %q", cfg.HoneypotPath, v)
		}
	}

	invalid := []string{
		"trap.txt",    // missing leading slash
		"/",           // root path cannot be a honeypot
		"/bad path",   // contains whitespace
		"/bad?q=1",    // contains query string delimiter
		"/bad#frag",   // contains URL fragment delimiter
		"/bad\\path",  // contains backslash
		"/foo/../bar", // contains parent-directory traversal
	}
	for _, v := range invalid {
		cfg := config.DefaultServerConfig()
		err := config.ApplyEnv(&cfg, func(k string) (string, bool) {
			if k == config.EnvHoneypotPath {
				return v, true
			}
			return "", false
		})
		if err == nil {
			t.Errorf("expected error for invalid honeypot path %q", v)
		}
	}
}
