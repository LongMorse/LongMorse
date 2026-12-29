# LongMorse — Initial Technical Design Document

*   **Author:** Michael K Johnson
*   **Status:** Implemented (Initial Design Baseline — subsequent additions are tracked in their own design and plan documents)
*   **Date:** 2026-12-11
*   **Related Documents:**
    *   [Four-Part Plugin Contract](./plugin-contract.md) — HTTP `/v1/*`, `LongMorseDocument` v1, declarative `settingsSchema`, Web Worker streaming protocol, and standalone `cmd/longmorse-tck`.
    *   [Plugin Contract v1: Scoped Search, Facets & Adaptive Sources UI](./plugin-scoped-search-and-facets.md) — Additive `BrowseResponse.search` scopes/fields, `BrowseResponse.facets`, `field_<name>` params, and `410 browse_token_expired`.
    *   [Admin Web UI & HTTP Admin API](./admin-web-ui.md) — `/admin/` Web UI, HTTP/CLI parity testing, and nginx `location ^~ /admin` configuration.
    *   [In-App Help & Plugin Documentation](./help-and-documentation.md) — Markdown-compiled core user guide, `HelpDocument` v1, `longmorse-tck help`, `GET /v1/help`, and **Help & About**.
    *   [Plugin Upstream OAuth & Keyring Encryption](./plugin-upstream-oauth.md) — Unimplemented reference design for future third-party plugin OAuth, at-rest keyrings, and TOTP 2FA secret storage (`mfa_factors`).
    *   [Pass-Through Device-Local Plugin Credentials](../plans/pass-through-credentials.md) — Proposed `clientAuth` / `X-LongMorse-Plugin-Auth` device-local credential forwarding (requires design and use case validation).
    *   [Client UI Shape & State](../plans/client-ui-and-state.md) — Three-bucket preference inventory, three-way `412` diff, Thread UI, single-profile IndexedDB stores, and 5-tab Settings layout.
    *   [Engineering Standards & Testing Strategy](../plans/engineering-standards.md) — Error handling, linters, mocking policy, coverage targets, storage portability, and contributor policies.
    *   [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md) — Explicit `Create` file list, pinned Go/Node/TS toolchains with dependency rationales, CI/release workflows, Compose/nginx/Caddy/`systemd` templates, backup/restore runbooks, and verification commands.
    *   [Core HTTP API, Store & CLI Plan](../plans/core-api-and-cli.md) — Env/CLI flags, canonical named Go constants, HTTP JSON wire contracts, error envelope, `internal/store`/`admin.Service` interfaces, SQLite indexes, and CLI grammar.
    *   [CW Engine Generalization & Predecessor Porting Plan](../plans/cw-engine-and-porting.md) — Direct-port vs. generalized `client core` modules, proven `<=64 MB` WAV rolling-chunk RAM window, `LongMorseDocument` timeline compilation rules, BCP-47 fallback, and `sw.js` deltas.
    *   [Open Public Self-Registration Plan](../plans/open-self-registration.md) — Opt-in registration, SMTP verification/recovery separation, anti-abuse limits, and default restricted plugin tier.

---

## Overview

LongMorse is an MIT-licensed, self-hostable Progressive Web App (PWA) and lightweight backend for listening to long-form text in real-time Morse code (CW) with a synchronized word-by-word transcript. Its source code lives in a public Git repository, with a hosted deployment at `longmorse.net` while remaining straightforward for other operators to self-host.

LongMorse generalizes a prior single-source, local-only Morse web player into a multi-source reading platform. It preserves the TypeScript CW engine (selectable Web Audio and buffered WAV synthesis for mobile playback, PARIS timing with Farnsworth spacing, raised-cosine tone shaping, lag-synced transcript reveal with after-word or early-expose modes, sentence and word scrubbing, dimmed carryover context, independent named listening threads, and multilingual UI and CW abbreviations) while removing all hardcoded content sources from the core application.

The **LongMorse core repository holds `server core`, `client core`, plugin `contracts/`, and the standalone `cmd/longmorse-tck` Plugin Conformance Test Kit (TCK) binary**, while **each plugin lives in its own repository holding both its `server plugin` and its `client plugin`**. Four runtime components divide responsibilities:

*   **`server core`:** A single Go static binary (`cmd/longmorse`, packaged in container `longmorse-core` on `FROM scratch`/distroless) listening on `:8080`. It handles authentication, user self-service, SQLite persistence (users, sessions, per-user plugin grants, sync state, and durable user-cleanup outbox), static read-only `plugins.json` registration, online snapshots/backups, an internal `admin.Service` exposed via CLI administration and the `/admin/` Web UI ([Admin Web UI](./admin-web-ui.md)), static delivery of `client core` and authorized `client plugin` modules, and HTTP proxying to `server plugin` services over a private Compose network.
*   **`server plugin`:** An external service maintained in its own repository and deployed alongside `server core` via `podman-compose` / `docker-compose` on an `internal: true` container network (never exposed directly to the internet). It provides catalog metadata, upstream fetching and caching, streaming content bytes or structured documents, its matching `client plugin` bundle (if any), and optional plugin-owned storage.
*   **`client core`:** The zero-framework TypeScript PWA running in the browser. It owns the CW engine, timeline compilation and scrubbing, transcript rendering, navigation and 5-tab responsive Settings UI (using `"Source"` as the consistent user-facing term), a dynamic local file importer, a compressed single-profile IndexedDB database, offline Service Worker caching, and three-bucket persistence/sync (device-local, global-synced, and per-thread persistence).
*   **`client plugin`:** An optional bundled JS/WASM module delivered through `server core` behind per-user authorization and executed strictly inside an isolated Web Worker (zero DOM access). It performs its own XML/HTML/archive parsing inside the worker and incrementally streams parsed `LongMorseDocument` units into `client core`'s on-device catalog.

This separation supports both open-source public sources (starting with a minimal sample + `.txt` plugin and a Standard Ebooks OPDS/EPUB plugin) and private, admin-gated plugins (supporting the varying structures typical of both secular and religious works) without coupling `server core`, `client core`, or public documentation to any private source.

## Terminology

### External Domain Terms

