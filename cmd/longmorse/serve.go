package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/apperr"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/httpapi"
	"github.com/LongMorse/LongMorse/internal/mail"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
	"github.com/LongMorse/LongMorse/web"
)

const serverShutdownTimeout = 5 * time.Second

func runServe(args []string, stdout, stderr io.Writer) int {
	cfg, code := parseServeConfig(args, stderr)
	if code != exitOK {
		return code
	}

	if err := config.ValidateRegistrationConfig(cfg); err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid registration config: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}

	allowlist, err := config.ParseURLAllowlist(cfg.PluginURLAllowlist)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid plugin URL allowlist: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}
	pluginsCfg, err := config.LoadPluginsConfig(cfg.PluginsFile, allowlist)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid plugins config: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	st, err := sqlite.Open(ctx, cfg.DBPath)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "open sqlite: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	defer func() {
		if closeErr := st.Close(); closeErr != nil {
			_, _ = fmt.Fprintf(stderr, "close sqlite: %v\n", closeErr) //nolint:errcheck // CLI stderr
		}
	}()

	if err := st.Migrate(ctx); err != nil {
		_, _ = fmt.Fprintf(stderr, "migrate sqlite: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}

	return serveLoop(ctx, cfg, allowlist, pluginsCfg, st, stdout, stderr)
}

func serveLoop(
	ctx context.Context,
	cfg config.ServerConfig,
	allowlist *config.URLAllowlist,
	pluginsCfg config.PluginsConfig,
	st *sqlite.Store,
	stdout, stderr io.Writer,
) int {
	if err := writePIDFile(cfg.PIDFile); err != nil {
		_, _ = fmt.Fprintf(stderr, "write pidfile: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	defer removePIDFile(cfg.PIDFile)

	validator, err := contracts.NewValidator()
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "init contract validator: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	staticFS, err := fs.Sub(web.DistFS, "dist")
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "init static FS: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}

	logger, closeAlerts, code := initAlertsLogger(cfg.AlertsFile, stdout, stderr)
	if code != exitOK {
		return code
	}
	defer closeAlerts()
	manifests := pluginproxy.NewManifestCache(validator, logger)
	proxy := pluginproxy.NewProxy(manifests)
	cleanup := admin.NewCleanupRunner(st, logger)
	hasher := auth.NewPasswordHasher()

	var mailer mail.Sender
	if cfg.RegistrationEnabled {
		smtpSender, mailErr := mail.NewSMTPSender(mail.SMTPConfig{
			Host:               cfg.SMTPHost,
			Port:               cfg.SMTPPort,
			From:               cfg.SMTPFrom,
			Username:           cfg.SMTPUser,
			Password:           cfg.SMTPPassword,
			MaxConcurrent:      config.SMTPMaxConcurrent,
			DialTimeout:        config.SMTPDialTimeout,
			TransactionTimeout: config.SMTPTransactionTimeout,
		})
		if mailErr != nil {
			_, _ = fmt.Fprintf(stderr, "init smtp mailer: %v\n", mailErr) //nolint:errcheck // CLI stderr
			return exitUsage
		}
		mailer = smtpSender
	}

	var (
		reloadMu sync.Mutex
		apiSrv   *httpapi.Server
	)
	adminSvc := buildInProcessAdminService(st, hasher, manifests, logger, cfg, allowlist, &reloadMu, &apiSrv)
	apiSrv = httpapi.NewServer(httpapi.Options{
		Users:               st,
		Sessions:            st,
		Grants:              st,
		Sync:                st,
		Registration:        st,
		Honeypot:            st,
		Mailer:              mailer,
		RegistrationEnabled: cfg.RegistrationEnabled,
		PublicOrigin:        cfg.PublicOrigin,
		HoneypotPath:        cfg.HoneypotPath,
		Hasher:              hasher,
		Manifests:           manifests,
		Proxy:               proxy,
		Admin:               adminSvc,
		Logger:              logger,
		Plugins:             pluginsCfg,
		TrustedProxies:      cfg.TrustedProxies,
		MaxActiveThreads:    cfg.MaxActiveThreads,
		InsecureDevCookies:  cfg.InsecureDevCookies,
		StaticFS:            staticFS,
	})

	if err := apiSrv.ValidateHoneypotPath(); err != nil {
		logger.Error("invalid_honeypot_path", "error", err.Error())
		_, _ = fmt.Fprintf(stderr, "invalid %s: %v\n", config.EnvHoneypotPath, err) //nolint:errcheck // CLI stderr
		return exitUsage
	}
	if err := apiSrv.LoadHoneypotBlocks(ctx); err != nil {
		logger.Warn("honeypot_load_failed", "error", err.Error())
	}

	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           apiSrv.Handler(),
		ReadHeaderTimeout: config.ProxyMetadataTimeout,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("longmorse_listening", "addr", cfg.ListenAddr, "plugins", len(pluginsCfg.Plugins))
		errCh <- httpSrv.ListenAndServe()
	}()

	sighupCh := make(chan os.Signal, 1)
	signal.Notify(sighupCh, syscall.SIGHUP)
	defer signal.Stop(sighupCh)

	ticker := time.NewTicker(config.MaintenanceTickInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			shutCtx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
			defer cancel()
			_ = httpSrv.Shutdown(shutCtx) //nolint:errcheck // best-effort graceful shutdown
			return exitOK
		case srvErr := <-errCh:
			if errors.Is(srvErr, http.ErrServerClosed) {
				return exitOK
			}
			logger.Error("http_server_failed", "error", srvErr.Error())
			return exitRuntime
		case <-sighupCh:
			reloadPluginsOnSIGHUP(&reloadMu, cfg.PluginsFile, allowlist, apiSrv, logger)
		case <-ticker.C:
			runMaintenanceTick(ctx, st, cleanup, apiSrv, logger)
		}
	}
}

func initAlertsLogger(alertsFile string, stdout, stderr io.Writer) (*obs.Logger, func(), int) {
	logger := obs.NewLogger(stdout)
	if alertsFile == "" {
		return logger, func() {}, exitOK
	}
	alertsCfg, alertErr := obs.LoadAlertsConfig(alertsFile)
	if alertErr != nil {
		logger.Error("alerts_config_invalid", "path", alertsFile, "error", alertErr.Error())
		return logger, func() {}, exitOK
	}
	if !alertsCfg.Enabled {
		return logger, func() {}, exitOK
	}
	notifier := obs.NewPushoverNotifier(alertsCfg, stderr)
	logger.WithNotifier(notifier)
	return logger, notifier.Close, exitOK
}

func buildInProcessAdminService(
	st *sqlite.Store,
	hasher *auth.PasswordHasher,
	manifests *pluginproxy.ManifestCache,
	logger *obs.Logger,
	cfg config.ServerConfig,
	allowlist *config.URLAllowlist,
	reloadMu *sync.Mutex,
	apiSrvPtr **httpapi.Server,
) *admin.Service {
	return admin.NewService(admin.Dependencies{
		Users:    st,
		Sessions: st,
		Grants:   st,
		Outbox:   st,
		Honeypot: st,
		OnHoneypotClear: func(ip string) {
			if *apiSrvPtr != nil {
				(*apiSrvPtr).EvictHoneypotBlock(ip)
			}
		},
		Hasher:    hasher,
		Manifests: manifests,
		Logger:    logger,
		LoadPlugins: func() (config.PluginsConfig, error) {
			return (*apiSrvPtr).CurrentPlugins(), nil
		},
		ReloadPlugins: func(string) (config.PluginsConfig, error) {
			reloadMu.Lock()
			defer reloadMu.Unlock()
			newCfg, relErr := config.LoadPluginsConfig(cfg.PluginsFile, allowlist)
			if relErr != nil {
				return config.PluginsConfig{}, sanitizePluginsLoadError(relErr)
			}
			(*apiSrvPtr).ReloadPlugins(newCfg)
			logger.Audit("plugins_reloaded", "count", len(newCfg.Plugins), "via", "http_admin")
			return newCfg, nil
		},
	})
}

func reloadPluginsOnSIGHUP(
	reloadMu *sync.Mutex,
	pluginsFile string,
	allowlist *config.URLAllowlist,
	apiSrv *httpapi.Server,
	logger *obs.Logger,
) {
	reloadMu.Lock()
	defer reloadMu.Unlock()
	newCfg, relErr := config.LoadPluginsConfig(pluginsFile, allowlist)
	if relErr != nil {
		logger.Alert("sighup_reload_failed", pluginsFile, "invalid plugins.json on SIGHUP; keeping last known good config", 0, "error", relErr.Error())
		return
	}
	apiSrv.ReloadPlugins(newCfg)
	logger.Audit("plugins_reloaded", "count", len(newCfg.Plugins), "via", "sighup")
}

func sanitizePluginsLoadError(err error) error {
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return apperr.InvalidInput("invalid_plugins_config", "unable to read configured plugins.json file").WithStatus(http.StatusUnprocessableEntity)
	}
	return apperr.InvalidInput("invalid_plugins_config", err.Error()).WithStatus(http.StatusUnprocessableEntity)
}

