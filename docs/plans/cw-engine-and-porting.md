# Plan: CW Engine Generalization & Predecessor Porting Spec

*   **Status:** Implemented
*   **Date:** 2026-12-11
*   **Related Design Doc:** [LongMorse Initial Technical Design Document](../designs/longmorse-initial-design.md)
*   **Client State & UI Plan:** [Client UI Shape & State](./client-ui-and-state.md)
*   **Plugin Contract:** [Four-Part Plugin Contract](../designs/plugin-contract.md)

--------------------------------------------------------------------------------

## Purpose

LongMorse preserves the tested zero-framework TypeScript CW audio and timing engine from the predecessor CW web player while removing all predecessor content-source coupling and extending timeline compilation for `LongMorseDocument` v1. This document defines which engine modules port directly, which files generalize, the proven WAV chunk RAM budget, `audioBackend` defaults, multilingual fallback rules, and Service Worker porting deltas.

--------------------------------------------------------------------------------

## 1. Module Porting Map (`web/src/`)

*   **Phase 5 Source Staging Invariant:** For Phase 5 initial implementation, the predecessor CW web player source is staged in gitignored `docs/ephemeral/predecessor-cw/` (without `.git/`, removed after Phase 5 completes). Port the listed modules directly from `docs/ephemeral/predecessor-cw/src/` and `docs/ephemeral/predecessor-cw/sw.js` without copying internal codenames or predecessor content-source files into tracked repository files.

Do **not** re-invent ITU-R M.1677 character/prosign tables, KE3Z Farnsworth equations, or `toneShape` harmonic coefficients from scratch—port the verified TypeScript modules directly:

| Predecessor Module Role | Target File in `LongMorse` | Porting Disposition |
| :--- | :--- | :--- |
| Morse encoding, prosigns, Farnsworth math, ramp validation | `web/src/core/morse.ts` | **Direct port** (preserve `=`/`==`/`~~~`/`""` separator parser/validation verbatim; only remove any domain-specific comments/types if present) |
| Lookahead tone scheduler | `web/src/core/scheduler.ts` | **Direct port** (rename `ChapterTimeline` -> `UnitTimeline`, `ChapterTransitionPrefix` -> `UnitTransitionPrefix`) |
| PCM WAV synthesis & harmonic table (`WAV_SAMPLE_RATE = 24000`, `sine`/`warm`/`rich`) | `web/src/core/wav.ts` | **Direct port** (preserve `WAV_INITIAL_CHUNK_TARGET_SEC = 60` and `WAV_BACKGROUND_CHUNK_TARGET_SEC = 300`; rename `ChapterTimeline` -> `UnitTimeline`) |
| Sentence boundary assignment | `web/src/core/sentences.ts` | **Direct port** |
| Audio engine interface, Web Audio adapter, WAV audio adapter, Wake Lock | `web/src/adapters/audio-engine.ts`, `web/src/adapters/web-audio-engine.ts`, `web/src/adapters/wav-audio-engine.ts`, `web/src/adapters/wake-lock.ts` | **Direct port** (rename `ChapterTimeline` -> `UnitTimeline`, `ChapterTransitionPrefix` -> `UnitTransitionPrefix`, `ChapterTransitionOptions` -> `UnitTransitionOptions`) |
| Core document/timeline/state types | `web/src/core/types.ts` | **Generalize** for `LongMorseDocument` v1, `"annotation"` runs, and three-bucket state |
| Document -> timeline compiler | `web/src/core/timeline.ts` | **Generalize** for `"heading"`, `"divider"`, `header.announceInMorse`, `"annotation"`, and `presentation.whenFalse` |
| Playback state machine | `web/src/core/playback.ts` | **Generalize** unit/work transitions (`UnitDocument`, `autoAdvanceMaxUnits`, presentation setting re-compilation) |
| CW abbreviations & i18n UI strings | `web/src/core/abbreviations.ts`, `web/src/core/i18n.ts`, `web/src/core/locales/en.ts`, `web/src/core/locales/es.ts` | **Generalize**: remove predecessor source imports; support BCP-47 primary-subtag matching (`en`, `es` initial) |
| Settings defaults, IndexedDB & threads | `web/src/core/storage.ts`, `web/src/core/threads.ts` | **Rewrite for 3-bucket IndexedDB** while preserving `detectDefaultAudioBackend` verbatim |
| Offline Service Worker | `web/sw.js` | **Generalize**: strip predecessor shell/API paths; enforce LongMorse bypass + `longmorse-workers` rules |

