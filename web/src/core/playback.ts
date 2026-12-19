import { resolveTiming } from "./morse.js";
import {
  CatalogNodeRecord,
  ScheduledTokenEnd,
  ScheduledTokenStart,
  TimingParams,
  TranscriptRun,
  UnitTimeline,
} from "./types.js";

export type PlaybackStatus =
  | "idle"
  | "playing"
  | "paused"
  | "scrubbing"
  | "ended";

export const SCRUB_PX_PER_WORD = 18;
export const BACK_TAP_WINDOW_MS = 1500;
export const SENTENCE_RESTART_THRESHOLD_SEC = 1.5;
export const UNDO_DURATION_MS = 5000;

export interface UndoState {
  priorTokenIndex: number;
  expiresAtMs: number;
}

export interface PlaybackState {
  sessionEpoch: number;
  timeline: UnitTimeline;
  status: PlaybackStatus;
  targetTokenIndex: number;
  segmentStartTokenIndex: number;
  heardThroughIndex: number;
  revealedThroughIndex: number;
  exposeWordBeforePlaying: boolean;
  scheduledTokenStarts: ScheduledTokenStart[];
  scheduledTokenEnds: ScheduledTokenEnd[];
  schedulerComplete: boolean;
  pendingTargetTokenIndex: number | null;
  lastBackTapMs: number | null;
  undoState: UndoState | null;
  wasPlayingBeforeScrub: boolean;
}

export interface LoadTimelineOptions {
  startTokenIndex?: number;
  autoplay?: boolean;
  previousEpoch?: number;
  exposeWordBeforePlaying?: boolean;
  holdInitialReveal?: boolean;
}

export interface AdvanceRevealResult {
  state: PlaybackState;
  revealedChanged: boolean;
  heardChanged: boolean;
  audioEnded: boolean;
  unitEnded: boolean;
  elapsedSinceLastAudioSec: number;
}

export interface ScrubStartResult {
  state: PlaybackState;
  startWordPos: number;
}

export interface ProgressInfo {
  elapsedSec: number;
  totalSec: number;
  percent: number;
  currentSentence: number;
  totalSentences: number;
  elapsedFormatted: string;
  totalFormatted: string;
}

function clampTokenIndex(timeline: UnitTimeline, index: number): number {
  if (timeline.tokens.length === 0) {
    return 0;
  }
  const intIdx = Number.isFinite(index) ? Math.trunc(index) : 0;
  return Math.max(0, Math.min(timeline.tokens.length - 1, intIdx));
}

function initialRevealedIndex(
  timeline: UnitTimeline,
  targetTokenIndex: number,
  exposeWordBeforePlaying: boolean,
): number {
  if (!exposeWordBeforePlaying || timeline.tokens.length === 0) {
    return targetTokenIndex - 1;
  }
  return Math.min(timeline.tokens.length - 1, targetTokenIndex);
}

function findNextWordTokenIndex(
  timeline: UnitTimeline,
  fromIndex: number,
): number | null {
  const start = Math.max(0, Math.trunc(fromIndex));
  for (let i = start; i < timeline.tokens.length; i++) {
    const tok = timeline.tokens[i];
    if (tok && (tok.kind === "header" || tok.kind === "word")) {
      return i;
    }
  }
  return null;
}

