# LongMorse Self-Hosting & Operations Guide

This guide covers deploying `longmorse` (`server core`), running rootless Podman cleanly from an external runtime directory (zero checkout pollution), attaching external server plugins, configuring reverse proxies, backing up and restoring SQLite, and operating the CLI.

## Architecture Summary

*   `longmorse-core` serves the embedded PWA shell, `/auth/*`, `/api/*`, and `/plugins/{id}/*` proxy routes on `:8080` behind a TLS-terminating reverse proxy.
*   Runtime state lives in a single WAL-mode SQLite database (`/data/longmorse.db` by default).
*   External server plugins run on an isolated `internal: true` network (zero published host ports) and are reachable only over HTTP endpoints matching `LONGMORSE_PLUGIN_URL_ALLOWLIST`.

---

## Option A: Container Deployment (Rootless Podman / Docker)

Build the image from your checkout once (and again when upgrading), then run everything from a **separate runtime directory** outside the repository so database files, subuid ownership changes, and config edits never touch git state.

1.  **Build the `longmorse-core` image from the repository root:**
    ```sh
    podman build -t localhost/longmorse-core:local -f deploy/Containerfile.core .
    ```
    *(Replace `podman` with `docker` if using Docker, or skip building and set `LONGMORSE_IMAGE=...` once a registry image is available.)*

2.  **Create a runtime directory outside the checkout and copy the starter files:**
    ```sh
    DEPLOY_DIR="../longmorse-deploy"   # or /srv/longmorse in production
    mkdir -p "$DEPLOY_DIR/data" "$DEPLOY_DIR/config"
    cp deploy/podman-compose.yml "$DEPLOY_DIR/podman-compose.yml"
    cp deploy/examples/plugins.json "$DEPLOY_DIR/config/plugins.json"
    cd "$DEPLOY_DIR"
    ```
    The starter [plugins.json](../../deploy/examples/plugins.json) declares `"plugins": []` so a fresh deployment starts cleanly and lets you test login, sync, local imports, and `admin plugin status --refresh` immediately before attaching external plugin containers.

3.  **Volume permissions & TLS vs. local HTTP dev cookies (`65532:65532`):**
    *   **Rootless Podman:** `podman-compose.yml` mounts `./data:/data:rw,U,Z` and `./config:/config:ro,Z`. `:U` automatically maps `./data` inside your runtime directory to UID/GID `65532:65532` (`USER 65532:65532` in `Containerfile.core`), and `:Z` sets SELinux labels cleanly.
    *   **Rootful Docker (or non-SELinux):** Change volume suffixes in `$DEPLOY_DIR/podman-compose.yml` to `:rw` / `:ro` and run `chown 65532:65532 "$DEPLOY_DIR/data"`.
    *   **Local testing without a TLS reverse proxy:** Session cookies carry the `Secure` attribute by default, so browsers will ignore login cookies on plain `http://127.0.0.1:8080`. When testing locally over HTTP only, uncomment `LONGMORSE_INSECURE_DEV_COOKIES: "true"` in `$DEPLOY_DIR/podman-compose.yml` (keep it commented/unset behind HTTPS).

4.  **Start the stack, verify health, and create an initial user:**
    ```sh
    podman compose up -d
    curl -fsS http://127.0.0.1:8080/healthz
    podman exec -it longmorse-core longmorse admin user create --username alice --role admin
    ```
    *(Enter a password of `12`–`128` characters at the hidden TTY prompt; use `podman exec -i` without `-t` when piping a single line from a script.)*

---

## Attaching External Plugins

When you are ready to run external server plugins alongside `longmorse-core`, every plugin container attaches **only** to `longmorse_internal` (`internal: true`, publishing zero host ports), and both `$DEPLOY_DIR/config/plugins.json` and `LONGMORSE_PLUGIN_URL_ALLOWLIST` must match the service names and ports in `$DEPLOY_DIR/podman-compose.yml`.

For example, running three plugin services (`plugin-sample`, `plugin-library`, `plugin-private`) on port `8081`:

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

*   Always terminate HTTPS at the reverse proxy (unless strictly testing on `http://localhost` / `http://127.0.0.1` with `LONGMORSE_INSECURE_DEV_COOKIES=true`).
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
# Use `-it` for the hidden TTY prompt, or `-i` when piping a single trimmed line on stdin:
podman exec -it longmorse-core longmorse admin user create --username alice --role user
podman exec longmorse-core longmorse admin user list
podman exec longmorse-core longmorse admin user disable alice
podman exec longmorse-core longmorse admin user enable alice
podman exec -it longmorse-core longmorse admin user reset-password alice
podman exec longmorse-core longmorse admin user delete alice --yes

podman exec longmorse-core longmorse admin grant add private-archive alice --note "Member access"
podman exec longmorse-core longmorse admin grant list --user alice
podman exec longmorse-core longmorse admin grant revoke private-archive alice
```

*   **Dependency-based `plugins.json` validation:** Commands requiring only SQLite (`admin user create|list|disable|enable|reset-password`, `admin grant list|revoke`, `admin cleanup list`) still operate during emergency lockouts even if `plugins.json` has a temporary syntax error. Commands that read plugin endpoints or definitions (`admin plugin *`, `admin grant add`, `admin user delete`, `admin cleanup flush`) validate `plugins.json` and fail fast before mutating SQLite.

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
*   **Login succeeds (`200`), but subsequent `/api/sync/*` calls return `401` over local HTTP:** Set `LONGMORSE_INSECURE_DEV_COOKIES: "true"` in `$DEPLOY_DIR/podman-compose.yml` while testing over plain `http://127.0.0.1:8080` without HTTPS.
*   **Clients report `410 stale_plugin_bundle`:** A plugin restarted with a new `/v1/client/*` SHA-256 hash. Clients automatically refresh `/api/me/bootstrap` and retry once; run `admin plugin status --refresh` if core's 60s manifest TTL has not yet expired.
*   **Logins return `503 auth_busy` with `Retry-After: 5`:** All 4 concurrent Argon2id verification slots are saturated (`>500 ms` wait). Ensure `LONGMORSE_TRUSTED_PROXIES` is accurate so per-IP rate limiting distributes cleanly.
