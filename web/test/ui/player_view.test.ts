import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { getLocale } from "../../src/core/i18n.js";
import {
  advanceReveal,
  commitPendingSeek,
  computePlaybackControlsState,
  createPlaybackState,
  endUnit,
  jumpToUnitStart,
  loadTimeline,
  pause,
  play,
  SCRUB_PX_PER_WORD,
  stepSentenceForward,
} from "../../src/core/playback.js";
import {
  buildTopBarNavModel,
} from "../../src/core/remote_catalog.js";
import { compileUnitTimeline } from "../../src/core/timeline.js";
import type {
  CatalogNodeRecord,
  LibraryWorkRecord,
  LongMorseDocument,
  TimingParams,
  TranscriptRun,
  UnitTimeline,
} from "../../src/core/types.js";
import {
  buildPlaybackStartPlan,
  extractCarryoverContext,
  isSpaceInteractiveControl,
  planCrossUnitSentenceStep,
  planCrossUnitWordStep,
  resolvePlayerNavKeyAction,
  resolveThreadTimingParams,
  resolveUnitStartTokenIndex,
  shouldEndStepToNextUnit,
  shouldHomeStepToPreviousUnit,
} from "../../src/ui/app.js";
import {
  LocationPickerController,
} from "../../src/ui/location_picker.js";
import {
  PlayerView,
  splitTrailingNumericSuffix,
  type PlayerViewCallbacks,
} from "../../src/ui/player_view.js";

function setupPlayerView(
  callbacks: Partial<PlayerViewCallbacks> = {},
): {
  document: Document;
  viewport: HTMLElement;
  prevContextWrap: HTMLElement;
  prevContextText: HTMLElement;
  transcriptContent: HTMLElement;
  playPauseBtn: HTMLButtonElement;
  playIcon: Element;
  pauseIcon: Element;
  view: PlayerView;
} {
  const { document } = parseHTML(`
    <div>
      <div id="viewport">
        <div id="prev-wrap" hidden><div id="prev-text"></div></div>
        <div id="empty" hidden><button id="empty-btn" type="button">Sources</button></div>
        <div id="transcript"></div>
      </div>
      <span id="time-progress"></span>
      <span id="thread-progress"></span>
      <span id="sentence-progress"></span>
      <span id="mute-indicator" hidden></span>
      <button id="play-pause-btn" type="button" aria-label="Play Morse audio">
        <svg id="play-icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <polygon points="6,4 20,12 6,20"></polygon>
        </svg>
        <svg id="pause-icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" hidden>
          <rect x="6" y="4" width="4" height="16"></rect>
          <rect x="14" y="4" width="4" height="16"></rect>
        </svg>
      </button>
      <button id="prev-sentence-btn" type="button"></button>
      <button id="next-sentence-btn" type="button"></button>
      <button id="unit-start-btn" type="button"></button>
      <button id="prev-unit-btn" type="button"></button>
      <button id="next-unit-btn" type="button"></button>
      <span id="location-label"></span>
      <div id="wake-lock-badge" hidden></div>
      <div id="auth-banner" hidden><span id="auth-msg"></span></div>
      <div id="error-banner" hidden><span id="error-msg"></span></div>
      <div id="undo-banner" hidden><span id="undo-msg"></span></div>
    </div>
  `);

  const byElement = (id: string): Element =>
    document.getElementById(id) as Element;
  const byId = <T extends HTMLElement>(id: string): T =>
    document.getElementById(id) as T;

  const viewport = byId<HTMLElement>("viewport");
  const prevContextWrap = byId<HTMLElement>("prev-wrap");
  const prevContextText = byId<HTMLElement>("prev-text");
  const transcriptContent = byId<HTMLElement>("transcript");
  const playPauseBtn = byId<HTMLButtonElement>("play-pause-btn");
  const playIcon = byElement("play-icon");
  const pauseIcon = byElement("pause-icon");

  const view = new PlayerView(
    {
      viewport,
      prevContextWrap,
      prevContextText,
      emptyState: byId("empty"),
      transcriptContent,
      timeProgress: byId("time-progress"),
      threadProgress: byId("thread-progress"),
      sentenceProgress: byId("sentence-progress"),
      muteIndicator: byId("mute-indicator"),
      playPauseBtn,
      playIcon,
      pauseIcon,
      prevSentenceBtn: byId("prev-sentence-btn"),
      nextSentenceBtn: byId("next-sentence-btn"),
      unitStartBtn: byId("unit-start-btn"),
      prevUnitBtn: byId("prev-unit-btn"),
      nextUnitBtn: byId("next-unit-btn"),
      locationLabel: byId("location-label"),
      wakeLockBadge: byId("wake-lock-badge"),
      authBanner: byId("auth-banner"),
      authBannerMessage: byId("auth-msg"),
      errorBanner: byId("error-banner"),
      errorMessage: byId("error-msg"),
      undoBanner: byId("undo-banner"),
      undoMessage: byId("undo-msg"),
    },
    {
      onTokenClick: callbacks.onTokenClick ?? (() => {}),
      onScrubStart: callbacks.onScrubStart ?? (() => {}),
      onScrubMoveDeltaY: callbacks.onScrubMoveDeltaY ?? (() => {}),
      onScrubEnd: callbacks.onScrubEnd ?? (() => {}),
    },
  );

  return {
    document,
    viewport,
    prevContextWrap,
    prevContextText,
    transcriptContent,
    playPauseBtn,
    playIcon,
    pauseIcon,
    view,
  };
}

function makePoetryTimeline() {
  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "text",
    unitId: "en/poetry/ozymandias",
    parserVersion: 1,
    language: "en",
    title: "Ozymandias",
    role: "bodymatter",
    header: { display: "Ozymandias — Percy Bysshe Shelley" },
    blocks: [
      {
        blockId: "b-0001",
        kind: "poetry",
        lines: [
          [{ kind: "text", text: "I met" }],
          [{ kind: "text", text: "Who said" }],
        ],
      },
    ],
    warnings: [],
  };
  return compileUnitTimeline(doc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
  });
}

