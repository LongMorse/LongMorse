package admin

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/obs"
	"github.com/LongMorse/LongMorse/internal/store"
)

const (
	outboxBatchLimit = 50
	backoffStep1     = 5 * time.Minute
	backoffStep2     = 15 * time.Minute
	backoffStep3     = 1 * time.Hour
	backoffStep4     = 6 * time.Hour
	backoffCap       = 24 * time.Hour
)

var errCleanupRedirect = errors.New("cleanup redirect blocked")

// CleanupStats summarizes an outbox processing pass.
type CleanupStats struct {
	Claimed   int `json:"claimed"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
	Orphaned  int `json:"orphaned"`
}

// CleanupRunner executes DELETE /v1/users/{userId} requests for plugin_cleanup_outbox jobs.
type CleanupRunner struct {
	outbox      store.CleanupOutboxStore
	client      *http.Client
	logger      *obs.Logger
	now         func() time.Time
	flushBudget time.Duration
}

// NewCleanupRunner constructs a CleanupRunner with redirect-blocked HTTP client.
func NewCleanupRunner(outbox store.CleanupOutboxStore, logger *obs.Logger) *CleanupRunner {
	return &CleanupRunner{
		outbox: outbox,
		client: &http.Client{
			Timeout: config.CleanupImmediateTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errCleanupRedirect
			},
		},
		logger:      logger,
		now:         time.Now,
		flushBudget: config.CleanupFlushMaxDuration,
	}
}

// WithClock overrides the clock used for retry backoff scheduling (useful in tests).
func (r *CleanupRunner) WithClock(fn func() time.Time) *CleanupRunner {
	if fn != nil {
		r.now = fn
	}
	return r
}

// WithFlushBudget overrides the wall-clock flush budget (useful in tests).
func (r *CleanupRunner) WithFlushBudget(d time.Duration) *CleanupRunner {
	if d > 0 {
		r.flushBudget = d
	}
	return r
}

// NextBackoff computes the exponential backoff delay for retry attempt count.
func NextBackoff(attempts int) time.Duration {
	switch attempts {
	case 0:
		return backoffStep1
	case 1:
		return backoffStep2
	case 2:
		return backoffStep3
	case 3:
		return backoffStep4
	default:
		return backoffCap
	}
}

// ExecuteImmediate runs immediate parallel DELETE /v1/users/{userId} requests under CleanupImmediateTimeout.
func (r *CleanupRunner) ExecuteImmediate(ctx context.Context, jobs []store.CleanupJob, pluginsCfg config.PluginsConfig) CleanupStats {
	if len(jobs) == 0 {
		return CleanupStats{}
	}
	reqCtx, cancel := context.WithTimeout(ctx, config.CleanupImmediateTimeout)
	defer cancel()

	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		stats CleanupStats
	)
	stats.Claimed = len(jobs)

	for _, job := range jobs {
		wg.Add(1)
		go func(j store.CleanupJob) {
			defer wg.Done()
			succeeded := r.executeOneImmediate(ctx, reqCtx, j, pluginsCfg)
			mu.Lock()
			if succeeded {
				stats.Succeeded++
			} else {
				stats.Failed++
			}
			mu.Unlock()
		}(job)
	}
	wg.Wait()
	return stats
}

func (r *CleanupRunner) executeOneImmediate(parentCtx, reqCtx context.Context, job store.CleanupJob, pluginsCfg config.PluginsConfig) bool {
	cfg, ok := pluginsCfg.ByID(job.PluginID)
	if !ok || !cfg.Enabled {
		return false
	}
	err := r.sendDeleteUser(reqCtx, cfg.Endpoint, job.UserID)
	dbCtx := context.WithoutCancel(parentCtx)
	if err == nil {
		if markErr := r.outbox.MarkSuccess(dbCtx, job.CleanupID); markErr == nil {
			return true
		}
		return false
	}
	nextAt := r.now().UTC().Add(NextBackoff(job.Attempts))
	if markErr := r.outbox.MarkRetry(dbCtx, job.CleanupID, nextAt, err.Error()); markErr != nil {
		r.logWarn("outbox_mark_retry_failed", "cleanupId", job.CleanupID, "error", markErr.Error())
	}
	return false
}

// ProcessDueOutbox claims due cleanup jobs in bounded chunks under OutboxLeaseDuration
// and processes them concurrently up to CleanupFlushMaxDuration.
func (r *CleanupRunner) ProcessDueOutbox(ctx context.Context, pluginsCfg config.PluginsConfig) (CleanupStats, error) {
	budget := r.flushBudget
	if budget <= 0 {
		budget = config.CleanupFlushMaxDuration
	}
	budgetCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	var stats CleanupStats
	for stats.Claimed < outboxBatchLimit {
		if budgetCtx.Err() != nil {
			break
		}
		limit := min(config.CleanupWorkerConcurrency, outboxBatchLimit-stats.Claimed)
		now := r.now().UTC()
		jobs, err := r.outbox.ClaimDue(budgetCtx, limit, now, now.Add(config.OutboxLeaseDuration))
		if err != nil {
			if budgetCtx.Err() != nil && ctx.Err() == nil {
				break
			}
			return stats, err
		}
		if len(jobs) == 0 {
			break
		}
		stats.Claimed += len(jobs)
		r.processChunk(ctx, budgetCtx, jobs, pluginsCfg, now, &stats)
		if len(jobs) < limit {
			break
		}
	}

	if err := ctx.Err(); err != nil {
		return stats, err
	}
	return stats, nil
}

type jobOutcome uint8

const (
	outcomeSucceeded jobOutcome = iota
	outcomeFailed
	outcomeOrphaned
)

func (r *CleanupRunner) processChunk(parentCtx, reqCtx context.Context, jobs []store.CleanupJob, pluginsCfg config.PluginsConfig, now time.Time, stats *CleanupStats) {
	var (
		wg sync.WaitGroup
		mu sync.Mutex
	)
	for _, job := range jobs {
		wg.Add(1)
		go func(j store.CleanupJob) {
			defer wg.Done()
			outcome := r.processSingleJob(parentCtx, reqCtx, j, pluginsCfg, now)
			mu.Lock()
			switch outcome {
			case outcomeSucceeded:
				stats.Succeeded++
			case outcomeOrphaned:
				stats.Orphaned++
			default:
				stats.Failed++
			}
			mu.Unlock()
		}(job)
	}
	wg.Wait()
}

func (r *CleanupRunner) processSingleJob(parentCtx, reqCtx context.Context, job store.CleanupJob, pluginsCfg config.PluginsConfig, now time.Time) jobOutcome {
	cfg, configured := pluginsCfg.ByID(job.PluginID)
	if !configured {
		r.alert("outbox_orphaned", job.PluginID, "cleanup job orphaned because plugin was removed from plugins.json", "cleanupId", job.CleanupID, "userId", job.UserID)
		r.markRetryLogged(parentCtx, job.CleanupID, now.Add(backoffCap), "plugin removed from plugins.json")
		return outcomeOrphaned
	}
	if !cfg.Enabled {
		r.markRetryLogged(parentCtx, job.CleanupID, now.Add(backoffCap), "plugin disabled")
		return outcomeFailed
	}
	if err := r.sendDeleteUser(reqCtx, cfg.Endpoint, job.UserID); err != nil {
		r.markRetryLogged(parentCtx, job.CleanupID, now.Add(NextBackoff(job.Attempts)), err.Error())
		if now.Sub(job.CreatedAt) >= config.OutboxStuckAlertAge {
			r.alert("outbox_stuck", job.PluginID, "plugin cleanup retry stuck >24h", "cleanupId", job.CleanupID, "userId", job.UserID, "error", err.Error())
		}
		return outcomeFailed
	}
	markCtx, cancel := markWithTimeout(parentCtx)
	defer cancel()
	if err := r.outbox.MarkSuccess(markCtx, job.CleanupID); err != nil {
		r.logWarn("outbox_mark_success_failed", "cleanupId", job.CleanupID, "error", err.Error())
		return outcomeFailed
	}
	return outcomeSucceeded
}

func (r *CleanupRunner) markRetryLogged(parentCtx context.Context, cleanupID int64, nextAt time.Time, errMsg string) {
	markCtx, cancel := markWithTimeout(parentCtx)
	defer cancel()
	if err := r.outbox.MarkRetry(markCtx, cleanupID, nextAt, errMsg); err != nil {
		r.logWarn("outbox_mark_retry_failed", "cleanupId", cleanupID, "error", err.Error())
	}
}

func markWithTimeout(parentCtx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(parentCtx), config.CleanupMarkTimeout)
}

func (r *CleanupRunner) logWarn(msg string, args ...any) {
	if r.logger != nil {
		r.logger.Warn(msg, args...)
	}
}

func (r *CleanupRunner) alert(event, subject, msg string, args ...any) {
	if r.logger != nil {
		r.logger.Alert(event, subject, msg, config.OutboxStuckAlertAge, args...)
	}
}

func (r *CleanupRunner) sendDeleteUser(ctx context.Context, endpoint, userID string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint+"/v1/users/"+userID, nil)
	if err != nil {
		return fmt.Errorf("build cleanup request: %w", err)
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return fmt.Errorf("cleanup request failed: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096)) //nolint:errcheck // best-effort drain
		if closeErr := resp.Body.Close(); closeErr != nil && r.logger != nil {
			r.logger.Warn("cleanup_response_close_failed", "error", closeErr.Error())
		}
	}()

	switch resp.StatusCode {
	case http.StatusOK, http.StatusNoContent, http.StatusNotFound:
		return nil
	default:
		return fmt.Errorf("unexpected cleanup status %d", resp.StatusCode)
	}
}
