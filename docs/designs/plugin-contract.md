# LongMorse — Four-Part Plugin Contract Specification

*   **Status:** Implemented (Contract Version 1)
*   **Date:** 2026-12-10
*   **Parent Design:** [LongMorse Initial Technical Design Document](./longmorse-initial-design.md)

--------------------------------------------------------------------------------

## Purpose

This standalone specification defines every runtime boundary between the core `LongMorse` repository (`server core` and `client core`) and external plugin repositories (`server plugin` and `client plugin`). During early development before tagging a stable Contract v1, schemas under `contracts/` may evolve directly across core and plugin repositories without backward-compatibility shims; once Contract v1 is tagged, changes follow explicit schema version bumping.

Every plugin lives in its own dedicated repository containing its `server plugin` and, when client-side stream or local-file parsing is needed, its Web Worker `client plugin` bundle.

--------------------------------------------------------------------------------

## 1. `server core` <-> `server plugin` HTTP Contract (`/v1/*`)

Every `server plugin` listens on HTTP/1.1 inside its container on an `internal: true` Compose network (or `127.0.0.1` for bare-metal development; `unix://` sockets are deferred). `server plugin` containers publish zero public ports and sit strictly behind `server core`.

### Proxy Headers, Redirects, Timeouts & Cookie Isolation
*   On every proxied request, `server core` reads optional inbound `X-LongMorse-Language` (falling back to the first valid BCP-47 tag in `Accept-Language`, then `"en"`), **strips all client-supplied `X-LongMorse-*` headers**, validates the selected language tag against BCP-47 (`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`, defaulting to `"en"` if invalid), and injects server-verified headers (`X-LongMorse-User-Id` omitted when anonymous on `"public"` plugins, `X-LongMorse-Role` set to `"user" | "admin" | "anonymous"`, `X-LongMorse-Core-Doc-Schema`, `X-Request-ID`, and sanitized `X-LongMorse-Language`). `server core` also forwards whitelisted `Cache-Control: no-cache` (exact directive match only) on `/plugins/{id}/api/*` routes so browser hard refreshes or Sources **Refresh** requests trigger upstream revalidation (falling back to cached data on upstream error or rate limiting).
*   On every `server plugin` response, `server core` strips all `Set-Cookie` headers so no plugin can overwrite `server core` session or CSRF cookies on the shared origin.
*   `server core`'s HTTP proxy refuses `3xx` upstream redirects (`CheckRedirect` returns `502 Bad Gateway`), translates `/plugins/{id}/api/browse` -> `/v1/browse`, `/plugins/{id}/api/search` -> `/v1/search`, `/plugins/{id}/api/outline/{workRef...}` -> `/v1/outline/{workRef...}`, and `/plugins/{id}/api/content/{unitId...}` -> `/v1/content/{unitId...}` using Go `net/http.ServeMux`-compatible trailing catch-all path segments for slash-containing `workRef` / `unitId` values (rejecting empty segments, `..`, backslashes, leading `/`, and control characters with `400`), forwards query parameters (`node`, `cursor`, `q`, `scope`, `field_<name>`, and `<pluginId>.<key>` content-variant params) plus HTTP `410` (`browse_token_expired`) and `429`/`503` + `Retry-After` responses, and enforces per-route timeouts and response size caps (`~10s` and `<=2 MB` for metadata/outline/cleanup routes; `~30s` idle timeout and `<=50 MB` for `/v1/content/{unitId...}`). Also `server core` enforces `manifest.id === plugins.json.id` during manifest validation (marking mismatched plugins `"incompatible"`).