func runMaintenanceTick(ctx context.Context, st *sqlite.Store, cleanup *admin.CleanupRunner, apiSrv *httpapi.Server, logger *obs.Logger) {
	runMaintenanceTickAt(ctx, st, cleanup, apiSrv, logger, time.Now().UTC())
}

func runMaintenanceTickAt(ctx context.Context, st *sqlite.Store, cleanup *admin.CleanupRunner, apiSrv *httpapi.Server, logger *obs.Logger, now time.Time) {
	if _, err := st.SweepExpiredSessions(ctx, now, now.Add(-config.RevokedSessionRetention)); err != nil {
		logger.Warn("maintenance_sweep_sessions_failed", "error", err.Error())
	}
	if _, err := st.SweepTombstones(ctx, now.Add(-config.TombstoneRetention)); err != nil {
		logger.Warn("maintenance_sweep_tombstones_failed", "error", err.Error())
	}
	if _, _, err := st.SweepPendingAndTokens(ctx, now, now.Add(-config.UsedTokenRetention)); err != nil {
		logger.Warn("maintenance_sweep_pending_failed", "error", err.Error())
	}
	if _, err := st.SweepExpiredHoneypotBlocks(ctx, now); err != nil {
		logger.Warn("maintenance_sweep_honeypot_failed", "error", err.Error())
	}
	apiSrv.SweepExpiredHoneypotBlocks()
	if _, err := cleanup.ProcessDueOutbox(ctx, apiSrv.CurrentPlugins()); err != nil {
		logger.Warn("maintenance_outbox_failed", "error", err.Error())
	}
}

