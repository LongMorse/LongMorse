# Plan: Sync "Cloud" Library Works Across Signed-In Devices (Issue #56)

## Status

Draft — revised and awaiting review.

## Context & Goal

Today `LongMorse` syncs only `user_settings` and `listening_threads`. `library_works` lives strictly in each browser's IndexedDB, so signing into the same account on a second device (e.g., Mac Safari after adding books on iPhone) leaves **Library** empty even after syncing.

This plan adds cross-device sync for **remote plugin ("Cloud") Library works** (`origin === "remote"`). Locally imported files (`origin === "local"`, e.g., `.epub` / `.txt` uploads) remain **device-local** and are never uploaded or synced.

This is not a committed plan. Without this change, a Thread that references a Cloud work not currently present on the device presents an "Add *title*" button which allows work-by-work explicit device synchronization. This plan is first for considering the user impact of making the Library a hybrid of local and account works rather than being purely local, and second for implementing the change if the decision is made.

## Agreed Design Decisions

1. **Sync scope (metadata only, remote works only):**
   * Sync only works with `origin === "remote"` (`pluginId`, `workId`, `workRef`, `workTitle`, `acquisition`, optional `canonicalWorkId`, `editionLabel`, `language`, `topBarNavDepth`, `outlineSchemaVersion`, `addedAt`).
   * Never upload or store book/chapter content blobs on the server.
   * Locally imported works (`origin === "local"`) stay strictly in the importing device's IndexedDB.

2. **Route addressing (query params on `/api/sync/library`):**
   * Match the live `/api/sync/...` prefix (`GET/PUT /api/sync/settings`, `/api/sync/threads`).
   * Address `(pluginId, workId)` via query parameters (`?pluginId=...&workId=...`) rather than URL path segments, because `workId` is plugin-defined and may contain slashes or special characters that trip Go's `http.ServeMux` on `%2F`.

3. **Concurrency, tombstones & schema (`If-Match: "rev-<N>"` + `payload_json`):**
   * Match `listening_threads`: optimistic concurrency with `If-Match: "rev-<N>"`, `ETag`, HTTP `412 Precondition Failed` conflicts, integer `revision`, and nullable `deleted_at` tombstones.
   * Store metadata as opaque `payload_json TEXT NOT NULL` (matching `user_settings` and `listening_threads`) so adding optional `LibraryWorkRecord` fields later does not require SQLite migrations.
   * Prevents a stale offline `DELETE` or `PUT` from silently clobbering a newer add/update on another device.

4. **Delete semantics & 7-day thread recovery window:**
   * Deleting a synced work from Library tombstones it on the server and removes its Library entry and cached outline/content from **all signed-in devices** on their next sync.
   * Deleting a **local** work removes it only from the current device (existing behavior).
   * **Tombstone-driven thread hiding (no regression):** Keep synced threads intact with their full `payload_json` (do **not** reuse `listening_threads.deleted_at`, which wipes `payload_json = '{}'`). Hide a remote thread in the Threads modal **only** when its `(pluginId, workId)` has an active server tombstone (`deleted_at IS NOT NULL`) in `user_library_works` — **never** simply because the work is absent from local `libraryWorks`, preserving the existing `downloadWorkAction` button in `threads_modal.ts`.
   * **Explicit reveal & delete:** When one or more tombstoned-work threads exist, render a **`Show <n> inactive thread(s)`** toggle (`en` / `es`) in the Threads modal that reveals them with a 7-day auto-cleanup note and an explicit per-thread **Delete** action (enqueuing `delete_thread` to free `maxActiveThreads` quota immediately).
   * **Recovery & cleanup:** Re-adding a deleted work within 7 days clears the tombstone and restores its hidden threads automatically with their exact reading position and settings. After 7 days, a server-side retention sweep soft-deletes threads whose owning `user_library_works` row has been tombstoned for ≥ 7 days.
   * **Intentional double-tap affordance:** Library uses an inline two-step confirmation inside the Library card (Option A) rather than a dedicated modal; the 7-day tombstone grace period is an intentional affordance for reverting an accidental double-tap without harm.