test("player_view: renders only revealed words progressively with no hidden placeholders or highlights", () => {
  const timeline = makePoetryTimeline();
  // Tokens: [0:"I", 1:"met", 2:"<AA>" separator, 3:"Who", 4:"said"]
  assert.equal(timeline.tokens[0]?.text, "I");
  assert.equal(timeline.tokens[2]?.kind, "separator");

  const { transcriptContent, playPauseBtn, playIcon, pauseIcon, view } =
    setupPlayerView();
  const timing: TimingParams = {
    charWpm: 20,
    effectiveWpm: 20,
    extraWordSpaceDits: 0,
  };

  const renderedWords = (): string[] =>
    [...transcriptContent.querySelectorAll(".word-token")].map(
      (el) => el.textContent ?? "",
    );

  // 1. Idle (after-word default): transcript is empty (no hidden-word boxes or highlights).
  let state = loadTimeline(timeline, { exposeWordBeforePlaying: false });
  view.renderTimeline(timeline, state);
  view.updateProgress(state, timing, false, 1);
  assert.equal(state.status, "idle");
  assert.equal(state.revealedThroughIndex, -1);
  assert.deepEqual(renderedWords(), []);
  assert.equal(transcriptContent.querySelector(".is-current"), null);
  assert.equal(transcriptContent.querySelector(".is-hidden-word"), null);
  assert.equal(playIcon.hasAttribute("hidden"), false);
  assert.equal(pauseIcon.hasAttribute("hidden"), true);
  assert.equal(playPauseBtn.getAttribute("aria-label"), "Play");

  // 2. Idle with exposeWordBeforePlaying: renders only word 0 cleanly without highlight.
  const idleExposed = loadTimeline(timeline, { exposeWordBeforePlaying: true });
  view.renderTimeline(timeline, idleExposed);
  assert.deepEqual(renderedWords(), ["I"]);
  assert.equal(transcriptContent.querySelector(".is-current"), null);
  assert.equal(transcriptContent.querySelector(".is-hidden-word"), null);

  // Reset back to default idle timeline before playing.
  view.renderTimeline(timeline, state);
  assert.deepEqual(renderedWords(), []);

  // 3. Playing before any word is revealed: pause icon shown, play icon hidden, SVGs intact.
  state = play(state);
  view.syncTranscript(state);
  view.updateProgress(state, timing, false, 1);
  assert.deepEqual(renderedWords(), []);
  assert.ok(playPauseBtn.querySelector("#play-icon"));
  assert.ok(playPauseBtn.querySelector("#pause-icon"));
  assert.equal(playIcon.hasAttribute("hidden"), true);
  assert.equal(pauseIcon.hasAttribute("hidden"), false);
  assert.equal(playPauseBtn.getAttribute("aria-label"), "Pause");

  // 4. Advance reveal past word 0 ("I"): only "I" is rendered, no highlight.
  state = {
    ...state,
    scheduledTokenEnds: [{ tokenIndex: 0, endSec: 0.2 }],
  };
  state = advanceReveal(state, 0.4, 0.15).state;
  view.syncTranscript(state);
  assert.deepEqual(renderedWords(), ["I"]);
  assert.equal(transcriptContent.querySelector(".is-current"), null);

  // 5. Advance reveal across separator 2 to word 3 ("Who"): poetry <br> kept, only 3 words rendered.
  state = {
    ...state,
    scheduledTokenEnds: [
      { tokenIndex: 0, endSec: 0.2 },
      { tokenIndex: 1, endSec: 0.5 },
      { tokenIndex: 2, endSec: 0.9 },
      { tokenIndex: 3, endSec: 1.3 },
    ],
  };
  state = advanceReveal(state, 1.5, 0.15).state;
  view.syncTranscript(state);
  assert.deepEqual(renderedWords(), ["I", "met", "Who"]);
  assert.ok(transcriptContent.querySelector("br"));
  assert.equal(transcriptContent.querySelector(".is-current"), null);
  assert.equal(transcriptContent.querySelector(".is-hidden-word"), null);

  // 6. Pause mid-reading: unrevealed words remain absent; play icon returns.
  state = pause(state);
  view.syncTranscript(state);
  view.updateProgress(state, timing, false, 1);
  assert.deepEqual(renderedWords(), ["I", "met", "Who"]);
  assert.equal(playIcon.hasAttribute("hidden"), false);
  assert.equal(pauseIcon.hasAttribute("hidden"), true);

  // 7. Ended state: all words rendered cleanly with zero highlights.
  state = endUnit(state);
  view.syncTranscript(state);
  assert.deepEqual(renderedWords(), ["I", "met", "Who", "said"]);
  assert.equal(transcriptContent.querySelector(".is-current"), null);
  assert.equal(transcriptContent.querySelector(".is-hidden-word"), null);
});

test("app: buildPlaybackStartPlan plays transition separator only on auto-advance, never on play or resume", () => {
  const timing: TimingParams = {
    charWpm: 20,
    effectiveWpm: 20,
    extraWordSpaceDits: 0,
  };

  // Normal Start / Pause->Play resume: lead-in enabled, NO == == transition prefix.
  const resumePlan = buildPlaybackStartPlan("==", timing, {
    includeIdleLeadIn: true,
  });
  assert.equal(resumePlan.includeIdleLeadIn, true);
  assert.equal(resumePlan.resetAutoAdvanceCount, true);
  assert.equal(resumePlan.transition, undefined);

  // Seek / pause path with includeIdleLeadIn: false alone keeps transition undefined.
  const seekPlan = buildPlaybackStartPlan("==", timing, {
    includeIdleLeadIn: false,
  });
  assert.equal(seekPlan.includeIdleLeadIn, false);
  assert.equal(seekPlan.resetAutoAdvanceCount, true);
  assert.equal(seekPlan.transition, undefined);

  // Navigation during active playback uses a silent word-space lead-in prefix.
  const navTiming: TimingParams = {
    charWpm: 20,
    effectiveWpm: 12,
    extraWordSpaceDits: 2,
    additionalWordSpaceSec: 0.4,
  };
  const navWhilePlayingPlan = buildPlaybackStartPlan("==", navTiming, {
    includeIdleLeadIn: false,
    includeWordSpaceLeadIn: true,
  });
  assert.equal(navWhilePlayingPlan.includeIdleLeadIn, false);
  assert.equal(navWhilePlayingPlan.resetAutoAdvanceCount, true);
  assert.ok(navWhilePlayingPlan.transition);
  assert.equal(navWhilePlayingPlan.transition.alreadyElapsedSilenceSec, 0);
  assert.equal(navWhilePlayingPlan.transition.prefix.leadingGapDits, 9);
  assert.deepEqual(navWhilePlayingPlan.transition.prefix.items, []);

  // Continuous auto-advance between units: includes two == transition prefix items.
  const autoPlan = buildPlaybackStartPlan("==", timing, {
    autoAdvanceTransition: { alreadyElapsedSilenceSec: 0.1 },
  });
  assert.equal(autoPlan.includeIdleLeadIn, false);
  assert.equal(autoPlan.resetAutoAdvanceCount, false);
  assert.ok(autoPlan.transition);
  assert.equal(autoPlan.transition.alreadyElapsedSilenceSec, 0.1);
  assert.equal(autoPlan.transition.prefix.items.length, 2);
});

test("player_view: setCarryoverContext renders structured runs, deduplicates DOM updates, and clears cleanly", () => {
  const { prevContextWrap, prevContextText, view } = setupPlayerView();

  assert.equal(
    prevContextWrap.style.getPropertyValue("--carryover-context-lines"),
    "3",
  );
  assert.equal(prevContextWrap.hidden, true);

  const runs: TranscriptRun[] = [
    { kind: "annotation", text: "14" },
    { kind: "text", text: "Line one.\nLine two." },
  ];
  view.setCarryoverContext(runs);

  assert.equal(prevContextWrap.hidden, false);
  const ann = prevContextText.querySelector(".transcript-annotation");
  assert.ok(ann);
  assert.equal(ann.textContent, "14");
  assert.equal(prevContextText.textContent, "14Line one.\nLine two.");

  // Identical runs (new array instance) must not rebuild DOM nodes.
  view.setCarryoverContext([
    { kind: "annotation", text: "14" },
    { kind: "text", text: "Line one.\nLine two." },
  ]);
  assert.equal(prevContextText.querySelector(".transcript-annotation"), ann);

  // Empty array / null / empty-state clears and hides carryover context.
  view.setCarryoverContext([]);
  assert.equal(prevContextWrap.hidden, true);
  assert.equal(prevContextText.textContent, "");

  view.setCarryoverContext(runs);
  assert.equal(prevContextWrap.hidden, false);
  view.setCarryoverContext(null);
  assert.equal(prevContextWrap.hidden, true);
  assert.equal(prevContextText.textContent, "");

  view.setCarryoverContext(runs);
  assert.equal(prevContextWrap.hidden, false);
  view.setEmptyState(true);
  assert.equal(prevContextWrap.hidden, true);
  assert.equal(prevContextText.textContent, "");
});

test("app: extractCarryoverContext extracts final sentence with verse annotations and poetry line breaks", () => {
  assert.equal(extractCarryoverContext(null), null);

  const emptyTimeline = compileUnitTimeline(
    {
      schemaVersion: 1,
      pluginId: "test",
      unitId: "empty",
      parserVersion: 1,
      language: "en",
      title: "Empty",
      role: "bodymatter",
      blocks: [],
      warnings: [],
    },
    { paragraphSeparator: "==", poetryLineSeparator: "<AA>" },
  );
  assert.equal(extractCarryoverContext(emptyTimeline), null);

  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "longmorse-bible",
    unitId: "esv/psalm/1",
    parserVersion: 1,
    language: "en",
    title: "Psalm 1",
    role: "bodymatter",
    header: { display: "Psalm 1" },
    blocks: [
      {
        blockId: "b-0001",
        kind: "prose",
        runs: [{ kind: "text", text: "First sentence." }],
      },
      {
        blockId: "b-0002",
        kind: "poetry",
        lines: [
          [
            {
              kind: "annotation",
              annotationType: "verse",
              label: "6",
              playability: "visual-only",
            },
            { kind: "text", text: "Final line one" },
          ],
          [{ kind: "text", text: "final line two." }],
        ],
      },
    ],
    warnings: [],
  };
  const timeline = compileUnitTimeline(doc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
  });
  const carryover = extractCarryoverContext(timeline);
  assert.deepEqual(carryover, [
    { kind: "annotation", text: "6" },
    { kind: "text", text: "Final line one\nfinal line two." },
  ]);
});

