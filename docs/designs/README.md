# Design Documents

| Document | Purpose | When to Read |
| :--- | :--- | :--- |
| [LongMorse Technical Design](./longmorse.md) | Core system architecture: single-container `:8080` `server core`, SQLite + outbox cleanup, lazy manifest caching, alerting, single-profile client state, UI architecture, and WCAG 2 goals | Start here to understand the overall system, goals, non-goals, CUJs, and architectural trade-offs |
| [Four-Part Plugin Contract](./plugin-contract.md) | Normative `/v1/*` HTTP contract, declarative `settingsSchema`, `LongMorseDocument` v1, Web Worker streaming protocol, and standalone TCK | Read when implementing a new `server plugin` / `client plugin` or modifying core plugin boundaries |
| [Admin Web UI & HTTP Admin API](./admin-web-ui.md) | Companion design for serving `/admin/` + `/admin/api/*` from `longmorse-core`, mandatory HTTP/CLI parity testing, and nginx `location ^~ /admin` config | Read when adding the browser Admin UI over `internal/admin.Service` |
| [In-App Help & Plugin Documentation](./help-and-documentation.md) | Pre-open-registration design for Markdown-compiled core user docs (`guide.md`/`guide.es.md`), `HelpDocument` AST, `longmorse-tck help compile`, `GET /v1/help`, and eager offline caching | Read before expanding Help & About or adding plugin-contributed help docs |
| [Plugin Upstream OAuth & Keyring Encryption](./plugin-upstream-oauth.md) | Unimplemented reference design for third-party plugin OAuth, per-container `:ro` JSON keyrings, key rotation (`db reencrypt`), `mfa_factors`, and breach runbooks | Read when adding a plugin requiring per-user upstream OAuth credentials or activating TOTP 2FA |
