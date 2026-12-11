import { computeEffectiveRampSec } from "../core/morse.js";
import {
  LOOKAHEAD_SEC,
  type ScheduledTone,
  type SchedulerCursor,
  UNDERRUN_REBASE_SEC,
  createSchedulerCursor,
  projectUpcomingTokenStarts,
  scheduleLookaheadWindow,
} from "../core/scheduler.js";
import type {
  EnvelopeConfig,
  ScheduledTokenStart,
  TimingParams,
  ToneShape,
  UnitTimeline,
} from "../core/types.js";
import { TONE_SHAPE_HARMONICS } from "../core/wav.js";
import {
  type AudioEngine,
  type AudioEngineOptions,
  DEFAULT_RAMP_SEC,
  type UnitTransitionOptions,
  clampVolume,
  perceptualGain,
} from "./audio-engine.js";

const SCHEDULER_INTERVAL_MS = 60;
const STOP_DELAY_SEC = 0.01;
const START_PREROLL_SEC = 0.005;
const CURVE_SAMPLE_COUNT = 64;

const RAISED_COSINE_RISE = (() => {
  const curve = new Float32Array(CURVE_SAMPLE_COUNT);
  for (let i = 0; i < CURVE_SAMPLE_COUNT; i++) {
    curve[i] = 0.5 * (1 - Math.cos((Math.PI * i) / (CURVE_SAMPLE_COUNT - 1)));
  }
  return curve;
})();

const RAISED_COSINE_FALL = (() => {
  const curve = new Float32Array(CURVE_SAMPLE_COUNT);
  for (let i = 0; i < CURVE_SAMPLE_COUNT; i++) {
    curve[i] = 0.5 * (1 + Math.cos((Math.PI * i) / (CURVE_SAMPLE_COUNT - 1)));
  }
  return curve;
})();

function safeDisconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // Node may already be disconnected.
  }
}

