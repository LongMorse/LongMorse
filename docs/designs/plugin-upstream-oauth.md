# LongMorse — Plugin Upstream OAuth & Keyring Encryption

*   **Status:** Proposed (Shovel-Ready Companion Design — Adopt When First Needed)
*   **Date:** 2026-12-10
*   **Parent Design:** [LongMorse Initial Technical Design Document](./longmorse-initial-design.md)
*   **Related Contract:** [Four-Part Plugin Contract](./plugin-contract.md)

--------------------------------------------------------------------------------

## Purpose & Adoption Trigger

Core LongMorse authentication relies exclusively on one-way password hashes (`PasswordHash`), hashed session tokens, and future Google OAuth identities—leaving zero active columns in `server core` requiring reversible encryption initially. Likewise, the initial public plugins (`sample-text` and `standard-ebooks`) require no per-user upstream OAuth tokens.

To avoid shipping dead cryptographic infrastructure or forcing key-management setup on self-hosters who only run public plugins, reversible keyring encryption, `mfa_factors`, and `/plugins/{id}/auth/*` OAuth proxying are excluded from the initial core build. When **either** of the following triggers arrives (at any point in development):

1.  A `server plugin` needs per-user OAuth2 authentication against an upstream content provider, **OR**
2.  `server core` enables TOTP 2FA (`mfa_factors.secret_ciphertext`),

adopt the exact changes specified below without redesigning core boundaries.

--------------------------------------------------------------------------------

## 1. Core Changes (`server core` & `client core`)

### Gateway Routes & Header Propagation (`server core`)
*   Add top-level browser navigation proxy routes under `/plugins/{id}/auth/*` forwarding to `/v1/auth/*` on the authorized `server plugin` (enforcing `CanAccessPlugin`, returning `404` when unauthorized/unknown).
*   Inject `X-LongMorse-Public-Origin` (validated scheme + host from static server config) alongside `X-LongMorse-User-Id`, `X-LongMorse-Role`, `X-LongMorse-Language`, `X-Request-ID`, and `X-LongMorse-Core-Doc-Schema` so `server plugin`s can construct exact OAuth `redirect_uri` values.
*   Continue stripping all `Set-Cookie` headers from `server plugin` responses (`server plugin`s bind OAuth `state` and PKCE `code_verifier` to `X-LongMorse-User-Id` server-side).
*   Validate in `/v1/manifest`: if a plugin sets `capabilities.upstreamOAuth: true` while configured `visibility: "public"` in `plugins.json`, mark the plugin `"incompatible"` and refuse to proxy traffic (even when `requiresAuthenticatedUser` is omitted).

### Client Routing & UI (`client core`)
*   **Service Worker (`sw.js`):** Add `/plugins/*/auth/*` to the navigation and network-only bypass list so third-party OAuth redirects and callbacks never trigger SPA offline fallbacks.
*   **Declarative "Connect account" action:** When `/plugins/{id}/api/browse` or `/content` returns HTTP `401` or `403` with typed error `"code": "upstream_auth_required"` and `"connectPath": "/plugins/{id}/auth/start"`, `client core` renders an accessible "Connect account" link/button performing a full browser navigation to `connectPath` (plus an optional disconnect button invoking `POST /plugins/{id}/api/auth/disconnect` under the Source panel).

### Optional `server core` Schema Seam (`mfa_factors` for TOTP 2FA)
*   When TOTP 2FA is implemented in `server core`, add a forward SQL migration for:
    ```sql
    CREATE TABLE mfa_factors (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        factor_type TEXT NOT NULL,
        secret_ciphertext TEXT NOT NULL,
        recovery_hashes_json TEXT NOT NULL,
        enabled_at TEXT
    );
    ```
    storing encrypted secrets via `internal/crypto` and `SealedSecret` (base64 `TEXT` for PostgreSQL compatibility).

--------------------------------------------------------------------------------

## 2. Plugin Changes (`server plugin` Contract Extension)

Plugins declaring `capabilities.upstreamOAuth: true` (and `capabilities.userCleanup: true`) implement:
*   `GET /v1/auth/start` — validates `X-LongMorse-User-Id` (non-empty), generates PKCE `code_verifier` + random `state` bound server-side to that `user_id` with a short TTL, and returns `302` to the upstream OAuth provider with `redirect_uri = <X-LongMorse-Public-Origin>/plugins/{id}/auth/callback`.
*   `GET /v1/auth/callback` — validates `state` against the authenticated `X-LongMorse-User-Id`, exchanges the authorization code, encrypts access/refresh tokens using the plugin's own mounted keyring, persists them keyed by `user_id`, and redirects back to `/`.
*   `POST /v1/auth/disconnect` — deletes stored upstream tokens for `X-LongMorse-User-Id` (idempotent).
*   `DELETE /v1/users/{userId}` — required whenever `capabilities.upstreamOAuth: true`; idempotently wipes stored credentials when invoked via `server core`'s durable `plugin_cleanup_outbox` (`admin.Service` immediate flush or PID 1 retry loop).

--------------------------------------------------------------------------------

## 3. At-Rest Encryption & Transparent Key Rotation (Per-Container Keyrings)

Any container storing reversible secrets (`server plugin` storing upstream OAuth tokens, or `server core` once `mfa_factors` is active) owns its own isolated encryption keyring:

