import {
  type SchedulerCursor,
  createSchedulerCursor,
  projectUpcomingTokenStarts,
} from "../core/scheduler.js";
import type {
  EnvelopeConfig,
  ScheduledTokenStart,
  TimingParams,
  ToneShape,
  UnitTimeline,
} from "../core/types.js";
import {
  CHUNK_PREROLL_SEC,
  type RenderedWavChunk,
  WAV_BACKGROUND_CHUNK_TARGET_SEC,
  WAV_INITIAL_CHUNK_TARGET_SEC,
  WAV_SAMPLE_RATE,
  createSilentWavBytes,
  renderWavChunk,
} from "../core/wav.js";
import {
  type AudioEngine,
  type AudioEngineOptions,
  DEFAULT_RAMP_SEC,
  type UnitTransitionOptions,
  clampVolume,
  perceptualGain,
} from "./audio-engine.js";

const PRE_RENDER_DELAY_MS = 120;

type WavAudioState = "wav:idle" | "wav:playing" | "wav:paused";
type WavChunkMeta = Omit<RenderedWavChunk, "wavBytes">;

interface QueuedChunk {
  chunk: WavChunkMeta;
  blobUrl: string;
}

function toWavBlobUrl(bytes: Uint8Array): string {
  const buffer =
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : new Uint8Array(bytes).buffer;
  const blob = new Blob([buffer], { type: "audio/wav" });
  return URL.createObjectURL(blob);
}

function safeRevokeUrl(url: string | null): void {
  if (!url) {
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors on detached URLs.
  }
}

