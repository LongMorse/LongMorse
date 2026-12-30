package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/admin"
	"github.com/LongMorse/LongMorse/internal/auth"
	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/pluginproxy"
	"github.com/LongMorse/LongMorse/internal/store"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
	"golang.org/x/sys/unix"
)

type adminCommonFlags struct {
	dbPath    string
	plugins   string
	allowlist string
}

func bindCommonFlags(fsFlags *flag.FlagSet, base config.ServerConfig) *adminCommonFlags {
	c := &adminCommonFlags{}
	fsFlags.StringVar(&c.dbPath, "db", base.DBPath, "SQLite database path")
	fsFlags.StringVar(&c.plugins, "plugins", base.PluginsFile, "plugins.json path")
	fsFlags.StringVar(&c.allowlist, "plugin-url-allowlist", base.PluginURLAllowlist, "Plugin URL allowlist")
	return c
}

var cliAdminOps = map[[2]string]admin.OperationName{
	{"user", "create"}:         admin.OpCreateUser,
	{"user", "list"}:           admin.OpListUsers,
	{"user", "disable"}:        admin.OpDisableUser,
	{"user", "enable"}:         admin.OpEnableUser,
	{"user", "delete"}:         admin.OpDeleteUser,
	{"user", "reset-password"}: admin.OpResetPassword,
	{"user", "set-email"}:      admin.OpSetUserEmail,
	{"grant", "add"}:           admin.OpAddGrant,
	{"grant", "revoke"}:        admin.OpRevokeGrant,
	{"grant", "list"}:          admin.OpListGrants,
	{"plugin", "list"}:         admin.OpListPlugins,
	{"plugin", "status"}:       admin.OpPluginStatus,
	{"plugin", "deprovision"}:  admin.OpDeprovisionPlugin,
	{"cleanup", "list"}:        admin.OpListCleanupOutbox,
	{"cleanup", "flush"}:       admin.OpFlushCleanupOutbox,
	{"honeypot", "list"}:       admin.OpListHoneypotBlocks,
	{"honeypot", "clear"}:      admin.OpClearHoneypotBlocks,
}

func runAdmin(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) < 2 {
		_, _ = fmt.Fprintln(stderr, "usage: longmorse admin <user|grant|plugin|cleanup|honeypot> <subcommand> [args...]") //nolint:errcheck // CLI stderr
		return exitUsage
	}

	op, ok := cliAdminOps[[2]string{args[0], args[1]}]
	if !ok {
		printUnknownAdminCommand(stderr, args[0], args[1])
		return exitUsage
	}

	cfg := config.DefaultServerConfig()
	if err := config.ApplyEnv(&cfg, os.LookupEnv); err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid environment config: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}

	return dispatchAdminOp(op, args[1:], cfg, stdin, stdout, stderr)
}

func printUnknownAdminCommand(stderr io.Writer, group, sub string) {
	switch group {
	case "user", "grant", "plugin", "cleanup", "honeypot":
		_, _ = fmt.Fprintf(stderr, "unknown admin %s subcommand %q\n", group, sub) //nolint:errcheck // CLI stderr
	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin group %q\n", group) //nolint:errcheck // CLI stderr
	}
}

func dispatchAdminOp(op admin.OperationName, args []string, cfg config.ServerConfig, stdin io.Reader, stdout, stderr io.Writer) int {
	switch op {
	case admin.OpCreateUser, admin.OpListUsers, admin.OpDisableUser, admin.OpEnableUser, admin.OpDeleteUser, admin.OpResetPassword, admin.OpSetUserEmail:
		return runAdminUser(args, cfg, stdin, stdout, stderr)
	case admin.OpAddGrant, admin.OpRevokeGrant, admin.OpListGrants:
		return runAdminGrant(args, cfg, stdout, stderr)
	case admin.OpListPlugins, admin.OpPluginStatus, admin.OpDeprovisionPlugin:
		return runAdminPlugin(args, cfg, stdin, stdout, stderr)
	case admin.OpListCleanupOutbox, admin.OpFlushCleanupOutbox:
		return runAdminCleanup(args, cfg, stdout, stderr)
	case admin.OpListHoneypotBlocks, admin.OpClearHoneypotBlocks:
		return runAdminHoneypot(args, cfg, stdout, stderr)
	default:
		return exitUsage
	}
}

