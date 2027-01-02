import {
  getAbbreviationSettingsForLanguage,
  normalizeAbbreviationLanguage,
  resolveSessionAbbreviations,
} from "../core/abbreviations.js";
import {
  MAX_DOCUMENT_JSON_BYTES,
  WORKERS_CACHE_NAME,
} from "../core/constants.js";
import { getLocale } from "../core/i18n.js";
import {
  advanceReveal,
  assembleLastSentenceRuns,
  beginScrub,
  commitPendingSeek,
  createPlaybackState,
  endScrub,
  endUnit,
  getAnchorTokenIndex,
  isCurrentEpoch,
  jumpToUnitStart,
  loadTimeline,
  pause,
  play,
  PlaybackState,
  rebuildTimelinePreservingSentence,
  recordScheduledWindow,
  selectDefaultUnitNode,
  setExposeBeforePlaying,
  shouldAutoAdvanceAfterUnit,
  shouldStepToNextUnit,
  shouldStepToPreviousUnit,
  shouldStepWordToNextUnit,
  shouldStepWordToPreviousUnit,
  stepSentenceBackward,
  stepSentenceForward,
  stepWord,
  undoUnitStart,
  updateScrubByDeltaY,
} from "../core/playback.js";
import {
  buildTopBarNavModel,
  computeUnitOrderIndex,
  findAlignedEditions,
  findAlignedTargetUnit,
  flattenWorkOutline,
  getBrowseNodeAcquisition,
  getBrowseNodeWorkRef,
  isContentVariantChange,
  mergeCatalogNodesForWork,
  mergeWorkUnitsForNavigation,
  pickMatchingVariantUnit,
  resolveEffectiveTopBarNavDepth,
  selectCatalogNodesForWork,
  selectNextPrefetchUnit,
  selectStaleOnDemandWorks,
} from "../core/remote_catalog.js";
import {
  buildPluginBrowseParams,
  computeOutlineSettingsKey,
  createDefaultDeviceSettings,
  createDefaultListeningThread,
  createDefaultSyncedSettings,
  createDefaultThreadPrefs,
  encodeContentVariantQuery,
  normalizeOmittedPunctuationModes,
  reconcileThreadPluginSettings,
  resolvePresentationStates,
} from "../core/storage.js";
import {
  planPostAuthSyncBootstrap,
  resolveThread412Conflict,
} from "../core/sync_diff.js";
import {
  cloneThreadFromActive,
  findReusableThreadForWork,
  isSyncableThread,
  resolveThreadNameForWorkChange,
  stripOfflineCopySuffix,
} from "../core/threads.js";
import {
  buildUnitTransitionPrefix,
  buildWordSpaceTransitionPrefix,
  compileUnitTimeline,
  findAlignedTokenIndex,
} from "../core/timeline.js";
import type {
  BootstrapPlugin,
  BrowseNode,
  BrowseResponse,
  CachedPluginHelp,
  CatalogNodeRecord,
  ContentOrigin,
  DeviceSettings,
  HelpDocument,
  LibraryWorkRecord,
  ListeningThread,
  LongMorseDocument,
  PluginMetadataRecord,
  ServerThreadPayload,
  SessionMeta,
  SettingScalar,
  SyncedSettings,
  SyncedSettingsRecord,
  SyncOutboxOp,
  ThreadRecord,
  TimingParams,
  TranscriptRun,
  UnitTimeline,
} from "../core/types.js";
import {
  createAudioEngine,
  type AudioEngine,
  type UnitTransitionOptions,
} from "../adapters/audio-engine.js";
import {
  HttpStatusError,
  LongMorseHttpClient,
} from "../adapters/http_client.js";
import {
  deleteLongMorseDB,
  LongMorseIDB,
  openLongMorseDB,
} from "../adapters/idb.js";
import { extractLowerExtension } from "../adapters/local_import.js";
import {
  createWakeLockController,
  type WakeLockController,
} from "../adapters/wake-lock.js";
import {
  flattenCatalogTree,
  runWorkerImport,
} from "../adapters/worker_host.js";

const EMPTY_TIMELINE: UnitTimeline = {
  tokens: [],
  wordTokenIndices: [],
  sentences: [],
  totalDits: 0,
  totalKeyedDits: 0,
  totalSpaceDits: 0,
  totalWordSpaces: 0,
};
import {
  NavDrawerController,
  type PluginHelpEntry,
} from "./drawer_nav.js";
import { LocationPickerController } from "./location_picker.js";
import { PlayerView } from "./player_view.js";
import { SettingsDrawerController } from "./settings_drawer.js";
import {
  makeWorkKey,
  ThreadsModalController,
  type ThreadsModalOpenData,
} from "./threads_modal.js";

export interface LoadActiveThreadDocumentOptions {
  allowRemoteFetch?: boolean;
  requireInLibrary?: boolean;
}

export interface ActiveThreadHydrationInput {
  record: ThreadRecord;
  allowRemoteFetch: boolean;
  requireInLibrary: boolean;
  online: boolean;
  plugin: BootstrapPlugin | undefined;
  libraryWork: LibraryWorkRecord | undefined;
  knownUnit: CatalogNodeRecord | undefined;
}

export interface ActiveThreadHydrationPlan {
  shouldFetch: boolean;
  needOutline: boolean;
  workRef: string;
  targetRef: string;
  unitTitle: string;
  orderIndex?: number;
  unavailableReason?: string;
}

/**
 * Decides whether and how to fetch an uncached active thread's unit document
 * without resurrecting removed works or failing silently when unavailable.
 */
export function planActiveThreadHydration(
  input: ActiveThreadHydrationInput,
): ActiveThreadHydrationPlan {
  const {
    record,
    allowRemoteFetch,
    requireInLibrary,
    online,
    plugin,
    libraryWork,
    knownUnit,
  } = input;
  const t = record.currentThread;
  const defaultTitle = knownUnit?.title || t.unitId;
  const isWorkOutline = Boolean(plugin?.capabilities?.workOutline);
  const workRef = libraryWork?.workRef || t.workRef || t.workId;
  const targetRef = isWorkOutline
    ? knownUnit?.pluginRef || t.pluginRef || t.unitId
    : knownUnit?.pluginRef || t.pluginRef || t.workRef || t.unitId;
  const base: ActiveThreadHydrationPlan = {
    shouldFetch: false,
    needOutline: false,
    workRef,
    targetRef,
    unitTitle: defaultTitle,
    ...(knownUnit ? { orderIndex: knownUnit.orderIndex } : {}),
  };

  if (!allowRemoteFetch) {
    return base;
  }
  if (requireInLibrary && !libraryWork) {
    // Work was removed from (or never added to) Library on this device: do not resurrect it on reload.
    return base;
  }
  if (record.origin === "local") {
    return {
      ...base,
      unavailableReason: "Local file is not available on this device.",
    };
  }
  if (!online) {
    return {
      ...base,
      unavailableReason: "Offline — this section is not cached locally.",
    };
  }
  if (!plugin || plugin.status !== "ready") {
    return {
      ...base,
      unavailableReason: "Source is currently unavailable.",
    };
  }
  return {
    ...base,
    shouldFetch: true,
    needOutline: isWorkOutline && !libraryWork,
  };
}

export interface StartPlayingOptions {
  includeIdleLeadIn?: boolean;
  includeWordSpaceLeadIn?: boolean;
  autoAdvanceTransition?: {
    alreadyElapsedSilenceSec: number;
  };
}

export interface PlaybackStartPlan {
  includeIdleLeadIn: boolean;
  resetAutoAdvanceCount: boolean;
  transition: UnitTransitionOptions | undefined;
}

export type UnitStartTarget =
  | number
  | "last-sentence"
  | "last-word"
  | "end";

export type PlayerNavKeyAction =
  | "word-prev"
  | "word-next"
  | "sentence-prev"
  | "sentence-next"
  | "home"
  | "end"
  | "toggle-play-pause";

export interface CrossUnitStepPlan {
  unit: CatalogNodeRecord;
  startTarget: UnitStartTarget;
  carryoverContext: readonly TranscriptRun[] | null;
}

interface NavigateToUnitOptions {
  startTarget?: UnitStartTarget;
  autoplay?: boolean;
  includeIdleLeadIn?: boolean;
  includeWordSpaceLeadIn?: boolean;
  autoAdvanceTransition?: {
    baseElapsedSilenceSec: number;
    startedAtWallMs: number;
  };
  carryoverContext?: readonly TranscriptRun[] | null;
}

/**
 * Resolves runtime `TimingParams` from thread/default spacing preferences.
 * Both Farnsworth `effectiveWpm` and `additionalWordSpaceSec` are gated on
 * `trainingSpaceEnabled` so disabling training space stops extra spacing
 * immediately without clearing the stored `additionalWordSpaceMs` setting.
 */
export function resolveThreadTimingParams(
  prefs: Pick<
    ListeningThread,
    "wpm" | "trainingSpaceEnabled" | "effectiveWpm" | "additionalWordSpaceMs"
  >,
): TimingParams {
  return {
    charWpm: prefs.wpm,
    ...(prefs.trainingSpaceEnabled
      ? {
          effectiveWpm: prefs.effectiveWpm,
          additionalWordSpaceSec: prefs.additionalWordSpaceMs / 1000,
        }
      : { additionalWordSpaceSec: 0 }),
  };
}

/**
 * Resolves lead-in silence and optional auto-advance separator transitions
 * before starting playback of a segment.
 */
export function buildPlaybackStartPlan(
  paragraphSeparator: string,
  timing: TimingParams,
  options?: StartPlayingOptions,
): PlaybackStartPlan {
  if (options?.autoAdvanceTransition) {
    return {
      includeIdleLeadIn: false,
      resetAutoAdvanceCount: false,
      transition: {
        prefix: buildUnitTransitionPrefix(paragraphSeparator, timing),
        alreadyElapsedSilenceSec:
          options.autoAdvanceTransition.alreadyElapsedSilenceSec,
      },
    };
  }
  if (options?.includeWordSpaceLeadIn) {
    return {
      includeIdleLeadIn: false,
      resetAutoAdvanceCount: true,
      transition: {
        prefix: buildWordSpaceTransitionPrefix(timing),
        alreadyElapsedSilenceSec: 0,
      },
    };
  }
  return {
    includeIdleLeadIn: options?.includeIdleLeadIn ?? true,
    resetAutoAdvanceCount: true,
    transition: undefined,
  };
}

export function extractCarryoverContext(
  timeline: UnitTimeline | null,
): readonly TranscriptRun[] | null {
  if (!timeline) {
    return null;
  }
  const runs = assembleLastSentenceRuns(timeline);
  return runs.length > 0 ? runs : null;
}

export function resolveUnitStartTokenIndex(
  timeline: UnitTimeline,
  startTarget: UnitStartTarget,
): number {
  if (startTarget === "last-sentence") {
    return (
      timeline.sentences[timeline.sentences.length - 1]?.startTokenIndex ?? 0
    );
  }
  if (startTarget === "last-word" || startTarget === "end") {
    return (
      timeline.wordTokenIndices[timeline.wordTokenIndices.length - 1] ?? 0
    );
  }
  return startTarget;
}

function planCrossUnitStep(
  dir: -1 | 1,
  playback: PlaybackState,
  units: readonly CatalogNodeRecord[],
  activeUnitId: string,
  atStart: (state: PlaybackState) => boolean,
  atEnd: (state: PlaybackState) => boolean,
  backwardTarget: "last-sentence" | "last-word",
): CrossUnitStepPlan | null {
  const curIdx = units.findIndex((u) => u.unitId === activeUnitId);
  if (curIdx < 0) {
    return null;
  }
  if (dir < 0 && atStart(playback)) {
    const prev = units[curIdx - 1];
    if (prev && prev.unitId) {
      return {
        unit: prev,
        startTarget: backwardTarget,
        carryoverContext: null,
      };
    }
    return null;
  }
  if (dir > 0 && atEnd(playback)) {
    const next = units[curIdx + 1];
    if (next && next.unitId) {
      return {
        unit: next,
        startTarget: 0,
        carryoverContext: extractCarryoverContext(playback.timeline),
      };
    }
    return null;
  }
  return null;
}

export function planCrossUnitSentenceStep(
  dir: -1 | 1,
  playback: PlaybackState,
  units: readonly CatalogNodeRecord[],
  activeUnitId: string,
): CrossUnitStepPlan | null {
  return planCrossUnitStep(
    dir,
    playback,
    units,
    activeUnitId,
    shouldStepToPreviousUnit,
    shouldStepToNextUnit,
    "last-sentence",
  );
}

export function planCrossUnitWordStep(
  dir: -1 | 1,
  playback: PlaybackState,
  units: readonly CatalogNodeRecord[],
  activeUnitId: string,
): CrossUnitStepPlan | null {
  return planCrossUnitStep(
    dir,
    playback,
    units,
    activeUnitId,
    shouldStepWordToPreviousUnit,
    shouldStepWordToNextUnit,
    "last-word",
  );
}

const PLAYER_NAV_KEY_MAP: Readonly<Record<string, PlayerNavKeyAction>> = {
  ArrowLeft: "word-prev",
  ArrowRight: "word-next",
  PageUp: "sentence-prev",
  PageDown: "sentence-next",
  Home: "home",
  End: "end",
  " ": "toggle-play-pause",
  Spacebar: "toggle-play-pause",
};

/** Maps unmodified desktop navigation keys to player actions; returns null with modifiers. */
export function resolvePlayerNavKeyAction(ev: {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): PlayerNavKeyAction | null {
  if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) {
    return null;
  }
  return PLAYER_NAV_KEY_MAP[ev.key] ?? null;
}

/** Returns true when pressing Home should step to the previous unit instead of restarting this unit. */
export function shouldHomeStepToPreviousUnit(state: PlaybackState): boolean {
  if (state.timeline.tokens.length === 0) {
    return true;
  }
  if (state.status === "ended") {
    return false;
  }
  return getAnchorTokenIndex(state) === 0 && state.heardThroughIndex < 0;
}

/** Returns true when pressing End should advance to the end of the next unit instead of ending this unit. */
export function shouldEndStepToNextUnit(state: PlaybackState): boolean {
  if (state.timeline.tokens.length === 0) {
    return true;
  }
  return state.status === "ended";
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest?.("input, textarea, select, [contenteditable]"));
}

/** Returns true when Space should activate a focused interactive control other than play/pause. */
export function isSpaceInteractiveControl(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return Boolean(
    el.closest?.(
      'button:not(#play-pause-btn), a[href], [role="button"]:not(#play-pause-btn), summary',
    ),
  );
}

function byElement(doc: Document, id: string): Element {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing required element #${id}`);
  }
  return el;
}

