# Plan: Admin Web UI & HTTP Admin API

*   **Status:** Approved (Target: Closed Beta — Ready for Implementation)
*   **Date:** 2026-12-16
*   **Related Design:** [Admin Web UI & HTTP Admin API](../designs/admin-web-ui.md), [LongMorse Technical Design Document](../designs/longmorse.md)
*   **Related Plans:** [Core HTTP API, Store & CLI Plan](./core-api-and-cli.md), [Engineering Standards & Testing Strategy](./engineering-standards.md), [Repository Bootstrap & Deployment Plan](./repo-bootstrap.md)

--------------------------------------------------------------------------------

## Scope & Confirmed Decisions

`server core` already implements all administrative domain operations on `internal/admin.Service` wired to `longmorse admin ...` CLI subcommands. This plan exposes those operations over a single-listener `:8080` Web UI (`GET /admin/`) and JSON API (`/admin/api/*`) for closed beta operators without adding new containers, listeners, or runtime infrastructure.

1.  **HTTP self-lockout guardrails:** HTTP admin endpoints MUST block an authenticated admin from disabling or deleting their own active account (`409 Conflict`, code `cannot_modify_self`), while keeping `longmorse admin user disable` / `delete` CLI commands unrestricted for emergency recovery.
2.  **English-only `/admin/` UI:** The standalone `/admin/` Web UI ships in English only; only the conditional **Admin** link inside the main app `☰` navigation drawer uses the existing `en`/`es` UI locales.
3.  **Single-listener `:8080` security & CSP posture:**
    *   Serve `GET /admin/` and `/admin/api/*` on the existing `:8080` server, reusing `longmorse_session` (`HttpOnly; SameSite=Lax`, `; Secure` unless `--insecure-dev-cookies`).
    *   Enforce `principal.Role == "admin"`, check both `path.Clean("/" + r.URL.Path)` and `path.Clean("/" + r.URL.EscapedPath())` inside `Server.Handler()` middleware to emit `Cache-Control: no-store` and `Vary: Cookie` whenever either matches `/admin` or `/admin/*` (covering `GET //admin`, `GET /./admin/`, `GET /admin/%2e%2e/index.html`, and `http.ServeMux`-generated `301`/`405` responses), enforce `auth.CheckAdminCSRF` before session authentication on all mutating routes (`POST`/`DELETE`), and enforce per-user rate limiting.
    *   Emit hardened HTML security headers on every admin HTML response (including static `401`/`403` error pages, with zero `WWW-Authenticate` header, zero reflected request input, and zero inline `<style>`/`style="..."` attributes): `adminDocCSP = mainDocCSP + "; base-uri 'none'; form-action 'self'"`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
    *   Serve zero inline `<script>` tags, use `createElement`/`textContent` exclusively (zero `innerHTML`), avoid native `alert`/`confirm`/`prompt` dialogs, and meet WCAG 2 Level A/AA (`44px` minimum touch targets, `:focus-visible`, `<label for>`, `aria-live="polite"` status banner).

--------------------------------------------------------------------------------

## Milestone 1 — Canonical Operation Registry, Session Revocation & CLI Parity

Prevent `cmd/longmorse admin` and `/admin/api/*` from drifting when methods are added or changed on `internal/admin.Service`, and close session-lifecycle, TOCTOU, and long-request gaps inside `internal/config`, `internal/admin`, `internal/auth`, `internal/httpapi`, and `internal/pluginproxy`.

*   **Files to create / modify:**
    *   `internal/config/defaults.go` *(adds Milestone 1 shared bounds so Milestone 1 compiles standalone: `MaxGrantNoteBytes = 512`, `PluginProbeConcurrency = 8`, `CleanupWorkerConcurrency = 4`, `CleanupFlushMaxDuration = 20 * time.Second`, `CleanupMarkTimeout = 5 * time.Second`)*
    *   `internal/admin/operations.go` *(new)*
    *   `internal/admin/operations_test.go` *(new)*
    *   `internal/admin/service.go`
    *   `internal/admin/cleanup.go`
    *   `internal/auth/session.go`
    *   `internal/httpapi/handlers_auth.go`
    *   `internal/pluginproxy/manifest_cache.go`
    *   `cmd/longmorse/admin.go`
    *   `cmd/longmorse/admin_parity_test.go` *(new)*
*   **Registry (`internal/admin/operations.go` & `operations_test.go`):**
    *   Define `OperationName` string constants and `OperationSpec { Name OperationName; MethodName string; CLIOnly bool }`, exported via `AllOperations() []OperationSpec`, covering all 14 exported `*admin.Service` methods:
        *   Users: `OpCreateUser` (`CreateUser`), `OpListUsers` (`ListUsers`), `OpDisableUser` (`DisableUser`), `OpEnableUser` (`EnableUser`), `OpDeleteUser` (`DeleteUser`), `OpResetPassword` (`ResetPassword`).
        *   Grants: `OpAddGrant` (`AddGrant`), `OpRevokeGrant` (`RevokeGrant`), `OpListGrants` (`ListGrants`).
        *   Plugins: `OpListPlugins` (`ListPlugins`), `OpPluginStatus` (`PluginStatus`), `OpDeprovisionPlugin` (`DeprovisionPlugin`, **`CLIOnly: true`**).
        *   Cleanup Outbox: `OpListCleanupOutbox` (`ListCleanupOutbox`), `OpFlushCleanupOutbox` (`FlushCleanupOutbox`).
    *   `internal/admin/operations_test.go`: Use `reflect.TypeFor[*Service]()` to assert 1-to-1 correspondence between exported methods on `*admin.Service` and `AllOperations()`, and assert `CLIOnly` is `true` **only** for `OpDeprovisionPlugin`.
*   **CLI Dispatch & Parity (`cmd/longmorse/admin.go` & `admin_parity_test.go`):**
    *   Extract an explicit command-to-`OperationName` lookup/dispatch map (`cliAdminOps = map[[2]string]admin.OperationName{...}`) wired directly into `runAdmin` dispatch.
    *   `cmd/longmorse/admin_parity_test.go`: Assert every `OperationName` in `admin.AllOperations()` is present in `cliAdminOps` and every mapped command routes cleanly through `runAdmin` dispatch.
