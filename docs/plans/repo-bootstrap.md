# Plan: Repository Bootstrap, Toolchain, CI/Release & Deployment Templates

*   **Status:** Implemented
*   **Date:** 2026-12-11
*   **Related Design Doc:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md)
*   **Companion Standards:** [Engineering Standards & Testing Strategy](./engineering-standards.md)
*   **Core API & Store Spec:** [Core HTTP API, Store & CLI Plan](./core-api-and-cli.md)
*   **CW Engine Spec:** [CW Engine Generalization & Predecessor Porting Plan](./cw-engine-and-porting.md)

--------------------------------------------------------------------------------

## Purpose

This plan defines the exact repository file allowlist (`Create`), pinned Go and TypeScript toolchains with dependency rationales, GitHub Actions CI and release workflows, container and reverse-proxy templates, self-hosting operational runbooks, and phased verification commands for the public `LongMorse` core repository.

--------------------------------------------------------------------------------

## 1. Explicit Repository File Allowlist (`Create` Paths by Phase)

All deliverables below are repository-relative **`Create`** targets (the only glob permitted is for compiled/copied build output under `web/dist/**`). Existing committed architecture and plan files under `docs/designs/` and `docs/plans/` are excluded from this creation list.

### Phase 1: Repository Bootstrap, Toolchain, `contracts/`, & CI
*   `LICENSE`, `.gitignore` (ignoring `docs/ephemeral/*`, `!docs/ephemeral/.gitkeep`, build artifacts, `*.db*`, `node_modules/`, `dist-test/`, `web/dist/*`, `!web/dist/.gitkeep`), `docs/ephemeral/.gitkeep`, `README.md`, `CONTRIBUTING.md`.
*   `go.mod`, `go.sum`, `.golangci.yml` (`version: "2"`), `Makefile`, `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json` (both `tsconfig.json` and `tsconfig.build.json` explicitly exclude `"docs"` so TypeScript never inspects `docs/ephemeral/predecessor-cw/`).
*   `.github/workflows/ci.yml`, `.github/workflows/release.yml`.
*   `web/test/helpers/offline-guard.ts` *(included in Phase 1 so `npm test` runs offline from the first milestone)*.
*   `contracts/contracts.go`, `contracts/contracts_test.go`, `contracts/schemas/PluginManifest.schema.json`, `contracts/schemas/BrowseResponse.schema.json`, `contracts/schemas/SettingsSchema.schema.json`, `contracts/schemas/LongMorseDocument.schema.json`, `contracts/schemas/WorkOutlineResponse.schema.json`, `contracts/fixtures/manifest.valid.json`, `contracts/fixtures/manifest.invalid.json`, `contracts/fixtures/browse.valid.json`, `contracts/fixtures/browse.invalid.json`, `contracts/fixtures/settings_schema.valid.json`, `contracts/fixtures/settings_schema.invalid.json`, `contracts/fixtures/document.valid.json`, `contracts/fixtures/document.invalid.json`, `contracts/fixtures/work_outline.valid.json`, `contracts/fixtures/work_outline.invalid.json`, `contracts/contracts.test.ts`.

### Phase 2: Core Storage, Config, Errors & Observability (`internal/`)
*   `internal/apperr/errors.go`, `internal/apperr/errors_test.go`.
*   `internal/config/defaults.go`, `internal/config/plugins.go`, `internal/config/allowlist.go`, `internal/config/config_test.go`.
*   `internal/obs/logger.go`, `internal/obs/logger_test.go`.
*   `internal/store/store.go`, `internal/store/secret.go`, `internal/store/secret_test.go`.
*   `internal/store/sqlite/db.go`, `internal/store/sqlite/migrations.go`, `internal/store/sqlite/users.go`, `internal/store/sqlite/sessions.go`, `internal/store/sqlite/grants.go`, `internal/store/sqlite/sync.go`, `internal/store/sqlite/outbox.go`, `internal/store/sqlite/backup.go`, `internal/store/sqlite/migrations_test.go`, `internal/store/sqlite/sqlite_test.go`.

