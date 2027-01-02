export type DocumentRole = "frontmatter" | "bodymatter" | "backmatter";
export type AnnotationPlayability = "visual-only" | "keyed";

export type DocumentRun =
  | { kind: "text"; text: string }
  | {
      kind: "annotation";
      annotationType: string;
      label: string;
      playability: AnnotationPlayability;
    }
  | {
      kind: "prosign";
      prosign: string;
      display?: string;
    };

export type DocumentBlock =
  | { blockId: string; kind: "prose"; runs: DocumentRun[] }
  | { blockId: string; kind: "poetry"; lines: DocumentRun[][] }
  | { blockId: string; kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; runs: DocumentRun[] }
  | { blockId: string; kind: "divider" };

export interface DocumentHeader {
  display: string;
  announceInMorse?: string;
}

export interface LongMorseDocument {
  schemaVersion: number;
  pluginId: string;
  unitId: string;
  parserVersion: number;
  language: string;
  title: string;
  role: DocumentRole;
  header?: DocumentHeader;
  blocks: DocumentBlock[];
  warnings: string[];
}

export type LocalizedLabel = string | Record<string, string>;
export type SettingScope = "thread" | "global";
export type SettingScalar = boolean | string | number;

export interface PresentationRule {
  annotationType: string;
  whenFalse: "hide" | "mute";
}

export interface VisibleWhenRule {
  setting: string;
  equals: SettingScalar;
}

export interface EnumOptionSpec {
  value: string;
  label: LocalizedLabel;
}

export type VisibleForWorkRule =
  | { canonicalWorkId: string; canonicalWorkIdPrefix?: never }
  | { canonicalWorkIdPrefix: string; canonicalWorkId?: never };

export type FieldSpec =
  | {
      type: "boolean";
      scope: SettingScope;
      label: LocalizedLabel;
      default: boolean;
      presentation?: PresentationRule;
      visibleWhen?: VisibleWhenRule;
      visibleForWork?: VisibleForWorkRule;
      affectsOutline?: boolean;
    }
  | {
      type: "enum";
      scope: SettingScope;
      label: LocalizedLabel;
      options: EnumOptionSpec[];
      default: string;
      presentation?: PresentationRule;
      visibleWhen?: VisibleWhenRule;
      visibleForWork?: VisibleForWorkRule;
      affectsOutline?: boolean;
    }
  | {
      type: "enum";
      scope: SettingScope;
      label: LocalizedLabel;
      dependsOn: string;
      optionsByValue: Record<string, EnumOptionSpec[]>;
      defaultByValue: Record<string, string>;
      presentation?: PresentationRule;
      visibleWhen?: VisibleWhenRule;
      visibleForWork?: VisibleForWorkRule;
      affectsOutline?: boolean;
    }
  | {
      type: "integer";
      scope: SettingScope;
      label: LocalizedLabel;
      min: number;
      max: number;
      step: number;
      default: number;
      presentation?: PresentationRule;
      visibleWhen?: VisibleWhenRule;
      visibleForWork?: VisibleForWorkRule;
      affectsOutline?: boolean;
    }
  | {
      type: "string";
      scope: SettingScope;
      label: LocalizedLabel;
      maxLength: number;
      default: string;
      pattern?: string;
      presentation?: PresentationRule;
      visibleWhen?: VisibleWhenRule;
      visibleForWork?: VisibleForWorkRule;
      affectsOutline?: boolean;
    };

export interface SettingsSchema {
  type: "object";
  properties: Record<string, FieldSpec>;
}

export interface PluginCapabilities {
  browse: boolean;
  search: boolean;
  workOutline?: boolean;
  localExtensions: string[];
  userCleanup: boolean;
  upstreamOAuth?: boolean;
  help?: boolean;
}

export type HelpRun =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

export interface HelpSublist {
  ordered: boolean;
  items: HelpListItem[];
}

export interface HelpListItem {
  runs: HelpRun[];
  children?: HelpSublist;
}

export type HelpBlock =
  | { kind: "paragraph"; runs: HelpRun[] }
  | { kind: "list"; ordered: boolean; items: HelpListItem[] }
  | { kind: "note"; tone: "info" | "warning"; runs: HelpRun[] };