function findNearestWordPos(
  wordTokenIndices: readonly number[],
  tokenIndex: number,
): number {
  if (wordTokenIndices.length === 0) {
    return 0;
  }
  let lo = 0;
  let hi = wordTokenIndices.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const val = wordTokenIndices[mid];
    if (val === undefined) {
      break;
    }
    if (val === tokenIndex) {
      return mid;
    }
    if (val < tokenIndex) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function snapTokenToWord(timeline: UnitTimeline, tokenIndex: number): number {
  if (timeline.wordTokenIndices.length === 0) {
    return 0;
  }
  const pos = findNearestWordPos(timeline.wordTokenIndices, tokenIndex);
  return timeline.wordTokenIndices[pos] ?? 0;
}

export function loadTimeline(
  timeline: UnitTimeline,
  options: LoadTimelineOptions = {},
): PlaybackState {
  const startTokenIndex = clampTokenIndex(
    timeline,
    options.startTokenIndex ?? 0,
  );
  const autoplay = options.autoplay ?? false;
  const previousEpoch = options.previousEpoch ?? 0;
  const exposeWordBeforePlaying = options.exposeWordBeforePlaying ?? false;
  const status: PlaybackStatus = autoplay
    ? "playing"
    : startTokenIndex > 0
      ? "paused"
      : "idle";

  return {
    sessionEpoch: previousEpoch + 1,
    timeline,
    status,
    targetTokenIndex: startTokenIndex,
    segmentStartTokenIndex: startTokenIndex,
    heardThroughIndex: startTokenIndex - 1,
    revealedThroughIndex: options.holdInitialReveal
      ? -1
      : initialRevealedIndex(
          timeline,
          startTokenIndex,
          exposeWordBeforePlaying,
        ),
    exposeWordBeforePlaying,
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: null,
    wasPlayingBeforeScrub: false,
  };
}

export function createPlaybackState(
  timeline: UnitTimeline,
  startTokenIndex = 0,
): PlaybackState {
  return loadTimeline(timeline, { startTokenIndex, autoplay: false });
}

export function isCurrentEpoch(state: PlaybackState, epoch: number): boolean {
  return state.sessionEpoch === epoch;
}

export function recordScheduledWindow(
  state: PlaybackState,
  epoch: number,
  tokenEnds: readonly ScheduledTokenEnd[],
  completed: boolean,
  tokenStarts: readonly ScheduledTokenStart[] = [],
): PlaybackState {
  if (!isCurrentEpoch(state, epoch) || state.status !== "playing") {
    return state;
  }
  return {
    ...state,
    scheduledTokenStarts:
      tokenStarts.length > 0
        ? [...state.scheduledTokenStarts, ...tokenStarts]
        : state.scheduledTokenStarts,
    scheduledTokenEnds:
      tokenEnds.length > 0
        ? [...state.scheduledTokenEnds, ...tokenEnds]
        : state.scheduledTokenEnds,
    schedulerComplete: state.schedulerComplete || completed,
  };
}

export function setExposeBeforePlaying(
  state: PlaybackState,
  enabled: boolean,
): PlaybackState {
  if (state.status === "playing" || state.status === "ended") {
    return {
      ...state,
      exposeWordBeforePlaying: enabled,
    };
  }
  const revealedThroughIndex = enabled
    ? Math.max(
        state.revealedThroughIndex,
        initialRevealedIndex(state.timeline, state.targetTokenIndex, true),
      )
    : state.heardThroughIndex;
  return {
    ...state,
    exposeWordBeforePlaying: enabled,
    revealedThroughIndex,
  };
}

export function play(state: PlaybackState): PlaybackState {
  if (state.status === "ended") {
    return {
      ...state,
      sessionEpoch: state.sessionEpoch + 1,
      status: "playing",
      targetTokenIndex: 0,
      segmentStartTokenIndex: 0,
      heardThroughIndex: -1,
      revealedThroughIndex: initialRevealedIndex(
        state.timeline,
        0,
        state.exposeWordBeforePlaying,
      ),
      scheduledTokenStarts: [],
      scheduledTokenEnds: [],
      schedulerComplete: false,
      pendingTargetTokenIndex: null,
      wasPlayingBeforeScrub: false,
    };
  }

  const startIdx = clampTokenIndex(state.timeline, state.targetTokenIndex);
  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: "playing",
    targetTokenIndex: startIdx,
    segmentStartTokenIndex: startIdx,
    heardThroughIndex: startIdx - 1,
    revealedThroughIndex: Math.max(
      state.revealedThroughIndex,
      initialRevealedIndex(
        state.timeline,
        startIdx,
        state.exposeWordBeforePlaying,
      ),
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    wasPlayingBeforeScrub: false,
  };
}

export function computeResumeTokenIndex(state: PlaybackState): number {
  if (state.status === "playing") {
    const nextIdx = findNextWordTokenIndex(
      state.timeline,
      state.heardThroughIndex + 1,
    );
    return nextIdx ?? 0;
  }
  return clampTokenIndex(state.timeline, state.targetTokenIndex);
}

export function pause(state: PlaybackState): PlaybackState {
  if (state.status === "scrubbing") {
    return {
      ...state,
      wasPlayingBeforeScrub: false,
    };
  }
  if (state.status !== "playing") {
    return state;
  }

  const nextWordIdx = findNextWordTokenIndex(
    state.timeline,
    state.heardThroughIndex + 1,
  );
  if (nextWordIdx === null) {
    const endIdx = Math.max(-1, state.timeline.tokens.length - 1);
    return {
      ...state,
      sessionEpoch: state.sessionEpoch + 1,
      status: "ended",
      targetTokenIndex: 0,
      segmentStartTokenIndex: 0,
      heardThroughIndex: endIdx,
      revealedThroughIndex: endIdx,
      scheduledTokenStarts: [],
      scheduledTokenEnds: [],
      schedulerComplete: false,
      pendingTargetTokenIndex: null,
    };
  }

  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: "paused",
    targetTokenIndex: nextWordIdx,
    segmentStartTokenIndex: nextWordIdx,
    heardThroughIndex: nextWordIdx - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      nextWordIdx,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
  };
}