5. **Device-B hydration & distinct UI badges:**
   * Syncing adds remote work metadata into `library_works` immediately so it appears in **Library** right after sign-in / sync.
   * Actual outline and unit content are fetched lazily on demand when the user clicks **Open** — behaving just as if the user had added and opened the work from Sources (with an offline / source-unavailable state when it cannot be fetched).
   * If a synced work references a plugin that is unavailable or not granted on the current device, keep the entry visible in Library (marked unavailable / disabled) with the option to remove it from the account Library.
   * Separate **sync scope** labels (**Synced** / **This device only**) from the existing offline-availability icons (`✓` available offline vs. `☁` on-demand online) in `drawer_nav.ts`, because a remote `acquisition: "download"` work is both synced across devices and available offline (`✓`).

## Concrete Scope

### 1. Server Storage & Migration (`internal/store/sqlite/`)

* **Migration v4 (`migrations.go`):** Add `user_library_works` table:
  * Columns:
    * `user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE`
    * `plugin_id TEXT NOT NULL`
    * `work_id TEXT NOT NULL`
    * `payload_json TEXT NOT NULL`
    * `revision INTEGER NOT NULL`
    * `deleted_at TEXT`
    * `updated_at TEXT NOT NULL`
  * Primary key: `PRIMARY KEY(user_id, plugin_id, work_id)`.
  * Index: `idx_user_library_works_user_deleted_updated ON user_library_works(user_id, deleted_at, updated_at)`.
* Add store interface methods (`ListUserLibraryWorks`, `GetUserLibraryWork`, `PutUserLibraryWork`, `DeleteUserLibraryWork`, `PruneExpiredLibraryThreads`) in `internal/store/` and SQLite implementation in `internal/store/sqlite/`, matching the `PutThread` / `DeleteThread` transaction patterns.
* **Quotas & pruning (`internal/config/`):** Define per-user caps analogous to threads:
  * `MaxActiveLibraryWorksPerUser` (active `deleted_at IS NULL` rows)
  * `MaxTotalLibraryWorkRowsPerUser` (with oldest-tombstone pruning when exceeded)
  * `MaxLibraryWorkBodyBytes` (request payload cap)
* **7-day thread cleanup sweep:** Extend the existing retention cleanup pattern (`DELETE ... WHERE deleted_at IS NOT NULL AND deleted_at <= ?` in `internal/store/sqlite/sync.go`) to soft-delete `listening_threads` whose owning `user_library_works` row has been tombstoned for ≥ 7 days (matching `(user_id, plugin_id, work_id)` against `listening_threads.payload_json` via `json_extract`, or optional nullable indexed columns settled during Go implementation).
* Account deletion cascades automatically via `REFERENCES users(user_id) ON DELETE CASCADE`.

### 2. Server HTTP API (`internal/httpapi/`)

Register under `/api/sync/library` in `internal/httpapi/server.go`, using `requireSyncAuth`, `auth.CheckCSRF`, rate limiting, and `decodeJSONBody`:

* `GET /api/sync/library` — returns **both** active rows and non-expired tombstones (`{ works: [{ pluginId, workId, revision, deleted, updatedAt, payload }] }`) so clients can distinguish actively tombstoned works from works merely absent locally.
* `PUT /api/sync/library?pluginId=...&workId=...` — requires auth, CSRF, and `If-Match: "rev-<N>"` (`0` for create; current revision for update/re-add).
  * Validates non-empty, bounded `pluginId` and `workId` and requires `payload` to be a JSON object within `MaxLibraryWorkBodyBytes`.
  * Clears `deleted_at` on re-add and increments `revision`.
  * Returns `200 OK` with `ETag: "rev-<N>"` and updated DTO, or `412 Precondition Failed` with `ETag` and server DTO (including `deleted` state) on revision mismatch.
* `DELETE /api/sync/library?pluginId=...&workId=...` — requires auth, CSRF, and optional `If-Match: "rev-<N>"` (matching `handleDeleteThread`).
  * Sets `deleted_at`, clears `payload_json` to `'{}'`, and increments `revision` (or returns `412 Precondition Failed` if `If-Match` does not match).
  * Idempotent `204 No Content` when already absent/tombstoned.

### 3. Client Types, IDB, Outbox & Sync (`web/src/core/`, `web/src/adapters/`, `web/src/ui/`)