*   **Session, Cleanup & Manifest Hardening (`service.go`, `cleanup.go`, `session.go`, `handlers_auth.go`, `manifest_cache.go`):**
    1.  **Session revocation & TOCTOU closure across `DisableUser`, `ResetPassword`, `handleLogin`, and `AuthenticateRequest`:**
        *   In `internal/admin/service.go` (`setUserStatus` when `status == store.StatusDisabled` and `ResetPassword`): call `s.sessions.RevokeOtherSessions(revokeCtx, ua.User.UserID, "", s.now().UTC())` when `s.sessions != nil` using `revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), config.CleanupMarkTimeout)` (`defer cancel()`) and propagate any revocation error so client disconnects never leave old 30-day sessions unrevoked after commit.
        *   In `internal/httpapi/handlers_auth.go` (`handleLogin`): `handleLogin` is already at `gocognit == 14` (`.golangci.yml` fails at `>= 15`), so extract a helper `recheckLoginUser(ctx context.Context, username string, verifiedHash store.PasswordHash) (store.User, error)` called right after `s.hasher.Verify(...)` succeeds and before `s.sessionMgr.Issue(...)`. Inside `recheckLoginUser`:
            1.  Re-fetch `freshUA, err := s.users.GetUserByUsername(ctx, username)`; map `errors.Is(err, apperr.ErrNotFound)` to `apperr.Unauthorized("invalid_credentials", "invalid username or password")` (avoiding `404` leakage on concurrent deletion).
            2.  Check `subtle.ConstantTimeCompare([]byte(freshUA.PasswordHash.Raw()), []byte(verifiedHash.Raw())) == 1` **before** checking status (returning `401 invalid_credentials` on hash mismatch so an attacker with a stale password never learns account-disabled status).
            3.  Check `freshUA.User.Status == store.StatusActive` (else `403 account_disabled`).
            4.  Return `freshUA.User` and pass `freshUA.User` (not stale `ua.User`) into `s.sessionMgr.Issue`, `s.logger.Audit`, and the `principal` JSON response.
        *   In `internal/auth/session.go` (`AuthenticateRequest`): extract `extendSessionIfDue(...)` to stay within `nestif <= 3`; if `ExtendSession` returns `errors.Is(err, apperr.ErrNotFound)` (session revoked concurrently between `GetSession` and `ExtendSession`), treat the session as unauthenticated (`return store.SessionPrincipal{}, false, true, nil`) rather than returning HTTP `404`.
    2.  **Non-nil JSON slice normalization:** Normalize `nil` slices to non-nil empty slices (`[]`) directly inside `ListUsers`, `ListGrants` (including the early-return `if !found { return []store.PluginGrant{}, nil }` branch as well as the `s.grants.ListGrants` return), `ListPlugins` (`Configured` and `Orphaned`), and `ListCleanupOutbox` so both CLI and HTTP JSON output emit `[]` rather than `null`.
    3.  **Grant note length bound:** In `AddGrant`, reject `len(in.Note) > config.MaxGrantNoteBytes` (`512` bytes) with `apperr.InvalidInput("invalid_grant_note", ...)`.
    4.  **Single-read in-process reload hook & concurrent plugin probing (`PluginStatus`):**
        *   Add optional `ReloadPlugins func(pidfile string) (config.PluginsConfig, error)` to `admin.Dependencies`.
        *   Extract `resolvePluginsForStatus` and `probePluginsConcurrent` helpers in `internal/admin/service.go` (`gocognit <= 14`).
        *   In `PluginStatus(ctx, refresh, pidfile)`: via `resolvePluginsForStatus`, when `refresh && s.reloadPlugins != nil`, call `s.reloadPlugins(pidfile)` once (which atomically loads, validates, and installs into `httpapi.Server` under `reloadMu` with a single `InvalidateAll()`) and probe that exact `pluginsCfg`; otherwise (CLI), preserve validate-before-`SIGHUP` (`loadPlugins()` -> `signalReload(pidfile)` -> `InvalidateAll()`).
        *   In `probePluginsConcurrent`: probe enabled plugins concurrently (bounded by `config.PluginProbeConcurrency = 8`, writing into pre-indexed slice slots, stopping dequeuing remaining work when `ctx.Err() != nil`). After `wg.Wait()`, if `ctx.Err() != nil`, return `(PluginStatusResult{}, ctx.Err())` rather than partial results with zero-valued slots.
    5.  **Bounded chunked cleanup & lease-leak prevention (`internal/admin/cleanup.go`):**
        *   Extract `processChunk` and `markWithTimeout` helpers to stay within `gocognit <= 14` and `nestif <= 3`.
        *   In `ProcessDueOutbox`: create `budgetCtx, cancel := context.WithTimeout(ctx, config.CleanupFlushMaxDuration)` (`defer cancel()`, `20s` well below nginx's `60s` `proxy_read_timeout`). Loop while `stats.Claimed < outboxBatchLimit`: check `if budgetCtx.Err() != nil { break }` *before* claiming; compute `limit := min(config.CleanupWorkerConcurrency, outboxBatchLimit - stats.Claimed)` (strictly enforcing `<= 50` even though `50` is not divisible by `4`); refresh `now := r.now().UTC()` on every chunk iteration; call `ClaimDue(budgetCtx, ...)` (if `err != nil && budgetCtx.Err() != nil && ctx.Err() == nil`, `break` cleanly so earlier chunks' `stats` are preserved and `(stats, nil)` is returned instead of `500`); break if `len(jobs) == 0`; run `processChunk` across up to `CleanupWorkerConcurrency` workers with a `sync.Mutex` protecting `&stats`; finalize `MarkSuccess`/`MarkRetry` via `markWithTimeout` (`context.WithTimeout(context.WithoutCancel(ctx), config.CleanupMarkTimeout)`); and break cleanly if `len(jobs) < limit` (avoiding redundant claims on drained queues or frozen test clocks).
        *   If parent `ctx.Err() != nil`, return `(stats, ctx.Err())`; otherwise return `(stats, nil)` even when `budgetCtx` expires (so `POST /admin/api/cleanup/flush` returns `200 CleanupStats` cleanly rather than `500`).
    6.  **ManifestCache singleflight disconnect & reload-epoch protection (`internal/pluginproxy/manifest_cache.go`):**
        *   Add a `gen uint64` epoch field guarded by `c.mu` and increment `c.gen++` inside `InvalidateAll()`.
        *   In `fetchSingleflight`: check `if err := ctx.Err(); err != nil` first and return immediately (`ManifestState{Status: StatusUnavailable, Error: err.Error()}`); read `startGen` under `c.mu.RLock()`; key `c.sf.DoChan` with `fmt.Sprintf("%s#%d", key, startGen)` so post-reload callers never coalesce onto an in-flight pre-reload probe.
        *   Inside the `c.sf.DoChan` closure: create `probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), config.ProxyMetadataTimeout)` with `defer cancel()` inside the closure; pass `startGen` into `probeManifest`; and skip writing in `storeEntry`/`storeNegative` when `c.gen != startGen`. Wait on `select { case res := <-ch: ... case <-ctx.Done(): ... }` so disconnected callers return immediately.

