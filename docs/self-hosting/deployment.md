# LongMorse Production Self-Hosting & Operations Guide

This guide covers production deployment of `longmorse` (`server core`) using versioned container images or bare-metal `systemd`, attaching external server plugins, TLS reverse proxies, SQLite online backups/restores, and operational CLI tasks.

For local development, building `:local` test images without version tags, or running over plain `http://127.0.0.1:8080`, see [Local Development Deployment](../development/local-deployment.md).

## Architecture Summary

*   `longmorse-core` serves the embedded PWA shell, `/admin/*` Web UI & HTTP Admin API, `/auth/*`, `/api/*`, and `/plugins/{id}/*` proxy routes on `:8080` behind a TLS-terminating reverse proxy.
*   Runtime state lives in a single WAL-mode SQLite database (`/data/longmorse.db` by default).
*   External server plugins run on an isolated `internal: true` network (zero published host ports) and are reachable only over HTTP endpoints matching `LONGMORSE_PLUGIN_URL_ALLOWLIST`.

---

## Option A: Container Deployment (Rootless Podman / Docker)

Deploy from a dedicated runtime directory (for example `/srv/longmorse`) using explicit version tags (`LONGMORSE_IMAGE=...:vX.Y.Z`) so image upgrades are deterministic and database/config state stays outside any git checkout. *(If you are building `:local` repeatedly without changing tags, follow [Local Development Deployment](../development/local-deployment.md) and `--force-recreate`.)*

1.  **Prepare the runtime directory and starter files:**
    ```sh
    DEPLOY_DIR="/srv/longmorse"
    mkdir -p "$DEPLOY_DIR/data" "$DEPLOY_DIR/config"
    cp deploy/podman-compose.yml "$DEPLOY_DIR/podman-compose.yml"
    cp deploy/examples/plugins.json "$DEPLOY_DIR/config/plugins.json"
    cd "$DEPLOY_DIR"
    ```
    The starter [plugins.json](../../deploy/examples/plugins.json) and [podman-compose.yml](../../deploy/podman-compose.yml) wire the `text` sample and plain-text plugin (`http://longmorse-text:8081`); remove that plugin entry and service if you prefer running core with `"plugins": []`.

2.  **Pin versioned image tags (pull from `ghcr.io` or build locally with explicit version tags):**
    Set `LONGMORSE_IMAGE` and `LONGMORSE_TEXT_IMAGE` (for example in `$DEPLOY_DIR/.env` or directly in `$DEPLOY_DIR/podman-compose.yml`):
    ```sh
    # Published images built from version tags (`v*`) on GitHub Container Registry:
    export LONGMORSE_IMAGE="ghcr.io/longmorse/longmorse:v1.0.0"
    export LONGMORSE_TEXT_IMAGE="ghcr.io/longmorse/longmorse-text:v1.0.0"

    # Other official plugin images (when attached in plugins.json and podman-compose.yml):
    # ghcr.io/longmorse/longmorse-epub:v1.0.0

    # Or, when building your own release images from checkouts:
    # podman build --build-arg LONGMORSE_VERSION=v1.0.0 -t localhost/longmorse-core:v1.0.0 -f deploy/Containerfile.core .
    # podman build -t localhost/longmorse-text:v1.0.0 -f ../LongMorse-Text/Containerfile ../LongMorse-Text
    ```
    If a `ghcr.io` package is private, authenticate once before pulling (`podman login ghcr.io` or `docker login ghcr.io` with a token having `read:packages`).

3.  **Verify volume permissions & proxy settings (`65532:65532`):**
    *   **Rootless Podman:** `podman-compose.yml` mounts `./data:/data:rw,U,Z` and `./config:/config:ro,Z`. `:U` automatically maps `./data` inside your runtime directory to UID/GID `65532:65532` (`USER 65532:65532` in `Containerfile.core`), and `:Z` sets SELinux labels cleanly.
    *   **Rootful Docker (or non-SELinux):** Change volume suffixes in `$DEPLOY_DIR/podman-compose.yml` to `:rw` / `:ro` and run `chown 65532:65532 "$DEPLOY_DIR/data"`.
    *   **HTTPS reverse proxy:** Keep `LONGMORSE_INSECURE_DEV_COOKIES` unset so session cookies always require HTTPS, and set `LONGMORSE_TRUSTED_PROXIES` to match your proxy's IP/CIDR.