export function createWebAudioEngine(options: AudioEngineOptions): AudioEngine {
  let envelope: EnvelopeConfig = {
    rampSec: options.envelope?.rampSec ?? DEFAULT_RAMP_SEC,
  };
  const callbacks = options.callbacks;

  let timing: TimingParams = { ...options.timing };
  let pitchHz = options.pitchHz;
  let toneShape: ToneShape = options.toneShape ?? "sine";
  let volume = clampVolume(options.volume);

  let audioCtx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let periodicWaves: Partial<Record<ToneShape, PeriodicWave>> = {};

  let activeOsc: OscillatorNode | null = null;
  let activeKeyGain: GainNode | null = null;
  let activeStopGain: GainNode | null = null;
  let activeTimeline: UnitTimeline | null = null;
  let activeEpoch: number | null = null;
  let cursor: SchedulerCursor | null = null;
  let timerId: number | null = null;
  let lastScheduledEndSec = 0;

  let isPlayingSegment = false;
  let selfInitiatedPause = false;
  let disposed = false;

  const clearSchedulerTimer = (): void => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };

  const handleAudioStateChange = (): void => {
    if (!audioCtx || disposed) {
      return;
    }
    const state = audioCtx.state as string;
    callbacks.onStateChange?.(state);

    if (
      isPlayingSegment &&
      !selfInitiatedPause &&
      (state === "suspended" || state === "interrupted")
    ) {
      stopSegment();
      callbacks.onOsInterrupt();
    }
  };

  const ensureContext = (): AudioContext => {
    if (audioCtx && masterGain) {
      return audioCtx;
    }

    const ctx = new window.AudioContext({ latencyHint: "playback" });
    const master = ctx.createGain();
    master.gain.setValueAtTime(perceptualGain(volume), ctx.currentTime);
    master.connect(ctx.destination);

    ctx.onstatechange = handleAudioStateChange;

    audioCtx = ctx;
    masterGain = master;
    periodicWaves = {};
    callbacks.onStateChange?.(ctx.state);
    return ctx;
  };

  const getPeriodicWave = (
    ctx: AudioContext,
    shape: ToneShape,
  ): PeriodicWave | null => {
    if (shape === "sine") {
      return null;
    }
    const existing = periodicWaves[shape];
    if (existing) {
      return existing;
    }
    const harmonics = TONE_SHAPE_HARMONICS[shape];
    const real = new Float32Array(harmonics.length + 1);
    const imag = new Float32Array(harmonics.length + 1);
    for (let i = 0; i < harmonics.length; i++) {
      imag[i + 1] = harmonics[i] ?? 0;
    }
    const wave = ctx.createPeriodicWave(real, imag);
    periodicWaves[shape] = wave;
    return wave;
  };

  const applyToneShapeToOsc = (
    ctx: AudioContext,
    osc: OscillatorNode,
    shape: ToneShape,
  ): void => {
    const wave = getPeriodicWave(ctx, shape);
    if (wave) {
      osc.setPeriodicWave(wave);
    } else {
      osc.type = "sine";
    }
  };

  const scheduleToneEnvelopes = (
    gainParam: AudioParam,
    tones: readonly ScheduledTone[],
  ): void => {
    for (const tone of tones) {
      const { startSec, endSec } = tone;
      const toneDurationSec = endSec - startSec;
      if (toneDurationSec <= 0) {
        continue;
      }

      const rampSec = computeEffectiveRampSec(
        envelope.rampSec,
        timing.charWpm,
        toneDurationSec,
      );

      if (rampSec <= 0) {
        const s = Math.max(lastScheduledEndSec, startSec);
        const e = Math.max(s, endSec);
        gainParam.setValueAtTime(1, s);
        gainParam.setValueAtTime(0, e);
        lastScheduledEndSec = e;
      } else {
        const halfRamp = rampSec / 2;
        const riseStart = Math.max(lastScheduledEndSec, startSec - halfRamp);
        const fallStart = Math.max(riseStart + rampSec, endSec - halfRamp);
        gainParam.setValueCurveAtTime(RAISED_COSINE_RISE, riseStart, rampSec);
        gainParam.setValueCurveAtTime(RAISED_COSINE_FALL, fallStart, rampSec);
        lastScheduledEndSec = fallStart + rampSec;
      }
    }
  };

  const runSchedulerTick = (): void => {
    if (
      !isPlayingSegment ||
      !audioCtx ||
      !activeTimeline ||
      !cursor ||
      !activeKeyGain ||
      activeEpoch === null
    ) {
      return;
    }

    const epoch = activeEpoch;
    const result = scheduleLookaheadWindow(
      activeTimeline,
      cursor,
      audioCtx.currentTime,
      timing,
      LOOKAHEAD_SEC,
      UNDERRUN_REBASE_SEC,
    );

    cursor = result.cursor;

    if (result.tones.length > 0) {
      scheduleToneEnvelopes(activeKeyGain.gain, result.tones);
    }

    if (result.underrun) {
      callbacks.onUnderrun(epoch);
    }

    if (result.completed) {
      clearSchedulerTimer();
    }

    callbacks.onScheduledWindow(
      epoch,
      result.tokenEnds,
      result.completed,
      result.tokenStarts,
    );
  };

  const stopSegment = (): void => {
    clearSchedulerTimer();
    isPlayingSegment = false;
    activeTimeline = null;
    activeEpoch = null;
    cursor = null;
    lastScheduledEndSec = 0;

    const osc = activeOsc;
    const keyGain = activeKeyGain;
    const stopGain = activeStopGain;
    activeOsc = null;
    activeKeyGain = null;
    activeStopGain = null;

    if (!osc || !keyGain || !stopGain) {
      return;
    }

    if (!audioCtx) {
      safeDisconnect(osc);
      safeDisconnect(keyGain);
      safeDisconnect(stopGain);
      return;
    }

    const now = audioCtx.currentTime;
    const rawVal = stopGain.gain.value;
    const currentVal = Number.isFinite(rawVal)
      ? Math.max(0, Math.min(1, rawVal))
      : 1;

    stopGain.gain.cancelScheduledValues(now);
    stopGain.gain.setValueAtTime(currentVal, now);
    stopGain.gain.linearRampToValueAtTime(0, now + DEFAULT_RAMP_SEC);

    osc.onended = () => {
      osc.onended = null;
      safeDisconnect(osc);
      safeDisconnect(keyGain);
      safeDisconnect(stopGain);
    };

    try {
      osc.stop(now + STOP_DELAY_SEC);
    } catch {
      osc.onended = null;
      safeDisconnect(osc);
      safeDisconnect(keyGain);
      safeDisconnect(stopGain);
    }
  };

  const unlock = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    const ctx = ensureContext();
    const state = ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      try {
        await ctx.resume();
        callbacks.onStateChange?.(ctx.state);
      } catch {
        // Ignore resume failure if invoked outside an active user gesture.
      }
    }
  };

  const startSegment = (
    timeline: UnitTimeline,
    startTokenIndex: number,
    epoch: number,
    includeIdleLeadIn: boolean,
    transition?: UnitTransitionOptions,
  ): void => {
    if (disposed) {
      return;
    }

    selfInitiatedPause = true;
    try {
      stopSegment();
    } finally {
      selfInitiatedPause = false;
    }

    const ctx = ensureContext();
    if (!masterGain) {
      return;
    }

    const state = ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      void ctx.resume().catch(() => {});
    }

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    applyToneShapeToOsc(ctx, osc, toneShape);
    osc.frequency.setValueAtTime(pitchHz, now);

    const keyGain = ctx.createGain();
    keyGain.gain.setValueAtTime(0, now);

    const stopGain = ctx.createGain();
    stopGain.gain.setValueAtTime(1, now);

    osc.connect(keyGain);
    keyGain.connect(stopGain);
    stopGain.connect(masterGain);
    osc.start(now);

    activeOsc = osc;
    activeKeyGain = keyGain;
    activeStopGain = stopGain;
    activeTimeline = timeline;
    activeEpoch = epoch;
    lastScheduledEndSec = now;
    cursor = createSchedulerCursor(
      startTokenIndex,
      includeIdleLeadIn ? now : now + START_PREROLL_SEC,
      includeIdleLeadIn,
      transition
        ? {
            prefix: transition.prefix,
            timing,
            alreadyElapsedSilenceSec: transition.alreadyElapsedSilenceSec,
          }
        : undefined,
    );
    isPlayingSegment = true;

    runSchedulerTick();

    if (isPlayingSegment && cursor && !cursor.finished) {
      timerId = window.setInterval(runSchedulerTick, SCHEDULER_INTERVAL_MS);
    }
  };

  const setTiming = (nextTiming: TimingParams): void => {
    if (Number.isFinite(nextTiming.charWpm) && nextTiming.charWpm > 0) {
      timing = { ...nextTiming };
    }
  };

  const setPitchHz = (nextPitchHz: number): void => {
    if (!Number.isFinite(nextPitchHz) || nextPitchHz <= 0) {
      return;
    }
    pitchHz = nextPitchHz;
    if (activeOsc && audioCtx) {
      activeOsc.frequency.setValueAtTime(pitchHz, audioCtx.currentTime);
    }
  };

  const setToneShape = (nextToneShape: ToneShape): void => {
    toneShape = nextToneShape;
    if (activeOsc && audioCtx) {
      applyToneShapeToOsc(audioCtx, activeOsc, toneShape);
    }
  };

  const setRampSec = (nextRampSec: number): void => {
    if (Number.isFinite(nextRampSec) && nextRampSec >= 0) {
      envelope = { rampSec: nextRampSec };
    }
  };

  const setVolume = (nextVolume: number): void => {
    volume = clampVolume(nextVolume);
    if (masterGain && audioCtx) {
      masterGain.gain.setValueAtTime(
        perceptualGain(volume),
        audioCtx.currentTime,
      );
    }
  };

  const getCurrentTimeSec = (): number => {
    return audioCtx ? audioCtx.currentTime : 0;
  };

  const getProjectedTokenStarts = (upToSec: number): ScheduledTokenStart[] => {
    if (!isPlayingSegment || !activeTimeline || !cursor || cursor.finished) {
      return [];
    }
    return projectUpcomingTokenStarts(
      activeTimeline,
      cursor,
      timing,
      upToSec,
    );
  };

  const getAudioState = (): string => {
    return audioCtx ? audioCtx.state : "uninitialized";
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    selfInitiatedPause = true;
    stopSegment();
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      masterGain = null;
      periodicWaves = {};
      ctx.onstatechange = null;
      void ctx.close().catch(() => {});
    }
  };

  return {
    unlock,
    startSegment,
    stopSegment,
    setTiming,
    setPitchHz,
    setToneShape,
    setRampSec,
    setVolume,
    getCurrentTimeSec,
    getProjectedTokenStarts,
    getAudioState,
    dispose,
  };
}
