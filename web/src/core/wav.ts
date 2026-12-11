import { computeEffectiveRampSec } from "./morse.js";
import {
  type ScheduledTone,
  type SchedulerCursor,
  scheduleLookaheadWindow,
} from "./scheduler.js";
import type {
  EnvelopeConfig,
  ScheduledTokenEnd,
  ScheduledTokenStart,
  TimingParams,
  ToneShape,
  UnitTimeline,
} from "./types.js";

export const WAV_SAMPLE_RATE = 24000;
export const WAV_INITIAL_CHUNK_TARGET_SEC = 60;
export const WAV_BACKGROUND_CHUNK_TARGET_SEC = 300;
export const WAV_CHUNK_TARGET_SEC = WAV_INITIAL_CHUNK_TARGET_SEC;
export const WAV_PEAK_AMPLITUDE = Math.round(0.98 * 32767);
export const CHUNK_PREROLL_SEC = 0.005;

const MIN_CHUNK_DURATION_SEC = 0.05;
export const FINAL_CHUNK_TAIL_SEC = 0.05;
const TOKEN_STEP_EPSILON_SEC = 1e-6;
const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff;

export const TONE_SHAPE_HARMONICS: Readonly<
  Record<ToneShape, readonly number[]>
> = Object.freeze({
  sine: Object.freeze([1]),
  warm: Object.freeze([1, 0.3, 0.12]),
  rich: Object.freeze([1, 0.45, 0.25, 0.14, 0.08]),
});

function normalizeHarmonicsPeak(harmonics: readonly number[]): readonly number[] {
  const sampleGrid = 4096;
  let peak = 0;
  for (let i = 0; i < sampleGrid; i++) {
    const theta = (2 * Math.PI * i) / sampleGrid;
    let sum = 0;
    for (let h = 0; h < harmonics.length; h++) {
      sum += (harmonics[h] ?? 0) * Math.sin((h + 1) * theta);
    }
    const abs = Math.abs(sum);
    if (abs > peak) {
      peak = abs;
    }
  }
  const scale = peak > 0 ? 1 / peak : 1;
  return Object.freeze(harmonics.map((weight) => weight * scale));
}

const NORMALIZED_TONE_HARMONICS: Readonly<
  Record<ToneShape, readonly number[]>
> = Object.freeze({
  sine: normalizeHarmonicsPeak(TONE_SHAPE_HARMONICS.sine),
  warm: normalizeHarmonicsPeak(TONE_SHAPE_HARMONICS.warm),
  rich: normalizeHarmonicsPeak(TONE_SHAPE_HARMONICS.rich),
});

export interface RenderedWavChunk {
  wavBytes: Uint8Array;
  chunkStartSec: number;
  durationSec: number;
  nextChunkStartSec: number;
  tokenStarts: ScheduledTokenStart[];
  tokenEnds: ScheduledTokenEnd[];
  nextCursor: SchedulerCursor;
  completed: boolean;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encodes signed 16-bit mono PCM samples into a 44-byte RIFF/WAVE container.
 */
export function encodeMono16BitWav(
  samples: Int16Array,
  sampleRate: number,
): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(buffer, 44, dataBytes).set(
      new Uint8Array(samples.buffer, samples.byteOffset, dataBytes),
    );
  } else {
    for (let i = 0; i < samples.length; i++) {
      view.setInt16(44 + i * 2, samples[i] ?? 0, true);
    }
  }

  return new Uint8Array(buffer);
}

/**
 * Generates a short silent WAV clip for unlocking HTML5 <audio> on user gesture.
 */
export function createSilentWavBytes(
  sampleRate = WAV_SAMPLE_RATE,
  durationSec = 0.02,
): Uint8Array {
  const sampleCount = Math.max(1, Math.ceil(durationSec * sampleRate));
  return encodeMono16BitWav(new Int16Array(sampleCount), sampleRate);
}

function appendWindowStep(
  timeline: UnitTimeline,
  cursor: SchedulerCursor,
  audioNowSec: number,
  timing: TimingParams,
  lookaheadSec: number,
  tones: ScheduledTone[],
  tokenStarts: ScheduledTokenStart[],
  tokenEnds: ScheduledTokenEnd[],
): SchedulerCursor {
  const step = scheduleLookaheadWindow(
    timeline,
    cursor,
    audioNowSec,
    timing,
    lookaheadSec,
    0,
  );
  for (const t of step.tones) {
    tones.push(t);
  }
  for (const ts of step.tokenStarts) {
    tokenStarts.push(ts);
  }
  for (const te of step.tokenEnds) {
    tokenEnds.push(te);
  }
  return step.cursor;
}

/**
 * Renders one token-aligned PCM WAV chunk starting at `chunkStartSec` and
 * returns the updated scheduler cursor plus scheduled word-start/end timestamps.
 */