--------------------------------------------------------------------------------

## Milestone 2 — In-Process Reload Wiring, HTTP Constants, HTTP Admin API & HTTP Parity

*   **Files to modify / create:**
    *   `internal/config/defaults.go` *(HTTP rate/body constants)*
    *   `internal/apperr/errors.go`
    *   `internal/auth/csrf.go`
    *   `internal/auth/ratelimit.go`
    *   `cmd/longmorse/serve.go`
    *   `internal/httpapi/server.go`
    *   `internal/httpapi/handlers_admin.go` *(new)*
    *   `internal/httpapi/admin_parity_test.go` *(new)*
*   **HTTP Config Constants & `415` Helper (`internal/config/defaults.go`, `internal/apperr/errors.go`):**
    *   `internal/config/defaults.go`:
        *   `AdminReadRatePerMinPerUser = 120`, `AdminReadBurstPerUser = 30`
        *   `AdminMutateRatePerMinPerUser = 30`, `AdminMutateBurstPerUser = 10`
        *   `AdminPasswordRatePerMinPerUser = 10`, `AdminPasswordBurstPerUser = 5` *(dedicated Argon2id limiter for `CreateUser` and `ResetPassword`)*
        *   `MaxAdminBodyBytes = 16 * 1024`
    *   `internal/apperr/errors.go`: add `UnsupportedMediaType(message string) *Error` returning `New(ErrInvalidInput, "unsupported_media_type", message).WithStatus(http.StatusUnsupportedMediaType)`.
    *   Note `.golangci.yml` thresholds strictly require `gocognit <= 14` (`min-complexity: 15`) and `nestif <= 3` (`min-complexity: 4`), and enforce `errcheck`, `bodyclose`, `errorlint`, and `nolintlint` across both non-test and `_test.go` files (with `//nolint:errcheck` explanations on all `w.Write` calls).
*   **Strict Admin CSRF Helper (`internal/auth/csrf.go`):**
    *   Split `validateAdminOrigin` and `stripDefaultPort` helpers so `CheckAdminCSRF(r *http.Request, allowHTTPOrigin bool) error` stays `<= 14` `gocognit`:
        *   Reject duplicate headers (`len(vals) > 1`) AND present-but-empty headers (`len(vals) > 0 && strings.TrimSpace(vals[0]) == ""`) on `X-LongMorse-CSRF`, `Sec-Fetch-Site`, and `Origin`.
        *   Require `X-LongMorse-CSRF == "1"`.
        *   Require `Sec-Fetch-Site == "same-origin"` when present (rejecting `same-site`, `cross-site`, and `none`).
        *   Require non-empty `r.Host != ""` whenever `Origin` is checked. Inside `validateAdminOrigin`: parse `u`, require `u.Host != ""`, `u.User == nil && u.Path == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == ""`, require `u.Scheme == "https"` (allowing `"http"` only when `allowHTTPOrigin == true`, i.e., `--insecure-dev-cookies`), and compare `stripDefaultPort(u.Host, u.Scheme)` with `stripDefaultPort(r.Host, u.Scheme)` case-insensitively (`strings.EqualFold`).
        *   Implement `stripDefaultPort(host, scheme)` using `net.SplitHostPort` (falling back cleanly to `strings.ToLower(host)` when no port is present): if `(scheme == "https" && port == "443") || (scheme == "http" && port == "80")`, re-bracket `h` if `strings.Contains(h, ":")` (`"[" + h + "]"`) so `[2001:db8::443]` and `[2001:db8::443]:443` match identically without corrupting IPv6 literals.
        *   Require at least one of `Sec-Fetch-Site` or `Origin` to be present.
*   **Multi-Header `X-Forwarded-For` Hardening (`internal/auth/ratelimit.go`):**
    *   Update `ClientIP` from `r.Header.Get("X-Forwarded-For")` to `strings.Join(r.Header.Values("X-Forwarded-For"), ",")` when `RemoteAddr` matches `trustedProxies`, so right-to-left unwrapping rejects forged leftmost addresses even if an upstream proxy appends a second `X-Forwarded-For` header line instead of coalescing.
*   **In-Process Reload Wiring (`cmd/longmorse/serve.go` & `internal/httpapi/server.go`):**
    *   Add `Admin *admin.Service` to `httpapi.Options` (do NOT add a mutable `SetAdminService` setter) and expose `(*httpapi.Server).CurrentPlugins() config.PluginsConfig`.
    *   Extract `buildInProcessAdminService(...)` in `cmd/longmorse/serve.go` (keeping `serveLoop` under `gocognit <= 14`):
        *   Hoist one shared `hasher := auth.NewPasswordHasher()` passed to both `httpapi.Options` and `admin.Dependencies` so Argon2id stays capped globally at `Argon2MaxConcurrent = 4`.
        *   Declare `var apiSrv *httpapi.Server` and share one `reloadMu sync.Mutex` between `SIGHUP` reloads and the `admin.Dependencies.ReloadPlugins` callback.
        *   `LoadPlugins`: return `apiSrv.CurrentPlugins()` so non-refresh admin reads (`GET /admin/api/plugins`, `GET /admin/api/plugins/status`, `AddGrant`, `DeleteUser`) always inspect active in-memory policy rather than unapplied disk edits.
        *   `ReloadPlugins`: under `reloadMu`, call `config.LoadPluginsConfig(cfg.PluginsFile, allowlist)`. If `relErr != nil`, check `var pathErr *fs.PathError; errors.As(relErr, &pathErr)` to sanitize OS filesystem errors (avoiding host file-path leakage) while preserving `ParsePluginsConfig` validation diagnostics, and return `apperr.InvalidInput("invalid_plugins_config", msg).WithStatus(http.StatusUnprocessableEntity)` without mutating `apiSrv`. On success, call `apiSrv.ReloadPlugins(newCfg)`, emit `logger.Audit("plugins_reloaded", "count", len(newCfg.Plugins), "via", "http_admin")`, and return `newCfg`.
        *   Pass `apiSrv.CurrentPlugins()` to `runMaintenanceTick` (removing the stale `currentPlugins` local variable from `serveLoop`).