### Phase 3: Auth, Authz, Admin CLI, Plugin Proxy & Server Binary (`internal/`, `cmd/longmorse`)
*   `internal/auth/password.go`, `internal/auth/session.go`, `internal/auth/csrf.go`, `internal/auth/ratelimit.go`, `internal/auth/auth_test.go`.
*   `internal/authz/access.go`, `internal/authz/access_test.go`.
*   `internal/admin/service.go`, `internal/admin/cleanup.go`, `internal/admin/sighup.go`, `internal/admin/service_test.go`.
*   `internal/pluginproxy/proxy.go`, `internal/pluginproxy/manifest_cache.go`, `internal/pluginproxy/proxy_test.go`.
*   `internal/httpapi/server.go`, `internal/httpapi/handlers_auth.go`, `internal/httpapi/handlers_sync.go`, `internal/httpapi/handlers_bootstrap.go`, `internal/httpapi/handlers_plugin.go`, `internal/httpapi/httpapi_test.go`.
*   `cmd/longmorse/main.go`, `cmd/longmorse/serve.go`, `cmd/longmorse/backup.go`, `cmd/longmorse/admin.go`, `cmd/longmorse/main_test.go`.
*   `web/embed.go` (`//go:embed all:dist`) and `web/dist/.gitkeep` *(created and mounted by `internal/httpapi/server.go` in Phase 3 so Phase 5 populates `web/dist/` without modifying Phase 3 Go code)*.

### Phase 4: Standalone Plugin Conformance Kit (`internal/tck`, `cmd/longmorse-tck`)
*   `internal/tck/runner.go`, `internal/tck/checks.go`, `internal/tck/tck_test.go`.
*   `cmd/longmorse-tck/main.go`, `cmd/longmorse-tck/main_test.go`.

### Phase 5: `client core` PWA & Embedded Build (`web/`)
*   `web/index.html`, `web/styles.css`, `web/manifest.webmanifest`, `web/sw.js`, `web/icons/icon-192.png`, `web/icons/icon-512.png`, `web/icons/icon-maskable-512.png`.
*   `web/src/core/constants.ts`, `web/src/core/types.ts`, `web/src/core/morse.ts`, `web/src/core/scheduler.ts`, `web/src/core/wav.ts`, `web/src/core/sentences.ts`, `web/src/core/timeline.ts`, `web/src/core/playback.ts`, `web/src/core/abbreviations.ts`, `web/src/core/i18n.ts`, `web/src/core/locales/en.ts`, `web/src/core/locales/es.ts`, `web/src/core/storage.ts`, `web/src/core/threads.ts`, `web/src/core/sync_diff.ts`.
*   `web/src/adapters/audio-engine.ts`, `web/src/adapters/web-audio-engine.ts`, `web/src/adapters/wav-audio-engine.ts`, `web/src/adapters/wake-lock.ts`, `web/src/adapters/idb.ts`, `web/src/adapters/worker_host.ts`, `web/src/adapters/http_client.ts`, `web/src/adapters/local_import.ts`.
*   `web/src/ui/app.ts`, `web/src/ui/player_view.ts`, `web/src/ui/drawer_nav.ts`, `web/src/ui/settings_drawer.ts`, `web/src/ui/threads_modal.ts`, `web/src/ui/location_picker.ts`, `web/src/ui/source_settings_renderer.ts`, `web/src/main.ts`.
*   `web/test/core/morse_timeline.test.ts`, `web/test/core/wav_budget.test.ts`, `web/test/core/sync_diff.test.ts`, `web/test/core/storage_i18n.test.ts`, `web/test/adapters/idb_staging.test.ts`, `web/test/adapters/worker_host.test.ts`, `web/test/ui/wcag_controls.test.ts`, `web/test/ui/source_settings_ui.test.ts`, `web/test/sw_safety.test.ts`.

