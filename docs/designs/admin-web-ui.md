# LongMorse — Admin Web UI & HTTP Admin API

*   **Status:** Proposed (Companion Design — Adopt When Web Admin UI Is Needed)
*   **Date:** 2026-12-10
*   **Parent Design:** [LongMorse Technical Design Document](./longmorse.md)

--------------------------------------------------------------------------------

## Purpose

Core `server core` administration ships first through the shared `internal/admin.Service` CLI adapter (`podman exec longmorse-core longmorse admin ...`). Keeping the HTTP admin surface out of initial implementation shrinks frontend scope and verification initially while preserving one shared domain service interface (`internal/admin.Service`); enabling `/admin/` Web UI is planned before open registration so operators can respond easily to operational alerts.

--------------------------------------------------------------------------------

## 1. Single-Listener `/admin/` Surface (`:8080`)

When enabled, `server core` serves `/admin/` and `/admin/api/*` directly from its existing `:8080` listener (no separate container, no second `:8081` listener, and no config flag multiplying deployment entities):
*   **Routes:**
    *   `GET /admin/` — minimal, semantic, WCAG 2 Level A/AA Web UI (users, plugin grants, plugin status + `--refresh`, and `FlushCleanupOutbox` trigger).
    *   `/admin/api/*` — JSON endpoints mapped directly to `internal/admin.Service` operations (`ListUsers`, `CreateUser`, `DeleteUser`, `DisableUser`, `EnableUser`, `ResetPassword`, `AddGrant`, `RevokeGrant`, `ListGrants`, `ListPlugins`, `PluginStatus`, `ListCleanupOutbox`, `FlushCleanupOutbox`; `DeprovisionPlugin` is allow-listed as CLI-only per Section 2).
*   **Security Enforcement inside `server core`:**
    *   Reuse the existing authenticated session cookie (`HttpOnly; Secure; SameSite=Lax`), rejecting any non-`"admin"` role or anonymous request cleanly (`403 Forbidden` / `401 Unauthorized`).
    *   Enforce `Sec-Fetch-Site` / `Origin` checks paired with a required custom request header (`X-LongMorse-CSRF: 1`, avoiding stateful CSRF tokens) and admin route rate limiting on every mutating `/admin/api/*` call.
    *   Ensure `sw.js` excludes `/admin/*` from Service Worker caching and offline SPA fallback.

--------------------------------------------------------------------------------

## 2. Mandatory HTTP/CLI Parity & Explicit CLI-Only Exceptions

To prevent human contributors or AI agents from implementing an administrative feature in one surface and forgetting the other:
*   All administrative logic stays inside `internal/admin.Service` with typed JSON-serializable request/response structs.
*   Activate an automated unit test (`internal/admin`) verifying every operation exposed on `/admin/api/*` has a matching `longmorse admin ...` CLI subcommand and vice versa.
*   **Explicitly allow-listed CLI-only exception:** Destructive server-topology commands—specifically `longmorse admin plugin deprovision <plugin-id>`—remain intentionally omitted from `/admin/api/*` and `/admin/` Web UI and explicitly allow-listed in the parity test, because plugin deployment topology is managed on the host.

--------------------------------------------------------------------------------

## 3. Conditional UI Link (`client core`)

Inside `client core`'s `☰` navigation drawer:
*   Render the **Admin** link (navigating to `/admin/`) **only** when `GET /api/me/bootstrap` returns `principal.role === "admin"`.
*   Because LongMorse is open source, showing this link to signed-in admins leaks nothing secret; if an operator disables `/admin` in nginx with `403`, clicking the link cleanly hits the reverse-proxy `403`.

--------------------------------------------------------------------------------

## 4. Two-Location Reverse-Proxy Example (`nginx`)

Deployment documentation (`docs/self-hosting/deployment.md`) provides a two-location nginx snippet separating `/admin` policy from general traffic:

```nginx
# Separate admin location: restrict by IP range OR return 403 to disable remote HTTP admin.
# Use ^~ so regex asset rules (e.g. \.js$) never bypass the admin block, and omit trailing slash
# so exact /admin and nested /admin/... paths match consistently.
location ^~ /admin {
    # Option A: Allow only an admin VPN/LAN CIDR
    allow 10.8.0.0/24;
    deny all;

    # Option B (uncomment to disable remote HTTP admin completely while keeping podman exec CLI):
    # return 403;

    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

*Note:* `403 Forbidden` is preferred over `401` (which triggers browser login prompts) and `404` (unneeded in an open-source codebase where `/admin` routes are public knowledge).