4.  **Start the stack, verify health, and create an initial admin user:**
    ```sh
    podman compose up -d
    curl -fsS http://127.0.0.1:8080/healthz
    podman exec -it longmorse-core longmorse admin user create --username alice --role admin
    ```
    *(Enter a password of `12`–`128` characters at the hidden TTY prompt; use `podman exec -i` without `-t` when piping a single line from a script.)*

5.  **Upgrading to a new release:**
    Update `LONGMORSE_IMAGE` (and any plugin image tags, or `image:` fields in `podman-compose.yml`) to the new version tag, then run `podman compose pull && podman compose up -d` (or just `podman compose up -d` for locally built images) so Compose rolls the updated containers.

---

## Attaching External Plugins

When you are ready to run external server plugins alongside `longmorse-core`, every plugin container attaches **only** to `longmorse_internal` (`internal: true`, publishing zero host ports), and both `$DEPLOY_DIR/config/plugins.json` and `LONGMORSE_PLUGIN_URL_ALLOWLIST` must match the service names and ports in `$DEPLOY_DIR/podman-compose.yml`.

For example, running three plugin services (`plugin-sample`, `plugin-library`, `plugin-private`) on port `8081` *(official published images are `ghcr.io/longmorse/longmorse-text:vX.Y.Z`, `ghcr.io/longmorse/longmorse-epub:vX.Y.Z`, and locally built `localhost/...` images work identically)*:

**`$DEPLOY_DIR/config/plugins.json`:**
```json
{
  "schemaVersion": 1,
  "plugins": [
    {
      "id": "sample-reader",
      "endpoint": "http://plugin-sample:8081",
      "visibility": "public",
      "enabled": true
    },
    {
      "id": "public-library",
      "endpoint": "http://plugin-library:8081",
      "visibility": "authenticated",
      "enabled": true
    },
    {
      "id": "private-archive",
      "endpoint": "http://plugin-private:8081",
      "visibility": "admin-gated",
      "enabled": true
    }
  ]
}
```

**Matching additions in `$DEPLOY_DIR/podman-compose.yml`:**
```yaml
services:
  longmorse-core:
    environment:
      LONGMORSE_PLUGIN_URL_ALLOWLIST: "http://plugin-*:8081"

  plugin-sample:
    image: ghcr.io/example/longmorse-plugin-sample:latest
    restart: unless-stopped
    networks:
      - longmorse_internal

  plugin-library:
    image: ghcr.io/example/longmorse-plugin-library:latest
    restart: unless-stopped
    networks:
      - longmorse_internal

  plugin-private:
    image: ghcr.io/example/longmorse-plugin-private:latest
    restart: unless-stopped
    networks:
      - longmorse_internal
```

Apply and verify:
```sh
cd "$DEPLOY_DIR"
podman compose up -d
podman exec longmorse-core longmorse admin plugin status --refresh
```

---

## Option B: Bare-Metal Linux (`systemd`)

The repository provides [longmorse.service](../../deploy/systemd/longmorse.service).

1.  **Create a dedicated non-root user and directories:**
    ```sh
    sudo useradd --system --home-dir /var/lib/longmorse --shell /usr/sbin/nologin longmorse
    sudo install -d -o longmorse -g longmorse /var/lib/longmorse /etc/longmorse
    sudo install -m 0755 longmorse /usr/local/bin/longmorse
    ```
2.  **Configure environment & `plugins.json`:**
    Copy `deploy/examples/plugins.json` to `/etc/longmorse/plugins.json` (add plugins later as needed) and create `/etc/longmorse/longmorse.env` with `LONGMORSE_PLUGIN_URL_ALLOWLIST=...` and `LONGMORSE_TRUSTED_PROXIES=127.0.0.1/32`.
3.  **Install and enable the unit:**
    ```sh
    sudo cp deploy/systemd/longmorse.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now longmorse
    ```
4.  Never run `longmorse` as `root`; run administrative commands via `sudo -u longmorse longmorse admin ...`.

---

## Reverse Proxy Configuration

Templates are provided at [nginx.conf](../../deploy/reverse-proxy/nginx.conf) and [Caddyfile](../../deploy/reverse-proxy/Caddyfile).