export function endUnit(state: PlaybackState): PlaybackState {
  if (state.status === "ended") {
    return state;
  }
  const endIdx = Math.max(-1, state.timeline.tokens.length - 1);
  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: "ended",
    targetTokenIndex: 0,
    segmentStartTokenIndex: 0,
    heardThroughIndex: endIdx,
    revealedThroughIndex: endIdx,
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: null,
  };
}

export function advanceReveal(
  state: PlaybackState,
  audioNowSec: number,
  wordExposeDelaySec: number,
  wordExposeLeadSec = 0,
  projectedTokenStarts: readonly ScheduledTokenStart[] = [],
): AdvanceRevealResult {
  if (state.status !== "playing" || state.pendingTargetTokenIndex !== null) {
    return {
      state,
      revealedChanged: false,
      heardChanged: false,
      audioEnded: false,
      unitEnded: false,
      elapsedSinceLastAudioSec: 0,
    };
  }

  const maxIndex = state.timeline.tokens.length - 1;
  let nextHeard = state.heardThroughIndex;

  for (const entry of state.scheduledTokenEnds) {
    if (
      entry.endSec + wordExposeDelaySec <= audioNowSec &&
      entry.tokenIndex > nextHeard
    ) {
      nextHeard = Math.min(maxIndex, entry.tokenIndex);
    }
  }

  let nextRevealed = Math.max(state.revealedThroughIndex, nextHeard);
  if (state.exposeWordBeforePlaying) {
    const effectiveLeadSec =
      Number.isFinite(wordExposeLeadSec) && wordExposeLeadSec > 0
        ? wordExposeLeadSec
        : 0;
    const checkStarts = (starts: readonly ScheduledTokenStart[]): void => {
      for (const entry of starts) {
        if (
          entry.startSec + wordExposeDelaySec - effectiveLeadSec <=
            audioNowSec &&
          entry.tokenIndex > nextRevealed
        ) {
          nextRevealed = Math.min(maxIndex, entry.tokenIndex);
        }
      }
    };
    checkStarts(state.scheduledTokenStarts);
    checkStarts(projectedTokenStarts);
  }

  const lastScheduledEnd =
    state.scheduledTokenEnds.length > 0
      ? (state.scheduledTokenEnds[state.scheduledTokenEnds.length - 1] ?? null)
      : null;

  const audioEnded =
    state.schedulerComplete &&
    (lastScheduledEnd === null || audioNowSec >= lastScheduledEnd.endSec);
  const elapsedSinceLastAudioSec =
    audioEnded && lastScheduledEnd !== null
      ? Math.max(0, audioNowSec - lastScheduledEnd.endSec)
      : 0;
  const drained =
    audioEnded &&
    (lastScheduledEnd === null ||
      audioNowSec >= lastScheduledEnd.endSec + wordExposeDelaySec);

  if (drained) {
    const nextState = endUnit(state);
    return {
      state: nextState,
      revealedChanged:
        nextState.revealedThroughIndex !== state.revealedThroughIndex,
      heardChanged: nextState.heardThroughIndex !== state.heardThroughIndex,
      audioEnded: true,
      unitEnded: true,
      elapsedSinceLastAudioSec,
    };
  }

  const heardChanged = nextHeard !== state.heardThroughIndex;
  const revealedChanged = nextRevealed !== state.revealedThroughIndex;
  if (!heardChanged && !revealedChanged) {
    return {
      state,
      revealedChanged: false,
      heardChanged: false,
      audioEnded,
      unitEnded: false,
      elapsedSinceLastAudioSec,
    };
  }

  return {
    state: {
      ...state,
      heardThroughIndex: nextHeard,
      revealedThroughIndex: nextRevealed,
    },
    revealedChanged,
    heardChanged,
    audioEnded,
    unitEnded: false,
    elapsedSinceLastAudioSec,
  };
}

export function getAnchorTokenIndex(state: PlaybackState): number {
  if (state.timeline.tokens.length === 0) {
    return 0;
  }
  const raw =
    state.pendingTargetTokenIndex ??
    (state.status === "playing" &&
    state.heardThroughIndex >= state.segmentStartTokenIndex
      ? state.heardThroughIndex
      : state.targetTokenIndex);
  return clampTokenIndex(state.timeline, raw);
}

export function shouldStepToPreviousUnit(state: PlaybackState): boolean {
  const { tokens, sentences } = state.timeline;
  if (
    tokens.length === 0 ||
    sentences.length === 0 ||
    state.status === "ended"
  ) {
    return false;
  }
  const anchor = getAnchorTokenIndex(state);
  return (tokens[anchor]?.sentenceIndex ?? 0) === 0;
}

export function shouldStepToNextUnit(state: PlaybackState): boolean {
  const { tokens, sentences } = state.timeline;
  if (tokens.length === 0 || sentences.length === 0) {
    return false;
  }
  if (state.status === "ended") {
    return true;
  }
  const anchor = getAnchorTokenIndex(state);
  return (tokens[anchor]?.sentenceIndex ?? 0) >= sentences.length - 1;
}