*   **PARIS timing:** International 50-dit-per-word Morse speed calibration (ITU-R M.1677).
*   **Farnsworth spacing:** Sending characters at full speed while proportionally stretching inter-character and inter-word spacing per Jon Bloom (KE3Z)'s [ARRL Farnsworth Timing Standard (PDF)](https://www.arrl.org/files/file/Technology/x9004008.pdf).
*   **Raised-cosine tone shaping:** Smoothing Morse dit/dah rise and fall edges with a raised-cosine ([Hann](https://en.wikipedia.org/wiki/Hann_function)) amplitude envelope to suppress audible key clicks.
*   **Head-copy:** Comprehending Morse code mentally in real time without writing characters down.
*   **OPDS:** [Open Publication Distribution System](https://opds.io/), an Atom-based ebook catalog feed protocol.

### LongMorse Internal Terms

*   **Playable unit (`unit` / `unitId`):** A single self-contained `LongMorseDocument` compiled into one continuous CW timeline (for example, one book chapter, article, or `.txt` file).
*   **Work (`workId`, `workTitle`):** A plugin-declared logical reading container (for instance, an entire edition, canon, ebook, or standalone text) Added to `client core`'s on-device Library `library_works` and `catalog_nodes` (distinct from `/v1/browse` categories such as Authors or Subjects).
*   **Aligned editions (`canonicalWorkId`, `canonicalUnitKey`, `editionLabel`):** Added Library Works sharing a normalized `canonicalWorkId` whose equivalent units share `canonicalUnitKey`, enabling `client core`'s unified Edition Switcher to swap editions while preserving structural intra-unit place holding.
*   **Acquisition mode (`acquisition: "download" | "on-demand"`, `libraryEntry`):** Plugin-declared `BrowseNode` contract separating Library-addable entries (`libraryEntry: true`) and acquisition behavior—eager upfront unit download (`"download"`) versus instant outline Add via `GET /v1/outline/{workRef...}` with lazy per-unit fetch-and-cache (`"on-demand"`).
*   **Listening thread:** A named, independently tracked reading session holding its own Source/Work/unit position, CW speed/pacing, transcript reveal timing, auto-advance limit, and thread-scoped Source choice (where `LongMorseDocument.language` drives CW abbreviations without mutating UI locale).
*   **Single-profile library:** One browser-profile IndexedDB database (`library_works`, `catalog_nodes`, `documents`, `import_staging`, `plugin_metadata`, `threads`, `device_settings`, `synced_settings`, `sync_outbox`) shared across anonymous and signed-in sessions on the device, avoiding hidden per-user partitions while tagging synced threads with `syncedOwnerUserId` so account switches never leak threads across users.
*   **Three-bucket state:** Splitting client persistence into `device_settings` (device-local only, never synced), `synced_settings` (account-global preferences synced latest-wins), and `listening_thread` records (stored in IndexedDB `threads` and SQLite `listening_threads`; synced per-thread for remote works and kept local-only for local works).
*   **Lag-synced transcript reveal (`after-word` / `early-expose`):** Revealing each word in the visual transcript slightly *after* it finishes keying (testing head-copy) or briefly *before* it keys (learning/preview mode).
*   **Dimmed carryover context:** Showing trailing lines from the previous unit dimmed above the current unit's transcript across unit transitions.
*   **Structural CW separators:** User-configured Morse prosigns (compositional `<...>` notation of `2`–`8` Morse characters keyed without inter-character spaces, such as `<AA>`, plus `=`, `==`, and `~` 7-dit pauses; default paragraph `"=="`, default poetry `"<AA>"`) sounded at paragraph or poetry line breaks.
*   **CW abbreviations:** Optional per-language shorthand word substitutions keyed during playback.
*   **Typed inline annotations:** Structured non-prose runs inside a `LongMorseDocument` (section markers, footnote callouts, speaker labels) tagged visual-only or keyed.
*   **Content-variant vs. presentation settings:** Source settings selecting distinct cached editions/variants (encoded by plugins into distinct `unitId` values) versus visual/keying toggles applied to typed inline annotations offline at compile/render time.

## The Problem

Amateur radio operators learning or maintaining conversational CW head-copy speed lack a general-purpose, mobile-friendly long-form Morse reader that matches how people actually listen to books, articles, and personal texts:

1.  **Single-source lock-in:** The predecessor single-source Morse player hardcodes one content source, one fixed two-level hierarchy (book and chapter), domain-specific inline markers, and coupled settings into its core types, storage, and UI. Supporting diverse long-form material—such as public-domain EPUB ebooks, local plain-text files, future RSS/Atom feeds, or private admin-gated collections—requires decoupling content acquisition, structure, and parsing from the CW engine itself.
2.  **Brittle auth and poor offline PWA continuity:** Protecting a static web player with HTTP Basic Auth forces frequent re-authentication in mobile PWAs, provides no per-user access control for restricted plugins, and offers no cross-device sync for listening threads or settings. Conversely, cookie-based auth breaks offline travel if Service Worker caching stores login redirects or if expired sessions block playback of locally cached books.
3.  **No multi-user or private-plugin boundary:** Running a hosted instance at `longmorse.net`—or sharing a self-hosted instance—requires separating normal users from administrators, gating private plugins per user without leaking their existence, and isolating external content fetching from the core server.
4.  **High self-hosting friction:** Heavy application stacks, mandatory external identity providers, multi-container admin split-brain, or complex key-management setups discourage operators from deploying their own instances.

## Goals

### Core Architectural & Product Goals

*   **Preserve CW listening fidelity with scoped persistence:** Preserve existing CW engine playback and transcript features in `client core` while isolating device-local ergonomics, globally synced CW preferences, and per-thread reading state.
*   **Enforce zero-source core and four-part plugin separation:** Ship zero hardcoded content sources or HTML/XML/EPUB parsers in `server core` or `client core`; validate external plugin boundaries across separate repositories (a minimal MIT sample + `.txt` plugin, an MIT Standard Ebooks OPDS/EPUB plugin restricted to `standardebooks.org`, and a private admin-gated plugin unnamed in public repositories) via standalone `cmd/longmorse-tck`.
*   **Support DOM-isolated Web Worker parsing and compressed on-device library:** Execute `client plugin` modules strictly inside isolated Web Workers (zero DOM access) that stream parsed `LongMorseDocument` units into `client core`'s compressed single-profile IndexedDB database alongside dynamic local file import.
*   **Deliver uninterrupted offline playback across expired sessions:** Boot and play cached documents immediately when offline or after session cookies expire without redirect-poisoning, cache authorized Source metadata locally, and suppress offline sync errors.
*   **Preserve privacy with zero anonymous tracking discriminator:** Issue zero server-assigned anonymous tracking IDs or third-party cookies (requiring no cookie-consent click-through banner), trading cross-request anonymous log correlation for user privacy while retaining single-request `X-Request-ID` traces, source IP logging/IP rate limits for abuse defense, and voluntary local diagnostics export.
*   **Provide conflict-safe three-bucket persistence and scalable Thread Management:** Isolate device-local, global-synced, and per-thread state using three-way snapshot diffing and local-only offline conflict copies; enforce a server-side threat model (configurable limit, default `1,000` active threads/user with 80% alerts) and group UI threads by Work rather than imposing a global library cap.
*   **Provide a single-container server and shared CLI administration:** Run `server core` (`cmd/longmorse`) on `:8080` with static `:ro` `plugins.json` registration, SQLite persistence, admin-bootstrapped local Argon2id accounts, optional anonymous public-plugin access, non-enumerating `404` plugin isolation, online database snapshots, and shared `internal/admin.Service` CLI administration (adding Web Admin UI and optional `alerts.json` before open registration).
*   **Meet WCAG 2 accessibility for blind and partially-sighted CW operators:** Conform to **WCAG 2 Level A (required)** with **Level AA desired** (including System/Dark/Light themes defaulting to OS preference), prevent `aria-live` speech collision over Morse audio, and invite accessibility bug reports in `README.md` and user documentation.
*   **Support effective human and agent collaboration in documentation:** Split design, contract, and operational documentation into focused files under `docs/designs/` and `docs/plans/` so both human contributors and AI agents can navigate and update individual topics without loading the entire specification (with `docs/ephemeral/` gitignored).

### Scope Categories

LongMorse is developed iteratively as a personal open-source project; external plugin contracts under `contracts/` may evolve until a stable `Plugin Contract v1` tag:

1.  **Planned for initial code commit / early implementation:** Generalized `client core` PWA (5-tab responsive Settings, `☰` menu, three-bucket state, Thread Management UI, compressed single-profile IndexedDB database, incremental worker streaming, dynamic local file importer, redirect-safe PWA, WCAG 2 UI); single-container Go `server core` (`cmd/longmorse` on `:8080`, `internal/store/sqlite/`, local Argon2id auth, CLI `internal/admin.Service`, `plugin_cleanup_outbox`, lazy `/v1/manifest` cache, `VACUUM INTO` backups, revision ETag sync); standalone `cmd/longmorse-tck`, external-plugin `contracts/`, and external validation plugins.
2.  **Planned before open registration:** Deferred items detailed under **Planned Before Open Registration** in [Future Improvements](#future-improvements).
3.  **Considered, not currently scheduled:** Exploratory items detailed under **Considered, Not Currently Scheduled** in [Future Improvements](#future-improvements).

## Non-Goals

*   **Server-enforced remote revocation of on-device user content:** LongMorse will never remotely wipe a user's already-downloaded playable `documents`, `catalog_nodes`, or `listening_threads`; remote deletion violates user autonomy. Users delete individual works, remote downloads, or local imports themselves in Library/System settings.
*   **Hardcoding content sources or HTML/XML/EPUB parsers inside core:** Neither `server core` nor `client core` ships built-in book catalogs, hardcoded texts, or format parsers (zero main-thread `DOMParser` bridges).
*   **Process supervision inside `server core`:** Container lifecycle and restarts belong to `podman-compose`, `docker-compose`, or `systemd`.
*   **Untrusted plugin marketplace or main-window plugin DOM access:** Only admin-vetted Web Worker `client plugin` modules are supported.
*   **UI frameworks, runtime bundler dependencies, or obsolete browser validation:** `client core` remains zero-framework TypeScript targeting modern browsers supporting native `CompressionStream`/`DecompressionStream` and `navigator.locks`, plus Web Audio / buffered WAV playback.
*   **Anonymous tracking discriminators or third-party cookies:** Never assign cross-request anonymous tracking IDs or require third-party cookie-consent click-through banners.

## Critical User Journeys (CUJs)

### CUJ 1: Unregistered Visitor Plays Demo Text, Imports a File, and Signs In Later

*   **Given:** An instance enables anonymous access for a public sample + `.txt` plugin.
*   **When:** A visitor selects a sample text from `Sources` or picks a local UTF-8 `.txt` file via `Sources -> Import Local File`, and later signs in to an admin-provisioned account. *(Self-registration `"Signs Up Later"` follows the same post-authentication handoff in [Open Public Self-Registration Plan](../plans/open-self-registration.md).)*
*   **Then:**
    *   `client core` dispatches `.txt` files dynamically to the matching plugin's Web Worker, streams compressed `LongMorseDocument` units into the single-profile Library, and plays them with zero tracking cookies and without uploading files to `server core`.
    *   Local-origin works and threads on `origin: "local"` works remain strictly local-only (never uploaded or synced to `server core`).
    *   During post-authentication sync bootstrap, signing into a brand-new empty account uploads anonymous `synced_settings` and remote-work threads automatically; signing into an existing account loads server state without overwriting locally modified anonymous threads.

### CUJ 2: Authenticated User Pre-Loads an EPUB and Listens Offline Past Session Expiry

*   **Given:** A signed-in user has access to the Standard Ebooks plugin on an iPhone or desktop PWA.
*   **When:** They download a book on Wi-Fi, board a trip without connectivity during which their session cookie expires, and resume listening.
*   **Then:**
    *   The `server plugin` streams the `.epub` through `server core`; the `client plugin` worker unpacks and parses XHTML inside the worker, incrementally streaming compressed units to IndexedDB.
    *   Playback defaults to the work's first `bodymatter` unit while leaving `frontmatter` and `backmatter` (such as prefaces and endnotes) selectable in the unit picker.
    *   After session cookie expiry offline, the PWA boots without login prompts using cached Source metadata and `lastSignedInUser`, and suppresses sync failure alerts while offline.

### CUJ 3: Multi-Device Listener Reconnects After Offline Listening

*   **Given:** A user listens to Thread A on a phone while offline and separately listens to Thread B, advances Thread A slightly, and adjusts sidetone pitch on a laptop.
*   **When:** The phone reconnects and signs in through the non-blocking sign-in banner.
*   **Then:**
    *   Device-local settings (audio engine, theme, active open thread) remain independent on each device, while `synced_settings` and Thread B sync directly.
    *   On HTTP `412` for Thread A, `client core` diffs against `lastSyncedSnapshot` to absorb dropped-ACK retries or orthogonal preference merges and creates a **local-only** `"Thread A (offline copy)"` only when reading positions genuinely diverged—offering one-tap **"Use this position (replace synced)"** and **"Delete"** controls.
    *   For synced threads on remote works not yet cached on a second device, Thread Management surfaces one-tap **"Add `<workTitle>`"** / on-demand hydration (fetching `/v1/outline/{workRef...}` + the active unit when `workOutline: true`, or fetching the unit directly for eager works; rendering **"Source unavailable"** non-destructively when offline or unauthorized).

### CUJ 4: Operator Provisions Users, Grants Access, Deletes a User, and Deprovisions a Retired Plugin

*   **Given:** An operator deploys `longmorse-core` with an initial admin created via `longmorse admin user create --username ... --role admin` (reading password from stdin), plus a private plugin configured `"admin-gated"` in `:ro` `plugins.json`.
*   **When:** An unprivileged user probes the private plugin URL; the admin grants access via CLI (`podman exec longmorse-core longmorse admin ...` or `sudo -u longmorse longmorse admin ...`); later the admin deletes the user or deprovisions a retired plugin removed from `plugins.json`.
*   **Then:**
    *   Unauthorized probes return `404` and omit the plugin from `/api/me/bootstrap`.
    *   Grant revocation or user deletion cascades in SQLite (`ON DELETE CASCADE`) and enqueues `plugin_cleanup_outbox`, where the CLI runs immediate `DELETE /v1/users/{userId}` requests in parallel (with background retries inside `longmorse serve` if a plugin is down).
    *   Downloaded playable works remain on the user's device until deleted by the user, and retired-plugin grant/outbox cleanup runs exclusively via CLI-only `admin plugin deprovision <plugin-id>` (never touching `listening_threads`).

### CUJ 5: Self-Hosting Operator Deploys with Reverse Proxy and Backs Up SQLite

*   **Given:** A self-hosting operator deploys `longmorse-core` and plugin containers via `podman-compose` (or non-root `systemd`) behind nginx or Caddy.
*   **When:** They run `podman exec longmorse-core longmorse db backup > snap.db` (or pass a mounted path), and optionally export plain text on the host with `sqlite3 snap.db .dump > backup.sql`.
*   **Then:** Plugin traffic traverses only the internal network, online backups produce a consistent WAL-free SQLite snapshot without container UID conflicts, and restoring while stopped replaces the database and removes stale `-wal` and `-shm` sidecar files.

## Technical Plan (Architecture)

### System Topology & Container Isolation

Only the TLS-terminating reverse proxy faces the public internet. `server core` runs in a single container on `:8080`, and `server plugin` containers attach only to an `internal: true` Compose network and publish no host ports. Container builds, Compose networking, reverse-proxy configs, and bare-metal `systemd` setup live in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

```mermaid
flowchart LR
    subgraph Browser["Browser (Mobile / Desktop PWA)"]
        CC["client core (TypeScript + SW + IndexedDB)"]
        CP["client plugin (Isolated Web Worker: parse + stream)"]
        CC <-->|"postMessage (streams, files, incremental docs; works offline)"| CP
    end

    Proxy["Reverse Proxy (TLS Termination -> :8080)"] -->|":8080"| SC

    subgraph ComposeHost["Container Host (podman-compose / docker-compose)"]
        SC["server core (Go static binary cmd/longmorse, scratch/distroless)"]
        DB[("Host-mounted SQLite DB (:rw)")]
        Cfg[("Static plugins.json + optional alerts.json (:ro)")]
        Env["Env/CLI: LONGMORSE_PLUGIN_URL_ALLOWLIST"]

        SC -->|"WAL SQLite"| DB
        Cfg -->|":ro mount"| SC
        Env -->|"startup allowlist"| SC

        subgraph PluginNet["Private Internal Network (internal: true, no host ports)"]
            P1["server plugin: Sample + .txt"]
            P2["server plugin: Standard Ebooks"]
            P3["server plugin: Private / Admin-Gated"]
        end

        SC -->|"HTTP/1.1 (no 3xx redirects)"| P1
        SC -->|"HTTP/1.1 (no 3xx redirects)"| P2
        SC -->|"HTTP/1.1 (no 3xx redirects)"| P3
    end

    CC -.->|"HTTPS when online (shell, auth, sync, /plugins/id/...)"| Proxy
```

### `server core` Design (Go Static Binary `cmd/longmorse`)

`server core` is built with `CGO_ENABLED=0` using Go's standard `net/http`, `modernc.org/sqlite`, and `golang.org/x/crypto/argon2`, packaged into `FROM scratch` (`USER 65532:65532`, CA certificates copied from builder).

#### Static Config (`plugins.json`, `plugin_url_allowlist`, `alerts.json`)

*   **Static `plugins.json` (`:ro`):** Declares `schemaVersion`, `plugins: [{ id, endpoint, visibility, enabled }]`, where `visibility` is `"public"`, `"authenticated"`, or `"admin-gated"`. Reloaded via container restart or `SIGHUP` (re-validating JSON and rejecting invalid updates while keeping the last known good policy active).
*   **Endpoint hardening (`plugin_url_allowlist`):** Configured via `server core`'s static process environment/CLI configuration (`LONGMORSE_PLUGIN_URL_ALLOWLIST` as comma-separated `http://<host-glob>:<port-or-glob>` patterns; fails fast on startup if unset when `plugins.json` defines any plugin). Balances SSRF hardening with deployment flexibility across `podman-compose` hostnames, bare-metal `127.0.0.1` ports, and future Kubernetes service DNS (`*.svc.cluster.local`), rejecting `unix://`, `@` userinfo, path traversal, and query/fragment overrides.
*   **Optional alerting (`alerts.json`, `:ro`, deferred until pre-open-registration):** Omitted from initial implementation; when added ahead of open registration alongside outbound SMTP, routes structured `"alert": true` events to webhooks or email recipients and reloads on `SIGHUP` (retaining the last known good configuration on invalid updates). Exact Go flags, env vars, and canonical named server constants live in [Core HTTP API, Store & CLI Plan](../plans/core-api-and-cli.md).

#### Storage Interfaces, SQLite Schema & Native Backups

*   **Narrow repository interfaces (`internal/store`):** Define narrow interfaces (`UserStore`, `SessionStore`, `GrantStore`, `SyncStore`, `CleanupOutboxStore`) so HTTP handlers, auth, sync, and `admin.Service` contain no SQL. Implement `internal/store/sqlite/` initially (`/data/longmorse.db`, `WAL`, `foreign_keys=ON`, `busy_timeout=5000`, bounded writer pool), keeping SQLite dialect details isolated so future Kubernetes or multi-replica deployments swap in an `internal/store/postgres/` adapter without modifying handler or service packages.
*   **Core tables:**
    *   `schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`
    *   `users (user_id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)` — immutable ULID/UUID `user_id`; `role` (`"user" | "admin"`); `status` (`"active" | "disabled"`).
    *   `auth_identities (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, provider TEXT NOT NULL, subject TEXT NOT NULL, password_hash TEXT, created_at TEXT NOT NULL, UNIQUE(provider, subject))` — supports local Argon2id initially and Google OAuth before open registration with zero schema migration (OIDC ID token signature, issuer, audience, nonce, and `email_verified` claims are verified in memory at login; only the immutable `(provider, subject)` pair is persisted).
    *   `sessions (session_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`
    *   `plugin_grants (plugin_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, note TEXT NOT NULL DEFAULT '', granted_at TEXT NOT NULL, PRIMARY KEY(plugin_id, user_id))` — cascades on user deletion; never auto-deleted on transient plugin outages.
    *   `user_settings (user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE, payload_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL)` (cap `<=64 KB` enforced via `http.MaxBytesReader` returning `413`; HTTP `ETag` derived from `revision`).
    *   `listening_threads (user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, revision INTEGER NOT NULL, deleted_at TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(user_id, thread_id))` (`<=16 KB` per-thread `payload_json` cap; configurable active cap default `1,000` threads/user with 80% warning alert; `2,000` total row cap per user including tombstones, pruning oldest tombstones; `DELETE /api/sync/threads/{id}` clears `payload_json` to `"{}"`; 5-minute maintenance ticker sweeps tombstones older than a named retention constant starting at **`180 days`**, and clients reconcile swept tombstones on full thread-list sync per [Client UI Shape & State](../plans/client-ui-and-state.md); HTTP `ETag` derived from `revision`).
    *   `plugin_cleanup_outbox (cleanup_id INTEGER PRIMARY KEY, plugin_id TEXT NOT NULL, user_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, locked_until TEXT, last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)` — durable queue for `DELETE /v1/users/{userId}` cleanup with `30s` `locked_until` claim leases.
*   **Native online backups (`VACUUM INTO`) & plain-text SQL path:** `longmorse db backup` creates consistent WAL-free snapshots in path mode (atomic replacement) or stdout streaming mode using unique per-run temp files, sweeping stale temp files (`>24h`) at the start of each `db backup` run (requiring `~2x` `/data` free space transiently; exact temp-file, timeout, and restore `-wal`/`-shm` runbooks live in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md)). Operators wanting plain-text SQL run host `sqlite3 snap.db .dump > backup.sql`; restore runs while stopped.

#### Endpoints, Shared `admin.Service`, Manifest Caching, Outbox & Alerting

*   **Public listener (`:8080`) & Threat Model:**
    *   Serves static `client core` shell, unauthenticated `GET /healthz`, `/auth/*` (`POST /auth/login`, `POST /auth/logout`, authenticated `POST /auth/password` verifying current password and revoking other sessions, plus `/oauth/google/*` and `/auth/register` / `/auth/password-reset/*` before open registration), `/api/me/bootstrap`, `/api/sync/settings`, `/api/sync/threads/*`, authorized `/plugins/{id}/api/*` + `/plugins/{id}/client/{hash}/*`, and `/admin/` + `/admin/api/*` ([Admin Web UI](./admin-web-ui.md)).
    *   `server core` assumes clients may be compromised and enforces all quotas, `http.MaxBytesReader` payload caps (`<=64 KB` settings, `<=16 KB` threads/auth -> `413`), `SameSite=Lax` cookies paired with `Sec-Fetch-Site`/`Origin` and `X-LongMorse-CSRF: 1` on mutating routes, and per-IP/per-account rate limits on the server.
    *   Argon2id verification uses a bounded `2–4`-slot semaphore; saturated requests wait `<=500 ms` and fail fast with `503 Service Unavailable` + `Retry-After`.
*   **Shared `internal/admin.Service` CLI (direct execution, no daemon IPC):**
    *   Exposes user (`admin user create|list|disable|enable|delete|reset-password`, with `create`/`reset-password` reading passwords from stdin/prompt), grant (`admin grant add|revoke|list`), plugin (`admin plugin list|status [--refresh]|deprovision <plugin-id>`), and cleanup (`admin cleanup list|flush`) operations via `podman exec longmorse-core longmorse admin ...` or non-root `sudo -u longmorse longmorse admin ...`, opening SQLite directly without a loopback IPC socket.
    *   **Dependency-based `plugins.json` validation:** Commands that only need SQLite (`admin user create|list|disable|enable|reset-password`, `admin grant list|revoke`, `admin cleanup list`) never block on invalid `plugins.json` (`admin grant revoke` commits and enqueues outbox rows, warning if immediate HTTP cleanup is skipped, and `admin user disable` handles immediate incident lockout). Commands that depend on `plugins.json` definitions or endpoints (`admin plugin *`, `admin grant add`, `admin user delete`—which needs `plugins.json` to enumerate non-granted `"authenticated"` plugins for cleanup—and `admin cleanup flush`) validate `plugins.json` and fail fast before mutating SQLite.
    *   Destructive CLI-only `admin plugin deprovision <plugin-id>` cleans `plugin_grants` and orphaned outbox rows after confirming `<plugin-id>` is absent or disabled in `plugins.json` (never touching `listening_threads`).
*   **Refresh semantics (`admin plugin status --refresh`, `--pidfile`, `SIGHUP`):** Because `longmorse serve` owns the in-memory `plugins.json` fallback, manifest cache, and HTTP connection pool, `SIGHUP` reloads valid `plugins.json` + `alerts.json`, clears the lazy manifest cache, and closes idle transport connections. Both `--pidfile` / `LONGMORSE_PIDFILE` (for bare-metal `systemd`) and container PID 1 fallback (noting `Containerfile.core` runs `longmorse` directly as PID 1 without `tini`) verify the target process name is `longmorse` before signaling (detailed in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md)). `admin plugin status --refresh` validates `plugins.json` first (exiting non-zero without `SIGHUP` on error), signals `SIGHUP`, probes enabled plugins, prints status, and exits non-zero if any enabled plugin is unavailable or incompatible.
*   **Centralized authorization (`CanAccessPlugin`) & Proxy Hardening:**
    *   Checks enabled flag, visibility (`public` / `authenticated` / `admin-gated`), and `plugin_grants`; unauthorized or unknown plugins return **`404 Not Found`**.
    *   Reads optional inbound `X-LongMorse-Language` (falling back to `Accept-Language`, then `"en"`), strips all inbound `X-LongMorse-*` headers, injects `X-LongMorse-User-Id` (omitted when anonymous on `"public"` plugins), `X-LongMorse-Role` (`"user" | "admin" | "anonymous"`), `X-Request-ID`, `X-LongMorse-Core-Doc-Schema`, and validated BCP-47 `X-LongMorse-Language`, and strips outbound plugin `Set-Cookie` headers.
    *   Refuses `3xx` upstream redirects (`CheckRedirect` -> `502 Bad Gateway`); enforces per-route timeouts and response caps (`~10s` and `<=1–2 MB` metadata/cleanup, `~30s` idle and `<=50 MB` `/v1/content/{id}`); serves `/plugins/{id}/client/{hash}/*` only with `javascript`/`wasm` MIME types, `<=5 MB`, `X-Content-Type-Options: nosniff`, immutable caching, and Worker HTTP CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`).
*   **Lazy TTL + `singleflight` `/v1/manifest` cache & `410 Gone` recovery:** Fetches `/v1/manifest` (`ETag`/`304`) on startup/`SIGHUP` and lazily under `singleflight` (ready TTL ~60s, negative TTL ~5–10s) so slow-starting containers heal on first traffic without idle polling. Transport errors drop idle connections to re-resolve container DNS. A `404` on `/plugins/{id}/client/{hash}/*` triggers an inline `singleflight` `/v1/manifest` re-probe and returns `410 Gone` if the worker hash changed.
*   **`GET /api/me/bootstrap` & compatibility triggers:** Includes every authorized, enabled plugin in `allowedPlugins` with `status: "ready" | "unavailable" | "incompatible"` (omitting `settingsSchema` and `clientPlugin` unless fresh, and completely omitting unauthorized/unconfigured plugins). Marks plugins `"incompatible"` if `manifest.id !== plugins.json.id`, `minCoreDocumentSchemaVersion` exceeds core's supported version, or `requiresAuthenticatedUser: true` conflicts with `visibility: "public"`.
*   **Durable `plugin_cleanup_outbox`:**
    *   User deletion or grant revocation enqueues outbox rows (unless fresh manifest state confirms `capabilities.userCleanup == false`) and runs a parallel immediate cleanup pass under a shared `2–3s` timeout.
    *   Outbox workers claim rows atomically with a `30s` `locked_until` lease (claim query details in [Engineering Standards](../plans/engineering-standards.md)). If `admin.Service.AddGrant` encounters an active lease (`locked_until > now`) via `HasActiveLease` for `(plugin_id, user_id)`, it waits up to `3s` and returns `ErrConflict` if the lease does not clear; otherwise `GrantPlugin` deletes idle pending rows and inserts the grant in-transaction. Although a re-grant collision during an in-flight cleanup is unlikely in practice, losing that race could produce a perplexing experience for the operator.
    *   Inside `longmorse serve`, a 5-minute maintenance ticker sweeps expired tombstones (`180 days`) and retries due outbox rows (`5m` -> `15m` -> `1h` -> `6h` -> `24h` cap until `200`/`204`/`404`, alerting `>24h` and halting as orphaned if removed from `plugins.json`); `admin cleanup flush` runs retries on demand.
*   **Observability, Alerts & Error Boundary (`internal/obs`, `internal/apperr`):** Structured JSON logs to `stdout` record auth/admin audit actions, config reloads, source IPs, and plugin errors (never secrets or private content). Edge-triggered, cooldown-throttled `"alert": true` events emit on 80%/100% thread quota, plugin incompatibility/outages, outbox retries stuck `>24h` or orphaned, invalid `SIGHUP` reloads, sustained auth/registration `429` spikes, and `5xx`/disk-full errors (routed via optional `alerts.json` before open registration). Handlers return domain errors (`internal/apperr`) mapped at the HTTP boundary per [Engineering Standards](../plans/engineering-standards.md).

### Four-Part Plugin Contract Summary

The normative plugin specification lives in [Four-Part Plugin Contract](./plugin-contract.md):

1.  **`server core` <-> `server plugin` (`/v1/*`):** `/v1/healthz`, conditional `/v1/manifest`, `/v1/browse`, `/v1/search`, `/v1/outline/{workRef...}` (for `capabilities.workOutline: true` on-demand Works), `/v1/content/{id}` (plugins **without** a `client plugin` return ready-to-play `LongMorseDocument` JSON; plugins **with** a `client plugin` return an opaque byte stream), `/v1/client/{path...}` immutable assets (`410 Gone` recovery on upgrade), and idempotent `DELETE /v1/users/{userId}` (`capabilities.userCleanup`).
2.  **Declarative `settingsSchema`:** Compact flat subset (`boolean`, `enum`, `integer`, `string`), per-field `"scope": "thread" | "global"`, `"dependsOn"` / `"visibleWhen"`, separating **content-variant settings** (encoded into distinct `unitId` values) from **presentation settings** (toggling typed inline annotations offline).
3.  **`LongMorseDocument` v1:** Domain-agnostic blocks (`prose`, `poetry`, `heading`, `divider`), stable `blockId`, inline `runs`, and semantic `role` (`frontmatter`/`bodymatter`/`backmatter`), rejecting unknown newer `schemaVersion` values with an explicit error.
4.  **`client core` <-> `client plugin` Web Worker:** Isolated worker doing its own parsing (parser trade-offs are documented in [Four-Part Plugin Contract](./plugin-contract.md)), dispatching local files dynamically by extension (prompting on collision; disabling import if zero Sources handle files), enforcing archive limits incrementally per entry, streaming `emitDocument`/`emitAck` units with immediate `parseError`/`cancelImport` rollback and `navigator.locks` startup cleanup. Validated externally via `contracts/` and standalone `cmd/longmorse-tck`.

### `client core` Design (TypeScript PWA)

Concrete DOM structure, CSS breakpoints, tab labels, preference field inventories, three-way `412` diff rules, and Thread Management UI live in [Client UI Shape & State](../plans/client-ui-and-state.md).

#### Three-Bucket State & Sync Conflict Resolution

*   **`device_settings` (IndexedDB only, never synced):** Audio synthesis engine (`wav-audio`/`web-audio`), device volume, theme (`system`/`dark`/`light` defaulting to OS preference), typography, Wake Lock, and active open thread ID.
*   **`synced_settings` (`/api/sync/settings`, single latest-wins blob):** Global sidetone characteristics, structural CW separators, per-language CW abbreviations, and `"scope": "global"` Source presentation settings.
*   **`listening_thread` records (IndexedDB `threads`, SQLite `listening_threads`, `/api/sync/threads/{id}`):** Hold Work grouping (`workId`, `workTitle`, optional `workRef`), `pluginRef`, unit/token position, per-thread CW speed/pacing, reveal timing, auto-advance rules, and `"scope": "thread"` Source choices. Switching Works or Editions never mutates UI language; CW abbreviations source their language from the loaded `LongMorseDocument.language` (falling back to thread/default language).
    *   Threads for `origin: "local"` works remain strictly **local-only** (labeled `Local`, never synced to `/api/sync/threads`).
    *   When 2+ Added Works in `library_works` share `canonicalWorkId`, `client core` promotes a declarative **Core Edition Switcher** (`<select>`) listing only Added editions, preserving reading place across editions via canonical unit keys and backward-walk nearest-prior structural annotation matching (falling back to `tokenIndex = 0`). Switching content-variant Source settings preserves previously cached `documents` and opens the matching unit under the new variant at `tokenIndex = 0` (opening the Source picker if none exists).
    *   Creating a thread (`+ New thread` / `+ Create`) clones active thread preferences.
    *   On HTTP `412`, `client core` three-way diffs against `lastSyncedSnapshot` to absorb no-op retries or orthogonal merges and creates a **local-only** offline conflict copy only when reading positions genuinely diverged—with one-tap **"Use this position (replace synced)"** and **"Delete"** actions.
    *   Threads modal pins the active `workTitle`, supports instant search, groups other Works by recency, and surfaces one-tap **"Add `<workTitle>`"** / on-demand outline hydration (or **"Source unavailable"**) when a synced remote thread's work is not yet present locally.

#### Single-Profile IndexedDB & Offline Continuity

*   **Single-profile database & Cache API:** Uses one IndexedDB database (`longmorse`, kept at `Version 1` with 9 stores: committed `library_works`, committed gzipped `documents`, isolated `import_staging` promoted atomically on `parseComplete` so failed re-imports never overwrite cached works, uncompressed `catalog_nodes`, `plugin_metadata`, `threads`, `device_settings`, `synced_settings`, `sync_outbox`) and one `longmorse-workers` Cache API bucket—eliminating hidden per-user partitions that retain orphaned storage across user switches.
*   **Cross-account guard (`syncedOwnerUserId`) & post-auth sync bootstrap:** Always persists `syncedOwnerUserId = principal.userId` on every login and sync (never only on explicit Sign Out) so account switches after session expiry replace foreign-owned synced threads rather than uploading User A's threads into User B's account. Post-authentication sync bootstrap uploads anonymous `synced_settings` and remote-work threads into a new empty account (keeping local works/threads local-only) or merges non-overwriting server state for returning accounts, so future OAuth and open self-registration share the same handoff.
*   **Offline boot & Service Worker (`sw.js`):** `lastSignedInUser` preserves uninterrupted offline playback across expired cookies (showing a non-blocking banner on online `401` or online `/api/me/bootstrap` returning `authenticated: false` when `lastSignedInUser !== null`, staying silent offline), while cached `plugin_metadata` covers `"unavailable"` plugins. `sw.js` eagerly pre-caches `clientPlugin.assets` on `/api/me/bootstrap` (`status: "ready"`), evicts superseded hashes on upgrade/410 recovery (max 1 automatic retry), bypasses auth/API/admin routes, and rejects redirected/MIME-mismatched responses.
*   **Quota, RAM & diagnostics safeguards:** On mid-import `QuotaExceededError`, `client core` immediately sends `cancelImport`, deletes `import_staging` rows, and links to Library/System cleanup (calling `navigator.storage.persist()` on first save). `wav-audio` renders rolling chunks and revokes finished Blob URLs within the proven **`<=64 MB`** RAM window ([CW Engine & Porting Plan](../plans/cw-engine-and-porting.md)). System settings separate remote deletion, local deletion, full reset, and voluntary sanitized diagnostics export (including recent failed `X-Request-ID` values).

#### Navigation, Settings UI & WCAG 2 Compliance

*   Uses **"Source"** consistently across navigation and unified **"Add"** in Sources (with an iconic offline vs. online-cached badge + `aria-label`), `topBarNavDepth` (`0 | 1 | 2 | 3`) native `<select>` top-bar navigation (`[≡] [Group ▾] [<] [Unit ▾] [>] [Settings]` at depth `2`, adding an outer-group `<select>` at depth `3` and collapsing shallower trees), `☰` modal drawer, bottom transport + Threads bar, and 5-tab responsive Settings drawer. Automatic `autoAdvance` stops at active parent `group` boundaries (never crossing between sibling books/poems), while explicit controls flow within `workId` and never cross between separate Library Works.
*   Conforms to WCAG 2 Level A (AA desired), omitting `aria-live` on active transcripts so screen readers (TalkBack, VoiceOver, NVDA, JAWS) never speak updates aloud over live Morse audio.

### Runtime Data Flows

1.  **Authorized proxy & `410 Gone` bundle recovery:** `client core` boots from `/api/me/bootstrap` (which rewrites `clientPlugin` asset URLs to `/plugins/{id}/client/{hash}/...`) and eagerly caches ready `clientPlugin.assets` in `longmorse-workers`. API and bundle fetches pass through `server core`'s `CanAccessPlugin` gate (`404` if unauthorized, headers normalized, `3xx` rejected). A `{hash}` mismatch or upstream `404` on `/plugins/{id}/client/{hash}/*` triggers an inline `singleflight` manifest re-probe -> `410 Gone` -> one automatic client bootstrap refresh, worker termination/eviction, and retry.
2.  **Worker streaming & rollback:** Remote `/plugins/{id}/api/content/{unitId...}` streams or local `File` objects transfer into the isolated `client plugin` worker (`parseStream` / `parseLocalFile`). The worker enforces archive/size limits per entry and emits one `LongMorseDocument` (`<=1 MB`) at a time (`emitDocument` -> gzip into `import_staging` -> `emitAck` -> atomic promotion to `documents` on `parseComplete`); `parseError`, `cancelImport`, or `QuotaExceededError` immediately rolls back `import_staging` rows for `importId`.
3.  **Offline playback & `412` three-way reconnect sync:** When offline or session-expired, `lastSignedInUser` and compressed IDB stores allow immediate playback (`sync_outbox` queued silently). Upon online re-auth, `syncedOwnerUserId` prevents cross-account leakage, `local` works stay local-only, and `412` responses on remote threads execute the `lastSyncedSnapshot` three-way diff before creating any local-only conflict copy.

## Alternatives Considered

### Alternative A: Node.js / TypeScript Backend Runtime

*   **Pros:** Single language across frontend and backend; direct DTO type sharing.
*   **Cons:** Requires operators to manage Node runtimes and `node_modules`; higher baseline RAM; blurs frontend/backend boundaries.
*   **Reason for Rejection:** Go produces single static binaries via GitHub Actions with stronger memory/type boundaries, while external `contracts/` schemas and core tests keep serialization aligned.

### Alternative B: PocketBase as the Go Backend Framework

*   **Pros:** Built-in SQLite, auth, and admin SPA.
*   **Cons:** Framework lock-in conflicts with a minimal reverse-proxy gateway and unified `internal/admin.Service` boundaries.
*   **Reason for Rejection:** `net/http` + `modernc.org/sqlite` keeps core small and auditable by minimizing third-party dependencies, and preserves direct control over routing and middleware.

### Alternative C: Subprocess `stdin`/`stdout` Pipes & Core-Embedded Supervision

*   **Pros:** Language-agnostic local IPC without Compose networking.
*   **Cons:** Head-of-line blocking, Base64 binary overhead, `stdout` log corruption, and re-implementing container supervision.
*   **Reason for Rejection:** `podman-compose`/`systemd` supervises plugin services and HTTP/1.1 handles streaming natively.

### Alternative D: Unix Domain Sockets (`unix://`) as a Primary or Parallel Transport

*   **Pros:** Filesystem-scoped local transport without TCP ports.
*   **Cons:** Rootless Podman UID/SELinux relabeling friction and extra dialer/allowlist/TCK complexity when `127.0.0.1` handles bare metal directly.
*   **Reason for Rejection:** Deferred as a future option: HTTP/1.1 over an `internal: true` Compose network (or `127.0.0.1`) avoids UDS complexity for the initial design.

### Alternative E: Server-Side EPUB Parsing, Built-In Core Parser, or Main-Thread `DOMParser` Bridge

*   **Pros:** Smaller worker bundles.
*   **Cons:** Server-side parsing puts untrusted ZIP/XML surface on the server and breaks offline local files; core parsing violates zero-source core; a main-thread `DOMParser` bridge leaks an HTML AST contract into `client core` and risks live CW timing jitter on large chapters.
*   **Reason for Rejection:** `client plugin` Web Workers bundle their own lightweight JS parsers (`htmlparser2` or `parse5`) and stream units incrementally via `emitDocument`/`emitAck`.

### Alternative F: Main-Window Same-Origin Plugin DOM UI

*   **Pros:** Arbitrary custom plugin UI.
*   **Cons:** Exposes `client core` DOM directly to plugin code, risking live CW audio timing glitches and inconsistent WCAG 2 accessibility across plugins. *(Note: because `client plugin` bundles are same-origin, Web Workers do **not** isolate IndexedDB or cookies from malicious origin code—`client plugin` modules are admin-vetted, origin-trusted code.)*
*   **Reason for Rejection:** Web Workers give `client core` off-main-thread CW audio safety and zero DOM access (preserving WCAG 2 UI), reinforced by `server core` serving Worker bundles with defense-in-depth HTTP CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`) and declarative UI rendered by `client core`.

### Alternative G: Whole-Blob Sync, Two-Bucket Settings Sync, or Unconditional Synced `412` Forking

*   **Pros:** Fewer sync schemas and simpler conflict code.
*   **Cons:** Overwrites phone vs. desktop hardware settings, conflicts speed/auto-advance preferences across Works, and proliferates synced duplicate threads on dropped network ACKs.
*   **Reason for Rejection:** Split into `device_settings`, global `synced_settings`, and per-thread `listening_thread` records with three-way diffing and local-only offline conflict resolution.

### Alternative H: Bundling a Built-In Core Source or Arbitrary OPDS URLs Initially

*   **Pros:** Immediate non-empty playback without external containers or immediate generic OPDS support.
*   **Cons:** Built-in sources bypass the plugin API; arbitrary OPDS URLs require full outbound SSRF blocking immediately.
*   **Reason for Rejection:** External Sample + `.txt` and Standard Ebooks (`standardebooks.org`-restricted) plugins validate the multi-repo contract from the initial implementation.

### Alternative I: Separate `longmorse-admin` Container & Split-Brain `grants.json`

*   **Pros:** Isolates admin UI in a stoppable container and keeps grants `:ro`.
*   **Cons:** Breaks SQLite `FOREIGN KEY ... ON DELETE CASCADE` on `users`, forces duplicate binaries/bearer tokens/username-resolution shims, and complicates cleanup outbox enqueueing.
*   **Reason for Rejection:** `internal/admin.Service` lives in `longmorse-core` with SQLite `plugin_grants`, exposed via CLI and attached to `:8080` per [Admin Web UI](./admin-web-ui.md).

### Alternative J: Custom Go SQLite Text Serializer or Bundling `sqlite3` in the Core Image

*   **Pros:** Single-command text SQL dumps inside `server core`.
*   **Cons:** Custom Go SQL dump/restore parsers reinvent quoting/trigger edge cases; bundling `sqlite3` abandons `FROM scratch`/distroless minimal images.
*   **Reason for Rejection:** `VACUUM INTO` (`longmorse db backup`, path and stdout modes) produces consistent online snapshots in `FROM scratch`, while host `sqlite3 snap.db .dump` handles plain-text backups.

### Alternative K: PostgreSQL as the Initial Database

*   **Pros:** Multi-writer concurrency, `FOR UPDATE SKIP LOCKED`, and multi-replica readiness out of the box.
*   **Cons:** Forces every self-hoster and initial deployment to operate, secure, and back up a separate database daemon alongside `longmorse-core`.
*   **Reason for Rejection:** With ~100,000 active CW operators worldwide, realistic adoption (~1,000 users, or ~1% of active operators, and `<100` simultaneous users) stays comfortably within single-node WAL SQLite throughput, while `internal/store` keeps a clean seam to swap in `internal/store/postgres/` when scaling beyond a single node.

### Alternative L: CGO `mattn/go-sqlite3` vs. Pure-Go `modernc.org/sqlite`

*   **Pros:** Slightly lower per-query CGO SQLite overhead under heavy write contention.
*   **Cons:** Requires C toolchains and cross-compilation matrices for `amd64`/`arm64` static builds, breaking `CGO_ENABLED=0` workflows and pure `FROM scratch` releases.
*   **Reason for Rejection:** Pure-Go `modernc.org/sqlite` supports `CGO_ENABLED=0` static multi-architecture builds inside `FROM scratch` and handles expected low write QPS with bounded writer pooling.

## Non-Functional Requirements

*   **Security & Privacy:** Strict CSP (main doc + Worker HTTP CSP `connect-src 'none'`), HSTS, `X-Content-Type-Options: nosniff`; first-party-only `HttpOnly; Secure; SameSite=Lax` 30-day sliding session cookies (`SessionSlideInterval = 24h`, no third-party cookies or tracking click-through); `Sec-Fetch-Site`/`Origin` + `X-LongMorse-CSRF: 1` and login rate limits; bounded `4`-slot Argon2id semaphore (`<=500 ms` wait -> `503`); `404` non-enumeration on unauthorized plugins; header stripping (`X-LongMorse-*` inbound, `Set-Cookie` outbound); `3xx` redirect blocking; strict secret/content exclusion from structured logs; server-side quota threat model never trusting clients; `docs/ephemeral/` gitignored and zero private plugin names or internal predecessor codenames in public repos.
*   **Accessibility (WCAG 2):** Level A required, Level AA desired; no `aria-live` collision (screen readers never speak live updates over CW audio); keyboard parity for all controls; AA contrast across System/Dark/Light modes; 200% zoom reflow.
*   **Performance & Quotas:** Target sizing (unmeasured until benchmarked): self-hosted minimum `1 vCPU / 512 MB RAM`; `longmorse.net` initial target `2 vCPU / 2–4 GB RAM` (sized for `~1,000` users, `<100` simultaneous users, `<15` write QPS). Hard caps: `LongMorseDocument` `<=1 MB` JSON / `<=50,000` words per unit (plugins split oversized `.txt`/chapters at paragraph boundaries into `~5,000–10,000`-word units; `client core` rejects `>1 MB` via `parseError`), ZIP decompression `<=50 MB` compressed / `<=150 MB` uncompressed / `<=2,000` entries, WAV rolling-chunk RAM window `<=64 MB` (`<=60s` initial / `<=300s` background chunks per [CW Engine & Porting Plan](../plans/cw-engine-and-porting.md)), `user_settings` `<=64 KB`, `listening_threads` `<=16 KB` per thread, configurable active threads/user cap (default `1,000` with 80% warning alert) plus `2,000` total row cap (active + tombstones swept at `180 days`), and `http.MaxBytesReader` caps (`<=64 KB` settings, `<=16 KB` threads/auth -> `413`).
*   **Backup, Rollout & Rollback:** Online snapshots via `longmorse db backup` (`VACUUM INTO`, 30s `busy_timeout`, `~2x` `/data` transient space, unique temp files with `>24h` stale sweep) + host `sqlite3 .dump` + copying `plugins.json`/`alerts.json`; forward `schema_migrations` SQL table; additive N-1 IndexedDB versions; invalid `SIGHUP` reloads preserve last known good configuration.

## Risks & Mitigations

*   **Same-origin `client plugin` trust boundary:** Because Worker scripts share the core origin, Workers do not isolate IndexedDB or cookies against malicious code. Mitigated by restricting `client plugin` modules to admin-vetted deployments (never an open marketplace), keeping Workers off the DOM, and enforcing Worker HTTP CSP (`connect-src 'none'`).
*   **Single-profile shared-browser cached content:** Accepted trade-off so disk space never hides behind unreachable user partitions (multi-person device sharing belongs in OS/browser profiles). `syncedOwnerUserId` prevents cross-account thread uploads on account switches, and System settings let users delete remote downloads, local imports, or all local data directly.
*   **iPhone/WebKit storage limits & mid-import quota exhaustion:** Mitigated by gzip-compressed IndexedDB `documents`, storage persistence requests on first save, immediate `cancelImport` + `ready: false` staging rollback on `QuotaExceededError`, and a direct link to Library/System cleanup.
*   **Argon2id CPU/RAM exhaustion during login bursts:** Mitigated by per-IP/per-account rate limiting and a bounded Argon2id concurrency semaphore that fails fast with `503 Service Unavailable` (`Retry-After`).
*   **SQLite backup disk headroom & WAL restore conflicts:** Mitigated by documenting transient `/data` free-space requirements (`~2x` DB size), unique per-run temp files with stale cleanup, `busy_timeout`, and stopped-restore `-wal`/`-shm` sidecar removal per [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).
*   **Anonymous privacy vs. log correlation:** Issuing zero anonymous tracking discriminators prevents cross-request session correlation by design; mitigated with per-request `X-Request-ID`, source IP logging/rate limits, and voluntary client diagnostics export.

## Future Improvements

*   **Planned Before Open Registration:**
    *   Opt-in email-validated open public self-registration, SMTP verification/recovery separation, and default plugin tiering per [Open Public Self-Registration Plan](../plans/open-self-registration.md).
    *   Optional Google OAuth2/OIDC via `auth_identities` per [Google OAuth2 / OIDC Sign-In](../plans/google-oauth.md) (separate from email-validated open self-registration).
    *   Optional `:ro` `alerts.json` webhook/SMTP alerting alongside the implemented Web Admin UI ([Admin Web UI](./admin-web-ui.md)) for operational alert response.
    *   Author plugin user guides for `GET /v1/help` (core compilation, proxy, caching, and **Help & About** UI are implemented per [In-App Help & Plugin Documentation](./help-and-documentation.md)).
    *   Stabilized `Plugin Contract v1` tag, automated WCAG CI checks, self-hosting/`systemd` guides, tag-triggered multi-architecture release binaries, and bumping `web/sw.js` `SHELL_CACHE` (`longmorse-shell-<tag>`) to match release tags whenever shell assets change.
*   **Considered, Not Currently Scheduled:**
    *   **Pass-Through Device-Local Plugin Credentials (`clientAuth`):** Requires design and use case validation per [Pass-Through Device-Local Plugin Credentials](../plans/pass-through-credentials.md).
    *   **Third-Party Plugin Upstream OAuth & Keyring Encryption:** Adopt [Plugin Upstream OAuth & Keyring Encryption](./plugin-upstream-oauth.md) when needed for plugin upstream credentials or `mfa_factors`.
    *   **Kubernetes & Multi-Replica Scaling (`internal/store/postgres/`):** When scaling onto Kubernetes or multi-replica deployments outgrowing single-node WAL SQLite, implement `internal/store/postgres/` behind `internal/store`, pairing PostgreSQL `FOR UPDATE SKIP LOCKED` on `plugin_cleanup_outbox` and shared/proxy rate limiting.
    *   **Additional Auth & Grants:** Additional OAuth/OIDC providers beyond Google, TOTP 2FA, and named user groups inside `CanAccessPlugin`.
    *   **Cross-device Library sync:** Defer deciding whether/how to synchronize Added Library Works across devices until closed-beta tester feedback evaluates real usage patterns.
    *   **Full UI Language vs. Work Language separation:** Dedicated separation of persistent UI language preferences from per-Work/per-thread content languages (beyond the immediate guard keeping UI language unchanged when switching Works or Editions).
    *   **Expanded Content Ecosystem, Input & Transports:** Arbitrary user OPDS URLs (`LongMorse-StandardEbooks` structures its Go `opds/` package and TypeScript `epub/` parser module as standalone extraction-ready components so OPDS and EPUB support can move into dedicated `LongMorse` org repositories once a second consumer exists), RSS/Atom news plugin, general EPUB cleanup, ISO-8859-1/Windows-1252 `.txt` fallback, `unix://` sockets if bare-metal ACLs need them, and parsing bug-report UX. *(Note: Compositional `<...>` prosign notation of `2`–`8` characters is supported in CW separators and plugin-emitted `{ "kind": "prosign" }` `LongMorseDocument` runs.)*

---

## Detailed Implementation Plan

All components below belong in the public `LongMorse` core repository (external validation plugins reside in separate repositories). Companion plan documents specify the exact execution contracts:

*   [Engineering Standards & Testing Strategy](../plans/engineering-standards.md) — error handling, linters, mocking policy, coverage targets, and contributor rules.
*   [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md) — explicit `Create` file allowlists, pinned Go `1.27` / Node `>= 26` / `golangci-lint v2` toolchains, dependency rationales, CI/release workflows, deployment templates, runbooks, and verification commands.
*   [Core HTTP API, Store & CLI Plan](../plans/core-api-and-cli.md) — env/CLI flags, named Go constants, JSON wire schemas, error envelopes, store/admin interfaces, and SQLite indexes.
*   [Client UI Shape & State](../plans/client-ui-and-state.md) — UI structure, IndexedDB `longmorse` v1 DDL (`import_staging`), sync state, and clear-data rules.
*   [CW Engine Generalization & Predecessor Porting Plan](../plans/cw-engine-and-porting.md) — direct-port vs. generalized CW modules, staged predecessor source handoff (`docs/ephemeral/predecessor-cw/`), and `LongMorseDocument` timeline compilation.

### Phased Implementation Plan & Verification

Execute the phases sequentially so the repository stays buildable and testable at every checkpoint:

1.  **Phase 1 — Repository Bootstrap, Toolchain, `contracts/`, and CI**
    *   Scaffold root governance (`LICENSE`, `.gitignore`, `README.md`, `CONTRIBUTING.md`), `go.mod` (`github.com/LongMorse/LongMorse`, `go 1.27`), Go and TypeScript toolchains, `Makefile`, `web/test/helpers/offline-guard.ts`, `.github/workflows/ci.yml`, and `.github/workflows/release.yml`.
    *   Implement `contracts/` JSON Schemas and valid/invalid golden fixtures for the five external plugin contracts (`LongMorseDocument`, `PluginManifest`, `BrowseResponse`, `SettingsSchema`, `WorkOutlineResponse`) shared by Go (`jsonschema/v6`) and TypeScript (`ajv`) tests.
    *   *Phase 1 verification:* Run Phase 1 commands (`gofmt -l .`, `go vet ./contracts/...`, `go test ./contracts/...`, `npm run typecheck:contracts`, `npm test`) defined in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

2.  **Phase 2 — Core Errors, Config, Observability, and SQLite Persistence (`internal/`)**
    *   Implement `internal/apperr` (central domain errors and HTTP envelope mapping), `internal/config` (named constants, `:ro` `plugins.json` validation, and `LONGMORSE_PLUGIN_URL_ALLOWLIST`; `alerts.json` remains deferred until pre-open-registration), `internal/obs` (structured JSON audit logs and `"alert": true` events), and `internal/store` with `internal/store/sqlite/` (WAL migrations, secondary indexes, opaque `PasswordHash`, `VACUUM INTO` backups, bounded sync quotas/tombstones, and `plugin_cleanup_outbox` leases).
    *   *Phase 2 verification:* Run Phase 2 Go unit tests, coverage floors, migration secret-column check, and `golangci-lint run` using the commands defined in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

3.  **Phase 3 — Auth, Authz, Admin Service/CLI, Plugin Proxy, HTTP API, Embedded Assets, and Server Binary**
    *   Implement `internal/auth` (bounded Argon2id semaphore, 30-day sliding sessions, `Sec-Fetch-Site`/`Origin`, `X-LongMorse-CSRF: 1`, rate limits) and `internal/authz` (`404` non-enumeration).
    *   Implement `internal/admin` (`admin.Service` CLI adapter without daemon IPC, dependency-based `plugins.json` validation, PID verification, parallel immediate cleanup) and `internal/pluginproxy` (lazy TTL `singleflight` manifest cache, DNS-safe connection drops, redirect blocking, route caps/timeouts, Worker HTTP CSP, `{hash}` asset rewriting, `410 Gone` recovery, header stripping).
    *   Create `web/embed.go` (`web/dist/.gitkeep`), wire `internal/httpapi` (`:8080` router mounting `web.DistFS`, emitting main-doc CSP on shell HTML while omitting it on `/plugins/{id}/client/{hash}/*`, `MaxBytesReader` caps, `GET /healthz`), and wire `cmd/longmorse` (`serve [--pidfile]` running the 5-minute maintenance ticker, `db backup`, and CLI `admin` subcommands) per [Technical Plan (Architecture)](#technical-plan-architecture), [Non-Functional Requirements](#non-functional-requirements), and [Core HTTP API, Store & CLI Plan](../plans/core-api-and-cli.md).
    *   *Phase 3 verification:* Run Phase 3 `CGO_ENABLED=0` build, unit coverage floors, and `golangci-lint run` using the commands defined in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

4.  **Phase 4 — Standalone Plugin Conformance Kit (`internal/tck`, `cmd/longmorse-tck`)**
    *   Implement `internal/tck` and standalone `cmd/longmorse-tck` black-box conformance runner and mock-server unit suite per [Four-Part Plugin Contract](./plugin-contract.md).
    *   *Phase 4 verification:* Run Phase 4 `CGO_ENABLED=0` build and `internal/tck` unit suite using the commands defined in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

5.  **Phase 5 — `client core` PWA and Embedded Static Build (`web/`)**
    *   Build the zero-framework TypeScript PWA under `web/`: port and generalize the CW engine from gitignored `docs/ephemeral/predecessor-cw/` (`<=64 MB` WAV rolling-chunk window, `detectDefaultAudioBackend` for Mobile Firefox, `LongMorseDocument` timeline compilation; remove `docs/ephemeral/predecessor-cw/` after Phase 5 completes).
    *   Implement IndexedDB `longmorse` v1 (`library_works`, `import_staging` atomic promotion, `sync_outbox` coalescing, System clear-data actions) and three-bucket sync (`origin: "local"` threads kept local-only, `"Add"` / on-demand `/v1/outline/{workRef...}` hydration on uncached remote threads, `412` three-way diff including `serverThread.deleted`, `syncedOwnerUserId` persisted on every login/sync, post-authentication sync bootstrap).
    *   Build the 5-tab, WCAG 2 Level A (AA desired) UI controls (with the `Admin` drawer item implemented per [Admin Web UI](./admin-web-ui.md)) and configure `sw.js` and `npm run build` (populating `web/dist/` for `web/embed.go`).
    *   *Phase 5 verification:* Run Phase 5 `npm run typecheck && npm run build && npm run test:coverage` (`>=95%` on `web/src/core/`) and verify `CGO_ENABLED=0 go build ./cmd/longmorse` embeds `web/dist/**`.

6.  **Phase 6 — Deployment Templates, Operator Documentation, and Integration/WCAG Suite**
    *   Create `deploy/` templates (`deploy/Containerfile.core` `FROM scratch` `65532:65532`, `deploy/podman-compose.yml`, `deploy/systemd/longmorse.service`, `deploy/reverse-proxy/nginx.conf`, `deploy/reverse-proxy/Caddyfile`, `deploy/examples/plugins.json`) and documentation (`docs/user/guide.md`, `docs/self-hosting/deployment.md` with non-root `systemd` and Podman `:U` / `chown` guidance, `docs/plugins/authoring-guide.md`).
    *   Implement and run gated integration and Playwright + `@axe-core/playwright` WCAG 2 suites (`tests/integration/`).
    *   *Phase 6 verification:* Run Phase 6 container build, gated Go/TS integration suites, and public-repo hygiene checks using the commands defined in [Repository Bootstrap & Deployment Plan](../plans/repo-bootstrap.md).

---

*Drafted with Elephant-Goldfish Model (EGM)*