*   Terminate HTTPS at the reverse proxy (for local HTTP development without TLS, see [Local Development Deployment](../development/local-deployment.md)).
*   Set `client_max_body_size` >= `52m` in nginx so streamed 50 MB plugin archives succeed.
*   Preserve `Host $http_host` (so non-443 ports keep exact `Origin` matching on admin CSRF checks), `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`, and `proxy_read_timeout 60s`.
*   **Hardening `/admin` at the reverse proxy:** Both templates include commented examples to either allow only an admin VPN/LAN CIDR (`10.8.0.0/24`) or fail-close with `403` (keeping `podman exec` CLI administration active). Keep nginx `merge_slashes on` (default) enabled and `location ^~ /admin` without a trailing slash so `//admin` or regex asset rules cannot bypass the block. On Caddy (`>= v2.11.1`), use multiline matcher blocks with `remote_ip` (or `client_ip` + `trusted_proxies` when behind an upstream proxy/CDN).
*   **`X-Forwarded-For` spoofing protection:** Keep `LONGMORSE_TRUSTED_PROXIES` scoped strictly to the reverse proxy's own IP/subnet (never client or VPN CIDRs such as `10.8.0.0/24`). Edge allowlists (`allow`/`deny` without `ngx_http_realip_module`, Caddy `remote_ip`) inspect the TCP peer IP, and `server core` parses `X-Forwarded-For` right-to-left across all header values so forged leftmost addresses cannot spoof audit log `"ip"` attribution or per-IP rate limits (`/admin` authorization relies strictly on authenticated session cookies and `role == "admin"`, never IP headers).
*   **Important — Do NOT set a proxy-wide `Content-Security-Policy` header:** `server core` sets a strict shell CSP (`script-src 'self'`) on main HTML pages while serving `/plugins/{id}/client/{hash}/*` Web Workers with `'wasm-unsafe-eval'` and `connect-src 'none'`. An outer proxy CSP header would intersect and break Worker parsing/WASM execution.

---

## Configuration Flags & Environment Variables

| CLI Flag | Env Variable | Default | Notes |
| :--- | :--- | :--- | :--- |
| `--listen` | `LONGMORSE_LISTEN_ADDR` | `:8080` | Bind address |
| `--db` | `LONGMORSE_DB_PATH` | `/data/longmorse.db` | SQLite WAL file path |
| `--plugins` | `LONGMORSE_PLUGINS_FILE` | `/config/plugins.json` | Static plugin list (`schemaVersion: 1`) |
| `--plugin-url-allowlist` | `LONGMORSE_PLUGIN_URL_ALLOWLIST` | *(required if plugins > 0)* | Comma-separated `http://<host-glob>:<port-or-glob>` |
| `--pidfile` | `LONGMORSE_PIDFILE` | `""` | PID file for bare-metal `SIGHUP` reloads |
| `--trusted-proxies` | `LONGMORSE_TRUSTED_PROXIES` | `""` | Trusted reverse-proxy CIDRs |
| `--insecure-dev-cookies` | `LONGMORSE_INSECURE_DEV_COOKIES` | `false` | Local HTTP development only |
| `--max-active-threads` | `LONGMORSE_MAX_ACTIVE_THREADS` | `1000` | Active thread cap per user |
| *(env only)* | `LONGMORSE_REGISTRATION_ENABLED` | `false` | Enables email-validated self-registration and password recovery |
| *(env only)* | `LONGMORSE_PUBLIC_ORIGIN` | `""` | Public `http://` or `https://` origin (optional port, no path or trailing `/`); required when registration is enabled |
| *(env only)* | `LONGMORSE_SMTP_FROM` | `""` | Sender RFC 5322 email address; required when registration is enabled |
| *(env only)* | `LONGMORSE_SMTP_HOST` | `localhost` | Outbound SMTP hostname or IP |
| *(env only)* | `LONGMORSE_SMTP_PORT` | `587` | Outbound SMTP port (`1..65535`; `465` uses implicit TLS) |
| *(env only)* | `LONGMORSE_SMTP_USER` | `""` | Optional SMTP auth username (must be paired with password) |
| *(env only)* | `LONGMORSE_SMTP_PASSWORD` | `""` | Optional SMTP auth password (redacted in logs; env-only, never a CLI flag) |

When `LONGMORSE_REGISTRATION_ENABLED=false` (the default), no SMTP or public-origin configuration is required, `/auth/register`, `/auth/verify-email`, and `/auth/password-reset/*` return `404`, and the client hides registration and password-recovery controls.

---

## Open Self-Registration & SMTP Setup

All registration and SMTP settings are **environment-variable only** (keeping `LONGMORSE_SMTP_PASSWORD` out of process listings such as `ps` and `/proc/<pid>/cmdline`). Put them in your container env-file or `systemd` `EnvironmentFile=` rather than passing secrets on the command line.

