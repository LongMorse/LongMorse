# Plan: Graceful Thread Quota & Sync-Failure Recovery (Issue #60)

## Status

Draft — awaiting review.

## Problem

When multiple offline devices create threads whose combined count exceeds `maxActiveThreads` (default `1000`):

1. `insertThreadTx` (`internal/store/sqlite/sync.go`) returns `apperr.QuotaExceeded("active listening thread limit reached")` (HTTP `422`, code `thread_quota_exceeded`).
2. `flushPutThreadOp` (`web/src/ui/app.ts`) catches only `412`; the `422` bubbles out to `flushOutbox`.
3. `flushOutbox` aborts the entire loop, leaving the blocked `put_thread` op — and every op queued behind it — stuck retrying on every future sync.
4. On non-interactive syncs, no error banner is shown, and individual thread cards give no indication that they failed to sync.
5. `maxActiveThreads` is not exposed to the client, so the UI cannot display approaching-limit feedback or disable **+ New thread** at the limit.

## Agreed Design Decisions

1. **`maxActiveThreads` is purely a server resource cap:** No separate lower client hard cap. (`DefaultMaxActiveThreads = 1000`; `MaxTotalThreadRowsPerUser = 2000` only prunes oldest tombstones and never rejects user writes.)
2. **Threshold visibility (80%):** Show `<activeCount> / <maxActiveThreads>` in the Threads modal only when signed in, `maxActiveThreads` is known, and `activeCount * 100 >= maxActiveThreads * 80` (matching `ThreadQuotaAlertPercent`). Avoid visual noise for users far below the limit.
3. **API placement:** Return `maxActiveThreads` on `GET /api/sync/threads` alongside `threads` (`{ "threads": [...], "maxActiveThreads": N }`), and cache the last-seen value locally in IDB so it remains available offline after the first successful sync.
4. **Per-thread failure visibility:** Every thread whose `put_thread` failed shows a **Not synced** badge (with reason, e.g., thread limit reached) in the Threads modal.
5. **Non-blocking outbox & graceful retry:** `422 thread_quota_exceeded` does **not** stall `flushOutbox`. The blocked op remains queued and retries automatically when a `delete_thread` succeeds (or on subsequent sync).

## Concrete Scope

### 1. Server (`internal/httpapi/handlers_sync.go`)

* In `handleListThreads`, include `"maxActiveThreads": s.maxActiveThreads` in the `200 OK` JSON response alongside `"threads"`.
* Backwards-compatible (additive field); no SQLite migration or `contracts/` change required.

### 2. Client Adapter, Types & Storage (`web/src/adapters/`, `web/src/core/types.ts`, `web/src/ui/app.ts`)

* **`web/src/adapters/http_client.ts`:** Update `listRemoteThreads()` from `Promise<ServerThreadPayload[]>` to `Promise<{ threads: ServerThreadPayload[]; maxActiveThreads?: number }>` (safely ignoring missing/invalid values for older servers). Update `syncNow()` and any existing test doubles calling `listRemoteThreads()`.
* **Local cache (`sessionMeta`):** Persist `maxActiveThreads` (nullable) on `sessionMeta` when `GET /api/sync/threads` returns a positive integer. Preserve existing `maxActiveThreads` at the whole-object assignments in `refreshBootstrapAndSync()` and `completeSignIn()`, and clear it in `handleLogout()` (and `handleResetAllLocalData()`).
* **Persisted per-thread sync error state:** Add optional `lastErrorCode` (and `lastErrorMessage`) on `SyncOutboxOp` for `put_thread` ops. Maintain `threadSyncErrors: Map<string, { code: string; message: string }>` in `app.ts`, hydrate it from `sync_outbox` in `reloadFromIDB()` so **Not synced** badges survive offline reloads, clear an entry when its `put_thread` succeeds or `handleDeleteThread()` runs, and clear the entire map on sign-out and `handleResetAllLocalData()`.

### 3. Outbox Handling (`web/src/ui/app.ts`)

* In `flushOutbox()` / `flushPutThreadOp()`:
  * Catch `HttpStatusError` with `status === 422 && code === "thread_quota_exceeded"`.
  * Record the error on both `threadSyncErrors` and the queued `put_thread` outbox op (`lastErrorCode` / `lastErrorMessage`), **do not abort** `flushOutbox()`, and continue flushing all remaining ops (`put_settings`, `delete_thread`, `put_thread` updates to existing threads, and future library sync ops).
  * **Second-pass retry after deletes:** If at least one `delete_thread` succeeded in pass 1 and any `put_thread` ops were skipped/blocked with `thread_quota_exceeded`, run a second pass over those queued `put_thread` ops so freed slots recover within the same sync.
  * Keep non-`401` transient errors (network / `5xx`) stopping the loop for retry as today.
  * **Banner contract & precedence:** In `syncNow()`, do **not** call `showErrorBanner(null)` when `flushErr === null` if `threadSyncErrors.size > 0`; keep a quota-blocked banner visible even on non-interactive syncs. If a transient error also occurs, show the transient error (keeping per-thread badges visible).
  * In `handleDeleteThread()`: remove `threadId` from `threadSyncErrors` and, when online and any quota-blocked `put_thread` ops exist, trigger a background `syncNow()` to retry them.

