# Plan: Engineering Standards, Linting, Testing & Storage Discipline

*   **Status:** Implemented
*   **Date:** 2026-12-10
*   **Related Design Doc:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md)
*   **Companion Bootstrap Plan:** [Repository Bootstrap & Deployment Plan](./repo-bootstrap.md)

--------------------------------------------------------------------------------

## Purpose

This plan preserves concrete Go/TypeScript coding, linting, testing, storage-portability, and governance conventions outside the high-level architecture document so human contributors and coding agents have crisp, enforceable standards without bloating design specs.

--------------------------------------------------------------------------------

## 1. Go Central Error-Handling Strategy

*   **Domain error package (`internal/apperr`):** Define shared sentinel/typed domain errors (`ErrNotFound`, `ErrConflict`, `ErrUnauthorized`, `ErrForbidden`, `ErrInvalidInput`, `ErrRateLimited`, `ErrPayloadTooLarge`, `ErrUpstreamUnavailable`) wrapped with `%w` context as errors cross repository/service boundaries.
*   **Central HTTP handler adapter (`internal/httpapi`):** Route handlers implement `func(w http.ResponseWriter, r *http.Request) error`, keeping handler control flow flat (`if err != nil { return err }`) without duplicated error-response boilerplate:
    *   Maps domain errors to consistent HTTP status codes + sanitized JSON error payloads + `X-Request-ID`.
    *   Maps unauthorized/unknown plugin errors strictly to `404 Not Found` (never `403`).
    *   Logs unexpected `5xx` errors once at the boundary, never leaking internal SQL/OS details to clients.
    *   Treats `context.Canceled` cleanly without noisy false-alarm error logs.

--------------------------------------------------------------------------------

## 2. Go Linting, Complexity Ceilings & Per-Commit CI Discipline

*   **Formatting (`gofmt`):** Every commit must pass `gofmt -l` with zero unformatted files.
*   **Static analysis (`.golangci.yml`):**
    *   **Error-check strictness (all internal and external I/O checked):** `errcheck` (`check-type-assertions: true`, `check-blank: true`), `errorlint`, `bodyclose`, `sqlclosecheck`, `rowserrcheck`.
    *   **Auditable suppression (`nolintlint`):** `require-explanation: true` and `require-specific: true` so every `//nolint` names the linter and explains why.
    *   **Cognitive complexity guards against logic hidden in handlers:** Enable `gocognit` and `nestif` with tighter per-path ceilings on `internal/httpapi` and `internal/pluginproxy` (discouraging business logic inside I/O handlers while keeping domain packages easy to read).
    *   **Deliberately NOT enabled:** Do not enable `depguard` mock bans or `gochecknoglobals`; human code review remains required alongside automation.
*   **Per-commit CI execution (`.github/workflows/ci.yml`):** Check `gofmt -l`, `go vet ./...`, and `golangci-lint run` on every commit in a PR (using a shared CI lint cache and `--new-from-rev=<parent>` on intermediate commits, with a full lint pass on `HEAD`). Because core and plugins live in small separate repositories, full lint runtime stays low.

--------------------------------------------------------------------------------

## 3. Unit vs. Integration Testing & Mocking Guidelines

*   **Two-stage verification:** Run fast, strictly offline unit tests first (`go test ./...` and `npm test` with network `fetch` blocked); run build-tagged integration suites (`//go:build integration` and `npm run test:integration`) only after unit tests pass.
*   **No artificial standard-library error-injection wrappers:** Never introduce thin wrappers around `os`/`io`/stdlib purely to mock `if err != nil` error branches for artificial line-coverage padding. Structure code around real unit-testable domain logic plus genuine I/O integration tests.
*   **Permitted mocking helpers:** `testify/mock` (and `httptest.Server`) for Go service/proxy boundaries, `go-sqlmock` for narrow `internal/store/sqlite` control-flow/error-wrapping unit tests, and liberal standard mocking in TypeScript `client core` unit tests. Real temporary SQLite files (`t.TempDir()`), foreign-key cascades, WAL concurrency, and host `sqlite3` backup/restore compatibility belong in `tests/integration` (`//go:build integration`).
*   **Admin HTTP/CLI interface parity:** All administrative logic lives inside `internal/admin.Service` using typed JSON-serializable input/output structs, wired initially to the `podman exec longmorse-core longmorse admin ...` CLI adapter. When [Admin Web UI & HTTP API](../designs/admin-web-ui.md) is enabled, activate an automated unit test verifying every operation on `/admin/api/*` has a matching CLI subcommand and vice versa—with destructive server-topology commands (`admin plugin deprovision`) explicitly allow-listed as CLI-only.
*   **Tiered line-coverage targets:**
    *   `>= 95%` line coverage on `web/src/core/` (`npm run test:coverage`).
    *   `>= 90%` line coverage on Go pure logic/policy packages (`internal/{apperr,auth,authz,config}` and the HTTP error-mapping adapter).
    *   `>= 80%` line coverage on Go I/O packages (`internal/{store,pluginproxy,httpapi,admin}`).
    *   Browser adapters/UI (`web/src/adapters/`, `web/src/ui/`, `web/sw.js`) and `cmd/*` entrypoints are verified via targeted unit tests plus integration/accessibility tests rather than a global percentage floor.

