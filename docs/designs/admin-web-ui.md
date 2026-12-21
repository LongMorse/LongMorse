# LongMorse — Admin Web UI & HTTP Admin API

*   **Status:** Implemented (Target: Closed Beta)
*   **Date:** 2026-12-10
*   **Parent Design:** [LongMorse Initial Technical Design Document](./longmorse-initial-design.md)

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
*   Activate an automated parity check (`internal/admin`, `cmd/longmorse`, `internal/httpapi`) verifying every operation exposed on `/admin/api/*` has a matching `longmorse admin ...` CLI subcommand and vice versa.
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
# Use ^~ so regex asset rules (e.g. \.js$) never bypass the admin block, keep nginx
# `merge_slashes on` (default) so `//admin` normalizes to `/admin`, and omit trailing
# slash so exact `/admin` and nested `/admin/...` paths match consistently.
location ^~ /admin {
    # Option A: Allow only an admin VPN/LAN CIDR
    allow 10.8.0.0/24;
    deny all;

    # Option B (uncomment to disable remote HTTP admin completely while keeping podman exec CLI):
    # return 403;

    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
}

location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
}
```

*Note:* `403 Forbidden` is preferred over `401` (which triggers browser login prompts) and `404` (unneeded in an open-source codebase where `/admin` routes are public knowledge).

*`X-Forwarded-For` Spoofing Defense:*
*   **Proxy allowlists check the TCP peer IP:** Edge nginx `allow`/`deny` (without `ngx_http_realip_module`) and Caddy `remote_ip` ignore `X-Forwarded-For` completely; forging `X-Forwarded-For: 10.8.0.5` from a public IP still receives `403`. (Behind an upstream proxy/CDN using Caddy `client_ip` + `trusted_proxies` or nginx `set_real_ip_from`, only explicitly trusted proxy hops are unwrapped right-to-left.)
*   **Right-to-left parsing in `server core`:** Keeping `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` on **both** `location ^~ /admin` and `location /` appends `$remote_addr` on the right. Paired with `LONGMORSE_TRUSTED_PROXIES` scoped strictly to the reverse proxy's own IP/subnet (never client or VPN CIDRs such as `10.8.0.0/24`) and `ClientIP` joining all `X-Forwarded-For` header values (`r.Header.Values`) before scanning right-to-left, forged leftmost addresses cannot spoof audit log `"ip"` attribution or per-IP rate limits (and `/admin` authorization relies solely on session cookies and `role == "admin"`, never IP headers).
