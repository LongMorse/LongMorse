package sqlite

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/config"
)

const (
	backupTempPrefix = ".longmorse-backup-"
	backupTempSuffix = ".tmp"
)

// SweepStaleBackupTemps removes leftover .longmorse-backup-*.tmp files older than maxAge.
func SweepStaleBackupTemps(dir string, now time.Time, maxAge time.Duration) (int, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, fmt.Errorf("read backup temp dir %s: %w", dir, err)
	}

	cutoff := now.Add(-maxAge)
	removed := 0
	for _, entry := range entries {
		if !isStaleBackupTemp(entry, cutoff) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, entry.Name())); err == nil {
			removed++
		}
	}
	return removed, nil
}

func isStaleBackupTemp(entry os.DirEntry, cutoff time.Time) bool {
	if entry.IsDir() {
		return false
	}
	name := entry.Name()
	if !strings.HasPrefix(name, backupTempPrefix) || !strings.HasSuffix(name, backupTempSuffix) {
		return false
	}
	info, err := entry.Info()
	if err != nil {
		return false
	}
	return !info.ModTime().After(cutoff)
}

// BackupToFile writes a consistent WAL-free SQLite snapshot to destPath using VACUUM INTO
// and atomic replacement.
func (s *Store) BackupToFile(ctx context.Context, destPath string, now time.Time) (retErr error) {
	destDir := filepath.Dir(destPath)
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return fmt.Errorf("create backup dir %s: %w", destDir, err)
	}

	if _, err := SweepStaleBackupTemps(destDir, now, config.BackupStaleTempAge); err != nil {
		return err
	}

	tempPath, err := allocateBackupTempPath(destDir)
	if err != nil {
		return err
	}
	defer cleanupBackupTemp(tempPath)

	if err := s.vacuumInto(ctx, tempPath); err != nil {
		return err
	}
	if err := os.Rename(tempPath, destPath); err != nil {
		return fmt.Errorf("rename backup snapshot to %s: %w", destPath, err)
	}
	return nil
}

// BackupToWriter writes a consistent WAL-free SQLite snapshot via VACUUM INTO and streams
// the snapshot bytes to w.
func (s *Store) BackupToWriter(ctx context.Context, w io.Writer, now time.Time) (retErr error) {
	tempDir := s.backupTempDir()
	if _, err := SweepStaleBackupTemps(tempDir, now, config.BackupStaleTempAge); err != nil {
		return err
	}

	tempPath, err := allocateBackupTempPath(tempDir)
	if err != nil {
		return err
	}
	defer cleanupBackupTemp(tempPath)

	if err := s.vacuumInto(ctx, tempPath); err != nil {
		return err
	}

	f, err := os.Open(tempPath) //nolint:gosec // tempPath was just created by os.CreateTemp in tempDir
	if err != nil {
		return fmt.Errorf("open backup snapshot for streaming: %w", err)
	}
	defer closeFile(f, &retErr)

	if _, err := io.Copy(w, f); err != nil {
		return fmt.Errorf("stream backup snapshot: %w", err)
	}
	return nil
}

func (s *Store) backupTempDir() string {
	if s.dbPath == "" || s.dbPath == ":memory:" || strings.HasPrefix(s.dbPath, "file:") {
		return os.TempDir()
	}
	return filepath.Dir(s.dbPath)
}

func allocateBackupTempPath(dir string) (string, error) {
	f, err := os.CreateTemp(dir, backupTempPrefix+"*"+backupTempSuffix)
	if err != nil {
		return "", fmt.Errorf("allocate backup temp file in %s: %w", dir, err)
	}
	path := f.Name()
	if err := f.Close(); err != nil {
		cleanupBackupTemp(path)
		return "", fmt.Errorf("close backup temp placeholder: %w", err)
	}
	// SQLite VACUUM INTO requires the destination file not to exist yet.
	if err := os.Remove(path); err != nil {
		return "", fmt.Errorf("prepare backup temp path %s: %w", path, err)
	}
	return path, nil
}

func (s *Store) vacuumInto(ctx context.Context, tempPath string) error {
	timeoutMs := int(config.BackupBusyTimeout / time.Millisecond)
	if _, err := s.db.ExecContext(ctx, fmt.Sprintf("PRAGMA busy_timeout = %d", timeoutMs)); err != nil {
		return fmt.Errorf("set backup busy_timeout: %w", err)
	}
	defer func() {
		// Restore runtime busy_timeout best-effort after backup completes.
		_, _ = s.db.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout = %d", config.SQLiteBusyTimeoutMs)) //nolint:errcheck // best-effort pragma restore
	}()

	if _, err := s.db.ExecContext(ctx, `VACUUM INTO ?`, tempPath); err != nil {
		return fmt.Errorf("vacuum into %s: %w", tempPath, err)
	}
	return nil
}

func cleanupBackupTemp(path string) {
	err := os.Remove(path)
	if err != nil && !os.IsNotExist(err) {
		return
	}
}

func closeFile(f *os.File, retErr *error) {
	if err := f.Close(); err != nil && *retErr == nil {
		*retErr = err
	}
}
