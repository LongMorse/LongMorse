# Plan: Open Public Self-Registration & Abuse Controls

*   **Status:** Proposed (Planned Before Open Registration; Deferred Past Initial Commits)
*   **Date:** 2026-12-11
*   **Related Design Doc:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md)
*   **Related Bootstrap Plan:** [Repository Bootstrap & Deployment Plan](./repo-bootstrap.md)

--------------------------------------------------------------------------------

## Purpose & Target Posture

Closed self-hosted deployments operate with admin-provisioned accounts (`longmorse admin user create`), whereas offering LongMorse publicly (for example, at `longmorse.net`) requires open self-registration before opening public signups. Before enabling open public registration, **Help & About** must also ship complete user-level documentation compiled from `docs/user/guide*.md` plus authorized plugin `GET /v1/help` docs per [In-App Help & Plugin Documentation](../designs/help-and-documentation.md). This plan keeps core interfaces compatible from the initial implementation while isolating open-registration workflows, SMTP delivery, and anti-abuse controls from initial code commits.

--------------------------------------------------------------------------------

## Critical User Journey: Unregistered Visitor Plays Public/Local Content and Self-Registers Later

*   **Given:** An instance enables anonymous access for a public plugin and sets `registration.enabled = true`.
*   **When:** An unregistered visitor tunes CW settings, listens to a public remote work, imports a local file, and later creates a new account via `POST /auth/register` (completing SMTP verification) or Google OAuth.
*   **Then:**
    *   The shared post-authentication sync bootstrap keeps local-origin works and threads on `origin: "local"` works strictly local-only on the device while uploading anonymous `synced_settings` and remote-work threads automatically into the newly created empty account.
    *   The newly self-registered account receives access only to plugins configured `"public"` or `"authenticated"` in `plugins.json` (`"admin-gated"` plugins continue returning `404` and stay omitted from `/api/me/bootstrap`).

--------------------------------------------------------------------------------

## 1. Opt-In Configuration & Registration Pathways

*   **Strictly opt-in:** Disabled by default for private self-hosters (`registration.enabled = false`). Enabled explicitly on public instances via static server configuration.
*   **Two verification pathways (no forced email capture under OAuth):**
    1.  **Local registration (`POST /auth/register`):** Accepts `username`, `password`, and `email`; sends a time-limited single-use verification link over SMTP before flipping `users.status` from `"pending"` to `"active"`.
    2.  **Third-party OAuth (for example, Google OAuth):** Provisions an `"active"` user via `auth_identities` (`(provider, subject)`) without requiring a separate email-capture form.

--------------------------------------------------------------------------------

## 2. SMTP Availability & Forgot-Password Recovery Separation

Because email verification requires working outbound SMTP on public open-registration instances, SMTP is available by construction whenever local open registration is enabled:
*   **Dedicated unauthenticated forgot-password recovery (`/auth/password-reset/*`):** Kept strictly separate from:
    *   `POST /auth/password` (authenticated user password change requiring current password), and
    *   Administrator password resets (`longmorse admin user reset-password` / `/admin/api/*`).
*   **Alerting reuse (`alerts.json`):** Optional `:ro` `alerts.json` (also planned before open registration) can add an `"email"` recipient list reusing the exact same outbound SMTP configuration without introducing a duplicate mail client.

--------------------------------------------------------------------------------

## 3. SQLite Schema Migration (Applied When Open Registration Lands)

No speculative email columns ship in the initial core schema. Enabling local open registration applies an additive migration:
*   Add nullable/unique `email TEXT` and `email_verified_at TEXT` columns to `users` (with a partial unique index `WHERE email IS NOT NULL`).
*   Create `email_verification_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, purpose TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT)` supporting both account verification and password-reset flows with hashed single-use tokens.
*   Allow `users.status = "pending"` prior to verification; reject logins and plugin access while `"pending"`.

--------------------------------------------------------------------------------

## 4. Security Threat Model, Anti-Abuse Limits & Default Plugin Tier

*   **Untrusted client stance:** `server core` always assumes a potentially compromised client and enforces quotas, payload caps, and rate limits exclusively on the server (never relying on `client core` limits).
*   **Strict rate limiting & alerting:** Enforce per-IP and per-account rate limits across `/auth/register`, `/auth/password-reset/*`, `/auth/login`, and `/api/sync/*`; emit edge-triggered `"alert": true` structured events (routed via optional `:ro` `alerts.json`) when sustained `429` spikes occur.
*   **Server resource quotas with 80% alerts:** Retain configurable server-side caps (such as default `1,000` active threads/user, `2,000` total-row cap, and `<=64 KB` `user_settings`), alerting operators once when an account crosses `80%` quota so genuine power users can be distinguished from abusive or buggy clients.
*   **Default restricted plugin tier:** Newly self-registered users only gain access to plugins configured `"public"` or `"authenticated"` in `plugins.json`. Plugins marked `"admin-gated"` remain strictly invisible (`404` on probe, omitted from `/api/me/bootstrap`) unless individually granted by an administrator.

--------------------------------------------------------------------------------

## 5. Release-Tag Service Worker Shell Versioning

Once general registration is open, any release that modifies PWA shell assets (`index.html`, `styles.css`, `manifest.webmanifest`, icons, or compiled `js/**`) must update `SHELL_CACHE` in `web/sw.js` to `longmorse-shell-<tag>` matching the release tag:
*   Because `sw.js` serves shell assets cache-first from `SHELL_CACHE`, changing `SHELL_CACHE` alters `sw.js` byte-for-byte so `registration.update()` (and **Reload App**) installs the updated Service Worker, pre-caches the new shell, and lets the `activate` handler delete superseded `longmorse-shell-*` caches while preserving `longmorse-workers`.