### Required & Optional Endpoints
*   `GET /v1/healthz` — returns `200 OK` when ready to serve requests.
*   `GET /v1/manifest` — supports `ETag` / `If-None-Match` (`304 Not Modified`) for lazy TTL + `singleflight` manifest caching by `server core`. Returns plugin metadata, supported document schema range, capabilities, declarative settings schema, and client worker bundle assets:
    ```json
    {
      "apiVersion": 1,
      "id": "sample-text",
      "version": "0.1.0",
      "displayName": "Sample & Plain Text",
      "minCoreDocumentSchemaVersion": 1,
      "maxCoreDocumentSchemaVersion": 1,
      "requiresAuthenticatedUser": false,
      "capabilities": {
        "browse": true,
        "search": true,
        "localExtensions": [".txt"],
        "userCleanup": false
      },
      "settingsSchema": {
        "type": "object",
        "properties": {
          "editionStyle": {
            "type": "enum",
            "scope": "thread",
            "label": { "en": "Edition", "es": "Edición" },
            "dependsOn": "core.language",
            "optionsByValue": {
              "en": [
                { "value": "modern", "label": "Modern Text" },
                { "value": "classic", "label": "Classic Text" }
              ],
              "es": [
                { "value": "actual", "label": "Texto actual" },
                { "value": "clasico", "label": "Texto clásico" }
              ],
              "*": [
                { "value": "default", "label": "Default" }
              ]
            },
            "defaultByValue": { "en": "modern", "es": "actual", "*": "default" }
          },
          "showSectionMarkers": {
            "type": "boolean",
            "scope": "global",
            "presentation": { "annotationType": "marker", "whenFalse": "hide" },
            "label": { "en": "Show section numbers", "es": "Mostrar números de sección" },
            "default": true
          }
        }
      },
      "clientPlugin": {
        "entry": "/v1/client/worker.abc123.js",
        "sha256": "...",
        "assets": ["/v1/client/worker.abc123.js"]
      }
    }
    ```
    *   **Manifest & `clientPlugin` rules (`PluginManifest`):**
        *   Required fields: `apiVersion` (`1`), `id` (matches `^[a-z0-9][a-z0-9-]{1,62}$`), `version` (semver string), `displayName` (non-empty string), `minCoreDocumentSchemaVersion` (integer `>= 1`), `maxCoreDocumentSchemaVersion` (integer `>= minCoreDocumentSchemaVersion`), `requiresAuthenticatedUser` (`boolean`), `capabilities` (`browse: boolean`, `search: boolean`, `localExtensions: string[]` lowercase `".ext"` entries, `userCleanup: boolean`, optional `workOutline?: boolean` defaulting `false` and **required `true`** whenever the plugin emits `acquisition: "on-demand"` nodes, optional `upstreamOAuth?: boolean` defaulting `false` and reserved for [Plugin Upstream OAuth & Keyring Encryption](./plugin-upstream-oauth.md)).
        *   Optional fields: `settingsSchema` (omitted when the plugin has no configurable settings) and `clientPlugin` (`{ entry: string, sha256: string (64 lowercase hex), assets: string[] }`, omitted when `/v1/content/{id}` returns ready-to-play `LongMorseDocument` JSON directly).
    *   **Compatibility gates:** If `minCoreDocumentSchemaVersion` exceeds core's supported `LongMorseDocument` version, or if `requiresAuthenticatedUser: true` conflicts with `visibility: "public"` in `plugins.json`, `server core` logs an error, marks the plugin `"incompatible"`, and refuses to proxy traffic to it.
