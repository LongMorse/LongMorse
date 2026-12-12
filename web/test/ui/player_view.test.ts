import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  advanceReveal,
  endUnit,
  loadTimeline,
  pause,
  play,
} from "../../src/core/playback.js";
import { compileUnitTimeline } from "../../src/core/timeline.js";
import type { LongMorseDocument, TimingParams } from "../../src/core/types.js";
import { buildPlaybackStartPlan } from "../../src/ui/app.js";
import {
  PlayerView,
  resolveHighlightedTokenIndex,
} from "../../src/ui/player_view.js";

function setupPlayerView(): {
  transcriptContent: HTMLElement;
  view: PlayerView;
} {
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
      <button id="play-pause-btn" type="button">Play</button>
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

  const byId = <T extends HTMLElement>(id: string): T =>
    document.getElementById(id) as T;

  const transcriptContent = byId<HTMLElement>("transcript");
  const view = new PlayerView(
    {
      viewport: byId("viewport"),
      prevContextWrap: byId("prev-wrap"),
      prevContextText: byId("prev-text"),
      emptyState: byId("empty"),
      transcriptContent,
      timeProgress: byId("time-progress"),
      threadProgress: byId("thread-progress"),
      sentenceProgress: byId("sentence-progress"),
      muteIndicator: byId("mute-indicator"),
      playPauseBtn: byId("play-pause-btn"),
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
      onTokenClick: () => {},
      onScrubStart: () => {},
      onScrubMoveDeltaY: () => {},
      onScrubEnd: () => {},
    },
  );

  return { transcriptContent, view };
}

function makePoetryTimeline() {
  const doc: LongMorseDocument = {
    schemaVersion: 1,
    pluginId: "longmorse-text",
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

test("player_view: word 0 is never highlighted before playing and highlight tracks revealed words", () => {
  const timeline = makePoetryTimeline();
  // Tokens: [0:"I", 1:"met", 2:"<AA>" separator, 3:"Who", 4:"said"]
  assert.equal(timeline.tokens[0]?.text, "I");
  assert.equal(timeline.tokens[2]?.kind, "separator");

  const { transcriptContent, view } = setupPlayerView();

  const tokenClasses = (tokenIdx: number): string[] => {
    const el = transcriptContent.querySelector(
      `[data-token-index="${tokenIdx}"]`,
    );
    assert.ok(el, `expected span for token ${tokenIdx}`);
    return [...el.classList];
  };

  // 1. Idle (after-word default): word 0 must be hidden and NOT highlighted.
  let state = loadTimeline(timeline, { exposeWordBeforePlaying: false });
  view.renderTimeline(timeline, state);
  assert.equal(state.status, "idle");
  assert.equal(state.revealedThroughIndex, -1);
  assert.ok(tokenClasses(0).includes("is-hidden-word"));
  assert.ok(!tokenClasses(0).includes("is-current"));
  assert.ok(!tokenClasses(0).includes("is-revealed"));

  // 2. Idle with exposeWordBeforePlaying: word 0 may be revealed, still NOT highlighted.
  const idleExposed = loadTimeline(timeline, { exposeWordBeforePlaying: true });
  view.renderTimeline(timeline, idleExposed);
  assert.ok(tokenClasses(0).includes("is-revealed"));
  assert.ok(!tokenClasses(0).includes("is-current"));
  assert.ok(!tokenClasses(0).includes("is-hidden-word"));

  // 3. Playing before any word is revealed: nothing highlighted or revealed.
  state = play(state);
  view.updateTokenHighlights(state);
  assert.ok(tokenClasses(0).includes("is-hidden-word"));
  assert.ok(!tokenClasses(0).includes("is-current"));

  // 4. Advance reveal past word 0 ("I"): word 0 becomes current, word 1 stays hidden.
  state = {
    ...state,
    scheduledTokenEnds: [{ tokenIndex: 0, endSec: 0.2 }],
  };
  state = advanceReveal(state, 0.4, 0.15).state;
  view.updateTokenHighlights(state);
  assert.ok(tokenClasses(0).includes("is-current"));
  assert.ok(!tokenClasses(0).includes("is-hidden-word"));
  assert.ok(tokenClasses(1).includes("is-hidden-word"));

  // 5. Advance reveal across separator token 2: highlight remains on last revealed word (1:"met"), not stuck or dropped.
  state = {
    ...state,
    scheduledTokenEnds: [
      { tokenIndex: 0, endSec: 0.2 },
      { tokenIndex: 1, endSec: 0.5 },
      { tokenIndex: 2, endSec: 0.9 },
    ],
  };
  state = advanceReveal(state, 1.1, 0.15).state;
  view.updateTokenHighlights(state);
  assert.equal(state.revealedThroughIndex, 2);
  assert.ok(tokenClasses(0).includes("is-revealed"));
  assert.ok(!tokenClasses(0).includes("is-current"));
  assert.ok(tokenClasses(1).includes("is-current"));
  assert.ok(tokenClasses(3).includes("is-hidden-word"));

  // 6. Pause mid-reading after separator 2: target is word 3, revealedThroughIndex is 2 -> word 1 is highlighted, word 3 stays hidden.
  state = pause(state);
  view.updateTokenHighlights(state);
  assert.equal(state.status, "paused");
  assert.equal(state.targetTokenIndex, 3);
  assert.equal(state.revealedThroughIndex, 2);
  assert.ok(tokenClasses(0).includes("is-revealed"));
  assert.ok(tokenClasses(1).includes("is-current"));
  assert.ok(tokenClasses(3).includes("is-hidden-word"));

  // 7. Ended state: all words are revealed and none is highlighted as current.
  state = endUnit(state);
  view.updateTokenHighlights(state);
  assert.equal(resolveHighlightedTokenIndex(state, [0, 1, 3, 4]), null);
  for (const idx of [0, 1, 3, 4]) {
    assert.ok(tokenClasses(idx).includes("is-revealed"));
    assert.ok(!tokenClasses(idx).includes("is-current"));
    assert.ok(!tokenClasses(idx).includes("is-hidden-word"));
  }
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

  // Seek / Sentence step while playing: no lead-in, NO == == transition prefix.
  const seekPlan = buildPlaybackStartPlan("==", timing, {
    includeIdleLeadIn: false,
  });
  assert.equal(seekPlan.includeIdleLeadIn, false);
  assert.equal(seekPlan.resetAutoAdvanceCount, true);
  assert.equal(seekPlan.transition, undefined);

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