export function shouldStepWordToPreviousUnit(state: PlaybackState): boolean {
  const { wordTokenIndices } = state.timeline;
  if (wordTokenIndices.length === 0 || state.status === "ended") {
    return false;
  }
  return findNearestWordPos(wordTokenIndices, getAnchorTokenIndex(state)) === 0;
}

export function shouldStepWordToNextUnit(state: PlaybackState): boolean {
  const { wordTokenIndices } = state.timeline;
  if (wordTokenIndices.length === 0) {
    return false;
  }
  if (state.status === "ended") {
    return true;
  }
  const lastPos = wordTokenIndices.length - 1;
  const lastWordIdx = wordTokenIndices[lastPos] ?? 0;
  return (
    findNearestWordPos(wordTokenIndices, getAnchorTokenIndex(state)) >=
      lastPos &&
    (state.status === "playing" || state.revealedThroughIndex >= lastWordIdx)
  );
}

export function stepSentenceBackward(
  state: PlaybackState,
  nowMs: number,
  timing: TimingParams | number,
): PlaybackState {
  const { tokens, sentences } = state.timeline;
  if (tokens.length === 0 || sentences.length === 0) {
    return { ...state, undoState: null };
  }

  let target: number;
  if (state.status === "ended") {
    target = sentences[sentences.length - 1]?.startTokenIndex ?? 0;
  } else {
    const anchorTokenIndex = getAnchorTokenIndex(state);
    const sentenceIndex = tokens[anchorTokenIndex]?.sentenceIndex ?? 0;
    const sentenceStart = sentences[sentenceIndex]?.startTokenIndex ?? 0;

    let wordCountSinceSentenceStart = 0;
    for (let i = sentenceStart; i <= anchorTokenIndex; i++) {
      const kind = tokens[i]?.kind;
      if (kind === "header" || kind === "word") {
        wordCountSinceSentenceStart += 1;
      }
    }

    const { ditSec, spaceDitSec, additionalWordSpaceSec } =
      resolveTiming(timing);
    const anchorTok = tokens[anchorTokenIndex];
    const sentTok = tokens[sentenceStart];
    const deltaKeyed =
      (anchorTok?.startKeyedDits ?? 0) - (sentTok?.startKeyedDits ?? 0);
    const deltaSpace =
      (anchorTok?.startSpaceDits ?? 0) - (sentTok?.startSpaceDits ?? 0);
    const ditsSec =
      spaceDitSec === ditSec
        ? (deltaKeyed + deltaSpace) * ditSec
        : deltaKeyed * ditSec + deltaSpace * spaceDitSec;
    const elapsedSentenceSec =
      ditsSec +
      ((anchorTok?.startWordSpaces ?? 0) - (sentTok?.startWordSpaces ?? 0)) *
        additionalWordSpaceSec;
    const isRapidSecondTap =
      state.lastBackTapMs !== null &&
      nowMs >= state.lastBackTapMs &&
      nowMs - state.lastBackTapMs <= BACK_TAP_WINDOW_MS;

    const shouldRestartCurrent =
      (wordCountSinceSentenceStart > 1 ||
        elapsedSentenceSec > SENTENCE_RESTART_THRESHOLD_SEC) &&
      !isRapidSecondTap;

    target = shouldRestartCurrent
      ? sentenceStart
      : (sentences[Math.max(0, sentenceIndex - 1)]?.startTokenIndex ?? 0);
  }

  return {
    ...state,
    status: state.status === "ended" ? "paused" : state.status,
    pendingTargetTokenIndex: target,
    targetTokenIndex: target,
    heardThroughIndex: target - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      target,
      state.exposeWordBeforePlaying,
    ),
    lastBackTapMs: nowMs,
    undoState: null,
  };
}

export function stepSentenceForward(state: PlaybackState): PlaybackState {
  const { tokens, sentences } = state.timeline;
  if (tokens.length === 0 || sentences.length === 0) {
    return { ...state, undoState: null };
  }
  if (state.status === "ended") {
    return { ...state, undoState: null };
  }

  const currentSentence = tokens[getAnchorTokenIndex(state)]?.sentenceIndex ?? 0;
  if (currentSentence >= sentences.length - 1) {
    return endUnit(state);
  }
  const nextSentence = currentSentence + 1;
  const target = sentences[nextSentence]?.startTokenIndex ?? 0;

  return {
    ...state,
    pendingTargetTokenIndex: target,
    targetTokenIndex: target,
    heardThroughIndex: target - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      target,
      state.exposeWordBeforePlaying,
    ),
    lastBackTapMs: null,
    undoState: null,
  };
}

