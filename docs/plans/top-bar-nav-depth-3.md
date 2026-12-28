# Plan: Support `topBarNavDepth: 3`

**Status:** Draft (ready for review)

## Goal

Extend `LongMorse`'s Plugin Contract v1, navigation model, and player top bar to support `topBarNavDepth: 3` so 3-level works (for example, `Week → Day → Passage` or `Season (Year) → Occasion → Reading`) expose all three levels directly in the top bar instead of flattening away outer context or squeezing long ancestor prefixes into ellipsized 2-level dropdowns.

**Driving work:** [Non-Sequential Reading Plans (`LongMorse-Bible`)](https://github.com/LongMorse/LongMorse-Bible/blob/main/docs/plans/reading-plans.md) (Five Day Bible Reading Schedule and Revised Common Lectionary).

## Current Codebase Baseline

*   **Schemas & tests explicitly reject `3`:**
    *   `contracts/schemas/BrowseResponse.schema.json:232-235` (`enum` at `234`) and `contracts/schemas/WorkOutlineResponse.schema.json:30-33` (`enum` at `32`) allow only `enum: [0, 1, 2]`.
    *   `contracts/fixtures/work_outline.invalid.json:4` uses `"topBarNavDepth": 3`.
    *   `contracts/contracts_test.go:234-247` and `contracts/contracts.test.ts:145-160` assert `3` is rejected.
*   **Navigation model (`web/src/core/`):**
    *   `types.ts:168`: `export type TopBarNavDepth = 0 | 1 | 2;`.
    *   `remote_catalog.ts:342-464`: `resolveEffectiveTopBarNavDepth` checks only 1 parent level; `buildTopBarNavModel` has only `groups` + `unitsInActiveGroup`.
*   **Top bar DOM & CSS (`web/`):**
    *   `web/index.html:49-58` has `#top-group-select-wrap` with `#top-group-select-display` and `#top-group-select`.
    *   `web/src/ui/player_view.ts:356-444` sets `#top-bar[data-nav-depth]` to `"0" | "1" | "2"` and populates the selects via `syncWrappedSelectDisplay`.
    *   `web/styles.css:286-317` already uses a 2-row CSS Grid on `@media (max-width: 479px)` for `data-nav-depth="2"` (row 1: `#menu-btn`, `#top-group-select-wrap`, `#settings-btn`; row 2: `#unit-step-group`).

## Scope of Changes

1. **Contract schemas, types, fixtures & tests:**
   *   `contracts/schemas/BrowseResponse.schema.json` & `contracts/schemas/WorkOutlineResponse.schema.json`: expand `topBarNavDepth` enum to `[0, 1, 2, 3]`.
   *   `contracts/fixtures/work_outline.invalid.json`: change `topBarNavDepth` from `3` to `4`.
   *   `contracts/contracts_test.go` & `contracts/contracts.test.ts`: accept `3` and reject `4` explicitly on **both** `BrowseResponse` and `WorkOutlineResponse`.
2. **Core navigation model (`web/src/core/`):**
   *   `web/src/core/types.ts`: `export type TopBarNavDepth = 0 | 1 | 2 | 3;`.
   *   `web/src/core/remote_catalog.ts`:
       *   Update `resolveEffectiveTopBarNavDepth` to validate `nodeById.get(...)` for both parent and grandparent groups (guarding against dangling `parentId`s), clamp `3 → 2 → 1 → 0`, and return `3` **only** when `declared === 3` (never promoting `undefined` or `2` on existing 3-level works).
       *   Extend `TopBarNavModel` with `outerGroups: CatalogNodeRecord[]` and `activeOuterGroupId: string | null` (returning `[]` and `null` for `depth <= 2`).
       *   When `depth === 3`, derive `outerGroups` from distinct existing grandparents of `allUnits` in `orderIndex` order, fall back `activeOuterGroupId` to `outerGroups[0]?.nodeId ?? null` if `activeUnit` has no grandparent, scope `groups` to children of `activeOuterGroupId`, and scope `unitsInActiveGroup` to children of `activeGroupId`.
       *   Update the JSDoc comments at `remote_catalog.ts:339, 375-376`.
3. **Player top bar HTML, i18n, UI & CSS (`web/`):**
   *   `web/index.html`: add `#top-outer-group-select-wrap` (mirroring `#top-group-select-wrap`) with `#top-outer-group-select-display` and `#top-outer-group-select`, plus `data-i18n-aria-label="top-outer-group-select-aria"`.
   *   `web/src/core/locales/en.ts` & `web/src/core/locales/es.ts` (`staticAriaLabels`): add `top-outer-group-select-aria` (`"Select parent group"` / `"Elegir grupo superior"`).
   *   `web/src/ui/player_view.ts`:
       *   Keep `outerGroupSel` optional in the guard at `:380` so callers/tests omitting it still work.
       *   In the `depth === 0` early return (`:384-393`), also hide `outerGroupSel` and call `syncWrappedSelectDisplay(outerGroupSel, false, "")`.
       *   Resolve `effectiveDepth` (`:395-397`) with `3 → 2 → 1` degradation: `"3"` when `model.depth === 3 && model.outerGroups.length > 0 && model.groups.length > 0`, else `"2"` when `model.groups.length > 0`, else `"1"`.
       *   Update `:401` (`model.depth === 2` → `model.depth >= 2`) so `#top-group-select` stays visible at depth 3.
       *   Update `:423` (`model.depth === 2` → `model.depth >= 2`) so `#top-unit-select` stays scoped to `model.unitsInActiveGroup` at depth 3.
       *   Populate `#top-outer-group-select` via `syncWrappedSelectDisplay`; hide it for `depth <= 2`.
       *   Add optional `topOuterGroupSelect?: HTMLSelectElement` to `PlayerViewElements` (`player_view.ts:39-40`).
   *   `web/src/ui/app.ts`: pass `topOuterGroupSelect: byId(doc, "top-outer-group-select") as HTMLSelectElement` into `new PlayerView(...)` (`app.ts:601-602`), and bind the `change` listener for `#top-outer-group-select` in `AppController.bindStaticControls()` (`app.ts:839-862`), mirroring `#top-group-select`: filter child groups (`n.kind === "group" && n.parentId === outerGroupId`) sorted by `orderIndex`, skip empty child groups, choose `selectDefaultUnitNode(groupUnits) ?? groupUnits[0]` (matching `app.ts:848`), and fall back to `this.renderPlayer()` if none found (matching `app.ts:860`).
   *   `web/styles.css`:
       *   Keep `depth <= 2` styles unchanged.
       *   Include `#top-bar[data-nav-depth="3"] #top-unit-select-wrap { min-width: 3.75rem; }` (mirroring `styles.css:282-284`).
       *   Between `480px` and `768px` (`@media (min-width: 480px) and (max-width: 768px)`), start with a **2-row grid** for `#top-bar[data-nav-depth="3"]` (row 1: `#menu-btn`, `#top-outer-group-select-wrap`, `#settings-btn`; row 2: `#top-group-select-wrap` + `#unit-step-group`) since real 3-level use cases have longer labels. Test and tune breakpoint/wrapping behavior on real narrow-tablet and landscape-phone widths. Keep the single-row flex layout (`styles.css:147-156`) at `>= 769px`.
       *   Under `@media (max-width: 479px)` for `#top-bar[data-nav-depth="3"]`, use a 3-row grid matching the ASCII diagram:
           *   `#top-bar[data-nav-depth="3"]`: `display: grid; grid-template-columns: auto minmax(0, 1fr) auto;`
           *   `#menu-btn`: `grid-column: 1; grid-row: 1; margin-right: 0;`
           *   `#top-outer-group-select-wrap`: `grid-column: 2; grid-row: 1; justify-self: end; width: auto; max-width: 100%;`
           *   `#settings-btn`: `grid-column: 3; grid-row: 1;`
           *   `#top-group-select-wrap`: `grid-column: 1 / -1; grid-row: 2; justify-self: end; width: auto; max-width: 100%;`
           *   `#unit-step-group`: `grid-column: 1 / -1; grid-row: 3; justify-self: end; max-width: 100%;`
4. **Tests:**
   *   `contracts`: valid `3`, invalid `4`.
   *   `web/test/core/remote_catalog.test.ts`: clamping (`3 → 2 → 1 → 0`), `outerGroups` ordering, `groups` scoped to `activeOuterGroupId`, `unitsInActiveGroup` scoped to `activeGroupId`, and `canPrevUnit`/`canNextUnit` still spanning the full work across outer-group boundaries.
   *   `web/test/ui/player_view.test.ts`: add `#top-outer-group-select-wrap`, `#top-outer-group-select-display`, and `#top-outer-group-select` to the inline HTML fixture (`:1010-1026`), pass `topOuterGroupSelect` into `new PlayerView(...)`, and assert `data-nav-depth="3"` DOM rendering, showing/hiding `#top-outer-group-select`, and populated options.

## Narrow-Viewport Layout Comparison (`<= 479px`)

On a ~360px-wide phone, squeezing inner group + unit + `«`/`»` onto row 2 truncates both labels aggressively on longer titles (such as RCL occasions and verse ranges):

```text
Strict 2 rows (rejected):
┌────────────────────────────────────┐
│ [≡]       [ Ordinary Time (A) ▾][⚙]│  Row 1 (~240px for outer group)
│ [Proper…▾] ‹ [Isaiah 49:1–… ▾] ›   │  Row 2 (both truncate aggressively)
└────────────────────────────────────┘

3 rows for data-nav-depth="3" (chosen):
┌────────────────────────────────────┐
│ [≡]      [ Ordinary Time (A) ▾][⚙] │  Row 1 (~240px for outer group)
│            [ Proper 14 (Sun) ▾]    │  Row 2 (full ~340px for occasion)
│        ‹ [ Isaiah 49:1–6     ▾] ›  │  Row 3 (~260px for reading)
└────────────────────────────────────┘
```

For Five Day (`Week 1 (Jan 3–9)` / `Day 1` / `Genesis 1–2`), row 2 stays short and right-aligned, and every label remains readable without ellipsis. `data-nav-depth="0|1|2"` keeps its existing layout unchanged.

## Alternatives Considered

*   **Keep `topBarNavDepth: 2` and concatenate ancestor names into leaf-group titles (rejected):** Produces 260 flat entries in Five Day where leading week context ellipsizes on phones.
*   **Support arbitrary `topBarNavDepth: N` (rejected):** No current or planned use case needs depth ≥ 4 (RCL unifies Years A/B/C at depth 3 via `"Advent (A)"`..`"Ordinary Time (C)"`), and arbitrary depth complicates the native `<select>` top-bar layout.

## Risks & Mitigations

*   **Stale cached PWA / service worker:** An older client receiving `topBarNavDepth: 3` fails outline validation. *Mitigation:* Deploy updated `LongMorse` core before any plugin emits `3`.
*   **Partial DOM / omitted `topOuterGroupSelect`:** Existing callers or test fixtures may omit the new element. *Mitigation:* Keep `topOuterGroupSelect` optional on `PlayerViewElements` and guard access in `setTopBarNavigation`.
*   **Horizontal width pressure (`480px–768px`):** Long 3-level labels can truncate aggressively on a single row. *Mitigation:* Ship an intermediate 2-row grid for `480px–768px` and test at real tablet and landscape-phone widths.
*   **Mixed-depth or dangling-`parentId` outlines:** Unchecked depth promotion can hide shallower groups or produce empty `outerGroups`. *Mitigation:* Validate `nodeById.get(...)` for parent and grandparent nodes and clamp `3 → 2 → 1 → 0`.

## Implementation Phases

1. **Phase 1 — Contracts & fixtures:** Update `BrowseResponse.schema.json`, `WorkOutlineResponse.schema.json`, `work_outline.invalid.json`, `contracts_test.go`, and `contracts.test.ts`. Verify with `go test -race -count=1 ./contracts/...` and `npm test`.
2. **Phase 2 — Core navigation model:** Update `web/src/core/types.ts`, `remote_catalog.ts`, and `remote_catalog.test.ts`. Verify with `npm run typecheck && npm test`.
3. **Phase 3 — Top-bar DOM, locales, UI & CSS:** Update `web/index.html`, `web/src/core/locales/{en,es}.ts`, `web/src/ui/player_view.ts`, `web/src/ui/app.ts`, `web/styles.css`, and `web/test/ui/player_view.test.ts`. Verify with `npm run typecheck && npm test` and manual checks at `<480px`, `480px–768px`, and `>=769px`.

## Rollout Order

Deploy updated `LongMorse` core before any plugin emits `topBarNavDepth: 3`.

## Complexity & Scope

*   **Files touched:** `contracts/schemas/{BrowseResponse,WorkOutlineResponse}.schema.json`, `contracts/fixtures/work_outline.invalid.json`, `contracts/contracts_test.go`, `contracts/contracts.test.ts`, `web/src/core/{types,remote_catalog}.ts`, `web/src/core/locales/{en,es}.ts`, `web/index.html`, `web/src/ui/{player_view,app}.ts`, `web/styles.css`, and unit tests.
*   **No backend proxy or IndexedDB schema changes required** (`topBarNavDepth` is already stored as a numeric property on `LibraryWorkRecord`).
