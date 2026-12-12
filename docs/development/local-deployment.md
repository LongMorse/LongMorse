# LongMorse Local Development Deployment

This guide covers running LongMorse locally during development — either in a rootless Podman container or directly via Go + Node — without polluting your git checkout.

For HTTPS reverse-proxy setup, versioned image upgrades, bare-metal `systemd`, and backup/restore operations in production, see [Production Self-Hosting & Operations Guide](../self-hosting/deployment.md).

---

## Option 1: Local Rootless Podman Container

Run the container from a **separate runtime directory** outside the repository so SQLite files, `:U` subuid ownership mappings, and local config edits stay out of `git status`.

1.  **Build the local `longmorse-core` and `longmorse-text` container images:**
    From the `LongMorse` repository root (assuming `LongMorse-Text` is checked out alongside `LongMorse`):
    ```sh
    podman build -t localhost/longmorse-core:local -f deploy/Containerfile.core .
    make -C ../LongMorse-Text container
    ```

2.  **Create an external runtime directory and copy the starter files:**
    [podman-compose.yml](../../deploy/podman-compose.yml) and [plugins.json](../../deploy/examples/plugins.json) already wire `longmorse-text` on `longmorse_internal` with `LONGMORSE_PLUGIN_URL_ALLOWLIST` configured:
    ```sh
    DEPLOY_DIR="../longmorse-deploy"
    mkdir -p "$DEPLOY_DIR/data" "$DEPLOY_DIR/config"
    cp deploy/podman-compose.yml "$DEPLOY_DIR/podman-compose.yml"
    cp deploy/examples/plugins.json "$DEPLOY_DIR/config/plugins.json"
    cd "$DEPLOY_DIR"
    ```

3.  **Enable local HTTP dev cookies:**
    Session cookies carry the `Secure` attribute by default, so browsers ignore login cookies over plain `http://127.0.0.1:8080`. Inside `$DEPLOY_DIR/podman-compose.yml`, uncomment:
    ```yaml
    LONGMORSE_INSECURE_DEV_COOKIES: "true"
    ```
    *(Never set `LONGMORSE_INSECURE_DEV_COOKIES` behind TLS or in production.)*

4.  **Start the stack, verify health & plugin status, and create a test admin user:**
    ```sh
    podman compose up -d
    curl -fsS http://127.0.0.1:8080/healthz
    podman exec longmorse-core longmorse admin plugin status --refresh
    podman exec -it longmorse-core longmorse admin user create --username alice --role admin
    ```
    Open `http://127.0.0.1:8080/` in your browser — **Sources** now offers the public-domain sample readings and local `.txt` file import.

---

## Rebuilding & Restarting (`--force-recreate`)

Because local development builds reuse mutable `:local` tags (`localhost/longmorse-core:local`, `localhost/longmorse-text:local`) rather than bumping immutable version tags, `podman compose up -d` alone sees that existing containers already match the image tag names and leaves the old containers running.

After making code or frontend changes:

1.  **Rebuild the modified `:local` image(s) from the repository root:**
    ```sh
    podman build -t localhost/longmorse-core:local -f deploy/Containerfile.core .
    podman build -t localhost/longmorse-text:local -f ../LongMorse-Text/Containerfile ../LongMorse-Text
    ```
2.  **Force Compose to recreate the updated service(s) from the newly built images:**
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
2.  **Optionally run `LongMorse-Text` on `127.0.0.1:8081` (and verify it with `longmorse-tck`):**
    ```sh
    go -C ../LongMorse-Text run ./cmd/longmorse-text --listen 127.0.0.1:8081
    # In another terminal:
    go run ./cmd/longmorse-tck --url http://127.0.0.1:8081 --language en
    ```
3.  **Run the Go server directly against a local scratch directory outside the repo:**
    ```sh
    mkdir -p ../longmorse-dev-data
    cat > ../longmorse-dev-data/plugins.json <<'EOF'
    {
      "schemaVersion": 1,
      "plugins": [
        { "id": "longmorse-text", "endpoint": "http://127.0.0.1:8081", "visibility": "public", "enabled": true }
      ]
    }
    EOF
    go run ./cmd/longmorse \
      --listen 127.0.0.1:8080 \
      --db ../longmorse-dev-data/longmorse.db \
      --plugins ../longmorse-dev-data/plugins.json \
      --plugin-url-allowlist http://127.0.0.1:8081 \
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