*   `GET /v1/browse?node={id}&cursor={c}` & `GET /v1/search?q={query}&scope={scopeId}&field_<name>={value}&cursor={c}` — return `BrowseResponse`:
    *   Required: `nodes: BrowseNode[]`. Optional: `nextCursor?: string`, `search?: BrowseSearchCapabilities`, `facets?: BrowseFacetGroup[]` (detailed in [Plugin Contract v1: Scoped Search, Facets & Adaptive Sources UI](./plugin-scoped-search-and-facets.md)).
    *   **Scoped search & hypermedia facets:** Plugins supporting multiple search scopes or template fields emit unified `search: { supported, activeScope?, scopes?: [{ id, label, fields?: [{ name, label, placeholder? }] }] }` (omitting `search` when falling back to `capabilities.search: true`); filter-only searches allow empty `q` when at least one non-empty `field_<name>` is present while unscoped `GET /v1/search?q=<text>` remains valid. Facet filters emit `facets: [{ title, options: [{ id, title, count?, active? }] }]` whose opaque `option.id` tokens route over existing `GET /v1/browse?node=<option.id>`. Expired or evicted navigation tokens return HTTP `410 Gone` with error code `"browse_token_expired"`.
    *   Each `BrowseNode` has required `{ id: string, kind: "group" | "unit", title: string, workId: string, workTitle: string }` and optional `{ subtitle?: string, language?: string (BCP-47), role?: "frontmatter" | "bodymatter" | "backmatter" (defaults to "bodymatter" when omitted), contentType?: string, byteSizeEstimate?: integer, libraryEntry?: boolean, acquisition?: "download" | "on-demand", workRef?: string, canonicalWorkId?: string, canonicalUnitKey?: string, editionLabel?: string, editionDetail?: string, topBarNavDepth?: 0 | 1 | 2 | 3, downloadable?: boolean }`.
    *   **Declarative Library & Acquisition semantics on `BrowseNode`:**
        *   `libraryEntry` identifies whether this node itself represents a Library-addable Work (for instance, an entire edition, a book collection, or a standalone reading, distinct from `/v1/browse` browsing categories such as Authors or Subjects). When omitted, `libraryEntry` defaults to `true` for `kind: "unit"` or deprecated `downloadable: true` nodes, and `false` otherwise. Drill-down child/search `unit` (and nested `group`) nodes belonging to a multi-unit `on-demand` parent Work **must** explicitly set `libraryEntry: false`, `acquisition: "on-demand"`, and `workRef` whenever `workRef !== workId`.
        *   `acquisition` (`"download" | "on-demand"`, defaulting to `"download"`): `"download"` fetches and caches the full Work upfront when Added; `"on-demand"` fetches the compact structural outline via `GET /v1/outline/{workRef...}` when Added and fetches/caches individual units lazily as opened or navigated (requires `capabilities.workOutline: true` in `PluginManifest`).
        *   `workRef` *(optional)*: parent outline reference used for `GET /v1/outline/{workRef...}` on child/search nodes (defaulting to `workId`; on `libraryEntry: true` nodes, `{workRef}` is `BrowseNode.id`, defaulting to `workId`).
        *   `canonicalWorkId` *(optional)*: lowercase stable identifier matching `^[a-z0-9][a-z0-9/_-]{0,127}$` grouping different editions or translations of the same underlying work (for example, `"canon"` or `"classic-epic"`) so `client core` can promote the Core Edition Switcher across Added editions.
        *   `canonicalUnitKey` *(optional)*: lowercase stable unit identifier matching `^[a-z0-9][a-z0-9/_-]{0,127}$` (for example, `"book-1/ch-1"`) pairing equivalent units across works sharing `canonicalWorkId`.
        *   `editionLabel` *(optional)*: `1..64` character label displayed in the Core Edition Switcher (for example, `"ed-a"`; falls back to `workTitle` when omitted).
        *   `editionDetail` *(optional)*: `1..256` character human-readable edition or differentiator summary shown in Sources browse/search results (for example, `"1915 · Illus. Arthur Rackham · 4,070 downloads"`).
        *   `topBarNavDepth` *(optional `0 | 1 | 2 | 3`)*: hint controlling how many outline hierarchy levels `client core` promotes into native `<select>` controls in `#top-bar` (`0` compact title only, `1` unit `<select>`, `2` group + unit `<select>` controls, `3` outer-group + group + unit `<select>` controls). Omitting `topBarNavDepth` falls back to at most `2` (never `3`).
        *   `downloadable` *(deprecated)*: retained temporarily only for backward compatibility with pre-`libraryEntry` manifests; new plugins should declare `libraryEntry` and `acquisition` explicitly.
    *   Nodes honor `X-LongMorse-Language` when a plugin varies catalog labels or browse priority order by UI language.
*   `GET /v1/outline/{workRef...}` *(required when `capabilities.workOutline: true`)* — returns `WorkOutlineResponse` JSON (`Content-Type: application/json`, `<= 2 MB`, `~10s` timeout) describing the full navigable group/unit hierarchy of the `on-demand` Work identified by `{workRef}` (`BrowseNode.id` of the `libraryEntry: true` node or child `BrowseNode.workRef`, defaulting to `workId`), without triggering upstream content downloads:
    *   **Fields:** required `{ workId: string, workTitle: string, nodes: CatalogTreeNode[] }` and optional `{ language?: string (BCP-47), canonicalWorkId?: string, editionLabel?: string, topBarNavDepth?: 0 | 1 | 2 | 3 }`.
    *   Forwards `X-LongMorse-*` headers (using `X-LongMorse-Language` for localized group/unit titles) and any non-presentation `?<pluginId>.<key>=<value>` content-variant parameters. Unknown `{workRef}` values return HTTP `404` using the canonical `{"error": {"code", "message"}}` envelope.
