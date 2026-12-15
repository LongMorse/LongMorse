# Plan: Client Core UI Shape, Settings Buckets & IndexedDB Layout

*   **Status:** Proposed
*   **Date:** 2026-12-11
*   **Related Design Doc:** [LongMorse Technical Design Document](../designs/longmorse.md)
*   **Plugin Contract:** [Four-Part Plugin Contract](../designs/plugin-contract.md)
*   **Core API Contract:** [Core HTTP API, Store & CLI Plan](./core-api-and-cli.md)
*   **CW Engine & Porting Spec:** [CW Engine Generalization & Predecessor Porting Plan](./cw-engine-and-porting.md)

--------------------------------------------------------------------------------

## Purpose

This plan captures the concrete `client core` UI structure, responsive CSS breakpoints, three-bucket preference inventory, three-way sync conflict rules, Thread Management UI, single-profile IndexedDB stores, and local file import behavior so `longmorse.md` stays at architectural altitude.

--------------------------------------------------------------------------------

## 1. Three-Bucket Settings & Listening Threads Inventory

Every user preference and reading state item lives in strictly one scope:

*   **Canonical TypeScript constants (`web/src/core/constants.ts`):** `MAX_DOCUMENT_JSON_BYTES = 1024 * 1024`, `MAX_ARCHIVE_COMPRESSED_BYTES = 50 * 1024 * 1024`, `MAX_ARCHIVE_UNCOMPRESSED_BYTES = 150 * 1024 * 1024`, `MAX_ARCHIVE_ENTRIES = 2000`, `THREAD_SEARCH_MIN_COUNT = 7`, `MAX_STALE_BUNDLE_RETRIES = 1`, `CARRYOVER_CONTEXT_LINES = 3`.

### A. `device_settings` (Local IndexedDB Only — Never Synced)
*   `audioBackend`: `"wav-audio" | "web-audio"` — defaulted via `detectDefaultAudioBackend(navigator.userAgent)` (`isFirefox && isMobile ? "wav-audio" : "web-audio"`), matching the predecessor CW web player ([CW Engine & Porting Plan](./cw-engine-and-porting.md)).
*   `volume`: output volume multiplier for this device (default `0.8`).
*   `theme`: `"system" | "dark" | "light"` (defaults to `"system"`, honoring OS `prefers-color-scheme`; user docs note dark mode can reduce OLED power draw).
*   `fontFamily`, `fontSizePx`: typography sizing suited to this device's screen and low-vision needs (defaults `"system-ui, sans-serif"`, `20`).
*   `wakeLockEnabled`: Screen Wake Lock toggle (default `true`).
*   `activeThreadId`: UUID of the listening thread currently open on this device (default `null`), allowing a phone and desktop to listen to different threads simultaneously.
*   `pluginCredentials`: `Record<string, { scheme: "basic"; username: string; password?: string }>` (default `{}`) — optional device-local Source credentials for plugins declaring `manifest.clientAuth`, never synced to `server core`, never included in URL query parameters or diagnostics exports, individually clearable in **Settings → Source**, and wiped by **Reset all local data**.

### B. `synced_settings` (`GET/PUT /api/sync/settings`, Single Latest-Wins Blob)
*   **Sidetone & structural CW markers:** `pitchHz` (`600`), `toneShape` (`"sine" | "warm" | "rich"`, default `"sine"`), `toneRampMs` (`5`), `paragraphSeparator` (`"=="`, supporting `1`–`8` units up to `32` chars including compositional `<...>` prosigns of `2`–`8` chars and `~` 7-dit pauses), `poetryLineSeparator` (`"<AA>"` default, `0`–`8` units up to `32` chars).
*   **CW abbreviations:** `cwAbbreviationsShowInTranscript` (`true`), `cwAbbreviationsByLanguage` (per-language enabled toggle and disabled abbreviation IDs, default `{}`).
*   **Global Source presentation settings:** `pluginSettings[pluginId]` (`{}`) fields declaring `"scope": "global"` in `settingsSchema` (applied at render/timeline-compile time without altering stored IndexedDB documents).