func parseServeConfig(args []string, stderr io.Writer) (config.ServerConfig, int) {
	cfg := config.DefaultServerConfig()
	if err := config.ApplyEnv(&cfg, os.LookupEnv); err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid environment config: %v\n", err) //nolint:errcheck // CLI stderr
		return cfg, exitUsage
	}

	fsFlags := flag.NewFlagSet("serve", flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	listen := fsFlags.String("listen", cfg.ListenAddr, "HTTP listen address")
	dbPath := fsFlags.String("db", cfg.DBPath, "SQLite database path")
	pluginsFile := fsFlags.String("plugins", cfg.PluginsFile, "plugins.json path")
	allowlist := fsFlags.String("plugin-url-allowlist", cfg.PluginURLAllowlist, "Comma-separated plugin URL allowlist")
	pidfile := fsFlags.String("pidfile", cfg.PIDFile, "Optional PID file path")
	trusted := fsFlags.String("trusted-proxies", "", "Comma-separated trusted proxy CIDRs")
	insecure := fsFlags.Bool("insecure-dev-cookies", cfg.InsecureDevCookies, "Omit Secure cookie attribute for localhost dev")
	maxThreads := fsFlags.Int("max-active-threads", cfg.MaxActiveThreads, "Max active threads per user")

	if err := fsFlags.Parse(args); err != nil {
		return cfg, exitUsage
	}
	if *maxThreads <= 0 {
		_, _ = fmt.Fprintln(stderr, "--max-active-threads must be positive") //nolint:errcheck // CLI stderr
		return cfg, exitUsage
	}
	cfg.ListenAddr = *listen
	cfg.DBPath = *dbPath
	cfg.PluginsFile = *pluginsFile
	cfg.PluginURLAllowlist = *allowlist
	cfg.PIDFile = *pidfile
	cfg.InsecureDevCookies = *insecure
	cfg.MaxActiveThreads = *maxThreads

	var trustedSet bool
	fsFlags.Visit(func(f *flag.Flag) {
		if f.Name == "trusted-proxies" {
			trustedSet = true
		}
	})
	if trustedSet {
		prefixes, err := config.ParseTrustedProxies(*trusted)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "invalid --trusted-proxies: %v\n", err) //nolint:errcheck // CLI stderr
			return cfg, exitUsage
		}
		cfg.TrustedProxies = prefixes
	}
	return cfg, exitOK
}

func writePIDFile(pidfile string) error {
	if pidfile == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(pidfile), 0o750); err != nil {
		return err
	}
	return os.WriteFile(pidfile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600)
}

func removePIDFile(pidfile string) {
	if pidfile == "" {
		return
	}
	if err := os.Remove(pidfile); err != nil && !os.IsNotExist(err) {
		return
	}
}