--------------------------------------------------------------------------------

## 2. Proven WAV Chunk RAM Budget & `audioBackend` Default

*   **Preserve proven WAV chunk timing constants (`web/src/core/wav.ts`):** Keep `WAV_SAMPLE_RATE = 24000`, `WAV_INITIAL_CHUNK_TARGET_SEC = 60` (`~2.88 MB` PCM), and `WAV_BACKGROUND_CHUNK_TARGET_SEC = 300` (`~14.4 MB` PCM per chunk) unchanged from the predecessor CW web player so Mobile Firefox background playback retains its tested low-transition chunk cadence.
*   **Documented RAM window (`<=64 MB`):** Holding `activeChunk` plus `queuedNext` (`Uint8Array` + `Blob`) and revoking finished Blob URLs stays within **`<=64 MB`** (`~28.8–57 MB` peak, or `<32 MB` if the adapter drops its extra `Uint8Array` reference immediately after creating the `Blob` URL—with zero change to playback chunk duration).
*   **Default audio backend predicate (`detectDefaultAudioBackend`):** Preserve the predecessor predicate verbatim:
    ```ts
    export function detectDefaultAudioBackend(userAgent = ""): AudioBackend {
      const isFirefox = /\bFirefox\//i.test(userAgent);
      const isMobile = /\b(?:Android|Mobile|Tablet)\b/i.test(userAgent);
      return isFirefox && isMobile ? "wav-audio" : "web-audio";
    }
    ```
    *   *Rationale:* Background playback tests on the predecessor CW web player showed `"wav-audio"` is needed specifically on Mobile Firefox (where AAudio `AudioContext` streams stutter in background), while `"web-audio"` works reliably elsewhere. This single predicate keeps defaults aligned with proven practice and can be adjusted later if additional device testing warrants it.

--------------------------------------------------------------------------------

## 3. `LongMorseDocument` -> `UnitTimeline` Compilation Rules

Extend `web/src/core/timeline.ts` and `web/src/core/playback.ts` from the predecessor prose/poetry + verse-number compiler with these exact rules (keeping `paragraphSeparator: "=="`, supporting `~` 7-dit pauses and compositional `<...>` angle-bracket prosigns of `2`–`8` chars up to `8` separator items / `32` raw chars, defaulting `poetryLineSeparator` to `"<AA>"`, and compiling plugin-explicit `{ kind: "prosign" }` document runs):

1.  **Header announcement (`doc.header?.announceInMorse`):** If non-empty, emit as a `"header"` token before block `0` (**bypassing CW abbreviation substitution**). When `announceInMorse` is absent or empty, `rawTokens` starts empty—guard `applyParagraphSeparator` so it safely no-ops whenever `rawTokens.length === 0`.
2.  **Block kinds, separator placement & empty-token guards (no trailing separator at EOF):**
    *   Matching the predecessor `timeline.ts` (`for (const block of blocks)` applying `applyParagraphSeparator` *before* each subsequent content block rather than appending after the final block), insert `paragraphSeparator` **between** `header.announceInMorse` (when present) and content blocks, never emitting a trailing `paragraphSeparator` after the last block of a document (which would add an extra `BT` before `UnitTransitionPrefix` `== ==` on `autoAdvance`).
    *   **`"prose"`:** If prior content exists (after `announceInMorse`, a prior content block, or a collapsed `"divider"`), call `applyParagraphSeparator`; then process inline `runs` in document order.
    *   **`"poetry"`:** If prior content exists, call `applyParagraphSeparator`; then iterate `block.lines`, processing each line's `runs` and applying `poetryLineSeparator` (`"<AA>"` default; `""` disables extra marker leaving a standard word space) between consecutive lines inside the block.
    *   **`"heading"` (`level: 1..6`):** If prior content exists, call `applyParagraphSeparator`; render visually as an accessible heading and compile inline `runs` as a standalone sentence boundary (`sentences.ts`), **bypassing CW abbreviation substitution**.
    *   **`"divider"`:** Render visually as `<hr>` / section break. If `rawTokens.length === 0` (leading `"divider"`) or if a pending separator is already queued from an immediately preceding `"divider"` (consecutive `"divider"` blocks), mark/collapse without emitting extra pauses or tokens; otherwise, when followed by another content block, emit one `paragraphSeparator` (or `"~~~"` silent `21`-dit pause when configured as silent).