* **`web/src/core/types.ts`:**
  * Track sync metadata (`lastSyncedRevision`, `syncedOwnerUserId`) for remote Library entries — either as fields on `LibraryWorkRecord` or a companion `library_work_sync` store in **IDB v3** — so clients can send `If-Match: "rev-<N>"`, handle foreign-account sign-in, and distinguish anonymous local remote works from server-deleted works.
  * Extend `SyncOutboxOp` with:
    * `put_library_work` (`pluginId`, `workId`, `expectedRevision`, `payload`)
    * `delete_library_work` (`pluginId`, `workId`, `expectedRevision?`)
* **`web/src/core/sync_diff.ts`:**
  * Add pure `reconcileFullLibraryList(...)` and `resolveLibrary412Conflict(...)` helpers (matching `reconcileFullThreadList` / `resolveThread412Conflict`), returning:
    * local upserts & deletes
    * works to bootstrap-upload on first sign-in
    * `tombstonedWorkKeys` (`Set<string>` of actively deleted `(pluginId, workId)` pairs for thread hiding)
* **`web/src/adapters/http_client.ts`:**
  * Add `listRemoteLibraryWorks()`, `putRemoteLibraryWork(pluginId, workId, expectedRevision, payload)`, and `deleteRemoteLibraryWork(pluginId, workId, expectedRevision?)` using `URLSearchParams` for `pluginId` and `workId`, CSRF headers, and `If-Match` headers.
* **`web/src/ui/app.ts`:**
  * **Exhaustive outbox dispatch:** Replace the catch-all `else` branch in `flushOutbox()` (which currently assumes every remaining op is `put_thread`) with exhaustive `op.kind` handling.
  * **Reconciliation in `syncNow()`:** Fetch `GET /api/sync/library` alongside settings and threads; reconcile via `sync_diff.ts` while respecting pending `delete_library_work` outbox ops; store `tombstonedWorkKeys` in memory/IDB for the Threads modal; enqueue existing anonymous `origin === "remote"` works on first sign-in.
  * **Avoid redundant `PUT`s during hydration:** Enqueue `put_library_work` when the user explicitly adds a remote work from Sources (or updates its metadata), **not** when `hydrateThreadWork` calls `addOnDemandWork` merely to fetch a missing outline for an already-synced work.
  * **Incoming remote delete:** Call `idb.deleteWork(pluginId, workId)` locally (removing cached outline/content and local-only threads, leaving synced threads intact for tombstone-driven hiding). If the deleted work was active, stop playback and fall back cleanly to the Welcome screen (or another visible thread).
  * **Fix `planActiveThreadHydration`:** Change `needOutline: isWorkOutline && !libraryWork` to check whether local `catalog_nodes` actually contains nodes for `(pluginId, workId)` — otherwise metadata-only `on-demand` works synced to Device B skip outline fetching and lack navigation.

### 4. UI Messaging, Hydration & Thread Visibility (`web/src/ui/`, `en` + `es`)

* **Library cards (`web/src/ui/drawer_nav.ts`):**
  * **Sync-scope vs. offline-availability:** Keep `✓` / `☁` strictly for offline availability, and add a separate sync-scope label (**Synced** / **Sincronizado** vs. **This device only** / **Solo en este dispositivo**).
  * **Helper note:** Briefly explain in Library that synced works share metadata across signed-in devices (content downloads as needed) and locally imported works stay only on this device.
  * **Unhydrated synced works:** Replace `0 section(s)` with clear status copy (e.g., `"Not downloaded on this device yet"`). Render **Open** even when `w.firstUnit` is null (as long as the plugin is ready and online), fetching the outline (`addOnDemandWork`) or remote download (`downloadWorkById`) and opening the work just as if added from Sources. Show a disabled / unavailable message when offline or when the plugin is unavailable/ungranted (while keeping **Remove** available).
  * **Inline two-step delete confirmation:** Replace immediate `onDeleteWork(...)` with an inline confirmation state inside the Library card showing warning copy plus **Cancel** and **Remove** buttons:
    * *Synced work (signed in, online):* Removes from Library on **all signed-in devices** and clears its cached copy here; threads are hidden and cleaned up after 7 days unless re-added (intentionally reversible if double-tapped by mistake).
    * *Synced work (signed in, offline):* Removes here immediately and syncs deletion to other devices next time you're online; same 7-day recovery window applies.
    * *Local work:* Stored only on this device; removing it affects only this device.