### 4. Threads Modal UI (`web/src/ui/threads_modal.ts`, `web/index.html`, `web/src/core/i18n.ts`, `en` + `es`)

* Add a quota status element in `web/index.html`, wire it through `ThreadsModalOptions`, and add localized strings in `web/src/core/i18n.ts` / `locales/en.ts` / `locales/es.ts`.
* Pass `maxActiveThreads: number | null` and `threadSyncErrors: ReadonlyMap<string, { code: string; message: string }>` into `ThreadsModalOpenData`.
* Count active syncable threads using `isSyncableThread(rec)` (`origin !== "local" && conflictOfThreadId === null`) — do **not** count local-only threads or offline conflict copies toward `activeSyncedCount`.
* **Not synced badge:** On any thread card present in `threadSyncErrors`, render a clear badge/label (**Not synced** / **No sincronizado**) plus a short reason (e.g., `"Thread limit reached"` / `"Límite de hilos alcanzado"` for `thread_quota_exceeded`).
* **Approaching-limit count (≥ 80%):** When `maxActiveThreads !== null` and `activeSyncedCount * 100 >= maxActiveThreads * 80`, display `<activeSyncedCount> / <maxActiveThreads>` in the Threads modal with warning text when at 100%.
* **Disable `+ New thread` at limit (with precedence):**
  1. If `!hasActive`: keep disabled with existing `newThreadUnavailableAriaLabel` (takes precedence).
  2. Else if signed in, `activeRecord.origin !== "local"`, `maxActiveThreads !== null`, and `activeSyncedCount >= maxActiveThreads`: disable `#new-thread-btn` with an explicit `aria-label` explaining that the server thread limit has been reached (delete a thread to create a new one).
  3. Creating `origin === "local"` threads remains allowed even at server quota because they do not consume server slots.
* Keep anonymous / signed-out mode unaffected (no limit shown, no server quota block).

## Testing Plan

* **Go (`internal/httpapi`):** Verify `GET /api/sync/threads` returns `"maxActiveThreads"` matching configured `opts.MaxActiveThreads`.
* **Web unit / app tests (`web/test/`):**
  * `flushOutbox` hitting `422 thread_quota_exceeded` on one `put_thread` persists `lastErrorCode` on the op, updates `threadSyncErrors`, **continues** flushing subsequent `put_settings` / `delete_thread` / `put_thread` ops, does **not** clear the quota banner when `flushErr === null` (even when `interactive === false`), and performs a second pass to retry the blocked `put_thread` when a `delete_thread` succeeded in pass 1.
  * `handleDeleteThread()` clears `threadSyncErrors` for the deleted thread and triggers background retry when online and quota-blocked ops exist.
  * `sessionMeta.maxActiveThreads` is preserved across `refreshBootstrapAndSync()` and `completeSignIn()`, and cleared (along with `threadSyncErrors`) on logout and `handleResetAllLocalData()`.
  * `reloadFromIDB()` rehydrates `threadSyncErrors` from persisted `lastErrorCode` on `sync_outbox`.
  * `ThreadsModalController` (`en` + `es`):
    * Shows **Not synced** + reason on failed threads.
    * Uses `isSyncableThread()` so local-only threads and offline conflict copies do not inflate `activeSyncedCount`.
    * Hides `<n> / <max>` below 80% and displays it at ≥ 80%.
    * Disables `+ New thread` with descriptive `aria-label` when `activeSyncedCount >= maxActiveThreads` and `activeRecord.origin !== "local"`, preserves `!hasActive` precedence, and keeps creation enabled for `origin === "local"` threads and anonymous users.
* **Required checks:**
  ```sh
  make hygiene && make lint && make test && make build
  ```

## Edge Cases & Scope Notes

* **Anonymous user signing up or logging in with > `maxActiveThreads` threads:** Nothing is dropped locally. `planPostAuthSyncBootstrap` enqueues the syncable (`isSyncableThread`) threads; the first `maxActiveThreads` `put_thread` inserts succeed, and any excess inserts hit `422 thread_quota_exceeded`. Those excess threads remain intact locally with the **Not synced** badge and stay queued while `flushOutbox` finishes syncing settings and other ops. The Threads modal displays the limit warning, disables **+ New thread** for remote threads, and automatically retries the queued inserts as the user deletes threads.
* **Offline creation before first sync:** Client has no cached `maxActiveThreads` yet, so creating threads offline works and any over-quota conflict is handled gracefully on first sync via the `422` path above.
* **Updates to existing synced threads while at quota:** `PUT` to an existing row (`expectedRev > 0`) does not check `activeCount >= maxActiveThreads` on the server, so existing threads continue syncing normally even when new-thread inserts are blocked.
* **Local-only threads & offline conflict copies:** Excluded via `isSyncableThread()` — they do not count toward `activeSyncedCount` and local-only thread creation is not blocked at server quota.
* **Interaction with Cloud Library sync (Issue #56):** Once Issue #56 adds `Show <n> inactive thread(s)`, users can also delete hidden tombstoned-work threads from there to free quota and immediately trigger retry of any queued `put_thread` ops.
