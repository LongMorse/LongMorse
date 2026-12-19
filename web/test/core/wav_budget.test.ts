import assert from "node:assert/strict";
import test from "node:test";
import { farnsworthSpaceDitSec } from "../../src/core/morse.js";
import {
  createSchedulerCursor,
  LOOKAHEAD_SEC,
  projectUpcomingTokenStarts,
  scheduleLookaheadWindow,
} from "../../src/core/scheduler.js";
import {
  buildUnitTransitionPrefix,
  buildWordSpaceTransitionPrefix,
  compileUnitTimeline,
} from "../../src/core/timeline.js";
import type { LongMorseDocument, TimingParams } from "../../src/core/types.js";
import {
  createSilentWavBytes,
  renderWavChunk,
  TONE_SHAPE_HARMONICS,
  WAV_BACKGROUND_CHUNK_TARGET_SEC,
  WAV_INITIAL_CHUNK_TARGET_SEC,
  WAV_SAMPLE_RATE,
} from "../../src/core/wav.js";

function makeWordsDoc(count: number): LongMorseDocument {
  const words = Array.from({ length: count }, (_, i) => `word${i}`).join(" ");
  return {
    schemaVersion: 1,
    pluginId: "demo",
    unitId: "long-u1",
    parserVersion: 1,
    language: "en",
    title: "Long Unit",
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [{ kind: "text", text: words }],
      },
    ],
    warnings: [],
  };
}

test("scheduler: lookahead windows, transition prefixes, and upcoming token projections", () => {
  const timeline = compileUnitTimeline(makeWordsDoc(12));
  const timing: TimingParams = { charWpm: 20 };

  const prefix = buildUnitTransitionPrefix("~==", { extraWordSpaceDits: 1 });
  let cursor = createSchedulerCursor(0, 0, false, { prefix, timing });
  const allEnds: number[] = [];
  let guard = 0;
  while (!cursor.finished && guard < 500) {
    const step = scheduleLookaheadWindow(
      timeline,
      cursor,
      cursor.nextCharStartSec,
      timing,
      LOOKAHEAD_SEC,
    );
    cursor = step.cursor;
    for (const end of step.tokenEnds) {
      allEnds.push(end.tokenIndex);
    }
    guard += 1;
  }
  assert.equal(cursor.finished, true);
  assert.equal(allEnds.length, timeline.tokens.length);

  // Also cover underrun rebase and prefix projection
  const underrunCursor = createSchedulerCursor(0, 0, false, { prefix, timing });
  const projectedWithPrefix = projectUpcomingTokenStarts(
    timeline,
    underrunCursor,
    timing,
    10,
  );
  assert.ok(projectedWithPrefix.length > 0);
  const rebased = scheduleLookaheadWindow(
    timeline,
    underrunCursor,
    5.0,
    timing,
    LOOKAHEAD_SEC,
  );
  assert.equal(rebased.underrun, true);

  // Silent transition prefix + finished projection/empty check + mid-token projection
  const silentPrefix = buildUnitTransitionPrefix("~~", { extraWordSpaceDits: 0 });
  const silentCursor = createSchedulerCursor(0, 0, false, {
    prefix: silentPrefix,
    ditSec: 0.06,
    alreadyElapsedSilenceSec: 0.02,
  });
  assert.equal(silentCursor.prefixItems, undefined);
  assert.deepEqual(projectUpcomingTokenStarts(timeline, cursor, timing, 10), []);

  // Project starting mid-unit (both charIndex=0 and charIndex>0) and schedule partial window
  const midStart = createSchedulerCursor(1, 0, false);
  assert.ok(projectUpcomingTokenStarts(timeline, midStart, timing, 10).length > 0);
  const partialStep = scheduleLookaheadWindow(timeline, midStart, 0, timing, 0.25);
  assert.equal(partialStep.completed, false);
  const midTokenProj = projectUpcomingTokenStarts(
    timeline,
    { ...partialStep.cursor, charIndex: 1 },
    { charWpm: 20, effectiveWpm: 12, additionalWordSpaceSec: 0.1 },
    20,
  );
  assert.ok(midTokenProj.length > 0);

  // Token with zero characters & finished cursor window
  const zeroCharTl = compileUnitTimeline({
    schemaVersion: 1,
    pluginId: "demo",
    unitId: "u-zero",
    parserVersion: 1,
    language: "en",
    title: "Z",
    role: "bodymatter",
    blocks: [
      {
        blockId: "z1",
        kind: "prose",
        runs: [
          { kind: "annotation", annotationType: "t", label: "Z", playability: "visual-only" },
        ],
      },
      { blockId: "z2", kind: "prose", runs: [{ kind: "text", text: "Hi" }] },
    ],
    warnings: [],
  });
  let zCur = createSchedulerCursor(0, 0, false);
  const zStep = scheduleLookaheadWindow(zeroCharTl, zCur, 0, timing, 10);
  assert.equal(zStep.completed, true);
  assert.equal(scheduleLookaheadWindow(zeroCharTl, zStep.cursor, 0, timing).completed, true);
  assert.deepEqual(projectUpcomingTokenStarts(zeroCharTl, zCur, 0, 10), []);
});