test("styles.css: carryover clip reverses flex direction to retain trailing lines with pre-wrap", () => {
  const cssPath = path.resolve(process.cwd(), "web/styles.css");
  const css = fs.readFileSync(cssPath, "utf8");
  const clipMatch = css.match(/\.transcript-prev-context-clip\s*\{([^}]*)\}/);
  assert.ok(clipMatch?.[1], "Missing .transcript-prev-context-clip rule");
  assert.match(clipMatch[1], /flex-direction:\s*column-reverse/);

  const textMatch = css.match(/\.transcript-prev-context-text\s*\{([^}]*)\}/);
  assert.ok(textMatch?.[1], "Missing .transcript-prev-context-text rule");
  assert.match(textMatch[1], /white-space:\s*pre-wrap/);
});

function makeTwoSentenceTimeline(unitId: string, firstText: string, secondText: string) {
  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "text",
    unitId,
    parserVersion: 1,
    language: "en",
    title: unitId,
    role: "bodymatter",
    blocks: [
      {
        blockId: "b-0001",
        kind: "prose",
        runs: [{ kind: "text", text: `${firstText} ${secondText}` }],
      },
    ],
    warnings: [],
  };
  return compileUnitTimeline(doc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
  });
}

test("app: resolveUnitStartTokenIndex resolves last-sentence and numeric targets", () => {
  const emptyTl = compileUnitTimeline(
    {
      schemaVersion: 1,
      pluginId: "test",
      unitId: "empty",
      parserVersion: 1,
      language: "en",
      title: "Empty",
      role: "bodymatter",
      blocks: [],
      warnings: [],
    },
    { paragraphSeparator: "==", poetryLineSeparator: "<AA>" },
  );
  assert.equal(resolveUnitStartTokenIndex(emptyTl, "last-sentence"), 0);
  assert.equal(resolveUnitStartTokenIndex(emptyTl, 3), 3);

  const tl = makeTwoSentenceTimeline("u2", "Alpha beta.", "Gamma delta.");
  assert.equal(tl.sentences.length, 2);
  const expectedLastStart = tl.sentences[1]!.startTokenIndex;
  assert.ok(expectedLastStart > 0);
  assert.equal(
    resolveUnitStartTokenIndex(tl, "last-sentence"),
    expectedLastStart,
  );
  assert.equal(resolveUnitStartTokenIndex(tl, 1), 1);
});

test("app: planCrossUnitSentenceStep handles prev/next boundary transitions across units", () => {
  const units: CatalogNodeRecord[] = [
    {
      pluginId: "text",
      nodeId: "u1",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Unit 1",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u1",
      origin: "remote",
      pluginRef: "u1",
    },
    {
      pluginId: "text",
      nodeId: "u2",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Unit 2",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u2",
      origin: "remote",
      pluginRef: "u2",
    },
  ];

  const tl1 = makeTwoSentenceTimeline("u1", "First unit opening.", "First unit closing.");
  const tl2 = makeTwoSentenceTimeline("u2", "Second unit opening.", "Second unit closing.");

  // 1. At sentence 0 of unit 2, dir=-1 crosses to unit 1's last-sentence with no carryover.
  const u2Start = loadTimeline(tl2, { startTokenIndex: 0 });
  const prevFromU2Start = planCrossUnitSentenceStep(-1, u2Start, units, "u2");
  assert.ok(prevFromU2Start);
  assert.equal(prevFromU2Start.unit.unitId, "u1");
  assert.equal(prevFromU2Start.startTarget, "last-sentence");
  assert.equal(prevFromU2Start.carryoverContext, null);

  // 2. At sentence 0 of unit 1 (first unit), dir=-1 returns null.
  const u1Start = loadTimeline(tl1, { startTokenIndex: 0 });
  assert.equal(planCrossUnitSentenceStep(-1, u1Start, units, "u1"), null);

  // 3. At sentence 1 of unit 2, dir=-1 stays within unit (returns null).
  const u2Sentence1 = loadTimeline(tl2, {
    startTokenIndex: tl2.sentences[1]!.startTokenIndex,
  });
  assert.equal(planCrossUnitSentenceStep(-1, u2Sentence1, units, "u2"), null);

  // 4. Ended unit 2: dir=-1 returns null (steps to unit 2's own last sentence),
  // while on last/ended unit 1 dir=1 crosses to unit 2 start with carryover context.
  const u2Ended = endUnit(u2Sentence1);
  assert.equal(planCrossUnitSentenceStep(-1, u2Ended, units, "u2"), null);
  assert.equal(planCrossUnitSentenceStep(1, u2Ended, units, "u2"), null);

  const u1LastSentence = loadTimeline(tl1, {
    startTokenIndex: tl1.sentences[1]!.startTokenIndex,
  });
  const nextFromU1Last = planCrossUnitSentenceStep(1, u1LastSentence, units, "u1");
  assert.ok(nextFromU1Last);
  assert.equal(nextFromU1Last.unit.unitId, "u2");
  assert.equal(nextFromU1Last.startTarget, 0);
  assert.deepEqual(nextFromU1Last.carryoverContext, [
    { kind: "text", text: "First unit closing." },
  ]);

  const u1Ended = endUnit(u1LastSentence);
  const nextFromU1Ended = planCrossUnitSentenceStep(1, u1Ended, units, "u1");
  assert.ok(nextFromU1Ended);
  assert.equal(nextFromU1Ended.unit.unitId, "u2");
  assert.equal(nextFromU1Ended.startTarget, 0);
});

test("player_view + app: stepping Next into a unit and then Next within it retains dimmed carryover context", () => {
  const units: CatalogNodeRecord[] = [
    {
      pluginId: "text",
      nodeId: "u1",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Unit 1",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u1",
      origin: "remote",
      pluginRef: "u1",
    },
    {
      pluginId: "text",
      nodeId: "u2",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Unit 2",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u2",
      origin: "remote",
      pluginRef: "u2",
    },
  ];
  const tl1 = makeTwoSentenceTimeline(
    "u1",
    "First unit opening.",
    "First unit closing.",
  );
  const tl2 = makeTwoSentenceTimeline(
    "u2",
    "Second unit opening.",
    "Second unit closing.",
  );

  // 1. Cross from ended Unit 1 to start of Unit 2.
  const u1Ended = endUnit(
    loadTimeline(tl1, { startTokenIndex: tl1.sentences[1]!.startTokenIndex }),
  );
  const crossPlan = planCrossUnitSentenceStep(1, u1Ended, units, "u1");
  assert.ok(crossPlan);
  assert.equal(crossPlan.startTarget, 0);
  assert.deepEqual(crossPlan.carryoverContext, [
    { kind: "text", text: "First unit closing." },
  ]);

  // 2. Unit 2 loads idle at token 0 with Unit 1's carryover context visible and transcript empty.
  const { prevContextWrap, prevContextText, transcriptContent, view } =
    setupPlayerView();
  let u2State = loadTimeline(tl2, {
    startTokenIndex: 0,
    exposeWordBeforePlaying: false,
  });
  view.setCarryoverContext(crossPlan.carryoverContext);
  view.renderTimeline(tl2, u2State);
  assert.equal(prevContextWrap.hidden, false);
  assert.equal(prevContextText.textContent, "First unit closing.");
  assert.equal(transcriptContent.textContent, "");

  // 3. Pressing Next again stays inside Unit 2 and reveals Unit 2's opening while preserving carryover.
  assert.equal(planCrossUnitSentenceStep(1, u2State, units, "u2"), null);
  u2State = commitPendingSeek(stepSentenceForward(u2State));
  view.setCarryoverContext(crossPlan.carryoverContext);
  view.renderTimeline(tl2, u2State);
  assert.equal(prevContextWrap.hidden, false);
  assert.equal(prevContextText.textContent, "First unit closing.");
  assert.deepEqual(
    [...transcriptContent.querySelectorAll(".word-token")].map(
      (el) => el.textContent ?? "",
    ),
    ["Second", "unit", "opening."],
  );
});

