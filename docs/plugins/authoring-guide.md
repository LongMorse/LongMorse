# LongMorse Plugin Authoring Guide

External LongMorse Sources ("server plugins" + optional "client plugin" Web Workers) integrate with `longmorse` strictly over LongMorse's HTTP + Web Worker contract. Core never bundles source-specific code.

For complete wire schemas and limits, read [Four-Part Plugin Contract](../designs/plugin-contract.md) and inspect the canonical JSON Schemas under [contracts/schemas/](../../contracts/schemas/).

---

## Architecture Overview

A LongMorse plugin consists of up to two halves:

1.  **Server Plugin (`server plugin`):** A standalone HTTP/1.1 service attached to an isolated internal container network (`internal: true`) implementing `/v1/*`.
2.  **Client Plugin (`client plugin`, optional):** An ES module Web Worker served from the server plugin under `/v1/client/*` (compiled to zero bare npm specifiers) that parses streamed archives (`parseStream`) or local user files (`parseLocalFile`) offline inside the browser.

If a Source already returns JSON `application/vnd.longmorse.doc+json` directly from `/v1/content/{id}`, it does not need a `client plugin` unless it also supports local file imports.

---

## Step 1: Implement `/v1/*` Endpoints

`server core` strips inbound `X-LongMorse-*` headers (except forwarding whitelisted `Cache-Control: no-cache` on `/plugins/{id}/api/*`), authenticates/authorizes the caller via `CanAccessPlugin`, and injects:
*   `X-LongMorse-User-Id` *(omitted when anonymous on a `"public"` plugin)*
*   `X-LongMorse-Role` (`"user" | "admin" | "anonymous"`)
*   `X-LongMorse-Core-Doc-Schema` (currently `1`)
*   `X-LongMorse-Language` (validated BCP-47 tag, fallback `"en"`)
*   `X-Request-ID`

Never emit `3xx` redirects or `Set-Cookie` headers from a plugin (`server core` rejects redirects with `502` and strips `Set-Cookie`).

### Required & Capability-Gated Routes

1.  **`GET /v1/manifest`** *(required, validated against `PluginManifest.schema.json`)*:
    *   `id` must match the `id` in `longmorse`'s static `plugins.json` (otherwise `longmorse` marks the plugin `"incompatible"`).
    *   `minCoreDocumentSchemaVersion`: set to `1`.
    *   `capabilities`: `{ browse, search, localExtensions, userCleanup, workOutline?, upstreamOAuth? }` (set `workOutline: true` if any `/v1/browse` or `/v1/search` node declares `acquisition: "on-demand"`).
    *   `settingsSchema` *(optional, validated against `SettingsSchema.schema.json`)*.
    *   `clientPlugin` *(required if any `localExtensions` or streamed binary content is returned)*: `{ entry: "/v1/client/...", sha256: "<64-hex>", assets: ["/v1/client/..."] }`. No `..`, backslashes, or query strings are permitted.
    *   *(Proposed, not yet implemented: optional `clientAuth` pass-through credentials are tracked in [Pass-Through Device-Local Plugin Credentials](../plans/pass-through-credentials.md).)*
    *   Support `ETag` and `304 Not Modified`.
2.  **`GET /v1/browse`** *(when `capabilities.browse == true`, validated against `BrowseResponse.schema.json`)*:
    *   Accept optional `?node=...` and `?cursor=...` plus content-variant params (`?<pluginId>.<key>=<value>`); when `Cache-Control: no-cache` is present, revalidate cached upstream feeds if possible (falling back to cached data on upstream error or rate limiting).
    *   Return `{ "nodes": [...], "nextCursor"?: "..." }` where each node has required `id`, `kind` (`"group" | "unit"`), `title`, `workId`, `workTitle`, plus optional declarative Library/navigation metadata:
        *   `libraryEntry` (`boolean`, defaults to `true` on `kind: "unit"` or deprecated `downloadable: true`, `false` otherwise; child/search units inside an `on-demand` multi-unit parent Work **must** explicitly set `libraryEntry: false`, `acquisition: "on-demand"`, and `workRef` when different from `workId`).
        *   `acquisition` (`"download" | "on-demand"`, defaults to `"download"`).
        *   `workRef` *(optional outline ref on child/search nodes, defaulting to `workId`; on `libraryEntry: true` nodes, `{workRef}` is `BrowseNode.id`)*.
        *   `canonicalWorkId` / `canonicalUnitKey` *(lowercase `^[a-z0-9][a-z0-9/_-]{0,127}$` alignment slugs)*, `editionLabel` (`1..64` chars), `topBarNavDepth` (`0 | 1 | 2 | 3`; must be explicitly set to `3` to promote outer-group + group + unit dropdowns in `#top-bar`), and `role` (`"frontmatter" | "bodymatter" | "backmatter"`, defaulting to `"bodymatter"`). (`downloadable` is deprecated in favor of `libraryEntry` + `acquisition`.)
3.  **`GET /v1/search`** *(when `capabilities.search == true`, same `BrowseResponse` JSON)*:
    *   Read `?q=...` and optional `?cursor=...`.