test("wav: constants, tone harmonics, silent WAV, and <= 64 MB rolling chunk budget", () => {
  assert.equal(WAV_SAMPLE_RATE, 24000);
  assert.equal(WAV_INITIAL_CHUNK_TARGET_SEC, 60);
  assert.equal(WAV_BACKGROUND_CHUNK_TARGET_SEC, 300);
  assert.deepEqual(TONE_SHAPE_HARMONICS.sine, [1]);
  assert.ok(TONE_SHAPE_HARMONICS.warm.length === 3);
  assert.ok(TONE_SHAPE_HARMONICS.rich.length === 5);

  const silent = createSilentWavBytes(0.1, WAV_SAMPLE_RATE);
  assert.equal(String.fromCharCode(...silent.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...silent.subarray(8, 12)), "WAVE");

  const doc = makeWordsDoc(250);
  const timeline = compileUnitTimeline(doc);
  const timing: TimingParams = { charWpm: 15 };
  let cursor = createSchedulerCursor(0, 0, true);
  let chunkStartSec = 0;
  const maxChunkBudgetBytes = 64 * 1024 * 1024;

  // Render first chunk with 60s target and subsequent chunk(s) with 300s target
  const chunk1 = renderWavChunk(
    timeline,
    cursor,
    timing,
    600,
    { rampSec: 0.005 },
    chunkStartSec,
    WAV_INITIAL_CHUNK_TARGET_SEC,
    WAV_SAMPLE_RATE,
    "warm",
  );
  assert.equal(String.fromCharCode(...chunk1.wavBytes.subarray(0, 4)), "RIFF");
  assert.ok(chunk1.wavBytes.byteLength < maxChunkBudgetBytes);

  cursor = chunk1.nextCursor;
  chunkStartSec = chunk1.nextChunkStartSec;

  if (!chunk1.completed) {
    const chunk2 = renderWavChunk(
      timeline,
      cursor,
      timing,
      600,
      { rampSec: 0.005 },
      chunkStartSec,
      WAV_BACKGROUND_CHUNK_TARGET_SEC,
      WAV_SAMPLE_RATE,
      "rich",
    );
    assert.ok(chunk2.wavBytes.byteLength < maxChunkBudgetBytes);
    assert.ok(chunk1.wavBytes.byteLength + chunk2.wavBytes.byteLength < maxChunkBudgetBytes);
  }

  // Exercise Farnsworth timing + pure sine path + transition prefix in WAV
  const smallTl = compileUnitTimeline(makeWordsDoc(2));
  const sineChunk = renderWavChunk(
    smallTl,
    createSchedulerCursor(0, 0, false, {
      prefix: buildUnitTransitionPrefix("~==", { extraWordSpaceDits: 1 }),
      timing: { charWpm: 20, effectiveWpm: 12, additionalWordSpaceSec: 0.1 },
    }),
    { charWpm: 20, effectiveWpm: 12, additionalWordSpaceSec: 0.1 },
    650,
    { rampSec: 0 },
    0,
    60,
    8000,
    "sine",
  );
  assert.equal(sineChunk.completed, true);
});

test("scheduler & wav: buildWordSpaceTransitionPrefix delays first tone by configured word space + Farnsworth + additionalWordSpaceSec", () => {
  const tl = compileUnitTimeline(makeWordsDoc(2));

  // Standard 20 WPM -> 7 * 0.06 = 0.42s before first tone.
  const stdTiming: TimingParams = { charWpm: 20 };
  const stdPrefix = buildWordSpaceTransitionPrefix(stdTiming);
  assert.equal(stdPrefix.leadingGapDits, 7);
  assert.deepEqual(stdPrefix.items, []);
  const stdCursor = createSchedulerCursor(0, 0, false, {
    prefix: stdPrefix,
    timing: stdTiming,
  });
  const stdStep = scheduleLookaheadWindow(tl, stdCursor, 0, stdTiming, 2);
  assert.ok(Math.abs((stdStep.tones[0]?.startSec ?? 0) - 0.42) < 1e-9);

  // Farnsworth (20/10 WPM) + extraWordSpaceDits=2 + additionalWordSpaceSec=0.5s.
  const farnTiming: TimingParams = {
    charWpm: 20,
    effectiveWpm: 10,
    extraWordSpaceDits: 2,
    additionalWordSpaceSec: 0.5,
  };
  const farnPrefix = buildWordSpaceTransitionPrefix(farnTiming);
  assert.equal(farnPrefix.leadingGapDits, 9);
  assert.deepEqual(farnPrefix.items, []);

  const expectedSilenceSec = 9 * farnsworthSpaceDitSec(20, 10) + 0.5;
  const farnCursor = createSchedulerCursor(0, 0, false, {
    prefix: farnPrefix,
    timing: farnTiming,
  });
  const projected = projectUpcomingTokenStarts(tl, farnCursor, farnTiming, 10);
  assert.ok(
    Math.abs((projected[0]?.startSec ?? 0) - expectedSilenceSec) < 1e-9,
  );

  const farnStep = scheduleLookaheadWindow(tl, farnCursor, 0, farnTiming, 10);
  assert.ok(
    Math.abs((farnStep.tones[0]?.startSec ?? 0) - expectedSilenceSec) < 1e-9,
  );

  const sampleRate = 8000;
  const wav = renderWavChunk(
    tl,
    createSchedulerCursor(0, 0, false, {
      prefix: farnPrefix,
      timing: farnTiming,
    }),
    farnTiming,
    650,
    { rampSec: 0 },
    0,
    60,
    sampleRate,
    "sine",
  );
  assert.equal(wav.completed, true);
  assert.ok(
    Math.abs((wav.tokenStarts[0]?.startSec ?? 0) - expectedSilenceSec) < 1e-9,
  );
  const view = new DataView(
    wav.wavBytes.buffer,
    wav.wavBytes.byteOffset,
    wav.wavBytes.byteLength,
  );
  const silentSamplesBeforeTone = Math.floor(expectedSilenceSec * sampleRate) - 2;
  for (let i = 0; i < silentSamplesBeforeTone; i++) {
    assert.equal(view.getInt16(44 + i * 2, true), 0);
  }
});