1. **Enable registration and set required identity values:**
   ```sh
   LONGMORSE_REGISTRATION_ENABLED=true
   LONGMORSE_PUBLIC_ORIGIN=https://longmorse.example.com
   LONGMORSE_SMTP_FROM="LongMorse <noreply@longmorse.example.com>"
   ```
   `LONGMORSE_PUBLIC_ORIGIN` must use `http://` or `https://`, may include an optional port (e.g., `http://localhost:8080`), and must not include a path, query string, fragment, or trailing `/`.

2. **Configure outbound SMTP delivery** (pick the mode matching your relay):
   * **Submission with opportunistic STARTTLS (port `587`, default):** Attempts `STARTTLS` and aborts if an advertised TLS handshake fails. `smtp.PlainAuth` is only used after TLS succeeds or on loopback hosts.
     ```sh
     LONGMORSE_SMTP_HOST=smtp.example.com
     LONGMORSE_SMTP_PORT=587
     LONGMORSE_SMTP_USER=your-smtp-user
     LONGMORSE_SMTP_PASSWORD=your-smtp-password
     ```
   * **Implicit TLS (port `465`):** Connects directly with TLS before the SMTP greeting.
     ```sh
     LONGMORSE_SMTP_HOST=smtp.example.com
     LONGMORSE_SMTP_PORT=465
     LONGMORSE_SMTP_USER=your-smtp-user
     LONGMORSE_SMTP_PASSWORD=your-smtp-password
     ```
   * **Local loopback relay (`localhost`):** Proceeds without TLS if `STARTTLS` is not advertised (credentials optional).
     ```sh
     LONGMORSE_SMTP_HOST=localhost
     LONGMORSE_SMTP_PORT=25
     ```

3. **Restart and verify:**
   * On startup with `LONGMORSE_REGISTRATION_ENABLED=true`, `longmorse serve` fails fast with exit code `2` (`exitUsage`) if `LONGMORSE_PUBLIC_ORIGIN` or `LONGMORSE_SMTP_FROM` is missing/invalid, or if only one of `LONGMORSE_SMTP_USER` / `LONGMORSE_SMTP_PASSWORD` is set.
   * After restart, verify `GET /api/me/bootstrap` includes `"registrationEnabled": true` and **Menu → Account & Sync** shows **Create account** and **Forgot password**.

4. **Rollback:**
   * To disable self-registration at any time, set `LONGMORSE_REGISTRATION_ENABLED=false` and restart `longmorse serve`. Existing verified users continue signing in normally.

---

## Admin Web UI (`/admin/`)

Signed-in `"admin"` accounts see an **Admin** link at the bottom of the `☰` navigation drawer opening `/admin/` on `:8080`, authenticated via the existing `longmorse_session` cookie (non-admin and anonymous requests receive `403`/`401`):

*   **Users:** List, create, disable/enable, reset passwords, and delete users. Disabling or deleting your own active admin account is blocked over HTTP (`409 cannot_modify_self`) to prevent remote self-lockout; use `longmorse admin user ...` via `podman exec` for emergency recovery.
*   **Plugin Grants:** Filter existing grants (`All plugins` or by plugin ID/username) and add/revoke grants for `admin-gated` plugins with username substring search.
*   **Plugins & Status:** View configured plugins and live health probes, or reload `plugins.json` in-process and re-probe (`Refresh & Reload plugins.json`). Removing database grants/cleanup rows for retired plugins (`longmorse admin plugin deprovision <plugin-id>`) remains CLI-only on the host.
*   **Cleanup Outbox:** Inspect queued deletion jobs and flush due cleanup jobs immediately.

---

## Operational CLI Reference

### Users & Grants
```sh
# Use `-it` for the hidden TTY prompt, or `-i` when piping a single trimmed line on stdin:
podman exec -it longmorse-core longmorse admin user create --username alice --role user [--email alice@example.com]
podman exec longmorse-core longmorse admin user list
podman exec longmorse-core longmorse admin user disable alice
podman exec longmorse-core longmorse admin user enable alice
podman exec -it longmorse-core longmorse admin user reset-password alice
podman exec longmorse-core longmorse admin user set-email alice alice@example.com
podman exec longmorse-core longmorse admin user delete alice --yes

podman exec longmorse-core longmorse admin grant add private-archive alice --note "Member access"
podman exec longmorse-core longmorse admin grant list --user alice
podman exec longmorse-core longmorse admin grant revoke private-archive alice
```

