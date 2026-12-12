# LongMorse Local Development Deployment

This guide covers running LongMorse locally during development — either in a rootless Podman container or directly via Go + Node — without polluting your git checkout.

For HTTPS reverse-proxy setup, versioned image upgrades, bare-metal `systemd`, and backup/restore operations in production, see [Production Self-Hosting & Operations Guide](../self-hosting/deployment.md).

---

## Option 1: Local Rootless Podman Container

Run the container from a **separate runtime directory** outside the repository so SQLite files, `:U` subuid ownership mappings, and local config edits stay out of `git status`.

1.  **Build the local container image from the repository root:**
    ```sh
    podman build -t localhost/longmorse-core:local -f deploy/Containerfile.core .
    ```

2.  **Create an external runtime directory and copy the starter files:**
    ```sh
    DEPLOY_DIR="../longmorse-deploy"
    mkdir -p "$DEPLOY_DIR/data" "$DEPLOY_DIR/config"
    cp deploy/podman-compose.yml "$DEPLOY_DIR/podman-compose.yml"
    cp deploy/examples/plugins.json "$DEPLOY_DIR/config/plugins.json"
    cd "$DEPLOY_DIR"
    ```
    The starter [plugins.json](../../deploy/examples/plugins.json) declares `"plugins": []` so the stack starts immediately and lets you test authentication, offline sync, and local imports before running external plugin containers.

3.  **Enable local HTTP dev cookies:**
    Session cookies carry the `Secure` attribute by default, so browsers ignore login cookies over plain `http://127.0.0.1:8080`. Inside `$DEPLOY_DIR/podman-compose.yml`, uncomment:
    ```yaml
    LONGMORSE_INSECURE_DEV_COOKIES: "true"
    ```
    *(Never set this behind TLS or in production.)*

4.  **Start, verify health, and create a test admin user:**
    ```sh
    podman compose up -d
    curl -fsS http://127.0.0.1:8080/healthz
    podman exec -it longmorse-core longmorse admin user create --username alice --role admin
    ```
    Open `http://127.0.0.1:8080/` in your browser.

---

## Rebuilding & Restarting (`--force-recreate`)

Because local development builds reuse the mutable `:local` tag (`localhost/longmorse-core:local`) rather than bumping immutable version tags, `podman compose up -d` alone sees that container `longmorse-core` already exists with the same image name and leaves the old container running.

After making code or frontend changes:

1.  **Rebuild the `:local` image from the repository root:**
    ```sh
    podman build -t localhost/longmorse-core:local -f deploy/Containerfile.core .
    ```
2.  **Force Compose to recreate `longmorse-core` from the newly built image:**
    ```sh
    cd "$DEPLOY_DIR"
    podman compose up -d --force-recreate
    ```
    *(If your `podman compose` provider or local bridge network gets out of sync, run `podman compose down && podman compose up -d` instead; your SQLite database in `./data` is preserved.)*
3.  **Refresh the PWA in your browser:**
    Because `web/sw.js` serves shell assets cache-first from `longmorse-shell-v1` while pre-registration development keeps that cache version fixed without bumping tags, a single hard refresh (`Ctrl+Shift+R`) bypasses the Service Worker for that navigation only and does **not** overwrite `CacheStorage` (so a subsequent **Reload App** will return to the cached copy). While iterating on frontend UI/CSS locally, delete `longmorse-shell-v1` in DevTools (**Application → Cache Storage**), unregister the Service Worker, or enable **Application → Service Workers → Bypass for network**.

---

## Option 2: Direct Host Execution (Go + Node)

When iterating rapidly without building container images:

1.  **Build the frontend bundle (embedded into `cmd/longmorse` via `web/embed.go`):**
    ```sh
    npm run build
    ```
2.  **Run the Go server directly against a local scratch directory outside the repo:**
    ```sh
    mkdir -p ../longmorse-dev-data
    cp deploy/examples/plugins.json ../longmorse-dev-data/plugins.json
    go run ./cmd/longmorse \
      --listen 127.0.0.1:8080 \
      --db ../longmorse-dev-data/longmorse.db \
      --plugins ../longmorse-dev-data/plugins.json \
      --insecure-dev-cookies
    ```
3.  Create an admin user in another terminal (against the same `--db` and `--plugins` paths):
    ```sh
    go run ./cmd/longmorse admin user create \
      --db ../longmorse-dev-data/longmorse.db \
      --plugins ../longmorse-dev-data/plugins.json \
      --username alice \
      --role admin
    ```
