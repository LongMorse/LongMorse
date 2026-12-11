# LongMorse Self-Hosting & Operations Guide

This guide covers deploying `longmorse` (`server core`), attaching external server plugins, configuring reverse proxies, backing up and restoring SQLite, and operating the CLI.

## Architecture Summary

*   `longmorse-core` serves the embedded PWA shell, `/auth/*`, `/api/*`, and `/plugins/{id}/*` proxy routes on `:8080` behind a TLS-terminating reverse proxy.
*   Runtime state lives in a single WAL-mode SQLite database (`/data/longmorse.db` by default).
*   External server plugins run on an isolated `internal: true` network (zero published host ports) and are reachable only over HTTP endpoints matching `LONGMORSE_PLUGIN_URL_ALLOWLIST`.

---

## Option A: Container Deployment (`podman-compose` / Docker)

The repository provides [Containerfile.core](../../deploy/Containerfile.core) and [podman-compose.yml](../../deploy/podman-compose.yml).

1.  **Prepare directories and static `plugins.json`:**
    ```sh
    mkdir -p deploy/data deploy/config
    cp deploy/examples/plugins.json deploy/config/plugins.json
    ```
2.  **Volume ownership (`65532:65532`):**
    *   **Rootless Podman:** `deploy/podman-compose.yml` mounts `./data:/data:rw,U`. The `:U` option automatically remaps container UID/GID `65532:65532` (matching `USER 65532:65532` inside `FROM scratch`). Alternatively run `podman unshare chown 65532:65532 deploy/data`.
    *   **Rootful Docker:** Remove `,U` from the volume flag and run `chown 65532:65532 deploy/data`.
3.  **Configure plugin allowlist and trusted proxies:**
    *   `LONGMORSE_PLUGIN_URL_ALLOWLIST` is **required** whenever `plugins.json` declares one or more plugins (e.g., `http://plugin-*:8081` or `http://127.0.0.1:9001`).
    *   Set `LONGMORSE_TRUSTED_PROXIES` to the CIDR(s) of your TLS reverse proxy so per-IP login rate limits inspect `X-Forwarded-For` safely.
4.  **Start the stack:**
    ```sh
    cd deploy && podman compose up -d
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
    Place `/etc/longmorse/plugins.json` and `/etc/longmorse/longmorse.env` (containing `LONGMORSE_PLUGIN_URL_ALLOWLIST=...` and `LONGMORSE_TRUSTED_PROXIES=127.0.0.1/32`).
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

*   Always terminate HTTPS at the reverse proxy (unless strictly testing on `http://localhost` with `--insecure-dev-cookies`).
*   Set `client_max_body_size` >= `52m` in nginx so streamed 50 MB plugin archives succeed.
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

---

## Operational CLI Reference

### Users & Grants
```sh
# Passwords are read interactively (no-echo TTY) or via a single trimmed line on stdin:
podman exec -i longmorse-core longmorse admin user create --username alice --role user
podman exec longmorse-core longmorse admin user list
podman exec longmorse-core longmorse admin user disable alice
podman exec longmorse-core longmorse admin user enable alice
podman exec -i longmorse-core longmorse admin user reset-password alice
podman exec longmorse-core longmorse admin user delete alice --yes

podman exec longmorse-core longmorse admin grant add private-archive alice --note "Member access"
podman exec longmorse-core longmorse admin grant list --user alice
podman exec longmorse-core longmorse admin grant revoke private-archive alice
```

*   **Dependency-based `plugins.json` validation:** Commands requiring only SQLite (`admin user create|list|disable|enable|reset-password`, `admin grant list|revoke`, `admin cleanup list`) still operate during emergency lockouts even if `plugins.json` has a temporary syntax error. Commands that read plugin endpoints or definitions (`admin plugin *`, `admin grant add`, `admin user delete`, `admin cleanup flush`) validate `plugins.json` and fail fast before mutating SQLite.

### Plugin Reloads, Upgrades & Deprovisioning
```sh
# Rolling plugin update: update plugins.json if needed, then refresh core cleanly:
podman compose up -d
podman exec longmorse-core longmorse admin plugin status --refresh
```
`--refresh` validates `plugins.json` first (exiting non-zero without signaling on error), sends `SIGHUP` after verifying `/proc/<pid>/comm == longmorse`, re-probes enabled plugins, and exits `1` if any enabled plugin is unavailable or incompatible.

To remove database grants and cleanup rows for a retired plugin after removing or disabling it in `plugins.json`:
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

### Online Backup (`VACUUM INTO`)
`longmorse db backup` creates a self-contained, WAL-free snapshot using a unique per-run `.longmorse-backup-*.tmp` file (sweeping stale temp files older than `24h`). Ensure `~2x` the current DB size is available in `/data` during the snapshot.

```sh
# Path mode (atomic rename inside container volume):
podman exec longmorse-core longmorse db backup /data/backups/snap.db

# Stdout streaming mode to host:
podman exec longmorse-core longmorse db backup > snap.db

# Optional plain-text SQL export on host (requires host sqlite3):
sqlite3 snap.db .dump > backup.sql

# Also archive your static plugins.json alongside the DB snapshot:
cp deploy/config/plugins.json plugins.json.bak
```

### Restore While Stopped
1.  **Stop `longmorse-core`:**
    ```sh
    cd deploy && podman compose stop longmorse-core
    ```
    *(Or `sudo systemctl stop longmorse` on bare metal.)*
2.  **Remove stale WAL/SHM sidecar files and restore:**
    ```sh
    cp deploy/data/longmorse.db deploy/data/longmorse.db.pre-restore
    rm -f deploy/data/longmorse.db deploy/data/longmorse.db-wal deploy/data/longmorse.db-shm
    # From binary snapshot:
    cp snap.db deploy/data/longmorse.db
    # Or from plain-text SQL dump:
    # sqlite3 deploy/data/longmorse.db < backup.sql
    ```
3.  **Verify permissions** (`65532:65532` under rootful Docker, `:U` / `podman unshare chown 65532:65532` under rootless Podman, or `longmorse:longmorse` on bare metal) and start `longmorse-core`.

---

## Common Troubleshooting

*   **Startup fails with allowlist error:** Ensure `LONGMORSE_PLUGIN_URL_ALLOWLIST` covers every enabled or configured plugin `endpoint` in `plugins.json` using `http://<host-glob>:<port-or-glob>`.
*   **Clients report `410 stale_plugin_bundle`:** A plugin restarted with a new `/v1/client/*` SHA-256 hash. Clients automatically refresh `/api/me/bootstrap` and retry once; run `admin plugin status --refresh` if core's 60s manifest TTL has not yet expired.
*   **Logins return `503 auth_busy` with `Retry-After: 5`:** All 4 concurrent Argon2id verification slots are saturated (`>500 ms` wait). Ensure `LONGMORSE_TRUSTED_PROXIES` is accurate so per-IP rate limiting distributes cleanly.
