# LongMorse

[LongMorse](https://longmorse.net/) is an MIT-licensed, self-hostable Progressive Web App (PWA) and lightweight Go backend for listening to long-form text in real-time Morse code (CW) with a synchronized word-by-word transcript.

## Documentation

The [User Guide](docs/user/guide.md) covers listening controls, threads, CW settings, and offline library use. It is also displayed within the application.

If you want to run your own copy of LongMorse, read [Production Self-Hosting & Operations](docs/self-hosting/deployment.md), which covers versioned container or `systemd` deployment, reverse proxies, plugins, and SQLite backups.

Development documenation includes:
* [Local Development Deployment](docs/development/local-deployment.md) — running `:local` Podman builds (`--force-recreate`) or `go run` for local HTTP testing.
* [Plugin Authoring Guide](docs/plugins/authoring-guide.md) — building external server and Web Worker plugins.
* [Design Documents](docs/designs/README.md) — system architecture, four-part plugin contract, admin UI, and security designs.
* [Implementation & Engineering Plans](docs/plans/README.md) — bootstrap allowlist, API/store contracts, client state, CW porting rules, and engineering standards.

## Accessibility

LongMorse targets **WCAG 2 Level A (required)** and **Level AA (desired)** across contrast, keyboard navigation, 200% zoom reflow, and non-intrusive live transcript behavior (omitting `aria-live` on active transcripts so screen readers never speak updates over live CW audio).

If you encounter any accessibility barrier as a blind or low-vision CW operator, please open an issue describing your assistive technology, browser/OS, and the barrier encountered.

## Development

### Toolchain Requirements

* Go `>= 1.27`
* `golangci-lint` `v2`
* Node.js `>= 26` (`npm`)

### Common Commands

```sh
make test      # Run Go unit tests, TypeScript typechecking, and offline TS tests
make lint      # Verify gofmt, go vet, and golangci-lint
make build     # Build client core and static Go binaries (when present)
make hygiene   # Verify public-repository hygiene checks on tracked files
```

## Architecture

LongMorse cleanly separates the core player and gateway from external content plugins:

* **`server core` (`cmd/longmorse`):** A single static Go binary listening on `:8080`. It handles authentication, SQLite persistence, per-user plugin authorization, settings/thread sync, static delivery of `client core` and authorized `client plugin` modules, and reverse-proxying to external `server plugin` services.
* **`client core` (`web/`):** A zero-framework TypeScript PWA with selectable Web Audio and buffered WAV synthesis, PARIS timing with Farnsworth spacing, raised-cosine tone shaping, lag-synced transcript reveal, named listening threads, compressed single-profile IndexedDB storage, and offline Service Worker continuity.
* **`server plugin` (external repositories):** Independent HTTP/1.1 services deployed on a private internal network behind `server core`, implementing the `/v1/*` contract.
* **`client plugin` (external repositories):** Optional JS/WASM modules executed strictly inside isolated Web Workers (zero DOM access) to parse formats or local files and stream `LongMorseDocument` units to `client core`.
* **Plugin Conformance Test Kit (`cmd/longmorse-tck`):** Standalone CLI validating external plugins against the four-part contract under `contracts/`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor guidelines, testing standards, and our LLM usage policy.

## License

[MIT](LICENSE)