### Phase 6: Deployment Templates, User/Operator Docs & Integration Suite
*   `deploy/Containerfile.core`, `deploy/podman-compose.yml`, `deploy/systemd/longmorse.service`, `deploy/reverse-proxy/nginx.conf`, `deploy/reverse-proxy/Caddyfile`, `deploy/examples/plugins.json`. *(Note: `deploy/examples/alerts.json` is deferred until pre-open-registration alerting is added per `longmorse-initial-design.md`.)*
*   `docs/user/guide.md`, `docs/self-hosting/deployment.md`, `docs/plugins/authoring-guide.md`.
*   `tests/integration/sqlite_compat_test.go`, `tests/integration/plugin_e2e_test.go`, `tests/integration/offline_sync_e2e.test.ts`.

--------------------------------------------------------------------------------

## 2. Pinned Toolchain, Scripts & Approved Dependencies

*   **Go module path & version:** `module github.com/LongMorse/LongMorse`, **`go 1.27`** (uses standard Go 1.22+ `net/http` method/wildcard routing and standard library packages), paired with **`golangci-lint v2`** (`version: "2"` `.golangci.yml` schema, compatible with Go `1.27`).
*   **Node & TypeScript:** **`Node >= 26` LTS** (`npm`), **`typescript` `~5.8`**, zero runtime dependencies bundled into `web/dist/`.
*   **Approved Go dependencies (`go.mod` — with rationales):**
    *   `modernc.org/sqlite` — pure-Go SQLite driver enabling `CGO_ENABLED=0` multi-arch static builds in `FROM scratch`.
    *   `golang.org/x/crypto` — official Argon2id implementation (not in Go stdlib).
    *   `golang.org/x/sync` — official `singleflight.Group` for deduplicated `/v1/manifest` probes (zero transitive deps).
    *   `github.com/google/uuid` — standard RFC 4122/9562 UUID generation (`user_id`, `thread_id`, `X-Request-ID`, zero transitive deps).
    *   `github.com/santhosh-tekuri/jsonschema/v6` — pure-Go Draft 2020-12 JSON Schema validator so `go test` and `cmd/longmorse-tck` validate plugin responses against the canonical `contracts/schemas/*.schema.json` files rather than duplicating schema rules in Go (zero transitive deps).
    *   `github.com/DATA-DOG/go-sqlmock` & `github.com/stretchr/testify` *(test-only)* — approved in [Engineering Standards](./engineering-standards.md) for SQLite error-wrapping unit tests and mock assertions.
*   **Approved TypeScript `devDependencies` (`package.json` `dependencies: {}` — with rationales):**
    *   `typescript` (`~5.8`) & `@types/node` (`^26`) — strict typechecking and ES module compilation (`tsc -p tsconfig.build.json`) matching `node:test`.
    *   `linkedom` — lightweight pure-JS DOM implementation for fast offline UI/ARIA unit tests under `node:test` without launching a browser.
    *   `fake-indexeddb` — in-memory IndexedDB API in Node so offline unit tests verify real IDB transactions, `keyPath`s, and `import_staging` promotion.
    *   `ajv` & `ajv-formats` — validates `contracts/fixtures/*.json` against `contracts/schemas/*.schema.json` on the TypeScript side so contract checks match Go `jsonschema/v6`.
    *   `playwright` & `@axe-core/playwright` — gated `npm run test:integration` runner verifying real Service Worker offline boot, `navigator.locks`, `412` sync flows, and computed WCAG 2 Level A/AA contrast/200% zoom reflow.
        *   *Browser prerequisite (dev/CI only):* `playwright` downloads its own browser binary; run `npx playwright install chromium` (and `npx playwright install-deps chromium` on Linux if headless shared libraries are absent; optionally add `firefox` for Mobile Firefox `wav-audio` testing). Offline unit tests require zero browsers.