* **Threads modal (`web/src/ui/threads_modal.ts`):**
  * Keep existing `downloadWorkAction` behavior for remote threads whose work is absent locally **and not tombstoned**.
  * Hide remote threads whose `(pluginId, workId)` is in `tombstonedWorkKeys`.
  * When hidden tombstoned-work threads exist, show a **`Show <n> inactive thread(s)`** toggle (`en` / `es`). When expanded, list them in a separate section noting their work was removed from Library (and will be cleaned up after 7 days unless re-added), each with an explicit **Delete** action (enqueuing `delete_thread` to free `maxActiveThreads` quota immediately).

### 5. Documentation

* **`docs/user/guide.md`** (compiled into in-app help):
  * Document what syncs across devices (**Settings**, **Threads**, and **Synced Library works** metadata).
  * State clearly that deleting a synced Library work deletes it from **all signed-in devices**, hides its threads, and permanently cleans them up after **7 days** unless re-added (or deleted sooner via **Show inactive threads**).
  * State clearly that **locally imported works** (`.epub`, `.txt`, etc.) are **not** synced and stay only on the device where they were imported.
* **`docs/plans/client-ui-and-state.md`** & **`docs/plans/core-api-and-cli.md`:** Update sync scope, IDB schema, and API endpoint tables once implemented.

## Testing & Verification Plan

* **Go tests (`internal/store/sqlite`, `internal/httpapi`):**
  * Migration v4 schema creation and upgrade from v3.
  * Query-param addressing with slashes/special characters in `workId`.
  * CRUD, required `If-Match` on `PUT`, optional `If-Match` on `DELETE`, `412 Precondition Failed` on stale delete/update, idempotent delete/tombstone, re-add clearing tombstone, quota/body-size enforcement, oldest-tombstone pruning, auth/CSRF rejection, user isolation, and `ON DELETE CASCADE` on user deletion.
  * `GET /api/sync/library` returns both active entries and non-expired tombstones (`deleted: true`).
  * 7-day cleanup sweep soft-deletes threads for tombstoned works while leaving active-work threads and < 7-day tombstoned-work threads untouched.
* **Web unit tests (`web/test/`):**
  * `sync_diff.ts`: fresh second device receives remote works; existing anonymous remote works upload on first sign-in; foreign-account sign-in isolation; pending `delete_library_work` prevents resurrection; `412` stale-delete conflict handling; `tombstonedWorkKeys` populated only from `deleted: true` entries; `origin === "local"` never enqueues outbox ops.
  * `planActiveThreadHydration`: `needOutline` is `true` when `libraryWork` exists for an `on-demand` work with empty `catalog_nodes`.
  * `flushOutbox`: exhaustive dispatch handles `put_library_work`, `delete_library_work`, `put_thread`, `delete_thread`, and `put_settings`.
  * UI tests (`en` and `es`): separate sync-scope label vs. `✓`/`☁` offline icon; unhydrated synced card status + **Open** flow (ready/online vs. offline vs. unavailable plugin); inline two-step delete confirm copy for synced (online/offline) and local works; Threads modal hides only tombstoned-work threads, preserves `downloadWorkAction` for non-tombstoned missing works, and toggles **`Show <n> inactive thread(s)`** with explicit **Delete**.
* **Integration / E2E test:** Two-browser-context (or reset-IDB) test verifying adding a remote work on Device A appears in Device B's Library after sign-in/sync, opening it on Device B hydrates outline/content lazily, deleting it on Device B removes it on Device A and hides its thread on next sync (recoverable via re-add), while leaving a local import untouched.
* **Required checks:**
  ```sh
  make hygiene && make lint && make test && make build
  ```

## Edge Cases, Risks & Follow-Ups

* **Re-adding after delete:** `PUT` clears `deleted_at` and increments `revision`, preventing stale tombstones from immediately re-deleting a newly re-added work and restoring any hidden threads within the 7-day window.
* **Stale offline client deleting a work re-added elsewhere:** Optional `If-Match: "rev-<N>"` on `DELETE` triggers `412` so a stale queued delete does not silently wipe a work re-added on another device.
* **Deleted active work on another device:** Incoming delete resets active state cleanly to Welcome / another visible thread rather than crashing or auto-re-downloading.
* **Anonymous / signed-out usage:** Zero change to offline/anonymous behavior; Library remains purely local with no outbox ops queued.
* **Out of scope (tracked separately):** Existing `flushOutbox()` stalling behind a `422 QuotaExceeded` error on `put_thread` is already filed as a separate issue and is not bundled into this plan.
