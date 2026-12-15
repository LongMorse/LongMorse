# Plan: Core HTTP API, Store Interfaces, Named Constants & CLI Grammar

*   **Status:** Proposed
*   **Date:** 2026-12-11
*   **Related Design Doc:** [LongMorse Technical Design Document](../designs/longmorse.md)
*   **Plugin Contract:** [Four-Part Plugin Contract](../designs/plugin-contract.md)
*   **Bootstrap & Verification Plan:** [Repository Bootstrap & Deployment Plan](./repo-bootstrap.md)

--------------------------------------------------------------------------------

## Purpose

This plan defines the normative Go configuration flags, canonical named constants (no magic numeric literals in Go packages), HTTP JSON wire contracts, `internal/store` / `internal/admin.Service` interfaces, SQLite secondary indexes, and CLI subcommand grammar for `server core` (`cmd/longmorse`).

--------------------------------------------------------------------------------

## 1. CLI Flags, Environment Variables & Named Go Constants

Every configuration value accepts a CLI flag (for `serve` / `db` / `admin`) or environment variable (flags take precedence over environment variables, which override compiled defaults):

| CLI Flag | Env Variable | Default Constant | Value / Semantics |
| :--- | :--- | :--- | :--- |
| `--listen` | `LONGMORSE_LISTEN_ADDR` | `DefaultListenAddr` | `":8080"` |
| `--db` | `LONGMORSE_DB_PATH` | `DefaultDBPath` | `"/data/longmorse.db"` |
| `--plugins` | `LONGMORSE_PLUGINS_FILE` | `DefaultPluginsFile` | `"/config/plugins.json"` (`schemaVersion: 1`, `id` regex `^[a-z0-9][a-z0-9-]{1,62}$`) |
| `--plugin-url-allowlist` | `LONGMORSE_PLUGIN_URL_ALLOWLIST` | *(required if plugins > 0)* | Comma-separated `http://<host-glob>:<port-or-glob>` patterns |
| `--pidfile` | `LONGMORSE_PIDFILE` | `""` (empty) | Optional PID file path for bare-metal `SIGHUP` reload |
| `--trusted-proxies` | `LONGMORSE_TRUSTED_PROXIES` | `""` (empty) | Comma-separated proxy CIDRs; if empty, ignore `X-Forwarded-For` and use `RemoteAddr` |
| `--insecure-dev-cookies` | `LONGMORSE_INSECURE_DEV_COOKIES` | `false` | Omits cookie `Secure` flag strictly for local `http://localhost` development |
| `--max-active-threads` | `LONGMORSE_MAX_ACTIVE_THREADS` | `DefaultMaxActiveThreads` | `1000` active threads per user |

### Canonical Named Go Constants (`internal/config/defaults.go` & Owning Packages)

Never embed unnamed numeric or duration literals across handlers, store methods, or background loops:

*   **`plugins.json` validation:** `PluginsSchemaVersion = 1`, `PluginIDPattern = "^[a-z0-9][a-z0-9-]{1,62}$"`.
*   **Usernames, passwords & Argon2id:** `UsernamePattern = "^[a-z0-9._-]{3,64}$"` (inputs normalized via trim + lowercase), `MinPasswordRunes = 12`, `MaxPasswordBytes = 128` *(password validation enforces rune/byte length bounds only, with no arbitrary character-class rules)*, `Argon2Time = 2`, `Argon2MemoryKiB = 64 * 1024`, `Argon2Threads = 1`, `Argon2KeyLen = 32`, `Argon2SaltLen = 16`, `Argon2MaxConcurrent = 4`, `Argon2AcquireTimeout = 500 * time.Millisecond`, `Argon2RetryAfterSeconds = 5`.
*   **Sliding sessions (`SessionCookieName = "longmorse_session"`):** `SessionTTL = 30 * 24 * time.Hour`, `SessionSlideInterval = 24 * time.Hour`.
    *   *App-like persistence rationale:* LongMorse is a long-form listening tool rather than a high-value financial target; active listeners should not hit timer-driven login prompts. Whenever an authenticated request presents a valid session whose `expires_at - now <= SessionTTL - SessionSlideInterval` (more than 1 day since creation or last slide), `server core` extends `expires_at` by `SessionTTL` and re-sends `Set-Cookie`. For the expected user base (`<100` simultaneous users), at most one SQLite write per active user per day adds negligible write contention while preserving 29–30 days of offline travel headroom.
