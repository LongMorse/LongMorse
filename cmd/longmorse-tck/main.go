// Command longmorse-tck runs black-box Plugin Conformance Test Kit checks against a server plugin.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/helpdoc"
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
	if len(args) > 0 && args[0] == "help" {
		return runHelp(args[1:], stdout, stderr)
	}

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

func runHelp(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, "usage: longmorse-tck help <compile|validate> [flags]") //nolint:errcheck // CLI stderr
		return exitUsage
	}
	switch args[0] {
	case "compile":
		return runHelpCompile(args[1:], stdout, stderr)
	case "validate":
		return runHelpValidate(args[1:], stdout, stderr)
	default:
		_, _ = fmt.Fprintf(stderr, "unknown help subcommand %q\n", args[0]) //nolint:errcheck // CLI stderr
		return exitUsage
	}
}

func runHelpCompile(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("longmorse-tck help compile", flag.ContinueOnError)
	fs.SetOutput(stderr)
	inputPath := fs.String("input", "", "Input Markdown file path")
	lang := fs.String("lang", "en", "BCP-47 document language tag")
	outputPath := fs.String("output", "", "Output HelpDocument JSON file path")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if fs.NArg() != 0 || *inputPath == "" || *outputPath == "" {
		_, _ = fmt.Fprintln(stderr, "help compile requires --input and --output") //nolint:errcheck // CLI stderr
		return exitUsage
	}
	raw, err := os.ReadFile(*inputPath)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "read %s: %v\n", *inputPath, err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	compiled, err := helpdoc.CompileAndValidate(raw, *lang)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "compile help: %v\n", err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	if err := os.MkdirAll(filepath.Dir(*outputPath), 0o750); err != nil {
		_, _ = fmt.Fprintf(stderr, "create output directory: %v\n", err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	if err := os.WriteFile(*outputPath, compiled, 0o600); err != nil {
		_, _ = fmt.Fprintf(stderr, "write %s: %v\n", *outputPath, err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	_, _ = fmt.Fprintf(stdout, "compiled %s -> %s (%d bytes)\n", *inputPath, *outputPath, len(compiled)) //nolint:errcheck // CLI output
	return exitPass
}

func runHelpValidate(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("longmorse-tck help validate", flag.ContinueOnError)
	fs.SetOutput(stderr)
	inputPath := fs.String("input", "", "Input HelpDocument JSON file path")
	if err := fs.Parse(args); err != nil {
		return exitUsage
	}
	if fs.NArg() != 0 || *inputPath == "" {
		_, _ = fmt.Fprintln(stderr, "help validate requires --input") //nolint:errcheck // CLI stderr
		return exitUsage
	}
	raw, err := os.ReadFile(*inputPath)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "read %s: %v\n", *inputPath, err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	if len(raw) > helpdoc.MaxHelpDocumentBytes {
		_, _ = fmt.Fprintf(stderr, "help JSON exceeds %d bytes (%d bytes)\n", helpdoc.MaxHelpDocumentBytes, len(raw)) //nolint:errcheck // CLI stderr
		return exitFail
	}
	v, err := contracts.NewValidator()
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "init validator: %v\n", err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	if err := v.ValidateHelpDocument(raw); err != nil {
		_, _ = fmt.Fprintf(stderr, "validate %s: %v\n", *inputPath, err) //nolint:errcheck // CLI stderr
		return exitFail
	}
	_, _ = fmt.Fprintf(stdout, "valid HelpDocument: %s (%d bytes)\n", *inputPath, len(raw)) //nolint:errcheck // CLI output
	return exitPass
}
