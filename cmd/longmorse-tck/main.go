// Command longmorse-tck runs black-box Plugin Conformance Test Kit checks against a server plugin.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/LongMorse/LongMorse/internal/tck"
)

const (
	exitPass  = 0
	exitFail  = 1
	exitUsage = 2

	defaultTCKTimeout = 10 * time.Second
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("longmorse-tck", flag.ContinueOnError)
	fs.SetOutput(stderr)

	baseURL := fs.String("url", "", "Required http:// base URL of the target server plugin")
	timeout := fs.Duration("timeout", defaultTCKTimeout, "Per-request HTTP timeout")
	userID := fs.String("user-id", "tck-user-1", "Test X-LongMorse-User-Id header value")
	language := fs.String("language", "en", "BCP-47 X-LongMorse-Language header value")
	jsonOut := fs.Bool("json", false, "Emit structured JSON conformance report")

	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if fs.NArg() != 0 {
		_, _ = fmt.Fprintln(stderr, "unexpected positional arguments") //nolint:errcheck // CLI stderr
		return exitUsage
	}

	runner, err := tck.NewRunner(tck.Config{
		BaseURL:  *baseURL,
		Timeout:  *timeout,
		UserID:   *userID,
		Language: *language,
	})
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "configuration error: %v\n", err) //nolint:errcheck // CLI stderr
		return exitUsage
	}

	report := runner.Run(context.Background())
	if *jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if encErr := enc.Encode(report); encErr != nil {
			_, _ = fmt.Fprintf(stderr, "encode report: %v\n", encErr) //nolint:errcheck // CLI stderr
			return exitUsage
		}
	} else {
		printHumanReport(stdout, report)
	}

	if report.Unreachable {
		return exitUsage
	}
	if !report.Passed {
		return exitFail
	}
	return exitPass
}

func printHumanReport(w io.Writer, report tck.Report) {
	_, _ = fmt.Fprintf(w, "LongMorse TCK target: %s\n", report.Target) //nolint:errcheck // CLI output
	for _, c := range report.Checks {
		_, _ = fmt.Fprintf(w, "  [%-4s] %-14s (%dms) %s\n", stringsUpper(c.Status), c.Name, c.DurationMs, c.Detail) //nolint:errcheck // CLI output
	}
	if report.Unreachable {
		_, _ = fmt.Fprintln(w, "Result: UNREACHABLE") //nolint:errcheck // CLI output
		return
	}
	if report.Passed {
		_, _ = fmt.Fprintln(w, "Result: PASS") //nolint:errcheck // CLI output
		return
	}
	_, _ = fmt.Fprintln(w, "Result: FAIL") //nolint:errcheck // CLI output
}

func stringsUpper(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - ('a' - 'A')
		}
	}
	return string(b)
}
