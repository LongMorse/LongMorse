# Plan: Sync "Cloud" Library Works Across Signed-In Devices (Issue #56)

## Status

Draft — awaiting review.

## Context & Goal

Today `LongMorse` syncs only `user_settings` and `listening_threads`. `library_works` lives strictly in each browser's IndexedDB, so signing into the same account on a second device (e.g., Mac Safari after adding books on iPhone) leaves **Library** empty even after syncing.

This plan adds cross-device sync for **remote plugin ("Cloud") Library works** (`origin === "remote"`). Locally imported files (`origin === "local"`, e.g., `.epub` / `.txt` uploads) remain **device-local** and are never uploaded or synced.

## Agreed Design Decisions

1. **Sync scope (metadata only, remote works only):**
   * Sync only works with `origin === "remote"` (`pluginId`, `workId`, `workRef`, `workTitle`, `acquisition`, optional `canonicalWorkId`, `editionLabel`, `language`, `topBarNavDepth`, `outlineSchemaVersion`, `addedAt`).
   * Never upload or store book/chapter content blobs on the server.
   * Locally imported works (`origin === "local"`) stay strictly in the importing device's IndexedDB.

2. **Delete semantics (all signed-in devices):**
   * Deleting a **Cloud / synced** work from Library removes it from the server and deletes it from **all signed-in devices** on their next sync (also removing any cached outline/content locally on each device).
   * Deleting a **local** work removes it only from the current device (existing behavior).
   * The UI must clearly state this difference **before** deletion and distinguish Cloud vs. Local works in Library.

3. **Hydration on a new device:**
   * Syncing adds the remote work metadata into `library_works` immediately so it appears in **Library** right after sign-in / sync.
   * Actual outline and unit content are fetched lazily on demand when the user opens the work (or clicks download/refresh), rather than eagerly downloading every book during `syncNow()`.
   * If a synced work references a plugin that is unavailable or not granted on the current device, keep the entry visible in Library (marked unavailable / disabled) rather than silently dropping or deleting it from the server.

4. **Conflict & offline handling:**
   * Use a lightweight `updated_at` / tombstone (`deleted_at` or `DELETE` + revision) model aligned with `listening_threads` so offline adds and offline deletes converge cleanly across devices without resurrecting deleted works.
   * Re-adding a previously deleted work clears the tombstone and creates/updates the active entry.

## Concrete Scope

### 1. Server Storage & Migration (`internal/store/sqlite/`)

* **Migration v4 (`migrations.go`):** Add `user_library_works` table:
  * Primary key: `(user_id, plugin_id, work_id)`.
  * Columns: `work_ref`, `work_title`, `acquisition`, `canonical_work_id`, `edition_label`, `language`, `top_bar_nav_depth`, `outline_schema_version`, `added_at`, `updated_at`, `deleted_at` (nullable tombstone), `revision` (integer).
  * `FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE`.
* Add store interface methods (`ListUserLibraryWorks`, `UpsertUserLibraryWork`, `DeleteUserLibraryWork`) in `internal/store/` and SQLite implementation in `internal/store/sqlite/`.
* Ensure account deletion / user cleanup cascades via `ON DELETE CASCADE`.

### 2. Server HTTP API (`internal/httpapi/`)

* `GET /api/me/library` — list non-deleted `user_library_works` for the authenticated user (plus optional tombstones / `since` or full snapshot matching `GET /api/me/threads`).
* `PUT /api/me/library/{pluginId}/{workId}` — upsert metadata for a remote work (authenticated + CSRF; reject empty/invalid IDs or oversized fields; validate `pluginId` length/format).
* `DELETE /api/me/library/{pluginId}/{workId}` — mark tombstone / delete the synced work (authenticated + CSRF; idempotent `204` / `200`).
* Apply existing auth, CSRF, rate-limit, and body-size middleware.

### 3. Client Types, Outbox & Sync (`web/src/core/`, `web/src/adapters/`, `web/src/ui/`)

* **`web/src/core/types.ts`:** Extend `SyncOutboxOp` with:
  * `put_library_work` (`pluginId`, `workId`, payload metadata)
  * `delete_library_work` (`pluginId`, `workId`)
