// Command longmorse runs the LongMorse server core, online SQLite backups,
// and direct SQLite/plugin administrative CLI operations.
package main

import (
	"fmt"
	"io"
	"os"
)

const (
	exitOK      = 0
	exitRuntime = 1
	exitUsage   = 2
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return exitUsage
	}

	switch args[0] {
	case "serve":
		return runServe(args[1:], stdout, stderr)
	case "db":
		return runDB(args[1:], stdout, stderr)
	case "admin":
		return runAdmin(args[1:], stdin, stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return exitOK
	default:
		_, _ = fmt.Fprintf(stderr, "unknown subcommand %q\n", args[0]) //nolint:errcheck // stderr write
		printUsage(stderr)
		return exitUsage
	}
}

func printUsage(w io.Writer) {
	_, _ = fmt.Fprintln(w, "usage: longmorse <serve|db|admin> [args...]") //nolint:errcheck // CLI help write
}