function makePointerEvent(
  doc: Document,
  type: string,
  init: {
    pointerId?: number;
    pointerType?: string;
    button?: number;
    clientY?: number;
  } = {},
): Event {
  const ev = new (doc.defaultView?.Event ?? Event)(type, {
    bubbles: true,
    cancelable: true,
  });
  Object.assign(ev, {
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? "mouse",
    button: init.button ?? 0,
    clientY: init.clientY ?? 0,
  });
  return ev;
}

test("styles.css: transcript viewport disables user selection and browser touch/overscroll", () => {
  const cssPath = path.resolve(process.cwd(), "web/styles.css");
  const css = fs.readFileSync(cssPath, "utf8");
  const viewportMatch = css.match(/#transcript-viewport\s*\{([^}]*)\}/);
  assert.ok(viewportMatch?.[1], "Missing #transcript-viewport rule");
  assert.match(viewportMatch[1], /user-select:\s*none/);
  assert.match(viewportMatch[1], /-webkit-user-select:\s*none/);
  assert.match(viewportMatch[1], /overscroll-behavior-y:\s*none/);
  assert.match(viewportMatch[1], /touch-action:\s*none/);
});

test("player_view: prevents selection/drag, distinguishes mouse click from drag scrub, and avoids stuck pointer state", () => {
  const clicks: number[] = [];
  const scrubStarts: number[] = [];
  const scrubDeltas: number[] = [];
  let scrubEnds = 0;

  const { document, viewport, transcriptContent, view } = setupPlayerView({
    onTokenClick: (idx) => clicks.push(idx),
    onScrubStart: () => scrubStarts.push(scrubDeltas.length),
    onScrubMoveDeltaY: (dy) => scrubDeltas.push(dy),
    onScrubEnd: () => {
      scrubEnds += 1;
    },
  });

  const timeline = makePoetryTimeline();
  const state = endUnit(loadTimeline(timeline, { startTokenIndex: 0 }));
  view.renderTimeline(timeline, state);
  const firstWord = transcriptContent.querySelector(
    "[data-token-index]",
  ) as HTMLElement;
  assert.ok(firstWord);
  const wordIdx = Number(firstWord.dataset["tokenIndex"]);

  const EventCtor = document.defaultView?.Event ?? Event;

  // 1. selectstart & dragstart on viewport are canceled.
  const selectEv = new EventCtor("selectstart", {
    bubbles: true,
    cancelable: true,
  });
  firstWord.dispatchEvent(selectEv);
  assert.equal(selectEv.defaultPrevented, true);

  const dragEv = new EventCtor("dragstart", {
    bubbles: true,
    cancelable: true,
  });
  firstWord.dispatchEvent(dragEv);
  assert.equal(dragEv.defaultPrevented, true);

  // 2. Plain mouse click (< SCRUB_PX_PER_WORD) invokes onTokenClick without scrubbing.
  firstWord.dispatchEvent(
    makePointerEvent(document, "pointerdown", { clientY: 100 }),
  );
  firstWord.dispatchEvent(
    makePointerEvent(document, "pointermove", { clientY: 102 }),
  );
  firstWord.dispatchEvent(
    makePointerEvent(document, "pointerup", { clientY: 102 }),
  );
  firstWord.dispatchEvent(
    new EventCtor("click", { bubbles: true, cancelable: true }),
  );
  assert.deepEqual(clicks, [wordIdx]);
  assert.equal(scrubStarts.length, 0);
  assert.equal(scrubEnds, 0);
  assert.equal(viewport.classList.contains("is-scrubbing"), false);

  // 3. Mouse drag >= SCRUB_PX_PER_WORD toggles is-scrubbing, runs callbacks, suppresses trailing click,
  // and leaves subsequent plain click working.
  firstWord.dispatchEvent(
    makePointerEvent(document, "pointerdown", { clientY: 100 }),
  );
  firstWord.dispatchEvent(
    makePointerEvent(document, "pointermove", {
      clientY: 100 + SCRUB_PX_PER_WORD + 2,
    }),
  );
  assert.equal(viewport.classList.contains("is-scrubbing"), true);
  assert.equal(scrubStarts.length, 1);
  assert.deepEqual(scrubDeltas, [SCRUB_PX_PER_WORD + 2]);

  firstWord.dispatchEvent(
    makePointerEvent(document, "pointerup", {
      clientY: 100 + SCRUB_PX_PER_WORD + 2,
    }),
  );
  assert.equal(viewport.classList.contains("is-scrubbing"), false);
  assert.equal(scrubEnds, 1);

  // Trailing click right after drag scrub is suppressed.
  firstWord.dispatchEvent(
    new EventCtor("click", { bubbles: true, cancelable: true }),
  );
  assert.deepEqual(clicks, [wordIdx]);

  // Next plain click triggers onTokenClick normally.
  firstWord.dispatchEvent(
    new EventCtor("click", { bubbles: true, cancelable: true }),
  );
  assert.deepEqual(clicks, [wordIdx, wordIdx]);

  // 4. Releasing pointer on document before scrub activates clears activePointerId cleanly.
  viewport.dispatchEvent(
    makePointerEvent(document, "pointerdown", { pointerId: 7, clientY: 50 }),
  );
  document.dispatchEvent(
    makePointerEvent(document, "pointerup", { pointerId: 7, clientY: 50 }),
  );
  viewport.dispatchEvent(
    makePointerEvent(document, "pointermove", {
      pointerId: 7,
      clientY: 50 + SCRUB_PX_PER_WORD + 10,
    }),
  );
  assert.equal(scrubStarts.length, 1);
  assert.equal(viewport.classList.contains("is-scrubbing"), false);

  // 5. Clicking a button inside viewport (e.g. empty-state CTA) does not initiate scrub.
  const emptyBtn = document.getElementById("empty-btn") as HTMLElement;
  emptyBtn.dispatchEvent(
    makePointerEvent(document, "pointerdown", { pointerId: 9, clientY: 50 }),
  );
  viewport.dispatchEvent(
    makePointerEvent(document, "pointermove", {
      pointerId: 9,
      clientY: 50 + SCRUB_PX_PER_WORD + 10,
    }),
  );
  assert.equal(scrubStarts.length, 1);
  assert.equal(viewport.classList.contains("is-scrubbing"), false);
});

test("app: resolves desktop keyboard navigation actions, Home behavior, and cross-unit word steps", () => {
  // 1. Key resolution (unmodified keys map cleanly; modifier combos & unknown keys return null)
  assert.equal(resolvePlayerNavKeyAction({ key: "ArrowLeft" }), "word-prev");
  assert.equal(resolvePlayerNavKeyAction({ key: "ArrowRight" }), "word-next");
  assert.equal(resolvePlayerNavKeyAction({ key: "PageUp" }), "sentence-prev");
  assert.equal(resolvePlayerNavKeyAction({ key: "PageDown" }), "sentence-next");
  assert.equal(resolvePlayerNavKeyAction({ key: "Home" }), "home");
  assert.equal(resolvePlayerNavKeyAction({ key: "End" }), "end");
  assert.equal(resolvePlayerNavKeyAction({ key: "ArrowLeft", altKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: "ArrowRight", ctrlKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: "Home", metaKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: "PageDown", shiftKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: " " }), "toggle-play-pause");
  assert.equal(resolvePlayerNavKeyAction({ key: "Spacebar" }), "toggle-play-pause");
  assert.equal(resolvePlayerNavKeyAction({ key: " ", shiftKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: " ", ctrlKey: true }), null);
  assert.equal(resolvePlayerNavKeyAction({ key: "Space" }), null);

  const spaceDom = parseHTML(`
    <div>
      <button id="settings-btn" type="button">Settings</button>
      <button id="play-pause-btn" type="button"><svg id="play-icon"></svg></button>
      <div id="transcript"><span class="word-token">Hello</span></div>
    </div>
  `).document;
  assert.equal(isSpaceInteractiveControl(spaceDom.getElementById("settings-btn")), true);
  assert.equal(isSpaceInteractiveControl(spaceDom.getElementById("play-pause-btn")), false);
  assert.equal(isSpaceInteractiveControl(spaceDom.getElementById("play-icon")), false);
  assert.equal(isSpaceInteractiveControl(spaceDom.querySelector(".word-token")), false);

  // 2. last-word resolution & Home decision logic
  const tl1 = makeTwoSentenceTimeline(
    "u1",
    "First unit opening.",
    "First unit closing.",
  );
  const tl2 = makeTwoSentenceTimeline(
    "u2",
    "Second unit opening.",
    "Second unit closing.",
  );
  const expectedU1LastWord =
    tl1.wordTokenIndices[tl1.wordTokenIndices.length - 1]!;
  assert.equal(resolveUnitStartTokenIndex(tl1, "last-word"), expectedU1LastWord);
  assert.equal(resolveUnitStartTokenIndex(tl1, "end"), expectedU1LastWord);

  const u2AtStart = loadTimeline(tl2, { startTokenIndex: 0 });
  assert.equal(shouldHomeStepToPreviousUnit(u2AtStart), true);
  assert.equal(shouldEndStepToNextUnit(u2AtStart), false);

  const u2AfterWordHeard = {
    ...play(u2AtStart),
    heardThroughIndex: 0,
  };
  assert.equal(shouldHomeStepToPreviousUnit(u2AfterWordHeard), false);
  assert.equal(shouldEndStepToNextUnit(u2AfterWordHeard), false);

  const u2Mid = loadTimeline(tl2, { startTokenIndex: 2 });
  assert.equal(shouldHomeStepToPreviousUnit(u2Mid), false);
  assert.equal(shouldHomeStepToPreviousUnit(endUnit(u2Mid)), false);
  assert.equal(shouldEndStepToNextUnit(u2Mid), false);
  assert.equal(shouldEndStepToNextUnit(endUnit(u2Mid)), true);

  const emptyTl = compileUnitTimeline(
    {
      schemaVersion: 1,
      pluginId: "test",
      unitId: "empty",
      parserVersion: 1,
      language: "en",
      title: "Empty",
      role: "bodymatter",
      blocks: [],
      warnings: [],
    },
    { paragraphSeparator: "==", poetryLineSeparator: "<AA>" },
  );
  assert.equal(shouldEndStepToNextUnit(createPlaybackState(emptyTl)), true);

  const u2ResetHome = jumpToUnitStart(u2Mid, 1000);
  assert.equal(shouldHomeStepToPreviousUnit(u2ResetHome), true);
  assert.ok(u2ResetHome.undoState !== null);
  assert.equal(endUnit(u2ResetHome).undoState, null);

  // 3. Cross-unit word stepping
  const units: CatalogNodeRecord[] = [
    {
      pluginId: "text",
      nodeId: "u1",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Unit 1",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u1",
      origin: "remote",
      pluginRef: "u1",
    },
    {
      pluginId: "text",
      nodeId: "u2",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Unit 2",
      workId: "w1",
      workTitle: "Work 1",
      unitId: "u2",
      origin: "remote",
      pluginRef: "u2",
    },
  ];

  // From word 0 of unit 2, ArrowLeft crosses to last-word of unit 1 with null carryover.
  const wordPrevCross = planCrossUnitWordStep(-1, u2AtStart, units, "u2");
  assert.ok(wordPrevCross);
  assert.equal(wordPrevCross.unit.unitId, "u1");
  assert.equal(wordPrevCross.startTarget, "last-word");
  assert.equal(wordPrevCross.carryoverContext, null);

  // From word 0 of unit 1 (first unit), ArrowLeft returns null.
  const u1AtStart = loadTimeline(tl1, { startTokenIndex: 0 });
  assert.equal(planCrossUnitWordStep(-1, u1AtStart, units, "u1"), null);

  // On ended unit 1, ArrowRight crosses to unit 2 token 0 with carryover context.
  const u1Ended = endUnit(u1AtStart);
  const wordNextCross = planCrossUnitWordStep(1, u1Ended, units, "u1");
  assert.ok(wordNextCross);
  assert.equal(wordNextCross.unit.unitId, "u2");
  assert.equal(wordNextCross.startTarget, 0);
  assert.deepEqual(wordNextCross.carryoverContext, [
    { kind: "text", text: "First unit closing." },
  ]);

  // While playing on the last word of unit 1 (with exposeWordBeforePlaying: false), ArrowRight crosses immediately.
  const u1PlayingLast = play(loadTimeline(tl1, { startTokenIndex: tl1.wordTokenIndices.at(-1)! }));
  const playingCross = planCrossUnitWordStep(1, u1PlayingLast, units, "u1");
  assert.ok(playingCross);
  assert.equal(playingCross.unit.unitId, "u2");
  assert.equal(playingCross.startTarget, 0);

  // On ended unit 2 (last unit), ArrowRight returns null.
  assert.equal(planCrossUnitWordStep(1, endUnit(u2Mid), units, "u2"), null);
});

test("index.html: undo banner includes both Undo and Dismiss controls", () => {
  const htmlPath = path.resolve(process.cwd(), "web/index.html");
  const { document } = parseHTML(fs.readFileSync(htmlPath, "utf8"));
  const banner = document.getElementById("undo-banner");
  assert.ok(banner, "Missing #undo-banner");
  assert.ok(banner.querySelector("#undo-btn"), "Missing #undo-btn inside #undo-banner");
  assert.ok(
    banner.querySelector("#undo-dismiss-btn"),
    "Missing #undo-dismiss-btn inside #undo-banner",
  );
});

test("player_view & location_picker: adaptive topBarNavDepth (0/1/2) and aligned edition switcher", () => {
  const { document } = parseHTML(`
    <div>
      <div id="viewport"><div id="prev-wrap" hidden><div id="prev-text"></div></div><div id="empty" hidden></div><div id="transcript"></div></div>
      <span id="time-progress"></span><span id="thread-progress"></span><span id="sentence-progress"></span><span id="mute-indicator" hidden></span>
      <button id="play-pause-btn" type="button"><svg id="play-icon"></svg><svg id="pause-icon" hidden></svg></button>
      <button id="prev-sentence-btn" type="button"></button><button id="next-sentence-btn" type="button"></button>
      <button id="unit-start-btn" type="button"></button>
      <header id="top-bar" data-nav-depth="0">
        <button id="location-btn" type="button"><span id="location-label" class="top-select-display"></span></button>
        <span id="top-outer-group-select-wrap" class="top-select-wrap" hidden>
          <span id="top-outer-group-select-display" class="top-select-display" aria-hidden="true"></span>
          <select id="top-outer-group-select" hidden></select>
        </span>
        <span id="top-group-select-wrap" class="top-select-wrap" hidden>
          <span id="top-group-select-display" class="top-select-display" aria-hidden="true"></span>
          <select id="top-group-select" hidden></select>
        </span>
        <div id="unit-step-group" hidden>
          <button id="prev-unit-btn" type="button"></button>
          <span id="top-unit-select-wrap" class="top-select-wrap" hidden>
            <span id="top-unit-select-display" class="top-select-display" aria-hidden="true"></span>
            <select id="top-unit-select" hidden></select>
          </span>
          <button id="next-unit-btn" type="button"></button>
        </div>
      </header>
      <div id="wake-lock-badge" hidden></div><div id="auth-banner" hidden><span id="auth-msg"></span></div>
      <div id="error-banner" hidden><span id="error-msg"></span></div><div id="undo-banner" hidden><span id="undo-msg"></span></div>
      <div id="location-backdrop" hidden></div>
      <div id="location-modal" hidden>
        <button id="location-close-btn" type="button">Close</button>
        <input id="location-search-input" type="search" />
        <div id="location-breadcrumb"></div>
        <div id="location-tree"></div>
      </div>
    </div>
  `);
  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const topBar = byId<HTMLElement>("top-bar");
  const locationBtn = byId<HTMLButtonElement>("location-btn");
  const topOuterGroupWrap = byId<HTMLElement>("top-outer-group-select-wrap");
  const topOuterGroupDisplay = byId<HTMLElement>("top-outer-group-select-display");
  const topOuterGroupSelect = byId<HTMLSelectElement>("top-outer-group-select");
  const topGroupWrap = byId<HTMLElement>("top-group-select-wrap");
  const topGroupDisplay = byId<HTMLElement>("top-group-select-display");
  const topGroupSelect = byId<HTMLSelectElement>("top-group-select");
  const topUnitWrap = byId<HTMLElement>("top-unit-select-wrap");
  const topUnitDisplay = byId<HTMLElement>("top-unit-select-display");
  const topUnitSelect = byId<HTMLSelectElement>("top-unit-select");
  const unitStepGroup = byId<HTMLElement>("unit-step-group");

  const view = new PlayerView(
    {
      viewport: byId("viewport"),
      prevContextWrap: byId("prev-wrap"),
      prevContextText: byId("prev-text"),
      emptyState: byId("empty"),
      transcriptContent: byId("transcript"),
      timeProgress: byId("time-progress"),
      threadProgress: byId("thread-progress"),
      sentenceProgress: byId("sentence-progress"),
      muteIndicator: byId("mute-indicator"),
      playPauseBtn: byId("play-pause-btn"),
      playIcon: byId("play-icon"),
      pauseIcon: byId("pause-icon"),
      prevSentenceBtn: byId("prev-sentence-btn"),
      nextSentenceBtn: byId("next-sentence-btn"),
      unitStartBtn: byId("unit-start-btn"),
      prevUnitBtn: byId("prev-unit-btn"),
      nextUnitBtn: byId("next-unit-btn"),
      topBar,
      locationLabel: byId("location-label"),
      locationBtn,
      topOuterGroupSelect,
      topGroupSelect,
      topUnitSelect,
      unitStepGroup,
      wakeLockBadge: byId("wake-lock-badge"),
      authBanner: byId("auth-banner"),
      authBannerMessage: byId("auth-msg"),
      errorBanner: byId("error-banner"),
      errorMessage: byId("error-msg"),
      undoBanner: byId("undo-banner"),
      undoMessage: byId("undo-msg"),
    },
    { onTokenClick: () => {}, onScrubStart: () => {}, onScrubMoveDeltaY: () => {}, onScrubEnd: () => {} },
  );

  const flatNodes: CatalogNodeRecord[] = [
    { pluginId: "p", nodeId: "w::u1", parentId: null, orderIndex: 0, kind: "unit", title: "Part 1", workId: "w", workTitle: "Flat", unitId: "u1", origin: "remote", pluginRef: "u1" },
    { pluginId: "p", nodeId: "w::u2", parentId: null, orderIndex: 1, kind: "unit", title: "Part 2", workId: "w", workTitle: "Flat", unitId: "u2", origin: "remote", pluginRef: "u2" },
  ];
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 0 }, flatNodes, "u1"), "Flat", "u1", "Part 1", "Thread");
  assert.equal(byId("location-label").textContent, "Flat — Part 1");
  assert.equal(byId("location-label").querySelector(".title-ellipsis-prefix")?.textContent, "Flat — Part");
  assert.equal(byId("location-label").querySelector(".title-ellipsis-suffix")?.textContent, " 1");
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 0 }, [flatNodes[0]!], "u1"), "Ozymandias", "u1", "Ozymandias", "Ozymandias");
  assert.equal(byId("location-label").textContent, "Ozymandias");
  assert.equal(topBar.getAttribute("data-nav-depth"), "0");
  assert.equal(locationBtn.hidden, false);
  assert.equal(topOuterGroupSelect.hidden, true);
  assert.equal(topOuterGroupWrap.hidden, true);
  assert.equal(topOuterGroupDisplay.textContent, "");
  assert.equal(topGroupSelect.hidden, true);
  assert.equal(topGroupWrap.hidden, true);
  assert.equal(topUnitSelect.hidden, true);
  assert.equal(topUnitWrap.hidden, true);
  assert.equal(unitStepGroup.hidden, true);

  const threeLevelNodes: CatalogNodeRecord[] = [
    { pluginId: "p", nodeId: "w1", parentId: null, orderIndex: 0, kind: "group", title: "Week 1", workId: "w", workTitle: "Plan", origin: "remote", pluginRef: "w1" },
    { pluginId: "p", nodeId: "w1/d1", parentId: "w1", orderIndex: 1, kind: "group", title: "Day 1", workId: "w", workTitle: "Plan", origin: "remote", pluginRef: "w1/d1" },
    { pluginId: "p", nodeId: "w1/d1/0", parentId: "w1/d1", orderIndex: 2, kind: "unit", title: "Genesis 1–2", workId: "w", workTitle: "Plan", unitId: "u1", origin: "remote", pluginRef: "u1" },
    { pluginId: "p", nodeId: "w2", parentId: null, orderIndex: 3, kind: "group", title: "Week 2", workId: "w", workTitle: "Plan", origin: "remote", pluginRef: "w2" },
    { pluginId: "p", nodeId: "w2/d1", parentId: "w2", orderIndex: 4, kind: "group", title: "Day 1", workId: "w", workTitle: "Plan", origin: "remote", pluginRef: "w2/d1" },
    { pluginId: "p", nodeId: "w2/d1/0", parentId: "w2/d1", orderIndex: 5, kind: "unit", title: "Mark 1", workId: "w", workTitle: "Plan", unitId: "u2", origin: "remote", pluginRef: "u2" },
  ];
  view.setTopBarNavigation(
    buildTopBarNavModel({ topBarNavDepth: 3 }, threeLevelNodes, "u2"),
    "Plan",
    "u2",
    "Mark 1",
    "Plan",
  );
  assert.equal(topBar.getAttribute("data-nav-depth"), "3");
  assert.equal(topOuterGroupSelect.hidden, false);
  assert.equal(topOuterGroupWrap.hidden, false);
  assert.equal(topOuterGroupDisplay.textContent, "Week 2");
  assert.equal(topOuterGroupSelect.options.length, 2);
  assert.equal(topGroupSelect.hidden, false);
  assert.equal(topUnitSelect.options.length, 1);

  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 1 }, flatNodes, "u2"), "Flat", "u2", "Part 2", "Thread");
  assert.equal(topBar.getAttribute("data-nav-depth"), "1");
  assert.equal(locationBtn.hidden, true);
  assert.equal(topGroupSelect.hidden, true);
  assert.equal(topGroupWrap.hidden, true);
  assert.equal(topUnitSelect.hidden, false);
  assert.equal(topUnitWrap.hidden, false);
  assert.equal(topUnitSelect.value, "u2");
  assert.equal(topUnitDisplay.textContent, "Part 2");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-prefix")?.textContent, "Part");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-suffix")?.textContent, " 2");

  // Long title without trailing numeral renders solely in prefix so standard trailing ellipsis applies.
  const whiteCompanyNodes: CatalogNodeRecord[] = [
    { pluginId: "p", nodeId: "w::u1", parentId: null, orderIndex: 0, kind: "unit", title: "THE WHITE COMPANY", workId: "w", workTitle: "The White Company", unitId: "u1", origin: "remote", pluginRef: "u1" },
    { pluginId: "p", nodeId: "w::u2", parentId: null, orderIndex: 1, kind: "unit", title: "Chapter XIV", workId: "w", workTitle: "The White Company", unitId: "u2", origin: "remote", pluginRef: "u2" },
  ];
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 1 }, whiteCompanyNodes, "u1"), "The White Company", "u1", "THE WHITE COMPANY", "Thread");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-prefix")?.textContent, "THE WHITE COMPANY");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-suffix"), null);
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 1 }, whiteCompanyNodes, "u2"), "The White Company", "u2", "Chapter XIV", "Thread");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-prefix")?.textContent, "Chapter");
  assert.equal(topUnitDisplay.querySelector(".title-ellipsis-suffix")?.textContent, " XIV");

  // Depth 2 without groups collapses to single-level layout ("1").
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 2 }, flatNodes, "u2"), "Flat", "u2", "Part 2", "Thread");
  assert.equal(topBar.getAttribute("data-nav-depth"), "1");

  const twoLevelNodes: CatalogNodeRecord[] = [
    { pluginId: "p", nodeId: "w::g1", parentId: null, orderIndex: 0, kind: "group", title: "Gen", workId: "w", workTitle: "Bible", origin: "remote", pluginRef: "gen" },
    { pluginId: "p", nodeId: "w::gen1", parentId: "w::g1", orderIndex: 1, kind: "unit", title: "1", workId: "w", workTitle: "Bible", unitId: "gen1", origin: "remote", pluginRef: "gen1" },
    { pluginId: "p", nodeId: "w::g2", parentId: null, orderIndex: 2, kind: "group", title: "Exod", workId: "w", workTitle: "Bible", origin: "remote", pluginRef: "exod" },
    { pluginId: "p", nodeId: "w::exod1", parentId: "w::g2", orderIndex: 3, kind: "unit", title: "1", workId: "w", workTitle: "Bible", unitId: "exod1", origin: "remote", pluginRef: "exod1" },
  ];
  view.setTopBarNavigation(buildTopBarNavModel({ topBarNavDepth: 2 }, twoLevelNodes, "exod1"), "Bible", "exod1", "1", "Thread");
  assert.equal(topBar.getAttribute("data-nav-depth"), "2");
  assert.equal(locationBtn.hidden, true);
  assert.equal(topGroupSelect.hidden, false);
  assert.equal(topGroupWrap.hidden, false);
  assert.equal(topGroupDisplay.textContent, "Exod");
  assert.equal(topUnitSelect.hidden, false);
  assert.equal(topUnitWrap.hidden, false);
  assert.equal(topGroupSelect.value, "w::g2");
  assert.equal(topUnitSelect.options.length, 1);

  const selectedEditions: Array<[string, string]> = [];
  const picker = new LocationPickerController({
    modal: byId("location-modal"),
    backdrop: byId("location-backdrop"),
    closeBtn: byId("location-close-btn"),
    searchInput: byId("location-search-input"),
    breadcrumbEl: byId("location-breadcrumb"),
    treeEl: byId("location-tree"),
    onSelectUnit: () => {},
    onSelectEdition: (pid, wid) => selectedEditions.push([pid, wid]),
  });
  const editions: LibraryWorkRecord[] = [
    { pluginId: "p", workId: "w1", workTitle: "W1", workRef: "w1", origin: "remote", acquisition: "on-demand", canonicalWorkId: "c1", editionLabel: "Ed1", topBarNavDepth: 2, addedAt: "2026-01-01T00:00:00Z" },
    { pluginId: "p", workId: "w2", workTitle: "W2", workRef: "w2", origin: "remote", acquisition: "on-demand", canonicalWorkId: "c1", editionLabel: "Ed2", topBarNavDepth: 2, addedAt: "2026-01-01T00:00:00Z" },
  ];
  picker.open(twoLevelNodes, "w1", "gen1", { alignedEditions: editions, activeWorkKey: "p\u0000w1" });
  const edSelect = byId("location-edition-select") as HTMLSelectElement;
  assert.equal(edSelect.value, "p\u0000w1");
  edSelect.options[0]!.selected = false;
  edSelect.options[1]!.selected = true;
  edSelect.dispatchEvent(new document.defaultView!.Event("change"));
  assert.deepEqual(selectedEditions, [["p", "w2"]]);
});