*   **Exact HTTP Admin Route Table, Parity & Middleware Order (`internal/httpapi/handlers_admin.go`, `admin_parity_test.go`):**
    *   Define `type adminRoute struct { pattern string; op admin.OperationName; handler appHandler }` in `handlers_admin.go`, register all entries in `registerAdminRoutes()`, and assert in `internal/httpapi/admin_parity_test.go` (`package httpapi`) that every non-`CLIOnly` `OperationName` in `admin.AllOperations()` is covered by at least one `adminRoute` and every `CLIOnly` operation (`OpDeprovisionPlugin`) has zero routes.
    *   Store `insecureDevCookies bool` on `httpapi.Server` for `auth.CheckAdminCSRF(r, s.insecureDevCookies)`.
    *   Guard `if s.admin == nil { return apperr.NotFound("admin API disabled") }` before any admin handler runs (preventing nil-pointer panics in existing tests constructing `httpapi.Server` without `Admin`).
    *   **Exact middleware order on mutating `/admin/api/*` (`POST`/`DELETE`):**
        1.  `Server.Handler()`: compute `cleanedRaw := path.Clean("/" + r.URL.Path)` and `cleanedEsc := path.Clean("/" + r.URL.EscapedPath())`; set `Cache-Control: no-store` and `Vary: Cookie` whenever either equals `"/admin"` or starts with `"/admin/"`.
        2.  `if s.admin == nil` -> `404 not_found`.
        3.  `auth.CheckAdminCSRF(r, s.insecureDevCookies)` -> `403 csrf_failed` (checked **before** `requireAdmin`, matching `handlers_auth.go` and `handlers_sync.go` so CSRF-rejected requests never execute SQLite `ExtendSession` or emit `Set-Cookie`).
        4.  `requireAdmin(w, r)`: `AuthenticateRequest` (`401 unauthorized` if unauthenticated/disabled) -> verify `principal.Role == store.RoleAdmin` (`403 forbidden` if `"user"`).
        5.  On JSON-body routes only (`CreateUser`, `ResetPassword`, `AddGrant`), verify `mime.ParseMediaType(r.Header.Get("Content-Type"))` == `"application/json"` (else `apperr.UnsupportedMediaType("Content-Type must be application/json")`) before `decodeJSONBody(..., config.MaxAdminBodyBytes, ...)`. Bodyless `POST`/`DELETE` routes MUST NOT parse request bodies.
        6.  Per-user rate limit (`adminPasswordLimiter` on `CreateUser`/`ResetPassword`, `adminMutateLimiter` on remaining mutations -> `429 rate_limited` + `Retry-After`).
        7.  On every HTTP mutation, log structured audit metadata (`logger.Audit("http_admin_action", "op", ..., "actorUserId", principal.UserID, "actorUsername", principal.Username, "ip", auth.ClientIP(r, s.trustedProxies), "requestId", reqID)`).
    *   **Exact middleware order on `GET /admin/api/*`:** `Server.Handler()` headers -> `s.admin == nil` guard -> `requireAdmin` -> `adminReadLimiter`.
    *   **Exact 14 `/admin/api/*` Endpoints (covering the 13 non-`CLIOnly` operations):**
        1.  `GET /admin/api/users` -> `ListUsers` -> `200 { "users": []store.User, "currentUsername": principal.Username }`.
        2.  `POST /admin/api/users` -> body `{ "username", "role", "password" }` -> `CreateUser` -> `201 { "user": store.User }`.
        3.  `POST /admin/api/users/{username}/disable` -> `auth.NormalizeUsername` on `{username}`; reject self (`409 cannot_modify_self`), else `DisableUser` -> `200 { "user": store.User }`.
        4.  `POST /admin/api/users/{username}/enable` -> `EnableUser` -> `200 { "user": store.User }`.
        5.  `DELETE /admin/api/users/{username}` -> `auth.NormalizeUsername` on `{username}`; reject self (`409 cannot_modify_self`), else `DeleteUser` -> `200 admin.DeleteUserResult`.
        6.  `POST /admin/api/users/{username}/reset-password` -> body `{ "password": "..." }` -> `ResetPassword`; if `res.UserID == principal.UserID`, clear any slid `Set-Cookie` emitted earlier by `AuthenticateRequest` (`w.Header().Del("Set-Cookie")`, or handle inside `ClearCookie`) before calling `s.sessionMgr.ClearCookie(w)` -> `200 { "user": res, "sessionCleared": res.UserID == principal.UserID }`.
        7.  `GET /admin/api/grants` -> optional `?user=<username>&plugin=<pluginId>` -> `ListGrants` -> `200 { "grants": []store.PluginGrant }`.
        8.  `POST /admin/api/grants` -> body `{ "pluginId", "username", "note" }`; pass `trimmedPluginID := strings.TrimSpace(req.PluginID)` into `admin.AddGrantInput` **before** calling `auth.NormalizeUsername(req.Username)` for the response (preserving `plugins.json`-first error precedence and checking the `NormalizeUsername` error cleanly per `errcheck`) -> `201 { "status": "granted", "pluginId": trimmedPluginID, "username": normalizedUsername }`.
        9.  `DELETE /admin/api/grants/{pluginId}/{username}` -> validate `pluginId` against `config.PluginIDPattern` first (`400 invalid_plugin_id` if invalid), else `RevokeGrant` -> `200 admin.RevokeGrantResult`.
        10. `GET /admin/api/plugins` -> `ListPlugins` -> `200 admin.PluginListResult`.
        11. `GET /admin/api/plugins/status` -> `PluginStatus(ctx, false, "")` -> `200 admin.PluginStatusResult`.
        12. `POST /admin/api/plugins/status/refresh` -> `PluginStatus(ctx, true, "")` -> `200 admin.PluginStatusResult`.
        13. `GET /admin/api/cleanup` -> `ListCleanupOutbox` -> `200 { "jobs": []store.CleanupJob }`.
        14. `POST /admin/api/cleanup/flush` -> `FlushCleanupOutbox` -> `200 admin.CleanupStats` (`claimed`, `succeeded`, `failed`, `orphaned`).