function byId<T extends HTMLElement>(doc: Document, id: string): T {
  return byElement(doc, id) as T;
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export class LongMorseApp {
  private idb!: LongMorseIDB;
  private deviceSettings!: DeviceSettings;
  private syncedSettingsRec!: SyncedSettingsRecord;
  private sessionMeta: SessionMeta = { lastSignedInUser: null };
  private plugins: BootstrapPlugin[] = [];
  private failedOutlineRefreshKeys = new Set<string>();
  private outlineRefreshInFlight = false;
  private outlineSettingRefreshSeq = 0;
  private pluginMetaRecords: PluginMetadataRecord[] = [];
  private coreHelpByLocale = new Map<string, HelpDocument>();
  private coreHelpInFlight = new Map<string, Promise<void>>();
  private threads: ThreadRecord[] = [];
  private libraryWorks: LibraryWorkRecord[] = [];
  private allCatalogNodes: CatalogNodeRecord[] = [];
  private get catalogNodes(): CatalogNodeRecord[] {
    return this.selectActiveCatalogNodes();
  }
  private set catalogNodes(nodes: CatalogNodeRecord[]) {
    this.allCatalogNodes = nodes;
  }

  private getOutlineSettingsKeyForWork(
    pluginId: string,
    canonicalWorkId: string | undefined,
    thread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
  ): string {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    return computeOutlineSettingsKey(
      plugin?.settingsSchema,
      thread,
      canonicalWorkId,
    );
  }

  private selectActiveCatalogNodes(): CatalogNodeRecord[] {
    if (this.allCatalogNodes.length === 0) {
      return this.allCatalogNodes;
    }
    const active = this.getActiveThread()?.currentThread ?? null;
    if (!active || !active.workId) {
      return this.pickFirstVariantPerWork(this.allCatalogNodes);
    }
    const work = this.libraryWorks.find(
      (w) => w.pluginId === active.pluginId && w.workId === active.workId,
    );
    const activeKey = this.getOutlineSettingsKeyForWork(
      active.pluginId,
      work?.canonicalWorkId,
      active,
    );
    const hasExactActive = this.allCatalogNodes.some(
      (n) =>
        n.pluginId === active.pluginId &&
        n.workId === active.workId &&
        (n.outlineSettingsKey ?? "") === activeKey,
    );
    if (!hasExactActive) {
      return this.pickFirstVariantPerWork(this.allCatalogNodes);
    }
    const out: CatalogNodeRecord[] = [];
    const seenWorkVariant = new Map<string, string>();
    for (const n of this.allCatalogNodes) {
      const wk = `${n.pluginId}\0${n.workId}`;
      const nv = n.outlineSettingsKey ?? "";
      if (n.pluginId === active.pluginId && n.workId === active.workId) {
        if (nv === activeKey) {
          out.push(n);
        }
        continue;
      }
      const chosen = seenWorkVariant.get(wk);
      if (chosen === undefined) {
        seenWorkVariant.set(wk, nv);
        out.push(n);
      } else if (chosen === nv) {
        out.push(n);
      }
    }
    return out;
  }

  private pickFirstVariantPerWork(
    nodes: readonly CatalogNodeRecord[],
  ): CatalogNodeRecord[] {
    const out: CatalogNodeRecord[] = [];
    const seenWorkVariant = new Map<string, string>();
    for (const n of nodes) {
      const wk = `${n.pluginId}\0${n.workId}`;
      const nv = n.outlineSettingsKey ?? "";
      const chosen = seenWorkVariant.get(wk);
      if (chosen === undefined) {
        seenWorkVariant.set(wk, nv);
        out.push(n);
      } else if (chosen === nv) {
        out.push(n);
      }
    }
    return out;
  }

  private async pruneUnusedOutlineVariantsForWork(
    pluginId: string,
    workId: string,
  ): Promise<void> {
    if (!pluginId || !workId) {
      return;
    }
    const work = this.libraryWorks.find(
      (w) => w.pluginId === pluginId && w.workId === workId,
    );
    const keepKeys = new Set<string>();
    for (const tr of this.threads) {
      if (
        tr.currentThread.pluginId === pluginId &&
        tr.currentThread.workId === workId
      ) {
        keepKeys.add(
          this.getOutlineSettingsKeyForWork(
            pluginId,
            work?.canonicalWorkId,
            tr.currentThread,
          ),
        );
      }
    }
    // Always preserve at least one variant if no threads currently reference the work.
    if (keepKeys.size === 0) {
      return;
    }
    await this.idb.pruneUnusedOutlineVariants(pluginId, workId, keepKeys);
    this.catalogNodes = await this.idb.listCatalogNodes();
  }
  private activeDocument: LongMorseDocument | null = null;
  private timeline: UnitTimeline | null = null;
  private playback: PlaybackState = createPlaybackState(EMPTY_TIMELINE);
  private carryoverContext: readonly TranscriptRun[] | null = null;
  private scrubStartWordPos = 0;
  private audioEngine: AudioEngine | null = null;
  private wakeLock: WakeLockController | null = null;
  private rafId: number | null = null;
  private undoTimerId: ReturnType<typeof setTimeout> | null = null;
  private autoAdvancedCount = 0;
  private remoteWorkUnits = new Map<string, BrowseNode[]>();
  private remoteWorkGroupId = new Map<string, string>();
  private remoteOutlinePending = new Set<string>();
  private prefetchInFlight = new Set<string>();
  private unitNavigationPending = false;
  private swStatusLabel = "Checking";
  private pendingOutboxCount = 0;
  private threadSyncErrors = new Map<string, { code: string; message: string }>();
  private principal: { userId: string; username: string; role: string } | null =
    null;
  private registrationEnabled = false;
  private pendingAuthToken: { mode: "verify" | "reset"; token: string } | null =
    null;

  private readonly playerView: PlayerView;
  private readonly navDrawer: NavDrawerController;
  private readonly settingsDrawer: SettingsDrawerController;
  private readonly threadsModal: ThreadsModalController;
  private readonly locationPicker: LocationPickerController;

  constructor(
    private readonly doc: Document = document,
    private readonly http: LongMorseHttpClient = new LongMorseHttpClient(),
  ) {
    this.playerView = new PlayerView(
      {
        viewport: byId(doc, "transcript-viewport"),
        prevContextWrap: byId(doc, "transcript-prev-context"),
        prevContextText: byId(doc, "transcript-prev-context-text"),
        emptyState: byId(doc, "empty-state"),
        transcriptContent: byId(doc, "transcript-content"),
        timeProgress: byId(doc, "time-progress"),
        threadProgress: byId(doc, "thread-progress"),
        sentenceProgress: byId(doc, "sentence-progress"),
        muteIndicator: byId(doc, "mute-indicator"),
        playPauseBtn: byId(doc, "play-pause-btn"),
        playIcon: byElement(doc, "play-icon"),
        pauseIcon: byElement(doc, "pause-icon"),
        prevSentenceBtn: byId(doc, "prev-sentence-btn"),
        nextSentenceBtn: byId(doc, "next-sentence-btn"),
        unitStartBtn: byId(doc, "unit-start-btn"),
        prevUnitBtn: byId(doc, "prev-unit-btn"),
        nextUnitBtn: byId(doc, "next-unit-btn"),
        topBar: byId(doc, "top-bar"),
        locationLabel: byId(doc, "location-label"),
        locationBtn: byId(doc, "location-btn") as HTMLButtonElement,
        threadsBtn: byId(doc, "threads-btn") as HTMLButtonElement,
        topOuterGroupSelect: byId(
          doc,
          "top-outer-group-select",
        ) as HTMLSelectElement,
        topGroupSelect: byId(doc, "top-group-select") as HTMLSelectElement,
        topUnitSelect: byId(doc, "top-unit-select") as HTMLSelectElement,
        unitStepGroup: byId(doc, "unit-step-group"),
        wakeLockBadge: byId(doc, "wake-lock-badge"),
        authBanner: byId(doc, "auth-banner"),
        authBannerMessage: byId(doc, "auth-banner-message"),
        errorBanner: byId(doc, "error-banner"),
        errorMessage: byId(doc, "error-message"),
        undoBanner: byId(doc, "undo-banner"),
        undoMessage: byId(doc, "undo-message"),
      },
      {
        onTokenClick: (idx) => this.handleTokenClick(idx),
        onScrubStart: () => {
          this.stopPlaybackAudio();
          const res = beginScrub(this.playback);
          this.playback = res.state;
          this.scrubStartWordPos = res.startWordPos;
        },
        onScrubMoveDeltaY: (dy) => {
          this.playback = updateScrubByDeltaY(
            this.playback,
            this.scrubStartWordPos,
            dy,
          );
          this.playerView.syncTranscript(this.playback);
        },
        onScrubEnd: () => {
          const wasPlaying = this.playback.wasPlayingBeforeScrub;
          this.playback = endScrub(this.playback);
          void this.persistActivePosition(this.playback.targetTokenIndex);
          if (wasPlaying) {
            void this.startPlaying({
              includeIdleLeadIn: false,
              includeWordSpaceLeadIn: true,
            });
          } else {
            this.renderPlayer();
          }
        },
      },
    );

    this.navDrawer = new NavDrawerController(
      {
        drawer: byId(doc, "nav-drawer"),
        backdrop: byId(doc, "nav-backdrop"),
        closeBtn: byId(doc, "nav-close-btn"),
        tabButtons: [...doc.querySelectorAll<HTMLButtonElement>("[data-nav-section]")],
        panels: {
          library: byId(doc, "nav-panel-library"),
          sources: byId(doc, "nav-panel-sources"),
          account: byId(doc, "nav-panel-account"),
          about: byId(doc, "nav-panel-about"),
        },
        ...(doc.getElementById("nav-admin-footer")
          ? { navAdminFooter: doc.getElementById("nav-admin-footer")! }
          : {}),
      },
      {
        onOpenWork: (
          pluginId,
          workId,
          workTitle,
          unitId,
          pluginRef,
          origin,
          preserveThreadPosition,
        ) =>
          void this.openWorkUnit(
            pluginId,
            workId,
            workTitle,
            unitId,
            pluginRef,
            origin,
            preserveThreadPosition,
          ),
        onDeleteWork: (workId, pluginId) =>
          void this.handleDeleteWork(workId, pluginId),
        onBrowsePlugin: (
          pluginId,
          parentId,
          query,
          noCache,
          cursor,
          scope,
          fields,
        ) =>
          this.handleBrowsePlugin(
            pluginId,
            parentId,
            query,
            noCache,
            cursor,
            scope,
            fields,
          ),
        onDownloadBrowseNode: (pluginId, node, openAfterAdd) =>
          this.handleDownloadBrowseNode(pluginId, node, openAfterAdd),
        onImportLocalFile: (pluginId, file) =>
          this.handleImportLocalFile(pluginId, file),
        onLogin: (u, p) => this.handleLogin(u, p),
        onLogout: () => this.handleLogout(),
        onChangePassword: (c, n) => this.handleChangePassword(c, n),
        onRegister: (u, p, e) => this.handleRegister(u, p, e),
        onVerifyEmail: (tok) => this.handleVerifyEmail(tok),
        onRequestPasswordReset: (id) => this.handleRequestPasswordReset(id),
        onConfirmPasswordReset: (tok, pw) => this.handleConfirmPasswordReset(tok, pw),
        onClearPendingAuthToken: () => {
          this.pendingAuthToken = null;
          this.refreshOpenDrawers();
        },
        onSyncNow: () => this.syncNow(true),
      },
    );

    this.settingsDrawer = new SettingsDrawerController(
      {
        drawer: byId(doc, "settings-drawer"),
        backdrop: byId(doc, "settings-backdrop"),
        closeBtn: byId(doc, "settings-close-btn"),
        resetBtn: byId(doc, "settings-reset-btn"),
        tabButtons: [
          ...doc.querySelectorAll<HTMLButtonElement>("[data-settings-tab]"),
        ],
        panels: {
          cw: byId(doc, "settings-panel-cw"),
          text: byId(doc, "settings-panel-text"),
          src: byId(doc, "settings-panel-src"),
          style: byId(doc, "settings-panel-style"),
          sys: byId(doc, "settings-panel-sys"),
        },
        abbrevBackdrop: byId(doc, "cw-abbreviations-backdrop"),
        abbrevModal: byId(doc, "cw-abbreviations-modal"),
        abbrevModalTitle: byId(doc, "cw-abbreviations-modal-title"),
        abbrevModalCount: byId(doc, "cw-abbreviations-modal-count"),
        abbrevModalHint: byId(doc, "cw-abbreviations-modal-hint"),
        abbrevSelectAllBtn: byId(doc, "cw-abbreviations-select-all-btn"),
        abbrevSelectNoneBtn: byId(doc, "cw-abbreviations-select-none-btn"),
        abbrevList: byId(doc, "cw-abbreviations-list"),
        abbrevDoneBtn: byId(doc, "cw-abbreviations-done-btn"),
        omitPunctBackdrop: byId(doc, "omit-punctuation-backdrop"),
        omitPunctModal: byId(doc, "omit-punctuation-modal"),
        omitPunctModalTitle: byId(doc, "omit-punctuation-modal-title"),
        omitPunctModalCount: byId(doc, "omit-punctuation-modal-count"),
        omitPunctModalHint: byId(doc, "omit-punctuation-modal-hint"),
        omitPunctKeepEndingsBtn: byId<HTMLButtonElement>(
          doc,
          "omit-punctuation-keep-endings-btn",
        ),
        omitPunctSelectAllBtn: byId<HTMLButtonElement>(
          doc,
          "omit-punctuation-select-all-btn",
        ),
        omitPunctSelectNoneBtn: byId<HTMLButtonElement>(
          doc,
          "omit-punctuation-select-none-btn",
        ),
        omitPunctList: byId(doc, "omit-punctuation-list"),
        omitPunctDoneBtn: byId<HTMLButtonElement>(
          doc,
          "omit-punctuation-done-btn",
        ),
      },
      {
        onDeviceChange: (patch) => void this.updateDeviceSettings(patch),
        onSyncedChange: (patch) => void this.updateSyncedSettings(patch),
        onThreadChange: (patch) => void this.updateActiveThread(patch),
        onThreadPluginSettingChange: (k, v) =>
          void this.updateThreadPluginSetting(k, v),
        onGlobalPluginSettingChange: (pid, k, v) =>
          void this.updateGlobalPluginSetting(pid, k, v),
        onClearRemoteContent: () => void this.handleClearRemoteContent(),
        onClearLocalImports: () => void this.handleClearLocalImports(),
        onResetAllLocalData: () => void this.handleResetAllLocalData(),
        onReloadApp: () => void this.handleReloadApp(),
        onExportDiagnostics: () => this.handleExportDiagnostics(),
        onResetDefaults: () => void this.handleResetDefaults(),
        onSwitchEdition: (pid, wid) =>
          void this.switchToAlignedEdition(pid, wid),
      },
    );

    this.threadsModal = new ThreadsModalController({
      modal: byId(doc, "threads-modal"),
      backdrop: byId(doc, "threads-backdrop"),
      closeBtn: byId(doc, "threads-close-btn"),
      conflictBanner: byId(doc, "threads-conflict-banner"),
      searchWrap: byId(doc, "threads-search-wrap"),
      searchInput: byId(doc, "threads-search-input"),
      currentSection: byId(doc, "threads-current-section"),
      otherList: byId(doc, "threads-other-list"),
      quotaStatusEl: doc.getElementById("threads-quota-status") ?? undefined,
      newThreadBtn: byId(doc, "new-thread-btn"),
      onSelectThread: (id) => void this.switchToThread(id),
      onCreateThread: () => void this.handleCreateThread(),
      onRenameThread: (id, name) => void this.handleRenameThread(id, name),
      onDeleteThread: (id) => void this.handleDeleteThread(id),
      onDownloadWork: (pid, wid, pref, wref, uid) =>
        void this.hydrateThreadWork(pid, wid, pref, wref, uid),
      onResolveKeepOffline: (cid) => void this.resolveConflictKeepOffline(cid),
      onResolveUseServer: (cid) => void this.resolveConflictUseServer(cid),
      onResolveKeepBoth: (cid) => void this.resolveConflictKeepBoth(cid),
    });

    this.locationPicker = new LocationPickerController({
      modal: byId(doc, "location-modal"),
      backdrop: byId(doc, "location-backdrop"),
      closeBtn: byId(doc, "location-close-btn"),
      searchInput: byId(doc, "location-search-input"),
      breadcrumbEl: byId(doc, "location-breadcrumb"),
      treeEl: byId(doc, "location-tree"),
      onSelectUnit: (pid, wid, wt, uid, pref, orig) => {
        const active = this.getActiveThread()?.currentThread;
        if (!active || active.pluginId !== pid || active.workId !== wid) {
          void this.openWorkUnit(pid, wid, wt, uid, pref, orig);
          return;
        }
        void this.navigateToUnit(pid, wid, wt, uid, pref, orig);
      },
      onSelectEdition: (pid, wid) =>
        void this.switchToAlignedEdition(pid, wid),
    });

    this.bindStaticControls();
  }

  private bindStaticControls(): void {
    byId(this.doc, "menu-btn").addEventListener("click", () => {
      void this.openNavDrawer("library");
    });
    byId(this.doc, "empty-open-sources-btn").addEventListener("click", () => {
      void this.openNavDrawer("sources");
    });
    byId(this.doc, "empty-open-help-btn").addEventListener("click", () => {
      void this.openNavDrawer("about");
    });
    byId(this.doc, "settings-btn").addEventListener("click", () => {
      this.openSettingsDrawer();
    });
    byId(this.doc, "threads-btn").addEventListener("click", () => {
      this.openThreadsModal();
    });
    byId(this.doc, "location-btn").addEventListener("click", () => {
      const t = this.getActiveThread()?.currentThread;
      const mergedNodes = mergeCatalogNodesForWork(
        this.catalogNodes,
        t?.workId ?? null,
        this.getUnitListForActiveWork(),
      );
      this.locationPicker.open(
        mergedNodes,
        t?.workId ?? null,
        t?.unitId ?? null,
        {
          alignedEditions: this.getAlignedEditionsForActive(),
          activeWorkKey: this.getActiveWorkKey() ?? null,
        },
      );
    });
    const topOuterGroupSelect = byId(
      this.doc,
      "top-outer-group-select",
    ) as HTMLSelectElement;
    topOuterGroupSelect.addEventListener("change", () => {
      const t = this.getActiveThread()?.currentThread;
      if (!t) return;
      const outerGroupId = topOuterGroupSelect.value;
      const workNodes = this.getCatalogNodesForActiveWork();
      const childGroups = workNodes
        .filter((n) => n.kind === "group" && n.parentId === outerGroupId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      for (const grp of childGroups) {
        const groupUnits = workNodes
          .filter(
            (n) => n.kind === "unit" && n.unitId && n.parentId === grp.nodeId,
          )
          .sort((a, b) => a.orderIndex - b.orderIndex);
        if (groupUnits.length === 0) continue;
        const first = selectDefaultUnitNode(groupUnits) ?? groupUnits[0];
        if (first && first.unitId) {
          void this.navigateToUnit(
            first.pluginId,
            first.workId,
            first.workTitle,
            first.unitId,
            first.pluginRef,
            first.origin,
            { startTarget: 0 },
          );
          return;
        }
      }
      this.renderPlayer();
    });
    const topGroupSelect = byId(this.doc, "top-group-select") as HTMLSelectElement;
    topGroupSelect.addEventListener("change", () => {
      const t = this.getActiveThread()?.currentThread;
      if (!t) return;
      const groupId = topGroupSelect.value;
      const workNodes = this.getCatalogNodesForActiveWork();
      const groupUnits = workNodes
        .filter((n) => n.kind === "unit" && n.unitId && n.parentId === groupId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const first = selectDefaultUnitNode(groupUnits) ?? groupUnits[0];
      if (first && first.unitId) {
        void this.navigateToUnit(
          first.pluginId,
          first.workId,
          first.workTitle,
          first.unitId,
          first.pluginRef,
          first.origin,
          { startTarget: 0 },
        );
      } else {
        this.renderPlayer();
      }
    });
    const topUnitSelect = byId(this.doc, "top-unit-select") as HTMLSelectElement;
    topUnitSelect.addEventListener("change", () => {
      const t = this.getActiveThread()?.currentThread;
      if (!t) return;
      const targetUnitId = topUnitSelect.value;
      const units = this.getUnitListForActiveWork();
      const target = units.find((u) => u.unitId === targetUnitId);
      if (target && target.unitId) {
        void this.navigateToUnit(
          target.pluginId,
          target.workId,
          target.workTitle,
          target.unitId,
          target.pluginRef,
          target.origin,
          { startTarget: 0 },
        );
      } else {
        this.renderPlayer();
      }
    });
    byId(this.doc, "play-pause-btn").addEventListener("click", () => {
      this.togglePlayPause();
    });
    byId(this.doc, "prev-sentence-btn").addEventListener("click", () => {
      void this.stepSentence(-1);
    });
    byId(this.doc, "next-sentence-btn").addEventListener("click", () => {
      void this.stepSentence(1);
    });
    byId(this.doc, "unit-start-btn").addEventListener("click", () => {
      this.handleJumpToUnitStart();
    });
    byId(this.doc, "undo-btn").addEventListener("click", () => {
      this.handleUndoUnitStart();
    });
    byId(this.doc, "undo-dismiss-btn").addEventListener("click", () => {
      this.dismissUndoBanner();
    });
    byId(this.doc, "prev-unit-btn").addEventListener("click", () => {
      void this.stepUnit(-1);
    });
    byId(this.doc, "next-unit-btn").addEventListener("click", () => {
      void this.stepUnit(1);
    });
    byId(this.doc, "auth-banner-signin-btn").addEventListener("click", () => {
      void this.openNavDrawer("account");
    });
    byId(this.doc, "auth-banner-dismiss-btn").addEventListener("click", () => {
      this.playerView.showAuthBanner(null);
    });
    byId(this.doc, "retry-btn").addEventListener("click", () => {
      void this.handleRetryAction();
    });

    this.doc.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        if (this.settingsDrawer.isAbbrevModalOpen()) {
          this.settingsDrawer.commitAndCloseAbbrevModal();
          return;
        }
        if (this.settingsDrawer.isOmitPunctModalOpen()) {
          this.settingsDrawer.commitAndCloseOmitPunctModal();
          return;
        }
        this.navDrawer.close();
        this.settingsDrawer.close();
        this.threadsModal.close();
        this.locationPicker.close();
        this.dismissUndoBanner();
        return;
      }
      const action = resolvePlayerNavKeyAction(ev);
      if (!action || this.isAnyOverlayOpen() || isEditableEventTarget(ev.target)) {
        return;
      }
      if (
        action === "toggle-play-pause" &&
        isSpaceInteractiveControl(ev.target)
      ) {
        return;
      }
      ev.preventDefault();
      switch (action) {
        case "word-prev":
          void this.stepWordBy(-1);
          break;
        case "word-next":
          void this.stepWordBy(1);
          break;
        case "sentence-prev":
          void this.stepSentence(-1);
          break;
        case "sentence-next":
          void this.stepSentence(1);
          break;
        case "home":
          if (shouldHomeStepToPreviousUnit(this.playback)) {
            void this.stepUnit(-1);
          } else {
            this.handleJumpToUnitStart();
          }
          break;
        case "end":
          if (shouldEndStepToNextUnit(this.playback)) {
            void this.stepUnit(1, "end");
          } else {
            this.handleJumpToUnitEnd();
          }
          break;
        case "toggle-play-pause":
          if (!ev.repeat) {
            this.togglePlayPause();
          }
          break;
      }
    });
  }

  private togglePlayPause(): void {
    if (this.playback.status === "playing") {
      this.pausePlayback();
    } else {
      void this.startPlaying({ includeIdleLeadIn: true });
    }
  }

  private isAnyOverlayOpen(): boolean {
    return (
      this.navDrawer.isOpen() ||
      this.settingsDrawer.isOpen() ||
      this.settingsDrawer.isAbbrevModalOpen() ||
      this.settingsDrawer.isOmitPunctModalOpen() ||
      this.threadsModal.isOpen() ||
      this.locationPicker.isOpen()
    );
  }

  async init(): Promise<void> {
    const db = await openLongMorseDB();
    this.idb = new LongMorseIDB(db);
    await this.idb.sweepOrphanedStaging();
    await this.reloadFromIDB();
    this.applyThemeAndTypography();
    this.applyLocale();

    this.wakeLock = createWakeLockController((status) => {
      if (this.deviceSettings.wakeLockEnabled && status === "denied") {
        this.playerView.showWakeLockBadge(
          "Screen wake lock unavailable in this browser state.",
        );
      } else {
        this.playerView.showWakeLockBadge(null);
      }
    });

    this.captureAuthLinkToken();
    await this.refreshBootstrapAndSync();
    await this.loadActiveThreadDocument(null, undefined, {
      allowRemoteFetch: true,
      requireInLibrary: true,
    });
    if (this.pendingAuthToken) {
      await this.openNavDrawer("account");
    }
  }

  private captureAuthLinkToken(): void {
    if (typeof window === "undefined" || !window.location?.search) return;
    const params = new URLSearchParams(window.location.search);
    const verifyTok = params.get("verify")?.trim();
    const resetTok = params.get("reset")?.trim();
    if (!verifyTok && !resetTok) return;
    this.pendingAuthToken = verifyTok
      ? { mode: "verify", token: verifyTok }
      : { mode: "reset", token: resetTok! };
    try {
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.hash,
      );
    } catch {
      // Ignore history restriction errors.
    }
  }

  setServiceWorkerStatus(label: string): void {
    this.swStatusLabel = label;
  }

  private async reloadFromIDB(): Promise<void> {
    const ua =
      typeof navigator !== "undefined" ? navigator.userAgent : "";
    const navLang =
      typeof navigator !== "undefined" ? navigator.language : "";
    this.deviceSettings =
      (await this.idb.getDeviceSettings(ua, navLang)) ??
      createDefaultDeviceSettings(ua, navLang);
    this.syncedSettingsRec = (await this.idb.getSyncedSettingsRecord()) ?? {
      key: "current",
      settings: createDefaultSyncedSettings(),
      lastSyncedRevision: 0,
      dirty: false,
    };
    this.sessionMeta = (await this.idb.getSessionMeta()) ?? {
      lastSignedInUser: null,
    };
    this.threads = await this.idb.listThreads();
    const outbox = await this.idb.listSyncOutbox();
    this.pendingOutboxCount = outbox.length;
    this.hydrateThreadSyncErrors(outbox);
    this.libraryWorks = await this.idb.listLibraryWorks();
    this.catalogNodes = await this.idb.listCatalogNodes();
    const metaList = await this.idb.listPluginMetadata();
    this.pluginMetaRecords = metaList;
    this.plugins = metaList.map((m) => ({
      id: m.pluginId,
      displayName: m.displayName,
      ...(m.version ? { version: m.version } : {}),
      ...(m.outlineSchemaVersion !== undefined
        ? { outlineSchemaVersion: m.outlineSchemaVersion }
        : {}),
      status: m.status,
      ...(m.capabilities ? { capabilities: m.capabilities } : {}),
      ...(m.settingsSchema ? { settingsSchema: m.settingsSchema } : {}),
      ...(m.clientPlugin ? { clientPlugin: m.clientPlugin } : {}),
    }));
  }

  private getUiLanguage(): string {
    return (
      this.getActiveThread()?.currentThread.language ||
      this.deviceSettings?.defaultThreadPrefs.language ||
      "en"
    );
  }

  private getActiveDocumentLanguage(): string | undefined {
    return (
      this.activeDocument?.language || this.getActiveWork()?.language || undefined
    );
  }

  private getActiveWork(): LibraryWorkRecord | undefined {
    const active = this.getActiveThread()?.currentThread;
    if (!active) return undefined;
    return this.libraryWorks.find(
      (w) => w.pluginId === active.pluginId && w.workId === active.workId,
    );
  }

  private getActiveWorkKey(): string | undefined {
    const active = this.getActiveThread()?.currentThread;
    return active ? `${active.pluginId}\u0000${active.workId}` : undefined;
  }

  private getAlignedEditionsForActive(): LibraryWorkRecord[] {
    return findAlignedEditions(this.libraryWorks, this.getActiveWork());
  }

  private getActiveThread(): ThreadRecord | null {
    const activeId = this.deviceSettings?.activeThreadId;
    if (activeId) {
      const found = this.threads.find((t) => t.id === activeId);
      if (found) return found;
    }
    return this.threads[0] ?? null;
  }

  private getActivePlugin(): BootstrapPlugin | null {
    const t = this.getActiveThread()?.currentThread;
    if (!t) return null;
    return this.plugins.find((p) => p.id === t.pluginId) ?? null;
  }

  private getCurrentTiming(): TimingParams {
    const t =
      this.getActiveThread()?.currentThread ??
      this.deviceSettings.defaultThreadPrefs;
    return resolveThreadTimingParams(t);
  }

  private applyThemeAndTypography(): void {
    const root = this.doc.documentElement;
    let theme = this.deviceSettings.theme;
    if (theme === "system") {
      const prefersLight =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: light)").matches;
      theme = prefersLight ? "light" : "dark";
    }
    root.dataset["theme"] = theme;
    root.style.setProperty("--font-size-px", `${this.deviceSettings.fontSizePx}px`);
    const vp = this.doc.getElementById("transcript-viewport");
    if (vp) {
      vp.style.fontFamily = this.deviceSettings.fontFamily;
    }
  }

  private applyLocale(language?: string): void {
    const lang = language ?? this.getUiLanguage();
    const locale = getLocale(lang);
    this.doc.documentElement.lang = locale.langCode;

    for (const el of this.doc.querySelectorAll<HTMLElement>("[data-i18n]")) {
      const key = el.getAttribute("data-i18n");
      if (!key) continue;
      const val = locale.staticText[key];
      if (val !== undefined) {
        el.textContent = val;
      }
    }
    for (const el of this.doc.querySelectorAll<HTMLElement>(
      "[data-i18n-aria-label]",
    )) {
      const key = el.getAttribute("data-i18n-aria-label");
      if (!key) continue;
      const val = locale.staticAriaLabels[key];
      if (val !== undefined) {
        el.setAttribute("aria-label", val);
      }
    }
    for (const el of this.doc.querySelectorAll<HTMLInputElement>(
      "[data-i18n-placeholder]",
    )) {
      const key = el.getAttribute("data-i18n-placeholder");
      if (!key) continue;
      const val = locale.staticPlaceholders[key];
      if (val !== undefined) {
        el.placeholder = val;
      }
    }

    this.playerView.setLocale(locale);
    this.navDrawer.setLocale(locale);
    this.threadsModal.setLocale(locale);
    this.locationPicker.setLocale(locale);
    if (this.http && (this.navDrawer.isOpen() || this.coreHelpByLocale.size > 0)) {
      void this.loadCoreHelp(locale.langCode);
    }
    if (this.idb && this.pluginMetaRecords.length > 0) {
      void this.prefetchPluginHelp(locale.langCode);
    }
  }

  private getShortUiLanguage(rawLang = this.getUiLanguage()): string {
    return (rawLang.split("-")[0] ?? "en").toLowerCase() || "en";
  }

  private getActiveCoreHelp(): HelpDocument | null {
    const short = this.getShortUiLanguage();
    return (
      this.coreHelpByLocale.get(short) ??
      this.coreHelpByLocale.get("en") ??
      null
    );
  }

  private getAuthorizedPluginHelp(): PluginHelpEntry[] {
    const short = this.getShortUiLanguage();
    const byIdMap = new Map<string, PluginMetadataRecord>();
    for (const m of this.pluginMetaRecords) {
      byIdMap.set(m.pluginId, m);
    }
    const entries: PluginHelpEntry[] = [];
    for (const p of this.plugins) {
      const meta = byIdMap.get(p.id);
      const doc =
        meta?.helpByLocale?.[short]?.doc ?? meta?.helpByLocale?.["en"]?.doc;
      if (doc) {
        entries.push({ pluginId: p.id, displayName: p.displayName, doc });
      }
    }
    return entries;
  }

  private async loadCoreHelp(rawLang = this.getUiLanguage()): Promise<void> {
    const short = this.getShortUiLanguage(rawLang);
    if (this.coreHelpByLocale.has(short)) {
      return;
    }
    const existing = this.coreHelpInFlight.get(short);
    if (existing) {
      return existing;
    }
    const pending = (async () => {
      try {
        const doc = await this.http.fetchCoreHelp(short);
        if (!doc) {
          return;
        }
        const docLang = this.getShortUiLanguage(doc.language);
        this.coreHelpByLocale.set(short, doc);
        this.coreHelpByLocale.set(docLang, doc);
        this.refreshOpenDrawers();
      } finally {
        this.coreHelpInFlight.delete(short);
      }
    })();
    this.coreHelpInFlight.set(short, pending);
    return pending;
  }

  private async prefetchPluginHelp(
    rawLang = this.getUiLanguage(),
  ): Promise<void> {
    if (!this.isOnline()) {
      return;
    }
    const lang = this.getShortUiLanguage(rawLang);
    const targets = this.pluginMetaRecords.filter((meta) => {
      if (meta.status !== "ready" || !meta.capabilities?.help) {
        return false;
      }
      const cached = meta.helpByLocale?.[lang];
      const targetVer = meta.version ?? "";
      return !cached || cached.pluginVersion !== targetVer;
    });
    if (targets.length === 0) {
      return;
    }

    const queue = [...targets];
    const workerCount = Math.min(2, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (queue.length > 0) {
        const meta = queue.shift();
        if (!meta) break;
        const cached = meta.helpByLocale?.[lang];
        try {
          const res = await this.http.fetchPluginHelp(
            meta.pluginId,
            lang,
            cached?.etag,
          );
          if (res.status === 200) {
            const entry: CachedPluginHelp = {
              pluginVersion: meta.version ?? "",
              ...(res.etag ? { etag: res.etag } : {}),
              doc: res.doc,
            };
            await this.idb.savePluginHelp(meta.pluginId, lang, entry);
            meta.helpByLocale = {
              ...(meta.helpByLocale ?? {}),
              [lang]: entry,
            };
          }
        } catch {
          // Non-blocking background prefetch ignores transient failures.
        }
      }
    });
    await Promise.all(workers);
    this.refreshOpenDrawers();
  }

  private async refreshBootstrapAndSync(): Promise<void> {
    try {
      const boot = await this.http.getBootstrap();
      this.registrationEnabled = Boolean(boot.registrationEnabled);
      const merged = await this.idb.mergePluginMetadata(boot.allowedPlugins);
      this.pluginMetaRecords = merged;
      this.plugins = merged.map((m) => ({
        id: m.pluginId,
        displayName: m.displayName,
        ...(m.version ? { version: m.version } : {}),
        ...(m.outlineSchemaVersion !== undefined
          ? { outlineSchemaVersion: m.outlineSchemaVersion }
          : {}),
        status: m.status,
        ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        ...(m.settingsSchema ? { settingsSchema: m.settingsSchema } : {}),
        ...(m.clientPlugin ? { clientPlugin: m.clientPlugin } : {}),
      }));
      void this.prefetchPluginHelp();
      void this.refreshStaleOnDemandOutlines();

      if (boot.authenticated && boot.principal) {
        this.principal = boot.principal;
        this.refreshOpenDrawers();
        this.sessionMeta = {
          ...this.sessionMeta,
          lastSignedInUser: boot.principal,
        };
        await this.idb.saveSessionMeta(this.sessionMeta);
        this.playerView.showAuthBanner(null);
        await this.syncNow();
      } else {
        this.principal = null;
        this.refreshOpenDrawers();
        if (this.sessionMeta.lastSignedInUser) {
          this.playerView.showAuthBanner(
            `Session expired for ${this.sessionMeta.lastSignedInUser.username} — sign in to resume syncing.`,
          );
        }
      }
    } catch {
      // Offline mode continues silently from cached IDB state.
    }
  }

  private async enqueueAndRefreshOutbox(op: SyncOutboxOp): Promise<void> {
    await this.idb.enqueueSyncOp(op);
    this.pendingOutboxCount = (await this.idb.listSyncOutbox()).length;
  }

  private hydrateThreadSyncErrors(outbox: readonly SyncOutboxOp[]): void {
    this.threadSyncErrors.clear();
    for (const op of outbox) {
      if (op.kind === "put_thread" && op.lastErrorCode) {
        this.threadSyncErrors.set(op.threadId, {
          code: op.lastErrorCode,
          message: op.lastErrorMessage ?? op.lastErrorCode,
        });
      }
    }
  }

  private getQuotaBlockedBannerMessage(): string {
    const count = Array.from(this.threadSyncErrors.values()).filter(
      (e) => e.code === "thread_quota_exceeded",
    ).length;
    const isEs = this.getUiLanguage().startsWith("es");
    return isEs
      ? `${count} hilo(s) no se pudieron sincronizar porque se alcanzó el límite del servidor. Elimina un hilo para sincronizarlos.`
      : `${count} thread(s) could not sync because the server thread limit was reached. Delete a thread to sync them.`;
  }

  async syncNow(interactive = false): Promise<void> {
    if (!this.principal) return;
    try {
      const [srvSettings, srvThreadsResp, preOutbox] = await Promise.all([
        this.http.getSyncedSettings(),
        this.http.listRemoteThreads(),
        this.idb.listSyncOutbox(),
      ]);
      const srvThreads = srvThreadsResp.threads;
      if (
        srvThreadsResp.maxActiveThreads !== undefined &&
        srvThreadsResp.maxActiveThreads !== this.sessionMeta.maxActiveThreads
      ) {
        this.sessionMeta = {
          ...this.sessionMeta,
          maxActiveThreads: srvThreadsResp.maxActiveThreads,
        };
        await this.idb.saveSessionMeta(this.sessionMeta);
      }
      const pendingDeletedIds = new Set(
        preOutbox
          .filter((op) => op.kind === "delete_thread")
          .map((op) => op.threadId),
      );

      const plan = planPostAuthSyncBootstrap(
        this.syncedSettingsRec.settings,
        this.syncedSettingsRec.dirty,
        srvSettings,
        this.threads,
        srvThreads,
        this.principal.userId,
        undefined,
        pendingDeletedIds,
      );

      if (plan.uploadSettings) {
        const res = await this.http.putSyncedSettings(plan.uploadSettings);
        this.syncedSettingsRec = {
          key: "current",
          settings: {
            ...res.settings,
            omittedPunctuationModes: normalizeOmittedPunctuationModes(
              res.settings.omittedPunctuationModes,
            ),
          },
          lastSyncedRevision: res.revision,
          dirty: false,
        };
        await this.idb.saveSyncedSettingsRecord(this.syncedSettingsRec);
      } else if (plan.adoptServerSettings) {
        this.syncedSettingsRec = {
          key: "current",
          settings: {
            ...plan.adoptServerSettings.settings,
            omittedPunctuationModes: normalizeOmittedPunctuationModes(
              plan.adoptServerSettings.settings.omittedPunctuationModes,
            ),
          },
          lastSyncedRevision: plan.adoptServerSettings.revision,
          dirty: false,
        };
        await this.idb.saveSyncedSettingsRecord(this.syncedSettingsRec);
      }

      if (plan.reconcile.upserts.length > 0 || plan.reconcile.deletes.length > 0) {
        await this.idb.applyThreadBatch(
          plan.reconcile.upserts,
          plan.reconcile.deletes,
        );
      }

      for (const t of plan.uploadThreads) {
        await this.idb.enqueueSyncOp({
          opKey: `thread:${t.id}`,
          kind: "put_thread",
          threadId: t.id,
          queuedAt: Date.now(),
          expectedRevision: t.lastSyncedRevision,
          payload: t.currentThread,
        });
      }

      const flushErr = await this.flushOutbox();
      this.threads = await this.idb.listThreads();
      this.pendingOutboxCount = (await this.idb.listSyncOutbox()).length;
      if (flushErr) {
        if (interactive || this.threadSyncErrors.size > 0) {
          this.playerView.showErrorBanner(flushErr.message);
        }
      } else if (this.threadSyncErrors.size > 0) {
        this.playerView.showErrorBanner(this.getQuotaBlockedBannerMessage());
      } else {
        this.playerView.showErrorBanner(null);
      }
      this.renderPlayer();
      this.refreshOpenDrawers();
    } catch (err) {
      this.pendingOutboxCount = (await this.idb.listSyncOutbox()).length;
      if (err instanceof HttpStatusError && err.status === 401) {
        this.principal = null;
        this.playerView.showAuthBanner(
          "Session expired — sign in to resume syncing.",
        );
        this.refreshOpenDrawers();
      } else if (interactive) {
        this.playerView.showErrorBanner(
          err instanceof Error ? err.message : "Sync failed.",
        );
      }
    }
  }

  private async flushOutbox(): Promise<Error | null> {
    if (!this.principal) return null;
    const ops = await this.idb.listSyncOutbox();
    const quotaBlockedOps: Array<Extract<SyncOutboxOp, { kind: "put_thread" }>> = [];
    let deletedAny = false;
    for (const op of ops) {
      try {
        if (op.kind === "put_settings") {
          const res = await this.http.putSyncedSettings(op.payload);
          this.syncedSettingsRec = {
            key: "current",
            settings: {
              ...res.settings,
              omittedPunctuationModes: normalizeOmittedPunctuationModes(
                res.settings.omittedPunctuationModes,
              ),
            },
            lastSyncedRevision: res.revision,
            dirty: false,
          };
          await this.idb.saveSyncedSettingsRecord(this.syncedSettingsRec);
          await this.idb.removeSyncOp(op.opKey);
        } else if (op.kind === "delete_thread") {
          try {
            await this.http.deleteRemoteThread(
              op.threadId,
              op.expectedRevision,
            );
          } catch (err) {
            if (err instanceof HttpStatusError && err.status === 412) {
              try {
                await this.http.deleteRemoteThread(op.threadId);
              } catch (retryErr) {
                if (!(retryErr instanceof HttpStatusError && retryErr.status === 404)) {
                  throw retryErr;
                }
              }
            } else if (!(err instanceof HttpStatusError && err.status === 404)) {
              throw err;
            }
          }
          await this.idb.removeSyncOp(op.opKey);
          deletedAny = true;
        } else {
          const status = await this.flushPutThreadOp(op);
          if (status === "quota_exceeded") {
            quotaBlockedOps.push(op);
          }
        }
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 401) {
          throw err;
        }
        // Leave remaining ops queued for retry on next online opportunity.
        return err instanceof Error ? err : new Error("Sync failed.");
      }
    }

    if (deletedAny && quotaBlockedOps.length > 0) {
      for (const op of quotaBlockedOps) {
        try {
          await this.flushPutThreadOp(op);
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 401) {
            throw err;
          }
          return err instanceof Error ? err : new Error("Sync failed.");
        }
      }
    }
    return null;
  }

  private async flushPutThreadOp(
    op: Extract<SyncOutboxOp, { kind: "put_thread" }>,
  ): Promise<"ok" | "quota_exceeded"> {
    if (!this.principal) return "ok";
    const { opKey, threadId, expectedRevision, payload } = op;
    try {
      const saved = await this.http.putRemoteThread(
        threadId,
        expectedRevision,
        payload,
      );
      const localRec = await this.idb.getThread(threadId);
      if (localRec) {
        await this.idb.saveThread({
          ...localRec,
          currentThread: { ...saved.payload, id: saved.id },
          lastSyncedRevision: saved.revision,
          lastSyncedSnapshot: { ...saved.payload, id: saved.id },
          syncedOwnerUserId: this.principal.userId,
        });
      }
      this.threadSyncErrors.delete(threadId);
      await this.idb.removeSyncOp(opKey);
      return "ok";
    } catch (err) {
      if (
        err instanceof HttpStatusError &&
        err.status === 422 &&
        err.code === "thread_quota_exceeded"
      ) {
        const message = err.message || "Active thread limit reached.";
        this.threadSyncErrors.set(threadId, { code: err.code, message });
        await this.idb.enqueueSyncOp({
          ...op,
          lastErrorCode: err.code,
          lastErrorMessage: message,
        });
        return "quota_exceeded";
      }
      if (err instanceof HttpStatusError && err.status === 412) {
        let serverThread: ServerThreadPayload | null = null;
        try {
          serverThread = await this.http.getRemoteThread(threadId);
        } catch (getErr) {
          if (!(getErr instanceof HttpStatusError && getErr.status === 404)) {
            throw getErr;
          }
        }
        const localRec = await this.idb.getThread(threadId);
        if (!localRec) {
          this.threadSyncErrors.delete(threadId);
          await this.idb.removeSyncOp(opKey);
          return "ok";
        }
        const existingNames = this.threads.map((t) => t.currentThread.name);
        const resolvedServerThread: ServerThreadPayload = serverThread ?? {
          id: threadId,
          revision: 0,
          deleted: true,
          updatedAt: new Date().toISOString(),
          payload: localRec.currentThread,
        };
        const resolution = resolveThread412Conflict(
          localRec,
          resolvedServerThread,
          this.principal.userId,
          existingNames,
          generateId("thread"),
        );
        if (resolution.kind === "delete_local") {
          await this.idb.deleteThread(localRec.id);
        } else if (resolution.kind === "detach_deleted_copy") {
          await this.idb.saveThread(resolution.offlineCopy);
        } else if (resolution.kind === "noop_adopt_server") {
          await this.idb.saveThread(resolution.updatedRecord);
        } else if (resolution.kind === "fork_offline_copy") {
          await this.idb.applyThreadBatch(
            [resolution.serverRecord, resolution.offlineCopy],
            [],
          );
        } else {
          const saved = await this.http.putRemoteThread(
            threadId,
            resolution.expectedRevision,
            resolution.mergedThread,
          );
          await this.idb.saveThread({
            ...localRec,
            currentThread: { ...saved.payload, id: saved.id },
            lastSyncedRevision: saved.revision,
            lastSyncedSnapshot: { ...saved.payload, id: saved.id },
            syncedOwnerUserId: this.principal.userId,
          });
        }
        this.threadSyncErrors.delete(threadId);
        await this.idb.removeSyncOp(opKey);
        return "ok";
      }
      throw err;
    }
  }

  private clearCarryoverContext(): void {
    if (this.carryoverContext === null) return;
    this.carryoverContext = null;
    this.playerView.setCarryoverContext(null);
  }

  private async handleRetryAction(): Promise<void> {
    this.playerView.showErrorBanner(null);
    await this.refreshBootstrapAndSync();
    const active = this.getActiveThread()?.currentThread;
    if (
      active &&
      (!this.activeDocument ||
        this.activeDocument.pluginId !== active.pluginId ||
        this.activeDocument.unitId !== active.unitId)
    ) {
      await this.loadActiveThreadDocument(null, undefined, {
        allowRemoteFetch: true,
      });
    }
  }

  private async loadActiveThreadDocument(
    carryoverContext: readonly TranscriptRun[] | null = null,
    startTarget?: UnitStartTarget,
    options: LoadActiveThreadDocumentOptions = {},
  ): Promise<void> {
    this.applyLocale();
    const active = this.getActiveThread();
    if (!active) {
      this.activeDocument = null;
      this.timeline = null;
      this.carryoverContext = null;
      this.playback = createPlaybackState(EMPTY_TIMELINE);
      this.playerView.setEmptyState(true);
      this.renderPlayer();
      this.refreshOpenDrawers();
      return;
    }

    const t = active.currentThread;
    let loadedDoc = await this.idb.getLatestDocumentByUnit(t.pluginId, t.unitId);
    let unavailableError: string | null = null;

    if (!loadedDoc) {
      const plugin = this.plugins.find((p) => p.id === t.pluginId);
      const libraryWork = this.libraryWorks.find(
        (w) => w.pluginId === t.pluginId && w.workId === t.workId,
      );
      const knownUnit = this.catalogNodes.find(
        (n) =>
          n.pluginId === t.pluginId &&
          n.workId === t.workId &&
          n.kind === "unit" &&
          n.unitId === t.unitId,
      );
      const plan = planActiveThreadHydration({
        record: active,
        allowRemoteFetch: options.allowRemoteFetch ?? false,
        requireInLibrary: options.requireInLibrary ?? false,
        online: this.isOnline(),
        plugin,
        libraryWork,
        knownUnit,
      });

      if (plan.shouldFetch) {
        try {
          if (plan.needOutline) {
            await this.addOnDemandWork(t.pluginId, plan.workRef);
          }
          const refreshedUnit = this.catalogNodes.find(
            (n) =>
              n.pluginId === t.pluginId &&
              n.workId === t.workId &&
              n.kind === "unit" &&
              n.unitId === t.unitId,
          );
          const targetRef = refreshedUnit?.pluginRef || plan.targetRef;
          const unitTitle = refreshedUnit?.title || plan.unitTitle;
          const orderIndex = refreshedUnit?.orderIndex ?? plan.orderIndex;

          await this.downloadWorkById(
            t.pluginId,
            t.workId,
            targetRef,
            {
              id: targetRef,
              kind: "unit",
              title: unitTitle,
              workId: t.workId,
              workTitle: t.workTitle,
              downloadable: true,
            },
            orderIndex,
          );
          this.catalogNodes = await this.idb.listCatalogNodes();
          this.libraryWorks = await this.idb.listLibraryWorks();

          const currentActive = this.getActiveThread();
          if (
            !currentActive ||
            currentActive.id !== active.id ||
            currentActive.currentThread.pluginId !== t.pluginId ||
            currentActive.currentThread.unitId !== t.unitId
          ) {
            return;
          }

          loadedDoc = await this.idb.getLatestDocumentByUnit(t.pluginId, t.unitId);
          if (!loadedDoc) {
            unavailableError = "Failed to load requested section.";
          }
        } catch (err) {
          const currentActive = this.getActiveThread();
          if (
            !currentActive ||
            currentActive.id !== active.id ||
            currentActive.currentThread.pluginId !== t.pluginId ||
            currentActive.currentThread.unitId !== t.unitId
          ) {
            return;
          }
          unavailableError =
            err instanceof Error
              ? err.message
              : "Failed to load requested section.";
        }
      } else if (plan.unavailableReason) {
        unavailableError = plan.unavailableReason;
      }
    }

    if (!loadedDoc) {
      this.activeDocument = null;
      this.timeline = null;
      this.carryoverContext = null;
      this.playback = createPlaybackState(EMPTY_TIMELINE);
      this.playerView.setEmptyState(true);
      if (unavailableError) {
        this.playerView.showErrorBanner(unavailableError);
      }
      this.renderPlayer();
      this.refreshOpenDrawers();
      return;
    }

    this.activeDocument = loadedDoc;
    this.rebuildTimeline(true, startTarget);
    this.carryoverContext =
      carryoverContext && carryoverContext.length > 0 ? carryoverContext : null;
    this.playerView.showErrorBanner(null);
    this.playerView.setEmptyState(false);
    this.renderPlayer();
    this.refreshOpenDrawers();
    if (loadedDoc.blocks.length >= 0 && t.workId) {
      void this.ensureRemoteWorkOutline(t.pluginId, t.workId);
    }
  }

  private rebuildTimeline(
    initialLoad: boolean,
    startTarget?: UnitStartTarget,
  ): void {
    const doc = this.activeDocument;
    const active = this.getActiveThread()?.currentThread;
    if (!doc || !active) return;

    const plugin = this.getActivePlugin();
    const presentationStates = resolvePresentationStates(
      active.pluginId,
      plugin?.settingsSchema,
      this.syncedSettingsRec.settings,
      active,
    );
    const abbrLang = normalizeAbbreviationLanguage(
      doc.language || this.getActiveWork()?.language || this.getUiLanguage(),
    );
    const langCfg = getAbbreviationSettingsForLanguage(
      this.syncedSettingsRec.settings.cwAbbreviationsByLanguage,
      abbrLang,
    );
    const abbrEnabled = langCfg.enabled;
    const sessionMap = abbrEnabled
      ? resolveSessionAbbreviations(
          langCfg?.disabledIds ?? [],
          Math.random,
          abbrLang,
        )
      : new Map<string, string>();

    const nextTimeline = compileUnitTimeline(doc, {
      paragraphSeparator: this.syncedSettingsRec.settings.paragraphSeparator,
      poetryLineSeparator: this.syncedSettingsRec.settings.poetryLineSeparator,
      spacingParams: this.getCurrentTiming(),
      abbreviationOptions: {
        enabled: abbrEnabled,
        showInTranscript:
          this.syncedSettingsRec.settings.cwAbbreviationsShowInTranscript,
        sessionMap,
      },
      ...(this.syncedSettingsRec.settings.omitPunctuationEnabled
        ? {
            omitPunctuation:
              this.syncedSettingsRec.settings.omittedPunctuation ?? [],
            omitPunctuationModes: normalizeOmittedPunctuationModes(
              this.syncedSettingsRec.settings.omittedPunctuationModes,
            ),
          }
        : {}),
      presentationStates,
    });

    this.timeline = nextTimeline;
    if (initialLoad || this.playback.timeline.tokens.length === 0) {
      const resolvedStart = resolveUnitStartTokenIndex(
        nextTimeline,
        startTarget ?? active.tokenIndex,
      );
      const loaded = loadTimeline(nextTimeline, {
        startTokenIndex: resolvedStart,
        previousEpoch: this.playback.sessionEpoch,
        exposeWordBeforePlaying: active.exposeWordBeforePlaying,
      });
      this.playback = startTarget === "end" ? endUnit(loaded) : loaded;
    } else {
      this.playback = rebuildTimelinePreservingSentence(
        this.playback,
        nextTimeline,
      );
      this.playback = setExposeBeforePlaying(
        this.playback,
        active.exposeWordBeforePlaying,
      );
    }
  }

  private getCatalogNodesForActiveWork(): CatalogNodeRecord[] {
    const active = this.getActiveThread()?.currentThread;
    if (!active) return [];
    return selectCatalogNodesForWork(
      this.catalogNodes,
      active.pluginId,
      active.workId,
      this.getUnitListForActiveWork(),
    );
  }

  private getUnitListForActiveWork(): CatalogNodeRecord[] {
    const active = this.getActiveThread()?.currentThread;
    if (!active) return [];
    const downloaded = this.catalogNodes.filter(
      (n) =>
        n.pluginId === active.pluginId &&
        n.workId === active.workId &&
        n.kind === "unit" &&
        n.unitId,
    );
    const activePlugin = this.plugins.find((p) => p.id === active.pluginId);
    if (
      downloaded.length > 0 &&
      (downloaded.every((n) => n.origin === "local") ||
        activePlugin?.capabilities?.workOutline ||
        (activePlugin?.clientPlugin &&
          downloaded.some((n) => Boolean(n.pluginRef) && n.unitId !== n.pluginRef)))
    ) {
      return downloaded.slice().sort((a, b) => a.orderIndex - b.orderIndex);
    }
    const remoteOutline = this.remoteWorkUnits.get(
      `${active.pluginId}:${active.workId}`,
    );
    return mergeWorkUnitsForNavigation(
      downloaded,
      remoteOutline,
      active.pluginId,
      this.isOnline(),
    );
  }

  private isOnline(): boolean {
    if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") {
      return true;
    }
    return navigator.onLine;
  }

  private recordBrowseNodes(
    pluginId: string,
    parentId: string | undefined,
    nodes: readonly BrowseNode[],
    append = false,
  ): void {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (plugin?.capabilities?.workOutline) {
      return;
    }
    const byWork = new Map<string, BrowseNode[]>();
    for (const node of nodes) {
      const workKey = `${pluginId}:${node.workId}`;
      if (node.kind === "group") {
        this.remoteWorkGroupId.set(workKey, node.id);
        continue;
      }
      if (node.kind === "unit") {
        if (parentId) {
          this.remoteWorkGroupId.set(workKey, parentId);
        }
        const list = byWork.get(workKey) ?? [];
        list.push(node);
        byWork.set(workKey, list);
      }
    }
    for (const [workKey, unitNodes] of byWork) {
      if (unitNodes.length === 0) continue;
      if (append) {
        const existing = this.remoteWorkUnits.get(workKey) ?? [];
        const seen = new Set(existing.map((n) => n.id));
        const merged = [
          ...existing,
          ...unitNodes.filter((n) => !seen.has(n.id)),
        ];
        this.remoteWorkUnits.set(workKey, merged);
      } else {
        this.remoteWorkUnits.set(workKey, unitNodes);
      }
    }
  }

  private async ensureRemoteWorkOutline(
    pluginId: string,
    workId: string,
  ): Promise<void> {
    if (!this.isOnline()) return;
    if (
      workId.startsWith("local:") ||
      this.libraryWorks.some(
        (w) => w.pluginId === pluginId && w.workId === workId && w.origin === "local",
      )
    ) {
      return;
    }
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (!plugin || plugin.status !== "ready") {
      return;
    }
    if (plugin.capabilities?.workOutline) {
      void this.prefetchNextUnitForActiveWork();
      return;
    }
    if (
      plugin.clientPlugin &&
      this.catalogNodes.some(
        (n) =>
          n.pluginId === pluginId &&
          n.workId === workId &&
          n.kind === "unit" &&
          Boolean(n.pluginRef) &&
          n.unitId !== n.pluginRef,
      )
    ) {
      return;
    }
    if (!plugin.capabilities?.browse) {
      return;
    }
    const workKey = `${pluginId}:${workId}`;
    if (
      this.remoteWorkUnits.has(workKey) ||
      this.remoteOutlinePending.has(workKey)
    ) {
      return;
    }

    this.remoteOutlinePending.add(workKey);
    try {
      let groupId = this.remoteWorkGroupId.get(workKey);
      if (!groupId) {
        await this.handleBrowsePlugin(pluginId);
        groupId = this.remoteWorkGroupId.get(workKey);
      }
      if (!this.remoteWorkUnits.has(workKey) && groupId) {
        await this.handleBrowsePlugin(pluginId, groupId);
      }
      if (!this.remoteWorkUnits.has(workKey)) {
        this.remoteWorkUnits.set(workKey, []);
      }
      this.renderPlayer();
      void this.prefetchNextUnitForActiveWork();
    } catch {
      // Outline lookup is best-effort and must not disrupt active reading.
    } finally {
      this.remoteOutlinePending.delete(workKey);
    }
  }

  private async prefetchNextUnitForActiveWork(): Promise<void> {
    if (!this.isOnline()) return;
    const active = this.getActiveThread()?.currentThread;
    if (!active || !this.activeDocument) return;

    const units = this.getUnitListForActiveWork();
    const curIdx = units.findIndex((u) => u.unitId === active.unitId);
    const cur = curIdx >= 0 ? units[curIdx] : undefined;
    const next = selectNextPrefetchUnit(units, active.unitId, new Set());
    if (
      !next ||
      !next.unitId ||
      (cur && cur.parentId !== next.parentId) ||
      (next.role ?? "bodymatter") === "backmatter"
    ) {
      return;
    }

    const flightKey = `${next.pluginId}:${next.unitId}`;
    if (this.prefetchInFlight.has(flightKey)) return;
    this.prefetchInFlight.add(flightKey);
    try {
      const existing = await this.idb.getLatestDocumentByUnit(
        next.pluginId,
        next.unitId,
      );
      if (existing) return;
      await this.downloadWorkById(
        next.pluginId,
        next.workId,
        next.pluginRef,
        {
          id: next.pluginRef,
          kind: "unit",
          title: next.title,
          workId: next.workId,
          workTitle: next.workTitle,
          downloadable: true,
        },
        next.orderIndex,
      );
      this.catalogNodes = await this.idb.listCatalogNodes();
      this.libraryWorks = await this.idb.listLibraryWorks();
      this.renderPlayer();
    } catch {
      // Background prefetch failures are silent; foreground navigation handles errors.
    } finally {
      this.prefetchInFlight.delete(flightKey);
    }
  }

  private renderPlayer(): void {
    const hasLoadedDoc = this.activeDocument !== null;
    const active = hasLoadedDoc
      ? this.getActiveThread()?.currentThread
      : undefined;
    const activeWork = hasLoadedDoc ? this.getActiveWork() : undefined;
    const workNodes = hasLoadedDoc ? this.getCatalogNodesForActiveWork() : [];
    const navModel = buildTopBarNavModel(
      activeWork,
      workNodes,
      active?.unitId ?? null,
    );
    const curUnit =
      navModel.activeUnitIndex >= 0
        ? navModel.allUnits[navModel.activeUnitIndex]
        : undefined;

    this.playerView.setTopBarNavigation(
      navModel,
      active?.workTitle ?? "",
      active?.unitId ?? null,
      curUnit?.title ?? active?.unitId ?? "",
      active?.name ?? "",
    );
    const hasCatalogUnits = this.catalogNodes.some(
      (n) => n.kind === "unit" && Boolean(n.unitId),
    );
    this.playerView.setShellButtonStates({
      canChooseLocation:
        hasCatalogUnits ||
        (hasLoadedDoc && this.getAlignedEditionsForActive().length >= 2),
      canOpenThreads: this.threads.length > 0,
    });
    this.playerView.setTextHidden(
      active?.hideText ?? this.deviceSettings.defaultThreadPrefs.hideText,
    );
    this.playerView.setCarryoverContext(this.carryoverContext);
    const activeUndo =
      this.playback.undoState !== null &&
      Date.now() <= this.playback.undoState.expiresAtMs;
    this.playerView.showUndoBanner(
      activeUndo
        ? getLocale(this.getUiLanguage()).player.undoUnitStartDefault
        : null,
    );

    if (this.timeline) {
      this.playerView.renderTimeline(this.timeline, this.playback);
    }
    this.playerView.updateProgress(
      this.playback,
      this.getCurrentTiming(),
      this.deviceSettings.volume <= 0,
      this.deviceSettings.volume,
    );
  }

  private ensureAudioEngine(): AudioEngine {
    if (this.audioEngine) return this.audioEngine;
    this.audioEngine = createAudioEngine(this.deviceSettings.audioBackend, {
      timing: this.getCurrentTiming(),
      pitchHz: this.syncedSettingsRec.settings.pitchHz,
      toneShape: this.syncedSettingsRec.settings.toneShape,
      volume: this.deviceSettings.volume,
      envelope: { rampSec: this.syncedSettingsRec.settings.toneRampMs / 1000 },
      callbacks: {
        onScheduledWindow: (epoch, ends, completed, starts) => {
          if (!isCurrentEpoch(this.playback, epoch)) return;
          this.playback = recordScheduledWindow(
            this.playback,
            epoch,
            ends,
            completed,
            starts,
          );
        },
        onUnderrun: (epoch) => {
          if (!isCurrentEpoch(this.playback, epoch)) return;
          this.pausePlayback();
        },
        onOsInterrupt: () => {
          this.pausePlayback();
        },
      },
    });
    return this.audioEngine;
  }

  private async startPlaying(options?: StartPlayingOptions): Promise<void> {
    if (!this.timeline || this.timeline.tokens.length === 0) return;
    const engine = this.ensureAudioEngine();
    await engine.unlock();
    const timing = this.getCurrentTiming();
    const plan = buildPlaybackStartPlan(
      this.syncedSettingsRec.settings.paragraphSeparator,
      timing,
      options,
    );
    if (plan.resetAutoAdvanceCount) {
      this.autoAdvancedCount = 0;
    }

    this.playback = play(this.playback);
    engine.setTiming(timing);
    engine.startSegment(
      this.timeline,
      this.playback.segmentStartTokenIndex,
      this.playback.sessionEpoch,
      plan.includeIdleLeadIn,
      plan.transition,
    );
    void this.wakeLock?.sync(this.deviceSettings.wakeLockEnabled);
    this.scheduleRevealLoop();
    this.renderPlayer();
    void this.prefetchNextUnitForActiveWork();
  }

  private stopPlaybackAudio(): void {
    this.audioEngine?.stopSegment();
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    void this.wakeLock?.release();
  }

  private pausePlayback(): void {
    this.stopPlaybackAudio();
    this.playback = pause(this.playback);
    const active = this.getActiveThread()?.currentThread;
    if (active) {
      void this.persistActivePosition(this.playback.targetTokenIndex);
    }
    this.renderPlayer();
  }

  private scheduleRevealLoop(): void {
    if (typeof requestAnimationFrame !== "function") return;
    const tick = (): void => {
      if (this.playback.status !== "playing" || !this.audioEngine) {
        this.rafId = null;
        return;
      }
      const active = this.getActiveThread()?.currentThread;
      const nowSec = this.audioEngine.getCurrentTimeSec();
      const res = advanceReveal(
        this.playback,
        nowSec,
        (active?.wordExposeDelayMs ?? 150) / 1000,
        (active?.wordExposeLeadMs ?? 0) / 1000,
        this.audioEngine.getProjectedTokenStarts(nowSec + 0.5),
      );
      this.playback = res.state;
      if (res.revealedChanged || res.heardChanged) {
        this.playerView.syncTranscript(this.playback);
      }
      this.playerView.updateProgress(
        this.playback,
        this.getCurrentTiming(),
        this.deviceSettings.volume <= 0,
        this.deviceSettings.volume,
      );
      if (res.unitEnded) {
        this.playback = endUnit(this.playback);
        void this.handleUnitCompleted(res.elapsedSinceLastAudioSec);
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private async handleUnitCompleted(
    elapsedSinceLastAudioSec = 0,
  ): Promise<void> {
    const startedAtWallMs = performance.now();
    this.stopPlaybackAudio();
    const active = this.getActiveThread()?.currentThread;
    if (active) {
      const units = this.getUnitListForActiveWork();
      const curIdx = units.findIndex((u) => u.unitId === active.unitId);
      const currentUnit = curIdx >= 0 ? units[curIdx] : undefined;
      const next = curIdx >= 0 ? units[curIdx + 1] : undefined;
      if (
        next &&
        next.unitId &&
        shouldAutoAdvanceAfterUnit(
          active.autoAdvance,
          active.autoAdvanceMaxUnits,
          this.autoAdvancedCount,
          next,
          currentUnit,
        )
      ) {
        this.autoAdvancedCount += 1;
        const carryover = extractCarryoverContext(this.timeline);
        await this.navigateToUnit(
          next.pluginId,
          next.workId,
          next.workTitle,
          next.unitId,
          next.pluginRef,
          next.origin,
          {
            startTarget: 0,
            autoplay: true,
            includeIdleLeadIn: false,
            autoAdvanceTransition: {
              baseElapsedSilenceSec: elapsedSinceLastAudioSec,
              startedAtWallMs,
            },
            carryoverContext: carryover,
          },
        );
        return;
      }
    }
    this.renderPlayer();
  }

  private handleTokenClick(tokenIndex: number): void {
    const wasPlaying = this.playback.status === "playing";
    this.stopPlaybackAudio();
    this.playback = commitPendingSeek({
      ...this.playback,
      pendingTargetTokenIndex: tokenIndex,
    });
    void this.persistActivePosition(this.playback.targetTokenIndex);
    if (wasPlaying) {
      void this.startPlaying({
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: true,
      });
    } else {
      this.renderPlayer();
    }
  }

  private async navigateWithCrossPlan(
    dir: -1 | 1,
    wasPlaying: boolean,
    crossPlan: CrossUnitStepPlan | null,
  ): Promise<boolean> {
    if (!crossPlan || !crossPlan.unit.unitId) {
      return false;
    }
    if (dir < 0) {
      this.clearCarryoverContext();
    }
    await this.navigateToUnit(
      crossPlan.unit.pluginId,
      crossPlan.unit.workId,
      crossPlan.unit.workTitle,
      crossPlan.unit.unitId,
      crossPlan.unit.pluginRef,
      crossPlan.unit.origin,
      {
        startTarget: crossPlan.startTarget,
        autoplay: wasPlaying,
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: wasPlaying,
        carryoverContext: crossPlan.carryoverContext,
      },
    );
    return true;
  }

  private async stepWordBy(dir: -1 | 1): Promise<void> {
    if (this.unitNavigationPending || !this.timeline || this.timeline.tokens.length === 0) {
      return;
    }
    const wasPlaying = this.playback.status === "playing";
    const active = this.getActiveThread()?.currentThread;
    if (
      active &&
      (await this.navigateWithCrossPlan(
        dir,
        wasPlaying,
        planCrossUnitWordStep(
          dir,
          this.playback,
          this.getUnitListForActiveWork(),
          active.unitId,
        ),
      ))
    ) {
      return;
    }
    this.stopPlaybackAudio();
    this.playback = commitPendingSeek(stepWord(this.playback, dir));
    void this.persistActivePosition(this.playback.targetTokenIndex);
    if (wasPlaying && this.playback.status !== "ended") {
      void this.startPlaying({
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: true,
      });
    } else {
      this.renderPlayer();
    }
  }

  private async stepSentence(dir: -1 | 1): Promise<void> {
    if (this.unitNavigationPending || !this.timeline || this.timeline.tokens.length === 0) {
      return;
    }
    const wasPlaying = this.playback.status === "playing";
    const active = this.getActiveThread()?.currentThread;
    if (
      active &&
      (await this.navigateWithCrossPlan(
        dir,
        wasPlaying,
        planCrossUnitSentenceStep(
          dir,
          this.playback,
          this.getUnitListForActiveWork(),
          active.unitId,
        ),
      ))
    ) {
      return;
    }
    this.stopPlaybackAudio();
    const stepped =
      dir < 0
        ? stepSentenceBackward(
            this.playback,
            Date.now(),
            this.getCurrentTiming(),
          )
        : stepSentenceForward(this.playback);
    this.playback = commitPendingSeek(stepped);
    const persistToken =
      this.playback.status === "ended" && this.timeline
        ? resolveUnitStartTokenIndex(this.timeline, "last-word")
        : this.playback.targetTokenIndex;
    void this.persistActivePosition(persistToken);
    if (wasPlaying && this.playback.status !== "ended") {
      void this.startPlaying({
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: true,
      });
    } else {
      this.renderPlayer();
    }
  }

  private clearUndoTimer(): void {
    if (this.undoTimerId !== null) {
      clearTimeout(this.undoTimerId);
      this.undoTimerId = null;
    }
  }

  private scheduleUndoExpiry(): void {
    this.clearUndoTimer();
    if (!this.playback.undoState) {
      return;
    }
    const remainingMs = Math.max(
      0,
      this.playback.undoState.expiresAtMs - Date.now(),
    );
    this.undoTimerId = setTimeout(() => {
      this.undoTimerId = null;
      if (
        this.playback.undoState &&
        Date.now() > this.playback.undoState.expiresAtMs
      ) {
        this.playback = { ...this.playback, undoState: null };
        this.playerView.showUndoBanner(null);
      }
    }, remainingMs + 10);
  }

  private dismissUndoBanner(): void {
    this.clearUndoTimer();
    if (this.playback.undoState !== null) {
      this.playback = { ...this.playback, undoState: null };
    }
    this.playerView.showUndoBanner(null);
  }

  private handleJumpToUnitStart(): void {
    if (!this.timeline || this.timeline.tokens.length === 0) {
      return;
    }
    const wasPlaying = this.playback.status === "playing";
    this.stopPlaybackAudio();
    this.playback = jumpToUnitStart(this.playback, Date.now());
    this.scheduleUndoExpiry();
    void this.persistActivePosition(0);
    if (wasPlaying) {
      void this.startPlaying({
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: true,
      });
    } else {
      this.renderPlayer();
    }
  }

  private handleJumpToUnitEnd(): void {
    if (!this.timeline || this.timeline.tokens.length === 0) {
      return;
    }
    this.stopPlaybackAudio();
    this.clearUndoTimer();
    this.playback = endUnit(this.playback);
    const endToken = this.timeline
      ? resolveUnitStartTokenIndex(this.timeline, "last-word")
      : 0;
    void this.persistActivePosition(endToken);
    this.renderPlayer();
  }

  private handleUndoUnitStart(): void {
    const wasPlaying = this.playback.status === "playing";
    this.clearUndoTimer();
    this.stopPlaybackAudio();
    this.playback = undoUnitStart(this.playback, Date.now());
    this.playerView.showUndoBanner(null);
    void this.persistActivePosition(this.playback.targetTokenIndex);
    if (wasPlaying) {
      void this.startPlaying({
        includeIdleLeadIn: false,
        includeWordSpaceLeadIn: true,
      });
    } else {
      this.renderPlayer();
    }
  }

  private async stepUnit(
    dir: -1 | 1,
    startTarget: UnitStartTarget = 0,
  ): Promise<void> {
    const active = this.getActiveThread()?.currentThread;
    if (!active) return;
    const units = this.getUnitListForActiveWork();
    const curIdx = units.findIndex((u) => u.unitId === active.unitId);
    const next = units[curIdx + dir];
    if (next && next.unitId) {
      await this.navigateToUnit(
        next.pluginId,
        next.workId,
        next.workTitle,
        next.unitId,
        next.pluginRef,
        next.origin,
        { startTarget },
      );
    }
  }

  private async persistActivePosition(tokenIndex: number): Promise<void> {
    await this.updateActiveThread({
      tokenIndex,
      lastUsedAt: new Date().toISOString(),
    });
  }

  private async navigateToUnit(
    pluginId: string,
    workId: string,
    workTitle: string,
    unitId: string,
    pluginRef: string,
    origin: ContentOrigin,
    options?: NavigateToUnitOptions,
  ): Promise<void> {
    const startTarget = options?.startTarget ?? 0;
    const autoplay = options?.autoplay ?? false;
    const includeIdleLeadIn = options?.includeIdleLeadIn ?? true;
    const includeWordSpaceLeadIn = options?.includeWordSpaceLeadIn ?? false;
    const autoAdvanceTransition = options?.autoAdvanceTransition;
    const carryoverContext = options?.carryoverContext ?? null;

    this.unitNavigationPending = true;
    try {
      const existingDoc = await this.idb.getLatestDocumentByUnit(pluginId, unitId);
      if (!existingDoc && origin === "remote") {
        const knownUnit = this.getUnitListForActiveWork().find(
          (u) => u.unitId === unitId,
        );
        try {
          await this.downloadWorkById(
            pluginId,
            workId,
            pluginRef,
            {
              id: pluginRef,
              kind: "unit",
              title: knownUnit?.title ?? unitId,
              workId,
              workTitle,
              downloadable: true,
            },
            knownUnit?.orderIndex,
          );
          this.catalogNodes = await this.idb.listCatalogNodes();
          this.libraryWorks = await this.idb.listLibraryWorks();
        } catch (err) {
          this.playerView.showErrorBanner(
            err instanceof Error
              ? err.message
              : "Failed to load requested section.",
          );
          this.renderPlayer();
          return;
        }
      }
      this.clearUndoTimer();
      this.stopPlaybackAudio();
      this.playerView.showErrorBanner(null);

      const active = this.getActiveThread();
      if (active) {
        const libWork = this.libraryWorks.find(
          (w) => w.pluginId === pluginId && w.workId === workId,
        );
        const updated: ListeningThread = {
          ...active.currentThread,
          name: resolveThreadNameForWorkChange(
            active.currentThread.name,
            active.currentThread.workTitle,
            workTitle,
          ),
          pluginId,
          workId,
          workTitle,
          ...(libWork?.workRef
            ? { workRef: libWork.workRef }
            : active.currentThread.workRef
              ? { workRef: active.currentThread.workRef }
              : {}),
          pluginRef,
          unitId,
          tokenIndex: typeof startTarget === "number" ? startTarget : 0,
          pluginSettings:
            active.currentThread.pluginId === pluginId
              ? active.currentThread.pluginSettings
              : {},
          lastUsedAt: new Date().toISOString(),
        };
        await this.saveThreadAndEnqueue(active, updated);
      }
      await this.loadActiveThreadDocument(carryoverContext, startTarget);
      if (typeof startTarget !== "number") {
        const persistedIndex =
          startTarget === "end" && this.timeline
            ? resolveUnitStartTokenIndex(this.timeline, "last-word")
            : this.playback.targetTokenIndex;
        if (persistedIndex > 0) {
          await this.persistActivePosition(persistedIndex);
        }
      }
      if (autoplay) {
        if (autoAdvanceTransition) {
          const alreadyElapsedSilenceSec =
            autoAdvanceTransition.baseElapsedSilenceSec +
            Math.max(
              0,
              (performance.now() - autoAdvanceTransition.startedAtWallMs) / 1000,
            );
          await this.startPlaying({
            includeIdleLeadIn: false,
            autoAdvanceTransition: { alreadyElapsedSilenceSec },
          });
        } else {
          await this.startPlaying({
            includeIdleLeadIn,
            includeWordSpaceLeadIn,
          });
        }
      }
    } finally {
      this.unitNavigationPending = false;
    }
  }

  private async openWorkUnit(
    pluginId: string,
    workId: string,
    workTitle: string,
    unitId: string,
    pluginRef: string,
    origin: ContentOrigin,
    preserveThreadPosition = false,
  ): Promise<void> {
    const existingForWork = findReusableThreadForWork(
      this.threads,
      pluginId,
      workId,
      this.libraryWorks,
      this.deviceSettings.activeThreadId,
    );
    if (existingForWork) {
      const t = existingForWork.currentThread;
      const sameWork = t.pluginId === pluginId && t.workId === workId;

      if (preserveThreadPosition) {
        if (this.deviceSettings.activeThreadId !== existingForWork.id) {
          this.stopPlaybackAudio();
          this.deviceSettings = {
            ...this.deviceSettings,
            activeThreadId: existingForWork.id,
          };
          await this.idb.saveDeviceSettings(this.deviceSettings);
        }
        if (sameWork) {
          await this.loadActiveThreadDocument(null, undefined, {
            allowRemoteFetch: true,
          });
          return;
        }
        if (
          !this.activeDocument ||
          this.activeDocument.pluginId !== t.pluginId ||
          this.activeDocument.unitId !== t.unitId
        ) {
          await this.loadActiveThreadDocument(null, undefined, {
            allowRemoteFetch: true,
          });
        }
        await this.switchToAlignedEdition(pluginId, workId);
        return;
      }

      if (origin === "remote") {
        const cachedDoc = await this.idb.getLatestDocumentByUnit(pluginId, unitId);
        if (!cachedDoc) {
          try {
            await this.downloadWorkById(pluginId, workId, pluginRef, {
              id: pluginRef,
              kind: "unit",
              title: unitId,
              workId,
              workTitle,
              downloadable: true,
            });
            this.catalogNodes = await this.idb.listCatalogNodes();
            this.libraryWorks = await this.idb.listLibraryWorks();
          } catch (err) {
            this.playerView.showErrorBanner(
              err instanceof Error
                ? err.message
                : "Failed to load requested section.",
            );
            this.renderPlayer();
            return;
          }
        }
      }
      this.deviceSettings = {
        ...this.deviceSettings,
        activeThreadId: existingForWork.id,
      };
      await this.idb.saveDeviceSettings(this.deviceSettings);
      await this.navigateToUnit(
        pluginId,
        workId,
        workTitle,
        unitId,
        pluginRef,
        origin,
      );
      return;
    }

    if (origin === "remote") {
      const cachedDoc = await this.idb.getLatestDocumentByUnit(pluginId, unitId);
      if (!cachedDoc) {
        try {
          await this.downloadWorkById(pluginId, workId, pluginRef, {
            id: pluginRef,
            kind: "unit",
            title: unitId,
            workId,
            workTitle,
            downloadable: true,
          });
          this.catalogNodes = await this.idb.listCatalogNodes();
          this.libraryWorks = await this.idb.listLibraryWorks();
        } catch (err) {
          this.playerView.showErrorBanner(
            err instanceof Error
              ? err.message
              : "Failed to load requested section.",
          );
          this.renderPlayer();
          return;
        }
      }
    }

    const seed =
      this.getActiveThread()?.currentThread ??
      this.deviceSettings.defaultThreadPrefs;
    const libWork = this.libraryWorks.find(
      (w) => w.pluginId === pluginId && w.workId === workId,
    );
    const threadId = generateId("thread");
    const newThread = createDefaultListeningThread({
      id: threadId,
      name: workTitle,
      pluginId,
      workId,
      workTitle,
      ...(libWork?.workRef ? { workRef: libWork.workRef } : {}),
      pluginRef,
      unitId,
      language: this.getUiLanguage(),
      wpm: seed.wpm,
      trainingSpaceEnabled: seed.trainingSpaceEnabled,
      effectiveWpm: seed.effectiveWpm,
      additionalWordSpaceMs: seed.additionalWordSpaceMs,
      exposeWordBeforePlaying: seed.exposeWordBeforePlaying,
      hideText: seed.hideText,
      wordExposeDelayMs: seed.wordExposeDelayMs,
      wordExposeLeadMs: seed.wordExposeLeadMs,
      autoAdvance: seed.autoAdvance,
      autoAdvanceMaxUnits: seed.autoAdvanceMaxUnits,
      lastUsedAt: new Date().toISOString(),
    });
    const rec: ThreadRecord = {
      id: threadId,
      currentThread: newThread,
      lastSyncedRevision: 0,
      lastSyncedSnapshot: null,
      syncedOwnerUserId: null,
      conflictOfThreadId: null,
      origin,
    };
    await this.idb.saveThread(rec);
    if (isSyncableThread(rec)) {
      await this.enqueueAndRefreshOutbox({
        opKey: `thread:${rec.id}`,
        kind: "put_thread",
        threadId: rec.id,
        queuedAt: Date.now(),
        expectedRevision: 0,
        payload: newThread,
      });
    }
    this.deviceSettings = { ...this.deviceSettings, activeThreadId: rec.id };
    await this.idb.saveDeviceSettings(this.deviceSettings);
    this.threads = await this.idb.listThreads();
    await this.loadActiveThreadDocument();
  }

  private async saveThreadAndEnqueue(
    rec: ThreadRecord,
    nextThread: ListeningThread,
  ): Promise<void> {
    const nextRec: ThreadRecord = { ...rec, currentThread: nextThread };
    await this.idb.saveThread(nextRec);
    if (isSyncableThread(nextRec)) {
      await this.enqueueAndRefreshOutbox({
        opKey: `thread:${nextRec.id}`,
        kind: "put_thread",
        threadId: nextRec.id,
        queuedAt: Date.now(),
        expectedRevision: nextRec.lastSyncedRevision,
        payload: nextThread,
      });
    }
    this.threads = await this.idb.listThreads();
  }

  private async updateActiveThread(
    patch: Partial<ListeningThread>,
  ): Promise<void> {
    const nextDefaultPrefs = {
      ...this.deviceSettings.defaultThreadPrefs,
      ...(patch.language !== undefined ? { language: patch.language } : {}),
      ...(patch.wpm !== undefined ? { wpm: patch.wpm } : {}),
      ...(patch.trainingSpaceEnabled !== undefined
        ? { trainingSpaceEnabled: patch.trainingSpaceEnabled }
        : {}),
      ...(patch.effectiveWpm !== undefined
        ? { effectiveWpm: patch.effectiveWpm }
        : {}),
      ...(patch.additionalWordSpaceMs !== undefined
        ? { additionalWordSpaceMs: patch.additionalWordSpaceMs }
        : {}),
      ...(patch.exposeWordBeforePlaying !== undefined
        ? { exposeWordBeforePlaying: patch.exposeWordBeforePlaying }
        : {}),
      ...(patch.hideText !== undefined ? { hideText: patch.hideText } : {}),
      ...(patch.wordExposeDelayMs !== undefined
        ? { wordExposeDelayMs: patch.wordExposeDelayMs }
        : {}),
      ...(patch.wordExposeLeadMs !== undefined
        ? { wordExposeLeadMs: patch.wordExposeLeadMs }
        : {}),
      ...(patch.autoAdvance !== undefined
        ? { autoAdvance: patch.autoAdvance }
        : {}),
      ...(patch.autoAdvanceMaxUnits !== undefined
        ? { autoAdvanceMaxUnits: patch.autoAdvanceMaxUnits }
        : {}),
    };
    this.deviceSettings = {
      ...this.deviceSettings,
      defaultThreadPrefs: nextDefaultPrefs,
    };
    await this.idb.saveDeviceSettings(this.deviceSettings);

    const active = this.getActiveThread();
    if (!active) {
      if (patch.language !== undefined) {
        this.applyLocale(patch.language);
        this.renderPlayer();
      }
      this.refreshOpenDrawers();
      return;
    }
    const prevThread = active.currentThread;
    let nextPluginSettings = prevThread.pluginSettings;
    let activePlugin: BootstrapPlugin | undefined;
    if (patch.language !== undefined) {
      activePlugin = this.plugins.find((p) => p.id === prevThread.pluginId);
      const globalVals =
        this.syncedSettingsRec.settings.pluginSettings[prevThread.pluginId] ??
        {};
      nextPluginSettings = reconcileThreadPluginSettings(
        activePlugin?.settingsSchema,
        patch.language,
        nextPluginSettings,
        globalVals,
      );
    }
    const nextThread: ListeningThread = {
      ...prevThread,
      ...patch,
      pluginSettings: nextPluginSettings,
    };
    await this.saveThreadAndEnqueue(active, nextThread);
    if (
      patch.wpm !== undefined ||
      patch.trainingSpaceEnabled !== undefined ||
      patch.effectiveWpm !== undefined ||
      patch.additionalWordSpaceMs !== undefined
    ) {
      this.audioEngine?.setTiming(this.getCurrentTiming());
    }
    if (patch.exposeWordBeforePlaying !== undefined) {
      this.playback = setExposeBeforePlaying(
        this.playback,
        patch.exposeWordBeforePlaying,
      );
    }
    if (patch.hideText !== undefined) {
      this.playerView.setTextHidden(patch.hideText);
      if (this.timeline) {
        this.playerView.renderTimeline(this.timeline, this.playback);
      }
    }
    if (patch.language !== undefined) {
      this.applyLocale(patch.language);
      this.navDrawer.invalidateBrowseCache();
      const activeWork = this.getActiveWork();
      if (
        isContentVariantChange(
          prevThread.pluginId,
          activePlugin?.settingsSchema,
          this.syncedSettingsRec.settings,
          this.syncedSettingsRec.settings,
          prevThread,
          nextThread,
          activeWork?.canonicalWorkId,
        )
      ) {
        await this.reloadActiveUnitForVariantChange(prevThread, nextThread);
      } else {
        this.rebuildTimeline(false);
      }
    }
    this.renderPlayer();
    this.refreshOpenDrawers();
  }

  private async updateThreadPluginSetting(
    key: string,
    value: SettingScalar,
  ): Promise<void> {
    const active = this.getActiveThread();
    if (!active) return;
    const prevThread = active.currentThread;
    const nextThread: ListeningThread = {
      ...prevThread,
      pluginSettings: { ...prevThread.pluginSettings, [key]: value },
    };
    await this.saveThreadAndEnqueue(active, nextThread);
    this.navDrawer.invalidateBrowseCache();

    const plugin = this.plugins.find((p) => p.id === prevThread.pluginId);
    const activeWork = this.getActiveWork();
    const spec = plugin?.settingsSchema?.properties[key];
    // Path 1: presentation wins over affectsOutline (strictly local/offline).
    if (spec?.presentation) {
      this.rebuildTimeline(false);
    } else if (
      spec?.affectsOutline === true &&
      activeWork?.acquisition === "on-demand" &&
      plugin?.capabilities?.workOutline
    ) {
      // Path 2: outline-affecting setting on an active on-demand Work.
      await this.refreshOutlineForSettingChange(
        active,
        nextThread,
        activeWork,
        plugin,
      );
    } else if (
      isContentVariantChange(
        prevThread.pluginId,
        plugin?.settingsSchema,
        this.syncedSettingsRec.settings,
        this.syncedSettingsRec.settings,
        prevThread,
        nextThread,
        activeWork?.canonicalWorkId,
      )
    ) {
      // Path 3: content-only non-presentation setting.
      if (activeWork?.acquisition === "on-demand" && plugin) {
        await this.refetchActiveUnitContentForSettingChange(
          active,
          nextThread,
          activeWork,
        );
      } else {
        await this.reloadActiveUnitForVariantChange(prevThread, nextThread);
      }
    } else {
      this.rebuildTimeline(false);
    }
    this.renderPlayer();
    this.refreshOpenDrawers();
  }

  private async updateGlobalPluginSetting(
    pluginId: string,
    key: string,
    value: SettingScalar,
  ): Promise<void> {
    const prevSynced = this.syncedSettingsRec.settings;
    const nextPluginSettings = {
      ...prevSynced.pluginSettings,
      [pluginId]: {
        ...(prevSynced.pluginSettings[pluginId] ?? {}),
        [key]: value,
      },
    };
    await this.updateSyncedSettings({ pluginSettings: nextPluginSettings });
    this.navDrawer.invalidateBrowseCache();

    const active = this.getActiveThread();
    const activeThread = active?.currentThread ?? null;
    if (active && activeThread && activeThread.pluginId === pluginId) {
      const plugin = this.plugins.find((p) => p.id === pluginId);
      const activeWork = this.getActiveWork();
      const spec = plugin?.settingsSchema?.properties[key];
      // Path 1: presentation wins over affectsOutline (strictly local/offline).
      if (spec?.presentation) {
        return;
      }
      // Path 2: outline-affecting setting on an active on-demand Work.
      if (
        spec?.affectsOutline === true &&
        activeWork?.acquisition === "on-demand" &&
        plugin?.capabilities?.workOutline
      ) {
        await this.refreshOutlineForSettingChange(
          active,
          activeThread,
          activeWork,
          plugin,
        );
        return;
      }
      // Path 3: content-only non-presentation setting.
      if (
        isContentVariantChange(
          pluginId,
          plugin?.settingsSchema,
          prevSynced,
          this.syncedSettingsRec.settings,
          activeThread,
          activeThread,
          activeWork?.canonicalWorkId,
        )
      ) {
        if (activeWork?.acquisition === "on-demand" && plugin) {
          await this.refetchActiveUnitContentForSettingChange(
            active,
            activeThread,
            activeWork,
          );
        } else {
          await this.reloadActiveUnitForVariantChange(
            activeThread,
            activeThread,
          );
        }
      }
    }
  }

  private async refetchActiveUnitContentForSettingChange(
    active: ThreadRecord,
    nextThread: ListeningThread,
    work: LibraryWorkRecord,
  ): Promise<void> {
    if (!this.isOnline()) {
      return;
    }
    const activeNode = this.catalogNodes.find(
      (n) =>
        n.pluginId === work.pluginId &&
        n.workId === work.workId &&
        n.kind === "unit" &&
        n.unitId === nextThread.unitId,
    );
    if (!activeNode) {
      return;
    }
    try {
      await this.downloadWorkById(
        work.pluginId,
        work.workId,
        activeNode.pluginRef,
      );
      const current = this.getActiveThread();
      if (
        current &&
        current.id === active.id &&
        current.currentThread.pluginId === work.pluginId &&
        current.currentThread.workId === work.workId &&
        current.currentThread.unitId === nextThread.unitId
      ) {
        await this.loadActiveThreadDocument();
      }
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error
          ? err.message
          : "Failed to reload section with updated settings.",
      );
    }
  }

  private async refreshOutlineForSettingChange(
    active: ThreadRecord,
    thread: ListeningThread,
    work: LibraryWorkRecord,
    plugin: BootstrapPlugin,
  ): Promise<void> {
    if (!this.isOnline()) {
      this.playerView.showErrorBanner(
        "Cannot refresh outline while offline. Showing cached outline.",
      );
      return;
    }
    const seq = ++this.outlineSettingRefreshSeq;
    this.outlineRefreshInFlight = true;
    try {
      const uiLang = this.getUiLanguage();
      const params = buildPluginBrowseParams(
        work.pluginId,
        plugin.settingsSchema,
        this.syncedSettingsRec.settings,
        thread,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        work.canonicalWorkId,
      );
      const outline = await this.http.withStaleBundleRetry(
        () =>
          this.http.fetchPluginOutline(
            work.pluginId,
            work.workRef,
            uiLang,
            params,
          ),
        () => this.refreshBootstrapAndSync(),
      );
      if (seq !== this.outlineSettingRefreshSeq) {
        return;
      }
      const flatNodes = flattenWorkOutline(work.pluginId, outline, "remote");
      const updatedWork: LibraryWorkRecord = {
        ...work,
        workTitle: outline.workTitle,
        ...(outline.canonicalWorkId
          ? { canonicalWorkId: outline.canonicalWorkId }
          : {}),
        ...(outline.editionLabel ? { editionLabel: outline.editionLabel } : {}),
        ...(outline.language ? { language: outline.language } : {}),
        topBarNavDepth: resolveEffectiveTopBarNavDepth(
          outline.topBarNavDepth ?? work.topBarNavDepth,
          flatNodes,
        ),
        ...(plugin.outlineSchemaVersion !== undefined
          ? { outlineSchemaVersion: plugin.outlineSchemaVersion }
          : {}),
      };
      const outlineKey = this.getOutlineSettingsKeyForWork(
        work.pluginId,
        updatedWork.canonicalWorkId,
        thread,
      );
      await this.idb.putWorkOutline(updatedWork, flatNodes, outlineKey);
      if (seq !== this.outlineSettingRefreshSeq) {
        return;
      }
      await this.pruneUnusedOutlineVariantsForWork(work.pluginId, work.workId);
      this.libraryWorks = await this.idb.listLibraryWorks();
      this.catalogNodes = await this.idb.listCatalogNodes();

      const currentActive = this.getActiveThread();
      if (
        !currentActive ||
        currentActive.id !== active.id ||
        currentActive.currentThread.pluginId !== work.pluginId ||
        currentActive.currentThread.workId !== work.workId
      ) {
        this.refreshOpenDrawers();
        return;
      }

      const units = flatNodes
        .filter((n) => n.kind === "unit" && n.unitId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const stillPresent = units.some(
        (n) => n.unitId === currentActive.currentThread.unitId,
      );
      if (!stillPresent && units.length > 0) {
        const fallback = selectDefaultUnitNode(units) ?? units[0];
        if (fallback && fallback.unitId) {
          this.stopPlaybackAudio();
          const fallbackThread: ListeningThread = {
            ...currentActive.currentThread,
            unitId: fallback.unitId,
            pluginRef: fallback.pluginRef,
            tokenIndex: 0,
          };
          await this.saveThreadAndEnqueue(currentActive, fallbackThread);
          await this.loadActiveThreadDocument();
          this.playerView.showErrorBanner(
            "Current section is unavailable with this setting; moved to an available section.",
          );
        }
      }
      this.refreshOpenDrawers();
    } catch (err) {
      if (seq === this.outlineSettingRefreshSeq) {
        this.playerView.showErrorBanner(
          err instanceof Error
            ? err.message
            : "Failed to refresh outline with updated settings.",
        );
      }
    } finally {
      if (seq === this.outlineSettingRefreshSeq) {
        this.outlineRefreshInFlight = false;
      }
    }
  }

  private async reloadActiveUnitForVariantChange(
    prevThread: ListeningThread,
    nextThread: ListeningThread,
  ): Promise<void> {
    if (!this.activeDocument || prevThread.workId === "") {
      return;
    }
    const prevCatalogUnits = this.catalogNodes.filter(
      (n) =>
        n.pluginId === prevThread.pluginId &&
        n.workId === prevThread.workId &&
        n.kind === "unit",
    );
    const activeNode = prevCatalogUnits.find(
      (n) => n.unitId === prevThread.unitId,
    );
    if (activeNode?.origin === "local") {
      return;
    }

    const plugin = this.plugins.find((p) => p.id === prevThread.pluginId);
    if (!plugin || plugin.status !== "ready" || !plugin.capabilities?.browse) {
      return;
    }

    if (!this.isOnline()) {
      this.playerView.showErrorBanner(
        "Cannot switch edition while offline.",
      );
      return;
    }

    const targetOrderIndex = computeUnitOrderIndex(
      prevThread.unitId,
      this.remoteWorkUnits.get(`${prevThread.pluginId}:${prevThread.workId}`),
      prevCatalogUnits,
    );

    try {
      let groupId = this.remoteWorkGroupId.get(
        `${prevThread.pluginId}:${prevThread.workId}`,
      );
      if (!groupId) {
        const activeWork = this.libraryWorks.find(
          (w) =>
            w.pluginId === prevThread.pluginId && w.workId === prevThread.workId,
        );
        const prevRootParams = buildPluginBrowseParams(
          prevThread.pluginId,
          plugin.settingsSchema,
          this.syncedSettingsRec.settings,
          prevThread,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          activeWork?.canonicalWorkId,
        );
        const rootRes = await this.http.browsePlugin(
          prevThread.pluginId,
          prevThread.language,
          prevRootParams,
        );
        this.recordBrowseNodes(prevThread.pluginId, undefined, rootRes.nodes);
        groupId = this.remoteWorkGroupId.get(
          `${prevThread.pluginId}:${prevThread.workId}`,
        );
      }

      const newNodes = groupId
        ? (await this.handleBrowsePlugin(nextThread.pluginId, groupId)).nodes
        : (await this.handleBrowsePlugin(nextThread.pluginId)).nodes.filter(
            (n) => n.kind === "unit" && n.workId === prevThread.workId,
          );
      const target = pickMatchingVariantUnit(newNodes, targetOrderIndex);
      if (target) {
        await this.navigateToUnit(
          nextThread.pluginId,
          target.workId,
          target.workTitle,
          target.id,
          target.id,
          "remote",
          { autoplay: false },
        );
        return;
      }

      await this.openNavDrawer("sources");
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to switch edition.",
      );
    }
  }

  private async updateDeviceSettings(
    patch: Partial<DeviceSettings>,
  ): Promise<void> {
    const backendChanged =
      patch.audioBackend !== undefined &&
      patch.audioBackend !== this.deviceSettings.audioBackend;
    this.deviceSettings = { ...this.deviceSettings, ...patch };
    await this.idb.saveDeviceSettings(this.deviceSettings);
    this.applyThemeAndTypography();

    if (backendChanged) {
      this.stopPlaybackAudio();
      this.audioEngine?.dispose();
      this.audioEngine = null;
    } else if (patch.volume !== undefined) {
      this.audioEngine?.setVolume(patch.volume);
    }
    this.renderPlayer();
    this.refreshOpenDrawers();
  }

  private async updateSyncedSettings(
    patch: Partial<SyncedSettings>,
  ): Promise<void> {
    const next: SyncedSettings = {
      ...this.syncedSettingsRec.settings,
      ...patch,
    };
    this.syncedSettingsRec = {
      ...this.syncedSettingsRec,
      settings: next,
      dirty: true,
    };
    await this.idb.saveSyncedSettingsRecord(this.syncedSettingsRec);
    await this.enqueueAndRefreshOutbox({
      opKey: "settings",
      kind: "put_settings",
      queuedAt: Date.now(),
      payload: next,
    });
    if (patch.pitchHz !== undefined) {
      this.audioEngine?.setPitchHz(patch.pitchHz);
    }
    if (patch.toneShape !== undefined) {
      this.audioEngine?.setToneShape(patch.toneShape);
    }
    if (patch.toneRampMs !== undefined) {
      this.audioEngine?.setRampSec(patch.toneRampMs / 1000);
    }
    this.rebuildTimeline(false);
    this.renderPlayer();
    this.refreshOpenDrawers();
  }

  private async openNavDrawer(
    section: "library" | "sources" | "account" | "about",
  ): Promise<void> {
    const outbox = await this.idb.listSyncOutbox();
    this.pendingOutboxCount = outbox.length;
    this.navDrawer.open(
      {
        plugins: this.plugins,
        catalogNodes: this.catalogNodes,
        libraryWorks: this.libraryWorks,
        principal: this.principal,
        online: this.isOnline(),
        pendingOutboxCount: outbox.length,
        registrationEnabled: this.registrationEnabled,
        pendingAuthToken: this.pendingAuthToken,
        coreHelp: this.getActiveCoreHelp(),
        pluginHelp: this.getAuthorizedPluginHelp(),
      },
      section,
    );
    if (this.http) {
      void this.loadCoreHelp();
    }
  }

  private openSettingsDrawer(): void {
    const docLang = this.getActiveDocumentLanguage();
    const activeWork = this.getActiveWork();
    this.settingsDrawer.open({
      device: this.deviceSettings,
      synced: this.syncedSettingsRec.settings,
      thread: this.getActiveThread()?.currentThread ?? null,
      activePlugin: this.getActivePlugin(),
      swStatusLabel: this.swStatusLabel,
      alignedEditions: this.getAlignedEditionsForActive(),
      ...(this.getActiveWorkKey() ? { activeWorkKey: this.getActiveWorkKey() } : {}),
      ...(activeWork?.canonicalWorkId
        ? { canonicalWorkId: activeWork.canonicalWorkId }
        : {}),
      ...(docLang ? { documentLanguage: docLang } : {}),
    });
  }

  private buildThreadsModalData(): ThreadsModalOpenData {
    const downloadedWorkIds = new Set<string>([
      ...this.libraryWorks.map((w) => makeWorkKey(w.pluginId, w.workId)),
      ...this.catalogNodes.map((n) => makeWorkKey(n.pluginId, n.workId)),
    ]);
    const sourceNames: Record<string, string> = {};
    for (const p of this.plugins) {
      sourceNames[p.id] = p.displayName;
    }
    return {
      records: this.threads,
      activeThreadId: this.getActiveThread()?.id ?? null,
      downloadedWorkIds,
      plugins: this.plugins,
      sourceNames,
      libraryWorks: this.libraryWorks,
      signedIn: Boolean(this.principal),
      maxActiveThreads: this.principal
        ? (this.sessionMeta.maxActiveThreads ?? null)
        : null,
      threadSyncErrors: this.threadSyncErrors,
    };
  }

  private openThreadsModal(): void {
    this.threadsModal.open(this.buildThreadsModalData());
  }

  private refreshOpenDrawers(): void {
    this.navDrawer.update({
      plugins: this.plugins,
      catalogNodes: this.catalogNodes,
      libraryWorks: this.libraryWorks,
      principal: this.principal,
      online: this.isOnline(),
      pendingOutboxCount: this.pendingOutboxCount,
      registrationEnabled: this.registrationEnabled,
      pendingAuthToken: this.pendingAuthToken,
      coreHelp: this.getActiveCoreHelp(),
      pluginHelp: this.getAuthorizedPluginHelp(),
    });
    const docLang = this.getActiveDocumentLanguage();
    const activeWork = this.getActiveWork();
    this.settingsDrawer.update({
      device: this.deviceSettings,
      synced: this.syncedSettingsRec.settings,
      thread: this.getActiveThread()?.currentThread ?? null,
      activePlugin: this.getActivePlugin(),
      swStatusLabel: this.swStatusLabel,
      alignedEditions: this.getAlignedEditionsForActive(),
      ...(this.getActiveWorkKey() ? { activeWorkKey: this.getActiveWorkKey() } : {}),
      ...(activeWork?.canonicalWorkId
        ? { canonicalWorkId: activeWork.canonicalWorkId }
        : {}),
      ...(docLang ? { documentLanguage: docLang } : {}),
    });
    this.threadsModal.update(this.buildThreadsModalData());
  }

  private async handleDeleteWork(workId: string, pluginId?: string): Promise<void> {
    const targetPluginId =
      pluginId ??
      this.libraryWorks.find((w) => w.workId === workId)?.pluginId ??
      this.catalogNodes.find((n) => n.workId === workId)?.pluginId;
    const activeThread = this.getActiveThread()?.currentThread;
    if (
      targetPluginId &&
      activeThread?.pluginId === targetPluginId &&
      activeThread?.workId === workId
    ) {
      this.stopPlaybackAudio();
    }
    if (targetPluginId) {
      await this.idb.deleteWork(targetPluginId, workId);
      this.remoteWorkUnits.delete(`${targetPluginId}:${workId}`);
      this.remoteWorkGroupId.delete(`${targetPluginId}:${workId}`);
    }
    this.libraryWorks = await this.idb.listLibraryWorks();
    this.catalogNodes = await this.idb.listCatalogNodes();
    this.threads = await this.idb.listThreads();
    if (
      this.deviceSettings.activeThreadId &&
      !this.threads.some((t) => t.id === this.deviceSettings.activeThreadId)
    ) {
      this.deviceSettings = { ...this.deviceSettings, activeThreadId: null };
      await this.idb.saveDeviceSettings(this.deviceSettings);
    }
    await this.loadActiveThreadDocument();
    await this.openNavDrawer("library");
  }

  private async handleBrowsePlugin(
    pluginId: string,
    parentId?: string,
    query?: string,
    noCache = false,
    cursor?: string,
    scope?: string,
    fields?: Readonly<Record<string, string>>,
  ): Promise<BrowseResponse> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    const active = this.getActiveThread()?.currentThread ?? null;
    const activeLang = this.getUiLanguage();
    const threadContext = active ?? {
      language: activeLang,
      pluginSettings: {},
    };
    const params = buildPluginBrowseParams(
      pluginId,
      plugin?.settingsSchema,
      this.syncedSettingsRec.settings,
      threadContext,
      parentId,
      query,
      cursor,
      scope,
      fields,
    );
    const opts = noCache ? { noCache: true } : undefined;
    const hasSearchQuery = typeof query === "string" && query.trim().length > 0;
    const hasSearchFields =
      fields !== undefined &&
      Object.values(fields).some((v) => v.trim().length > 0);
    if (hasSearchQuery || hasSearchFields) {
      return this.http.searchPlugin(
        pluginId,
        activeLang,
        params,
        undefined,
        opts,
      );
    }
    const res = await this.http.browsePlugin(
      pluginId,
      activeLang,
      params,
      undefined,
      opts,
    );
    this.recordBrowseNodes(pluginId, parentId, res.nodes, Boolean(cursor));
    return res;
  }

  private async addOnDemandWork(
    pluginId: string,
    workRef: string,
    nodeHint?: BrowseNode,
  ): Promise<LibraryWorkRecord> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (!plugin?.capabilities?.workOutline) {
      throw new Error("Source does not support on-demand work outlines.");
    }
    const active = this.getActiveThread()?.currentThread ?? null;
    const uiLang = this.getUiLanguage();
    const params = buildPluginBrowseParams(
      pluginId,
      plugin.settingsSchema,
      this.syncedSettingsRec.settings,
      active ?? { language: uiLang, pluginSettings: {} },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      nodeHint?.canonicalWorkId,
    );
    const outline = await this.http.withStaleBundleRetry(
      () => this.http.fetchPluginOutline(pluginId, workRef, uiLang, params),
      () => this.refreshBootstrapAndSync(),
    );
    const flatNodes = flattenWorkOutline(pluginId, outline, "remote");
    const libWork: LibraryWorkRecord = {
      pluginId,
      workId: outline.workId,
      workTitle: outline.workTitle,
      workRef,
      origin: "remote",
      acquisition: "on-demand",
      ...(outline.canonicalWorkId
        ? { canonicalWorkId: outline.canonicalWorkId }
        : nodeHint?.canonicalWorkId
          ? { canonicalWorkId: nodeHint.canonicalWorkId }
          : {}),
      ...(outline.editionLabel
        ? { editionLabel: outline.editionLabel }
        : nodeHint?.editionLabel
          ? { editionLabel: nodeHint.editionLabel }
          : {}),
      topBarNavDepth: resolveEffectiveTopBarNavDepth(
        outline.topBarNavDepth ?? nodeHint?.topBarNavDepth,
        flatNodes,
      ),
      ...(outline.language
        ? { language: outline.language }
        : nodeHint?.language
          ? { language: nodeHint.language }
          : {}),
      ...(plugin.outlineSchemaVersion !== undefined
        ? { outlineSchemaVersion: plugin.outlineSchemaVersion }
        : {}),
      addedAt: new Date().toISOString(),
    };
    const activeThread = this.getActiveThread()?.currentThread ?? null;
    const outlineKey = this.getOutlineSettingsKeyForWork(
      pluginId,
      libWork.canonicalWorkId,
      activeThread,
    );
    await this.idb.putWorkOutline(libWork, flatNodes, outlineKey);
    this.libraryWorks = await this.idb.listLibraryWorks();
    this.catalogNodes = await this.idb.listCatalogNodes();
    return libWork;
  }

  private async fetchAndStoreRefreshedOutline(
    work: LibraryWorkRecord,
    plugin: BootstrapPlugin,
    uiLang: string,
    params: URLSearchParams,
  ): Promise<void> {
    const outline = await this.http.fetchPluginOutline(
      work.pluginId,
      work.workRef,
      uiLang,
      params,
    );
    const flatNodes = flattenWorkOutline(work.pluginId, outline, "remote");
    const updatedWork: LibraryWorkRecord = {
      ...work,
      workTitle: outline.workTitle,
      ...(outline.canonicalWorkId
        ? { canonicalWorkId: outline.canonicalWorkId }
        : {}),
      ...(outline.editionLabel ? { editionLabel: outline.editionLabel } : {}),
      ...(outline.language ? { language: outline.language } : {}),
      topBarNavDepth: resolveEffectiveTopBarNavDepth(
        outline.topBarNavDepth ?? work.topBarNavDepth,
        flatNodes,
      ),
      ...(plugin.outlineSchemaVersion !== undefined
        ? { outlineSchemaVersion: plugin.outlineSchemaVersion }
        : {}),
    };
    const activeThread = this.getActiveThread()?.currentThread ?? null;
    const matchingThread =
      activeThread &&
      activeThread.pluginId === work.pluginId &&
      activeThread.workId === work.workId
        ? activeThread
        : null;
    const outlineKey = this.getOutlineSettingsKeyForWork(
      work.pluginId,
      updatedWork.canonicalWorkId,
      matchingThread,
    );
    await this.idb.putWorkOutline(updatedWork, flatNodes, outlineKey);
  }

  private async refreshStaleOnDemandOutlines(): Promise<void> {
    if (
      this.outlineRefreshInFlight ||
      (typeof navigator !== "undefined" && !navigator.onLine)
    ) {
      return;
    }
    const active = this.getActiveThread()?.currentThread ?? null;
    const stale = selectStaleOnDemandWorks(
      this.libraryWorks,
      this.plugins,
      active ? { pluginId: active.pluginId, workId: active.workId } : null,
      this.failedOutlineRefreshKeys,
    );
    if (stale.length === 0) {
      return;
    }
    this.outlineRefreshInFlight = true;
    let updatedAny = false;
    try {
      const uiLang = this.getUiLanguage();
      for (const { work, plugin } of stale) {
        const key = `${work.pluginId}:${work.workId}`;
        const params = buildPluginBrowseParams(
          work.pluginId,
          plugin.settingsSchema,
          this.syncedSettingsRec.settings,
          active ?? { language: uiLang, pluginSettings: {} },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          work.canonicalWorkId,
        );
        try {
          await this.fetchAndStoreRefreshedOutline(work, plugin, uiLang, params);
          updatedAny = true;
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 429) {
            const waitSec = Math.min(Math.max(err.retryAfterSec ?? 1, 1), 60);
            await new Promise<void>((resolve) =>
              setTimeout(resolve, waitSec * 1000),
            );
            try {
              await this.fetchAndStoreRefreshedOutline(work, plugin, uiLang, params);
              updatedAny = true;
              continue;
            } catch {
              this.failedOutlineRefreshKeys.add(key);
              continue;
            }
          }
          if (err instanceof HttpStatusError && err.status === 404) {
            console.warn(
              `outline refresh skipped (404) for ${work.pluginId}/${work.workRef}`,
            );
          }
          this.failedOutlineRefreshKeys.add(key);
        }
      }
      if (updatedAny) {
        this.libraryWorks = await this.idb.listLibraryWorks();
        this.catalogNodes = await this.idb.listCatalogNodes();
        this.refreshOpenDrawers();
      }
    } finally {
      this.outlineRefreshInFlight = false;
    }
  }

  private async hydrateThreadWork(
    pluginId: string,
    workId: string,
    pluginRef: string,
    workRef?: string,
    unitId?: string,
  ): Promise<void> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    try {
      if (plugin?.capabilities?.workOutline) {
        await this.addOnDemandWork(pluginId, workRef || workId);
        if (unitId && !(await this.idb.getLatestDocumentByUnit(pluginId, unitId))) {
          await this.downloadWorkById(pluginId, workId, pluginRef || unitId);
        }
      } else {
        await this.downloadWorkById(pluginId, workId, workRef || pluginRef);
      }
      this.libraryWorks = await this.idb.listLibraryWorks();
      this.catalogNodes = await this.idb.listCatalogNodes();
      this.refreshOpenDrawers();
      const active = this.getActiveThread()?.currentThread;
      if (
        active &&
        active.pluginId === pluginId &&
        active.workId === workId &&
        !this.activeDocument
      ) {
        await this.loadActiveThreadDocument();
      }
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to add work from source.",
      );
    }
  }

  private async handleDownloadBrowseNode(
    pluginId: string,
    node: BrowseNode,
    openAfterAdd = false,
  ): Promise<void> {
    const acq = getBrowseNodeAcquisition(node);
    try {
      if (acq === "on-demand") {
        const alreadyAdded = this.libraryWorks.some(
          (w) => w.pluginId === pluginId && w.workId === node.workId,
        );
        if (!alreadyAdded) {
          await this.addOnDemandWork(pluginId, getBrowseNodeWorkRef(node), node);
        }
      } else {
        await this.downloadWorkById(pluginId, node.workId, node.id, node);
      }
      this.libraryWorks = await this.idb.listLibraryWorks();
      this.catalogNodes = await this.idb.listCatalogNodes();
      this.refreshOpenDrawers();
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to add work from source.",
      );
      return;
    }

    if (!openAfterAdd) {
      return;
    }

    const units = this.catalogNodes
      .filter(
        (n) =>
          n.pluginId === pluginId &&
          n.workId === node.workId &&
          n.kind === "unit" &&
          n.unitId,
      )
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const exact =
      node.kind === "unit"
        ? units.find((n) => n.unitId === node.id)
        : undefined;
    const first = exact ?? selectDefaultUnitNode(units);
    if (first && first.unitId) {
      this.navDrawer.close();
      await this.openWorkUnit(
        pluginId,
        first.workId,
        first.workTitle,
        first.unitId,
        first.pluginRef,
        "remote",
      );
    }
  }

  private async downloadWorkById(
    pluginId: string,
    workId: string,
    targetRef: string,
    nodeHint?: BrowseNode,
    orderIndexOverride?: number,
  ): Promise<void> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (!plugin) return;
    const active = this.getActiveThread()?.currentThread;
    const lang = this.getUiLanguage();
    const canonicalWorkId =
      nodeHint?.canonicalWorkId ??
      this.libraryWorks.find(
        (w) => w.pluginId === pluginId && w.workId === workId,
      )?.canonicalWorkId;
    const qs = encodeContentVariantQuery(
      pluginId,
      plugin.settingsSchema,
      this.syncedSettingsRec.settings,
      active ?? null,
      canonicalWorkId,
    );

    const fetched = await this.http.withStaleBundleRetry(
      () => this.http.fetchPluginContent(pluginId, targetRef, lang, qs),
      () => this.refreshBootstrapAndSync(),
    );

    if (fetched.kind === "document") {
      const docJsonLen = new TextEncoder().encode(
        JSON.stringify(fetched.document),
      ).byteLength;
      if (docJsonLen > MAX_DOCUMENT_JSON_BYTES) {
        throw new Error(`Document exceeds ${MAX_DOCUMENT_JSON_BYTES} bytes.`);
      }
      const importId = generateId("imp");
      await this.idb.stageDocument(
        importId,
        fetched.document,
        workId,
        "remote",
      );
      const existingWorkUnits = this.catalogNodes.filter(
        (n) =>
          n.pluginId === pluginId &&
          n.workId === workId &&
          n.kind === "unit",
      );
      const existingNode = existingWorkUnits.find(
        (n) => n.unitId === fetched.document.unitId || n.pluginRef === targetRef,
      );
      const flat = existingNode
        ? [{ ...existingNode, pluginRef: targetRef }]
        : flattenCatalogTree(
            pluginId,
            [
              {
                nodeId: `${workId}:${fetched.document.unitId}`,
                kind: "unit",
                title: fetched.document.title,
                workId,
                workTitle: nodeHint?.workTitle ?? fetched.document.title,
                unitId: fetched.document.unitId,
                ...(nodeHint?.canonicalUnitKey
                  ? { canonicalUnitKey: nodeHint.canonicalUnitKey }
                  : {}),
                role: fetched.document.role,
              },
            ],
            "remote",
            targetRef,
          );
      if (!existingNode && flat[0]) {
        flat[0].orderIndex =
          orderIndexOverride ??
          computeUnitOrderIndex(
            fetched.document.unitId,
            this.remoteWorkUnits.get(`${pluginId}:${workId}`),
            existingWorkUnits,
          );
      }
      const existingLibWork = await this.idb.getLibraryWork(pluginId, workId);
      const libWork: LibraryWorkRecord | undefined = existingLibWork
        ? undefined
        : {
            pluginId,
            workId,
            workTitle: nodeHint?.workTitle ?? fetched.document.title,
            workRef: (nodeHint && getBrowseNodeWorkRef(nodeHint)) || targetRef,
            origin: "remote",
            acquisition: nodeHint ? getBrowseNodeAcquisition(nodeHint) : "download",
            ...(nodeHint?.canonicalWorkId
              ? { canonicalWorkId: nodeHint.canonicalWorkId }
              : {}),
            ...(nodeHint?.editionLabel
              ? { editionLabel: nodeHint.editionLabel }
              : {}),
            topBarNavDepth: resolveEffectiveTopBarNavDepth(
              nodeHint?.topBarNavDepth,
              flat,
            ),
            ...(fetched.document.language
              ? { language: fetched.document.language }
              : {}),
            addedAt: new Date().toISOString(),
          };
      await this.idb.promoteImportStaging(importId, flat, libWork);
      return;
    }

    if (!plugin.clientPlugin) {
      throw new Error("Source missing worker parser bundle.");
    }
    const importId = generateId("imp");
    const streamRes = await runWorkerImport({
      importId,
      pluginId,
      workerEntryUrl: plugin.clientPlugin.entry,
      origin: "remote",
      pluginRef: targetRef,
      workIdFallback: workId,
      idb: this.idb,
      initialMessage: {
        type: "parseStream",
        importId,
        pluginId,
        contentType: fetched.contentType,
        buffer: fetched.buffer,
        metadata: {
          workId,
          workTitle: nodeHint?.workTitle,
          pluginRef: targetRef,
          language: lang,
        },
      },
      transfer: [fetched.buffer],
    });
    if (!(await this.idb.getLibraryWork(pluginId, workId))) {
      await this.idb.putLibraryWork({
        pluginId,
        workId,
        workTitle:
          nodeHint?.workTitle ??
          streamRes.catalogNodes[0]?.workTitle ??
          workId,
        workRef: (nodeHint && getBrowseNodeWorkRef(nodeHint)) || targetRef,
        origin: "remote",
        acquisition: nodeHint ? getBrowseNodeAcquisition(nodeHint) : "download",
        ...(nodeHint?.canonicalWorkId
          ? { canonicalWorkId: nodeHint.canonicalWorkId }
          : {}),
        ...(nodeHint?.editionLabel
          ? { editionLabel: nodeHint.editionLabel }
          : {}),
        topBarNavDepth: resolveEffectiveTopBarNavDepth(
          nodeHint?.topBarNavDepth,
          streamRes.catalogNodes,
        ),
        language: lang,
        addedAt: new Date().toISOString(),
      });
    }
  }

  private async handleImportLocalFile(
    pluginId: string,
    file: File,
  ): Promise<void> {
    const plugin = this.plugins.find((p) => p.id === pluginId);
    if (!plugin?.clientPlugin) return;
    const importId = generateId("imp");
    const workId = `local:${importId}`;
    const ext = extractLowerExtension(file.name);
    const res = await runWorkerImport({
      importId,
      pluginId,
      workerEntryUrl: plugin.clientPlugin.entry,
      origin: "local",
      pluginRef: file.name,
      workIdFallback: workId,
      idb: this.idb,
      initialMessage: {
        type: "parseLocalFile",
        importId,
        pluginId,
        file,
        extension: ext,
        metadata: {
          language: this.getUiLanguage(),
        },
      },
    });
    const firstNode = res.catalogNodes[0];
    const resolvedWorkId = firstNode?.workId ?? workId;
    if (!(await this.idb.getLibraryWork(pluginId, resolvedWorkId))) {
      await this.idb.putLibraryWork({
        pluginId,
        workId: resolvedWorkId,
        workTitle: firstNode?.workTitle || file.name,
        workRef: file.name,
        origin: "local",
        acquisition: "download",
        topBarNavDepth: resolveEffectiveTopBarNavDepth(undefined, res.catalogNodes),
        addedAt: new Date().toISOString(),
      });
    }
    this.libraryWorks = await this.idb.listLibraryWorks();
    this.catalogNodes = await this.idb.listCatalogNodes();
    const units = res.catalogNodes.filter((n) => n.kind === "unit" && Boolean(n.unitId));
    const first = selectDefaultUnitNode(units);
    if (first && first.unitId) {
      this.navDrawer.close();
      await this.openWorkUnit(
        pluginId,
        first.workId,
        first.workTitle,
        first.unitId,
        first.pluginRef,
        "local",
      );
    }
  }

  private async switchToAlignedEdition(
    targetPluginId: string,
    targetWorkId: string,
  ): Promise<void> {
    const active = this.getActiveThread();
    if (!active) return;
    const prevThread = active.currentThread;
    if (
      prevThread.pluginId === targetPluginId &&
      prevThread.workId === targetWorkId
    ) {
      return;
    }
    const targetWork = this.libraryWorks.find(
      (w) => w.pluginId === targetPluginId && w.workId === targetWorkId,
    );
    if (!targetWork) return;

    const sourceWorkNodes = this.catalogNodes.filter(
      (n) =>
        n.pluginId === prevThread.pluginId && n.workId === prevThread.workId,
    );
    const sourceUnitNode = sourceWorkNodes.find(
      (n) => n.unitId === prevThread.unitId,
    );
    const targetWorkNodes = this.catalogNodes.filter(
      (n) => n.pluginId === targetPluginId && n.workId === targetWorkId,
    );
    const { unit: targetUnit, matchedCanonical } = findAlignedTargetUnit(
      targetWorkNodes,
      sourceUnitNode?.canonicalUnitKey,
    );
    if (!targetUnit || !targetUnit.unitId) {
      this.playerView.showErrorBanner(
        "Target edition has no readable sections.",
      );
      this.refreshOpenDrawers();
      return;
    }

    let targetDoc = await this.idb.getLatestDocumentByUnit(
      targetPluginId,
      targetUnit.unitId,
    );
    if (!targetDoc && targetWork.origin === "remote") {
      try {
        await this.downloadWorkById(
          targetPluginId,
          targetWorkId,
          targetUnit.pluginRef,
          {
            id: targetUnit.pluginRef,
            kind: "unit",
            title: targetUnit.title,
            workId: targetWorkId,
            workTitle: targetWork.workTitle,
            downloadable: true,
          },
          targetUnit.orderIndex,
        );
        this.libraryWorks = await this.idb.listLibraryWorks();
        this.catalogNodes = await this.idb.listCatalogNodes();
        targetDoc = await this.idb.getLatestDocumentByUnit(
          targetPluginId,
          targetUnit.unitId,
        );
      } catch (err) {
        this.playerView.showErrorBanner(
          err instanceof Error
            ? err.message
            : "Failed to load aligned edition section.",
        );
        this.refreshOpenDrawers();
        return;
      }
    }

    let nextTokenIndex = 0;
    if (matchedCanonical && this.timeline && targetDoc) {
      const targetPlugin = this.plugins.find((p) => p.id === targetPluginId);
      const nextPluginSettings =
        targetPluginId === prevThread.pluginId ? prevThread.pluginSettings : {};
      const rawTargetLang =
        targetDoc.language || targetWork.language || this.getUiLanguage();
      const abbrLang = normalizeAbbreviationLanguage(rawTargetLang);
      const presentationStates = resolvePresentationStates(
        targetPluginId,
        targetPlugin?.settingsSchema,
        this.syncedSettingsRec.settings,
        { language: rawTargetLang, pluginSettings: nextPluginSettings },
      );
      const langCfg = getAbbreviationSettingsForLanguage(
        this.syncedSettingsRec.settings.cwAbbreviationsByLanguage,
        abbrLang,
      );
      const abbrEnabled = langCfg.enabled;
      const sessionMap = abbrEnabled
        ? resolveSessionAbbreviations(
            langCfg?.disabledIds ?? [],
            Math.random,
            abbrLang,
          )
        : new Map<string, string>();
      const targetTimeline = compileUnitTimeline(targetDoc, {
        paragraphSeparator: this.syncedSettingsRec.settings.paragraphSeparator,
        poetryLineSeparator: this.syncedSettingsRec.settings.poetryLineSeparator,
        spacingParams: this.getCurrentTiming(),
        abbreviationOptions: {
          enabled: abbrEnabled,
          showInTranscript:
            this.syncedSettingsRec.settings.cwAbbreviationsShowInTranscript,
          sessionMap,
        },
        ...(this.syncedSettingsRec.settings.omitPunctuationEnabled
          ? {
              omitPunctuation:
                this.syncedSettingsRec.settings.omittedPunctuation ?? [],
              omitPunctuationModes: normalizeOmittedPunctuationModes(
                this.syncedSettingsRec.settings.omittedPunctuationModes,
              ),
            }
          : {}),
        presentationStates,
      });
      nextTokenIndex = findAlignedTokenIndex(
        this.timeline,
        getAnchorTokenIndex(this.playback),
        targetTimeline,
      );
    }

    this.clearUndoTimer();
    this.stopPlaybackAudio();
    const updatedThread: ListeningThread = {
      ...prevThread,
      name: resolveThreadNameForWorkChange(
        prevThread.name,
        prevThread.workTitle,
        targetWork.workTitle,
      ),
      pluginId: targetPluginId,
      workId: targetWorkId,
      workTitle: targetWork.workTitle,
      workRef: targetWork.workRef,
      pluginRef: targetUnit.pluginRef,
      unitId: targetUnit.unitId,
      tokenIndex: nextTokenIndex,
      pluginSettings:
        targetPluginId === prevThread.pluginId ? prevThread.pluginSettings : {},
      lastUsedAt: new Date().toISOString(),
    };
    await this.saveThreadAndEnqueue(active, updatedThread);
    await this.loadActiveThreadDocument(null, nextTokenIndex);
    if (!matchedCanonical) {
      this.playerView.showErrorBanner(
        this.getUiLanguage().startsWith("es")
          ? "Esa edición no contiene esa sección; se abrió el inicio de la obra."
          : "That edition does not include that section; opened the start of the work.",
      );
    } else {
      this.playerView.showErrorBanner(null);
    }
    this.refreshOpenDrawers();
  }

  private async completeSignIn(principal: {
    userId: string;
    username: string;
    role: string;
  }): Promise<void> {
    this.principal = principal;
    this.sessionMeta = {
      ...this.sessionMeta,
      lastSignedInUser: principal,
    };
    await this.idb.saveSessionMeta(this.sessionMeta);
    this.playerView.showAuthBanner(null);
    await this.syncNow();
    await this.openNavDrawer("account");
  }

  private async handleLogin(
    username: string,
    password: string,
  ): Promise<void> {
    const principal = await this.http.login(username, password);
    await this.completeSignIn(principal);
  }

  private async handleRegister(
    username: string,
    password: string,
    email: string,
  ): Promise<void> {
    await this.http.registerAccount(username, password, email);
  }

  private async handleVerifyEmail(token: string): Promise<void> {
    const principal = await this.http.verifyEmail(token);
    this.pendingAuthToken = null;
    await this.completeSignIn(principal);
  }

  private async handleRequestPasswordReset(identifier: string): Promise<void> {
    await this.http.requestPasswordReset(identifier);
  }

  private async handleConfirmPasswordReset(
    token: string,
    newPassword: string,
  ): Promise<void> {
    await this.http.confirmPasswordReset(token, newPassword);
    this.pendingAuthToken = null;
  }

  private async handleLogout(): Promise<void> {
    await this.http.logout();
    this.principal = null;
    this.threadSyncErrors.clear();
    this.sessionMeta = { lastSignedInUser: null, maxActiveThreads: null };
    await this.idb.saveSessionMeta(this.sessionMeta);
    await this.openNavDrawer("account");
  }

  private async handleChangePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    await this.http.changePassword(currentPassword, newPassword);
    await this.openNavDrawer("account");
  }

  private async switchToThread(threadId: string): Promise<void> {
    this.stopPlaybackAudio();
    this.deviceSettings = {
      ...this.deviceSettings,
      activeThreadId: threadId,
    };
    await this.idb.saveDeviceSettings(this.deviceSettings);
    await this.loadActiveThreadDocument(null, undefined, {
      allowRemoteFetch: true,
    });
  }

  private async handleCreateThread(): Promise<void> {
    const active = this.getActiveThread();
    if (!active) return;
    const baseName = stripOfflineCopySuffix(active.currentThread.name);
    const existing = new Set(this.threads.map((t) => t.currentThread.name));
    let n = 2;
    while (existing.has(`${baseName} (${n})`)) n += 1;
    const newId = generateId("thread");
    const cloned = cloneThreadFromActive(
      newId,
      `${baseName} (${n})`,
      active.currentThread,
      new Date().toISOString(),
    );
    const rec: ThreadRecord = {
      id: newId,
      currentThread: cloned,
      lastSyncedRevision: 0,
      lastSyncedSnapshot: null,
      syncedOwnerUserId: null,
      conflictOfThreadId: null,
      origin: active.origin,
    };
    await this.saveThreadAndEnqueue(rec, cloned);
    this.deviceSettings = { ...this.deviceSettings, activeThreadId: newId };
    await this.idb.saveDeviceSettings(this.deviceSettings);
    this.refreshOpenDrawers();
    this.renderPlayer();
  }

  private async handleRenameThread(
    threadId: string,
    newName: string,
  ): Promise<void> {
    const rec = this.threads.find((t) => t.id === threadId);
    if (!rec) return;
    await this.saveThreadAndEnqueue(rec, { ...rec.currentThread, name: newName });
    this.refreshOpenDrawers();
    this.renderPlayer();
  }

  private async handleDeleteThread(threadId: string): Promise<void> {
    const rec = this.threads.find((t) => t.id === threadId);
    if (!rec) return;
    await this.idb.deleteThread(threadId);
    this.threadSyncErrors.delete(threadId);
    if (rec.syncedOwnerUserId && rec.lastSyncedRevision > 0) {
      await this.enqueueAndRefreshOutbox({
        opKey: `thread:${threadId}`,
        kind: "delete_thread",
        threadId,
        queuedAt: Date.now(),
        expectedRevision: rec.lastSyncedRevision,
      });
    }
    this.threads = await this.idb.listThreads();
    await this.pruneUnusedOutlineVariantsForWork(
      rec.currentThread.pluginId,
      rec.currentThread.workId,
    );
    this.refreshOpenDrawers();
    if (this.isOnline() && this.principal && this.threadSyncErrors.size > 0) {
      void this.syncNow(false);
    }
  }

  private async resolveConflictKeepOffline(conflictId: string): Promise<void> {
    const copy = this.threads.find((t) => t.id === conflictId);
    if (!copy || copy.conflictOfThreadId === null) return;
    const parent = this.threads.find((t) => t.id === copy.conflictOfThreadId);
    if (parent && parent.id !== copy.id) {
      const overwritten: ListeningThread = {
        ...copy.currentThread,
        id: parent.id,
        name: stripOfflineCopySuffix(parent.currentThread.name),
      };
      await this.idb.deleteThread(copy.id);
      await this.saveThreadAndEnqueue(parent, overwritten);
      this.deviceSettings = { ...this.deviceSettings, activeThreadId: parent.id };
      await this.idb.saveDeviceSettings(this.deviceSettings);
    } else {
      const cleanName = stripOfflineCopySuffix(copy.currentThread.name);
      await this.idb.saveThread({
        ...copy,
        conflictOfThreadId: null,
        currentThread: { ...copy.currentThread, name: cleanName },
      });
      this.threads = await this.idb.listThreads();
    }
    this.refreshOpenDrawers();
    await this.loadActiveThreadDocument(null, undefined, {
      allowRemoteFetch: true,
    });
  }

  private async resolveConflictUseServer(conflictId: string): Promise<void> {
    const copy = this.threads.find((t) => t.id === conflictId);
    if (!copy) return;
    await this.idb.deleteThread(copy.id);
    if (this.deviceSettings.activeThreadId === copy.id && copy.conflictOfThreadId) {
      this.deviceSettings = {
        ...this.deviceSettings,
        activeThreadId: copy.conflictOfThreadId,
      };
      await this.idb.saveDeviceSettings(this.deviceSettings);
    }
    this.threads = await this.idb.listThreads();
    await this.pruneUnusedOutlineVariantsForWork(
      copy.currentThread.pluginId,
      copy.currentThread.workId,
    );
    this.refreshOpenDrawers();
    await this.loadActiveThreadDocument(null, undefined, {
      allowRemoteFetch: true,
    });
  }

  private async resolveConflictKeepBoth(conflictId: string): Promise<void> {
    const copy = this.threads.find((t) => t.id === conflictId);
    if (!copy) return;
    const renamed: ListeningThread = {
      ...copy.currentThread,
      name: `${stripOfflineCopySuffix(copy.currentThread.name)} (Kept)`,
    };
    const rec: ThreadRecord = {
      ...copy,
      conflictOfThreadId: null,
      currentThread: renamed,
    };
    await this.saveThreadAndEnqueue(rec, renamed);
    this.refreshOpenDrawers();
  }

  private async handleClearRemoteContent(): Promise<void> {
    this.stopPlaybackAudio();
    this.remoteWorkUnits.clear();
    this.remoteWorkGroupId.clear();
    this.navDrawer.invalidateBrowseCache();
    try {
      await this.idb.clearRemoteContent();
      await this.reloadFromIDB();
      await this.loadActiveThreadDocument();
      this.refreshOpenDrawers();
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to clear remote content.",
      );
    }
  }

  private async handleClearLocalImports(): Promise<void> {
    this.stopPlaybackAudio();
    this.navDrawer.invalidateBrowseCache();
    try {
      await this.idb.clearLocalImports();
      await this.reloadFromIDB();
      await this.loadActiveThreadDocument();
      this.refreshOpenDrawers();
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to clear local imports.",
      );
    }
  }

  private async handleResetAllLocalData(): Promise<void> {
    this.stopPlaybackAudio();
    this.audioEngine?.dispose();
    this.audioEngine = null;
    this.remoteWorkUnits.clear();
    this.remoteWorkGroupId.clear();
    this.navDrawer.invalidateBrowseCache();
    this.principal = null;
    this.threadSyncErrors.clear();
    this.sessionMeta = { lastSignedInUser: null, maxActiveThreads: null };
    try {
      this.idb.close();
      await deleteLongMorseDB();
      if (typeof caches !== "undefined") {
        await caches.delete(WORKERS_CACHE_NAME);
      }
      this.settingsDrawer.close();
      const loc = this.doc.defaultView?.location;
      if (loc) {
        loc.reload();
        return;
      }
      this.idb = new LongMorseIDB(await openLongMorseDB());
      await this.reloadFromIDB();
      this.applyThemeAndTypography();
      this.applyLocale();
      await this.loadActiveThreadDocument();
      this.refreshOpenDrawers();
    } catch (err) {
      this.playerView.showErrorBanner(
        err instanceof Error ? err.message : "Failed to reset local data.",
      );
    }
  }

  private async handleResetDefaults(): Promise<void> {
    const ua =
      typeof navigator !== "undefined" ? navigator.userAgent : "";
    const navLang =
      typeof navigator !== "undefined" ? navigator.language : "";
    const defaults = createDefaultDeviceSettings(ua, navLang);
    await this.updateDeviceSettings({
      ...defaults,
      activeThreadId: this.deviceSettings.activeThreadId,
    });
    await this.updateSyncedSettings(createDefaultSyncedSettings());
    if (this.getActiveThread()) {
      await this.updateActiveThread(createDefaultThreadPrefs(navLang));
    }
    this.applyLocale();
    this.renderPlayer();
  }

  private async handleReloadApp(): Promise<void> {
    this.stopPlaybackAudio();
    let reloaded = false;
    const reloadNow = (): void => {
      if (reloaded) {
        return;
      }
      reloaded = true;
      this.doc.defaultView?.location.reload();
    };

    const fallbackTimer = globalThis.setTimeout(reloadNow, 3500);
    try {
      const reachable = await this.http.probeServerReachable(2000);
      if (reachable) {
        if (typeof caches !== "undefined" && typeof caches.keys === "function") {
          const keys = await caches.keys().catch(() => [] as string[]);
          await Promise.all(
            keys
              .filter(
                (k) =>
                  k.startsWith("longmorse-shell-") || k === WORKERS_CACHE_NAME,
              )
              .map((k) => caches.delete(k).catch(() => false)),
          );
        }
        if (
          typeof navigator !== "undefined" &&
          "serviceWorker" in navigator &&
          navigator.serviceWorker
        ) {
          const sw = navigator.serviceWorker;
          if (typeof sw.getRegistrations === "function") {
            const regs = await sw.getRegistrations().catch(() => []);
            await Promise.all(
              regs.map((reg) => reg.unregister().catch(() => false)),
            );
          } else if (typeof sw.getRegistration === "function") {
            const reg = await sw.getRegistration("./").catch(() => undefined);
            if (reg) {
              await reg.unregister().catch(() => false);
            }
          }
        }
        if (this.idb) {
          await this.idb.invalidatePluginHelpVersions().catch(() => {});
        }
      }
    } finally {
      globalThis.clearTimeout(fallbackTimer);
      reloadNow();
    }
  }

  private handleExportDiagnostics(): void {
    const diag = {
      exportedAt: new Date().toISOString(),
      audioBackend: this.deviceSettings.audioBackend,
      theme: this.deviceSettings.theme,
      swStatus: this.swStatusLabel,
      recentFailures: this.http.getRecentFailures(),
      plugins: this.plugins.map((p) => ({
        id: p.id,
        status: p.status,
      })),
    };
    const blob = new Blob([JSON.stringify(diag, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = this.doc.createElement("a");
    a.href = url;
    a.download = "longmorse-diagnostics.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