3.  **Inline `"annotation"` and `"prosign"` `runs` & offline `presentation` toggles:**
    *   `"prosign"` runs (`{ kind: "prosign", prosign, display? }`) encode `2`–`8` Morse characters concatenated with 1-dit intra-character gaps inside one `CharacterElements` unit (keeping Farnsworth stretching strictly outside the prosign) and bypass CW abbreviation substitution.
    *   Lookup the active `synced_settings.pluginSettings[pluginId]` (or thread setting if scoped `"thread"`) for any field declaring `"presentation": { "annotationType": "<type>", "whenFalse": "hide" | "mute" }`.
    *   When the resolved toggle is **`false`**:
        *   `"whenFalse": "hide"` — omit the annotation from transcript rendering and Morse timeline keying while preserving the underlying document inline annotation anchors on the compiled tokens so canonical edition alignment can still locate nearest structural markers (`"verse"`, `"marker"`, `"line"`, `"section"`).
        *   `"whenFalse": "mute"` — render the annotation visually inline (`playability` treated as `"visual-only"`), emitting zero Morse tokens.
    *   When enabled (or no presentation toggle binds `annotationType`):
        *   `"playability": "visual-only"` — attach visually to the following word (like verse markers in the predecessor player) with zero Morse timing.
        *   `"playability": "keyed"` — emit an audio token that **bypasses CW abbreviation substitution** and belongs to the surrounding sentence for scrubbing (`-1`/`+1`).
4.  **Transitions & field naming:**
    *   Default unit playback entry starts at the first `"bodymatter"` unit in a Work; `"frontmatter"` and `"backmatter"` units remain selectable in the location picker.
    *   Rename `autoAdvanceMaxChapters` -> **`autoAdvanceMaxUnits`** across thread state, sync DTOs, and playback controller (`autoAdvance` stops at active parent `group` boundaries as well as before `"backmatter"`, whereas explicit navigation controls step across sibling groups inside `workId` and never cross between Library Works).
    *   Keep `CARRYOVER_CONTEXT_LINES = 3` dimmed trailing lines from the previous unit across unit transitions.

--------------------------------------------------------------------------------

## 4. Multilingual (`en`, `es` Initial) & BCP-47 Fallback

*   **Initial supported locales (`en`, `es`):** Ship complete UI string catalogs (`web/src/core/locales/en.ts`, `es.ts`) and per-language CW abbreviation tables (`abbreviations.ts`) for English and Spanish, structured as modular locale and abbreviation files so additional languages can be added straightforwardly.
*   **BCP-47 normalization:** Extract primary language subtag (`tag.split("-")[0].toLowerCase()`, e.g., `"en-US"` -> `"en"`, `"es-419"` -> `"es"`).
    *   **UI locale fallback:** Use matching locale (`en` or `es`) if available; otherwise fall back to `"en"` UI strings while still forwarding the full normalized BCP-47 `X-LongMorse-Language` header to remote Source `/v1/*` APIs.
    *   **CW abbreviations fallback:** Select the abbreviation table from the loaded `LongMorseDocument.language` primary subtag (falling back to thread/default language) without mutating UI locale; if no abbreviation table exists for that subtag, skip abbreviation substitution and hide the empty abbreviation checklist in `Text & Reading` Settings with a brief notice.

--------------------------------------------------------------------------------

## 5. Service Worker (`web/sw.js`) Porting Deltas

When adapting `sw.js` from the predecessor CW web player:
1.  **Remove all predecessor source logic:** Delete hardcoded source shell paths and any endpoint-specific bypass rules.
2.  **Core shell precache (`longmorse-shell-v1` / `longmorse-shell-<tag>`):** Cache only static `client core` shell assets (`./`, `./index.html`, `./styles.css`, `./manifest.webmanifest`, `./icons/icon-192.png`, `./icons/icon-512.png`, `./icons/icon-maskable-512.png`, and `./js/**/*.js` compiled module paths). Keep `longmorse-shell-v1` fixed during pre-registration development; once general registration opens, update `SHELL_CACHE` to the release tag (`longmorse-shell-<tag>`) whenever shell assets change so **Reload App** / `registration.update()` replaces old caches.
3.  **Strict network-only bypasses:** Never intercept or cache `/auth/*`, `/api/*`, `/admin/*`, `/plugins/*/api/*`, `/plugins/*/auth/*`, or `/healthz`.
4.  **Redirect poisoning & MIME guards:** Never cache any response where `response.redirected === true` or status is `3xx`/`4xx`/`5xx`, and enforce JavaScript/WASM MIME checks before storing worker bundles in the separate `longmorse-workers` Cache API bucket.