test("issue #23: computePlaybackControlsState and PlayerView reflect disabled state and inactive aria-labels across contexts and locales", () => {
  const { document } = parseHTML(`
    <div>
      <div id="viewport">
        <div id="prev-wrap" hidden><div id="prev-text"></div></div>
        <div id="empty" hidden></div>
        <div id="transcript"></div>
      </div>
      <span id="time-progress"></span>
      <span id="thread-progress"></span>
      <span id="sentence-progress"></span>
      <span id="mute-indicator" hidden></span>
      <button id="location-btn" type="button"><span id="location-label"></span></button>
      <button id="threads-btn" type="button"></button>
      <button id="prev-unit-btn" type="button"></button>
      <button id="next-unit-btn" type="button"></button>
      <button id="unit-start-btn" type="button"></button>
      <button id="prev-sentence-btn" type="button"></button>
      <button id="play-pause-btn" type="button">
        <svg id="play-icon"></svg><svg id="pause-icon" hidden></svg>
      </button>
      <button id="next-sentence-btn" type="button"></button>
      <div id="wake-lock-badge" hidden></div>
      <div id="auth-banner" hidden><span id="auth-msg"></span></div>
      <div id="error-banner" hidden><span id="error-msg"></span></div>
      <div id="undo-banner" hidden><span id="undo-msg"></span></div>
    </div>
  `);
  const byId = <T extends HTMLElement>(id: string): T =>
    document.getElementById(id) as T;

  const view = new PlayerView(
    {
      viewport: byId("viewport"),
      prevContextWrap: byId("prev-wrap"),
      prevContextText: byId("prev-text"),
      emptyState: byId("empty"),
      transcriptContent: byId("transcript"),
      timeProgress: byId("time-progress"),
      threadProgress: byId("thread-progress"),
      sentenceProgress: byId("sentence-progress"),
      muteIndicator: byId("mute-indicator"),
      playPauseBtn: byId("play-pause-btn"),
      playIcon: byId("play-icon"),
      pauseIcon: byId("pause-icon"),
      prevSentenceBtn: byId("prev-sentence-btn"),
      nextSentenceBtn: byId("next-sentence-btn"),
      unitStartBtn: byId("unit-start-btn"),
      prevUnitBtn: byId("prev-unit-btn"),
      nextUnitBtn: byId("next-unit-btn"),
      locationLabel: byId("location-label"),
      locationBtn: byId<HTMLButtonElement>("location-btn"),
      threadsBtn: byId<HTMLButtonElement>("threads-btn"),
      wakeLockBadge: byId("wake-lock-badge"),
      authBanner: byId("auth-banner"),
      authBannerMessage: byId("auth-msg"),
      errorBanner: byId("error-banner"),
      errorMessage: byId("error-msg"),
      undoBanner: byId("undo-banner"),
      undoMessage: byId("undo-msg"),
    },
    {
      onTokenClick: () => {},
      onScrubStart: () => {},
      onScrubMoveDeltaY: () => {},
      onScrubEnd: () => {},
    },
  );

  const emptyTimeline: UnitTimeline = {
    tokens: [],
    wordTokenIndices: [],
    sentences: [],
    totalDits: 0,
    totalKeyedDits: 0,
    totalSpaceDits: 0,
    totalWordSpaces: 0,
  };
  const timing: TimingParams = { charWpm: 20 };

  const enLocale = getLocale("en");
  const esLocale = getLocale("es");

  // 1. Empty / welcome screen in EN and ES: all contextual buttons disabled with explicit inactive aria-labels.
  for (const locale of [enLocale, esLocale]) {
    view.setLocale(locale);
    view.setLocationAndThreadLabels("", "", "", false, false);
    view.setShellButtonStates({ canChooseLocation: false, canOpenThreads: false });
    view.updateProgress(createPlaybackState(emptyTimeline), timing, false, 1);

    assert.equal(byId<HTMLButtonElement>("play-pause-btn").disabled, true);
    assert.equal(
      byId("play-pause-btn").getAttribute("aria-label"),
      locale.player.playUnavailableAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, true);
    assert.equal(
      byId("unit-start-btn").getAttribute("aria-label"),
      locale.player.unitStartUnavailableNoDocAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, true);
    assert.equal(
      byId("prev-sentence-btn").getAttribute("aria-label"),
      locale.player.prevSentenceUnavailableNoDocAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("next-sentence-btn").disabled, true);
    assert.equal(
      byId("next-sentence-btn").getAttribute("aria-label"),
      locale.player.nextSentenceUnavailableNoDocAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("prev-unit-btn").disabled, true);
    assert.equal(
      byId("prev-unit-btn").getAttribute("aria-label"),
      locale.player.prevUnitUnavailableAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("next-unit-btn").disabled, true);
    assert.equal(
      byId("next-unit-btn").getAttribute("aria-label"),
      locale.player.nextUnitUnavailableAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("location-btn").disabled, true);
    assert.equal(
      byId("location-btn").getAttribute("aria-label"),
      locale.player.locationUnavailableAriaLabel,
    );
    assert.equal(byId<HTMLButtonElement>("threads-btn").disabled, true);
    assert.equal(
      byId("threads-btn").getAttribute("aria-label"),
      locale.player.threadsUnavailableAriaLabel,
    );
  }

  view.setLocale(enLocale);

  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "test",
    unitId: "u1",
    parserVersion: 1,
    language: "en",
    title: "Chapter 1",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [{ kind: "text", text: "One two. Three four." }],
      },
    ],
    warnings: [],
  };
  const timeline = compileUnitTimeline(doc, {
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
  });

  // 2. Single-unit work at token 0 (idle): Play & Next Sentence enabled; Start & Prev Sentence disabled at start.
  let state = loadTimeline(timeline, { startTokenIndex: 0 });
  view.setLocationAndThreadLabels("Book", "Chapter 1", "Thread", false, false);
  view.setShellButtonStates({ canChooseLocation: true, canOpenThreads: true });
  view.updateProgress(state, timing, false, 1);

  assert.equal(byId<HTMLButtonElement>("location-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("threads-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("play-pause-btn").disabled, false);
  assert.equal(
    byId("play-pause-btn").getAttribute("aria-label"),
    enLocale.player.playAriaLabel,
  );
  assert.equal(byId<HTMLButtonElement>("next-sentence-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, true);
  assert.equal(
    byId("unit-start-btn").getAttribute("aria-label"),
    enLocale.player.unitStartUnavailableAtStartAriaLabel,
  );
  assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, true);
  assert.equal(
    byId("prev-sentence-btn").getAttribute("aria-label"),
    enLocale.player.prevSentenceUnavailableAtStartAriaLabel,
  );

  // 3. Unit 2 (hasPrevUnit=true) at token 0: Prev Sentence enabled (steps to previous unit), Start disabled.
  view.setLocationAndThreadLabels("Book", "Chapter 2", "Thread", true, false);
  view.updateProgress(state, timing, false, 1);
  assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, true);

  // 4. Playing & paused mid-unit: all 4 transport buttons enabled; aria-label toggles Pause <-> Play.
  view.setLocationAndThreadLabels("Book", "Chapter 1", "Thread", false, false);
  state = play(state);
  view.updateProgress(state, timing, false, 1);
  assert.equal(byId<HTMLButtonElement>("play-pause-btn").disabled, false);
  assert.equal(
    byId("play-pause-btn").getAttribute("aria-label"),
    enLocale.player.pauseAriaLabel,
  );
  assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("next-sentence-btn").disabled, false);

  state = commitPendingSeek(stepSentenceForward(pause(state)));
  view.updateProgress(state, timing, false, 1);
  assert.equal(
    byId("play-pause-btn").getAttribute("aria-label"),
    enLocale.player.playAriaLabel,
  );
  assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("next-sentence-btn").disabled, false);

  // 5. Ended on last unit (hasNextUnit=false): Next Sentence disabled with at-end aria-label; others enabled.
  const ended = endUnit(state);
  view.setLocationAndThreadLabels("Book", "Chapter 1", "Thread", false, false);
  view.updateProgress(ended, timing, false, 1);
  assert.equal(byId<HTMLButtonElement>("next-sentence-btn").disabled, true);
  assert.equal(
    byId("next-sentence-btn").getAttribute("aria-label"),
    enLocale.player.nextSentenceUnavailableAtEndAriaLabel,
  );
  assert.equal(byId<HTMLButtonElement>("play-pause-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("unit-start-btn").disabled, false);
  assert.equal(byId<HTMLButtonElement>("prev-sentence-btn").disabled, false);

  // 6. Ended with next unit available (hasNextUnit=true): Next Sentence enabled (can advance to next unit).
  assert.equal(computePlaybackControlsState(ended, false, true).nextSentence.enabled, true);
});