*   **Panic-Free Go 1.22+ `ServeMux` Admin HTML & Asset Delivery (`handlers_admin.go`, `server.go`):**
    *   Register `GET /admin` (`handleAdminRedirect`), `GET /admin/{$}` (`handleAdminIndex`), and `GET /admin/{path...}` (`handleAdminAsset`) — NEVER register both `GET /admin/` and `GET /admin/{path...}`, and never register a method-less `/admin/api/...` catch-all alongside `GET /admin/{path...}`.
    *   Split handlers into small single-purpose helpers (`handleAdminRedirect`, `handleAdminIndex`, `handleAdminAsset`, `writeAdminHTMLError`) staying `gocognit <= 14` / `nestif <= 3`.
    *   Check `if s.admin == nil { return apperr.NotFound("not found") }` **before** `writeAdminHTMLError` (and ensure `writeAdminHTMLError` formats ONLY `apperr.ErrUnauthorized` (`401`) and `apperr.ErrForbidden` (`403`) as static HTML, passing `404`/`500` errors through `s.adapt`). Check `if s.staticFS == nil { return apperr.NotFound("not found") }` inside `handleAdminIndex` and `handleAdminAsset`. Static HTML error pages emit `adminDocCSP`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, zero `WWW-Authenticate`, zero inline `<style>`/`style="..."`/`<script>`, zero reflected request input, and a link back to `/`.
    *   `handleAdminRedirect` (`GET /admin`): run `requireAdmin` -> `writeAdminHTMLError` on `401`/`403`; else emit the same admin HTML security headers before `http.Redirect(..., http.StatusTemporaryRedirect)` (or write `w.Header().Set("Location", "/admin/")` + `w.WriteHeader(http.StatusTemporaryRedirect)` without an HTML body).
    *   `handleAdminIndex` (`GET /admin/{$}`): run `requireAdmin` -> `writeAdminHTMLError` on `401`/`403`; else serve `admin/index.html` with full HTML security headers.
    *   `handleAdminAsset` (`GET /admin/{path...}`):
        *   Read raw `rawPath := r.PathValue("path")`.
        *   Run `s.admin == nil` guard -> `requireAdmin` **before** filesystem lookup (HTML `401`/`403` ONLY for `rawPath == "index.html"`, JSON `401`/`403` for all other paths).
        *   If `rawPath == "api" || strings.HasPrefix(rawPath, "api/")`: return JSON `404 not_found` so unmatched or wrong-method `GET /admin/api/*` paths never fall into asset loading.
        *   Reject `strings.Contains(rawPath, "\\")`, leading/trailing `'/'`, or any segment in `strings.Split(rawPath, "/")` that is `""` or starts with `"."` cleanly with JSON `404 not_found` **before** `path.Clean` (`/%2e%2e/index.html`, `/%2findex.html`, `/a%2f%2fb.js`).
        *   Allowlist only `index.html` (with full HTML security headers), `.css`, and `.js` files under `admin/` (`404 not_found` otherwise).
    *   Harden `handleStatic` (`internal/httpapi/server.go`) to reject `strings.Contains(r.URL.Path, "\\")`, any `.`-prefixed path segment (`hasDotSegment` before `path.Clean`), and `cleaned == "admin" || strings.HasPrefix(cleaned, "admin/")` explicitly with `404 not_found`.

--------------------------------------------------------------------------------

## Milestone 3 — Service Worker Hardening, Build Pipeline & Containerfile

*   **Files to modify / create:**
    *   `web/sw.js`
    *   `tsconfig.admin.json` *(new)*
    *   `tsconfig.json`
    *   `package.json`
    *   `deploy/Containerfile.core`
*   **Service Worker Hardening (`web/sw.js`):**
    *   Update `shouldBypassCache(rawPathname)`:
        1.  Return `true` (fail closed) if `typeof rawPathname !== "string" || rawPathname === ""`.
        2.  Strip literal query/hash (`const stripped = rawPathname.split(/[?#]/, 1)[0];`) and return `true` if `stripped === ""`.
        3.  Iteratively run `decodeURIComponent` up to 3 passes until the string stabilizes; fail closed (`return true`) on any decode error, if `'%'` remains after 3 passes, or if `'?'` or `'#'` appears in the decoded string (closing `/admin%3Fx=1` and `/admin%23frag`).
        4.  Replace backslashes with `'/'` (`replace(/\\/g, "/")`), resolve `'.'`, `'..'`, and empty segments through a stack into a canonical leading-`'/'` path, and lowercase before matching exact-or-prefix routes:
            *   `pathname === "/healthz"`
            *   `pathname === "/auth" || pathname.startsWith("/auth/")`
            *   `pathname === "/api" || pathname.startsWith("/api/")`
            *   `pathname === "/admin" || pathname.startsWith("/admin/")`
            *   `/^\/plugins\/[^/]+\/(api|auth)(\/|$)/.test(pathname)`
    *   Update `isCacheableShellResponse(response)`:
        *   Query **lowercase** `"cache-control"` null-safely (`response.headers && typeof response.headers.get === "function" ? response.headers.get("cache-control") : ""` — matching `MockSwResponse` in `web/test/sw_safety.test.ts` and `"content-type"` at `sw.js:69`), split on `","`, trim and lowercase each directive, and return `false` if any directive equals `"no-store"` or `"private"` or starts with `"private="`.
    *   Keep `/admin/*` out of `SHELL_URLS` and place admin TypeScript under `web/admin/` (outside `web/src/`) so `sw_safety.test.ts`'s `web/src/` completeness check remains isolated from admin assets.