*   `GET /v1/content/{unitId...}` — returns either:
    *   `Content-Type: application/vnd.longmorse.doc+json` (`LongMorseDocument` JSON), OR
    *   an opaque byte stream with its `Content-Type` (such as `application/epub+zip` or `text/plain; charset=utf-8`), forwarded verbatim by `server core` under configured streaming timeouts and size limits.
*   `GET /v1/client/{path...}` — serves pre-built, self-contained, content-hashed ES module/WASM assets for the `client plugin` Web Worker (zero bare npm specifiers). All manifest `clientPlugin.entry` and `clientPlugin.assets[*]` values start with `"/v1/client/"`; in `/api/me/bootstrap`, `server core` rewrites them to `"/plugins/{id}/client/{hash}/{path...}"` where `{hash}` is the lowercase first 16 hex chars of `clientPlugin.sha256`. When proxying `/plugins/{id}/client/{hash}/{path...}`, `server core` validates `{hash}` against its cached manifest (triggering an inline `singleflight` `/v1/manifest` re-probe and returning `410 Gone` `stale_plugin_bundle` on mismatch), strips `/plugins/{id}/client/{hash}`, and proxies to `/v1/client/{path...}`—enforcing strict `javascript`/`wasm` `Content-Type`, `<=5 MB` response cap, `X-Content-Type-Options: nosniff`, immutable caching, and Worker HTTP CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`). An upstream `404` on a hashed asset triggers the same inline `singleflight` `/v1/manifest` re-probe and returns `410 Gone` (`stale_plugin_bundle`) if `clientPlugin` hashes changed, allowing `client core` to refresh `/api/me/bootstrap` and retry at most once automatically.
*   `DELETE /v1/users/{userId}` *(required when `capabilities.userCleanup: true`)* — idempotent endpoint (`200`, `204`, or `404` all count as cleaned) purging all plugin-owned per-user data when `server core` deletes a user or revokes a grant. `server core` invokes this from a durable `plugin_cleanup_outbox` so transient plugin downtime never leaves orphaned user records behind.

### Upstream Politeness & Network Safety inside `server plugin` Services
*   Public-fetching `server plugin` services (for instance, Standard Ebooks allowlisted strictly to `standardebooks.org`) must enforce a bounded LRU disk cache, `singleflight` request deduplication, respectful `User-Agent`, and per-user rate limits.
*   Any future plugin accepting user-supplied remote URLs must enforce post-DNS SSRF blocking (rejecting loopback, RFC1918, link-local/metadata `169.254.0.0/16`, and IPv6 ULA on the initial lookup and every redirect hop).

*(Proposed pass-through device-local plugin credentials (`clientAuth`) are tracked in [Pass-Through Device-Local Plugin Credentials](../plans/pass-through-credentials.md). Future third-party per-user upstream OAuth routes `/v1/auth/*` are specified separately in [Plugin Upstream OAuth & Keyring Encryption](./plugin-upstream-oauth.md), and optional `capabilities.help` / `GET /v1/help` user documentation is specified in [In-App Help & Plugin Documentation](./help-and-documentation.md).)*

--------------------------------------------------------------------------------

## 2. Declarative `settingsSchema` Contract

`client core` renders each plugin's `Source` (`Src`) settings tab strictly from `settingsSchema` (`{ "type": "object", "properties": { "<key>": <FieldSpec> } }`) without executing plugin DOM code:

*   **Localized labels (`LocalizedLabel`):** Every `label` (on a field or an `"enum"` option) accepts either a plain `string` or a BCP-47 locale object (`Record<string, string>`, with `"en"` fallback). Normalize both uniformly when rendering.
*   **Supported field types:** Intentionally restricted to a flat object of primitive fields (nested objects, arrays, and `oneOf`/`allOf` combinators are unsupported):
    *   `"boolean"`: checkbox/switch; required `{ type, scope, label, default: boolean }`.
    *   `"enum"`: `<select>`; required `{ type, scope, label }` plus either static `options: [{ value, label }]` + `default: string`, OR `dependsOn` (`"core.language"` or sibling key) + `optionsByValue: Record<string, { value, label }[]>` + `defaultByValue: Record<string, string>` (each including `"*"` fallback).
    *   `"integer"`: numeric input + slider; required `{ type, scope, label, min: integer, max: integer, step: integer >= 1, default: integer }`.
    *   `"string"`: `<input type="text">`; required `{ type, scope, label, maxLength: integer >= 1, default: string }`, optional `pattern?: string` (ECMA-262 regex).
*   **Explicit scope (`"scope": "thread" | "global"`):**
    *   `"thread"`: Stored inside the active `listening_thread` and cloned when the user creates a new thread.
    *   `"global"`: Stored in `synced_settings.pluginSettings[pluginId]` so toggling a presentation preference applies across all threads for that Source.
*   **Content-variant vs. presentation settings (strict separation) & query-parameter wire contract:**
    *   **Reserved dot-less core query parameters:** Any query parameter name without a `.` is reserved exclusively for core (`node`, `cursor`, `q`, `scope`, `field_<name>`, and future core parameters), keeping dotted `<pluginId>.<key>` unambiguous.
    *   **Content-variant settings (`?<pluginId>.<key>=<value>`):** Non-presentation fields (`field.presentation` absent, e.g., edition selection passed to `/v1/browse`, `/v1/search`, `/v1/outline/{workRef...}`, and `/v1/content/{unitId...}`) are encoded in query strings strictly as `?<pluginId>.<key>=<value>` sorted lexicographically by `<key>` (`"string"`/`"enum"` UTF-8 URL-encoded, `"integer"` base-10 integer string, `"boolean"` `"true"`/`"false"`). Plugins must also encode distinct variants directly into distinct `unitId` values (for example, `en/modern/book-1/ch-1` vs. `en/classic/book-1/ch-1`) so multiple threads reading different editions coexist in IndexedDB without cache collisions.
    *   **Presentation settings (never sent over HTTP):** Plugins emit typed `annotation` `runs` unconditionally inside `LongMorseDocument`. Presentation fields declare `"presentation": { "annotationType": string, "whenFalse": "hide" | "mute" }` (`"hide"` suppresses visual render and keying; `"mute"` renders visually while skipping keying) evaluated by `client core` at render and timeline-compile time—so toggling them works offline across all already-cached books with zero re-parsing.
*   **Reactive visibility (`visibleWhen`):** Any field may declare `"visibleWhen": { "setting": "<key>", "equals": boolean | string | integer }` to show or hide conditional options offline.
*   **Per-Work scoping (`visibleForWork`) and outline refresh (`affectsOutline`):** Any field may declare `"visibleForWork": { "canonicalWorkId": "<id>" }` or `"visibleForWork": { "canonicalWorkIdPrefix": "<prefix>" }` (mutually exclusive) so it is rendered and forwarded in query parameters only when the target Work's `canonicalWorkId` matches (empty or missing `canonicalWorkId` evaluates to `false`; switching to a non-matching Work preserves stored values; child fields referencing a hidden parent via `visibleWhen` or `dependsOn` hide transitively). Non-presentation fields may also declare `"affectsOutline": true` (default `false`) to indicate that changing the setting alters `/v1/outline/{workRef...}` structure on `on-demand` Works, triggering an outline re-fetch instead of a `/v1/browse` variant reload; when `presentation` is also set, `presentation` wins and stays strictly local.

--------------------------------------------------------------------------------

## 3. Versioned `LongMorseDocument` Schema (`schemaVersion: 1`)

`client core` compiles every playable timeline from this domain-agnostic JSON document:

```json
{
  "schemaVersion": 1,
  "pluginId": "standard-ebooks",
  "unitId": "pride-and-prejudice/chapter-1",
  "parserVersion": 1,
  "language": "en",
  "title": "Chapter I",
  "role": "bodymatter",
  "header": {
    "display": "Chapter I",
    "announceInMorse": "Chapter 1"
  },
  "blocks": [
    {
      "blockId": "b-0001",
      "kind": "prose",
      "runs": [
        { "kind": "annotation", "annotationType": "marker", "label": "1", "playability": "visual-only" },
        { "kind": "text", "text": "It is a truth universally acknowledged..." },
        { "kind": "prosign", "prosign": "AR" }
      ]
    }
  ],
  "warnings": []
}
```

*   **Document fields (`LongMorseDocument`):**
    *   Required: `schemaVersion` (`1`), `pluginId`, `unitId`, `parserVersion` (`integer >= 1`), `language` (BCP-47), `title`, `role` (`"frontmatter" | "bodymatter" | "backmatter"`), `blocks: Block[]`, `warnings: string[]` (empty array when none).
    *   Optional: `header?: { display: string, announceInMorse?: string }`.
*   **Block kinds (`Block` discriminated union):** Every block carries a deterministic non-empty `blockId: string` (never a raw array index). No redundant `fallbackText` field is stored:
    *   `{ blockId, kind: "prose", runs: Run[] }`
    *   `{ blockId, kind: "poetry", lines: Run[][] }`
    *   `{ blockId, kind: "heading", level: 1 | 2 | 3 | 4 | 5 | 6, runs: Run[] }`
    *   `{ blockId, kind: "divider" }`
*   **Segmented inline `runs` (`Run` discriminated union):**
    *   `{ kind: "text", text: string }` — ordinary prose/poetry text; `client core` strips `<`/`>` during text normalization so raw markup or mathematical `<`/`>` cannot accidentally key as run-together characters.
    *   `{ kind: "annotation", annotationType: string, label: string, playability: "visual-only" | "keyed" }` — inline annotations live directly inside `runs` so Unicode tokenization updates never drift word-index offsets.
    *   `{ kind: "prosign", prosign: string, display?: string }` — explicit CW prosign run (`prosign` holds `2`–`8` non-whitespace Morse characters without `<`/`>`/`~`, keyed together with zero inter-character spacing and bypassing CW abbreviation substitution; `display` defaults to `<PROSIGN>`). Plugins parsing CW-oriented source formats containing `<...>` prosign markers are responsible for recognizing those markers and emitting `"prosign"` runs explicitly.
*   **Semantic roles & navigation boundaries:** `"frontmatter"`, `"bodymatter"`, and `"backmatter"` (defaulting to `"bodymatter"` when omitted on outline/catalog nodes) let `client core` begin normal work playback at the first `"bodymatter"` unit and keep every unit selectable in the location picker. Automatic `autoAdvance` stops at active parent `group` boundaries (never auto-advancing across sibling groups such as separate books or poems) as well as before `"backmatter"`, whereas explicit user navigation controls (`<`/`>`, `Prev`/`Next`, keyboard navigation) may step across sibling groups within the active `workId` and never cross between separate Library Works.
*   **Forward compatibility:** If `client core` encounters a document whose `schemaVersion` exceeds what it supports (e.g., due to a stale Service Worker or rollback), it refuses to guess unknown block shapes and displays an accessible reload/update prompt.

--------------------------------------------------------------------------------

## 4. `client core` <-> `client plugin` Web Worker Protocol

`client core` owns no HTML, XML, or EPUB parser and exposes **no main-thread `DOMParser` bridge**. Every `client plugin` module is admin-vetted, origin-trusted code executed strictly inside a dedicated Web Worker (zero DOM access, delivered under Worker HTTP CSP `connect-src 'none'`) and bundles whatever parser its format requires.

```mermaid
sequenceDiagram
    participant User
    participant CC as client core (Main Thread + IDB)
    participant CP as client plugin (Isolated Web Worker)
    participant SC as server core -> server plugin

    User->>CC: Download unit/book or pick local file (.epub / .txt)
    alt Network Stream
        CC->>SC: GET /plugins/{id}/api/content/{id}
        SC-->>CC: Raw byte stream + Content-Type
        CC->>CP: postMessage(parseStream, importId, stream/buffer, contentType)
    else Local Device File
        CC->>CP: postMessage(parseLocalFile, importId, File, extension)
    end
    loop Per parsed unit (bounded RAM)
        CP->>CP: Unpack & parse HTML/XHTML inside Worker -> LongMorseDocument
        alt Parse succeeds
            CP-->>CC: postMessage(emitDocument, importId, unitDoc)
            CC->>CC: Gzip via CompressionStream -> write import_staging [importId, unitId]
            CC-->>CP: postMessage(emitAck, importId, unitId)
        else Parse fails, cap exceeded, or cancelImport
            CP-->>CC: postMessage(parseError, importId, code, message)
            CC->>CC: Immediately delete import_staging rows for importId
        end
    end
    CP-->>CC: postMessage(parseComplete, importId, catalogTree)
    CC->>CC: Promote import_staging -> documents & catalog_nodes atomically
```

### Worker `postMessage` & `CatalogTreeNode` Wire Contract

All worker messages use discriminated-union objects keyed by `type`:

*   **Host -> Worker (`ClientToWorkerMessage`):**
    *   `{ type: "parseStream", importId: string, pluginId: string, contentType: string, buffer: ArrayBuffer, metadata: { workId?: string, workTitle?: string, unitId?: string, pluginRef?: string, language?: string, contentSettings?: Record<string, string | number | boolean> } }` *(transfers `buffer` via the `postMessage` Transferable list after `client core` enforces the `<=50 MB` upstream byte cap so Safari, Firefox, and Chrome behave identically without requiring transferable `ReadableStream` support)*.
    *   `{ type: "parseLocalFile", importId: string, pluginId: string, file: File, extension: string, metadata?: { language?: string } }` *(structured-cloned `File`, read incrementally inside the worker via `file.stream()` or `file.slice()`)*.
    *   `{ type: "emitAck", importId: string, unitId: string }`
    *   `{ type: "cancelImport", importId: string }`
*   **Worker -> Host (`WorkerToClientMessage`):**
    *   `{ type: "emitDocument", importId: string, document: LongMorseDocument }`
    *   `{ type: "parseComplete", importId: string, catalogTree: CatalogTreeNode[] }`
    *   `{ type: "parseError", importId: string, code: "invalid_format" | "limit_exceeded" | "cancelled" | "unsupported_encoding" | "internal_error", message: string }`
*   **Hierarchical `CatalogTreeNode` (`WorkOutlineResponse.nodes` & `parseComplete.catalogTree`):**
    *   `{ nodeId: string, kind: "group" | "unit", title: string, workId?: string, workTitle?: string, unitId?: string, pluginRef?: string, canonicalUnitKey?: string, role?: "frontmatter" | "bodymatter" | "backmatter", subtitle?: string, language?: string, byteSizeEstimate?: number, children?: CatalogTreeNode[] }` (`unitId` is required when `kind === "unit"`; `children` is permitted only when `kind === "group"`; omitted `role` defaults to `"bodymatter"`).
    *   Inside `WorkOutlineResponse.nodes`, `workId` and `workTitle` are optional on outline nodes and inherit from the `WorkOutlineResponse` root envelope when omitted (whereas standalone worker `parseComplete.catalogTree` continues setting `workId`/`workTitle` on top-level Work nodes). Every `CatalogTreeNode.nodeId` **must be globally unique across all Works emitted by a plugin** (for example, `<workId>/<groupId>` and `<workId>/<groupId>/<unitSlug>`), enforced by `cmd/longmorse-tck`.
    *   Optional `pluginRef` stores the fetchable path segment for `GET /v1/content/{pluginRef}` when it differs from `unitId`; optional `canonicalUnitKey` pairs aligned units across Editions sharing `canonicalWorkId`. Top-level Works in the user's Library live in IndexedDB `library_works`, while `client core` flattens `CatalogTreeNode` trees into IndexedDB `catalog_nodes` storing derived `parentId: string | null`, `orderIndex: number`, `origin: "local" | "remote"`, and `pluginRef` (set from `CatalogTreeNode.pluginRef`, `BrowseNode.id`, or `metadata.pluginRef` for remote works, or `""` for local imports).

### Worker Rules, Backpressure & Orphan Recovery
*   **ZIP / decompression bounds:** Workers reading archives check compressed size (<=50 MB) and central-directory entry count (<=2,000 entries) upfront, and enforce cumulative uncompressed payload size (<=150 MB) **incrementally per entry** as units stream—aborting immediately on breach without inflating an entire archive in RAM upfront. Each `LongMorseDocument` unit is hard-capped at **<=1 MB JSON** (`~50,000` words of paragraph-grouped `runs`): plugins split oversized plain-text files or chapters at paragraph boundaries into sequential units (`~5,000–10,000` words each), and `client core` rejects any unit exceeding `1 MB` JSON via `parseError`.
*   **Incremental streaming & rollback (`emitDocument` / `emitAck` / `parseError` / `cancelImport`):** Workers emit one parsed `LongMorseDocument` at a time and await `emitAck` (bounded in-flight window of 1) before advancing to the next chapter. `client core` compresses each unit and persists it into a dedicated IndexedDB `import_staging` store keyed by `[importId, unitId]` (promoting rows into `documents` + `catalog_nodes` inside one atomic transaction only on `parseComplete`), so failed re-imports never overwrite previously committed cached documents and bounding peak RAM on iPhones. Workers receive zero presentation settings (since presentation toggles apply at compile/render time). On `parseError`, mid-import `QuotaExceededError`, or user-initiated `cancelImport`, `client core` immediately sends `cancelImport` (if running) and deletes `import_staging` rows for `importId` so aborted imports never leak mobile storage.
*   **Startup orphan sweep:** Incomplete `import_staging` rows left behind only by crashed or closed tabs are pruned on app startup, guarded strictly by Web Locks (`navigator.locks` keyed by `importId`, available across all browsers supporting `CompressionStream`).
*   **Local file extension dispatch:** Loaded `client plugin` workers advertise `localExtensions` (e.g., `[".epub"]`, `[".txt"]`). `client core`'s generic local file picker derives its accepted extensions dynamically from cached `plugin_metadata` (hiding or disabling import if zero Sources advertise handlers) and routes selected files strictly on the device without uploading to `server core`—prompting the user to pick a Source if multiple active Sources claim the same extension.

### Non-Normative Worker Parser Guidance (`htmlparser2` vs. `parse5`)
Because HTML/XML parsing stays strictly inside plugin Web Workers, each plugin chooses the library suited to its source format:
*   **`htmlparser2` (~20–30 KB minified):** Fast streaming SAX-style parser with native `xmlMode: true` support (preserving case, namespaces like `epub:type` / `dc:title`, and self-closing XML tags). Recommended default for EPUB (such as Standard Ebooks XHTML + `container.xml`/`content.opf`/`toc.ncx`) and Atom/OPDS/RSS plugins because one small dependency handles both XML metadata and lenient HTML/XHTML chapters without building a full DOM tree in RAM.
*   **`parse5` (~90–120 KB minified):** Full WHATWG HTML5 spec-compliant tree parser matching browser `DOMParser` recovery on severely malformed HTML (misnested tables, unclosed tags). Recommended only for plugins ingesting messy real-world HTML web pages; note that `parse5` is HTML5-only (lowercases tag names and misparses self-closing XML tags), so XML-based formats still require an XML parser alongside it.

--------------------------------------------------------------------------------

## 5. Cross-Language Validation & Standalone TCK

*   Machine-readable JSON Schemas and valid/invalid golden fixtures live under `contracts/` in the core `LongMorse` repository—restricted strictly to the five external plugin contract boundaries (`LongMorseDocument`, `PluginManifest`, `BrowseResponse`, `SettingsSchema`, `WorkOutlineResponse`)—and are tested by both `go test` and `node:test`. Internal single-repo sync DTOs and `plugins.json` stay outside `contracts/` and are covered by standard core unit and integration tests.
*   Standalone `cmd/longmorse-tck` (built independently from `cmd/longmorse`) runs black-box conformance assertions against any `server plugin` across both public and private plugin repositories:
    *   **CLI flags:** `--url <base-url>` (required `http://...`), `--timeout <duration>` (default `10s`), `--user-id <test-user>` (default `"tck-user-1"`), `--language <bcp47>` (default `"en"`), `--json` (structured report output).
    *   **Conformance test checks:** `GET /v1/healthz` (`200`); `GET /v1/manifest` (JSON Schema validation against `PluginManifest.schema.json` + `SettingsSchema.schema.json`, `ETag`/`If-None-Match` -> `304`, and verifying no outbound `Set-Cookie`); `GET /v1/browse` (`BrowseResponse.schema.json`, descending into at least one group/unit, and requiring `capabilities.workOutline === true` whenever `acquisition: "on-demand"` nodes are emitted); `GET /v1/outline/{workRef...}` (when `capabilities.workOutline: true` or an `acquisition: "on-demand"` `libraryEntry: true` node is discovered in `/v1/browse`, validating against `WorkOutlineResponse.schema.json`, verifying plugin-wide uniqueness of every `CatalogTreeNode.nodeId`, checking unit reachability, and verifying no `3xx`/`Set-Cookie`); `GET /v1/search` (when `capabilities.search: true`); `GET /v1/content/{unitId...}` (`LongMorseDocument.schema.json` when no `clientPlugin`, or non-empty byte stream when `clientPlugin` is present); hashed `/v1/client/*` asset fetches (`sha256` match on `entry`, zero bare npm specifiers, `404` on unknown path); and idempotent `DELETE /v1/users/{userId}` (`200`/`204`/`404`, executed twice when `capabilities.userCleanup: true`).
    *   **Exit codes:** `0` all checks pass; `1` one or more conformance assertions failed; `2` CLI usage error or unreachable target.
