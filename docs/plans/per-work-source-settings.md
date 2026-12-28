# Plan: Per-Work Source Settings

**Status:** Draft (ready for review)

## Goal

Allow plugins to declare source settings conditioned on specific Works (for example, a reading-plan toggle like showing/hiding daily readings, switching OT/NT tracks, or toggling optional bracketed verses) without leaking those settings onto unrelated Works from the same plugin (such as sequential Bible reading).

**Driving work:** [Non-Sequential Reading Plans (`LongMorse-Bible`)](https://github.com/LongMorse/LongMorse-Bible/blob/main/docs/plans/reading-plans.md) (Five Day Bible Reading Schedule and Revised Common Lectionary).

## Current Codebase Baseline

*   `contracts/schemas/SettingsSchema.schema.json`:
    *   Property keys must match `^[A-Za-z][A-Za-z0-9_-]{0,63}$` (no dots; the `<pluginId>.` prefix is added only when encoding query parameters).
    *   `Scope` is `"thread" | "global"`.
    *   `VisibleWhen` (`{ setting, equals }`) can only condition on another setting — not on the active Work.
    *   There is no flag indicating whether changing a setting changes `/v1/outline/{workRef}` structure (as opposed to `/v1/content/{unitId}` only).
*   `web/src/core/storage.ts`:
    *   `encodeContentVariantQuery` (`:292-328`) encodes active plugin settings as `<pluginId>.<key>` query parameters; `buildPluginBrowseParams` (`:335-375`) delegates to it at `:346`.
    *   `downloadWorkById` (`app.ts:3533`) and `isContentVariantChange` (`remote_catalog.ts:209-230`) call `encodeContentVariantQuery` directly.
    *   `isFieldVisible` (`:380-395`) evaluates `spec.visibleWhen` against current setting values.
*   `web/src/ui/source_settings_renderer.ts` renders the plugin's `SettingsSchema` and re-evaluates `visibleWhen` and `dependsOn` on change.
*   `web/src/core/remote_catalog.ts`: `isContentVariantChange` handles content-affecting changes, not outline-affecting changes.

## Recommended Design (Option A — Work-Conditioned Fields in Plugin `settingsSchema`)

Add two optional fields to all 5 `oneOf` branches of `FieldSpec` in `contracts/schemas/SettingsSchema.schema.json` (each branch sets `additionalProperties: false`):

1. **`visibleForWork` (optional):**
   ```json
   "visibleForWork": {
     "type": "object",
     "additionalProperties": false,
     "minProperties": 1,
     "maxProperties": 1,
     "properties": {
       "canonicalWorkId": { "type": "string", "pattern": "^[a-z0-9][a-z0-9/_-]{0,127}$" },
       "canonicalWorkIdPrefix": { "type": "string", "pattern": "^[a-z0-9][a-z0-9/_-]{0,127}$" }
     }
   }
   ```
   *   `minProperties: 1, maxProperties: 1` makes `canonicalWorkId` and `canonicalWorkIdPrefix` mutually exclusive.
   *   When present, the setting is rendered in the UI **and** encoded by `encodeContentVariantQuery` / `buildPluginBrowseParams` only when the target Work's `canonicalWorkId` matches (exact or prefix). When `canonicalWorkId` is `undefined` or empty, it evaluates to `false` (hidden and omitted from query params). Switching to a non-matching Work does not delete stored values from `thread.pluginSettings` / `synced.pluginSettings`.
      *   When omitted, behavior is unchanged (applies to all Works from the plugin).
   *   `canonicalWorkId` is strictly a client-side filter argument passed to `isFieldVisible`, `encodeContentVariantQuery`, `buildPluginBrowseParams`, and `isContentVariantChange` — it is not emitted as a query parameter on `/v1/*` requests.
   *   All existing `visibleWhen` rules continue to evaluate setting-to-setting dependencies unchanged.
   *   Field interactions:
       *   `scope: "global"` + `visibleForWork`: value remains stored globally across threads/devices, yet renders and forwards only on matching Works.
       *   `visibleWhen` / `dependsOn`: if a parent setting `A` is hidden by `visibleForWork`, any child setting `B` referencing `A` hides transitively.
       *   `presentation` + `affectsOutline: true`: `presentation` wins (strictly local/offline; never triggers an outline refresh).
   *   Caller sources of `canonicalWorkId` in `web/src/ui/app.ts`:
       *   `reloadActiveUnitForVariantChange` (`:3003`): active Work's `canonicalWorkId`.
       *   `handleBrowsePlugin` (`:3238`): `undefined` (plugin-level `/v1/browse` & `/v1/search`).
       *   `addOnDemandWork` (`:3285`): `nodeHint?.canonicalWorkId`.
       *   `refreshStaleOnDemandOutlines` (`:3386`): loop variable `work.canonicalWorkId`.
       *   `downloadWorkById` (`:3533`): `nodeHint?.canonicalWorkId ?? this.libraryWorks.find(...)?.canonicalWorkId`.

2. **`affectsOutline` (optional boolean, default `false`):**
   *   Setting changes partition into three mutually exclusive paths:
       1. `presentation` setting → local presentation recompile only (never network, never triggers outline refresh).
       2. `affectsOutline: true` on an active `on-demand` Work → outline refresh path **only** (suppresses `reloadActiveUnitForVariantChange` so contradictory `/v1/browse` flows do not run).
       3. Content-only non-presentation setting (`affectsOutline` false/omitted) → existing content re-fetch / variant-change path.
   *   When `affectsOutline: true` triggers on an active `on-demand` Work, re-fetch `GET /v1/outline/{workRef}` with the updated query parameters and update the cached outline in IndexedDB via `idb.putWorkOutline`. Guard rapid toggles with a monotonic sequence token (or `AbortController`), coordinate with `this.outlineRefreshInFlight`, avoid applying fallback navigation if the user switched threads/Works mid-flight, and omit `outlineSchemaVersion` when `plugin.outlineSchemaVersion` is `undefined` (matching `addOnDemandWork` at `app.ts:3322-3324`). On offline or HTTP errors (`404`, `429`, `5xx`), keep the setting value persisted locally, leave the existing cached outline intact, and show a non-fatal error banner.
   *   After `idb.putWorkOutline`, reload `this.libraryWorks` and `this.catalogNodes`. If the active thread's `unitId` is still present in `flatNodes`, keep the thread position; otherwise select `selectDefaultUnitNode(units) ?? units[0]`, stop playback audio, reset `tokenIndex: 0`, update `pluginRef`, call `saveThreadAndEnqueue`, load the fallback unit's document, show a localized section-unavailable banner via `this.playerView.showErrorBanner(...)`, and refresh open drawers.
   *   When `false` (e.g., `includeOptionalVerses` which only changes `/v1/content`), no outline refresh occurs. Because IndexedDB stores documents keyed by `(pluginId, unitId)` without a settings-variant key (`idb.getLatestDocumentByUnit`), changing a content-only non-presentation setting while online must re-fetch `/v1/content/{unitId}` with the updated query parameters and replace the stored document; offline changes keep the existing cached document until next online fetch.

## Deferred Alternative (Option B — Separate `settingsSchema` on `WorkOutlineResponse`)

Allowing each `WorkOutlineResponse` to carry its own `settingsSchema` provides per-Work isolation for plugins with many distinct Work types. It is deferred here because it requires:
*   Persisting a second schema per `LibraryWorkRecord` in IndexedDB.
*   Merging plugin-level and Work-level schemas in `source_settings_renderer.ts` and `buildPluginBrowseParams`.
*   Defining key collision and precedence rules between plugin and Work settings.

Option A covers current and planned reading-plan use cases with a smaller contract and UI change. Option B remains additive and can be added later if a plugin needs Work-level schemas independent of the manifest.

## Risks & Limits

*   **Offline setting changes:** `refreshStaleOnDemandOutlines` triggers only on `outlineSchemaVersion` changes, so an offline `affectsOutline: true` toggle keeps the cached outline until the next online toggle or manual refresh.
*   **Rapid toggles / out-of-order responses:** Mitigated by a monotonic sequence token (or `AbortController`) and guarding against mid-flight thread/Work switches.
*   **Stale content cache on `affectsOutline: false`:** IndexedDB documents are keyed by `(pluginId, unitId)` without a settings-variant key; mitigated by re-fetching when online (offline keeps the existing cached document).
*   **Mixed `presentation` + `affectsOutline: true`:** `presentation` wins (strictly local, never triggers outline refresh).

## Documentation Updates

*   Update `docs/plugins/authoring-guide.md` and `docs/designs/plugin-contract.md` to note that some source settings can be scoped per Work (`visibleForWork`) and can trigger outline refreshes (`affectsOutline`), rather than applying across the entire plugin.

## Complexity & Scope

*   **Files touched:**
    *   `contracts/schemas/SettingsSchema.schema.json`, `contracts/contracts_test.go`, `contracts/contracts.test.ts`.
    *   `web/src/core/types.ts` — export `VisibleForWorkRule` and add optional `visibleForWork?: VisibleForWorkRule` and `affectsOutline?: boolean` to all 5 `FieldSpec` union branches (`contracts/contracts.go` needs no change because `SettingsSchema` is `json.RawMessage`).
    *   `web/src/core/storage.ts` — thread optional `canonicalWorkId?: string` through `isFieldVisible`, `encodeContentVariantQuery`, and `buildPluginBrowseParams` so non-matching settings are hidden and omitted from query params.
    *   `web/src/core/remote_catalog.ts` — thread `canonicalWorkId?: string` through `isContentVariantChange` (`:209-230`).
    *   `web/src/ui/settings_drawer.ts` — add optional `canonicalWorkId?: string` to `SettingsDrawerState` (`:75-84`) and pass it from `renderSourceTab` (`:1863-1876`).
    *   `web/src/ui/source_settings_renderer.ts` — add `canonicalWorkId?: string` to `SourceSettingsRenderOptions` (`:13-24`) and pass it when rendering and re-evaluating visibility.
    *   `web/src/ui/app.ts` — thread `canonicalWorkId?: string` through `openSettingsDrawer` (`:3126-3138`), `refreshOpenDrawers` (`:3177-3186`), `downloadWorkById` (`:3533`), and trigger outline refresh when an `affectsOutline: true` setting changes on an `on-demand` Work.
    *   Tests:
        *   `contracts/contracts_test.go` & `contracts/contracts.test.ts`: valid exact/prefix `visibleForWork` and `affectsOutline`; reject `{}`, both fields together, invalid pattern, unknown key, and non-boolean `affectsOutline`.
        *   `web/test/core/storage.test.ts` & `web/test/core/remote_catalog.test.ts`: `isFieldVisible`, `encodeContentVariantQuery`, `buildPluginBrowseParams`, and `isContentVariantChange` (exact, prefix, non-match, `undefined`, transitive `visibleWhen`).
        *   `web/test/ui/source_settings_ui.test.ts`: non-matching fields hidden and empty scope heading omitted.
        *   Outline refresh tests: keeps `unitId` when present, falls back to `selectDefaultUnitNode` + banner when removed, skipped when `affectsOutline` is false, and offline/error leaves cached outline intact.
    *   Documentation updates (`docs/plugins/authoring-guide.md`, `docs/designs/plugin-contract.md`).
*   **No backend proxy changes, no IndexedDB schema version bump, and no `longmorse-tck` code changes required** (`longmorse-tck` picks up the updated `SettingsSchema.schema.json` automatically).