export function stepWord(state: PlaybackState, dir: -1 | 1): PlaybackState {
  const { wordTokenIndices } = state.timeline;
  if (wordTokenIndices.length === 0) {
    return { ...state, undoState: null };
  }
  const lastPos = wordTokenIndices.length - 1;

  if (state.status === "ended") {
    if (dir > 0) {
      return state;
    }
    const target = wordTokenIndices[lastPos] ?? 0;
    return {
      ...state,
      status: "paused",
      pendingTargetTokenIndex: target,
      targetTokenIndex: target,
      heardThroughIndex: target - 1,
      revealedThroughIndex: initialRevealedIndex(
        state.timeline,
        target,
        state.exposeWordBeforePlaying,
      ),
      lastBackTapMs: null,
      undoState: null,
    };
  }

  const curPos = findNearestWordPos(
    wordTokenIndices,
    getAnchorTokenIndex(state),
  );
  if (dir > 0 && curPos >= lastPos) {
    return endUnit(state);
  }
  const nextPos = Math.max(0, Math.min(lastPos, curPos + dir));
  const target = wordTokenIndices[nextPos] ?? 0;

  return {
    ...state,
    pendingTargetTokenIndex: target,
    targetTokenIndex: target,
    heardThroughIndex: target - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      target,
      state.exposeWordBeforePlaying,
    ),
    lastBackTapMs: null,
    undoState: null,
  };
}

export function commitPendingSeek(state: PlaybackState): PlaybackState {
  if (state.pendingTargetTokenIndex === null) {
    return state;
  }
  const target = clampTokenIndex(state.timeline, state.pendingTargetTokenIndex);
  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    targetTokenIndex: target,
    segmentStartTokenIndex: target,
    heardThroughIndex: target - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      target,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
  };
}

export function beginScrub(state: PlaybackState): ScrubStartResult {
  const wasPlayingBeforeScrub = state.status === "playing";
  const anchor = getAnchorTokenIndex(state);
  const startWordPos = findNearestWordPos(
    state.timeline.wordTokenIndices,
    anchor,
  );
  const targetTokenIndex = state.timeline.wordTokenIndices[startWordPos] ?? 0;

  return {
    state: {
      ...state,
      sessionEpoch: state.sessionEpoch + 1,
      status: "scrubbing",
      targetTokenIndex,
      heardThroughIndex: targetTokenIndex - 1,
      revealedThroughIndex: initialRevealedIndex(
        state.timeline,
        targetTokenIndex,
        state.exposeWordBeforePlaying,
      ),
      scheduledTokenStarts: [],
      scheduledTokenEnds: [],
      schedulerComplete: false,
      pendingTargetTokenIndex: null,
      lastBackTapMs: null,
      undoState: null,
      wasPlayingBeforeScrub,
    },
    startWordPos,
  };
}

export function updateScrubByDeltaY(
  state: PlaybackState,
  startWordPos: number,
  totalDeltaY: number,
): PlaybackState {
  const { wordTokenIndices } = state.timeline;
  if (wordTokenIndices.length === 0) {
    return state;
  }
  const rawSteps = -Math.trunc(totalDeltaY / SCRUB_PX_PER_WORD);
  const deltaSteps = rawSteps === 0 ? 0 : rawSteps;
  const maxPos = wordTokenIndices.length - 1;
  const nextWordPos = Math.max(
    0,
    Math.min(maxPos, Math.trunc(startWordPos) + deltaSteps),
  );
  const targetTokenIndex = wordTokenIndices[nextWordPos] ?? 0;

  return {
    ...state,
    targetTokenIndex,
    heardThroughIndex: targetTokenIndex - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      targetTokenIndex,
      state.exposeWordBeforePlaying,
    ),
  };
}

export function endScrub(state: PlaybackState): PlaybackState {
  if (state.status !== "scrubbing") {
    return state;
  }
  const target = clampTokenIndex(state.timeline, state.targetTokenIndex);
  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: state.wasPlayingBeforeScrub ? "playing" : "paused",
    targetTokenIndex: target,
    segmentStartTokenIndex: target,
    heardThroughIndex: target - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      target,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    wasPlayingBeforeScrub: false,
  };
}

export function jumpToUnitStart(
  state: PlaybackState,
  nowMs: number,
): PlaybackState {
  const priorTokenIndex = snapTokenToWord(
    state.timeline,
    getAnchorTokenIndex(state),
  );
  const nextStatus: PlaybackStatus =
    state.status === "ended" ? "paused" : state.status;

  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: nextStatus,
    targetTokenIndex: 0,
    segmentStartTokenIndex: 0,
    heardThroughIndex: -1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      0,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: {
      priorTokenIndex,
      expiresAtMs: nowMs + UNDO_DURATION_MS,
    },
    wasPlayingBeforeScrub: false,
  };
}