### Keyring File Format & Container Mount
*   Each secret-storing container mounts its own read-only JSON keyring file **outside** the SQLite database directory (never included in `longmorse db backup` or host `sqlite3 .dump` backups):
    ```json
    {
      "activeKeyId": "k2",
      "keys": {
        "k2": "<base64-encoded-32-random-bytes>",
        "k1": "<base64-encoded-32-random-bytes>"
      }
    }
    ```
*   Mount with `:ro` permissions (and host file mode `0400` / `0440` readable only by that container's UID). Separate containers do not share keyrings.

### Envelope Cryptographic Construction
*   Generate a random per-record salt or derive per-record subkeys via HKDF-SHA256 seeded with the active master key plus context metadata (`table_name || ":" || column_name || ":" || primary_key`) so ciphertexts cannot be transplanted silently across rows or columns.
*   Encrypt using AEAD `AES-256-GCM` with a fresh 96-bit random CSPRNG nonce per write and authenticated additional data (`AAD`) binding the record identifier.
*   Encode ciphertext as self-describing portable `TEXT`:
    `<key_id>:<base64(nonce || ciphertext || tag)>`
    stored in columns strictly named `*_ciphertext`.

### Lazy & Eager Key Rotation
*   **Lazy on-read rotation:** Every write uses `activeKeyId`. On read, parse the `<key_id>` prefix and decrypt using `keys[key_id]`; if `key_id != activeKeyId`, re-encrypt under `activeKeyId` and update the row inline before returning to the caller. Active users migrate transparently on next use.
*   **Eager CLI rotation (`db reencrypt`):** Inactive users never trigger lazy rotation. Each secret-storing container provides `podman exec <container> <bin> db reencrypt`, which scans all rows whose ciphertext prefix is not `<activeKeyId>:`, re-encrypts them under `activeKeyId` inside a single SQLite transaction, and prints the count migrated. Once `0` stale rows remain, remove the retired key from the JSON keyring and restart the container.

### Compile-Time & CI Secret Guardrails
*   **`internal/crypto` opaque types:** Define `SealedSecret` (unexported string field, `fmt.Stringer` returning `"[REDACTED]"`, JSON marshaling returning an error) extending `internal/store/secret.go`'s `PasswordHash` opaque-secret pattern so storage method signatures fail at compile time on plaintext secret `string` values.
*   **CI SQL migration column-naming check (80/20 aid):** The CI unit test checking SQL migrations for `_hash` suffixes also enforces that reversible secret columns end in `_ciphertext` unless explicitly listed in a commented allowlist, and backup tests verify test plaintext secrets never appear in snapshot output.

### Trade-Off Rationale (Why Per-Container Keyrings vs. Cookie-Derived Keys or External KMS)
*   **Why not derive keys from session cookies or passwords?** Third-party OAuth logins (such as Google OAuth) provide no stable user-supplied secret present across requests, and binding encryption to a session cookie makes third-party plugin connections per-device—forcing re-authorization whenever a session expires or on every new phone/desktop.
*   **Why not require an external KMS?** Operating Vault or cloud KMS adds heavy deployment friction for individual self-hosters.
*   **Explicitly accepted limitation:** Keeping keyrings separate from database files protects database backups/dumps at rest while avoiding external KMS complexity, explicitly accepting that a simultaneous host compromise exposing *both* the live keyring file and SQLite database requires full credential rotation under duress using the runbooks below.

--------------------------------------------------------------------------------

## 4. Incident Response Runbooks Under Duress

Operators deploying any container with at-rest keyring encryption should include these exact procedures in deployment documentation so nobody guesses during an incident:

### Scenario A: Keyring File Exposed, SQLite Database Not Exposed
1.  Generate a fresh 32-byte base64 key (`openssl rand -base64 32`), add it as `"activeKeyId": "k_new"` in the affected container's JSON keyring while keeping the exposed key in `"keys"` temporarily, and restart the container.
2.  Run eager rotation: `podman exec <container> <bin> db reencrypt`.
3.  Confirm zero rows remain on the old key, delete the exposed key ID from `"keys"`, restart the container, and delete any old keyring backups containing the exposed key.

### Scenario B: SQLite Database or Backup Exposed, Keyring File Intact
1.  Verify keyring host file permissions and confirm the keyring file was not part of the exposed backup (`longmorse db backup` and host `sqlite3 .dump` backups exclude host keyring files).
2.  Stored `*_ciphertext` tokens remain encrypted; as defense-in-depth, revoke active sessions (`sessions`) and optionally rotate the keyring following Scenario A.

### Scenario C: Combined Host Compromise (Both SQLite Database and Keyring Exposed)
Assume stored `*_ciphertext` values and upstream OAuth app client secrets are compromised:
1.  Stop affected containers immediately (`podman-compose stop`).
2.  In the upstream OAuth provider console, revoke and regenerate the OAuth `client_secret` and invalidate issued user grants if supported.
3.  Clear compromised user token rows in the affected container's SQLite database (and revoke all rows in `server core`'s `sessions` table) so users cannot replay compromised tokens.
4.  Rotate the keyring file cleanly (new `activeKeyId` only, discarding old keys) and deploy the new `client_secret`.
5.  Start containers (`podman-compose up -d`) and notify affected users to sign in and re-connect affected external Sources.