*   **In-memory token-bucket rate limits:** `LoginRatePerMinPerIP = 10`, `LoginBurstPerIP = 5`, `LoginRatePerMinPerUser = 5`, `LoginBurstPerUser = 5`, `PasswordChangeRatePerMin = 5`, `SyncRatePerMinPerUser = 120`, `SyncBurstPerUser = 30`.
*   **HTTP payloads, thread quotas & tombstones:** `MaxSettingsBodyBytes = 64 * 1024`, `MaxThreadBodyBytes = 16 * 1024`, `MaxAuthBodyBytes = 16 * 1024`, `DefaultMaxActiveThreads = 1000`, `MaxTotalThreadRowsPerUser = 2000`, `ThreadQuotaAlertPercent = 80`, `TombstoneRetention = 180 * 24 * time.Hour`, `QuotaAlertCooldown = 24 * time.Hour`.
*   **Plugin proxy & manifest cache:** `ProxyMetadataTimeout = 10 * time.Second`, `ProxyMetadataMaxBytes = 2 * 1024 * 1024`, `ProxyContentIdleTimeout = 30 * time.Second`, `ProxyContentMaxBytes = 50 * 1024 * 1024`, `ProxyClientAssetMaxBytes = 5 * 1024 * 1024`, `ManifestReadyTTL = 60 * time.Second`, `ManifestNegativeTTL = 5 * time.Second`.
*   **Cleanup, maintenance ticker & backups:** `CleanupImmediateTimeout = 3 * time.Second`, `OutboxLeaseDuration = 30 * time.Second`, `GrantLeaseWaitTimeout = 3 * time.Second`, `MaintenanceTickInterval = 5 * time.Minute`, `OutboxStuckAlertAge = 24 * time.Hour`, `RevokedSessionRetention = 7 * 24 * time.Hour`, `SQLiteBusyTimeoutMs = 5000`, `BackupBusyTimeout = 30 * time.Second`, `BackupStaleTempAge = 24 * time.Hour`.

--------------------------------------------------------------------------------

## 2. Core HTTP API Wire Contracts & Canonical Error Envelope

### Canonical Error Envelope (`internal/apperr` -> `internal/httpapi`)

Every non-2xx JSON response uses one fixed envelope:

```json
{
  "error": {
    "code": "stale_plugin_bundle",
    "message": "Plugin worker bundle updated; refresh and retry.",
    "requestId": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

| Domain Error (`internal/apperr`) | HTTP Status | Error `code` Examples | Notes |
| :--- | :--- | :--- | :--- |
| `ErrInvalidInput` | `400` (or `422` for quota) | `invalid_input`, `thread_quota_exceeded` | Includes malformed JSON, username validation, or password length violation |
| `ErrUnauthorized` | `401` | `unauthorized`, `invalid_credentials` | Missing/invalid auth on protected `/api/sync/*`, `/auth/password` |
| `ErrForbidden` | `403` | `csrf_failed`, `account_disabled` | Fails `Sec-Fetch-Site`/`Origin`/`X-LongMorse-CSRF: 1` |
| `ErrNotFound` | `404` | `not_found` | Used uniformly for unknown or unauthorized `/plugins/{id}/*` |
| `ErrConflict` | `409` (or `412` on `If-Match`) | `conflict`, `precondition_failed` | `412` on `PUT`/`DELETE /api/sync/threads/{id}` includes server thread JSON |
| `ErrGone` | `410` | `stale_plugin_bundle`, `thread_deleted` | Returned on worker hash mismatch or deleted thread `GET` |
| `ErrPayloadTooLarge` | `413` | `payload_too_large` | Triggered by `http.MaxBytesReader` |
| `ErrRateLimited` | `429` | `rate_limited` | Sets `Retry-After` header |
| `ErrAuthBusy` | `503` | `auth_busy` | Argon2id semaphore timeout (`>500 ms`); sets `Retry-After: 5` |
| `ErrUpstreamBadGateway` / `Unavailable` | `502` / `503` | `upstream_redirect_blocked`, `plugin_unavailable` | `502` on blocked `3xx`; `503` on plugin unreachable |

### Endpoints & Exact JSON Payloads

All mutating routes (`/auth/login`, `/auth/logout`, `/auth/password`, `/api/sync/*`) require `Sec-Fetch-Site` (`same-origin`/`same-site`) or matching `Origin`, plus header `X-LongMorse-CSRF: 1`. `server core` emits the main-document `Content-Security-Policy: default-src 'self'; script-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'` header on shell/HTML routes and omits it on `/plugins/{id}/client/{hash}/*` (where it emits the Worker HTTP CSP including `'wasm-unsafe-eval'` and `connect-src 'none'` instead, so reverse proxies do not intersect CSP headers).

1.  **`GET /healthz`:** Unauthenticated -> `200 { "status": "ok" }`.
2.  **`POST /auth/login`:** Request `{ "username": "...", "password": "..." }` (`<= MaxAuthBodyBytes`). Response `200 { "principal": { "userId": "...", "username": "...", "role": "user" | "admin" } }` + `Set-Cookie: longmorse_session=...; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` (`; Secure` unless `--insecure-dev-cookies`).
3.  **`POST /auth/logout`:** Revokes session (`revoked_at = now`), clears cookie, returns `204 No Content`.
4.  **`POST /auth/password`:** Authenticated. Request `{ "currentPassword": "...", "newPassword": "..." }`. Verifies current password under Argon2id semaphore, revokes all *other* active sessions for `userId`, returns `204 No Content`.
5.  **`GET /api/me/bootstrap`:** Anonymous-safe -> always returns `200`:
    ```json
    {
      "authenticated": true,
      "principal": { "userId": "...", "username": "...", "role": "user" },
      "coreDocSchemaVersion": 1,
      "allowedPlugins": [
        {
          "id": "standard-ebooks",
          "displayName": "Standard Ebooks",
          "status": "ready",
          "capabilities": { "browse": true, "search": true, "localExtensions": [".epub"], "userCleanup": false },
          "settingsSchema": { ... },
          "clientPlugin": {
            "entry": "/plugins/standard-ebooks/client/a1b2c3d4e5f60708/worker.abc123.js",
            "sha256": "a1b2c3d4e5f60708...",
            "assets": ["/plugins/standard-ebooks/client/a1b2c3d4e5f60708/worker.abc123.js"]
          }
        }
      ]
    }
    ```
    *   **Uncached `"unavailable"` plugin fallback:** When an enabled authorized plugin has `status !== "ready"` and no cached `/v1/manifest` exists yet, `GET /api/me/bootstrap` sets `displayName` to `id` and omits `capabilities`, `settingsSchema`, and `clientPlugin`.
    *   **Expired cookie behavior:** If the browser sends an invalid or expired `longmorse_session` cookie to `GET /api/me/bootstrap`, `server core` still responds `200` with `"authenticated": false, "principal": null` (and sets an expired `Set-Cookie` to clear the dead cookie) so public plugins remain usable. `client core` triggers its non-blocking sign-in banner whenever **either** an authenticated request (`/api/sync/*`, non-public plugin) returns online `401` **or** an online `/api/me/bootstrap` returns `"authenticated": false` while local `lastSignedInUser !== null`.
    *   **`clientPlugin` URL rewrite:** `server core` validates that every plugin manifest `clientPlugin.entry` and `clientPlugin.assets[*]` starts with `"/v1/client/"` (rejecting `..`, backslashes, or query strings), computes `bundleHash = hex(sha256)[:16]`, and rewrites each path in `/api/me/bootstrap` to `"/plugins/" + id + "/client/" + bundleHash + "/" + strings.TrimPrefix(path, "/v1/client/")`.
6.  **`GET /api/sync/settings`:** Authenticated. Returns `200 { "revision": 0, "settings": null }` (no `If-Match` precondition needed on brand-new account) or `200 { "revision": N, "settings": { ... } }` with `ETag: "rev-<N>"`. Supports `If-None-Match` -> `304 Not Modified`.
7.  **`PUT /api/sync/settings`:** Authenticated (`<= MaxSettingsBodyBytes`). Request `{ "settings": { ... } }`. **Unconditional latest-wins** (does not check `If-Match`): atomically sets `revision = revision + 1` (or `1` on insert) and returns `200 { "revision": N, "settings": { ... } }` with `ETag: "rev-<N>"`.
8.  **`GET /api/sync/threads`:** Authenticated. Returns all active (`deleted_at IS NULL`) threads for `userId`: `200 { "threads": [{ "id": "...", "revision": N, "updatedAt": "...", "payload": { ... } }] }`. Soft-deleted tombstones are omitted, enabling client full-list tombstone reconciliation.
9.  **`GET /api/sync/threads/{id}`:** Authenticated. Returns `200 { "id": "...", "revision": N, "updatedAt": "...", "payload": { ... } }` + `ETag: "rev-<N>"`, `410 Gone` if soft-deleted (`deleted_at IS NOT NULL`), or `404 Not Found` if unknown.
10. **`PUT /api/sync/threads/{id}`:** Authenticated (`<= MaxThreadBodyBytes`). Requires `If-Match: "rev-<N>"` (`"rev-0"` when creating). Request `{ "payload": { ... } }`. On mismatch against an existing row or tombstone—or when `If-Match: "rev-<N>"` (`N > 0`) targets a nonexistent or swept row past `TombstoneRetention`—returns `412 Precondition Failed` with `{ "error": { ... }, "serverThread": { "id": "...", "revision": M, "deleted": bool, "updatedAt": "...", "payload": { ... } } }` (`revision: 0, deleted: true, payload: {}` when swept) and `ETag: "rev-<M>"`. On match, updates/inserts `revision = N + 1` (pruning oldest tombstones if total user rows > `MaxTotalThreadRowsPerUser`, or `422 thread_quota_exceeded` if active rows >= `maxActiveThreads`) and returns `200 { "id": "...", "revision": N + 1, "updatedAt": "...", "payload": { ... } }` with new `ETag: "rev-<N+1>"`.
11. **`DELETE /api/sync/threads/{id}`:** Authenticated. Optional `If-Match: "rev-<N>"`:
    *   Without `If-Match`: idempotently returns `204 No Content` whether the row was active (soft-deleting with `deleted_at = now`, `payload_json = "{}"`, `revision = revision + 1`), already soft-deleted, or absent/swept.
    *   With `If-Match: "rev-<N>"`: if an active row matches `revision == N`, soft-deletes and returns `204`; if an active row has `revision != N`, returns `412 Precondition Failed` with `serverThread` and `ETag`; if already soft-deleted or absent/swept, returns `204` (already deleted).
12. **Plugin proxy path & header/query mapping (`server core` -> `server plugin`):**
    *   `server core` reads optional inbound `X-LongMorse-Language` (falling back to the first valid BCP-47 tag in `Accept-Language`, then `"en"`), strips all inbound `X-LongMorse-*` headers except forwarding `X-LongMorse-Plugin-Auth` (`<= 1024` ASCII bytes, never logged) strictly for plugins declaring `manifest.clientAuth`, forwards whitelisted `Cache-Control: no-cache`, validates the language tag against BCP-47 (`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`, defaulting to `"en"`), and injects sanitized `X-LongMorse-Language` alongside `X-LongMorse-User-Id`, `X-LongMorse-Role`, `X-LongMorse-Core-Doc-Schema`, and `X-Request-ID`; `manifest.id !== plugins.json.id` marks a plugin `"incompatible"` (`/api/me/bootstrap` passes through declared `clientAuth` descriptors on `allowedPlugins[*]`).
    *   Dot-less query parameters (`node`, `cursor`, `q`) belong strictly to core; content-variant settings pass through as `?<pluginId>.<key>=<value>` per [Four-Part Plugin Contract](../designs/plugin-contract.md).
    *   `GET /plugins/{id}/api/browse` -> `GET /v1/browse` (preserving query params).
    *   `GET /plugins/{id}/api/search` -> `GET /v1/search` (preserving query params).
    *   `GET /plugins/{id}/api/outline/{workRef...}` -> `GET /v1/outline/{workRef...}` (Go trailing catch-all segment supporting `/` in `workRef`; preserves `?<pluginId>.<key>=<value>` query params and `X-LongMorse-*` headers; rejects empty, `..`, backslashes, leading `/`, or control chars with `400`; `~10s` timeout and `<=2 MB` cap).
    *   `GET /plugins/{id}/api/content/{unitId...}` -> `GET /v1/content/{unitId...}` (Go catch-all segment supporting `/` in `unitId`; rejects empty, `..`, backslashes, leading `/`, or control chars with `400`).
    *   `GET /plugins/{id}/client/{hash}/{path...}` -> verifies `{hash}` equals current cached `bundleHash`; if mismatched, runs inline `singleflight` `/v1/manifest` re-probe and returns `410 Gone` (`stale_plugin_bundle`) immediately if `{hash}` differs from upstream `bundleHash`. When matched, strips prefix and proxies to `GET /v1/client/{path...}` (re-probing `/v1/manifest` on upstream `404` -> `410 Gone` if hash changed, else `404`).

--------------------------------------------------------------------------------

## 3. Go Store & Admin Service Interfaces

### `internal/store` Interfaces

```go
type UserStore interface {
    CreateLocalUser(ctx context.Context, username, role string, passwordHash PasswordHash) (User, error)
    GetUserByUsername(ctx context.Context, username string) (UserWithAuth, error)
    GetUserByID(ctx context.Context, userID string) (User, error)
    ListUsers(ctx context.Context) ([]User, error)
    SetUserStatus(ctx context.Context, userID, status string) error
    UpdateLocalPassword(ctx context.Context, userID string, passwordHash PasswordHash) error
    DeleteUserAndEnqueueCleanup(ctx context.Context, userID string, cleanupPluginIDs []string, now time.Time) ([]CleanupJob, error)
}

type SessionStore interface {
    CreateSession(ctx context.Context, sessionHash, userID string, now, expiresAt time.Time) error
    GetSession(ctx context.Context, sessionHash string, now time.Time) (SessionPrincipal, error)
    ExtendSession(ctx context.Context, sessionHash string, newExpiresAt time.Time) error
    RevokeSession(ctx context.Context, sessionHash string, now time.Time) error
    RevokeOtherSessions(ctx context.Context, userID, keepSessionHash string, now time.Time) error
    SweepExpiredSessions(ctx context.Context, now, revokedCutoff time.Time) (int64, error)
}

type GrantStore interface {
    ListGrants(ctx context.Context, filter GrantFilter) ([]PluginGrant, error)
    HasActiveGrant(ctx context.Context, pluginID, userID string) (bool, error)
    GrantPlugin(ctx context.Context, pluginID, userID, note string, now time.Time) error
    RevokePluginAndEnqueueCleanup(ctx context.Context, pluginID, userID string, enqueue bool, now time.Time) (*CleanupJob, error)
    ListOrphanedPluginIDs(ctx context.Context, configuredIDs map[string]bool) ([]string, error)
    DeprovisionPlugin(ctx context.Context, pluginID string) (DeprovisionCounts, error)
}

type SyncStore interface {
    GetSettings(ctx context.Context, userID string) (SettingsRecord, error)
    PutSettings(ctx context.Context, userID string, payloadJSON []byte, now time.Time) (SettingsRecord, error)
    ListActiveThreads(ctx context.Context, userID string) ([]ThreadRecord, error)
    GetThread(ctx context.Context, userID, threadID string) (ThreadRecord, error)
    PutThread(ctx context.Context, userID, threadID string, expectedRev int64, payloadJSON []byte, maxActive, maxTotal int, now time.Time) (ThreadPutResult, error)
    DeleteThread(ctx context.Context, userID, threadID string, expectedRev *int64, now time.Time) (ThreadDeleteResult, error) // ThreadDeleteResult carries Conflict *ThreadRecord for atomic 412 serverThread payloads
    SweepTombstones(ctx context.Context, deletedBefore time.Time) (int64, error)
}

type CleanupOutboxStore interface {
    ClaimDue(ctx context.Context, limit int, now, lockUntil time.Time) ([]CleanupJob, error)
    MarkSuccess(ctx context.Context, cleanupID int64) error
    MarkRetry(ctx context.Context, cleanupID int64, nextAttemptAt time.Time, lastError string) error
    HasActiveLease(ctx context.Context, pluginID, userID string, now time.Time) (bool, error)
    ListPending(ctx context.Context) ([]CleanupJob, error)
}
```

### `internal/admin.Service` Contract (Typed JSON-Serializable DTOs)

All admin operations live on `admin.Service` returning JSON-serializable structs: `CreateUser`, `ListUsers`, `DisableUser`, `EnableUser`, `DeleteUser`, `ResetPassword`, `AddGrant` (polls `CleanupOutboxStore.HasActiveLease` up to `GrantLeaseWaitTimeout`, returning `ErrConflict` if the lease does not clear, before calling `GrantStore.GrantPlugin`), `RevokeGrant`, `ListGrants`, `ListPlugins`, `PluginStatus`, `DeprovisionPlugin`, `ListCleanupOutbox`, `FlushCleanupOutbox`.

--------------------------------------------------------------------------------

## 4. Exact CLI Subcommand Grammar & Exit Codes

*   **Commands:**
    *   `longmorse serve [global/server flags]`
    *   `longmorse db backup [--db <path>] [output-path]` *(omitting `output-path` streams bytes to stdout)*
    *   `longmorse admin user create --username <name> [--role user|admin]`
    *   `longmorse admin user list`
    *   `longmorse admin user disable <username>`
    *   `longmorse admin user enable <username>`
    *   `longmorse admin user delete <username> [--yes]` *(requires interactive `y/N` confirmation unless `--yes`)*
    *   `longmorse admin user reset-password <username>`
    *   `longmorse admin grant add <plugin-id> <username> [--note <text>]`
    *   `longmorse admin grant revoke <plugin-id> <username>`
    *   `longmorse admin grant list [--user <username>] [--plugin <plugin-id>]`
    *   `longmorse admin plugin list`
    *   `longmorse admin plugin status [--refresh] [--pidfile <path>]`
    *   `longmorse admin plugin deprovision <plugin-id> [--yes]` *(CLI-only; refuses if `<plugin-id>` is active/enabled in `plugins.json`)*
    *   `longmorse admin cleanup list`
    *   `longmorse admin cleanup flush`
*   **Password input rule (`user create` / `user reset-password`):** Reads password from an interactive no-echo TTY prompt (with confirmation prompt) when stdin is a terminal, or reads a single trimmed line from piped stdin when non-TTY; passwords are **never** accepted as CLI flags or env vars.
*   **Exit codes:** `0` success; `1` runtime/operational failure (including any enabled plugin unavailable or incompatible under `admin plugin status --refresh`); `2` CLI usage error or invalid config/allowlist validation.

--------------------------------------------------------------------------------

## 5. SQLite Secondary Indexes & Maintenance Behavior

*   **Required secondary indexes (`internal/store/sqlite/migrations.go`):**
    *   `CREATE INDEX idx_sessions_user_expires ON sessions(user_id, expires_at);`
    *   `CREATE INDEX idx_listening_threads_user_deleted_updated ON listening_threads(user_id, deleted_at, updated_at);`
    *   `CREATE INDEX idx_cleanup_outbox_due ON plugin_cleanup_outbox(next_attempt_at, locked_until);`
    *   `CREATE INDEX idx_cleanup_outbox_plugin_user ON plugin_cleanup_outbox(plugin_id, user_id);`
*   **Write-time `MaxTotalThreadRowsPerUser` pruning:** Inside `PutThread` / `DeleteThread`, count total rows for `user_id`. If total rows exceed `MaxTotalThreadRowsPerUser` (`2000`), delete excess oldest tombstones (`deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT <excess>`) in the same transaction. If active (`deleted_at IS NULL`) rows equal `maxActiveThreads` (`1000`) on insert of a new thread, reject with `ErrInvalidInput` (`422 thread_quota_exceeded`).
*   **80% quota alert deduplication:** Emit structured `"alert": true` log event when a `PutThread` insert moves a user from `< 80%` to `>= 80%` of `maxActiveThreads`, guarded by an in-memory per-`userId` `QuotaAlertCooldown` (`24h`) map.
*   **5-minute maintenance ticker (`MaintenanceTickInterval` inside `cmd/longmorse serve`):**
    1.  Sweep `sessions` where `expires_at <= now` or `revoked_at <= now - RevokedSessionRetention`.
    2.  Sweep `listening_threads` tombstones where `deleted_at IS NOT NULL AND deleted_at <= now - TombstoneRetention`.
    3.  Process due `plugin_cleanup_outbox` rows using `ClaimDue` (`OutboxLeaseDuration = 30s`) and exponential backoff (`5m` -> `15m` -> `1h` -> `6h` -> `24h` cap). Rows older than `OutboxStuckAlertAge` (`24h`) continue retrying every `24h` while emitting a once-per-`24h` `"alert": true` log event until resolved (`200`/`204`/`404`) or deprovisioned.