* **`web/src/adapters/http_client.ts`:** Add `listRemoteLibraryWorks()`, `putRemoteLibraryWork(...)`, and `deleteRemoteLibraryWork(...)` with CSRF headers and error handling matching thread endpoints.
* **`web/src/ui/app.ts`:**
  * In `syncNow()`: fetch `GET /api/me/library` alongside settings and threads; reconcile remote vs. local `origin === "remote"` `libraryWorks` (respecting pending outbox deletes so deleted works are not resurrected); enqueue existing local `origin === "remote"` works on first sign-in / bootstrap.
  * When adding a remote work from Sources (`addOnDemandWork` / remote download commit): enqueue `put_library_work` when signed in.
  * When removing a remote work from Library: enqueue `delete_library_work` when signed in.
  * Do **not** enqueue outbox ops for `origin === "local"` works.
  * When a remote delete arrives during `syncNow()`, call `idb.deleteWork(pluginId, workId)` locally and refresh Library / active thread (returning to Welcome screen if the deleted work was active, matching existing local-delete behavior).

### 4. UI Messaging & Labels (`web/src/ui/`, `en` + `es`)

* **Library list badges / labels:**
  * Visually label each entry as **Synced** / **Cloud** (remote plugin works when account sync is available) vs. **Local only** (locally imported `.epub`/`.txt` files).
  * Show a brief helper note in the Library view explaining that Cloud works sync across signed-in devices (metadata only; content downloads as needed) and locally imported works stay only on this device.
* **Remove / delete confirmation:**
  * **Cloud work (signed in):** Explicit confirmation copy stating that removing this work deletes it from **your Library on all signed-in devices** (and clears its cached copy here).
  * **Cloud work (signed out / offline):** Clarify that the deletion removes it here immediately and will sync to other devices the next time you sign in and sync (when signed in offline).
  * **Local work:** Explicit copy stating that it is stored only on this device and removing it affects only this device.
* **Plugin-unavailable state:** If a synced Cloud work belongs to a plugin not available/granted on this device, show it as unavailable with the option to remove it from the account Library.
* Provide matching strings in both **English (`en`)** and **Spanish (`es`)**.

### 5. Documentation

* **`docs/user/guide.md`** (compiled into in-app help):
  * Document what syncs across devices (**Settings**, **Threads**, and **Cloud Library works** metadata).
  * State clearly that deleting a Cloud Library work deletes it from **all signed-in devices**.
  * State clearly that **locally imported works** (`.epub`, `.txt`, etc.) are **not** synced and stay only on the device where they were imported.
* **`docs/plans/client-ui-and-state.md`** & **`docs/plans/core-api-and-cli.md`:** Update sync scope and API endpoint tables once implemented.

## Testing & Verification Plan

* **Go tests (`internal/store/sqlite`, `internal/httpapi`):**
  * Migration v4 schema creation and upgrade from v3.
  * CRUD, idempotent delete/tombstone, re-add clearing tombstone, auth/CSRF rejection, user isolation, and `ON DELETE CASCADE` on user deletion.
* **Web unit tests (`web/test/`):**
  * Sync reconciliation: fresh second device receives remote works; existing local remote works upload on first sign-in; pending `delete_library_work` prevents resurrection; incoming remote delete removes local work/outline/cached docs; local-only works (`origin === "local"`) never enqueue outbox ops.
  * UI tests (`en` and `es`): Cloud vs. Local badge/note rendering, delete confirmation wording for Cloud (signed in / offline) vs. Local works, and unavailable-plugin display.
* **Integration / E2E test:** Two-browser-context (or reset-IDB) test verifying adding a remote work on Device A appears in Device B's Library after sign-in/sync, and deleting it on Device B removes it on Device A on next sync while leaving a local import untouched.
* **Required checks:**
  ```sh
  make hygiene && make lint && make test && make build
  ```

## Edge Cases & Risks

* **Re-adding after delete:** Clearing the tombstone on `PUT` prevents stale tombstones from immediately re-deleting a newly re-added work.
* **Stale offline client deleting a work re-added elsewhere:** Revision / timestamp comparison prevents an old queued delete from clobbering a newer add (or documents explicit last-write-wins behavior).
* **Deleted active work on another device:** Incoming delete resets active state cleanly to Welcome / another available thread rather than crashing or auto-re-downloading.
* **Downloaded (`acquisition: "download"`) vs. on-demand remote works:** Syncing metadata alone restores the Library entry on Device B; Device B downloads the content on demand when opened (or shows a download action if offline).
* **Anonymous / signed-out usage:** Zero change to offline/anonymous behavior; Library remains purely local with no outbox ops queued.