test("splitTrailingNumericSuffix separates trailing Arabic numbers and Roman numerals cleanly", () => {
  assert.deepEqual(splitTrailingNumericSuffix("Chapter 1"), {
    prefix: "Chapter",
    suffix: " 1",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Chapter 12."), {
    prefix: "Chapter",
    suffix: " 12.",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Section 3.2"), {
    prefix: "Section",
    suffix: " 3.2",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Book #4"), {
    prefix: "Book",
    suffix: " #4",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Flat — Part 1"), {
    prefix: "Flat — Part",
    suffix: " 1",
  });

  // Uppercase Roman numerals.
  assert.deepEqual(splitTrailingNumericSuffix("Chapter I"), {
    prefix: "Chapter",
    suffix: " I",
  });
  assert.deepEqual(splitTrailingNumericSuffix("CHAPTER XXXVI."), {
    prefix: "CHAPTER",
    suffix: " XXXVI.",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Capítulo XIV"), {
    prefix: "Capítulo",
    suffix: " XIV",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Act V"), {
    prefix: "Act",
    suffix: " V",
  });
  assert.deepEqual(splitTrailingNumericSuffix("Psalm CXIX"), {
    prefix: "Psalm",
    suffix: " CXIX",
  });

  // Lowercase Roman numerals preceded by structural keyword.
  assert.deepEqual(splitTrailingNumericSuffix("chapter iv"), {
    prefix: "chapter",
    suffix: " iv",
  });
  assert.deepEqual(splitTrailingNumericSuffix("part ii"), {
    prefix: "part",
    suffix: " ii",
  });

  // Standalone numbers/numerals, ordinary prose words, and trailing prose stay intact.
  for (const unchanged of [
    "13",
    "IV",
    "THE WHITE COMPANY",
    "The Civil War",
    "In the mix",
    "Chapter 12 — The Battle",
    "",
  ]) {
    assert.deepEqual(splitTrailingNumericSuffix(unchanged), {
      prefix: unchanged,
      suffix: "",
    });
  }
});

