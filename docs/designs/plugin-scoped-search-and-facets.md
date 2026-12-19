# Plugin Contract v1: Scoped Search, Facets & Adaptive Sources UI

* **Author:** Michael K Johnson
* **Status:** Proposed (Target: Closed Beta; lands before LongMorse-EPUB OPDS 2.0)
* **Date:** 2026-12-19
* **Parent Design:** [Four-Part Plugin Contract](./plugin-contract.md)
* **Related Specs:** [LongMorse Technical Design](./longmorse.md), [Generic OPDS 2.0 Feed Reader (`opds2-feeds.md` in `LongMorse-EPUB`)](https://github.com/LongMorse/LongMorse-EPUB/blob/main/docs/designs/opds2-feeds.md)

--------------------------------------------------------------------------------

## Overview

`LongMorse` Core defines the HTTP + JSON Contract v1 between `server core`, external `server plugin` containers, `longmorse-tck`, and `client core`. This companion design specifies the additive Contract v1 expansion enabling plugins with multi-catalog or OPDS 2.0 sources—such as `LongMorse-EPUB`—to advertise dynamic searchable scopes (`BrowseResponse.search`) and post-query hypermedia facet groups (`BrowseResponse.facets`), alongside a two-row inline adaptive **Search** and **Filter** experience in `client core`'s Sources drawer.

Core changes (`BrowseResponse.schema.json`, Go contract structs, `proxy_test.go`, `longmorse-tck`, and `client core` UI/routing) land first so strict schema consumers accept optional `search` and `facets` fields before any plugin emits them.

## The Problem

1. **Schema & contract rigidity:** `contracts/schemas/BrowseResponse.schema.json` sets `"additionalProperties": false` on `BrowseResponse`, blocking additive `search` scope descriptors and `facets` metadata until Core updates first.
2. **Flat query routing & parameter namespace collisions:** `client core` (`web/src/ui/app.ts` and `web/src/core/storage.ts`) only dispatches `/v1/search` when the top search box `q` is non-empty, and Plugin Contract v1 reserves dotted query parameters (`<pluginId>.<key>`) exclusively for `settingsSchema` content variants. Plugins with filter-only search templates (`q` empty, structured `field_*` non-empty) or multiple searchable feeds have no dot-less scoped search contract.
3. **Lack of hypermedia facet refinement & state preservation:** Sources drawer redraws (`renderActiveSection()`) can discard typed filter state, narrow `320 px`-wide mobile drawers squeeze single-row filter bars, and unsubmitted edits in search field inputs risk silent loss if facet `<select>` navigation fires immediately.
4. **Redundant root search scopes:** Plugins bundling multiple feeds against one shared search endpoint (such as shipped OPDS 1.2 feeds) need root scope deduplication so the Sources drawer does not render an unnecessary `Feed:` dropdown when only one remote search target exists.

## Goals

* Extend Plugin Contract v1 additively with optional `BrowseResponse.search` (`{ supported, activeScope?, scopes? }`) and `BrowseResponse.facets` (`[{ title, options: [{ id, title, count?, active? }] }]`) while preserving `"additionalProperties": false`.
* Define dot-less `scope` and `field_<name>` query parameters on `GET /v1/search` alongside `<pluginId>.<key>`, supporting filter-only searches (`q` empty, `field_*` non-empty) and keeping unscoped `GET /v1/search?q=...` functional for `longmorse-tck` and existing plugins.
* Forward plugin HTTP `410 Gone` (`browse_token_expired`) and `429`/`503` `Retry-After` responses cleanly through `proxyMetadataRoute` and surface `410` inline root recovery in `client core` without disturbing downloaded offline `Library` records.
* Deliver a two-row mobile-first adaptive **Search** / **Filter** experience in the Sources drawer (`web/src/ui/source_browse_controls.ts`), preserving state across redraws, disabling immediate facet selection while text edits remain unsubmitted, hiding redundant `<= 1` root `Feed:` selectors, and rendering **Load more** even on empty filtered browse pages with a non-empty `nextCursor`.
* Extend `longmorse-tck` conformance validation for optional `search`, `facets`, facet node traversal, and unscoped search compatibility.

## Non-Goals

* Cross-feed federated search or merged pagination cursors across heterogeneous feeds.
* New `server core` proxy HTTP routes for facets (facets route exclusively over existing `GET /v1/browse?node=<option.id>`).
* Client-side URL query composition over hypermedia facet links.
* Adding a modal pre-search dialog, a second `[Search]` submit button at the bottom of the expanded Filter panel, or a `BrowseResponse.search.warmed` wire field (deferred unless future user testing warrants them).
* Breaking offline plugins or existing plugins that omit `BrowseResponse.search` and rely on `/v1/manifest` `capabilities.search: true`.

## Open Questions

* None currently open.

## Critical User Journeys (CUJs)

### CUJ 1: User runs scoped search, refines via dynamic facets, and avoids lost field edits

* **Given:** A user enters a plugin feed supporting scoped `search.fields` (or chooses between two distinct searchable scopes at plugin root).
* **When:** The user opens **Filter**, enters an `Author` field (or filters without top-row `q`), presses the single **Search** button, inspects returned **Refine results** `<select>` controls (`Sort By`, `Language`, `Subjects`), collapses **Filter**, later edits `Title` without pressing **Search** yet, and attempts to change a facet `<select>`.
* **Then:** `client core` routes the query (even when `q` is empty and only `field_*` params are set) to `/v1/search` and populates dynamic server facets alongside an active count (`[Filter (2)]`) and summary (`[Reset]`) when collapsed; while `Title` has unsubmitted edits, **Refine results** disables until the user presses **Search**, preventing silent loss of typed text.

### CUJ 2: Graceful recovery when an ephemeral navigation token is unavailable

* **Given:** A user clicks a sub-collection, pagination cursor, or facet backed by a server token that was evicted or expired (`HTTP 410 Gone`, `browse_token_expired`).
* **When:** The user taps **Load more**, a sub-folder, or a facet `<select>` option.
* **Then:** `proxyMetadataRoute` passes HTTP `410` and `{"error":{"code":"browse_token_expired",...}}` through to `LongMorseHttpClient`, downloaded offline books in `Library` remain intact, and `client core` displays an inline prompt with a one-tap return to the active feed root.

### CUJ 3: Staged rollout compatibility, TCK search, and deduplicated root scopes

* **Given:** `LongMorse` Core updates Contract v1 and `longmorse-tck` before plugins emit `facets` and scoped `search`, and a plugin's root `BrowseResponse.search.scopes` deduplicates feeds sharing one search endpoint.
* **When:** Core/TCK runs against pre-flag plugins, `longmorse-tck` runs `GET /v1/search?q=test`, or a user opens the plugin root in `client core`'s Sources drawer.
* **Then:** Unscoped `GET /v1/search?q=test` succeeds without error, strict schemas remain backward-compatible for plugins omitting `search`/`facets`, and `scopes.length <= 1` hides any redundant `Feed:` dropdown unless two distinct searchable scopes are configured.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### System & Core Boundary Overview

```text
+-----------------------------------------------------------------------+
| client core PWA                                                       |
|  drawer_nav.ts <-> source_browse_controls.ts <-> app.ts + storage.ts  |
|                            | GET /plugins/<id>/api/{browse,search}    |
+----------------------------+------------------------------------------+
                             v
+-----------------------------------------------------------------------+
| server core (:8080)                                                   |
|  internal/pluginproxy/proxy.go (forwards RawQuery, StatusCode,        |
|  Retry-After, 2 MiB metadata cap, X-LongMorse-User-Id/Role/Language)  |
+----------------------------+------------------------------------------+
                             v  internal: true network
                   External Source Plugin (:port)
                   GET /v1/browse, GET /v1/search
```

### 1. `BrowseResponse.schema.json` & TypeScript Types

Preserve `"additionalProperties": false` on `BrowseResponse` and `BrowseNode`, adding two optional top-level fields (`web/src/core/types.ts` mirrors both fields strictly):

Plugin root `GET /v1/browse` lists all deduplicated searchable targets in `scopes[]`:

```json
{
  "nodes": [],
  "search": {
    "supported": true,
    "activeScope": "opds-main",
    "scopes": [
      {
        "id": "opds-main",
        "label": "Public Catalog (OPDS 2)",
        "fields": [
          { "name": "title", "label": "Title", "placeholder": "Book title" },
          { "name": "author", "label": "Author", "placeholder": "Author name" }
        ]
      }
    ]
  }
}
```

Entered feed or search responses use the same `scopes[]` structure with the single active scope (`activeScope` + `scopes[0]`), alongside any returned `facets[]`:

```json
{
  "nodes": [],
  "nextCursor": "optional-cursor",
  "search": {
    "supported": true,
    "activeScope": "opds-main",
    "scopes": [
      {
        "id": "opds-main",
        "label": "Public Catalog (OPDS 2)",
        "fields": [
          { "name": "title", "label": "Title", "placeholder": "Book title" },
          { "name": "author", "label": "Author", "placeholder": "Author name" }
        ]
      }
    ]
  },
  "facets": [
    {
      "title": "Sort By",
      "options": [
        { "id": "n/opds-main/8f1c...", "title": "Relevance", "count": 42, "active": true },
        { "id": "n/opds-main/3b7a...", "title": "Popularity", "count": 42 }
      ]
    }
  ]
}
```

* **Unified `search` shape & placement:** `BrowseResponse.search` uses one uniform structure (`{ supported, activeScope, scopes: [{ id, label, fields? }] }`) at every browse depth. At plugin root, `scopes[]` lists all deduplicated searchable targets; inside an entered feed or search result, `scopes[]` contains only the single active scope. `client core` reads search fields from the matching `activeScope` entry in `scopes[]` (using `scope.label` for the catalog placeholder) and sends `scope=<activeScope>` on `GET /v1/search`.
* **Fallback when no remote scopes exist:** When a plugin omits `BrowseResponse.search` (for example, offline/local bundles or flat feeds), `client core` falls back to `/v1/manifest` `capabilities.search: true` (advertising basic search support without disabling the search input).
* **Search field validation:** Each field `name` matches `^[a-zA-Z0-9_]{1,32}$` (max 8 fields per scope, excluding whichever parameter maps to `q`); `label` is non-empty plain text (`<= 64` chars).
* **Hypermedia facet routing without new proxy endpoints:** Every facet `option.id` is an opaque plugin browse node token. Selecting a facet triggers the existing `GET /v1/browse?node=<option.id>` endpoint through `proxyMetadataRoute`, requiring zero new proxy routes and passing zero raw upstream URLs over the wire.
* **Staged rollout ordering:** Core (`BrowseResponse.schema.json`, `contracts.go`, TypeScript types, Core query routing/UI controls, and `longmorse-tck`) lands first so strict schema consumers accept optional `search` and `facets` before plugins emit them. Existing plugins omitting `search` continue working unchanged via `capabilities.search: true`.

### 2. Scoped `/v1/search` Query Contract (`field_<name>`) & `410 browse_token_expired`

* **Dot-less query contract:** `GET /v1/search?q=<text>&scope=<scopeId>&field_<name>=<value>&cursor=<cursor>`. Using dot-less `field_<name>` avoids colliding with Plugin Contract v1's dotted `<pluginId>.<key>` namespace reserved exclusively for `settingsSchema` content-variant parameters (edition or language options declared in `/v1/manifest`).
* **TCK & legacy compatibility:** `scope` and `field_*` are optional. `GET /v1/search?q=test` (used by `longmorse-tck` `checkSearch` and legacy clients) continues to execute against the plugin's default searchable scope.
* **Filter-only searches:** `q` may be empty when at least one non-empty `field_<name>` is provided; search field inputs are bounded to at most 8 fields, max 256 UTF-8 runes per value, and rejected (`400 invalid_request`) if names are unrecognized or duplicate the `q`-mapped parameter for the selected scope.
* **Proxy & client error propagation:** `internal/pluginproxy/proxy.go` (`proxyMetadataRoute`) forwards `r.URL.RawQuery`, response `StatusCode`, `Retry-After` (`copySafeHeaders`), and response JSON verbatim. On expired or evicted navigation tokens, plugins return HTTP `410 Gone` with error code `"browse_token_expired"`, which `LongMorseHttpClient` (`web/src/adapters/http_client.ts`, exposing `browsePlugin` and `searchPlugin` invoked by `app.ts`) surfaces as `HttpStatusError` (`status: 410, code: "browse_token_expired"`).

### 3. Sources UI Data Flow & Two-Row Adaptive Filter UX

* **Client query construction & routing:** `web/src/ui/source_browse_controls.ts` (registered in `web/sw.js` `SHELL_URLS` as `"./js/ui/source_browse_controls.js"`) manages filter controls and retains UI state across background `renderActiveSection()` drawer redraws in `drawer_nav.ts`. `web/src/core/storage.ts` builds `/v1/browse` and `/v1/search` query params (`node`, `q`, `cursor`, `scope`, `field_<name>` alongside `<pluginId>.<key>` content-variant params), and `web/src/ui/app.ts` routes to `http.searchPlugin` whenever `q` **or** any non-empty `field_<name>` is present (calling `http.browsePlugin` otherwise).
* **Empty-page pagination & active facet tracking:** **Load more** renders whenever `nextCursor` is non-empty even when `nodes` is empty (displaying an empty-page notice above **Load more**). In addition, `client core` tracks an active facet browse `node` (`option.id`) distinctly from submitted search inputs so **Load more** and **Refresh catalog** request `GET /v1/browse?node=<option.id>` while viewing facet results rather than re-running `/v1/search`.
* **Root scope deduplication:** `Feed:` `<select>` renders above the search row only at plugin root and only when `search.scopes.length >= 2`. Collapsing feeds that share a backend endpoint into one root scope produces `scopes.length == 1`, hiding any redundant dropdown. Inside an entered feed, `scopes.length <= 1` keeps the dropdown hidden while preserving `activeScope`.
* **Two-row mobile header, single `[Reset]`, & adaptive panel:**
  * Row 1 puts `<input type="search">` and a single `[Search]` submit button across the drawer width (Enter in Row 1 or any **Search fields** input submits the same form).
  * Row 2 renders `[Filter (N)]`, a single-line truncated active summary when collapsed, and a single `[Reset]` button whenever any search query/field input is non-empty or a user-selected facet (`activeFacetNodeId`) differs from the initial un-faceted response's active facet selections (omitting `[Reset]` on initial un-faceted loads without guessing `isDefault`): if only unsubmitted draft inputs exist with no active search/facet results, `[Reset]` clears inputs in place with zero network requests; if a search or facet is active, `[Reset]` clears all inputs/facets and reloads the active feed root (or plugin root).
  * Expanded pre-search, the panel renders **Search fields** only; post-search or inside a faceted folder, it renders **Refine results** (one native `<select>` per server facet group with counts and active choice, navigating immediately on change) above **Search fields**. Submitting a new **Search** runs a fresh `/v1/search` and replaces any prior facet selection with the new `facets` returned by the server for the new query. Comparing current typed draft inputs against the submitted inputs that produced the current network response disables **Refine results** controls with a hint explaining that pressing Search applies field changes, preventing silent loss of typed edits (and re-enabling if edits are reverted to match the displayed response).
  * Catching `browse_token_expired` renders an inline recovery prompt with a one-tap return to the active feed root.

### 4. TCK Updates (`cmd/longmorse-tck`)

Extend `longmorse-tck` conformance validation to validate `BrowseResponse.search` and `facets` against `BrowseResponse.schema.json` when present, follow one discovered facet `option.id` when `facets` are returned (in either browse responses or `checkSearch` results, verifying HTTP `200`/`410`, zero `3xx`/`Set-Cookie`, and schema validity), and verify `GET /v1/search?q=test` succeeds even when dynamic `scopes` are declared.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Cross-Feed Federated Root Search & Modal Pre-Search UI

* **Pros:** Lets users type once without choosing a feed, or view extra fields in a modal before sending a search.
* **Cons:** Cross-feed search multiplies upstream quota burn across heterogeneous feeds and breaks per-feed `nextCursor`; dynamic facets are returned after querying rather than beforehand, and a modal adds mobile drawer friction.
* **Reason for Rejection:** Rejected by author: single-feed search aligns with explicit feed selection, **Search** always executes immediately, and post-query hypermedia facets live in an inline expandable panel.

### Alternative B: Single-Row `[input][Filter][Search]` Header & Duplicate Bottom `[Search]` Button

* **Pros:** Keeps the search bar one row tall on wide desktop screens and puts a second submit button near the bottom of an open Filter panel.
* **Cons:** Squeezes the text `<input>` to ~110–130 px on narrow `320 px` phone drawers (narrower still with longer localized labels such as Spanish), while two `[Search]` buttons duplicate the primary action for a compact panel.
* **Reason for Rejection:** Rejected by author for initial release: adopting the two-row header preserves input width on mobile; a bottom-of-panel `[Search]` button remains deferred unless user testing warrants it.

### Alternative C: Representing Facets as Plain Folders & Deferring Contract v1 Expansion

* **Pros:** Requires zero Core schema, proxy, TCK, or `client core` UI changes.
* **Cons:** Forces mobile users to scroll through multi-folder facet links instead of compact `<select>` controls and postpones additive Contract v1 updates past Closed Beta.
* **Reason for Rejection:** Rejected by author: Closed Beta is the practical window to land additive Contract v1 fields (`facets` and scoped `search`) once across Core, TCK, and plugins using Core-first milestone ordering.

### Alternative D: Dotted `param.<name>` Query Parameters on `/v1/search`

* **Pros:** Visually groups custom search parameters under `param.*`.
* **Cons:** `param.<name>` violates Plugin Contract v1's rule dedicating dotted query names to `<pluginId>.<key>` `settingsSchema` parameters.
* **Reason for Rejection:** Rejected by author: dot-less `field_<name>` avoids colliding with `<pluginId>.<key>`.

--------------------------------------------------------------------------------

## Non-Functional Requirements

* **Contract & Compatibility:**
  * Preserve `"additionalProperties": false` on `BrowseResponse` and `BrowseNode`; deploy Core schemas, Go structs, `longmorse-tck`, and `client core` UI before plugins emit `search` or `facets`.
  * Keep unscoped `GET /v1/search?q=...` and plugins omitting `BrowseResponse.search` working without errors.
* **Proxy & UI Constraints:**
  * Enforce Core's `ProxyMetadataMaxBytes` (`2 MiB`) and `ProxyMetadataTimeout` (`10s`); forward `Retry-After` (`copySafeHeaders`), HTTP `410`/`429`/`503` status codes, and plugin JSON error bodies unchanged.
  * Fit the two-row header, collapsible Filter panel, and inline notices inside a `320 px`-wide mobile drawer with zero horizontal overflow, full EN/ES localization matching `drawer_nav.ts`, and keyboard/focus accessibility.
* **Offline & Rollback Safety:**
  * Precaching `"./js/ui/source_browse_controls.js"` in `web/sw.js` `SHELL_URLS` keeps offline PWA loading verified by `sw_safety.test.ts`.
  * Rolling back `longmorse-core` requires zero SQLite migrations.

## Risks & Limits

* **Cross-Repo Contract Drift:** Shipping Core Contract v1 + `client core` UI separately from `LongMorse-EPUB` risks diverging field/error conventions; mitigated by landing Core + `longmorse-tck` first and validating plugins against shared TCK fixtures.
* **Narrow Viewport Wrapping:** Longer translated button labels (e.g., Spanish `Restablecer`) on `320 px` viewports can crowd Row 2; mitigated by compact two-row separation and CSS ellipsis truncation on the active summary bar.

## Additional Resources

* Four-Part Plugin Contract: [Four-Part Plugin Contract](./plugin-contract.md)
* Core System Architecture: [LongMorse Technical Design](./longmorse.md)
* Consumer Plugin Spec: [Generic OPDS 2.0 Feed Reader (`opds2-feeds.md` in `LongMorse-EPUB`)](https://github.com/LongMorse/LongMorse-EPUB/blob/main/docs/designs/opds2-feeds.md)

## Future Improvements

* **Cold-Warming Wire Indicator (`BrowseResponse.search.warmed`):** Deferred until UI testing justifies surfacing an explicit background-warming status indicator in `source_browse_controls.ts`.
* **Bottom-of-Panel `[Search]` Button:** Consider adding a duplicate submit button at the bottom of the expanded Filter panel only if Closed Beta user testing reveals scrolling friction.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify (Milestone A — Lands Before Plugins Emit `search`/`facets`)

##### 1. `contracts/schemas/BrowseResponse.schema.json` (Modify)

* **Type / Scope:** JSON Schema (`v1` Plugin Contract)
* **Proposed Changes:** Preserve `"additionalProperties": false` on `BrowseResponse` and `BrowseNode`; add optional `search` and `facets[]` (`maxItems: 10`) using a unified `scopes[]` shape (omitting top-level `fields[]` on `BrowseSearchCapabilities`) with `"additionalProperties": false` on all five `$defs`:
  * `BrowseSearchField`: `required: ["name", "label"]`, `name` (`pattern: "^[a-zA-Z0-9_]{1,32}$"`), `label` (non-empty plain text, `minLength: 1, maxLength: 64`), optional `placeholder` (`minLength: 1, maxLength: 128`).
  * `BrowseSearchScope`: `required: ["id", "label"]`, `id` (`pattern: "^[a-z0-9][a-z0-9_-]{0,62}$"`), `label` (`minLength: 1, maxLength: 128`), optional `fields` (`maxItems: 8`).
  * `BrowseSearchCapabilities`: `required: ["supported"]`, optional `activeScope` (`pattern: "^[a-z0-9][a-z0-9_-]{0,62}$"`), optional `scopes` (`minItems: 1, maxItems: 32`), enforced via JSON Schema conditional (`if: { properties: { supported: { const: true } } }, then: { required: ["scopes"] }, else: { not: { required: ["scopes"] } }`).
  * `BrowseFacetOption`: `required: ["id", "title"]`, `id` (`minLength: 1, maxLength: 128`), `title` (`minLength: 1, maxLength: 128`), optional `count` (`integer`, `minimum: 0`), optional `active` (`boolean`).
  * `BrowseFacetGroup`: `required: ["title", "options"]`, `title` (`minLength: 1, maxLength: 64`), `options` (`minItems: 1, maxItems: 50`).

##### 2. `contracts/contracts.go`, `contracts/contracts_test.go`, & `contracts/fixtures/browse.valid.json` (Modify)

* **Type / Scope:** Go Contract Structs, Fixtures & Schema Validation Tests
* **Proposed Changes:** Add `BrowseSearchField`, `BrowseSearchScope`, `BrowseSearchCapabilities`, `BrowseFacetOption`, and `BrowseFacetGroup` Go structs; add `Search *BrowseSearchCapabilities` (`json:"search,omitempty"`) and `Facets []BrowseFacetGroup` (`json:"facets,omitempty"`) to `BrowseResponse`; extend `contracts_test.go` and `browse.valid.json` to cover scoped search and facets.

##### 3. `docs/designs/plugin-contract.md` (Modify)

* **Type / Scope:** Normative Contract Documentation
* **Proposed Changes:** Document unified `BrowseResponse.search` (`supported`, `activeScope`, `scopes[]`, omitted when falling back to `capabilities.search`) and `facets`, dot-less `scope` and `field_<name>` query parameters on `GET /v1/search` (keeping `GET /v1/search?q=<text>` compatible and preserving `<pluginId>.<key>` exclusively for dotted settings parameters), HTTP `410 Gone` (`"browse_token_expired"`), and `429`/`503` `Retry-After` propagation.

##### 4. `internal/tck/checks.go` & `internal/tck/tck_test.go` (Modify)

* **Type / Scope:** Go Plugin Conformance Suite & Unit Tests
* **Proposed Changes:** Validate `BrowseResponse.search` and `facets` against `BrowseResponse.schema.json` when present; follow the first non-active facet `option.id` (falling back to the first option if all or none are active) via `GET /v1/browse?node=<option.id>` when `facets` appear in either browse responses (browsed collections) or `checkSearch` results (asserting HTTP `200` or `410` with `error.code == "browse_token_expired"`, zero redirects/`Set-Cookie`, and schema validity); verify unscoped `GET /v1/search?q=test` succeeds even when `scopes` are declared.

##### 5. `internal/pluginproxy/proxy_test.go` (Modify)

* **Type / Scope:** Go Reverse Proxy Tests
* **Proposed Changes:** Confirm `proxyMetadataRoute` forwards `scope` and `field_<name>` query strings verbatim to `/v1/search` and passes through HTTP `410` (`browse_token_expired`) and `429`/`503` + `Retry-After` responses.

##### 6. `web/src/core/types.ts` (Modify)

* **Type / Scope:** TypeScript Core Contract Types
* **Proposed Changes:** Export `BrowseSearchField`, `BrowseSearchScope`, `BrowseSearchCapabilities`, `BrowseFacetOption`, and `BrowseFacetGroup` interfaces (`BrowseSearchCapabilities` carrying `{ supported, activeScope?, scopes? }`) and add optional `search?` and `facets?` fields to `BrowseResponse`.

##### 7. `web/src/core/storage.ts` (Modify) & `web/test/core/storage.test.ts` (Create)

* **Type / Scope:** TypeScript Core Browse Query Parameter Builder & Tests
* **Proposed Changes:** Extend `buildPluginBrowseParams` to accept an optional `scope` string and `fields` (`Record<string, string>`) map, trimming whitespace and omitting empty or whitespace-only `scope` and `fields` values, encoding dot-less `scope` and `field_<name>` query parameters sorted deterministically alongside `<pluginId>.<key>`, `node`, `q`, and `cursor`. Create unit tests in `storage.test.ts` covering trimming, empty omission, and filter-only queries (`q` empty, `field_*` non-empty).

##### 8. `web/src/ui/source_browse_controls.ts` (Create)

* **Type / Scope:** TypeScript UI Controller & Renderer Module
* **Proposed Changes:** Implement internal `SourceBrowseState` (`activeScopeId`, `activeFacetNodeId`, `initialFacetSelection: Set<string>`, `submittedQuery`, `draftQuery`, `submittedFields`, `draftFields`, `filterPanelOpen`, `expiredTokenError`), exported controller API, and DOM renderer:
  * **Exported API:** `SourceBrowseControls`: `constructor(callbacks: { onSearch(scope, query, fields); onSelectFacet(nodeId: string | null); onReset(); onReturnToFeedRoot() })`, `syncResponse(response, ctx: { atRoot: boolean; isFacetNavigation: boolean; locale })`, `reset()`, `render(container: HTMLElement)`, and `getState(): Readonly<SourceBrowseState>`.
  * **State transitions & root definition:** Switching `activeSourceId`, clicking a folder (`kind: "group"`), or clicking a breadcrumb clears `SourceBrowseState`; changing the root `Feed:` `<select>` preserves `draftQuery` (without auto-submitting) and clears `submittedFields`, `draftFields`, `activeFacetNodeId`, and `initialFacetSelection`. Define "active feed root" as the entered feed's root folder when inside a feed, or plugin root otherwise.
  * **Root `Feed:` selector:** Rendered at plugin root only when `search.scopes.length >= 2` and hidden inside entered feeds (reading fields from `activeScope` inside `search.scopes[]`).
  * **Two-row header:** Use one predicate `isFacetModified = activeFacetNodeId !== null && !initialFacetSelection.has(activeFacetNodeId)` across `N`, `[Reset]`, and collapsed summary. Row 1 `<form>` (`<input type="search">` + single `[Search]` submit button); Row 2 renders `[Filter (N)]` toggle (`N = count(non-empty submittedFields) + (isFacetModified ? 1 : 0)`) and collapsed single-line truncated summary (omitting both `[Filter (N)]` and summary when the active scope/folder has neither `fields` nor `facets`), plus `[Reset]` / `Restablecer` whenever any query/field draft or submitted value is non-empty or `isFacetModified` is true. Format the collapsed summary as `"<Label>: <value>"` segments joined by `" · "`, appending the selected facet option title only when `isFacetModified` is true (truncated with CSS ellipsis).
  * **Inline panel & facets:** Render `Refine results` `<select>` controls above `Search fields` when `facets` exist (or `Search fields` alone pre-search); populate `initialFacetSelection` with server-reported `active: true` option IDs only on non-facet responses (never overwriting it during facet navigation) and prepend `<option value="">All</option>` (`Todos` in Spanish) when a facet group has no active option; selecting `<option value="">` clears `activeFacetNodeId` and calls `onSelectFacet(null)` to reload the un-faceted search/folder view; clear prior facet selections on new Search; disable `Refine results` with hint copy (`"Press Search to apply field changes"`) whenever `draftQuery`/`draftFields` differ from `submittedQuery`/`submittedFields` (re-enabling if reverted to match).
  * **Inline `410` recovery & EN/ES copy (`locale.langCode === "es"`, matching `drawer_nav.ts`):** `Feed` / `Catálogo`, `Search` / `Buscar`, `Filter` / `Filtrar`, `Reset` / `Restablecer`, `Refine results` / `Refinar resultados`, `Search fields` / `Campos de búsqueda`, `All` / `Todos`, `Press Search to apply field changes` / `Pulsa Buscar para aplicar los cambios`, `This view expired. Return to the feed root.` / `Esta vista expiró. Vuelve al inicio del catálogo.`, `Return to feed` / `Volver al catálogo`, `No matching EPUBs on this page.` / `No hay EPUBs compatibles en esta página.`.

##### 9. `web/src/ui/drawer_nav.ts` & `web/src/ui/app.ts` (Modify)

* **Type / Scope:** TypeScript Drawer Controller & App Coordinator
* **Proposed Changes:**
  * **State wiring & resets:** Wire `SourceBrowseControls` into `NavDrawerController.renderBrowseResults` and `loadBrowse`, retaining `SourceBrowseState` across `renderActiveSection()` DOM rebuilds and calling `reset()` when switching `activeSourceId` or clicking a folder or breadcrumb.
  * **Pagination & facet persistence:** Render **Load more** whenever `nextCursor` is non-empty even when `browseNodes.length === 0`; check `activeFacetNodeId` first in `reloadCurrentBrowse`, `Refresh catalog`, and `Load more` before falling back to search/crumb node so facet pagination and refreshes stay on `GET /v1/browse?node=<option.id>`.
  * **Search dispatch (`app.ts`):** Extend `cb.onBrowsePlugin` / `handleBrowsePlugin` in `app.ts` to accept `scope` + `fields`; dispatch to existing `LongMorseHttpClient.searchPlugin` when `query` or any non-empty `fields` entry is present, and to `LongMorseHttpClient.browsePlugin` otherwise (`(pluginId, language, params: URLSearchParams, signal?, opts?)` in `web/src/adapters/http_client.ts`, unchanged).
  * **Error handling:** Render `HttpStatusError(410, "browse_token_expired")` inline recovery and `429`/`503` inline `browseError` without modifying or clearing offline `Library` records.

##### 10. `web/styles.css` (Modify)

* **Type / Scope:** Client Stylesheet
* **Proposed Changes:** Add mobile-first styles for the two-row search/filter header fitting a `320 px`-wide drawer without horizontal overflow, truncated active summary bar, collapsible inline Filter panel, disabled facet hint, and `410` recovery notice.

##### 11. `web/sw.js` (Modify)

* **Type / Scope:** Service Worker Precache Manifest
* **Proposed Changes:** Add `"./js/ui/source_browse_controls.js"` to `SHELL_URLS` in `web/sw.js` (`web/test/sw_safety.test.ts` scans `web/src/**/*.ts` and verifies precache parity without test changes).

##### 12. `web/test/ui/source_browse_controls.test.ts` (Create) & `web/test/ui/drawer_nav.test.ts` (Modify)

* **Type / Scope:** Node TypeScript UI Unit Tests
* **Proposed Changes:** Verify deduplicated root scope hiding (`<= 1` scope), multi-scope switching (preserving `draftQuery` and clearing field values), folder/breadcrumb/`activeSourceId` resets, omitted `search` fallback for offline/flat-feed sources, two-row layout with single `[Search]` button, filter-only search routing (empty `q`, non-empty `field_*` -> `/v1/search`), empty `nodes` + non-empty `nextCursor` rendering **Load more**, active facet pagination/refresh staying on `/v1/browse?node=<option.id>`, `All` (`""`) facet clearing, unsubmitted-edit guard disabling `Refine results` until submit, summary truncation & `[Reset]`, state preservation across `renderActiveSection()` redraws, EN/ES strings, and `410 browse_token_expired` recovery.

### Verification Plan

* **Compilation/Build:** Run `make build` in `LongMorse` (building `longmorse`, `longmorse-tck`, and `web/dist` assets).
* **Unit Tests:** Run `make test` in `LongMorse` (Go `contracts`, `pluginproxy`, `tck` + Node TypeScript `storage`, `source_browse_controls`, `drawer_nav`, and `sw_safety` suites).
* **Static Analysis & Linting:** Run `make lint` and `make hygiene` in `LongMorse`; verify zero non-public catalog URLs and zero local filesystem paths appear in tracked files.
* **Contract Conformance:** Execute `longmorse-tck` against mock/real plugins declaring optional `BrowseResponse.search` (`scopes[]`, `fields[]`) and `facets[]` as well as legacy plugins omitting `search`.

--------------------------------------------------------------------------------

*Drafted with EGM*