### C. `listening_thread` (`GET/PUT/DELETE /api/sync/threads`, Revision ETag Sync)
*   **Payload & tombstone limits:** `<=16 KB` per-thread JSON payload cap enforced on `server core`; `DELETE /api/sync/threads/{id}` clears `payload_json` to `"{}"`; tombstones older than a named retention constant (starting at **`180 days`**) are swept by `server core`'s 5-minute maintenance ticker. On a full thread-list sync (`GET /api/sync/threads`), any previously synced remote thread (`syncedOwnerUserId == currentUser` with `lastSyncedRevision > 0`) absent from the server list is treated as server-deleted (deleted locally if unmodified, or preserved as a local-only offline copy if the device has unsynced local changes). Threads on **`origin: "local"` works remain strictly local-only** (labeled `Local`, never synced to `/api/sync/threads`).
*   **Identity, Work grouping, `workRef`/`pluginRef` provenance & uncached remote hydration:**
    *   Fields: `id` (UUID), `name`, `pluginId`, `workId` (plugin-declared top-level reading Work identifier stored in `library_works`, falling back to the unit/Source for standalone local files), `workTitle`, optional `workRef?: string` (outline endpoint reference, defaulting to `workId`), `pluginRef` (unit content fetch reference), `unitId`, `tokenIndex`, and `lastUsedAt` (used strictly for UI recency sorting—never for sync conflict resolution).
    *   **`workRef` & `pluginRef` provenance:** On Added `libraryEntry: true` Works, `workRef` is that node's `BrowseNode.id` (defaulting to `workId`). For remote `acquisition: "download"` multi-unit archives, `pluginRef` is the archive's `BrowseNode.id` (copied onto every `listening_thread` in that Work); for `on-demand` multi-unit Works or direct-JSON units, `pluginRef` comes from `CatalogTreeNode.pluginRef` (or `BrowseNode.id` / `unitId`); for local imports (`origin: "local"`), `pluginRef` is `""`.
    *   **Uncached remote synced-thread hydration (Device 2 or post-Clear remote content):** When a synced remote thread's `(pluginId, unitId)` is not cached in `documents`, Thread Management checks `plugin_metadata[pluginId]`. If offline, unauthorized, or `status !== "ready"`, it renders **"Source unavailable"** non-destructively; otherwise it offers **"Add `<workTitle>`"** (or lazy open on tap):
        *   When `plugin_metadata[pluginId].capabilities.workOutline === true`, fetch `GET /plugins/{pluginId}/api/outline/{thread.workRef || thread.workId}` (`?<contentParams>`, `X-LongMorse-Language: <uiLocale>`) to populate `library_works` + `catalog_nodes`, resolve `resolvedPluginRef` from the matching outline `CatalogTreeNode`, and fetch `GET /plugins/{pluginId}/api/content/{resolvedPluginRef || thread.pluginRef || thread.unitId}`.
        *   For eager plugins (`!capabilities.workOutline`), fetch `GET /plugins/{pluginId}/api/content/{thread.pluginRef || thread.unitId}` and record `library_works` + `catalog_nodes` + `documents`. Direct `application/vnd.longmorse.doc+json` responses persist straight to IDB; binary stream/archive responses pass through `parseStream` -> `import_staging` -> atomic commit, opening `(pluginId, unitId)` at `tokenIndex` (or opening the Work's location picker if `unitId` no longer exists).
        *   Opening a drill-down `/v1/browse` or `/v1/search` unit directly whose `libraryEntry: false, acquisition: "on-demand"` also auto-Adds its parent Work via `GET /plugins/{pluginId}/api/outline/{node.workRef || node.workId}` before fetching the unit.
*   **Non-mutating UI language & CW abbreviation language:** Switching Works or Editions **never mutates UI language**; `X-LongMorse-Language` continues carrying the UI locale for localized Source labels, while Sources list works across all languages and CW abbreviations source their language from the loaded `LongMorseDocument.language` (falling back to thread/default language).
*   **Per-thread CW speed & pacing:** `wpm` (`20`), `trainingSpaceEnabled` (`false`), `effectiveWpm` (`15`), `additionalWordSpaceMs` (`0`).
*   **Per-thread reveal & auto-advance:** `exposeWordBeforePlaying` (`false`), `wordExposeDelayMs` (`150`), `wordExposeLeadMs` (`0`), `autoAdvance` (`true`), `autoAdvanceMaxUnits` (`1`). Automatic `autoAdvance` stops at active parent `group` boundaries as well as before `"backmatter"`, while explicit controls flow across sibling groups inside `workId` and never cross between separate Library Works.
*   **Thread Source settings, Edition switching & variant updates:** Flat `listening_thread.pluginSettings[key]` map holding fields declaring `"scope": "thread"` in `settingsSchema` for that thread's `pluginId` (whereas `synced_settings.pluginSettings[pluginId][key]` is keyed by `pluginId`). Cross-plugin Edition switches reset `thread.pluginSettings` to target plugin defaults. Within-plugin content-variant switches keep previously cached `documents` intact under the old `unitId` and load the matching unit under the new variant at `tokenIndex = 0` (opening the Source picker if no equivalent unit exists).
*   *Creation behavior:* Creating a new thread (`+ New thread` / `+ Create`) starts from the active position and clones all thread-scoped preferences above.
*   *Three-way `412 Precondition Failed` diff-before-fork & local-only offline copies:*
    *   In IndexedDB, each synced thread stores `(currentThread, lastSyncedRevision, lastSyncedSnapshot)` and `syncedOwnerUserId` (`null` when created anonymously, or the owning `user_id` when synced).
    *   Define **reading position** strictly as `(pluginId, pluginRef, unitId, tokenIndex)`.
    *   On HTTP `412`, `client core` consumes `serverThread` directly from the `412` JSON response body (falling back to `GET /api/sync/threads/{id}` only if absent) and compares `local` and `server` against `base = lastSyncedSnapshot`:
        0.  **Server deleted (`serverThread.deleted === true`):** Consistent with full-list tombstone reconciliation—if `local == base` (no unsynced local edits), delete the local thread; if `local != base` (unsynced local edits), detach it from the server (`syncedOwnerUserId = null`, `lastSyncedRevision = 0`) and retain it as a **local-only** conflict copy (`"<BaseName> (offline copy)"`) offering **"Save as separate synced thread"** and **"Delete"**.
        1.  **Identical (`local == server`, dropped-ACK retry):** Adopt `server.revision` and `lastSyncedSnapshot = server` with zero fork.
        2.  **Both moved reading position to different targets (`localPos != basePos` AND `serverPos != basePos` AND `localPos != serverPos`):** Reading positions genuinely diverged -> keep `server` under the original thread ID and create a **local-only** conflict copy (never auto-synced to `server core`) linked via `conflictOfThreadId`, stripping any prior trailing ` (offline copy)` / ` (offline copy N)` suffix before assigning the lowest unused name (`"<BaseName> (offline copy)"`, `"<BaseName> (offline copy 2)"`).
        3.  **At most one device moved reading position:** Keep whichever reading position moved, merge each preference field relative to `base` (local wins if both edited the exact same preference key), and `PUT` the merged result against `server.revision` without forking.
    *   **Offline copy resolution actions:** The UI renders each local-only conflict copy directly under its parent synced thread with:
        *   **"Use this position (replace synced)"**: pushes this copy's state into the parent synced thread and deletes the local offline copy.
        *   **"Delete"**: discards the local offline copy.
        *   *(Optional secondary action: "Save as separate synced thread" if the user intentionally wants to keep both.)*

--------------------------------------------------------------------------------

## 2. Thread Limits & Thread Management UI

*   **No artificial low thread cap:** Drop tight arbitrary limits (such as 50 threads). On the server, enforce a configurable anti-abuse cap (default **`1,000` active threads/user** plus `2,000` total-row cap including tombstones); the client imposes no tight low limit across an unbounded library of books.
*   **Threads Modal Layout (`#bottom-controls` bookmark button):**
    1.  **Unresolved conflict banner (top, conditional):** If offline conflict copies exist in *other* Works, display a compact top notice/filter button (for example, `"2 offline conflicts"`) so they are immediately findable.
    2.  **Pinned current Work section (`"Current: <workTitle>"`):** Lists all threads belonging to the active Work (`workId`), highlighting the active thread, with nested offline conflict copies beneath their parent thread and a 1-tap **"+ New thread"** / **"+ Create"** action starting at the current playback position. (Never expose computer-science `"Fork"` jargon in UI copy.)
    3.  **Instant `<input type="search">` filter (shown when total threads >= `THREAD_SEARCH_MIN_COUNT` (`7`)):** Client-side filtering across thread name, `workTitle`, and Source name with zero network calls.
    4.  **"Other" grouped by `workId` (`workTitle`) and sorted by `lastUsedAt` descending:**
        *   If another Work has **1 thread**, render a compact direct row (`<workTitle> — Thread Name · Unit`) switching straight to that thread on tap.
        *   If another Work has **2+ threads**, wrap them inside an accessible native HTML `<details>` / `<summary>` collapsible group (`<workTitle> · Source (N threads)`) so users never scroll through an unbounded flat list.

--------------------------------------------------------------------------------

## 3. Single-Profile IndexedDB Stores & Offline Transitions

One browser profile represents one local device user (people sharing physical hardware isolate via OS/browser profiles). There is **no** hidden per-`user_id` IndexedDB partitioning that could trap storage behind another login.

### IndexedDB Database Schema (`longmorse`, Version `1`, Pre-Consumer Schema)

*(IndexedDB stays at **Version `1`** during pre-consumer development; run **Reset all local data** or clear site storage before testing updated schemas.)*

| Store Name | `keyPath` | Indexes | Purpose |
| :--- | :--- | :--- | :--- |
| `library_works` | `["pluginId", "workId"]` | `by_canonical` (`"canonicalWorkId"`), `by_origin` (`"origin"`) | Top-level Added Works (`workTitle`, `workRef`, `origin`, `acquisition`, `canonicalWorkId?`, `editionLabel?`, `topBarNavDepth`, `language?`, `addedAt`) driving Library list, outline caching, and Core Edition Switcher |
| `catalog_nodes` | `["pluginId", "nodeId"]` | `by_work` (`["pluginId", "workId"]`), `by_origin` (`"origin"`) | Flattened outline tree of Work groups and playable unit stubs (`origin: "local" \| "remote"`, `parentId`, `pluginRef`, `canonicalUnitKey?`, `byteSizeEstimate`); `client core` defensively namespaces stored `nodeId` as `<workId>::<nodeId>` and matching non-null `parentId` as `<workId>::<parentId>` alongside plugin-wide uniqueness so editions never collide |
| `documents` | `["pluginId", "parserVersion", "unitId"]` | `by_work` (`["pluginId", "workId"]`), `by_origin` (`"origin"`) | Committed (`ready: true`) gzipped `LongMorseDocument` units (`<=1 MB` JSON uncompressed) stored as `Uint8Array` via native `CompressionStream('gzip')` |
| `import_staging` | `["importId", "unitId"]` | `by_import` (`"importId"`) | In-flight gzipped `LongMorseDocument` units while parsing; promoted into `documents` + `catalog_nodes` atomically on `parseComplete` so failed re-imports never overwrite cached books |
| `plugin_metadata` | `"pluginId"` | — | Last-known authorized `allowedPlugins` descriptors from `/api/me/bootstrap`; when `status !== "ready"`, `client core` merges `status` into the existing record while preserving cached `displayName`, `capabilities`, `settingsSchema`, and `clientPlugin` (using fallback `displayName: id` only if no prior record exists) |
| `threads` | `"id"` | `by_work` (`["pluginId", "workId"]`), `by_owner` (`"syncedOwnerUserId"`) | `listening_thread` records + `(lastSyncedRevision, lastSyncedSnapshot, syncedOwnerUserId, conflictOfThreadId)` |
| `device_settings` | `"key"` | — | Keys `"current"` (`device_settings` fields) and `"sessionMeta"` (`{ lastSignedInUser }`) |
| `synced_settings` | `"key"` | — | Key `"current"` holding `{ settings, lastSyncedRevision, dirty }` |
| `sync_outbox` | `"opKey"` | `by_queued` (`"queuedAt"`) | Coalesced pending mutations keyed by `"settings"` or `"thread:<threadId>"` (`kind: "put_settings" \| "put_thread" \| "delete_thread"`, overwriting older pending writes for the same `opKey`) |

*   **Audio, Cache API (`longmorse-workers` & `longmorse-shell-v1`) & Quota Safeguards:**
    *   `wav-audio` renders `<=60s` initial / `<=300s` background WAV chunks and revokes finished Blob URLs inside the proven **`<=64 MB`** RAM window ([CW Engine & Porting Plan](./cw-engine-and-porting.md)).
    *   On mid-import `QuotaExceededError`, immediately send `cancelImport`, delete `import_staging` rows for `importId` (preserving committed `documents`), surface a direct link to Library/System cleanup, and request `navigator.storage.persist()` on first save.
    *   Ready plugins' `clientPlugin.assets` are eagerly pre-cached in `longmorse-workers` on bootstrap; when hashes change or `410 Gone` returns on a worker asset, `client core` terminates the worker, evicts superseded hashes, refreshes `/api/me/bootstrap` once, and retries at most `MAX_STALE_BUNDLE_RETRIES` (`1`) time automatically.
    *   `sw.js` caches core shell paths (`./`, `./index.html`, `./styles.css`, `./manifest.webmanifest`, `./icons/icon-192.png`, `./icons/icon-512.png`, `./icons/icon-maskable-512.png`, and compiled `./js/**/*.js` assets) in `longmorse-shell-v1`, bypasses `/auth/*`, `/api/*`, `/admin/*`, `/plugins/*/api/*`, `/plugins/*/auth/*`, `/healthz`, and rejects `response.redirected` or MIME-mismatched responses.
*   **Identity & offline transitions (`lastSignedInUser` & `syncedOwnerUserId`):**
    *   Signing in and syncing always persist `lastSignedInUser` and `syncedOwnerUserId = principal.userId` on synced threads immediately (never deferring `syncedOwnerUserId` assignment until explicit Sign Out), so account switches after expired sessions cannot leak User A's threads to User B. All mutating `fetch` routes carry the stateless custom CSRF header (`X-LongMorse-CSRF: 1`) paired with `SameSite=Lax` cookies and strict `Sec-Fetch-Site`/`Origin` checks (no stateful CSRF tokens that break after offline travel).
    *   Offline boots leave `lastSignedInUser` intact and boot immediately into full offline playback. Online requests show the non-blocking sign-in banner whenever **either** any authenticated route (`/api/sync/*`, non-public plugin) returns `401` (excluding `manifest.clientAuth` plugin `401` responses with `error.code` `"plugin_auth_required"` or `"plugin_auth_invalid"`, which prompt for device-local Source credentials without clearing `principal`) **or** an online `GET /api/me/bootstrap` returns `authenticated: false` while `lastSignedInUser !== null`.
    *   **Anonymous -> signed-in continuity (post-authentication sync bootstrap):** Already-downloaded books (`catalog_nodes`, `documents`) and `device_settings` stay in place, and threads on `origin: "local"` works stay strictly local-only. Executed in the post-authentication sync bootstrap (reused by local login, future OAuth, and open self-registration): if the server account has empty settings/threads (new user), upload local `synced_settings` and anonymous (`syncedOwnerUserId == null`) remote-work `threads`; if the server account already has synced state (returning user), pull server state while preserving locally modified anonymous threads (skipping untouched default starter threads).
    *   **Explicit Sign Out & account switching (`syncedOwnerUserId`):** Explicit Sign Out calls `POST /auth/logout`, clears `lastSignedInUser` and pending `sync_outbox`, and refreshes `plugin_metadata` back to anonymous/public Sources—leaving local books, `device_settings`, and User A's threads readable locally (already tagged `syncedOwnerUserId = userA`). If a *different* account (`userB`) later signs into the same browser profile, `client core` replaces User A's foreign-owned synced threads with User B's server threads and never uploads foreign-owned (`syncedOwnerUserId != null && syncedOwnerUserId != userB`) threads into User B's account. Zero third-party/tracking cookies or cookie-consent click-through banners are used.
*   **Crash-orphan cleanup:** `import_staging` rows left behind by a crashed tab are pruned at startup using `navigator.locks` keyed by `importId`.

### System Clear-Data Matrix (Explicit Confirmation Required)

| Action (`System` Tab) | Deletes | Preserves |
| :--- | :--- | :--- |
| **Clear remote content** | `library_works` (`origin === "remote"`), `documents` (`origin === "remote"`), `catalog_nodes` (`origin === "remote"`), remote `import_staging` | `threads` (remote synced threads surface **"Add `<workTitle>`"** / outline hydration), `origin === "local"` works, `device_settings`, `synced_settings`, `sync_outbox`, `plugin_metadata`, `longmorse-workers` |
| **Clear local imports** | `library_works` (`origin === "local"`), `documents` (`origin === "local"`), `catalog_nodes` (`origin === "local"`), local `import_staging`, `threads` referencing `origin === "local"` works | Remote Added works, synced threads, `device_settings`, `synced_settings`, `sync_outbox`, `plugin_metadata`, `longmorse-workers` |
| **Reset all local data** | All 9 IndexedDB object stores (`library_works`, `catalog_nodes`, `documents`, `import_staging`, `plugin_metadata`, `threads`, `device_settings`, `synced_settings`, `sync_outbox`) and `longmorse-workers` Cache API bucket | Server account data (`listening_threads` and `user_settings` stay on `server core`) |

*(Per-Work **Remove** in Library deletes that Work's rows across `library_works`, `catalog_nodes`, and `documents` cleanly while leaving synced `threads` intact for future re-Add hydration.)*

--------------------------------------------------------------------------------

## 4. UI Shell, Local File Importer & Responsive 5-Tab Settings Drawer

User-facing text consistently uses **"Source"** (never `"plugin"` jargon).

### Dynamic Local File Importer (`Sources -> Import Local File`)
*   Build accepted extensions dynamically from the union of `localExtensions` in cached `plugin_metadata`.
*   If zero available Sources advertise any `localExtensions`, hide/disable the importer with a short explanation. If an OS picker still submits an unsupported extension, show an accessible error (`"No available Source handles .<ext> files"`).
*   If exactly one Source claims the extension, dispatch directly to its worker; if multiple Sources claim the same extension, show a small accessible Source selector.

### Main Player Landmarks, Top-Bar Navigation & Edition Switching (`web/index.html`, `web/styles.css`)
*   **`#top-bar` (`topBarNavDepth: 0 | 1 | 2`):** Adapts cleanly using native accessible `<select>` controls with `flex-wrap: wrap` and `min-width: 0` so controls reflow cleanly at `320px` width and 200% zoom without overflow:
    *   `topBarNavDepth === 2`: `[☰] [Group ▾] [<] [Unit ▾] [>] [Settings]` (group and unit `<select>` controls separated cleanly alongside previous/next unit steppers `<` / `>`).
    *   `topBarNavDepth === 1`: `[☰] [<] [Unit ▾] [>] [Settings]`.
    *   `topBarNavDepth === 0`: `[☰] [Compact Title button opening location picker] [Settings]`.
    *   *Deterministic fallbacks when `topBarNavDepth` is omitted or tree depth differs:* default `0` for single-unit Works and `1` for flat multi-unit Works; collapse shallower trees to available levels; for trees deeper than 2 levels (`>= 3`), display the bottom 2 outline levels in `<select>` controls while keeping full-tree browsing in the location picker; `<` and `>` unit steppers remain visible at depths `1` and `2`.
*   **Unified "Add", status affordance & on-demand error rollback:** Sources label collection/work addition **"Add"** (replacing `"Download"`). Added Works show a light iconic offline vs. online-cached indicator with a descriptive `aria-label` (avoiding noisy badge copy). On-demand unit navigation fetches missing units on demand via `/plugins/{pluginId}/api/content/{pluginRef}`; on network/offline/`4xx`/`5xx` failure, `client core` leaves active playback and thread position untouched, reverts the `<select>` to the active selection, and displays `#error-banner`.
*   **Core Edition Switcher & Canonical Place Holding:** Whenever 2+ Works in `library_works` share `canonicalWorkId`, `client core` promotes an **Edition** `<select>` in `Settings → Source` and in the location picker listing only Added editions (`editionLabel || workTitle`). Aligned editions sharing `canonicalWorkId` also share listening threads (both when opening an edition from Library and when grouping threads in the Threads modal). Switching editions looks up the target Work's matching `canonicalUnitKey` (falling back to the target's first `"bodymatter"` unit—where omitted `CatalogTreeNode.role` defaults to `"bodymatter"`—with a non-destructive notice if missing), then walks **backward** through the source unit's inline structural location annotations (`"verse"`, `"marker"`, `"line"`, `"section"` — prioritizing structural markers over footnotes) at or before the current anchor token to find the first exact `(annotationType, label)` match in the target unit, falling back to `tokenIndex = 0` when none match (matching even when a presentation toggle sets `"whenFalse": "hide"`, because compiled tokens retain hidden annotation anchors). Cross-plugin Edition switches reset `thread.pluginSettings` to the target plugin's defaults; CW abbreviations source their language from the loaded `LongMorseDocument.language` without mutating UI locale.
*   **Viewport & Progress:** Non-`aria-live` live scrolling transcript (`#transcript-viewport`), dimmed carryover context, sentence/time progress bar.
*   **`#bottom-controls`:** Listening Threads bookmark button (sole entry to Threads), `<<` (unit start), `-1` (prev sentence), `Play/Pause`, `+1` (next sentence).

### `☰` Top-Level Navigation Drawer (Modal Dialog)
Reuses the same `role="dialog" aria-modal="true"` backdrop, `Escape` handling, and focus restoration as `#settings-drawer`:
1.  **Library:** On-device tree with `Local` / `Remote` tags and manual per-book / per-Source delete actions.
2.  **Sources:** Top-level list of remote Sources (showing `"temporarily unavailable"` when status != `"ready"`, never wiping cached books), a **Refresh** control sending `Cache-Control: no-cache` (also sent on initial browse after browser reload) to trigger plugin upstream revalidation, an inline notice/prompt at the top of the Source's browse panel when `manifest.clientAuth.optional === true` and no device credential is saved, plus **Import Local File**.
3.  **Account & Sync:** Sign in / sign out, password self-service, sync status (silent offline).
4.  **Admin:** *(Omitted in initial Phase 5 implementation; added alongside `/admin/` routes when implementing [Admin Web UI](../designs/admin-web-ui.md), rendered when `principal.role === "admin"`.)*
5.  **Help & About:** Offline user documentation compiled from `docs/user/guide*.md` + eagerly cached plugin `GET /v1/help` in collapsible mobile-first `<details>` sections (pre-open-registration gate per [In-App Help & Plugin Documentation](../designs/help-and-documentation.md)), WCAG bug-report instructions, MIT license.

### 5-Tab Responsive Settings Drawer
Uses pure CSS `<span class="drawer-tab-short">` / `<span class="drawer-tab-long">` labels (`display: none` toggling so screen readers read only the active label), `overflow: hidden; text-overflow: ellipsis;` truncation safety, `@media (min-width: 640px)` widening `#settings-drawer` (`min(100vw, 560px)`) with `flex: 1 1 auto`, and uniform **`This thread`**, **`Synced`**, and **`This device`** headings inside tabs:

| Tab ID | Mobile (EN / ES) | Desktop `>= 640px` (EN / ES) | Tab Contents & Scope Headings |
| :--- | :--- | :--- | :--- |
| `cw` | `CW` / `CW` | `CW Audio` / `Audio CW` | **This thread:** WPM, training space, effective WPM, extra word space. **Synced:** pitch, tone shape, ramp. **This device:** volume. |
| `text` | `Text` / `Texto` | `Text & Reading` / `Texto y lectura` | **This thread:** word-expose timing, auto-advance & max units. **Synced:** paragraph/poetry separators, CW abbreviations. |
| `src` | `Src` / `Fuente` | `Source` / `Fuente` | **Core Edition Switcher** (when 2+ aligned editions are Added); echoes active Source's `displayName` and renders declarative `settingsSchema` fields under **This thread** and **Synced**, plus declarative `clientAuth` Save/Clear credential inputs under **This device** (or short empty state if none). |
| `style` | `Style` / `Estilo` | `Appearance` / `Apariencia` | **This device:** UI language, theme (`System`/`Dark`/`Light`), font family, font size. |
| `sys` | `Sys` / `Sist` | `System` / `Sistema` | **This device:** audio engine override, Wake Lock, storage estimate (`navigator.storage.persist()` / `estimate()`), per-Source delete, explicit-confirmation **Clear remote content**, **Clear local imports**, **Reset all local data**, voluntary sanitized diagnostics export (core/SW versions, audio engine, error codes, and recent failed `X-Request-ID` values—zero text or identity), reload app. |

### WCAG 2 Compliance Targets
*   **Level A (required) / Level AA (desired):** Native semantic `<button>`, `<select>`, `<input>` controls; non-gesture alternatives (button steps + numeric inputs) for every touch/drag interaction; >= 4.5:1 normal text and >= 3:1 control contrast in dark/light themes; 200% zoom reflow; zero `aria-live` chatter over live Morse playback.