export function undoUnitStart(
  state: PlaybackState,
  nowMs: number,
): PlaybackState {
  if (!state.undoState) {
    return state;
  }
  if (nowMs > state.undoState.expiresAtMs) {
    return {
      ...state,
      undoState: null,
    };
  }
  const prior = clampTokenIndex(state.timeline, state.undoState.priorTokenIndex);
  const nextStatus: PlaybackStatus =
    state.status === "ended" ? "paused" : state.status;

  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    status: nextStatus,
    targetTokenIndex: prior,
    segmentStartTokenIndex: prior,
    heardThroughIndex: prior - 1,
    revealedThroughIndex: initialRevealedIndex(
      state.timeline,
      prior,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: null,
    wasPlayingBeforeScrub: false,
  };
}

export function rebuildTimelinePreservingSentence(
  state: PlaybackState,
  newTimeline: UnitTimeline,
): PlaybackState {
  const anchor = getAnchorTokenIndex(state);
  const currentSentence =
    state.timeline.tokens.length > 0
      ? (state.timeline.tokens[anchor]?.sentenceIndex ?? 0)
      : 0;
  const startToken =
    newTimeline.sentences.length > 0
      ? (newTimeline.sentences[
          Math.max(
            0,
            Math.min(newTimeline.sentences.length - 1, currentSentence),
          )
        ]?.startTokenIndex ?? 0)
      : 0;

  return {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    timeline: newTimeline,
    targetTokenIndex: startToken,
    segmentStartTokenIndex: startToken,
    heardThroughIndex: startToken - 1,
    revealedThroughIndex: initialRevealedIndex(
      newTimeline,
      startToken,
      state.exposeWordBeforePlaying,
    ),
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: null,
    wasPlayingBeforeScrub: false,
  };
}

export function rebuildTimelinePreservingToken(
  state: PlaybackState,
  newTimeline: UnitTimeline,
): PlaybackState {
  const lastIdx = Math.max(-1, newTimeline.tokens.length - 1);
  const baseCleared = {
    ...state,
    sessionEpoch: state.sessionEpoch + 1,
    timeline: newTimeline,
    scheduledTokenStarts: [],
    scheduledTokenEnds: [],
    schedulerComplete: false,
    pendingTargetTokenIndex: null,
    lastBackTapMs: null,
    undoState: null,
  };

  if (state.status === "ended") {
    return {
      ...baseCleared,
      status: "ended",
      targetTokenIndex: 0,
      segmentStartTokenIndex: 0,
      heardThroughIndex: lastIdx,
      revealedThroughIndex: lastIdx,
      wasPlayingBeforeScrub: false,
    };
  }

  if (state.status === "playing") {
    const nextWordIdx = findNextWordTokenIndex(
      newTimeline,
      state.heardThroughIndex + 1,
    );
    if (nextWordIdx === null) {
      return endUnit({
        ...state,
        timeline: newTimeline,
        undoState: null,
        wasPlayingBeforeScrub: false,
      });
    }
    const nextRevealed = Math.min(
      lastIdx,
      Math.max(
        state.revealedThroughIndex,
        initialRevealedIndex(
          newTimeline,
          nextWordIdx,
          state.exposeWordBeforePlaying,
        ),
      ),
    );
    return {
      ...baseCleared,
      status: "playing",
      targetTokenIndex: nextWordIdx,
      segmentStartTokenIndex: nextWordIdx,
      heardThroughIndex: nextWordIdx - 1,
      revealedThroughIndex: nextRevealed,
      wasPlayingBeforeScrub: false,
    };
  }

  const target = clampTokenIndex(newTimeline, state.targetTokenIndex);
  const clampedHeard = Math.max(-1, Math.min(lastIdx, state.heardThroughIndex));
  const clampedRevealed = Math.max(
    -1,
    Math.min(lastIdx, state.revealedThroughIndex),
  );
  return {
    ...baseCleared,
    targetTokenIndex: target,
    segmentStartTokenIndex: target,
    heardThroughIndex: clampedHeard,
    revealedThroughIndex: clampedRevealed,
    wasPlayingBeforeScrub:
      state.status === "scrubbing" ? state.wasPlayingBeforeScrub : false,
  };
}

export function assembleTranscriptText(
  timeline: UnitTimeline,
  revealedThroughIndex: number,
): string {
  if (revealedThroughIndex < 0 || timeline.tokens.length === 0) {
    return "";
  }
  const lastIndex = Math.min(revealedThroughIndex, timeline.tokens.length - 1);
  let out = "";
  for (let i = 0; i <= lastIndex; i++) {
    const token = timeline.tokens[i];
    if (!token) {
      continue;
    }
    out += token.text;
    if (i < lastIndex) {
      out += token.trailingNewline ? "\n" : " ";
    }
  }
  return out;
}