export interface HelpSection {
  id: string;
  title: string;
  blocks: HelpBlock[];
}

export interface HelpDocument {
  schemaVersion: 1;
  language: string;
  title?: string;
  intro?: HelpBlock[];
  sections: HelpSection[];
}

export interface CachedPluginHelp {
  pluginVersion: string;
  etag?: string;
  doc: HelpDocument;
}

export type AcquisitionMode = "download" | "on-demand";
export type TopBarNavDepth = 0 | 1 | 2 | 3;

export interface ClientPluginBundle {
  entry: string;
  sha256: string;
  assets: string[];
}

export type PluginStatus = "ready" | "unavailable" | "incompatible";

export interface BootstrapPlugin {
  id: string;
  displayName: string;
  version?: string;
  outlineSchemaVersion?: number;
  status: PluginStatus;
  capabilities?: PluginCapabilities;
  settingsSchema?: SettingsSchema;
  clientPlugin?: ClientPluginBundle;
}

export interface PluginMetadataRecord {
  pluginId: string;
  displayName: string;
  version?: string;
  outlineSchemaVersion?: number;
  status: PluginStatus;
  capabilities?: PluginCapabilities;
  settingsSchema?: SettingsSchema;
  clientPlugin?: ClientPluginBundle;
  helpByLocale?: Record<string, CachedPluginHelp>;
}

export interface BrowseNode {
  id: string;
  kind: "group" | "unit";
  title: string;
  workId: string;
  workTitle: string;
  subtitle?: string;
  language?: string;
  role?: DocumentRole;
  contentType?: string;
  byteSizeEstimate?: number;
  libraryEntry?: boolean;
  acquisition?: AcquisitionMode;
  workRef?: string;
  canonicalWorkId?: string;
  canonicalUnitKey?: string;
  editionLabel?: string;
  editionDetail?: string;
  topBarNavDepth?: TopBarNavDepth;
  downloadable?: boolean;
}

export interface BrowseSearchField {
  name: string;
  label: string;
  placeholder?: string;
}

export interface BrowseSearchScope {
  id: string;
  label: string;
  fields?: BrowseSearchField[];
}

export interface BrowseSearchCapabilities {
  supported: boolean;
  activeScope?: string;
  scopes?: BrowseSearchScope[];
}

export interface BrowseFacetOption {
  id: string;
  title: string;
  count?: number;
  active?: boolean;
}

export interface BrowseFacetGroup {
  title: string;
  options: BrowseFacetOption[];
}

export interface BrowseResponse {
  nodes: BrowseNode[];
  nextCursor?: string;
  search?: BrowseSearchCapabilities;
  facets?: BrowseFacetGroup[];
}

export interface CatalogTreeNode {
  nodeId: string;
  kind: "group" | "unit";
  title: string;
  workId?: string;
  workTitle?: string;
  unitId?: string;
  pluginRef?: string;
  canonicalUnitKey?: string;
  role?: DocumentRole;
  subtitle?: string;
  language?: string;
  byteSizeEstimate?: number;
  children?: CatalogTreeNode[];
}

export interface WorkOutlineResponse {
  workId: string;
  workTitle: string;
  language?: string;
  canonicalWorkId?: string;
  editionLabel?: string;
  editionDetail?: string;
  topBarNavDepth?: TopBarNavDepth;
  nodes: CatalogTreeNode[];
}

export type ContentOrigin = "local" | "remote";

export interface LibraryWorkRecord {
  pluginId: string;
  workId: string;
  workTitle: string;
  workRef: string;
  origin: ContentOrigin;
  acquisition: AcquisitionMode;
  canonicalWorkId?: string;
  editionLabel?: string;
  topBarNavDepth: TopBarNavDepth;
  language?: string;
  outlineSchemaVersion?: number;
  addedAt: string;
}

export interface CatalogNodeRecord {
  pluginId: string;
  outlineSettingsKey?: string;
  nodeId: string;
  parentId: string | null;
  orderIndex: number;
  kind: "group" | "unit";
  title: string;
  workId: string;
  workTitle: string;
  unitId?: string;
  canonicalUnitKey?: string;
  role?: DocumentRole;
  subtitle?: string;
  language?: string;
  byteSizeEstimate?: number;
  origin: ContentOrigin;
  pluginRef: string;
}