*   **`package.json` scripts & `Makefile` targets:**
    *   `npm run typecheck:contracts`: `tsc --noEmit` (Phase 1+ check ignoring `docs/`)
    *   `npm run typecheck`: `tsc --noEmit && tsc -p tsconfig.build.json --noEmit` (Phase 5+ check once `web/src/` exists)
    *   `npm run build`: removes generated `web/dist/js`, `web/dist/icons`, and `web/dist/{index.html,styles.css,manifest.webmanifest,sw.js}` while **preserving `web/dist/.gitkeep`**, compiles `tsc -p tsconfig.build.json` (`web/dist/js/**/*.js`), and copies static PWA files (`web/{index.html,styles.css,manifest.webmanifest,sw.js,icons/}`) into `web/dist/`.
    *   `npm test`: `tsc && node --import ./dist-test/web/test/helpers/offline-guard.js --test "dist-test/**/*.test.js"` *(single matching glob so Phases 1–4 pass before Phase 5 adds `web/test/**/*.test.ts`; `tests/integration/offline_sync_e2e.test.ts` is excluded from unit `tsconfig.json` / `dist-test`)*
    *   `npm run test:coverage`: `tsc && node --import ./dist-test/web/test/helpers/offline-guard.js --test --experimental-test-coverage --test-coverage-include="dist-test/web/src/**/*.js" "dist-test/**/*.test.js"` (enforcing `>=95%` on `web/src/core/`).
    *   `npm run test:integration`: Playwright + `@axe-core/playwright` E2E against running test core/mock servers (`tests/integration/offline_sync_e2e.test.ts`).
    *   `Makefile` exposes `build`, `test`, `lint`, `test-integration`, and `hygiene` (scanning `git ls-files` tracked files only so staged snapshots inside gitignored `docs/ephemeral/` do not fail local hygiene checks).

--------------------------------------------------------------------------------

## 3. Initial GitHub Workflows (`.github/workflows/`)

### Continuous Integration (`.github/workflows/ci.yml`)
Triggered on pushes and pull requests targeting main branches:
1.  **Per-commit hygiene & Go static checks:** Loop across commits in a PR checking `gofmt -l`, `go vet ./...`, and `golangci-lint run` (using a cached lint build + `--new-from-rev=<parent>` on intermediate commits and full check on `HEAD`).
2.  **Public-repo hygiene:** Verify zero private plugin names, private upstream URLs, or internal predecessor codenames anywhere in tracked files, zero tracked files under `docs/ephemeral/` besides `.gitkeep`, and zero local `/home/` filesystem paths in docs.
3.  **Fast offline unit tests & coverage:** Run `go test -cover ./...` (`contracts/`, `internal/*`, `cmd/*`, 80/20 migration secret-column naming check) and `npm run typecheck && npm run build && npm run test:coverage` (`offline-guard` blocking `fetch`, `fake-indexeddb`, `linkedom`, `ajv`, `>=95%` `web/src/core/`).
4.  **Separate integration suite (runs only after unit tests pass):** `go test -tags=integration ./tests/integration/...` and `npm run test:integration` (installing Chromium via `npx playwright install --with-deps chromium`).

### Automated Tag Releases (`.github/workflows/release.yml`)
Triggered automatically on pushing version tags (`v*`):
1.  Run `npm run typecheck && npm run build` so `web/embed.go` embeds `web/dist/**`.
2.  Build `CGO_ENABLED=0` static binaries (`longmorse` from `./cmd/longmorse` and `longmorse-tck` from `./cmd/longmorse-tck`) for Linux `amd64` and `arm64`.
3.  Generate **`LongMorse-vendor-<version>.tar.gz`** from a clean checkout via `go mod vendor` archiving **only** `vendor/`, and verify offline buildability by unpacking into a fresh source copy and running `CGO_ENABLED=0 go build -mod=vendor ./...`.
4.  Publish binaries, `LongMorse-vendor-<version>.tar.gz`, and `SHA256SUMS` as GitHub Release assets.

--------------------------------------------------------------------------------

## 4. Container & Reverse-Proxy Templates (`deploy/`)