export function assembleTranscriptRuns(
  timeline: UnitTimeline,
  revealedThroughIndex: number,
): TranscriptRun[] {
  if (revealedThroughIndex < 0 || timeline.tokens.length === 0) {
    return [];
  }
  const lastIndex = Math.min(revealedThroughIndex, timeline.tokens.length - 1);
  const runs: TranscriptRun[] = [];
  let textBuf = "";

  for (let i = 0; i <= lastIndex; i++) {
    const token = timeline.tokens[i];
    if (!token) {
      continue;
    }
    if (token.kind === "word" && token.annotationLabel) {
      if (textBuf.length > 0) {
        runs.push({ kind: "text", text: textBuf });
        textBuf = "";
      }
      runs.push({ kind: "annotation", text: token.annotationLabel });
    }
    textBuf += token.text;
    if (i < lastIndex) {
      textBuf += token.trailingNewline ? "\n" : " ";
    }
  }

  if (textBuf.length > 0) {
    runs.push({ kind: "text", text: textBuf });
  }
  return runs;
}

export function assembleLastSentenceRuns(
  timeline: UnitTimeline,
): TranscriptRun[] {
  if (timeline.tokens.length === 0 || timeline.sentences.length === 0) {
    return [];
  }
  const lastSentence = timeline.sentences[timeline.sentences.length - 1];
  if (!lastSentence) {
    return [];
  }
  const start = clampTokenIndex(timeline, lastSentence.startTokenIndex);
  const end = clampTokenIndex(timeline, lastSentence.endTokenIndex);

  const runs: TranscriptRun[] = [];
  let textBuf = "";
  let hasWord = false;
  let pendingNewline = false;

  for (let i = start; i <= end; i++) {
    const token = timeline.tokens[i];
    if (!token) {
      continue;
    }
    if (token.kind !== "word") {
      if (hasWord && token.trailingNewline) {
        pendingNewline = true;
      }
      continue;
    }
    if (hasWord) {
      textBuf += pendingNewline ? "\n" : " ";
    }
    if (token.annotationLabel) {
      if (textBuf.length > 0) {
        runs.push({ kind: "text", text: textBuf });
        textBuf = "";
      }
      runs.push({ kind: "annotation", text: token.annotationLabel });
    }
    textBuf += token.text;
    hasWord = true;
    pendingNewline = token.trailingNewline;
  }

  if (textBuf.length > 0) {
    runs.push({ kind: "text", text: textBuf });
  }
  return runs;
}

