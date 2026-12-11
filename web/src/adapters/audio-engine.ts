import type {
  AudioBackend,
  EnvelopeConfig,
  ScheduledTokenEnd,
  ScheduledTokenStart,
  TimingParams,
  ToneShape,
  UnitTimeline,
  UnitTransitionPrefix,
} from "../core/types.js";
import { createWavAudioEngine } from "./wav-audio-engine.js";
import { createWebAudioEngine } from "./web-audio-engine.js";

export const DEFAULT_RAMP_SEC = 0.005;

export interface UnitTransitionOptions {
  prefix: UnitTransitionPrefix;
  alreadyElapsedSilenceSec: number;
}

export interface AudioEngineCallbacks {
  onScheduledWindow(
    epoch: number,
    tokenEnds: readonly ScheduledTokenEnd[],
    completed: boolean,
    tokenStarts: readonly ScheduledTokenStart[],
  ): void;
  onUnderrun(epoch: number): void;
  onOsInterrupt(): void;
  onStateChange?(audioState: string): void;
}

export interface AudioEngineOptions {
  timing: TimingParams;
  pitchHz: number;
  toneShape?: ToneShape;
  volume: number;
  envelope?: EnvelopeConfig;
  callbacks: AudioEngineCallbacks;
}

export interface AudioEngine {
  unlock(): Promise<void>;
  startSegment(
    timeline: UnitTimeline,
    startTokenIndex: number,
    epoch: number,
    includeIdleLeadIn: boolean,
    transition?: UnitTransitionOptions,
  ): void;
  stopSegment(): void;
  setTiming(timing: TimingParams): void;
  setPitchHz(pitchHz: number): void;
  setToneShape(toneShape: ToneShape): void;
  setRampSec(rampSec: number): void;
  setVolume(volume: number): void;
  getCurrentTimeSec(): number;
  getProjectedTokenStarts(upToSec: number): ScheduledTokenStart[];
  getAudioState(): string;
  dispose(): void;
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) {
    return 0;
  }
  return Math.max(0, Math.min(1, volume));
}

export function perceptualGain(volume: number): number {
  const clamped = clampVolume(volume);
  return clamped * clamped;
}

export function createAudioEngine(
  backend: AudioBackend,
  options: AudioEngineOptions,
): AudioEngine {
  if (backend === "web-audio") {
    return createWebAudioEngine(options);
  }
  return createWavAudioEngine(options);
}
