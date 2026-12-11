package admin

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const expectedProcessName = "longmorse"

// SignalReload verifies the running longmorse server PID (via pidfile or container PID 1)
// and sends SIGHUP to reload static plugins.json and flush caches.
func SignalReload(pidfile string) error {
	return SignalReloadWithFS(pidfile, "/proc", syscall.Kill)
}

// SignalReloadWithFS allows testing PID verification and SIGHUP dispatch without /proc or real signals.
func SignalReloadWithFS(pidfile, procRoot string, signalFn func(pid int, sig syscall.Signal) error) error {
	pid := 1
	if pidfile != "" {
		raw, err := os.ReadFile(pidfile) //nolint:gosec // pidfile is an explicit operator CLI flag/env path
		if err != nil {
			return fmt.Errorf("read pidfile %s: %w", pidfile, err)
		}
		parsed, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || parsed <= 0 {
			return fmt.Errorf("invalid PID in %s: %q", pidfile, strings.TrimSpace(string(raw)))
		}
		pid = parsed
	}

	commPath := filepath.Join(procRoot, strconv.Itoa(pid), "comm")
	commRaw, err := os.ReadFile(commPath) //nolint:gosec // commPath is constructed from validated integer PID
	if err != nil {
		return fmt.Errorf("verify process %d via %s: %w", pid, commPath, err)
	}
	comm := strings.TrimSpace(string(commRaw))
	if comm != expectedProcessName {
		return fmt.Errorf("refusing SIGHUP: PID %d is %q, expected %q", pid, comm, expectedProcessName)
	}

	if err := signalFn(pid, syscall.SIGHUP); err != nil {
		return fmt.Errorf("send SIGHUP to PID %d: %w", pid, err)
	}
	return nil
}