*   **`deploy/Containerfile.core` (`FROM scratch` + non-root UID/GID `65532:65532`):** Multi-stage build compiling `web/dist/` + `CGO_ENABLED=0` `/longmorse` binary into **`FROM scratch`**, copying `/etc/ssl/certs/ca-certificates.crt` from the builder stage, setting `USER 65532:65532`, exposing `:8080`, and setting `ENTRYPOINT ["/longmorse"]` `CMD ["serve"]` directly as PID 1 without `tini`.
    *   *Why `65532:65532`:* `FROM scratch` has no `/etc/passwd`, so `USER` must be numeric; `65532` is the standard Distroless `nonroot` UID/GID placed below `65534` (`nobody`) to avoid colliding with host human accounts (`1000+`) or OS system accounts (`1–999`). Document `chown 65532:65532 ./data` for rootful Docker and `:U` volume labeling (or `podman unshare chown 65532:65532 ./data`) for rootless Podman.
*   **`deploy/podman-compose.yml`:** Runs `longmorse-core` alongside external plugin services on an `internal: true` plugin network (zero host ports on plugins), mounting host `/data` (`:rw` for `/data/longmorse.db`), `:ro` config directory holding `plugins.json`, and `LONGMORSE_PLUGIN_URL_ALLOWLIST` (fail-closed if unset when `plugins.json` defines plugins).
*   **Bare-Metal `systemd` (`deploy/systemd/longmorse.service` & docs):** Instruct operators to create a dedicated non-root `longmorse` service account (`useradd --system ...`), never run `longmorse` as root (no in-app UID checks required), run `longmorse serve --pidfile /run/longmorse/longmorse.pid` (with `LONGMORSE_PIDFILE` configured and `ExecReload=/bin/kill -HUP $MAINPID`), and run admin commands via `sudo -u longmorse longmorse admin ...`.
*   **Reverse-Proxy Templates (`deploy/reverse-proxy/nginx.conf` and `deploy/reverse-proxy/Caddyfile`):**
    *   *Why ship both templates:* `nginx.conf` serves operators who already run nginx (typically with Certbot/ACME), while `Caddyfile` serves operators who want Caddy's single-file automatic Let's Encrypt HTTPS without separate certificate tooling.
    *   **Directives in both templates:** Terminate TLS, proxy to `longmorse-core:8080`, set `Strict-Transport-Security: max-age=31536000; includeSubDomains` and `X-Content-Type-Options: nosniff`, plus a commented `admin` block (`location ^~ /admin` -> `return 403;` or allowlist IP ranges in `nginx.conf`, `@admin path /admin*` `respond @admin 403` / `remote_ip` allowlist in `Caddyfile`) aligned with [Admin Web UI](../designs/admin-web-ui.md). Do **not** set a proxy-wide `Content-Security-Policy` header: `server core` emits the main-doc CSP (`default-src 'self'; script-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'`) on shell HTML responses while omitting it on `/plugins/{id}/client/{hash}/*` (where `server core` sets the Worker HTTP CSP including `'wasm-unsafe-eval'` and `connect-src 'none'`), ensuring browser header intersection never strips `'wasm-unsafe-eval'`.
*   **Deferred Optional Alerting (`alerts.json`, Planned Before Open Registration):** Omitted from Phases 1–6 initial templates; defined ahead of open registration alongside SMTP verification to route structured `"alert": true` events to webhooks (`url`, `headers`, `bodyTemplate`, per-`(event, subject)` cooldowns) or email recipients.

--------------------------------------------------------------------------------

## 5. Operational Runbooks (`docs/self-hosting/deployment.md`)

1.  **SQLite Online Snapshot (`podman exec` + `VACUUM INTO`, requires `~2x` DB free space on `/data` transiently, `BackupBusyTimeout = 30s`):**
    *   At the start of `db backup`, sweep only stale `.longmorse-backup-*.tmp` files older than `BackupStaleTempAge` (`24h`) in the target/temp directory and always delete the active temp file via `defer os.Remove`.
    *   **Path mode:** `podman exec longmorse-core longmorse db backup /data/backups/snap.db` creates a unique temp file (`os.CreateTemp` in `/data/backups/` matching `.longmorse-backup-*.tmp`), runs `VACUUM INTO`, and atomically `os.Rename`s over `snap.db`.
    *   **Stdout mode:** `podman exec longmorse-core longmorse db backup > snap.db` creates a unique temp file (`os.CreateTemp` in `/data/` matching `.longmorse-backup-*.tmp`), runs `VACUUM INTO`, streams bytes to stdout, and removes the temp file via `defer os.Remove`.
    *   Copy static `plugins.json` alongside `snap.db`.