--------------------------------------------------------------------------------

## 4. Storage Interfaces, PostgreSQL Portability & Secret Guardrails

### Repository Interfaces & Future PostgreSQL Checklist
*   **Zero SQL outside `internal/store`:** All application packages depend exclusively on narrow repository interfaces (`UserStore`, `SessionStore`, `GrantStore`, `SyncStore`, `CleanupOutboxStore`). SQLite queries live strictly in `internal/store/sqlite/` with **no** runtime SQL placeholder rewriter (`?` vs. `$1`).
*   **Free portable SQL discipline:** Keep DDL and SQL portable where it costs nothing: lowercase unquoted identifiers, portable types (`TEXT`, `INTEGER`; avoid `AUTOINCREMENT`), `INSERT ... ON CONFLICT (...) DO UPDATE SET ...` (never `INSERT OR REPLACE`), ISO-8601 UTC `TEXT` timestamps, and the regular `schema_migrations` table.
*   **Documented PostgreSQL migration path:** When migrating beyond single-node SQLite, add `internal/store/postgres/` implementing the exact `internal/store` interfaces (`$1` parameters, PG driver), select the adapter in startup wiring based on config, and supply an offline data copy command—requiring **zero changes** to `internal/httpapi`, `internal/auth`, `internal/authz`, `internal/admin`, or `internal/pluginproxy`.
*   **Outbox claim leases (`CleanupOutboxStore`):** In `internal/store/sqlite/`, claim due `plugin_cleanup_outbox` rows atomically via `UPDATE ... WHERE (locked_until IS NULL OR locked_until <= now)` using a `30s` `locked_until` lease (mapped to `FOR UPDATE SKIP LOCKED` in future `internal/store/postgres/`).

### Compile-Time & 80/20 Secret Guardrails
*   **Opaque secret types:** `PasswordHash` (and future `SealedSecret` from [Plugin Upstream OAuth](../designs/plugin-upstream-oauth.md)) wrap an unexported string field, implement `fmt.Stringer` returning `"[REDACTED]"`, and reject JSON marshaling so secret strings fail to leak via structs or logs.
*   **80/20 SQL migration column-naming check (CI unit test):** Inspects SQL migration strings in `internal/store/sqlite/migrations.go` and fails if any column matching secret-indicating names (`secret`, `token`, `password`, `credential`, `private_key`, `refresh`) does not end in `_hash` (or `_ciphertext` when reversible encryption is adopted) unless explicitly allowlisted with an explanatory comment. Also assert known test hashes/secrets never leak unexpectedly in backup integration tests.
    *   *Explicit scope statement:* This test is intentionally an **80/20 developer and AI-agent aid** to catch accidental plaintext secret columns early—it is not formal verification and does not need to cover adversarial edge cases. Document this purpose clearly in `CONTRIBUTING.md` and `docs/plugins/authoring-guide.md`.

--------------------------------------------------------------------------------

## 5. Governance, Accessibility & Public-Repo Hygiene (`CONTRIBUTING.md`)

*   **Explicit LLM usage policy:** A human is always responsible for every contribution; autonomous agents are strictly prohibited from contributing or interacting in any way. Humans are welcome to use LLMs as tools, should disclose that they used LLMs, and are not required to disclose which LLM brand or model was used.
*   **Accessibility standard:** Target **WCAG 2 Level A (required)** and **Level AA (desired)** across contrast (`>= 4.5:1` text, `>= 3:1` controls across dark/light themes), keyboard focus/reflow at 200% zoom, non-gesture control parity, and zero `aria-live` interference during live CW playback. Automated WCAG checks live in CI, and `README.md` / user docs explicitly invite bug reports for any barrier encountered by blind or low-vision operators.
*   **Public-repo hygiene:** Strictly keep `docs/ephemeral/` gitignored (never committed except `.gitkeep`), enforce CI checks blocking private plugin names/URLs from public repositories, and document `docs/designs/` vs. `docs/plans/` vs. `docs/ephemeral/`.
