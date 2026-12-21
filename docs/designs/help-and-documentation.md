# LongMorse — In-App Help & Plugin Documentation Design

*   **Status:** Implemented (Plugin Guide Authoring Deferred to Follow-up PRs)
*   **Date:** 2026-12-21
*   **Parent Design:** [LongMorse Initial Technical Design Document](./longmorse-initial-design.md)
*   **Related Specs:** [Four-Part Plugin Contract](./plugin-contract.md), [Open Public Self-Registration Plan](../plans/open-self-registration.md), [Plugin Authoring Guide](../plugins/authoring-guide.md)

--------------------------------------------------------------------------------

## Purpose & Scope

Prior to opening general public self-registration, **Menu → Help & About** must ship complete, accessible, offline-ready user documentation covering both core LongMorse controls and any authorized Source plugins installed on the server.

Key goals:
*   **Single Markdown source of truth:** Core and plugin authors maintain normal Markdown user guides without writing duplicate HTML or hardcoded UI strings.
*   **Same happy path for core and plugins:** Both `client core` and external `server plugin` services compile Markdown at build time via `longmorse-tck` into the same strict declarative `HelpDocument` JSON AST.
*   **First-open offline completeness:** Core help bundles are embedded and pre-cached with the PWA shell, and plugin help is eagerly cached into IndexedDB right after `/api/me/bootstrap` succeeds online so opening **Help & About** for the first time while offline still shows complete documentation.
*   **Mobile-first & WCAG 2 conformant:** Zero raw HTML injection, native collapsible `<details>` sections on `##` headings, and shared dark/light/typography theming.

--------------------------------------------------------------------------------

## 1. Shared Declarative `HelpDocument` Schema (`contracts/`)

When implemented, `contracts/schemas/HelpDocument.schema.json` defines the shared AST produced at build time from Markdown (and validated in both Go `longmorse-tck` and TypeScript unit tests):

*   `schemaVersion`: `1`
*   `language`: BCP-47 tag (e.g., `"en"`, `"es"`)
*   `title` *(optional)*: non-empty document title string (`# Heading`)
*   `intro` *(optional)*: array of `HelpBlock` items rendered before the first `##` section
*   `sections`: ordered array of `{ id: string, title: string, blocks: HelpBlock[] }`
*   `HelpBlock` discriminated union (intentionally small, flat, mobile-readable):
    *   `{ kind: "paragraph", runs: HelpRun[] }`
    *   `{ kind: "list", ordered: boolean, items: HelpListItem[] }` *(where each `HelpListItem` has `{ runs: HelpRun[], children?: { ordered: boolean, items: HelpListItem[] } }` for nested lists)*
    *   `{ kind: "note", tone: "info" | "warning", runs: HelpRun[] }`
*   `HelpRun` discriminated union:
    *   `{ kind: "text", text: string }`
    *   `{ kind: "strong", text: string }`
    *   `{ kind: "code", text: string }`
    *   `{ kind: "link", text: string, href: string }` *(restricted strictly to `https://` URLs; rendered with `target="_blank"` and `rel="noopener noreferrer"`, never `javascript:` or arbitrary HTML)*

`client core` renders every `HelpDocument` strictly with `createElement` / `textContent` — zero `innerHTML`, zero runtime Markdown parser, and zero outer CSP changes.

--------------------------------------------------------------------------------

## 2. Shared Markdown Authoring & `longmorse-tck` Compiler Happy Path

### Core Authoring
*   Author one concise Markdown file per supported UI language (Initially only `docs/user/guide.md` for English, later `docs/user/guide.es.md` for Spanish, similar for other languages when added. If UI language is not available fall back to English. Revisit splitting into topic files only if a single file grows too large to navigate comfortably).
*   `make build` (and Stage 2 of `deploy/Containerfile.core`) builds `longmorse-tck` and compiles `docs/user/guide.md` → `web/dist/help/en.json` before building `cmd/longmorse` (embedded via `web/embed.go` and listed in `SHELL_URLS` inside `web/sw.js`).