test("issue #25: resolveThreadTimingParams gates Farnsworth and additionalWordSpaceSec on trainingSpaceEnabled", () => {
  assert.deepEqual(
    resolveThreadTimingParams({
      wpm: 20,
      trainingSpaceEnabled: true,
      effectiveWpm: 12,
      additionalWordSpaceMs: 400,
    }),
    {
      charWpm: 20,
      effectiveWpm: 12,
      additionalWordSpaceSec: 0.4,
    },
  );
  assert.deepEqual(
    resolveThreadTimingParams({
      wpm: 20,
      trainingSpaceEnabled: false,
      effectiveWpm: 12,
      additionalWordSpaceMs: 400,
    }),
    {
      charWpm: 20,
      additionalWordSpaceSec: 0,
    },
  );
});

test("Issue #38: setTextHidden suppresses transcript and carryover text and restores on unhide", () => {
  const timeline = makePoetryTimeline();
  const { transcriptContent, prevContextWrap, view } = setupPlayerView();
  let state = loadTimeline(timeline, { exposeWordBeforePlaying: true });
  state = advanceReveal(state, 1.5, 0.15).state;

  view.setCarryoverContext([{ kind: "text", text: "Previous unit text." }]);
  view.renderTimeline(timeline, state);
  assert.ok(transcriptContent.textContent?.includes("I"));
  assert.equal(prevContextWrap.hidden, false);

  view.setTextHidden(true);
  assert.equal(transcriptContent.textContent, "");
  assert.equal(prevContextWrap.hidden, true);
  view.syncTranscript(state);
  assert.equal(transcriptContent.textContent, "");

  view.setTextHidden(false);
  view.renderTimeline(timeline, state);
  assert.ok(transcriptContent.textContent?.includes("I"));
  assert.equal(prevContextWrap.hidden, false);
});
