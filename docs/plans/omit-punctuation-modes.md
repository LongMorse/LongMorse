# Issue #57: Configurable Punctuation Omission Modes (Delete vs. Word-Separator)

## Problem

Omitting punctuation characters (issue #39) introduced two bugs.

1. `stripOmittedPunctuation` (`web/src/core/morse.ts`) deletes omitted characters unconditionally, so omitting `-` turns `well-known` into `wellknown`. Real conversational CW would convert `-` to a space, sending `well known`.
2. In `web/src/core/timeline.ts`, a standalone omitted token (such as `-` or `—` from `" - "` / `" — "`) encodes to `characters.length === 0`, yet still emits a full `INTER_WORD_GAP_DITS + extraWordSpaceDits`, doubling the gap between surrounding words.

## Default Mode per Mark (All 18 `OMITTABLE_PUNCTUATION` Marks)

Typographic aliases map to canonical marks before lookup: `–`/`—` -> `-`, `‘`/`’` -> `'`, `“`/`”` -> `"`.

| Default Mode | Marks | Behavior when omitted |
| --- | --- | --- |
| `delete` | `.` `,` `?` `'` `"` `!` `(` `)` `$` `@` | Always removed with no space inserted. |
| `space` | `-` `/` `_` `&` `:` `;` `=` `+` | Replaced with `" "` only strictly between two kept characters; deleted when leading, trailing, or standalone. Consecutive spaces collapse to one; result trimmed. |

## Data Model (Backward-Compatible, No Server/DB Changes)

- Keep `omittedPunctuation: string[]` in `SyncedSettings` (`web/src/core/types.ts`).
- Add optional `omittedPunctuationModes?: Record<string, "delete" | "space">`.
- `contracts/` and `internal/` store `user_settings` as opaque JSON — no Go or SQLite migration changes required.
- Any omitted mark missing from `omittedPunctuationModes` falls back to its built-in default mode.
- Store **only non-default overrides** in `omittedPunctuationModes` (delete the key when a mark is set back to its default). Existing users automatically inherit the new defaults.

## Core Changes

1. **`web/src/core/morse.ts`:**
   - Export `OmitPunctuationMode = "delete" | "space"` and `DEFAULT_OMIT_PUNCTUATION_MODES: Readonly<Record<string, OmitPunctuationMode>>`.
   - Update `stripOmittedPunctuation(text, omitted, modes?)`:
     - Canonicalize each character via `PUNCTUATION_ALIASES`.
     - If omitted and mode is `space`, emit a space marker; if `delete`, skip it.
     - Collapse consecutive spaces and trim leading/trailing spaces so `space` only ever appears strictly between two kept characters.
2. **`web/src/core/timeline.ts`:**
   - Thread `omitPunctuationModes` through `CompileUnitTimelineOptions` and `stripOmittedPunctuation`.
   - For empty-character `kind: "word"` tokens (e.g., standalone `"-"`, `"—"`, `"&"` after omission): omit `INTER_WORD_GAP_DITS + extraWordSpaceDits` while **preserving `raw.trailingPauseDits`**, and do **not** increment `cursorWordSpaces`.
   - Avoid trailing word-gap inflation when a standalone omitted token is the *final* token (e.g., `"foo -"`) or precedes only empty-character tokens.
3. **`web/src/core/storage.ts` & `web/src/ui/app.ts`:**
   - Add default `omittedPunctuationModes: {}` in `createDefaultSyncedSettings()`.
   - Add `normalizeOmittedPunctuationModes(raw)` using `Object.hasOwn` against `OMITTABLE_PUNCTUATION` and `"delete" | "space"`, and call it when loading settings from IDB and adopting synced server settings in `app.ts`.
   - Pass `omittedPunctuationModes` to `compileUnitTimeline` and persist non-default overrides from the modal.

## UI Changes (`web/src/ui/settings_drawer.ts`, `web/styles.css`, `en` + `es`)

- Keep the existing checkbox per row for fast scanning and the `"N/18"` omitted counter.
- Structure each row as a container `<div>` with a dedicated modifier class (keeping `min-height: 42px`, `display: flex`, `align-items: center`, `justify-content: space-between`, `gap: 8px`, `padding: 0 4px`):
  - `<label>` wrapping only the checkbox and symbol/name text (`min-width: 0`, single-line truncation with `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` so long Spanish labels like `"Signo de interrogación"` don't overflow or double row height inside the shared `420px` modal card).
  - Sibling `<select>` (`flex-shrink: 0`, explicit compact height `32px` overriding any global touch-target `min-height`) with its own `aria-label` and two options: `Delete` / `Space` (`Eliminar` / `Espacio` in Spanish), initialized to the stored override or built-in default.
- Disable the `<select>` when that row's checkbox is unchecked, and sync all `<select>.disabled` states inside `updateOmitPunctModalCount()` (or a shared helper) so the bulk-action buttons (`Keep . , ? ! /`, `Omit All`, `Clear All`) update disabled states too.
- Show a short helper line at the top of the modal noting that `Space` only inserts a space between kept characters (standalone `" - "` or `" — "` collapses to one word space) and headers/separators are unaffected.

### Before / After Modal Layout

```text
BEFORE:
+------------------------------------------+
| Omit Punctuation                   2/18  |
|------------------------------------------|
| Omitted marks are skipped when keyed.    |
| Headers and separators are unaffected.   |
|                                          |
| [x] -   Hyphen / dash                    |
| [x] :   Colon                            |
| [ ] '   Apostrophe                       |
| [ ] ,   Comma                            |
| [ ] /   Slash                            |
| ...                                      |
|------------------------------------------|
|                                  [Done]  |
+------------------------------------------+

AFTER:
+------------------------------------------+
| Omit Punctuation                   2/18  |
|------------------------------------------|
| Checked marks are not keyed. "Space"     |
| separates adjacent characters only.      |
| Headers and separators are unaffected.   |
|                                          |
| [x] -   Hyphen / dash       [ Space  v ] |
| [x] :   Colon               [ Space  v ] |
| [ ] '   Apostrophe          [ Delete v ] |  (disabled)
| [ ] ,   Comma               [ Delete v ] |  (disabled)
| [ ] /   Slash               [ Space  v ] |  (disabled)
| ...                                      |
|------------------------------------------|
|                                  [Done]  |
+------------------------------------------+
```

## Testing Plan

- **`morse.ts` unit tests:** Every mark in both default groups (including `"`), typographic aliases (`–`, `—`, `‘`, `’`, `“`, `”`), medial vs. leading vs. trailing vs. standalone positions, repeated/adjacent omitted marks (`foo--bar`, `foo/-bar`), and explicit mode overrides (`:` overridden to `delete`, `(` / `)` overridden to `space`).
- **`timeline.ts` unit tests:** `"foo - bar"` and `"foo — bar"` produce a single inter-word gap (not doubled); `"well-known"` encodes as `"well known"`; standalone omitted token at the start (`"- foo"`) or end (`"foo -"`) does not inflate `totalDits` with extra word gaps; standalone omitted token ending a paragraph/poetry line before a silent separator preserves `raw.trailingPauseDits`; `cursorWordSpaces` does not increment on empty-character `kind: "word"` tokens; headers and separators remain unaffected.
- **`storage.ts` / `app.ts` unit tests:** `normalizeOmittedPunctuationModes` handles `undefined`/non-object input, unknown punctuation keys, invalid mode strings, prototype keys (`__proto__`, `constructor` via `Object.hasOwn`), and preserves valid overrides; server-synced settings adoption normalizes `omittedPunctuationModes` and forwards it to `compileUnitTimeline`.
- **UI tests (`en` + `es`):** Modal renders row `<div>` with `<label>` (checkbox + truncated text) and sibling `<select>` (`aria-label`, `Delete`/`Space` and `Eliminar`/`Espacio`), disables `<select>` when unchecked, syncs disabled states on bulk-action buttons (`Keep . , ? ! /`, `Omit All`, `Clear All`), initializes to default mode, persists non-default overrides in `omittedPunctuationModes`, and deletes keys when changed back to default.
- **Required checks:** `make hygiene && make lint && make test && make build` plus numeric and semantic coverage on changed files.