2.  **Plain-Text SQL Backup Path:** Run host `sqlite3` against the offline snapshot: `sqlite3 snap.db .dump > backup.sql`.
3.  **Restore Paths (Container Stopped):** Stop `longmorse-core` (`podman compose stop longmorse-core`), back up existing `/data/longmorse.db*` (removing stale `-wal`/`-shm` files), replace `/data/longmorse.db` with `snap.db` or recreate via `sqlite3 /path/to/data/longmorse.db < backup.sql`, verify `65532:65532` permissions / SELinux labels, and start `longmorse-core`.
4.  **Rolling Plugin Updates:** Run `podman compose up -d` followed by `podman exec longmorse-core longmorse admin plugin status --refresh` (validates `plugins.json` first without `SIGHUP` on error; else signals `SIGHUP`, probes enabled plugins, exits `1` if unavailable/incompatible).
5.  **CLI-Only Plugin List, Dependency-Based Validation & Cleanup:**
    *   `podman exec longmorse-core longmorse admin plugin list` inspects configured plugins and orphaned SQLite grant/outbox IDs offline.
    *   `podman exec longmorse-core longmorse admin plugin deprovision <plugin-id> [--yes]` cleans `plugin_grants` and orphaned `plugin_cleanup_outbox` rows only after confirming `<plugin-id>` is absent/disabled in `plugins.json`.
    *   **Dependency-based `plugins.json` validation:** Commands that only need SQLite (`admin user create|list|disable|enable|reset-password`, `admin grant list|revoke`, `admin cleanup list`) never block on invalid `plugins.json` (`admin grant revoke` commits + enqueues outbox rows, warning if immediate HTTP cleanup was skipped; `admin user disable` handles incident lockout). Commands needing `plugins.json` definitions or endpoints (`admin plugin *`, `admin grant add`, `admin user delete`, `admin cleanup flush`) validate and fail fast before mutating SQLite. For `admin plugin status --refresh`, verify `/proc/<pid>/comm == longmorse` on both `LONGMORSE_PIDFILE`/`--pidfile` and container PID 1 before signaling `SIGHUP`.
    *   `podman exec longmorse-core longmorse admin cleanup flush` runs immediate outbox retries on demand.

--------------------------------------------------------------------------------

## 6. Phased Verification & Required Test Case Matrix

*   **Exact Checkpoint Commands:**
    *   **Phase 1:** `gofmt -l .`, `go vet ./contracts/...`, `go test ./contracts/...`, `npm run typecheck:contracts`, `npm test`
    *   **Phase 2:** `go test -cover ./internal/apperr/... ./internal/config/... ./internal/obs/... ./internal/store/...` (`>=90%` pure logic, `>=80%` `internal/store`), `golangci-lint run`
    *   **Phase 3:** `CGO_ENABLED=0 go build ./cmd/longmorse`, `go test -cover ./internal/... ./cmd/longmorse/...` (`>=90%` policy/auth/authz, `>=80%` handlers/proxy/admin), `golangci-lint run`
    *   **Phase 4:** `CGO_ENABLED=0 go build ./cmd/longmorse-tck`, `go test -cover ./internal/tck/... ./cmd/longmorse-tck/...`
    *   **Phase 5:** `npm run typecheck && npm run build && npm run test:coverage` (`>=95%` on `web/src/core/`), `CGO_ENABLED=0 go build ./cmd/longmorse`
    *   **Phase 6:** `podman build -f deploy/Containerfile.core .`, `go test -tags=integration ./tests/integration/...`, `npm run test:integration`, and public-repo hygiene grep.