func openAdminService(ctx context.Context, common *adminCommonFlags, stderr io.Writer) (*admin.Service, func(), int) {
	st, err := sqlite.Open(ctx, common.dbPath)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "open sqlite: %v\n", err) //nolint:errcheck // CLI stderr
		return nil, nil, exitRuntime
	}
	if err := st.Migrate(ctx); err != nil {
		_ = st.Close()                                          //nolint:errcheck // error already being returned
		_, _ = fmt.Fprintf(stderr, "migrate sqlite: %v\n", err) //nolint:errcheck // CLI stderr
		return nil, nil, exitRuntime
	}
	validator, err := contracts.NewValidator()
	if err != nil {
		_ = st.Close()                                                   //nolint:errcheck // error already being returned
		_, _ = fmt.Fprintf(stderr, "init contract validator: %v\n", err) //nolint:errcheck // CLI stderr
		return nil, nil, exitRuntime
	}

	logger := obs.NewLogger(stderr)
	manifests := pluginproxy.NewManifestCache(validator, logger)
	svc := admin.NewService(admin.Dependencies{
		Users:     st,
		Sessions:  st,
		Grants:    st,
		Outbox:    st,
		Honeypot:  st,
		Hasher:    auth.NewPasswordHasher(),
		Manifests: manifests,
		Logger:    logger,
		LoadPlugins: func() (config.PluginsConfig, error) {
			al, err := config.ParseURLAllowlist(common.allowlist)
			if err != nil {
				return config.PluginsConfig{}, err
			}
			return config.LoadPluginsConfig(common.plugins, al)
		},
	})
	cleanup := func() {
		if closeErr := st.Close(); closeErr != nil {
			_, _ = fmt.Fprintf(stderr, "close sqlite: %v\n", closeErr) //nolint:errcheck // CLI stderr
		}
	}
	return svc, cleanup, exitOK
}

func runAdminUser(args []string, base config.ServerConfig, stdin io.Reader, stdout, stderr io.Writer) int {
	sub := args[0]
	fsFlags := flag.NewFlagSet("admin user "+sub, flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	common := bindCommonFlags(fsFlags, base)

	usernameFlag := fsFlags.String("username", "", "Username")
	roleFlag := fsFlags.String("role", store.RoleUser, "Role (user|admin)")
	emailFlag := fsFlags.String("email", "", "Optional email address")
	yesFlag := fsFlags.Bool("yes", false, "Skip interactive confirmation")
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	ctx := context.Background()
	switch sub {
	case "create":
		if *usernameFlag == "" {
			_, _ = fmt.Fprintln(stderr, "--username is required") //nolint:errcheck // CLI stderr
			return exitUsage
		}
		pw, err := readPasswordInput(stdin, stderr, true)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "read password: %v\n", err) //nolint:errcheck // CLI stderr
			return exitUsage
		}
		svc, cleanup, code := openAdminService(ctx, common, stderr)
		if code != exitOK {
			return code
		}
		defer cleanup()
		u, err := svc.CreateUser(ctx, admin.CreateUserInput{Username: *usernameFlag, Role: *roleFlag, Password: pw, Email: *emailFlag})
		return printResultOrErr(stdout, stderr, u, err)

	case "list":
		svc, cleanup, code := openAdminService(ctx, common, stderr)
		if code != exitOK {
			return code
		}
		defer cleanup()
		users, err := svc.ListUsers(ctx)
		return printResultOrErr(stdout, stderr, users, err)

	case "set-email":
		return execAdminSetEmail(ctx, fsFlags.Args(), common, stdout, stderr)

	case "disable", "enable", "reset-password", "delete":
		if fsFlags.NArg() != 1 {
			_, _ = fmt.Fprintf(stderr, "usage: longmorse admin user %s <username>\n", sub) //nolint:errcheck // CLI stderr
			return exitUsage
		}
		return execAdminUserTarget(ctx, sub, fsFlags.Arg(0), *yesFlag, common, stdin, stdout, stderr)

	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin user subcommand %q\n", sub) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func execAdminSetEmail(ctx context.Context, args []string, common *adminCommonFlags, stdout, stderr io.Writer) int {
	if len(args) != 2 {
		_, _ = fmt.Fprintln(stderr, "usage: longmorse admin user set-email <username> <email>") //nolint:errcheck // CLI stderr
		return exitUsage
	}
	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()
	u, err := svc.SetUserEmail(ctx, args[0], args[1])
	return printResultOrErr(stdout, stderr, u, err)
}