export interface StoredDocumentRecord {
  pluginId: string;
  parserVersion: number;
  unitId: string;
  workId: string;
  origin: ContentOrigin;
  ready: boolean;
  compressedGzip: Uint8Array;
}

export interface ImportStagingRecord {
  importId: string;
  unitId: string;
  pluginId: string;
  parserVersion: number;
  workId: string;
  origin: ContentOrigin;
  compressedGzip: Uint8Array;
  createdAtMs: number;
}

export interface KeyedElement {
  offsetDit: number;
  durationDit: number;
}

export interface CharacterElements {
  startDit: number;
  endDit: number;
  elements: KeyedElement[];
  precededByWordSpace?: boolean;
}

export interface TransitionPrefixItem {
  characters: CharacterElements[];
  trailingGapDits: number;
}

export interface UnitTransitionPrefix {
  leadingGapDits: number;
  items: TransitionPrefixItem[];
}

export interface AnnotationAnchor {
  annotationType: string;
  label: string;
}

export interface TimelineToken {
  tokenIndex: number;
  sentenceIndex: number;
  kind: "header" | "word" | "separator";
  text: string;
  annotationLabel?: string;
  annotationAnchors?: AnnotationAnchor[];
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  blockId?: string;
  dividerBefore?: boolean;
  trailingNewline: boolean;
  startDit: number;
  endDit: number;
  nextStartDit: number;
  startKeyedDits: number;
  startSpaceDits: number;
  startWordSpaces: number;
  endKeyedDits: number;
  endSpaceDits: number;
  endWordSpaces: number;
  characters: CharacterElements[];
}

export interface SentenceSpan {
  sentenceIndex: number;
  startTokenIndex: number;
  endTokenIndex: number;
}

export interface UnitTimeline {
  tokens: TimelineToken[];
  wordTokenIndices: number[];
  sentences: SentenceSpan[];
  totalDits: number;
  totalKeyedDits: number;
  totalSpaceDits: number;
  totalWordSpaces: number;
}

export interface ScheduledTokenStart {
  tokenIndex: number;
  startSec: number;
}

export interface ScheduledTokenEnd {
  tokenIndex: number;
  endSec: number;
}

export interface TimingParams {
  charWpm: number;
  effectiveWpm?: number;
  extraWordSpaceDits?: number;
  additionalWordSpaceSec?: number;
}

export interface EnvelopeConfig {
  rampSec: number;
}

export type AudioBackend = "wav-audio" | "web-audio";
export type ToneShape = "sine" | "warm" | "rich";
export type ThemeMode = "system" | "dark" | "light";
export type UiLocaleCode = "en" | "es";

export interface LanguageCwAbbreviationSettings {
  enabled: boolean;
  disabledIds: string[];
}

export interface ThreadPreferenceDefaults {
  language: string;
  wpm: number;
  trainingSpaceEnabled: boolean;
  effectiveWpm: number;
  additionalWordSpaceMs: number;
  exposeWordBeforePlaying: boolean;
  hideText: boolean;
  wordExposeDelayMs: number;
  wordExposeLeadMs: number;
  autoAdvance: boolean;
  autoAdvanceMaxUnits: number;
}

export interface DeviceSettings {
  audioBackend: AudioBackend;
  volume: number;
  theme: ThemeMode;
  fontFamily: string;
  fontSizePx: number;
  wakeLockEnabled: boolean;
  activeThreadId: string | null;
  defaultThreadPrefs: ThreadPreferenceDefaults;
}

export interface SyncedSettings {
  pitchHz: number;
  toneShape: ToneShape;
  toneRampMs: number;
  paragraphSeparator: string;
  poetryLineSeparator: string;
  cwAbbreviationsShowInTranscript: boolean;
  cwAbbreviationsByLanguage: Record<string, LanguageCwAbbreviationSettings>;
  omitPunctuationEnabled: boolean;
  omittedPunctuation: string[];
  omittedPunctuationModes?: Record<string, "delete" | "space">;
  pluginSettings: Record<string, Record<string, SettingScalar>>;
}