### Shared Tooling in `cmd/longmorse-tck`
To avoid requiring Node.js in Go, Rust, Python, or other plugin repositories, the Markdown → `HelpDocument` compiler lives in `cmd/longmorse-tck` (exposed as subcommands alongside conformance testing):
*   `longmorse-tck help compile --input docs/help.en.md --lang en --output dist/help/en.json`
    *   Maps each `##` heading to a collapsible `sections[]` entry, enforces the supported Markdown subset, rejects unsafe URL schemes or raw HTML tags, and validates the output against `HelpDocument.schema.json`.
*   `longmorse-tck help validate --input dist/help/en.json`
*   [Plugin Authoring Guide](../plugins/authoring-guide.md) documents this exact `longmorse-tck help compile` + `GET /v1/help` workflow as the standard happy path for plugin authors.

--------------------------------------------------------------------------------

## 3. Plugin Help Contract (`capabilities.help` & `GET /v1/help`)

Keeping plugin help separate from `/v1/manifest` avoids bloating `/api/me/bootstrap` with multi-language documentation while preserving a simple, opt-in interface:

*   **Manifest capability (`PluginManifest`):** Optional `capabilities.help?: boolean` (defaults `false` so existing/minimal plugins need no changes).
*   **Plugin endpoint (`GET /v1/help`):** Implemented when `capabilities.help: true`.
    *   Honors `server core`-injected `X-LongMorse-Language` (falling back cleanly to the plugin's default language such as `"en"`).
    *   Supports `ETag` / `If-None-Match` (`304 Not Modified`).
    *   Returns `HelpDocument` JSON (`Content-Type: application/vnd.longmorse.help+json` or `application/json`, capped at **`<= 64 KB`**).
*   **`server core` Proxy (`GET /plugins/{id}/api/help`):**
    *   Enforces `CanAccessPlugin` (returning non-enumerating `404` for unauthorized or `"admin-gated"` plugins so privileged plugin documentation never leaks).
    *   Strips `Set-Cookie`, refuses `3xx` redirects, and forwards sanitized headers identically to `/plugins/{id}/api/*`.
*   **TCK Conformance:** When `capabilities.help === true`, `longmorse-tck` fetches `GET /v1/help` and validates the response against `HelpDocument.schema.json`.

--------------------------------------------------------------------------------

## 4. Eager Offline Caching in `client core`

Opening **Help & About** for the first time while disconnected must provide the complete help experience:

1.  **Core help (`sw.js`):** Pre-cached in `longmorse-shell-<tag>` alongside shell HTML/CSS/JS so core docs are offline-ready immediately after first page load.
2.  **Plugin help (IndexedDB `plugin_metadata`):**
    *   Extend `PluginMetadataRecord` in IndexedDB with `helpByLocale?: Record<string, { pluginVersion: string; etag?: string; doc: HelpDocument }>`.
    *   Whenever `/api/me/bootstrap` completes online (or when the user switches UI language while online), for each authorized ready plugin declaring `capabilities.help: true` whose cached `helpByLocale[uiLocale]` is missing or has `pluginVersion !== plugin.version`, `client core` eagerly fetches `GET /plugins/{id}/api/help` in the background (non-blocking, bounded concurrency, ignoring transient errors without disrupting playback).
    *   When `Help & About` opens offline (or online), `client core` reads cached core help + cached `helpByLocale[uiLocale]` (falling back to cached `"en"` if present) directly from local storage with zero network dependency.
    *   On plugin removal or deactivation from `plugins.json`, unauthorized plugins are omitted from `Help & About`.

--------------------------------------------------------------------------------

## 5. Mobile-First Collapsible UI

*   **Collapsible layout inside `#nav-panel-about`:**
    *   Render each `##` section of the active core `HelpDocument` as a native `<details class="help-section">` with `<summary>` (expanding the first section by default and collapsing the rest for quick scanning on mobile viewports).
    *   Follow with a **Sources** subheading rendering one collapsed `<details>` per authorized plugin that provides a cached/loaded `HelpDocument`, plus an **About / License** footer (app version, accessibility bug-report instructions, MIT license).
    *   Optionally surface a compact help button on **Settings → Source** that opens `#nav-drawer` directly to that Source's help `<details>` element.