*   **Required Test Cases (Must Exist Before Phase Exit):**
    1.  **Phase 1 (`contracts/`):** Valid and invalid golden fixture validation in both Go (`jsonschema/v6`) and TS (`ajv`) for `PluginManifest`, `BrowseResponse`, `SettingsSchema`, `LongMorseDocument`, and `WorkOutlineResponse` (unknown `schemaVersion`, invalid block kind, missing `workId`).
    2.  **Phase 2 (`internal/{config,store,obs}`):** Reject unset allowlist when plugins exist, reject `unix://`/`@` userinfo/`..`/query/fragment; 80/20 migration secret-column naming check; `go-sqlmock` store error wrapping; `VACUUM INTO` unique temp file + `>24h` stale sweep; `listening_threads` `MaxTotalThreadRowsPerUser` pruning + `TombstoneRetention` sweep; `plugin_cleanup_outbox` `ClaimDue` + `HasActiveLease` / `GrantLeaseWaitTimeout` -> `ErrConflict`.
    3.  **Phase 3 (`internal/{auth,authz,admin,pluginproxy,httpapi}`):** Argon2id semaphore `4` slots (`>500 ms` -> `503` + `Retry-After: 5`); 30-day sliding session extending when >1 day old and skipping DB writes within 1 day; CSRF `Sec-Fetch-Site`/`Origin` + `X-LongMorse-CSRF: 1`; `CanAccessPlugin` returning `404` on unauthorized/unknown plugins; `X-LongMorse-Language` read/validate/re-injection (fallback `Accept-Language` -> `"en"`), inbound `X-LongMorse-*` & outbound `Set-Cookie` stripping; `CheckRedirect` -> `502`; per-route caps/timeouts & Worker HTTP CSP (`connect-src 'none'`); `{hash}` URL rewrite + mismatch `410 Gone` inline re-probe; catch-all multi-segment `unitId` proxy; `?<pluginId>.<key>=<value>` content-variant forwarding; `manifest.id !== plugins.json.id` -> `"incompatible"`; dependency-based `plugins.json` split (`admin user disable` / `admin grant revoke` succeed vs `admin user delete` / `admin plugin status` fail fast); `MaxBytesReader` `413` caps; `/api/me/bootstrap` returning `200 { authenticated: false }` on expired cookie; `PUT /api/sync/settings` unconditional latest-wins vs `PUT`/`DELETE /api/sync/threads/{id}` `If-Match` `412` + idempotent `204`.
    4.  **Phase 4 (`internal/tck`):** Pass against conformant mock plugin; fail on bad manifest, bare npm specifier in `/v1/client/*`, outbound `Set-Cookie`, non-idempotent `DELETE /v1/users/{userId}`, and timeout.
    5.  **Phase 5 (`web/` offline unit tests):** `LongMorseDocument` timeline compilation (`heading`, `divider`, `header.announceInMorse`, `annotation` `visual-only`/`keyed`, `presentation.whenFalse: "hide" | "mute"`); `detectDefaultAudioBackend` (`Firefox && Mobile` only); BCP-47 primary-subtag fallback; `import_staging` isolation & rollback on `parseError`/`cancelImport`/`QuotaExceededError` preserving existing committed `documents`; `412` three-way diff cases 1, 2, and 3; `origin: "local"` threads never synced; `syncedOwnerUserId` persisted on login/sync preventing leakage after session expiry; swept-tombstone full-list reconciliation; System clear-data matrix; `410 Gone` single-retry cap; `sw.js` route bypass & `response.redirected` rejection.
    6.  **Phase 6 (`tests/integration/`):** Real SQLite WAL + `ON DELETE CASCADE` + `VACUUM INTO` snapshot + host `sqlite3 .dump`/stopped restore (`-wal`/`-shm` cleanup); end-to-end mock plugin proxy + `longmorse-tck`; Playwright (`chromium`) offline boot past session expiry, `412` conflict UI, `navigator.locks` orphan sweep, and `@axe-core/playwright` WCAG 2 Level A/AA checks (no `aria-live` collision + 200% zoom reflow).