func execAdminUserTarget(ctx context.Context, sub, username string, yes bool, common *adminCommonFlags, stdin io.Reader, stdout, stderr io.Writer) int {
	if sub == "delete" && !yes && !confirmPrompt(stdin, stderr, fmt.Sprintf("Delete user %q and all synced data? [y/N]: ", username)) {
		_, _ = fmt.Fprintln(stderr, "aborted") //nolint:errcheck // CLI stderr
		return exitRuntime
	}

	var pw string
	if sub == "reset-password" {
		var err error
		pw, err = readPasswordInput(stdin, stderr, true)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "read password: %v\n", err) //nolint:errcheck // CLI stderr
			return exitUsage
		}
	}

	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()

	switch sub {
	case "disable":
		u, err := svc.DisableUser(ctx, username)
		return printResultOrErr(stdout, stderr, u, err)
	case "enable":
		u, err := svc.EnableUser(ctx, username)
		return printResultOrErr(stdout, stderr, u, err)
	case "reset-password":
		u, err := svc.ResetPassword(ctx, username, pw)
		return printResultOrErr(stdout, stderr, u, err)
	case "delete":
		res, err := svc.DeleteUser(ctx, username)
		return printResultOrErr(stdout, stderr, res, err)
	default:
		return exitUsage
	}
}