export function formatMMSS(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalWholeSec = Math.floor(safe + 1e-9);
  const mins = Math.floor(totalWholeSec / 60);
  const secs = totalWholeSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function computeProgress(
  state: PlaybackState,
  timing: TimingParams | number,
): ProgressInfo {
  const {
    tokens,
    sentences,
    totalKeyedDits,
    totalSpaceDits,
    totalWordSpaces,
  } = state.timeline;
  const { ditSec, spaceDitSec, additionalWordSpaceSec } =
    resolveTiming(timing);
  const sameDitRate = spaceDitSec === ditSec;
  const durationSec = (
    keyedDits: number,
    spaceDits: number,
    wordSpaces: number,
  ): number =>
    (sameDitRate
      ? (keyedDits + spaceDits) * ditSec
      : keyedDits * ditSec + spaceDits * spaceDitSec) +
    wordSpaces * additionalWordSpaceSec;
  const totalSec = durationSec(totalKeyedDits, totalSpaceDits, totalWordSpaces);
  const totalSentences = sentences.length;

  if (tokens.length === 0) {
    return {
      elapsedSec: 0,
      totalSec: 0,
      percent: 0,
      currentSentence: 0,
      totalSentences: 0,
      elapsedFormatted: "00:00",
      totalFormatted: "00:00",
    };
  }

  let elapsedSec: number;
  if (state.heardThroughIndex < 0 && state.targetTokenIndex === 0) {
    elapsedSec = 0;
  } else if (
    state.status === "ended" ||
    (state.status === "playing" &&
      state.heardThroughIndex >= state.segmentStartTokenIndex &&
      state.heardThroughIndex >= 0) ||
    (state.heardThroughIndex >= state.targetTokenIndex &&
      state.heardThroughIndex >= 0)
  ) {
    const heardIdx = clampTokenIndex(state.timeline, state.heardThroughIndex);
    const tok = tokens[heardIdx];
    elapsedSec = tok
      ? durationSec(tok.endKeyedDits, tok.endSpaceDits, tok.endWordSpaces)
      : 0;
  } else {
    const targetIdx = clampTokenIndex(state.timeline, state.targetTokenIndex);
    const tok = tokens[targetIdx];
    elapsedSec = tok
      ? durationSec(tok.startKeyedDits, tok.startSpaceDits, tok.startWordSpaces)
      : 0;
  }
  const percent =
    totalSec > 0
      ? Math.min(100, Math.max(0, Math.round((elapsedSec / totalSec) * 100)))
      : 0;

  const sentenceTokenIdx =
    state.status === "ended" ? tokens.length - 1 : getAnchorTokenIndex(state);
  const currentSentence =
    totalSentences > 0
      ? (tokens[sentenceTokenIdx]?.sentenceIndex ?? 0) + 1
      : 0;

  return {
    elapsedSec,
    totalSec,
    percent,
    currentSentence,
    totalSentences,
    elapsedFormatted: formatMMSS(elapsedSec),
    totalFormatted: formatMMSS(totalSec),
  };
}

/**
 * Selects the default playable unit index in a Work: first `bodymatter` unit,
 * falling back to the first playable unit.
 */
export function selectDefaultUnitNode(
  unitNodes: readonly CatalogNodeRecord[],
): CatalogNodeRecord | null {
  const playable = unitNodes.filter((n) => n.kind === "unit" && Boolean(n.unitId));
  if (playable.length === 0) {
    return null;
  }
  const body = playable.find((n) => (n.role ?? "bodymatter") === "bodymatter");
  return body ?? playable[0] ?? null;
}

/**
 * Returns whether playback should auto-advance after completing `unitsCompletedInRun`
 * units, stopping at parent `group` boundaries and before `"backmatter"` units.
 */
export function shouldAutoAdvanceAfterUnit(
  autoAdvance: boolean,
  autoAdvanceMaxUnits: number,
  unitsCompletedInRun: number,
  nextUnit?: (Pick<CatalogNodeRecord, "role"> & { parentId?: string | null }) | null,
  currentUnit?: { parentId?: string | null } | null,
): boolean {
  if (!autoAdvance) {
    return false;
  }
  if (nextUnit?.role === "backmatter") {
    return false;
  }
  if (
    currentUnit &&
    nextUnit &&
    (currentUnit.parentId ?? null) !== (nextUnit.parentId ?? null)
  ) {
    return false;
  }
  if (autoAdvanceMaxUnits <= 0) {
    return true;
  }
  return unitsCompletedInRun < autoAdvanceMaxUnits;
}

export type PlaybackInactiveReason = "no-document" | "at-start" | "at-end";

export interface PlaybackControlAvailability {
  enabled: boolean;
  reason?: PlaybackInactiveReason;
}

export interface PlaybackControlsState {
  playPause: PlaybackControlAvailability;
  unitStart: PlaybackControlAvailability;
  prevSentence: PlaybackControlAvailability;
  nextSentence: PlaybackControlAvailability;
}

/**
 * Computes whether each transport button has an executable action in the
 * current playback and unit-navigation context.
 */
export function computePlaybackControlsState(
  state: PlaybackState,
  hasPrevUnit = false,
  hasNextUnit = false,
): PlaybackControlsState {
  const hasTokens = state.timeline.tokens.length > 0;
  const hasSentences = state.timeline.sentences.length > 0;
  const isPlaying = state.status === "playing";
  const isEnded = state.status === "ended";

  const playPause: PlaybackControlAvailability =
    isPlaying || hasTokens
      ? { enabled: true }
      : { enabled: false, reason: "no-document" };

  if (!hasTokens) {
    return {
      playPause,
      unitStart: { enabled: false, reason: "no-document" },
      prevSentence: { enabled: false, reason: "no-document" },
      nextSentence: { enabled: false, reason: "no-document" },
    };
  }

  const anchor = getAnchorTokenIndex(state);
  const atUnitStart =
    !isPlaying && !isEnded && anchor === 0 && state.heardThroughIndex < 0;
  const unitStart: PlaybackControlAvailability = atUnitStart
    ? { enabled: false, reason: "at-start" }
    : { enabled: true };

  if (!hasSentences) {
    return {
      playPause,
      unitStart,
      prevSentence: { enabled: false, reason: "no-document" },
      nextSentence: { enabled: false, reason: "no-document" },
    };
  }

  const firstSentenceStart = state.timeline.sentences[0]?.startTokenIndex ?? 0;
  const atFirstSentenceStart =
    !isPlaying &&
    !isEnded &&
    anchor <= firstSentenceStart &&
    state.heardThroughIndex < firstSentenceStart;
  const prevSentence: PlaybackControlAvailability =
    hasPrevUnit || !atFirstSentenceStart
      ? { enabled: true }
      : { enabled: false, reason: "at-start" };

  const nextSentence: PlaybackControlAvailability =
    !isEnded || hasNextUnit
      ? { enabled: true }
      : { enabled: false, reason: "at-end" };

  return {
    playPause,
    unitStart,
    prevSentence,
    nextSentence,
  };
}
