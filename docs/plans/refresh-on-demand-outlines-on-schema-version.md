# Plan: Refresh On-Demand Work Outlines on `outlineSchemaVersion` Change

**Status:** Draft (not started)

## Goal

It is possible for new ID schemes to be developed that could be retroactively applied to existing works.  It is possible for independently-developed plugins to provide the same work using different ID schemes, in which case it will help the user to support automatic convergence.  Applying new ID schemes to works already added to a library while preserving all thread locations and without any visible impact on the user will allow using new or newly-converged ID vocabularies so that users can navigate cleanly between multiple editions of the same canonical work.

Automatically refresh cached `on-demand` work outlines in IndexedDB when a plugin changes its declared `outlineSchemaVersion`, so plugins can explicitly update or converge cross-provider alignment metadata (`canonicalWorkId`, `canonicalUnitKey`, labels, or ordering) with **zero user interaction** — while preserving existing listening threads, reading positions (`tokenIndex`), and cached documents.

Routine plugin releases (bugfixes, logging, parser tweaks) that only bump `plugin.version` do **not** trigger outline refreshes.

## Why a Dedicated `outlineSchemaVersion` Field

- **Clean separation of concerns:** `plugin.version` tracks software releases; `outlineSchemaVersion` tracks outline structure and alignment keys (`canonicalWorkId`, `canonicalUnitKey`).
- **Predictable traffic:** Outlines are metadata-only (`GET /v1/outline/{workRef}`, capped at `ProxyMetadataMaxBytes = 2 MiB`; e.g., ~204 KB uncompressed for a full 66-book Bible; one of the most metadata-heavy works available). Refreshes happen only when a plugin explicitly bumps `outlineSchemaVersion` — which is expected to be rare.
- **Safe default for plugins that omit it:** Because the field is optional, plugins that do not declare `outlineSchemaVersion` never trigger background outline refreshes.

## Design

### 1. Additive Contract Field (`PluginManifest`)
- **`contracts/schemas/PluginManifest.schema.json`:** Add optional property:
  ```json
  "outlineSchemaVersion": {
    "type": "integer",
    "minimum": 1
  }
  ```
- **Go contracts & bootstrap forwarding:** Add `OutlineSchemaVersion int` (`json:"outlineSchemaVersion,omitempty"`) to the manifest struct in `contracts/` and forward it in `/api/bootstrap` plugin metadata so the web client receives it alongside `version`.
- **TCK:** Accept `outlineSchemaVersion` when present (already valid once added to the schema).

### 2. Client-Side Storage & Refresh (`web/`)
- **`web/src/core/types.ts`:** Add optional `outlineSchemaVersion?: number` to `PluginDescriptor` / bootstrap plugin type and to `LibraryWorkRecord` (non-indexed property; no IndexedDB schema version bump required).
- **`web/src/ui/app.ts`:**
  - In `addOnDemandWork`, store `outlineSchemaVersion: plugin.outlineSchemaVersion` on the `LibraryWorkRecord` passed to `idb.putWorkOutline` (when defined).
  - After bootstrap/sync completes (non-blocking, only when online), inspect `this.libraryWorks`.
  - Select records where:
    - `acquisition === "on-demand"` and `origin === "remote"`
    - a matching enabled plugin exists in `this.plugins` with `plugin.outlineSchemaVersion !== undefined`
    - `record.outlineSchemaVersion !== plugin.outlineSchemaVersion` (which naturally includes legacy records where `record.outlineSchemaVersion` is `undefined`)
  - For each stale record, fetch `GET /v1/outline/{workRef}` (reusing `fetchPluginOutline` and current resolved settings params) and call `idb.putWorkOutline` with the refreshed `LibraryWorkRecord` (including the new `outlineSchemaVersion`) and flattened `catalogNodes`.
  - Refresh `this.libraryWorks`, `this.catalogNodes`, and any open drawers if at least one outline was updated.
- **Preserve reading state:** When a plugin changes only `canonicalWorkId` / `canonicalUnitKey` (keeping `unitId` and `pluginRef` opaque and unchanged), existing threads, `tokenIndex` positions, and cached `StoredDocumentRecord` entries remain valid and untouched.

## Edge Cases & Operational Behavior

- **Unrelated `plugin.version` bumps:** Complete no-op as long as `outlineSchemaVersion` is unchanged.
- **Plugins omitting `outlineSchemaVersion`:** Complete no-op; no background refreshes triggered.
- **Offline / transient errors:** Do not block startup or show intrusive error banners on background refresh failures. Leave the existing cached outline and old `outlineSchemaVersion` untouched so the next online bootstrap retries automatically.
- **No partial writes:** Only update `outlineSchemaVersion` once `fetchPluginOutline` and `idb.putWorkOutline` both succeed.
- **Start with current work:** Only if the current work is stale, refresh the current work first.
- **Sequential / bounded requests:** Refresh stale works sequentially, honoring 429 with Retry-After, so a user with many added works from an updated plugin does not burst the plugin server.
- **Removed/unavailable works (`404`):** Do not delete the user's library entry or thread; log a warning and skip further retries for the rest of the session.
- **Disabled or missing plugins:** Skip works whose plugin is disabled or absent from bootstrap metadata.
- **Legacy records without `outlineSchemaVersion`:** Refresh once on the first online boot after a plugin declares `outlineSchemaVersion`, recording the declared integer so subsequent boots are no-ops until it changes again.

## Complexity & Scope

- **Files touched:**
  - `contracts/schemas/PluginManifest.schema.json` + Go manifest struct + `/api/bootstrap` forwarding — small additive optional integer field.
  - `web/src/core/types.ts` — add optional `outlineSchemaVersion?: number` to plugin bootstrap type and `LibraryWorkRecord`.
  - `web/src/ui/app.ts` — record `outlineSchemaVersion` in `addOnDemandWork`, add non-blocking background refresh helper after bootstrap/sync, and track per-session failed refreshes.
  - Unit tests covering: omitted `outlineSchemaVersion` skip, matching version skip, `plugin.version`-only bump skip, `outlineSchemaVersion` mismatch refresh, legacy record (missing `outlineSchemaVersion`) refresh, offline/error preservation of cached outline and old version, and unchanged thread/document state.
- **Dependencies / migrations:** No breaking contract changes and no IndexedDB schema version bump.
- **Risks:** One metadata-only `/v1/outline/{workRef}` fetch per added `on-demand` work each time a plugin bumps `outlineSchemaVersion` (and once when a plugin first declares it).