export interface SyncedSettingsRecord {
  key: "current";
  settings: SyncedSettings;
  lastSyncedRevision: number;
  dirty: boolean;
}

export interface ListeningThread {
  id: string;
  name: string;
  pluginId: string;
  workId: string;
  workTitle: string;
  workRef?: string;
  pluginRef: string;
  unitId: string;
  tokenIndex: number;
  lastUsedAt: string;
  language: string;
  wpm: number;
  trainingSpaceEnabled: boolean;
  effectiveWpm: number;
  additionalWordSpaceMs: number;
  exposeWordBeforePlaying: boolean;
  hideText: boolean;
  wordExposeDelayMs: number;
  wordExposeLeadMs: number;
  autoAdvance: boolean;
  autoAdvanceMaxUnits: number;
  pluginSettings: Record<string, SettingScalar>;
}

export interface ThreadRecord {
  id: string;
  currentThread: ListeningThread;
  lastSyncedRevision: number;
  lastSyncedSnapshot: ListeningThread | null;
  syncedOwnerUserId: string | null;
  conflictOfThreadId: string | null;
  origin: ContentOrigin;
}

export interface ServerThreadPayload {
  id: string;
  revision: number;
  deleted?: boolean;
  updatedAt: string;
  payload: ListeningThread;
}

export interface SessionMeta {
  lastSignedInUser: {
    userId: string;
    username: string;
    role: string;
  } | null;
  maxActiveThreads?: number | null;
}

export type SyncOutboxOp =
  | {
      opKey: "settings";
      kind: "put_settings";
      queuedAt: number;
      payload: SyncedSettings;
    }
  | {
      opKey: string;
      kind: "put_thread";
      threadId: string;
      queuedAt: number;
      expectedRevision: number;
      payload: ListeningThread;
      lastErrorCode?: string;
      lastErrorMessage?: string;
    }
  | {
      opKey: string;
      kind: "delete_thread";
      threadId: string;
      queuedAt: number;
      expectedRevision?: number;
    };

export interface TranscriptRun {
  kind: "text" | "annotation";
  text: string;
  annotationType?: string;
}

export type ClientToWorkerMessage =
  | {
      type: "parseStream";
      importId: string;
      pluginId: string;
      contentType: string;
      buffer: ArrayBuffer;
      metadata: {
        workId?: string;
        workTitle?: string;
        unitId?: string;
        pluginRef?: string;
        language?: string;
        contentSettings?: Record<string, SettingScalar>;
      };
    }
  | {
      type: "parseLocalFile";
      importId: string;
      pluginId: string;
      file: File;
      extension: string;
      metadata?: { language?: string };
    }
  | {
      type: "emitAck";
      importId: string;
      unitId: string;
    }
  | {
      type: "cancelImport";
      importId: string;
    };

export type WorkerErrorCode =
  | "invalid_format"
  | "limit_exceeded"
  | "cancelled"
  | "unsupported_encoding"
  | "internal_error";

export type WorkerToClientMessage =
  | {
      type: "emitDocument";
      importId: string;
      document: LongMorseDocument;
    }
  | {
      type: "parseComplete";
      importId: string;
      catalogTree: CatalogTreeNode[];
    }
  | {
      type: "parseError";
      importId: string;
      code: WorkerErrorCode;
      message: string;
    };

export type AppErrorCode =
  | "PARSE_ERROR"
  | "UNSUPPORTED_SCRIPT"
  | "AUTH_REQUIRED"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "NETWORK_ERROR"
  | "ABORTED";

export interface AppError extends Error {
  code: AppErrorCode;
  status?: number;
}

export function createAppError(
  code: AppErrorCode,
  message: string,
  status?: number,
): AppError {
  const err = new Error(message) as AppError;
  err.name = "AppError";
  err.code = code;
  if (status !== undefined) {
    err.status = status;
  }
  return err;
}

export function isAppError(value: unknown): value is AppError {
  return (
    value instanceof Error &&
    typeof (value as Partial<AppError>).code === "string"
  );
}
