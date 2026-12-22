# Plan: Open Public Self-Registration & Abuse Controls

*   **Author:** Michael K Johnson
*   **Status:** Implemented
*   **Date:** 2026-12-21
*   **Related Design Docs:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md), [In-App Help & Plugin Documentation](../designs/help-and-documentation.md), [Self-Service Email Address Updates](../designs/self-service-email-update.md)
*   **Related Plans:** [Repository Bootstrap & Deployment Plan](./repo-bootstrap.md), [Engineering Standards & Testing Strategy](./engineering-standards.md), [Google OAuth2 / OIDC Sign-In](./google-oauth.md)

--------------------------------------------------------------------------------

## Overview

LongMorse currently requires an administrator to provision every user account via `longmorse admin user create` or `/admin/`. This document specifies opt-in, email-validated local self-registration (`POST /auth/register`, `POST /auth/verify-email`) and unauthenticated forgot-password recovery (`POST /auth/password-reset/request`, `POST /auth/password-reset/confirm`) backed by environment-configured SMTP delivery, additive SQLite migrations, server-side rate limits, and SPA Account & Sync UI flows.

Closed self-hosted instances remain unchanged (`LONGMORSE_REGISTRATION_ENABLED=false` by default) and require no SMTP configuration. For LongMorse domain terms (`Work`, `thread`, `plugin`, `synced_settings`, visibility tiers), see [Terminology](../designs/longmorse-initial-design.md#terminology).

## The Problem

Publicly hosted instances (such as `longmorse.net`) cannot onboard new listeners if every account must be manually created by an administrator, nor can self-registered users recover locked-out accounts without operator intervention.

An implementation-ready plan needs explicit contracts for SMTP configuration, public origin and sender address for email links, email-scanner prefetch protection, mobile-PWA link handoff, abandoned `"pending"` account cleanup, duplicate-email handling, and client feature discovery—while reusing already-implemented prerequisites (`SHELL_CACHE` stamping in `web/sw.js` and base thread/settings quotas with 80% structured stdout alerts) and keeping unrelated work out of scope (`alerts.json`, a planned optional read-only config file for routing alert logs to email or webhooks).

## Goals

*   **Strictly opt-in public self-registration:** Disabled by default (`LONGMORSE_REGISTRATION_ENABLED=false`); when disabled, registration and password-reset endpoints reject requests cleanly and the client hides registration/recovery UI.
*   **Email-validated local accounts:** New signups enter `"pending"` status and cannot sign in or access authenticated plugins until they confirm ownership of their email address with a single-use 256-bit token.
*   **Scanner-safe and mobile-PWA-friendly confirmation:** Verification and password-reset emails provide both a clickable SPA link (`/?verify=<token>`, `/?reset=<token>`) and the copyable 256-bit token so users can confirm via explicit JSON `POST` either from the link or by pasting the token directly into their active browser/PWA session.
*   **Smooth "Signs Up Later" continuity:** Successful email verification (`POST /auth/verify-email`) activates the account and issues a `longmorse_session` cookie so `client core` immediately runs its existing post-auth sync bootstrap without an extra login step; password reset (`POST /auth/password-reset/confirm`) revokes all existing sessions and requires explicit sign-in with the new password.
*   **Environment-only SMTP configuration:** Outbound email uses standard Go SMTP delivery attempting opportunistic STARTTLS (without requiring it), configured strictly through environment variables (`host` defaulting to `localhost`, `port` defaulting to `587`, optional username/password, plus sender address and public origin).
*   **Anti-abuse and anti-enumeration bounds:** Enforce per-IP, per-recipient, and global outbound mail rate limits across registration, verification, and password-reset endpoints; return `409` on duplicate usernames and a uniform `202` on duplicate emails; purge expired `"pending"` accounts and tokens on the existing 5-minute maintenance ticker so usernames and emails cannot be permanently squatted; keep self-registered accounts restricted to `"public"` and `"authenticated"` plugins (`"admin-gated"` plugins remain `404` unless explicitly granted).
*   **Already-implemented prerequisites reused without duplication:** Rely on existing `SHELL_CACHE` release-tag stamping (`scripts/build-web.mjs`), aggressive online **Reload App** cache invalidation, `Help & About` documentation ([In-App Help & Plugin Documentation](../designs/help-and-documentation.md)), and existing server resource quotas (`1,000` active threads, `2,000` total rows, `64 KB` settings, `80%` structured stdout alerts in `internal/config/defaults.go` and `internal/obs`).

## Non-Goals

*   **`alerts.json` email/webhook alert routing:** Deferred out of scope; operators continue relying on structured `"alert": true` JSON events on `stdout`.
*   **Google OAuth2 / OIDC sign-in:** Tracked separately in [Google OAuth2 / OIDC Sign-In](./google-oauth.md).
*   **Self-service email address changes or multi-email accounts:** Users keep the single email verified at registration; changing an account's email address is deferred to [Self-Service Email Address Updates](../designs/self-service-email-update.md).
*   **CAPTCHA, proof-of-work challenges, or external anti-bot services:** Rely on rate limits, Argon2id concurrency bounding, and email verification rather than third-party anti-bot widgets.
*   **Re-implementing Service Worker shell versioning or base sync quotas:** Already implemented in core.
*   **Dedicated resend-verification endpoint:** No separate resend endpoint; re-submitting `POST /auth/register` with a matching username and normalized email on an unexpired `"pending"` account issues and emails an additional verification token (throttled per-email, preserving the original password and prior unused tokens until one is consumed), and expired `"pending"` rows are reclaimed automatically.

## Critical User Journeys (CUJs)

### CUJ 1: Unregistered Visitor Plays Public/Local Content and Self-Registers Later

*   **Given:** The instance enables anonymous access for a public plugin, sets `LONGMORSE_REGISTRATION_ENABLED=true`, and configures valid public origin and SMTP settings.
*   **When:** An unregistered visitor adjusts CW settings, listens to a public remote Work, imports a local file, opens **Menu → Account & Sync**, switches to **Create account**, submits a unique `username`, valid `password` (`>= 12` Unicode characters and `<= 128` UTF-8 bytes via `auth.ValidatePassword`), and `email` to `POST /auth/register`, and then either:
    1.  Clicks the verification link (`<PUBLIC_ORIGIN>/?verify=<token>`) in their email and clicks **Confirm Email** in the SPA, **or**
    2.  Copies the 256-bit token from the email and pastes it into the verification input already shown in their PWA's Account & Sync drawer.
*   **Then:**
    *   `POST /auth/verify-email` validates the hashed single-use token, marks `used_at` and `email_verified_at`, transitions `users.status` from `"pending"` to `"active"`, issues `longmorse_session`, and returns `200 { principal }`.
    *   `client core` runs its existing post-authentication sync bootstrap: local-origin Works and local threads remain strictly on-device while anonymous `synced_settings` and remote-work threads upload into the new account.
    *   The user gains access only to `"public"` and `"authenticated"` plugins (`"admin-gated"` plugins continue returning `404` and stay omitted from `/api/me/bootstrap`).

### CUJ 2: Active User Recovers a Forgotten Password

*   **Given:** A registered `"active"` user has a verified `email` on file and registration/recovery is enabled.
*   **When:** The signed-out user opens **Menu → Account & Sync → Forgot password**, submits either their `email` or `username` as `{ "identifier" }` to `POST /auth/password-reset/request`, receives the reset email (containing their username, a clickable `<PUBLIC_ORIGIN>/?reset=<token>` link, and the copyable 256-bit token), and submits the token plus a new valid password to `POST /auth/password-reset/confirm` (via either the link or the paste-token form).
*   **Then:**
    *   `POST /auth/password-reset/request` always returns `202 Accepted` regardless of whether `identifier` matched an active account with an email.
    *   `POST /auth/password-reset/confirm` validates the single-use reset token, updates the Argon2id password hash, revokes all active sessions for that user, marks `used_at`, and returns `204 No Content` without setting a session cookie.
    *   The SPA directs the user to the Sign In form so they sign in explicitly with their new password.

### CUJ 3: Abandoned `"pending"` Accounts, Duplicate Signups, and Email Scanners

*   **Given:** Registration is enabled.
*   **When:**
    1.  An automated email scanner issues `GET /?verify=<token>` or `GET /?reset=<token>`.
    2.  A caller registers with an already-taken `username` vs. an already-registered `email`.
    3.  A caller registers a `"pending"` account and never verifies it within the verification TTL.
*   **Then:**
    *   `GET` never mutates state or consumes the single-use token; confirmation happens strictly via CSRF-checked `POST`.
    *   A taken `username` (active, disabled, or unexpired `"pending"` with a different email) returns `409 username_taken`; re-submitting an unexpired `"pending"` username with the matching normalized email issues and emails an additional verification token (throttled per-email, preserving the original password and prior unused tokens until one is consumed). A duplicate `email` belonging to another account returns `202 Accepted` without creating a second account.
    *   `"pending"` accounts cannot sign in (`POST /auth/login` rejects them after constant-time password verification without leaking unverified state before password check).
    *   After the verification TTL expires, the 5-minute maintenance ticker deletes expired `"pending"` users (cascading their tokens and identities), and a fresh registration for an expired `"pending"` username/email reclaims it cleanly.

### CUJ 4: Private Self-Hoster Keeps Registration Disabled

*   **Given:** A self-hoster runs `longmorse serve` with default settings (`LONGMORSE_REGISTRATION_ENABLED=false`) and no SMTP environment variables configured.
*   **When:** `longmorse` starts and serves traffic.
*   **Then:**
    *   Startup succeeds with zero SMTP or public-origin validation errors.
    *   `GET /api/me/bootstrap` reports `registrationEnabled: false`, and `client core` hides **Create account** and **Forgot password** UI controls.
    *   Requests to `/auth/register`, `/auth/verify-email`, and `/auth/password-reset/*` return `404 Not Found`.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Component Topology & Data Flow

Self-registration and password recovery extend `server core` (`cmd/longmorse`) and `client core` (`web/src/`) without adding external services or background daemons:

```text
Browser / Installed PWA (client core)
  │
  │ 1. GET /api/me/bootstrap ──▶ { authenticated, principal, registrationEnabled, ... }
  │
  │ 2a. Register: POST /auth/register { username, password, email }
  │     (X-LongMorse-CSRF: 1)
  ▼
server core (internal/httpapi + internal/auth + internal/mail)
  ├── Validate username/email/password + IP rate limit + Argon2id semaphore
  ├── Reclaim expired "pending" rows; 409 on taken username; silent 202 on taken email
  ├── Insert pending user + SHA-256(token) in SQLite (migration v2)
  └── Send plain-text email via SMTP (opportunistic STARTTLS)
        │  Contains: <PUBLIC_ORIGIN>/?verify=<token>  AND  copyable <token>
        ▼
      User's Inbox
        ├── Path A (Link): Browser opens /?verify=<token> ─▶ SPA strips URL via
        │                  history.replaceState ─▶ user clicks "Confirm Email"
        └── Path B (PWA):  User pastes <token> into Account & Sync drawer
        │
        ▼
  2b. POST /auth/verify-email { token } (X-LongMorse-CSRF: 1)
        ├── Validate SHA-256(token), unused, unexpired, purpose="verify_email"
        ├── Atomic TX: mark used_at, set email_verified_at, status="active"
        └── Issue longmorse_session cookie + 200 { principal }
              └─▶ client core runs existing post-auth sync bootstrap

Password Reset mirrors Path A/B using:
  POST /auth/password-reset/request { identifier }  ──▶ uniform 202 Accepted
  POST /auth/password-reset/confirm { token, newPassword }
        └── Atomic TX: mark used_at, update PasswordHash, revoke all sessions ─▶ 204
              └─▶ client core opens Sign In form (explicit sign-in required)
```

### 2. Configuration & Startup Validation (`internal/config`, `cmd/longmorse`)

All settings are configured strictly via environment variables (no CLI flags, keeping `LONGMORSE_SMTP_PASSWORD` out of `ps` / `/proc/<pid>/cmdline`):

| Env Variable | Default | Required When Enabled | Validation / Notes |
| :--- | :--- | :--- | :--- |
| `LONGMORSE_REGISTRATION_ENABLED` | `false` | Optional (`bool`) | Gates registration and password-reset endpoints and `bootstrap.registrationEnabled` |
| `LONGMORSE_PUBLIC_ORIGIN` | `""` | **Yes** | `http://` or `https://` scheme + host (optional port, e.g., `http://localhost:8080`); no path, query, fragment, or trailing `/` |
| `LONGMORSE_SMTP_FROM` | `""` | **Yes** | Validated via `net/mail.ParseAddress`; rejects `\r`/`\n` |
| `LONGMORSE_SMTP_HOST` | `"localhost"` | No | Hostname or IP; rejects whitespace / `\r` / `\n` |
| `LONGMORSE_SMTP_PORT` | `587` | No | Integer `1..65535` |
| `LONGMORSE_SMTP_USER` | `""` | No | Optional SMTP auth username (if set, password must also be set) |
| `LONGMORSE_SMTP_PASSWORD` | `""` | No | Optional SMTP auth password; wrapped in opaque `secret.String` / never logged |

*   When `LONGMORSE_REGISTRATION_ENABLED=false`, startup succeeds with no SMTP or public-origin configuration.
*   When `LONGMORSE_REGISTRATION_ENABLED=true`, `cmd/longmorse serve` fails fast with `exitUsage` (exit code `2`) if `LONGMORSE_PUBLIC_ORIGIN` or `LONGMORSE_SMTP_FROM` is missing/invalid, or if only one of `LONGMORSE_SMTP_USER` / `LONGMORSE_SMTP_PASSWORD` is provided.

### 3. Outbound Mailer (`internal/mail`)

Keep SMTP delivery behind a narrow interface injected into `httpapi.Options` (`type Sender interface { Send(ctx context.Context, to, subject, body string) error }`) so unit tests never touch the network:

*   **SMTP implementation (`internal/mail/smtp.go`):**
    *   Bounds concurrent outbound SMTP transactions with a semaphore of `config.SMTPMaxConcurrent = 4` (if full, new `POST /auth/register` returns `503 Retry-After: 5` and rolls back the new `"pending"` row; password-reset and resend paths log a warning and return `202`).
    *   Uses `tls.Dialer` for implicit TLS when `port == 465`, and `net.Dialer{Timeout: config.SMTPDialTimeout}` (`10s`) otherwise, respecting `ctx` cancellation.
    *   Calls `conn.SetDeadline` with the earlier of `ctx.Deadline()` and `time.Now().Add(config.SMTPTransactionTimeout)` (`10s`) before creating `smtp.NewClient(conn, host)` so slow or stalled servers cannot hang goroutines past dial.
    *   For non-465 ports, checks `ok, _ := client.Extension("STARTTLS")`; if advertised, runs `client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})`. If `STARTTLS` is **not** advertised (e.g., plain loopback MTA on `localhost`), proceeds without TLS. If `STARTTLS` **is** advertised and the handshake fails, aborts and returns an error (no silent downgrade). Only authenticates via `smtp.PlainAuth` when `SMTPUser != ""` and either TLS succeeded or `host` is loopback (`localhost`/`127.0.0.1`/`::1`), preventing plaintext password transmission over non-loopback links.
    *   Validates `to`, `from`, and `subject` contain no `\r` or `\n` (header-injection guard), sends plain-text UTF-8 RFC 5322 message (`MIME-Version: 1.0`, `Content-Type: text/plain; charset=UTF-8`), and closes cleanly.
*   **Plain-text email bodies (localized `en`/`es` from standard browser `Accept-Language`, fallback `en`):**
    *   *Verification email:* Includes the user's `username`, clickable link `<PUBLIC_ORIGIN>/?verify=<token>`, standalone copyable `<token>` line for pasting into an installed PWA, expiration (`24 hours`), and warning not to share the link/token.
    *   *Password reset email:* Includes the user's `username` (helpful when recovering by email), clickable link `<PUBLIC_ORIGIN>/?reset=<token>`, standalone copyable `<token>` line, expiration (`1 hour`), and notice that no change occurs if ignored.

### 4. SQLite Schema Migration v2 & Store Interfaces (`internal/store`, `internal/store/sqlite`)

Additive migration `Version: 2`, `Name: "email_self_registration"` in `internal/store/sqlite/migrations.go` (compatible with the 80/20 secret-column naming check in `migrations_test.go`, which requires columns with secret-like names such as `token` or `password` to end in `_hash` or `_ciphertext` unless explicitly allowlisted):

```sql
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN email_verified_at TEXT;

CREATE UNIQUE INDEX idx_users_email_unique
    ON users(email) WHERE email IS NOT NULL;
CREATE INDEX idx_users_pending
    ON users(user_id) WHERE status = 'pending';

CREATE TABLE email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
);

CREATE INDEX idx_email_tokens_user_purpose
    ON email_verification_tokens(user_id, purpose);
CREATE INDEX idx_email_tokens_expires
    ON email_verification_tokens(expires_at);
```

*   **Domain constants & model updates (`internal/store/store.go`):**
    *   Add `StatusPending = "pending"`.
    *   Add `TokenPurposeVerifyEmail = "verify_email"` and `TokenPurposePasswordReset = "password_reset"`.
    *   Extend `store.User` with optional `Email string \`json:"email,omitempty"\`` and `EmailVerifiedAt *time.Time \`json:"emailVerifiedAt,omitempty"\`` (preserving backwards compatibility for existing admin-created users with `NULL` email; `admin user list` and `/admin/` automatically display `"pending"` status and optional email without breaking HTTP/CLI parity).
*   **Token security & TTL constants (`internal/config/defaults.go`):**
    *   Tokens are 32 cryptographically random bytes (`crypto/rand`) encoded as unpadded base64url (43 chars). Only `SHA-256(token)` hex (`token_hash`) is persisted in SQLite.
    *   `EmailVerifyTokenTTL = 24 * time.Hour` (also the abandonment TTL for `"pending"` accounts).
    *   `PasswordResetTokenTTL = 1 * time.Hour`.
    *   `UsedTokenRetention = 7 * 24 * time.Hour`.
*   **Email normalization (`auth.NormalizeEmail` in `internal/auth/password.go`):** Apply `strings.TrimSpace` + `strings.ToLower`, reject empty strings, `\r`/`\n`, or lengths `> 254` bytes, parse via `net/mail.ParseAddress`, and require a bare address (`addr.Name == ""` and `addr.Address == trimmed`) whose domain part after `@` contains `.`.
*   **Narrow store interface (`store.RegistrationStore`, implemented by `*sqlite.Store`):**
    *   `CreatePendingLocalUser(ctx, username, email string, passwordHash PasswordHash, verifyTokenHash string, now, expiresAt time.Time, allowResend func() bool) (User, error)` — single SQLite transaction:
        1. Reclaim any expired `"pending"` user (`status = 'pending'` and `NOT EXISTS` any `verify_email` token with `expires_at > now`) colliding on `username` or `email` by deleting that expired `"pending"` row first (`ON DELETE CASCADE` removes its identity/tokens).
        2. Check `username` collision: if colliding row is unexpired `"pending"` with the **same normalized `email`**, invoke `allowResend()` (so the per-recipient limiter runs only for matching pending accounts). When `allowResend` returns `false`, return `(user, store.ErrPendingResendThrottled)` without inserting a token; when `true`, insert `verifyTokenHash` with `expiresAt = now + EmailVerifyTokenTTL` **without deleting prior unused `verify_email` tokens** (so a user who clicks an earlier email still succeeds, and `ConsumeVerifyEmailToken` invalidates remaining unused tokens on consumption), keep the original `auth_identities.password_hash`, and return `(user, store.ErrPendingResent)`. Otherwise return `apperr.Conflict("username_taken", ...)`.
        3. Check `email` collision (active, disabled, or unexpired pending with a different username) → return sentinel `store.ErrEmailTaken` (mapped by `handleRegister` to `202 Accepted` without emailing).
        4. Insert `users` (`role = 'user'`, `status = 'pending'`, normalized lowercase `email`), `auth_identities` (`provider = 'local'`), and `email_verification_tokens` (`purpose = 'verify_email'`).
    *   `DeletePendingUser(ctx, userID string) error` — deletes only if `status = 'pending'` (used to roll back a freshly created pending row if synchronous SMTP delivery fails so the user can retry immediately).
    *   `ConsumeVerifyEmailToken(ctx, tokenHash string, now time.Time) (User, error)` — atomic transaction checking `purpose = 'verify_email' AND used_at IS NULL AND expires_at > now` and `users.status = 'pending'`; sets `used_at = now`, `users.email_verified_at = now`, `users.status = 'active'`, `users.updated_at = now`, and invalidates any other unused `verify_email` tokens for that user.
    *   `GetActiveUserByIdentifierWithEmail(ctx, identifier string) (User, error)` — if `identifier` contains `@`, looks up normalized lowercase `email`; else looks up normalized `username` via `auth.NormalizeUsername` (trimmed, lowercased, matching `^[a-z0-9._-]{3,64}$`); returns user only when `status = 'active'` and `email IS NOT NULL AND email != ''`, else `apperr.ErrNotFound`.
    *   `CreatePasswordResetToken(ctx, userID, tokenHash string, now, expiresAt time.Time) error` — invalidates prior unused `password_reset` tokens for `userID` and inserts the new hashed token.
    *   `ConsumePasswordResetToken(ctx, tokenHash string, newHash PasswordHash, now time.Time) (User, error)` — atomic transaction verifying `purpose = 'password_reset' AND used_at IS NULL AND expires_at > now` and `users.status = 'active'`; marks `used_at = now`, updates `auth_identities.password_hash` (`provider = 'local'`), updates `users.updated_at = now`, and revokes all sessions for `user_id` (`UPDATE sessions SET revoked_at = now WHERE user_id = ? AND revoked_at IS NULL`).
    *   `SweepPendingAndTokens(ctx, now, usedTokenCutoff time.Time) (usersDeleted, tokensDeleted int64, err error)` — deletes expired `"pending"` users (`status = 'pending'` and `NOT EXISTS` any `verify_email` token with `expires_at > now`, so a freshly resent token is never deleted prematurely) and old tokens (`expires_at <= now OR (used_at IS NOT NULL AND used_at <= usedTokenCutoff)`), invoked on the existing 5-minute maintenance ticker in `cmd/longmorse/serve.go`.

### 5. HTTP API Contract, Security Headers & Rate Limits (`internal/httpapi`, `internal/auth`)

All new endpoints require `auth.CheckCSRF(r)` (`Sec-Fetch-Site`/`Origin` + `X-LongMorse-CSRF: 1`), enforce `config.MaxAuthBodyBytes` (`16 KB`), and return `404 Not Found` when `LONGMORSE_REGISTRATION_ENABLED=false`:

| Endpoint | Request JSON | Responses | Side Effects |
| :--- | :--- | :--- | :--- |
| `GET /api/me/bootstrap` | — | Existing response + `"registrationEnabled": bool` | Lets `client core` show/hide signup & reset UI |
| `POST /auth/register` | `{ "username", "password", "email" }` | `202 { "status": "verification_sent" }`, `400`, `409 username_taken`, `429`, `503` | Validates via `auth.ValidatePassword`; hashes with unauthenticated Argon2id hasher; creates `"pending"` user + verify token (on matching unexpired `"pending"` `(username, email)`, invokes `allowResend` callback inside TX, preserving prior tokens & original password); sends mail; rolls back new `"pending"` row on SMTP failure/saturation. Duplicate `email` returns `202` without mailing. |
| `POST /auth/verify-email` | `{ "token" }` | `200 { "principal": ... }` + `Set-Cookie: longmorse_session`, `400 invalid_or_expired_token`, `429` | Activates user, sets `email_verified_at`, marks token used (invalidating any other unused `verify_email` tokens), issues session cookie, emits `auth_email_verified` audit log. |
| `POST /auth/password-reset/request` | `{ "identifier" }` | Always `202 { "status": "reset_sent" }` (or `400` empty input, `429`) | If `"active"` user with verified email matches, creates 1h reset token and sends email synchronously (SMTP errors/saturation logged via `obs.Logger.Error`, still returning `202`). |
| `POST /auth/password-reset/confirm` | `{ "token", "newPassword" }` | `204 No Content`, `400 invalid_or_expired_token` / weak password, `429`, `503` | Validates via `auth.ValidatePassword`; hashes with unauthenticated Argon2id hasher; updates password; revokes all sessions; marks token used; emits `auth_password_reset` audit log (no session cookie set). |

*   **Argon2id concurrency segmentation (`internal/httpapi/server.go`, `internal/config/defaults.go`):** Give unauthenticated `POST /auth/register` and `POST /auth/password-reset/confirm` their own `PasswordHasher` instance (`unauthenticated Argon2id hasher`, `Argon2UnauthMaxConcurrent = 2`, `500ms` acquire timeout → `503 Retry-After: 5`) so distributed signup/reset floods cannot exhaust the existing 4-slot semaphore reserved for `POST /auth/login` and authenticated password changes.
*   **Login behavior for `"pending"` users (`internal/httpapi/handlers_auth.go`):** `recheckLoginUser` continues verifying the Argon2id hash in constant time **before** checking `Status`; if `Status == store.StatusPending`, returns `403 Forbidden` with `code: "email_not_verified"` (while `StatusDisabled` keeps `account_disabled`). Existing `sessions.GetSession` already enforces `users.status = 'active'`, so pending users cannot use any authenticated route.
*   **Referrer-Policy hardening (`internal/httpapi/server.go`):** Emit `Referrer-Policy: no-referrer` on HTML responses from `serveFSFile` so `/?verify=<token>` and `/?reset=<token>` never leak in `Referer` headers before client JS strips the query string.
*   **Rate limiting & alerts (`internal/auth/ratelimit.go`, `internal/config/defaults.go`):**
    *   All per-IP buckets use existing `auth.ClientIP(r, trustedProxies)` extraction.
    *   `RegisterRatePerMinPerIP = 5`, `RegisterBurstPerIP = 3` (reuses `auth.Limiter`).
    *   `VerifyConfirmRatePerMinPerIP = 10`, `VerifyConfirmBurstPerIP = 5` (covers both `POST /auth/verify-email` and `POST /auth/password-reset/confirm`).
    *   `PasswordResetRatePerMinPerIP = 5`, `PasswordResetBurstPerIP = 3`.
    *   Per-recipient cap (shared across registration resend and password-reset request): `RecipientMailRatePerMin = 2` (burst `2`), reusing `auth.NewLimiter` unchanged and checked only after matching an unexpired `"pending"` `(username, email)` or `"active"` user with email; throttled requests return `202` silently without sending mail or leaking state.
    *   Global outbound mail cap: `GlobalMailRatePerMin = 60` (burst `20`) across all SMTP sends (if exhausted, new `POST /auth/register` returns `503` with the `Retry-After` value returned by `Limiter.Allow` and rolls back the new `"pending"` row; resend/reset paths log a warning and return `202`).
    *   On `429` inside the new registration/reset handlers, emit a cooldown-throttled `logger.Alert("auth_rate_limit_hit", ...)` using the existing `config.QuotaAlertCooldown` (`24h`; no custom sliding-window tracker and no edits to existing login/password-change rate-limit paths).

### 6. Client Core SPA Flows (`web/src/`)

*   **Bootstrap & URL token capture (`web/src/adapters/http_client.ts`, `web/src/ui/app.ts`):**
    *   Add `registrationEnabled?: boolean` to `BootstrapPayload` in `web/src/adapters/http_client.ts`.
    *   Add `registerAccount(username, password, email)`, `verifyEmail(token)`, `requestPasswordReset(identifier)`, and `confirmPasswordReset(token, newPassword)` to `LongMorseHttpClient` (all using existing `this.request("POST", ...)` with `X-LongMorse-CSRF: 1`; email localization uses standard browser `Accept-Language`).
    *   In `LongMorseApp.init()`, inspect `location.search` for `verify` or `reset` query params, immediately strip the query string via `history.replaceState(null, "", loc.pathname + loc.hash)`, store the pending mode + token in memory, and open **Menu → Account & Sync** to that confirmation view.
    *   After `verifyEmail(token)` returns `200 { principal }`, invoke the exact same post-auth sync bootstrap used by `handleLogin` (`this.completeSignIn(principal)`).
    *   After `confirmPasswordReset(token, newPassword)` returns `204`, switch the Account & Sync panel to the Sign In form with a confirmation notice.
*   **Account & Sync drawer UI (`web/src/ui/drawer_nav.ts`, `web/src/core/locales/{en,es}.ts`):**
    *   When signed out and `registrationEnabled === true`, render mode tabs/buttons (**Sign in**, **Create account**, **Forgot password**) using semantic `<button>` and `<label for>` elements (no `innerHTML`, WCAG 2 Level A/AA).
    *   **Sign in** `403 email_not_verified` feedback: show a localized message guiding the user to paste their verification code or re-submit **Create account** with the same username and email to resend (noting that the original password is kept).
    *   **Create account** submits to `onRegister` → on `202`, displays the **"Check your email"** confirmation state with a paste-token `<input>` + **Verify email** button (whitespace trimmed; also extracts `verify=` if the user accidentally pastes the whole URL).
    *   **Link-opened verify/reset views take precedence even when already signed in:** opening `/?verify=<token>` or `/?reset=<token>` in **Account & Sync** renders the confirmation view rather than hiding it behind the active session summary. For verification while signed in as a different user, display a notice that confirming switches the active account via `completeSignIn(principal)`.
    *   **Link-opened verify view** (`/?verify=<token>`): displays a short prompt + **Confirm email** button (no auto-POST on page load, keeping `GET` strictly read-only) that submits the captured token to `onVerifyEmail`.
    *   **Forgot password** submits `identifier` to `onRequestPasswordReset` → on `202`, displays the **"Check your email"** reset state with a visible paste-token `<input>` (which extracts `?reset=` if a full URL is pasted, matching the verify input) + new password `<input>` (`minlength="12"`) + **Reset password** button. When opened directly via `/?reset=<token>`, the token is kept hidden in memory and only the new-password field is shown.
    *   Invalid/expired token errors include guidance noting that if the user already verified via the email link, they can sign in with their username and password.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Direct `GET` Verification Links or Server-Rendered HTML Forms

*   **Pros:** Direct `GET /auth/verify-email?token=...` activates an account in a single click with minimal UI code; server-rendered HTML forms work without JavaScript.
*   **Cons:** Corporate and hosted email security scanners (e.g., Microsoft Defender Safe Links, Proofpoint, Mimecast) prefetch `GET` links automatically and consume single-use tokens before the user clicks. Server-rendered HTML forms duplicate CSS/i18n outside the SPA, cannot send the custom `X-LongMorse-CSRF: 1` header on native form submissions, and force a full navigation before the SPA's anonymous-to-authenticated sync bootstrap can run.
*   **Reason for Rejection:** SPA landing routes (`/?verify=<token>`, `/?reset=<token>`) combined with explicit JSON `POST` confirmation (and optional token copy/paste) protect tokens from `GET` prefetchers, reuse the existing CSRF and i18n layers, and keep mobile-PWA users inside their installed app.

### Alternative B: Short Numeric Verification PINs (6–8 Digits)

*   **Pros:** Easy to retype manually across devices without copy/paste.
*   **Cons:** A short numeric code looked up by `token_hash` alone is vulnerable to online brute-force guessing across all pending accounts unless bound to a username/session cookie and tightly locked down.
*   **Reason for Rejection:** A 256-bit random base64url token paired with IP rate limiting makes online brute-force guessing computationally infeasible while remaining practical to copy and paste on mobile and desktop.

### Alternative C: Uniform `202` on Duplicate Usernames or Explicit `409` on Duplicate Emails

*   **Pros:** Uniform `202` on both blocks all enumeration; explicit `409` on both simplifies feedback for returning users.
*   **Cons:** Returning silent `202` for taken usernames leaves legitimate users waiting for an email that will never arrive when they pick a common username; returning `409` on duplicate emails creates an unauthenticated email-enumeration oracle.
*   **Reason for Rejection:** Returning `409 username_taken` on duplicate usernames and `202 Accepted` on duplicate emails (accepting the timing/pending-binding trade-offs documented in **Risks & Mitigations**) balances usable signup feedback with low implementation overhead.

### Alternative D: Email-Only Password Reset Lookup, or Identical Session Issuance for Both Flows

*   **Pros:** Accepting only `{ "email" }` avoids two DB lookup paths; requiring explicit sign-in after verification keeps `POST /auth/login` as the only session-minting route; auto-signing-in after reset removes one extra step.
*   **Cons:** Email-only lookup cannot help users who remember their username but forgot which email they registered with; skipping auto-sign-in on verification adds friction to the "Signs Up Later" CUJ; auto-signing-in on password reset expands session minting and can log users into a transient mail-app webview.
*   **Reason for Rejection:** Accepting `{ "identifier" }` (email or username) with per-user reset rate limiting supports both recovery paths, while auto-signing-in on verification and requiring explicit sign-in after password reset restricts automatic session issuance to initial email verification.

### Alternative E: Bundling `alerts.json` Email Delivery or Google OAuth Into This Plan

*   **Pros:** Delivers operator email alerting and social login in one release.
*   **Cons:** Expands configuration, secrets, and external OAuth surface area beyond what is required to open email-validated self-registration.
*   **Reason for Rejection:** Structured `"alert": true` stdout events suffice for now (`alerts.json` remains deferred) and Google OAuth is tracked separately in [Google OAuth2 / OIDC Sign-In](./google-oauth.md).

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy:**
    *   Store only `SHA-256(token)` hex in `email_verification_tokens.token_hash`; never log raw tokens, email addresses, or `LONGMORSE_SMTP_PASSWORD` in structured logs or error responses.
    *   Wrap `LONGMORSE_SMTP_PASSWORD` in the shared opaque redacted `secret.String` type (per the secret-redaction rule in [Engineering Standards](./engineering-standards.md)).
    *   Emit `Referrer-Policy: no-referrer` on HTML responses and strip `?verify=`/`?reset=` immediately via `history.replaceState`.
    *   Refuse plaintext SMTP auth over non-loopback hosts when STARTTLS is unavailable; abort and return an error if advertised STARTTLS handshake fails.
*   **Performance & Latency:**
    *   Synchronous SMTP dial and transaction are bounded by `SMTPDialTimeout = 10s`, `SMTPTransactionTimeout = 10s`, `SMTPMaxConcurrent = 4`, and request context cancellation; unauthenticated registration/reset-confirm hashing uses the unauthenticated Argon2id hasher (`Argon2UnauthMaxConcurrent = 2`, `500ms` acquire timeout → `503 Retry-After: 5`) so `POST /auth/login` retains its full 4-slot capacity.
    *   Periodic cleanup of expired `"pending"` users and tokens runs inside the existing 5-minute maintenance tick using indexed `expires_at` / `status` queries.
*   **Rollout & Rollback:**
    *   Feature-flagged off by default (`LONGMORSE_REGISTRATION_ENABLED=false`).
    *   SQLite migration v2 is strictly additive (`ALTER TABLE users ADD COLUMN ...` + new `email_verification_tokens` table) and safe on existing databases without requiring manual migration or data changes for existing admin-provisioned users.
    *   Rolling back self-registration requires only setting `LONGMORSE_REGISTRATION_ENABLED=false` and restarting `longmorse serve`; already-verified users keep signing in normally.

## Risks & Mitigations

| Risk / Trade-off | Impact | Mitigation / Acceptance Rationale |
| :--- | :--- | :--- |
| **Synchronous SMTP latency or `503` timing oracle** | Callers may distinguish registered vs. unregistered emails by response latency or SMTP error status on `POST /auth/register` and `POST /auth/password-reset/request`. | Accepted trade-off for synchronous delivery with immediate `503` rollback on registration SMTP failure; per-IP, per-recipient, and global rate limits constrain probing. |
| **Unexpired `"pending"` email-binding oracle (`202` vs `409`)** | While a signup is still `"pending"`, submitting the matching `(username, email)` returns `202` whereas a mismatched email returns `409 username_taken`. | Accepted low-risk trade-off: most users verify quickly so the typical window is seconds or minutes in practice (capped at `24h`), and rate limits constrain random guessing. |
| **SMTP concurrency / outbound mail flooding** | Distributed callers could saturate outbound SMTP sockets or abuse the server as a mail relay. | Bounded by `SMTPMaxConcurrent = 4`, `SMTPTransactionTimeout = 10s`, `GlobalMailRatePerMin = 60` (burst `20`), and per-recipient cap (`2/min`, burst `2`). |
| **Email scanner prefetch consuming tokens** | Automated link scanners prefetch `GET /?verify=` / `GET /?reset=` URLs. | `GET` never mutates state; confirmation requires explicit CSRF-checked `POST` from the SPA button or pasted token. |
| **Plaintext SMTP credential exposure** | Sending `PLAIN` auth without TLS leaks credentials on untrusted networks. | `smtp.PlainAuth` is permitted only after TLS succeeds (implicit port `465` or `STARTTLS`) or when connecting to a loopback host; advertised `STARTTLS` failures abort instead of downgrading. |

## Future Improvements

*   **`alerts.json` SMTP/webhook alert routing:** Reuse `internal/mail.Sender` if operator email alerting is added later.
*   **Self-service email address updates:** Tracked in [Self-Service Email Address Updates](../designs/self-service-email-update.md) to allow verified users and admin-provisioned accounts to add or change their email address with re-verification.
*   **Google OAuth2 / OIDC sign-in:** Implemented independently per [Google OAuth2 / OIDC Sign-In](./google-oauth.md).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

All changes follow [Engineering Standards & Testing Strategy](./engineering-standards.md) (`gofmt`, `go vet`, `golangci-lint` v2, zero SQL outside `internal/store/sqlite/`, offline-first unit tests, and WCAG 2 Level A/AA with zero `innerHTML`).

### Target Files to Create/Modify

#### 1. `internal/secret/secret.go` (Create), `internal/store/secret.go` (Modify), `internal/config/defaults.go` (Modify), `internal/config/config_test.go` (Modify)
*   **Type / Scope:** Shared Opaque Secret Package & Env-Only Configuration
*   **Proposed Changes:**
    *   Extract the stdlib-only redacted `secret.String` wrapper (`New`, `Raw`, `IsZero`, `String`/`GoString`/`LogValue`, `MarshalJSON`/`MarshalText`) into `internal/secret/secret.go` (no `internal/apperr` import).
    *   Update `internal/store/secret.go` to alias `type PasswordHash = secret.String` while keeping `NewPasswordHash`'s empty check returning `apperr.InvalidInput("empty_password_hash", ...)`.
    *   Extend `internal/config/defaults.go` with the env var constants, TTLs, rate-limit constants (including `GlobalMailRatePerMin = 60`, `RecipientMailRatePerMin = 2`, plus the per-IP/burst constants from Technical Plan §5), SMTP bounds (`SMTPMaxConcurrent = 4`, `SMTPDialTimeout = 10s`, `SMTPTransactionTimeout = 10s`), `Argon2UnauthMaxConcurrent = 2`, and `ServerConfig` fields defined in Technical Plan §2–§5, parsed strictly via `ApplyEnv` (`SMTPPassword secret.String`) and validated by `ValidateRegistrationConfig(cfg)` only when `RegistrationEnabled == true`.
    *   Add unit tests in `internal/config/config_test.go` covering defaults, env parsing, `secret.String` redaction/JSON rejection, disabled-mode bypass, and invalid origin/port/header-injection/unpaired-auth rejections.

#### 2. `internal/mail/smtp.go` (Create) & `internal/mail/smtp_test.go` (Create)
*   **Type / Scope:** Go Outbound SMTP Mailer Package
*   **Proposed Changes:**
    *   Implement `Sender` interface, `SMTPSender.Send` (`SMTPMaxConcurrent = 4` semaphore, implicit TLS via `tls.Dialer` on port `465`, `conn.SetDeadline` with `SMTPTransactionTimeout = 10s`, opportunistic STARTTLS with abort on advertised handshake failure, loopback/TLS-gated `PlainAuth`, CR/LF header guard), and exported plain-text builders `FormatVerificationEmail(locale, publicOrigin, username, token string) (subject, body string)` and `FormatPasswordResetEmail(locale, publicOrigin, username, token string) (subject, body string)` (`en`/`es`) per Technical Plan §3.
    *   Add offline unit tests in `internal/mail/smtp_test.go` against an in-process loopback fake SMTP listener verifying plain delivery, STARTTLS upgrade, aborted failed-STARTTLS handshake, implicit TLS on port `465`, transaction deadline enforcement, loopback `PLAIN` auth, refusal of plaintext auth over non-loopback hosts, CR/LF rejection, and `en`/`es` bodies.

#### 3. `internal/auth/password.go` (Modify), `internal/auth/session.go` (Modify), `internal/auth/auth_test.go` (Modify), `internal/httpapi/handlers_auth.go` (Modify)
*   **Type / Scope:** Go Auth Validation & Generic Opaque Token Helpers
*   **Proposed Changes:**
    *   Add `NormalizeEmail(raw string) (string, error)` in `internal/auth/password.go` (`strings.TrimSpace` + `strings.ToLower`, reject empty/`>254`/CR/LF, bare `net/mail.ParseAddress` with `addr.Name == ""` and `.` in domain).
    *   Rename `GenerateSessionToken` → `GenerateOpaqueToken` and `HashSessionToken` → `HashOpaqueToken` in `internal/auth/session.go` so the helpers reflect both session and email-token use; update the existing call sites in `internal/auth/session.go` (lines 24, 30, 34, 65, 98), `internal/auth/auth_test.go` (lines 389, 390, 419), and `internal/httpapi/handlers_auth.go` (line 111).
    *   Add email normalization unit tests in `internal/auth/auth_test.go`.

#### 4. `internal/store/store.go` (Modify), `internal/store/sqlite/migrations.go` (Modify), `internal/store/sqlite/users.go` (Modify), `internal/store/sqlite/registration.go` (Create), `internal/store/sqlite/migrations_test.go` (Modify), `internal/store/sqlite/sqlite_test.go` (Modify)
*   **Type / Scope:** Go Storage Interfaces, SQLite Migration v2 & Queries
*   **Proposed Changes:**
    *   In `internal/store/store.go`: add `StatusPending`, token purpose constants, `ErrEmailTaken`, `ErrPendingResent`, `ErrPendingResendThrottled`, optional `Email`/`EmailVerifiedAt` on `User`, and the `RegistrationStore` interface from Technical Plan §4.
    *   In `internal/store/sqlite/migrations.go`: append Migration `Version: 2`, `Name: "email_self_registration"` (including `idx_users_pending`) from Technical Plan §4.
    *   In `internal/store/sqlite/users.go`: scan nullable `email` and `email_verified_at` in `GetUserByUsername`, `GetUserByID`, and `ListUsers`.
    *   Create `internal/store/sqlite/registration.go` implementing `RegistrationStore` (expired-pending reclaim, matching unexpired-pending `allowResend func() bool` check preserving prior unused `verify_email` tokens and original `password_hash`, `apperr.Conflict("username_taken", ...)` vs. `store.ErrEmailTaken`, atomic consume invalidating remaining unused `verify_email` tokens, session revocation on reset, and `SweepPendingAndTokens`).
    *   Update `migrations_test.go` for migration v2 tables/indexes and secret-column check; add `sqlite_test.go` coverage for v1→v2 upgrade, pending reclaim/resend, conflict semantics, single-use/expired/wrong-purpose tokens, session revocation, and sweeping.

#### 5. `internal/httpapi/server.go` (Modify), `internal/httpapi/handlers_auth.go` (Modify), `internal/httpapi/handlers_registration.go` (Create), `internal/httpapi/handlers_bootstrap.go` (Modify), `internal/httpapi/httpapi_test.go` (Modify)
*   **Type / Scope:** Go HTTP API Routes, Segmented Argon2id Budget, Security Headers & Rate Limits
*   **Proposed Changes:**
    *   In `internal/httpapi/server.go`: wire `Registration`, `Mailer`, `RegistrationEnabled`, `PublicOrigin`, optional `UnauthHasher *auth.PasswordHasher` on `httpapi.Options` (defaulting inside `NewServer` when `nil` to `auth.NewPasswordHasherWithOptions(config.Argon2UnauthMaxConcurrent, config.Argon2AcquireTimeout, config.Argon2MemoryKiB, config.Argon2Time, config.Argon2Threads)`), and the new `auth.Limiter` instances (IP, per-recipient, and global outbound mail per Technical Plan §5); register the 4 new `/auth/*` routes; emit `Referrer-Policy: no-referrer` on HTML responses in `serveFSFile`.
    *   In `internal/httpapi/handlers_bootstrap.go`: add `RegistrationEnabled bool` to `bootstrapResponseDTO`.
    *   In `internal/httpapi/handlers_auth.go`: in `recheckLoginUser`, return `403 email_not_verified` for `StatusPending` strictly after constant-time password verification.
    *   Create `internal/httpapi/handlers_registration.go` implementing the 4 handlers per Technical Plan §5 (`404` when disabled, `Accept-Language` resolution using the first matching primary subtag `"es"` with fallback `"en"`, `logger.Alert("auth_rate_limit_hit", routeName, "auth rate limit exceeded", config.QuotaAlertCooldown, ...)` on `429` keyed by route name rather than IP, `DeletePendingUser` rollback + `503` on registration SMTP failure/saturation, `allowResend func() bool` callback whose result drives `CreatePendingLocalUser` to return `store.ErrPendingResent` vs. `store.ErrPendingResendThrottled` while preserving prior unused tokens and the original `password_hash`, no emails/tokens logged).
    *   Add HTTP tests in `internal/httpapi/httpapi_test.go` using an in-memory stub `mail.Sender` covering disabled `404`, register/verify/auto-login, `409` duplicate username vs. `202` duplicate email, matching unexpired `"pending"` resend (prior token still valid + original password kept) + per-recipient/global throttle, pending login `403`, SMTP failure/saturation rollback, reset by email/username + session revocation, bad/expired/wrong-purpose token `400`, rate-limit `429` + alert, and `Referrer-Policy: no-referrer`.

#### 6. `cmd/longmorse/serve.go` (Modify) & `cmd/longmorse/main_test.go` (Modify)
*   **Type / Scope:** Go Server Entrypoint & Maintenance Ticker
*   **Proposed Changes:**
    *   Keep all registration/SMTP config strictly env-var-only via `config.ApplyEnv` (no new CLI flags).
    *   Validate via `config.ValidateRegistrationConfig(cfg)` (`exitUsage` (exit code `2`) on error when enabled).
    *   Construct `*mail.SMTPSender` when enabled and pass `Registration`, `Mailer`, `RegistrationEnabled`, and `PublicOrigin` via `httpapi.Options` in `httpapi.NewServer`.
    *   Extend `runMaintenanceTick` to call `st.SweepPendingAndTokens(ctx, now, now.Add(-config.UsedTokenRetention))` and log warnings on error.
    *   Add startup validation tests in `cmd/longmorse/main_test.go`.

#### 7. `web/src/adapters/http_client.ts` (Modify), `web/src/core/locales/en.ts` (Modify), `web/src/core/locales/es.ts` (Modify), `web/src/ui/drawer_nav.ts` (Modify), `web/src/ui/app.ts` (Modify), `web/styles.css` (Modify)
*   **Type / Scope:** TypeScript PWA Client Core & Account/Sync UI
*   **Proposed Changes:**
    *   `web/src/adapters/http_client.ts`: add `registrationEnabled?: boolean` to `BootstrapPayload` and add the 4 auth client methods from Technical Plan §6 (using existing `this.request("POST", ...)` with `X-LongMorse-CSRF: 1`; email language comes from browser `Accept-Language`).
    *   `web/src/core/locales/en.ts` & `web/src/core/locales/es.ts`: add localized strings for **Create account**, **Forgot password**, **"Check your email"**, paste-token inputs, **Confirm email**, **Reset password**, `403 email_not_verified` resend guidance, signed-in account-switch notice, and invalid/expired-token guidance.
    *   `web/src/ui/drawer_nav.ts`: extend `NavDrawerState`/`NavDrawerCallbacks` and render accessible signed-out mode switching (**Sign in** / **Create account** / **Forgot password**), link-opened confirmation forms (taking precedence even when already signed in, with an account-switch notice for verification), `403 email_not_verified` guidance on **Sign in**, and paste-token forms (trimming whitespace and extracting `?verify=`/`?reset=` from pasted full URLs) using `createElement`/`textContent` only.
    *   `web/src/ui/app.ts`: extract shared `completeSignIn(principal)` used by `handleLogin` and `handleVerifyEmail`; capture `?verify=`/`?reset=` during `init()`, strip via `history.replaceState`, and open **Menu → Account & Sync**; wire callbacks with inline error/status feedback.
    *   `web/styles.css`: add `.auth-mode-tabs` / `.auth-status-msg` styles with `>= 44px` touch targets and WCAG 2 Level A/AA contrast.
    *   *(No changes required to `web/sw.js`.)*

#### 8. `web/test/adapters/http_client.test.ts` (Modify), `web/test/ui/drawer_nav.test.ts` (Modify), `web/test/ui/auth_registration.test.ts` (Create)
*   **Type / Scope:** TypeScript Offline Unit Tests
*   **Proposed Changes:**
    *   `web/test/adapters/http_client.test.ts`: verify CSRF header and request/response payloads for the 4 new methods.
    *   `web/test/ui/drawer_nav.test.ts`: verify UI hidden when `registrationEnabled` is false, rendered in `en`/`es` when true, `403 email_not_verified` resend guidance on **Sign in**, link-opened verify/reset view precedence when signed in, transitions to paste-token view on `202`, extracts token from raw string or full URL, and uses no `innerHTML`.
    *   `web/test/ui/auth_registration.test.ts`: verify `/?verify=<token>` strips the query string via `history.replaceState`, does not auto-POST on load, calls `POST /auth/verify-email`, signs the user in, and triggers post-auth sync bootstrap; verify `/?reset=<token>` strips the URL, submits new password, and transitions to **Sign in** without setting `principal`.

#### 9. `docs/self-hosting/deployment.md` (Modify) & `docs/user/guide.md` (Modify)
*   **Type / Scope:** Operator & User Documentation
*   **Proposed Changes:**
    *   `docs/self-hosting/deployment.md`:
        *   Add `LONGMORSE_REGISTRATION_ENABLED`, `LONGMORSE_PUBLIC_ORIGIN`, `LONGMORSE_SMTP_FROM`, `LONGMORSE_SMTP_HOST`, `LONGMORSE_SMTP_PORT`, `LONGMORSE_SMTP_USER`, and `LONGMORSE_SMTP_PASSWORD` to the **Configuration Flags & Environment Variables** table and note that registration stays disabled by default (requiring no SMTP setup when off).
        *   Add an **Open Self-Registration & SMTP Setup** section with step-by-step instructions covering: enabling `LONGMORSE_REGISTRATION_ENABLED=true`, setting `LONGMORSE_PUBLIC_ORIGIN` (no trailing `/` or path) and `LONGMORSE_SMTP_FROM`, configuring SMTP delivery (opportunistic STARTTLS on port `587`, implicit TLS on port `465`, and loopback relay on `localhost`), providing optional `LONGMORSE_SMTP_USER`/`LONGMORSE_SMTP_PASSWORD` via environment/env-file rather than CLI flags, startup validation behavior (`exitUsage` = `2` on missing/invalid settings), confirming registration endpoints and Account & Sync UI appear after restart, and rolling back cleanly by setting `LONGMORSE_REGISTRATION_ENABLED=false`.
    *   `docs/user/guide.md`: document creating an account (clicking the link or pasting the verification token) and recovering a forgotten password under **Account & Sync**.

### Verification Plan

*   **Compilation & Build:** `make build` (compiles TypeScript PWA, `docs/user/guide.md -> web/dist/help/en.json`, `longmorse-tck`, and `CGO_ENABLED=0` `longmorse`).
*   **Unit Tests:** `make test` (`go test -cover ./...`, `npm run typecheck`, `npm test` with `offline-guard.js` blocking real network calls).
*   **Static Analysis & Hygiene:** `make lint` (`gofmt -l`, `go vet ./...`, `golangci-lint run ./...` reporting `0 issues.`) and `make hygiene`.
*   **Test Coverage Targets (per [Engineering Standards](./engineering-standards.md)):**
    *   `>= 90%` line coverage on `internal/{apperr,auth,authz,config}` and `internal/mail`.
    *   `>= 80%` line coverage on `internal/{store,store/sqlite,httpapi,admin}`.
    *   `>= 95%` line coverage on `web/src/core/` (`npm run test:coverage`).
*   **Integration Verification:** `make test-integration` runs as a regression check alongside the new real SQLite v1 → v2 migration and `"pending"` cascade tests in `internal/store/sqlite/sqlite_test.go`.

--------------------------------------------------------------------------------

*Drafted with EGM*
