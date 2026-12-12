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
import { PlayerView } from "../../src/ui/player_view.js";

function setupPlayerView(): {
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
        <div id="empty" hidden></div>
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

  const transcriptContent = byId<HTMLElement>("transcript");
  const playPauseBtn = byId<HTMLButtonElement>("play-pause-btn");
  const playIcon = byElement("play-icon");
  const pauseIcon = byElement("pause-icon");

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
      onTokenClick: () => {},
      onScrubStart: () => {},
      onScrubMoveDeltaY: () => {},
      onScrubEnd: () => {},
    },
  );

  return { transcriptContent, playPauseBtn, playIcon, pauseIcon, view };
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