*   **TypeScript Config, `package.json` & Container Build (`tsconfig.admin.json`, `tsconfig.json`, `package.json`, `deploy/Containerfile.core`):**
    *   Add `tsconfig.admin.json` (`rootDir: "web/admin"`, `outDir: "web/dist/admin"`, `module: "ES2022"`, `moduleResolution: "Bundler"`, strict compiler flags matching `tsconfig.build.json`). Use explicit `.js` relative import specifiers inside `web/admin/*.ts` so sources compile identically under `tsconfig.admin.json` and `tsconfig.json` (`NodeNext` for `npm test`).
    *   Add `"web/admin/**/*.ts"` to `include` in `tsconfig.json`.
    *   Update `package.json`:
        *   `"typecheck"`: `"tsc --noEmit && tsc -p tsconfig.build.json --noEmit && tsc -p tsconfig.admin.json --noEmit"`
        *   `"build"`: clean explicit targets `['web/dist/js','web/dist/admin','web/dist/icons','web/dist/index.html','web/dist/styles.css','web/dist/manifest.webmanifest','web/dist/sw.js']` (preserving `web/dist/.gitkeep`), run `tsc -p tsconfig.build.json && tsc -p tsconfig.admin.json`, and copy `web/admin/index.html` and `web/admin/admin.css` into `web/dist/admin/`.
        *   `"test:coverage"`: add `--test-coverage-include="dist-test/web/admin/**/*.js"`.
    *   Update `deploy/Containerfile.core` line 5 `COPY` to include `tsconfig.admin.json`:
        `COPY package.json package-lock.json tsconfig.json tsconfig.build.json tsconfig.admin.json ./`

--------------------------------------------------------------------------------

## Milestone 4 — Accessible Admin Web UI & Conditional `☰` Drawer Link

*   **Files to create / modify:**
    *   `web/admin/index.html` *(new)*
    *   `web/admin/admin.css` *(new)*
    *   `web/admin/api.ts` *(new)*
    *   `web/admin/admin.ts` *(new)*
    *   `web/index.html`
    *   `web/styles.css`
    *   `web/src/ui/drawer_nav.ts`
    *   `web/src/ui/app.ts`
    *   `web/src/core/locales/en.ts` & `web/src/core/locales/es.ts`
    *   `web/test/ui/drawer_nav.test.ts`
*   **Admin Web UI (`web/admin/`):**
    *   `web/admin/index.html`: `<html lang="en" data-theme="dark">`, load `<link rel="stylesheet" href="/styles.css">`, `<link rel="stylesheet" href="/admin/admin.css">`, and `<script type="module" src="/admin/admin.js"></script>`.
    *   `web/admin/admin.css`: override `html, body { height: auto; }` so multi-section admin tables scroll cleanly on document body; reuse `--bg`, `--bg-elevated`, `--bg-subtle`, `--fg`, `--fg-muted`, `--accent`, `--border`, `--danger` CSS tokens.
    *   `web/admin/api.ts`: Export `AdminApiClient` and standalone `AdminApiError` class (`status: number`, `code: string`, `message: string`, `retryAfter?: number` — avoiding any name collision with `AppError` in `web/src/core/types.ts`). Accept optional `fetchFn?: typeof fetch` (keeping `web/test/helpers/offline-guard.ts` green under unit tests), use `encodeURIComponent` for `{username}`/`{pluginId}` path segments and `URLSearchParams` for query parameters, send `cache: "no-store"`, attach `X-LongMorse-CSRF: 1` on `POST`/`DELETE`, attach `Content-Type: application/json` ONLY when a JSON body is sent, and surface `401`/`403` errors via a prominent session-expired/access-denied banner with a link to `/` (no redirect loop).
    *   `web/admin/admin.ts`:
        *   Resolve dark/light theme safely across browsers and Node `linkedom` via `doc.defaultView?.matchMedia?.("(prefers-color-scheme: light)")?.matches` (never unguarded global `window`).
        *   Export `async function mountAdminApp(doc: Document, api: AdminApiClient): Promise<void>` guarded by `if (typeof document !== "undefined")` auto-boot matching `web/src/main.ts`.
        *   Load initial dashboard data via `Promise.allSettled([users, grants, plugins, pluginStatus, cleanup])` so malformed `plugins.json` renders an inline error banner inside **Plugins & Status** while **Users**, **Plugin Grants**, and **Cleanup Outbox** remain fully usable.
        *   Read `currentUsername` from `GET /admin/api/users` for the header badge and disabled self-action controls; organize semantic landmarks for four sections:
            1.  **Users:** Table (`Username`, `Role`, `Status`, `Created`, `Actions`), Create User form (`username`, `role`, `password >= 12 chars`), **Disable** / **Enable** (button disabled with `(current user)` hint when `user.username === currentUsername`), inline **Reset Password** form (`>= 12 chars`; when response has `sessionCleared === true`, display a prominent re-sign-in prompt linking to `/`), and inline two-step **Delete** confirmation (button disabled for current user; `Escape` or **Cancel** dismisses cleanly).
            2.  **Plugin Grants:** Optional `user` / `plugin` filter form, table (`Plugin ID`, `Username`, `Note`, `Granted`), Add Grant form (`note <= 512` bytes), and inline **Revoke** button displaying `RevokeGrantResult` cleanup counts or `warning`.
            3.  **Plugins & Status:** Configured plugins table (`ID`, `Endpoint`, `Visibility`, `Enabled`, `Status`, `Version`, `Error`), **Refresh & Reload `plugins.json`** button (`POST /admin/api/plugins/status/refresh`), and **Orphaned Plugin IDs** list noting `longmorse admin plugin deprovision <plugin-id>` is CLI-only for host safety.
            4.  **Cleanup Outbox:** Pending jobs table (`Cleanup ID`, `Plugin ID`, `User ID`, `Attempts`, `Next Attempt`, `Last Error`) and **Flush Due Jobs** button (`POST /admin/api/cleanup/flush`) displaying exact `CleanupStats` counts (`claimed`, `succeeded`, `failed`, `orphaned`).