export function renderWavChunk(
  timeline: UnitTimeline,
  cursor: SchedulerCursor,
  timing: TimingParams,
  pitchHz: number,
  envelope: EnvelopeConfig,
  chunkStartSec: number,
  targetChunkSec = WAV_CHUNK_TARGET_SEC,
  sampleRate = WAV_SAMPLE_RATE,
  toneShape: ToneShape = "sine",
): RenderedWavChunk {
  const tones: ScheduledTone[] = [];
  const tokenStarts: ScheduledTokenStart[] = [];
  const tokenEnds: ScheduledTokenEnd[] = [];

  let nextCursor = appendWindowStep(
    timeline,
    cursor,
    chunkStartSec,
    timing,
    targetChunkSec,
    tones,
    tokenStarts,
    tokenEnds,
  );

  const madeProgress =
    nextCursor.finished ||
    nextCursor.tokenIndex !== cursor.tokenIndex ||
    nextCursor.charIndex !== cursor.charIndex ||
    (nextCursor.prefixItemIndex ?? 0) !== (cursor.prefixItemIndex ?? 0) ||
    (nextCursor.prefixCharIndex ?? 0) !== (cursor.prefixCharIndex ?? 0) ||
    (nextCursor.prefixItems?.length ?? 0) !== (cursor.prefixItems?.length ?? 0);

  if (!madeProgress) {
    nextCursor = appendWindowStep(
      timeline,
      nextCursor,
      nextCursor.nextCharStartSec,
      timing,
      TOKEN_STEP_EPSILON_SEC,
      tones,
      tokenStarts,
      tokenEnds,
    );
  }

  while (
    !nextCursor.finished &&
    (nextCursor.charIndex > 0 || (nextCursor.prefixCharIndex ?? 0) > 0)
  ) {
    nextCursor = appendWindowStep(
      timeline,
      nextCursor,
      nextCursor.nextCharStartSec,
      timing,
      TOKEN_STEP_EPSILON_SEC,
      tones,
      tokenStarts,
      tokenEnds,
    );
  }

  let durationSec: number;
  let nextChunkStartSec: number;
  if (nextCursor.finished) {
    const lastTone = tones[tones.length - 1];
    const lastTokenEnd = tokenEnds[tokenEnds.length - 1];
    const lastToneEndSec = lastTone ? lastTone.endSec : chunkStartSec;
    const lastTokenEndSec = lastTokenEnd ? lastTokenEnd.endSec : chunkStartSec;
    durationSec = Math.max(
      MIN_CHUNK_DURATION_SEC,
      Math.max(lastToneEndSec, lastTokenEndSec) -
        chunkStartSec +
        FINAL_CHUNK_TAIL_SEC,
    );
    nextChunkStartSec = chunkStartSec + durationSec;
  } else {
    const rawDurationSec = nextCursor.nextCharStartSec - chunkStartSec;
    const preRoll = Math.min(
      CHUNK_PREROLL_SEC,
      Math.max(0, rawDurationSec - MIN_CHUNK_DURATION_SEC),
    );
    durationSec = Math.max(MIN_CHUNK_DURATION_SEC, rawDurationSec - preRoll);
    nextChunkStartSec = chunkStartSec + durationSec;
  }

  const sampleCount = Math.max(1, Math.ceil(durationSec * sampleRate));
  const samples = new Int16Array(sampleCount);
  const omega = 2 * Math.PI * pitchHz;
  const harmonics =
    NORMALIZED_TONE_HARMONICS[toneShape] ?? NORMALIZED_TONE_HARMONICS.sine;
  const isPureSine = toneShape === "sine" || harmonics.length <= 1;

  for (const tone of tones) {
    const relStartSec = tone.startSec - chunkStartSec;
    const relEndSec = tone.endSec - chunkStartSec;
    const toneDurationSec = relEndSec - relStartSec;
    if (toneDurationSec <= 0) {
      continue;
    }

    const rampSec = computeEffectiveRampSec(
      envelope.rampSec,
      timing.charWpm,
      toneDurationSec,
    );
    const halfRamp = rampSec / 2;
    const shapedStart = relStartSec - halfRamp;
    const shapedEnd = relEndSec + halfRamp;
    const startSample = Math.max(0, Math.floor(shapedStart * sampleRate));
    const endSample = Math.min(sampleCount, Math.ceil(shapedEnd * sampleRate));

    for (let i = startSample; i < endSample; i++) {
      const tChunk = i / sampleRate;
      let env: number;
      if (rampSec <= 0) {
        if (tChunk < relStartSec || tChunk >= relEndSec) {
          continue;
        }
        env = 1;
      } else {
        const u = tChunk - shapedStart;
        const v = shapedEnd - tChunk;
        if (u <= 0 || v <= 0) {
          continue;
        }
        if (u < rampSec) {
          env = 0.5 * (1 - Math.cos((Math.PI * u) / rampSec));
        } else if (v < rampSec) {
          env = 0.5 * (1 - Math.cos((Math.PI * v) / rampSec));
        } else {
          env = 1;
        }
      }

      const phase = omega * (chunkStartSec + tChunk);
      let wave: number;
      if (isPureSine) {
        wave = Math.sin(phase);
      } else {
        const s1 = Math.sin(phase);
        const c1 = Math.cos(phase);
        const s2 = 2 * s1 * c1;
        const c2 = 2 * c1 * c1 - 1;
        const s3 = s2 * c1 + c2 * s1;
        wave =
          (harmonics[0] ?? 1) * s1 +
          (harmonics[1] ?? 0) * s2 +
          (harmonics[2] ?? 0) * s3;
        if (harmonics.length >= 5) {
          const s4 = 2 * s2 * c2;
          const c4 = 2 * c2 * c2 - 1;
          const s5 = s4 * c1 + c4 * s1;
          wave += (harmonics[3] ?? 0) * s4 + (harmonics[4] ?? 0) * s5;
        }
      }

      samples[i] = Math.round(wave * env * WAV_PEAK_AMPLITUDE);
    }
  }

  return {
    wavBytes: encodeMono16BitWav(samples, sampleRate),
    chunkStartSec,
    durationSec,
    nextChunkStartSec,
    tokenStarts,
    tokenEnds,
    nextCursor,
    completed: nextCursor.finished,
  };
}