export function createWavAudioEngine(options: AudioEngineOptions): AudioEngine {
  let envelope: EnvelopeConfig = {
    rampSec: options.envelope?.rampSec ?? DEFAULT_RAMP_SEC,
  };
  const callbacks = options.callbacks;

  let timing: TimingParams = { ...options.timing };
  let pitchHz = options.pitchHz;
  let toneShape: ToneShape = options.toneShape ?? "sine";
  let volume = clampVolume(options.volume);

  const audioEl = new Audio();
  audioEl.preload = "auto";
  audioEl.volume = perceptualGain(volume);

  let audioState: WavAudioState = "wav:idle";
  let actionSeq = 0;
  let unlocked = false;
  let disposed = false;
  let isPlayingSegment = false;
  let selfInitiatedPause = false;
  let drainingFinalLag = false;

  let activeTimeline: UnitTimeline | null = null;
  let activeEpoch: number | null = null;
  let activeChunk: WavChunkMeta | null = null;
  let activeBlobUrl: string | null = null;
  let queuedNext: QueuedChunk | null = null;
  let preRenderTimerId: number | null = null;
  let finalChunkEndSec = 0;
  let finalEndedAtMs = 0;

  const setAudioState = (next: WavAudioState): void => {
    if (audioState === next) {
      return;
    }
    audioState = next;
    callbacks.onStateChange?.(next);
  };

  const clearPreRenderTimer = (): void => {
    if (preRenderTimerId !== null) {
      window.clearTimeout(preRenderTimerId);
      preRenderTimerId = null;
    }
  };

  const revokeQueuedNext = (): void => {
    if (queuedNext) {
      safeRevokeUrl(queuedNext.blobUrl);
      queuedNext = null;
    }
  };

  const renderQueuedChunk = (
    timeline: UnitTimeline,
    cursor: SchedulerCursor,
    chunkStartSec: number,
    targetChunkSec: number,
  ): QueuedChunk => {
    const rendered = renderWavChunk(
      timeline,
      cursor,
      timing,
      pitchHz,
      envelope,
      chunkStartSec,
      targetChunkSec,
      WAV_SAMPLE_RATE,
      toneShape,
    );
    const blobUrl = toWavBlobUrl(rendered.wavBytes);
    // Drop the raw Uint8Array immediately after creating the Blob URL to keep RAM <32 MB.
    const meta: WavChunkMeta = {
      chunkStartSec: rendered.chunkStartSec,
      durationSec: rendered.durationSec,
      nextChunkStartSec: rendered.nextChunkStartSec,
      tokenStarts: rendered.tokenStarts,
      tokenEnds: rendered.tokenEnds,
      nextCursor: rendered.nextCursor,
      completed: rendered.completed,
    };
    return { chunk: meta, blobUrl };
  };

  const schedulePreRender = (
    timeline: UnitTimeline,
    epoch: number,
    forChunk: WavChunkMeta,
  ): void => {
    clearPreRenderTimer();
    if (forChunk.completed) {
      return;
    }
    preRenderTimerId = window.setTimeout(() => {
      preRenderTimerId = null;
      if (
        disposed ||
        !isPlayingSegment ||
        activeTimeline !== timeline ||
        activeEpoch !== epoch ||
        activeChunk !== forChunk ||
        forChunk.completed
      ) {
        return;
      }
      revokeQueuedNext();
      queuedNext = renderQueuedChunk(
        timeline,
        forChunk.nextCursor,
        forChunk.nextChunkStartSec,
        WAV_BACKGROUND_CHUNK_TARGET_SEC,
      );
    }, PRE_RENDER_DELAY_MS);
  };

  const clearElementMedia = (): void => {
    selfInitiatedPause = true;
    try {
      audioEl.pause();
      audioEl.removeAttribute("src");
      audioEl.load();
    } catch {
      // Ignore DOM media teardown errors.
    } finally {
      selfInitiatedPause = false;
    }
  };

  const resetPlaybackState = (): boolean => {
    actionSeq += 1;
    clearPreRenderTimer();
    const wasActive = isPlayingSegment;
    isPlayingSegment = false;
    drainingFinalLag = false;
    activeTimeline = null;
    activeEpoch = null;
    activeChunk = null;
    finalChunkEndSec = 0;
    finalEndedAtMs = 0;

    clearElementMedia();
    safeRevokeUrl(activeBlobUrl);
    activeBlobUrl = null;
    revokeQueuedNext();
    return wasActive;
  };

  const stopSegment = (): void => {
    const wasActive = resetPlaybackState();
    if (!disposed && wasActive) {
      setAudioState("wav:paused");
    }
  };

  const startPlayRequest = (mySeq: number): void => {
    audioEl.volume = perceptualGain(volume);
    void audioEl.play().then(
      () => {
        unlocked = true;
      },
      () => {
        if (!disposed && actionSeq === mySeq && isPlayingSegment) {
          stopSegment();
          callbacks.onOsInterrupt();
        }
      },
    );
  };

  const activateRenderedChunk = (
    rendered: QueuedChunk,
    timeline: UnitTimeline,
    epoch: number,
  ): void => {
    clearPreRenderTimer();
    const mySeq = ++actionSeq;
    activeChunk = rendered.chunk;
    activeBlobUrl = rendered.blobUrl;

    selfInitiatedPause = true;
    try {
      audioEl.src = rendered.blobUrl;
    } finally {
      selfInitiatedPause = false;
    }

    setAudioState("wav:playing");
    startPlayRequest(mySeq);
    callbacks.onScheduledWindow(
      epoch,
      rendered.chunk.tokenEnds,
      rendered.chunk.completed,
      rendered.chunk.tokenStarts,
    );

    if (!rendered.chunk.completed && activeTimeline === timeline) {
      schedulePreRender(timeline, epoch, rendered.chunk);
    }
  };

  const handleEnded = (): void => {
    if (
      disposed ||
      !isPlayingSegment ||
      !activeChunk ||
      !activeTimeline ||
      activeEpoch === null
    ) {
      return;
    }

    clearPreRenderTimer();
    const finishedChunk = activeChunk;
    const timeline = activeTimeline;
    const epoch = activeEpoch;

    safeRevokeUrl(activeBlobUrl);
    activeBlobUrl = null;

    if (finishedChunk.completed) {
      drainingFinalLag = true;
      finalChunkEndSec =
        finishedChunk.chunkStartSec + finishedChunk.durationSec;
      finalEndedAtMs = performance.now();
      activeChunk = null;
      return;
    }

    const next =
      queuedNext ??
      renderQueuedChunk(
        timeline,
        finishedChunk.nextCursor,
        finishedChunk.nextChunkStartSec,
        WAV_BACKGROUND_CHUNK_TARGET_SEC,
      );
    queuedNext = null;

    activateRenderedChunk(next, timeline, epoch);
  };

  const handlePause = (): void => {
    if (
      disposed ||
      !isPlayingSegment ||
      selfInitiatedPause ||
      audioEl.ended ||
      drainingFinalLag
    ) {
      return;
    }
    stopSegment();
    callbacks.onOsInterrupt();
  };

  const handlePlaying = (): void => {
    if (!disposed && isPlayingSegment) {
      setAudioState("wav:playing");
    }
  };

  const handleError = (): void => {
    if (disposed || !isPlayingSegment) {
      return;
    }
    stopSegment();
    callbacks.onOsInterrupt();
  };

  audioEl.addEventListener("ended", handleEnded);
  audioEl.addEventListener("pause", handlePause);
  audioEl.addEventListener("playing", handlePlaying);
  audioEl.addEventListener("error", handleError);

  const unlock = async (): Promise<void> => {
    if (disposed || unlocked || isPlayingSegment) {
      return;
    }
    const mySeq = ++actionSeq;
    const silentUrl = toWavBlobUrl(createSilentWavBytes(WAV_SAMPLE_RATE, 0.02));
    try {
      selfInitiatedPause = true;
      audioEl.src = silentUrl;
      selfInitiatedPause = false;
      await audioEl.play();
      unlocked = true;
    } catch {
      // Ignore unlock failure outside an active user gesture.
    } finally {
      selfInitiatedPause = false;
      if (actionSeq === mySeq && !isPlayingSegment && !disposed) {
        clearElementMedia();
      }
      safeRevokeUrl(silentUrl);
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

    resetPlaybackState();
    activeTimeline = timeline;
    activeEpoch = epoch;
    isPlayingSegment = true;
    drainingFinalLag = false;

    const startCursor = createSchedulerCursor(
      startTokenIndex,
      includeIdleLeadIn ? 0 : CHUNK_PREROLL_SEC,
      includeIdleLeadIn,
      transition
        ? {
            prefix: transition.prefix,
            timing,
            alreadyElapsedSilenceSec: transition.alreadyElapsedSilenceSec,
          }
        : undefined,
    );
    const first = renderQueuedChunk(
      timeline,
      startCursor,
      0,
      WAV_INITIAL_CHUNK_TARGET_SEC,
    );
    activateRenderedChunk(first, timeline, epoch);
  };

  const invalidateQueuedNextAndReschedule = (): void => {
    clearPreRenderTimer();
    revokeQueuedNext();
    if (
      !disposed &&
      isPlayingSegment &&
      activeTimeline &&
      activeEpoch !== null &&
      activeChunk &&
      !activeChunk.completed
    ) {
      schedulePreRender(activeTimeline, activeEpoch, activeChunk);
    }
  };

  const setTiming = (nextTiming: TimingParams): void => {
    if (Number.isFinite(nextTiming.charWpm) && nextTiming.charWpm > 0) {
      timing = { ...nextTiming };
      invalidateQueuedNextAndReschedule();
    }
  };

  const setPitchHz = (nextPitchHz: number): void => {
    if (Number.isFinite(nextPitchHz) && nextPitchHz > 0) {
      pitchHz = nextPitchHz;
      invalidateQueuedNextAndReschedule();
    }
  };

  const setToneShape = (nextToneShape: ToneShape): void => {
    toneShape = nextToneShape;
    invalidateQueuedNextAndReschedule();
  };

  const setRampSec = (nextRampSec: number): void => {
    if (Number.isFinite(nextRampSec) && nextRampSec >= 0) {
      envelope = { rampSec: nextRampSec };
      invalidateQueuedNextAndReschedule();
    }
  };

  const setVolume = (nextVolume: number): void => {
    volume = clampVolume(nextVolume);
    audioEl.volume = perceptualGain(volume);
  };

  const getCurrentTimeSec = (): number => {
    if (isPlayingSegment && drainingFinalLag) {
      return (
        finalChunkEndSec +
        Math.max(0, (performance.now() - finalEndedAtMs) / 1000)
      );
    }
    if (isPlayingSegment && activeChunk) {
      const localSec =
        Number.isFinite(audioEl.currentTime) && audioEl.currentTime >= 0
          ? audioEl.currentTime
          : 0;
      return activeChunk.chunkStartSec + localSec;
    }
    return 0;
  };

  const getProjectedTokenStarts = (upToSec: number): ScheduledTokenStart[] => {
    if (
      !isPlayingSegment ||
      !activeTimeline ||
      !activeChunk ||
      activeChunk.completed
    ) {
      return [];
    }
    return projectUpcomingTokenStarts(
      activeTimeline,
      activeChunk.nextCursor,
      timing,
      upToSec,
    );
  };

  const getAudioState = (): string => {
    return audioState;
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    resetPlaybackState();
    audioEl.removeEventListener("ended", handleEnded);
    audioEl.removeEventListener("pause", handlePause);
    audioEl.removeEventListener("playing", handlePlaying);
    audioEl.removeEventListener("error", handleError);
    setAudioState("wav:idle");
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