4.  **`GET /v1/outline/{workRef...}`** *(required when `capabilities.workOutline == true`, validated against `WorkOutlineResponse.schema.json`)*:
    *   Accept `{workRef}` (`BrowseNode.id` of the `libraryEntry: true` node or child `workRef`, defaulting to `workId`) plus `?<pluginId>.<key>=<value>` and `X-LongMorse-Language`, returning `{ workId, workTitle, language?, canonicalWorkId?, editionLabel?, topBarNavDepth?, nodes: CatalogTreeNode[] }` cleanly from metadata (`<= 2 MB`, zero heavy content egress).
    *   Outline child nodes inherit `workId` and `workTitle` from the response root envelope when omitted (with omitted `role` defaulting to `"bodymatter"`), may declare `canonicalUnitKey` and `pluginRef`, and **must** use globally unique `CatalogTreeNode.nodeId` values across all Works emitted by your plugin.
5.  **`GET /v1/content/{unitId...}`** *(supports multi-segment `/` IDs)*:
    *   Return either JSON `LongMorseDocument` (`Content-Type: application/vnd.longmorse.doc+json`, validated against `LongMorseDocument.schema.json`, `<= 1 MB`) OR an archive/binary stream (`<= 50 MB`, streamed incrementally inside the browser Worker). *(Note: a plugin that declares `clientPlugin` for local file imports or streamed archives can still return ready `application/vnd.longmorse.doc+json` documents directly from `/v1/content/{unitId...}` for browseable units.)*
    *   **CW prosigns in document text:** `client core` strips `<` and `>` from ordinary `{ "kind": "text" }` runs. If your Source parses CW-focused texts that intentionally encode `<...>` prosigns (e.g., `<AR>`, `<SK>`, `<AA>`), parse them inside the plugin and emit `{ "kind": "prosign", "prosign": "AR", "display": "<AR>" }` runs (`2`–`8` characters, no whitespace/`<`/`>`/`~`) so `client core` keys them without inter-character spaces.
6.  **`GET /v1/client/{path...}`** *(when `clientPlugin` is present)*:
    *   Serve ES module `.js`/`.mjs` (`application/javascript`) and `.wasm` (`application/wasm`) files (`<= 5 MB` each). `server core` rewrites URLs to `/plugins/{id}/client/{sha256_prefix16}/...` and adds CSP `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`.
7.  **`DELETE /v1/users/{userId}`** *(when `capabilities.userCleanup == true`)*:
    *   Must be **idempotent**: delete any per-user upstream data and return `200`, `204`, or `404` whether the user existed or was already cleaned up.
8.  **`GET /v1/help`** *(when `capabilities.help == true`, validated against `HelpDocument.schema.json`)*:
    *   Compile your Markdown user guide at build time using `longmorse-tck`:
        ```sh
        longmorse-tck help compile --input docs/help.en.md --lang en --output dist/help/en.json
        longmorse-tck help validate --input dist/help/en.json
        ```
    *   Honors `X-LongMorse-Language` (falling back cleanly to a default language such as `"en"`), supports `ETag` / `If-None-Match` (`304 Not Modified`), and returns `HelpDocument` JSON (`Content-Type: application/vnd.longmorse.help+json` or `application/json`, `<= 64 KB`).

---

## Step 2: Declare Content-Variant & Presentation `settingsSchema`

Every configurable Source setting specifies `scope` (`"thread"` or `"global"`) and `label` (string or BCP-47 map such as `{ "en": "...", "es": "..." }`):

*   **Content-variant settings** (no `presentation` property): forwarded automatically by `client core` as sorted query parameters `?<pluginId>.<key>=<value>` on `/v1/browse`, `/v1/search`, `/v1/outline/{workRef...}`, and `/v1/content/*`.
*   **Presentation toggles** (`presentation: { "annotationType": "<type>", "whenFalse": "hide" | "mute" }`): evaluated strictly offline in `client core` without re-downloading Works (`"hide"` suppresses visual render and keying while retaining underlying annotation anchors for edition place holding; `"mute"` displays the inline label visually while suppressing Morse keying).
*   Use `"dependsOn": "core.language"` on `enum` fields to swap option sets and defaults when the listener switches reading language, and `"visibleWhen": { "setting": "<key>", "equals": <val> }` for conditional inputs.
*   Use `"visibleForWork": { "canonicalWorkId": "<id>" }` or `{ "canonicalWorkIdPrefix": "<prefix>" }` (mutually exclusive) to scope a setting to matching Works in both the UI and outgoing query parameters, and `"affectsOutline": true` (default `false`) on non-presentation fields whose changes alter `/v1/outline/{workRef...}` structure for `on-demand` Works.

---

## Step 3: Build the `client plugin` Web Worker

Compile your worker as a single ES module bundle (or relative `./` imports also listed in `manifest.clientPlugin.assets`) with **zero bare package specifiers** (e.g. never `import ... from "epubjs"` directly at runtime; bundle dependencies in during build).

Handle `ClientToWorkerMessage` and obey strict `1`-in-flight backpressure:

1.  Receive `parseStream` (`ArrayBuffer` + `contentType` + `metadata`) or `parseLocalFile` (`File` + `extension`).
2.  For each section/unit produced, post `{ type: "emitDocument", importId, document }` (`schemaVersion: 1`, valid `blocks`, serialized UTF-8 JSON `<= 1 MB`) and **pause parsing until** `client core` replies with `{ type: "emitAck", importId, unitId }` (after gzip-compressing and writing to `import_staging`).
3.  On archive decompression, enforce `<= 50 MB` compressed input, `<= 150 MB` total uncompressed bytes, and `<= 2,000` archive entries (rejecting with `{ type: "parseError", importId, code: "limit_exceeded", message }`).
4.  Post `{ type: "parseComplete", importId, catalogTree }` at the end so `client core` promotes all staged documents and catalog nodes atomically.
5.  Stop promptly on `{ type: "cancelImport", importId }` or errors (`invalid_format`, `limit_exceeded`, `unsupported_encoding`, `cancelled`, `internal_error`).

---

## Step 4: Verify Conformance with `longmorse-tck`

Before integrating into a Compose stack, validate your live plugin server with the standalone Plugin Conformance Test Kit:

```sh
CGO_ENABLED=0 go build -o longmorse-tck ./cmd/longmorse-tck
./longmorse-tck --url http://127.0.0.1:8081 --language en
```

`longmorse-tck` verifies:
*   `/v1/manifest`, `/v1/browse`, `/v1/search`, `/v1/outline/{workRef...}` (when `capabilities.workOutline: true` or `on-demand` `libraryEntry` nodes exist, including plugin-wide `nodeId` uniqueness), and `/v1/content/*` JSON against the canonical `contracts/schemas/*.schema.json` Draft 2020-12 schemas.
*   No `3xx` redirects or outbound `Set-Cookie` headers on any `/v1/*` route.
*   Declared `/v1/client/*` SHA-256 hashes, valid JS/WASM MIME types, and zero bare ESM specifiers.
*   Idempotent `DELETE /v1/users/{userId}` cleanup behavior.
*   `/v1/help` schema validity, `<= 64 KB` cap, and `ETag` / `304` handling when `capabilities.help: true`.

Once `./longmorse-tck` exits `0`, add the plugin entry to `plugins.json`, add its endpoint pattern to `LONGMORSE_PLUGIN_URL_ALLOWLIST`, and run `longmorse admin plugin status --refresh` (or grant access with `longmorse admin grant add`).

---

## Step 5: Set Up Repository Automation (CI, Releases & Containers)

Every LongMorse plugin repository should include the standard `Makefile` targets and three GitHub Actions workflows so new plugins match core and existing plugins (`LongMorse-Text`, `LongMorse-EPUB`):

*   **`Makefile` targets:**
    *   `hygiene` — fails if tracked files contain workstation-specific user home directory paths.
    *   `lint` — checks `gofmt -l .`, `go vet ./...`, and `golangci-lint run ./...` (if the plugin embeds a compiled client worker, depend on `web-build` first).
    *   `test` — runs Go unit tests (`go test -race -count=1 -cover ./...`) plus TypeScript typecheck/tests when the plugin ships a client worker.
    *   `build` — compiles static `CGO_ENABLED=0` binaries.
    *   `container` — builds the local image via `podman build -f Containerfile .`.
*   **`.github/workflows/ci.yml`** (runs on `push` and `pull_request` to `main`):
    *   `lint-and-hygiene` job: `actions/checkout@v4` (`fetch-depth: 0`), `actions/setup-go@v5` (`go-version: "1.27"`), `make hygiene`, `gofmt -l .`, `go vet ./...`, `golangci/golangci-lint-action@v7` (`version: v2.16.0`), and per-commit checks for intermediate PR commits.
    *   `unit-tests` job: runs Go unit tests (`go test -count=1 -cover ./...` or `-race` when appropriate) and `make build`.
    *   If the plugin ships a TypeScript client worker (like `LongMorse-EPUB`), also add `actions/setup-node@v4` (`node-version: "26"`, `cache: "npm"`), run `npm ci && npm run build:worker` before linting/Go tests, and run `npm run typecheck && npm run test:coverage` in `unit-tests`.
*   **`.github/workflows/release.yml`** (runs on `push` of `v*` tags, `permissions: contents: write`):
    *   Builds static `CGO_ENABLED=0 GOOS=linux` binaries for both `amd64` and `arm64` into `dist-release/` (building the worker bundle first if embedded).
    *   Generates `dist-release/SHA256SUMS` via `sha256sum * > SHA256SUMS`.
    *   Publishes the GitHub Release via `gh release create "${GITHUB_REF_NAME}" dist-release/* --generate-notes`.
*   **`.github/workflows/container.yml`** (runs on `push` of `v*` tags, `permissions: contents: read, packages: write`):
    *   Builds and pushes multi-arch (`linux/amd64,linux/arm64`) images from `Containerfile` to `ghcr.io/${{ github.repository }}` tagged with `type=ref,event=tag`.

Copy the matching workflow files from `LongMorse-Text` (pure Go) or `LongMorse-EPUB` (Go + TypeScript worker) and replace the binary name and `cmd/...` path.
