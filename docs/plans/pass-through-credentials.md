# Plan: Pass-Through Device-Local Plugin Credentials (`clientAuth`)

*   **Status:** Proposed — Requires design and use case validation
*   **Date:** 2026-12-21
*   **Related Design:** [Four-Part Plugin Contract](../designs/plugin-contract.md)
*   **Related Plans:** [Core HTTP API, Store & CLI Plan](./core-api-and-cli.md), [Client UI Shape & State](./client-ui-and-state.md)

--------------------------------------------------------------------------------

> [!NOTE]
> This plan consolidates the unimplemented pass-through device-local credential specifications moved out of the implemented core, client, contract, and authoring documents. It requires design and use case validation before implementation.

## Manifest Schema & Bootstrap

*   Optional `clientAuth` field in `PluginManifest`:
    `{ scheme: "basic", usernameOnly?: boolean, optional?: boolean, label: LocalizedLabel, helpText?: LocalizedLabel }` (omitted when unused).
*   `/api/me/bootstrap` passes through declared `clientAuth` descriptors on `allowedPlugins[*]`.

## Server Proxy (`server core` -> `server plugin`)

*   When stripping inbound `X-LongMorse-*` headers, forward sanitized `X-LongMorse-Plugin-Auth` (ASCII printable, `<= 1024` bytes, never logged or exported in diagnostics) strictly for plugins declaring `manifest.clientAuth`.
*   Strip `X-LongMorse-Plugin-Auth` whenever the target plugin's manifest omits `clientAuth`.

## Plugin Requirements

*   Plugins must never log or persist `X-LongMorse-Plugin-Auth` to disk.
*   Plugins must never serve cached authenticated responses to callers lacking a valid verified credential.
*   HTTP `401` responses with `error.code` `"plugin_auth_required"` or `"plugin_auth_invalid"` indicate missing or invalid device-local Source credentials.

## Client Storage & UI (`client core`)

*   `device_settings.pluginCredentials`: `Record<string, { scheme: "basic"; username: string; password?: string }>` (default `{}`) — optional device-local Source credentials for plugins declaring `manifest.clientAuth`:
    *   Stored strictly under `This device` scope in IndexedDB.
    *   Never synced to `server core`.
    *   Never sent in URL query parameters or exported in diagnostics.
    *   Individually clearable in **Settings → Source** and wiped by **Reset all local data**.
*   Send `X-LongMorse-Plugin-Auth` (e.g., `Basic <base64(user:pass)>`) on requests to plugins declaring `manifest.clientAuth`.
*   **Error handling:** HTTP `401` responses with `error.code` `"plugin_auth_required"` or `"plugin_auth_invalid"` prompt for or update device-local Source credentials without clearing `principal` or signing the user out of LongMorse core.
*   **Sources drawer:** Show an inline notice/prompt at the top of the Source's browse panel when `manifest.clientAuth.optional === true` and no device credential is saved.
*   **Settings → Source tab:** Render declarative `clientAuth` Save/Clear credential inputs under **This device**.
