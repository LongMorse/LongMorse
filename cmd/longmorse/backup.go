package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/store/sqlite"
)

func runDB(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "backup" {
		_, _ = fmt.Fprintln(stderr, "usage: longmorse db backup [--db <path>] [output-path]") //nolint:errcheck // CLI stderr
		return exitUsage
	}

	cfg := config.DefaultServerConfig()
	if err := config.ApplyEnv(&cfg, os.LookupEnv); err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid environment config: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}

	fsFlags := flag.NewFlagSet("db backup", flag.ContinueOnError)
	fsFlags.SetOutput(stderr)
	dbPath := fsFlags.String("db", cfg.DBPath, "SQLite database path")
	if err := fsFlags.Parse(args[1:]); err != nil {
		return exitUsage
	}

	rest := fsFlags.Args()
	if len(rest) > 1 {
		_, _ = fmt.Fprintln(stderr, "usage: longmorse db backup [--db <path>] [output-path]") //nolint:errcheck // CLI stderr
		return exitUsage
	}

	ctx := context.Background()
	st, err := sqlite.Open(ctx, *dbPath)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "open sqlite: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	defer func() {
		if closeErr := st.Close(); closeErr != nil {
			_, _ = fmt.Fprintf(stderr, "close sqlite: %v\n", closeErr) //nolint:errcheck // CLI stderr
		}
	}()

	now := time.Now().UTC()
	if len(rest) == 1 {
		if err := st.BackupToFile(ctx, rest[0], now); err != nil {
			_, _ = fmt.Fprintf(stderr, "db backup failed: %v\n", err) //nolint:errcheck // CLI stderr
			return exitRuntime
		}
		return exitOK
	}

	if err := st.BackupToWriter(ctx, stdout, now); err != nil {
		_, _ = fmt.Fprintf(stderr, "db backup stream failed: %v\n", err) //nolint:errcheck // CLI stderr
		return exitRuntime
	}
	return exitOK
}
