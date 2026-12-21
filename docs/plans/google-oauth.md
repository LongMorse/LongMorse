# Plan: Google OAuth2 / OIDC Sign-In

*   **Status:** Proposed (Deferred; Separate from Email-Validated Open Self-Registration)
*   **Date:** 2026-12-21
*   **Related Design Doc:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md)
*   **Related Plans:** [Open Public Self-Registration & Abuse Controls](./open-self-registration.md)

--------------------------------------------------------------------------------

## Purpose

Track optional Google OAuth2/OIDC sign-in separately from email-validated open self-registration (`docs/plans/open-self-registration.md`). Only email-validated local accounts are required for open self-registration.

--------------------------------------------------------------------------------

## Critical User Journey: Unregistered Visitor Plays Public/Local Content and Signs In via Google OAuth

*   **Given:** An instance enables anonymous access for a public plugin and configures Google OAuth2/OIDC.
*   **When:** An unregistered visitor tunes CW settings, listens to a public remote work, imports a local file, and later signs in via Google OAuth (`/oauth/google/*`).
*   **Then:**
    *   The shared post-authentication sync bootstrap keeps local-origin works and threads on `origin: "local"` works strictly local-only on the device while uploading anonymous `synced_settings` and remote-work threads automatically into the newly created empty account.
    *   The newly provisioned account receives access only to plugins configured `"public"` or `"authenticated"` in `plugins.json` (`"admin-gated"` plugins continue returning `404` and stay omitted from `/api/me/bootstrap`).

--------------------------------------------------------------------------------

## 1. Account Provisioning & Storage

*   **No forced email capture:** Google OAuth provisions an `"active"` user via `auth_identities` (`(provider, subject)`) without requiring a separate email-capture form.
*   **Schema reuse (zero migration):** Uses the existing `auth_identities (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, provider TEXT NOT NULL, subject TEXT NOT NULL, password_hash TEXT, created_at TEXT NOT NULL, UNIQUE(provider, subject))` table.
*   **Token verification:** OIDC ID token signature, issuer, audience, nonce, and `email_verified` claims are verified in memory at login; only the immutable `(provider, subject)` pair is persisted.

--------------------------------------------------------------------------------

## 2. Routes & Access Tier

*   **Routes:** `/oauth/google/*` under `/auth/*` / top-level listener.
*   **Default restricted plugin tier:** Newly provisioned users only gain access to plugins configured `"public"` or `"authenticated"` in `plugins.json`. Plugins marked `"admin-gated"` remain strictly invisible (`404` on probe, omitted from `/api/me/bootstrap`) unless individually granted by an administrator.