*   **Conditional `☰` Navigation Drawer Link (`web/index.html`, `drawer_nav.ts`, `app.ts`, locales, `drawer_nav.test.ts`):**
    *   In `web/index.html` inside `<aside id="nav-drawer">`, add a footer after `#nav-body`:
        ```html
        <div id="nav-admin-footer" class="drawer-footer" hidden>
          <a id="nav-admin-link" class="nav-admin-link" href="/admin/" data-i18n="nav-admin">Admin</a>
        </div>
        ```
    *   Style `.nav-admin-link` in `web/styles.css` (`display: inline-flex; align-items: center; min-height: 44px;` with focus-visible and high-contrast border/background).
    *   Add optional `navAdminFooter?: HTMLElement` to `NavDrawerElements` in `web/src/ui/drawer_nav.ts`, wired in `web/src/ui/app.ts` using `doc.getElementById("nav-admin-footer") ?? undefined` (explicitly NOT `byId(...)` so partial test fixtures never throw), and toggle visibility in **both** `open()` and `update()` unconditionally (even when `this.el.drawer.hidden` is true):
        ```ts
        if (this.el.navAdminFooter) {
          this.el.navAdminFooter.hidden = st.principal?.role !== "admin";
        }
        ```
    *   In `web/src/ui/app.ts:refreshOpenDrawers()`, remove the `if (this.navDrawer.isOpen())` guard around `this.navDrawer.update(...)` (matching `settingsDrawer.update` and `threadsModal.update`), and in `refreshBootstrapAndSync()` call `this.refreshOpenDrawers()` immediately after updating `this.principal` on both authenticated and unauthenticated transitions so `#nav-admin-footer.hidden` always stays synchronized in the DOM even while the drawer is closed.
    *   Add `"nav-admin": "Admin"` to `web/src/core/locales/en.ts` and `"nav-admin": "Administración"` to `web/src/core/locales/es.ts`.
    *   Update `web/test/ui/drawer_nav.test.ts` (`setupNavDrawer`) to mount `#nav-admin-footer` and verify visibility transitions when role switches between `null`, `"user"`, and `"admin"`.

--------------------------------------------------------------------------------

## Milestone 4b — Grants Form UX (Plugin Select & Username Combobox)

*   **Files to modify:**
    *   `web/admin/index.html`
    *   `web/admin/admin.css`
    *   `web/admin/admin.ts`
    *   `web/test/admin/admin_ui.test.ts`
*   **Plugin ID `<select>` (`#add-grant-plugin` and `#filter-grant-plugin`):**
    *   Replace `#add-grant-plugin` `<input>` with `<select id="add-grant-plugin" name="pluginId" required>` populated strictly from `admin-gated` plugins in `state.pluginList.configured` (`visibility === "admin-gated"`). When no `admin-gated` plugins are configured (or `plugins.json` failed to load), render a disabled placeholder option (`No admin-gated plugins configured`) and disable the `#add-grant-form` submit button (re-enabling automatically when `refreshPlugins` loads at least one `admin-gated` plugin).
    *   Replace `#filter-grant-plugin` `<input>` with `<select id="filter-grant-plugin" name="plugin">` populated with `"All plugins"` (`value=""`), sorted `admin-gated` plugins from `state.pluginList.configured`, plus any distinct `pluginId` values present in loaded grants/orphans so historical or reconfigured grants remain filterable; preserve the current selection across re-renders.
*   **Username Accessible Combobox (Option B — `#add-grant-user` and `#filter-grant-user`):**
    *   Wire a reusable zero-dependency ARIA combobox widget (`role="combobox"`, `aria-autocomplete="list"`, `aria-expanded`, `aria-controls`, `aria-activedescendant`) paired with `<ul role="listbox" hidden>` inside `.admin-combobox` wrappers on `#add-grant-user` and `#filter-grant-user`.
    *   Filter `state.users` client-side by deterministic case-insensitive substring match (staying synchronized after `refreshUsers()`, including Create/Delete user).
    *   Support keyboard navigation (`ArrowDown`/`ArrowUp` cycling options, `Enter` committing the highlighted option without prematurely submitting the form, `Escape` closing the popup), pointer selection (`mousedown`/click without blur loss), and explicit `"No matching users"` empty-match feedback inside the listbox.
    *   Validate `#add-grant-form` on submit so it requires an exact username present in `state.users` (surfacing an inline error in `#grants-section-error` otherwise); allow blank (`""`) in `#grants-filter-form` to clear the user filter.
    *   Style `.admin-combobox`, `[role="listbox"]`, and `[role="option"]` in `web/admin/admin.css` using existing CSS tokens (`--bg-elevated`, `--bg-subtle`, `--accent`, `--border`, `--fg`), `min-height: 44px` option targets, clear active/focus contrast, and zero inline styles.
    *   Scaling note: when user counts grow post-closed-beta, extend `GET /admin/api/users` with optional `?q=` substring filtering + pagination behind this same combobox widget.

--------------------------------------------------------------------------------

## Milestone 5 — Reverse-Proxy Docs & Verification Plan