*   **Dependency-based `plugins.json` validation:** Commands requiring only SQLite (`admin user create|list|disable|enable|reset-password|set-email`, `admin grant list|revoke`, `admin cleanup list`) still operate during emergency lockouts even if `plugins.json` has a temporary syntax error. Commands that read plugin endpoints or definitions (`admin plugin *`, `admin grant add`, `admin user delete`, `admin cleanup flush`) validate `plugins.json` and fail fast before mutating SQLite.

### Plugin Reloads, Upgrades & Deprovisioning
```sh
# Rolling plugin update inside $DEPLOY_DIR:
podman compose up -d
podman exec longmorse-core longmorse admin plugin status --refresh
```
`--refresh` validates `plugins.json` first (exiting non-zero without signaling on error), sends `SIGHUP` after verifying `/proc/<pid>/comm == longmorse`, re-probes enabled plugins, and exits `1` if any enabled plugin is unavailable or incompatible.

To remove database grants and cleanup rows for a retired plugin after removing or disabling it in `config/plugins.json`:
```sh
podman exec longmorse-core longmorse admin plugin list
podman exec longmorse-core longmorse admin plugin deprovision retired-plugin --yes
```

To inspect or retry queued upstream user-cleanup deletions:
```sh
podman exec longmorse-core longmorse admin cleanup list
podman exec longmorse-core longmorse admin cleanup flush
```

---

## SQLite Online Backup & Stopped Restore Runbook

Run all container backup and restore steps from inside your runtime directory (`$DEPLOY_DIR`):

### Online Backup (`VACUUM INTO`)
`longmorse db backup` creates a self-contained, WAL-free snapshot using a unique per-run `.longmorse-backup-*.tmp` file (sweeping stale temp files older than `24h`). Ensure `~2x` the current DB size is available in `/data` during the snapshot.

```sh
cd "$DEPLOY_DIR"

# Path mode (atomic rename inside container volume):
mkdir -p ./data/backups
podman exec longmorse-core longmorse db backup /data/backups/snap.db

# Stdout streaming mode to host:
podman exec longmorse-core longmorse db backup > snap.db

# Optional plain-text SQL export on host (requires host sqlite3):
sqlite3 snap.db .dump > backup.sql

# Also archive your static plugins.json alongside the DB snapshot:
cp ./config/plugins.json plugins.json.bak
```

### Restore While Stopped
1.  **Stop `longmorse-core`:**
    ```sh
    cd "$DEPLOY_DIR" && podman compose stop longmorse-core
    ```
    *(Or `sudo systemctl stop longmorse` on bare metal.)*
2.  **Remove stale WAL/SHM sidecar files and restore:**
    ```sh
    cp ./data/longmorse.db ./data/longmorse.db.pre-restore
    rm -f ./data/longmorse.db ./data/longmorse.db-wal ./data/longmorse.db-shm
    # From binary snapshot:
    cp snap.db ./data/longmorse.db
    # Or from plain-text SQL dump:
    # sqlite3 ./data/longmorse.db < backup.sql
    ```
3.  **Verify permissions** (`:U,Z` handles container UID mapping automatically on start under rootless Podman; run `chown 65532:65532 ./data/longmorse.db` under rootful Docker, or `longmorse:longmorse` on bare metal) and start `longmorse-core`.

---

## Common Troubleshooting

*   **Startup fails with allowlist error:** Ensure `LONGMORSE_PLUGIN_URL_ALLOWLIST` covers every configured plugin `endpoint` in `config/plugins.json` using `http://<host-glob>:<port-or-glob>`.
*   **Login succeeds (`200`), but subsequent `/api/sync/*` calls return `401`:** Session cookies carry `Secure` and require HTTPS from the reverse proxy (including `X-Forwarded-Proto: https`). For plain HTTP local testing, see [Local Development Deployment](../development/local-deployment.md).
*   **Clients report `410 stale_plugin_bundle`:** A plugin restarted with a new `/v1/client/*` SHA-256 hash. Clients automatically refresh `/api/me/bootstrap` and retry once; run `admin plugin status --refresh` if core's 60s manifest TTL has not yet expired.
*   **Logins return `503 auth_busy` with `Retry-After: 5`:** All 4 concurrent Argon2id verification slots are saturated (`>500 ms` wait). Ensure `LONGMORSE_TRUSTED_PROXIES` is accurate so per-IP rate limiting distributes cleanly.