func runAdminGrant(args []string, base config.ServerConfig, stdout, stderr io.Writer) int {
	sub := args[0]
	fsFlags := flag.NewFlagSet("admin grant "+sub, flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	common := bindCommonFlags(fsFlags, base)

	noteFlag := fsFlags.String("note", "", "Optional grant note")
	userFlag := fsFlags.String("user", "", "Filter by username")
	pluginFlag := fsFlags.String("plugin", "", "Filter by plugin ID")
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	ctx := context.Background()
	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()

	switch sub {
	case "add":
		if fsFlags.NArg() != 2 {
			_, _ = fmt.Fprintln(stderr, "usage: longmorse admin grant add <plugin-id> <username> [--note <text>]") //nolint:errcheck // CLI stderr
			return exitUsage
		}
		err := svc.AddGrant(ctx, admin.AddGrantInput{PluginID: fsFlags.Arg(0), Username: fsFlags.Arg(1), Note: *noteFlag})
		return printResultOrErr(stdout, stderr, map[string]string{"status": "granted"}, err)
	case "revoke":
		if fsFlags.NArg() != 2 {
			_, _ = fmt.Fprintln(stderr, "usage: longmorse admin grant revoke <plugin-id> <username>") //nolint:errcheck // CLI stderr
			return exitUsage
		}
		res, err := svc.RevokeGrant(ctx, fsFlags.Arg(0), fsFlags.Arg(1))
		return printResultOrErr(stdout, stderr, res, err)
	case "list":
		grants, err := svc.ListGrants(ctx, *userFlag, *pluginFlag)
		return printResultOrErr(stdout, stderr, grants, err)
	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin grant subcommand %q\n", sub) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func runAdminPlugin(args []string, base config.ServerConfig, stdin io.Reader, stdout, stderr io.Writer) int {
	sub := args[0]
	fsFlags := flag.NewFlagSet("admin plugin "+sub, flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	common := bindCommonFlags(fsFlags, base)

	refreshFlag := fsFlags.Bool("refresh", false, "Signal SIGHUP and re-probe enabled plugins")
	pidfileFlag := fsFlags.String("pidfile", base.PIDFile, "Optional PID file path for SIGHUP")
	yesFlag := fsFlags.Bool("yes", false, "Skip interactive confirmation")
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	ctx := context.Background()
	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()

	switch sub {
	case "list":
		res, err := svc.ListPlugins(ctx)
		return printResultOrErr(stdout, stderr, res, err)
	case "status":
		res, err := svc.PluginStatus(ctx, *refreshFlag, *pidfileFlag)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "error: %v\n", err) //nolint:errcheck // CLI stderr
			return exitRuntime
		}
		if code := printResultOrErr(stdout, stderr, res, nil); code != exitOK {
			return code
		}
		if !res.AllHealthy {
			return exitRuntime
		}
		return exitOK
	case "deprovision":
		if fsFlags.NArg() != 1 {
			_, _ = fmt.Fprintln(stderr, "usage: longmorse admin plugin deprovision <plugin-id> [--yes]") //nolint:errcheck // CLI stderr
			return exitUsage
		}
		pluginID := fsFlags.Arg(0)
		if !*yesFlag && !confirmPrompt(stdin, stderr, fmt.Sprintf("Deprovision retired plugin %q grants and outbox rows? [y/N]: ", pluginID)) {
			_, _ = fmt.Fprintln(stderr, "aborted") //nolint:errcheck // CLI stderr
			return exitRuntime
		}
		res, err := svc.DeprovisionPlugin(ctx, pluginID)
		return printResultOrErr(stdout, stderr, res, err)
	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin plugin subcommand %q\n", sub) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func runAdminCleanup(args []string, base config.ServerConfig, stdout, stderr io.Writer) int {
	sub := args[0]
	fsFlags := flag.NewFlagSet("admin cleanup "+sub, flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	common := bindCommonFlags(fsFlags, base)
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	ctx := context.Background()
	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()

	switch sub {
	case "list":
		jobs, err := svc.ListCleanupOutbox(ctx)
		return printResultOrErr(stdout, stderr, jobs, err)
	case "flush":
		stats, err := svc.FlushCleanupOutbox(ctx)
		return printResultOrErr(stdout, stderr, stats, err)
	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin cleanup subcommand %q\n", sub) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func runAdminHoneypot(args []string, base config.ServerConfig, stdout, stderr io.Writer) int {
	sub := args[0]
	fsFlags := flag.NewFlagSet("admin honeypot "+sub, flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	common := bindCommonFlags(fsFlags, base)
	var ip string
	if sub == "clear" {
		fsFlags.StringVar(&ip, "ip", "", "Specific IP address to unblock (omit to clear all)")
	}
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	ctx := context.Background()
	svc, cleanup, code := openAdminService(ctx, common, stderr)
	if code != exitOK {
		return code
	}
	defer cleanup()

	switch sub {
	case "list":
		blocks, err := svc.ListHoneypotBlocks(ctx)
		return printResultOrErr(stdout, stderr, blocks, err)
	case "clear":
		deleted, err := svc.ClearHoneypotBlocks(ctx, ip)
		code := printResultOrErr(stdout, stderr, map[string]int64{"deleted": deleted}, err)
		if code == exitOK {
			_, _ = fmt.Fprintln(stderr, "note: restart longmorse serve to clear matching entries from the running server's in-memory cache immediately") //nolint:errcheck // CLI stderr
		}
		return code
	default:
		_, _ = fmt.Fprintf(stderr, "unknown admin honeypot subcommand %q\n", sub) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func printResultOrErr(stdout, stderr io.Writer, v any, err error) int {
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "error: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if encErr := enc.Encode(v); encErr != nil {
		_, _ = fmt.Fprintf(stderr, "encode output: %v\n", encErr) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	return exitOK
}

func confirmPrompt(stdin io.Reader, stderr io.Writer, prompt string) bool {
	_, _ = fmt.Fprint(stderr, prompt) //nolint:errcheck // CLI prompt
	line, err := bufio.NewReader(stdin).ReadString('\n')
	if err != nil && line == "" {
		return false
	}
	ans := strings.ToLower(strings.TrimSpace(line))
	return ans == "y" || ans == "yes"
}

func readPasswordInput(stdin io.Reader, stderr io.Writer, confirm bool) (string, error) {
	if f, ok := stdin.(*os.File); ok {
		if orig, err := unix.IoctlGetTermios(int(f.Fd()), unix.TCGETS); err == nil {
			return readPasswordTTY(f, orig, stderr, confirm)
		}
	}
	line, err := bufio.NewReader(stdin).ReadString('\n')
	if err != nil && line == "" {
		return "", fmt.Errorf("missing password on stdin")
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func readPasswordTTY(f *os.File, orig *unix.Termios, stderr io.Writer, confirm bool) (string, error) {
	noEcho := *orig
	noEcho.Lflag &^= unix.ECHO
	if err := unix.IoctlSetTermios(int(f.Fd()), unix.TCSETS, &noEcho); err != nil {
		return "", err
	}
	defer func() {
		_ = unix.IoctlSetTermios(int(f.Fd()), unix.TCSETS, orig) //nolint:errcheck // best-effort terminal restore
	}()

	reader := bufio.NewReader(f)
	_, _ = fmt.Fprint(stderr, "Password: ") //nolint:errcheck // TTY prompt
	pw1, err := reader.ReadString('\n')
	_, _ = fmt.Fprintln(stderr) //nolint:errcheck // TTY newline
	if err != nil && pw1 == "" {
		return "", err
	}
	pw1 = strings.TrimRight(pw1, "\r\n")
	if !confirm {
		return pw1, nil
	}

	_, _ = fmt.Fprint(stderr, "Confirm password: ") //nolint:errcheck // TTY prompt
	pw2, err := reader.ReadString('\n')
	_, _ = fmt.Fprintln(stderr) //nolint:errcheck // TTY newline
	if err != nil && pw2 == "" {
		return "", err
	}
	pw2 = strings.TrimRight(pw2, "\r\n")
	if pw1 != pw2 {
		return "", fmt.Errorf("passwords do not match")
	}
	return pw1, nil
}