*   **Documentation Updates (`deploy/reverse-proxy/nginx.conf`, `deploy/reverse-proxy/Caddyfile`, `docs/self-hosting/deployment.md`, `docs/designs/admin-web-ui.md`):**
    *   Update `location ^~ /admin` in `deploy/reverse-proxy/nginx.conf` (matching [Admin Web UI & HTTP Admin API](../designs/admin-web-ui.md)) so any uncommented allowlist block preserves `proxy_http_version 1.1`, `proxy_set_header Host $http_host;`, `X-Real-IP`, `X-Forwarded-For $proxy_add_x_forwarded_for`, `X-Forwarded-Proto`, `proxy_read_timeout 60s`, and `proxy_pass`, alongside a comment noting nginx `merge_slashes on` (default) must stay enabled so `//admin` cannot bypass the block (and use `Host $http_host` in `location /` so non-443 ports preserve `Origin` matching).
    *   Update `deploy/reverse-proxy/Caddyfile` with properly formatted multiline matcher blocks (no `;`):
        *   Option A (`@admin_denied` matching `path /admin /admin/*` and `not remote_ip 10.8.0.0/24` -> `respond @admin_denied 403`, noting `client_ip` + `trusted_proxies` when Caddy sits behind another proxy/CDN and Caddy `>= v2.11.1`).
        *   Option B (`@admin path /admin /admin/*` -> `respond @admin 403`).
    *   Update `docs/self-hosting/deployment.md` with closed-beta `/admin/` usage notes, reverse-proxy hardening guidance, and `X-Forwarded-For` spoofing protection notes (keeping `LONGMORSE_TRUSTED_PROXIES` scoped strictly to the reverse proxy's own IP/subnet, never client or VPN CIDRs).
    *   Update `docs/designs/admin-web-ui.md` status (`Approved` -> `Implemented` once implemented).
*   **Verification Matrix:**
    1.  **Go Tests & Linting (`make lint && go test -race -cover ./...`):**
        *   `internal/admin/operations_test.go`, `cmd/longmorse/admin_parity_test.go`, `internal/httpapi/admin_parity_test.go` passing (`14` HTTP routes covering `13` operations; `OpDeprovisionPlugin` CLI-only).
        *   `internal/admin/service_test.go`: tests session revocation (`context.WithoutCancel`) on `DisableUser` + `ResetPassword`, non-nil empty slices (including `ListGrants` unknown-user filter), `MaxGrantNoteBytes`, `ReloadPlugins` single-read behavior, chunked `ProcessDueOutbox` respecting `50`-job batch cap across `4`-wide chunks + returning `(stats, nil)` on `20s` budget expiry + frozen clock stop + `-race`, and concurrent `PluginStatus` probing + cancellation returning `ctx.Err()`.
        *   `internal/pluginproxy`: tests `ManifestCache` epoch-keyed singleflight non-coalescing across `InvalidateAll()` and disconnected-caller `DoChan` recovery.
        *   `internal/auth` + `internal/httpapi/httpapi_test.go`: tests `ClientIP` multi-header `X-Forwarded-For` right-to-left parsing (forged first header `10.8.0.5` + proxy-appended second header `203.0.113.99` resolving to `203.0.113.99`), `recheckLoginUser` (concurrent deletion -> `401 invalid_credentials`, password reset + disable -> `401 invalid_credentials` before `403`, mid-login role promotion reflected in session/response), and `ExtendSession` concurrent revocation -> unauthenticated.
        *   `internal/httpapi/admin_test.go`: uses an in-memory `fstest.MapFS` containing `admin/index.html`, `admin/admin.css`, `admin/admin.js` (so `go test ./...` passes on a clean checkout before `npm run build`); tests all `14` endpoints against real SQLite + `httptest.Server`, `401` anonymous + `403` `"user"` role rejections on `/admin`, `/admin/`, `/admin/admin.js`, and `/admin/api/*`, CSRF checks **before** session extension (no `ExtendSession` / `Set-Cookie` on CSRF failure), `CheckAdminCSRF` (`Sec-Fetch-Site: same-site`, empty `r.Host`, duplicate or present-but-blank headers, non-HTTPS `Origin`, userinfo/path `Origin`, IPv6 `[2001:db8::443]:443` default-port normalization, non-443 `$http_host` port match), `415 unsupported_media_type` on non-JSON body where JSON expected, dedicated Argon2id `AdminPasswordRate` `429` + `Retry-After`, `409 cannot_modify_self` on self-disable/self-delete, self-`ResetPassword` clearing cookie + `"sessionCleared": true`, `AddGrant` whitespace trimming, `422 invalid_plugins_config` + rollback on malformed `plugins.json`, `Cache-Control: no-store` + `Vary: Cookie` on `ServeMux` `301` (using a full URL with scheme+host such as `http://longmorse.local//admin/` in `httptest.NewRequest` so `url.Parse` does not parse `admin` as `URL.Host`) + `405` (`PUT /admin/api/users`, `POST /admin/`) + `GET /admin/%2e%2e/index.html` + static assets, `404` on wrong-method `GET /admin/api/plugins/status/refresh` and `GET /admin/%2findex.html`, HTML security headers (`adminDocCSP`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, zero `WWW-Authenticate`, zero inline styles), and `404`/`405` on CLI-only deprovision probes.
        *   Confirm `>= 80%` line coverage on `internal/{admin,httpapi}`.
    2.  **Frontend Typecheck, Build & Unit Tests (`npm run typecheck && npm run build && npm test`):**
        *   Update `web/test/sw_safety.test.ts` to assert `/admin`, `/admin/`, `/%61dmin/api/users`, `/%2e/admin/`, `/foo/%2e%2e/admin/`, `/admin%5c`, `/%41dmin/`, `/%2561dmin/`, `/admin%3Fx=1`, `/admin%23x`, `""`, `//admin/`, `/auth`, `/api`, malformed `/%ZZ`, offline `mode: "navigate"` on `/admin/`, and lowercase `cache-control: no-store` / `private` directive responses never hit or pollute `longmorse-shell-*`.
        *   Update `web/test/ui/wcag_controls.test.ts` (replacing obsolete Phase 5 comment on line 55) to verify `#nav-admin-footer` stays hidden for unauthenticated / `"user"` sessions and renders outside `.nav-tab` when `role === "admin"`.
        *   `web/test/ui/drawer_nav.test.ts`: asserts `#nav-admin-footer` toggles across `open()` and `update()` even when drawer is closed.
        *   Add/update `web/test/admin/admin_ui.test.ts`: tests `await mountAdminApp(doc, api)` with mocked `fetchFn` under `linkedom` (`currentUsername` badge & disabled self-Disable/self-Delete buttons, `Promise.allSettled` partial failure when `plugins.json` is invalid, `AdminApiError` surfacing, `sessionCleared` re-auth prompt on self-reset, `X-LongMorse-CSRF: 1` header, `Content-Type` omitted on bodyless `POST`/`DELETE`, inline two-step Delete, inline Reset Password validation, exact `CleanupStats` display, zero `innerHTML`, plus Milestone 4b admin-gated-only `#add-grant-plugin` `<select>` including empty/disabled state, `#filter-grant-plugin` union with loaded grants, and username combobox substring filtering, `ArrowDown`/`ArrowUp`/`Enter`/`Escape`, pointer selection, empty-match feedback, and exact-username submit validation).
    3.  **Hygiene, Container Build & Compose Smoke Test:**
        *   Run `make hygiene` and `make container` in `LongMorse` (verifying `deploy/Containerfile.core` compiles `web/admin` cleanly via `tsconfig.admin.json`).
        *   Start Compose stack, sign in as an admin user, verify the **Admin** link opens `/admin/`, exercise Create/Disable/Reset Password/Grant/Plugin Status Refresh/Cleanup Flush, verify non-admin and signed-out sessions receive `403`/`401`, and verify `longmorse admin plugin deprovision` works from CLI only.
