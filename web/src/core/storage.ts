import { PresentationSettingState } from "./timeline.js";
import type {
  AudioBackend,
  DeviceSettings,
  FieldSpec,
  ListeningThread,
  SettingScalar,
  SettingsSchema,
  SyncedSettings,
} from "./types.js";

/**
 * Preserves the proven predecessor predicate: Mobile Firefox defaults to
 * `"wav-audio"` to avoid AAudio AudioContext background stuttering; all other
 * browsers default to `"web-audio"`.
 */
export function detectDefaultAudioBackend(userAgent = ""): AudioBackend {
  const isFirefox = /\bFirefox\//i.test(userAgent);
  const isMobile = /\b(?:Android|Mobile|Tablet)\b/i.test(userAgent);
  return isFirefox && isMobile ? "wav-audio" : "web-audio";
}

export function createDefaultDeviceSettings(userAgent = ""): DeviceSettings {
  return {
    audioBackend: detectDefaultAudioBackend(userAgent),
    volume: 0.8,
    theme: "system",
    fontFamily: "system-ui, sans-serif",
    fontSizePx: 20,
    wakeLockEnabled: true,
    activeThreadId: null,
  };
}

export function createDefaultSyncedSettings(): SyncedSettings {
  return {
    pitchHz: 600,
    toneShape: "sine",
    toneRampMs: 5,
    paragraphSeparator: "==",
    poetryLineSeparator: "",
    cwAbbreviationsShowInTranscript: true,
    cwAbbreviationsByLanguage: {},
    pluginSettings: {},
  };
}

export function createDefaultListeningThread(
  partial: Pick<
    ListeningThread,
    "id" | "name" | "pluginId" | "workId" | "workTitle" | "pluginRef" | "unitId"
  > &
    Partial<ListeningThread>,
): ListeningThread {
  return {
    id: partial.id,
    name: partial.name,
    pluginId: partial.pluginId,
    workId: partial.workId,
    workTitle: partial.workTitle,
    pluginRef: partial.pluginRef,
    unitId: partial.unitId,
    tokenIndex: partial.tokenIndex ?? 0,
    lastUsedAt: partial.lastUsedAt ?? new Date(0).toISOString(),
    language: partial.language ?? "en",
    wpm: partial.wpm ?? 20,
    trainingSpaceEnabled: partial.trainingSpaceEnabled ?? false,
    effectiveWpm: partial.effectiveWpm ?? 15,
    additionalWordSpaceMs: partial.additionalWordSpaceMs ?? 0,
    exposeWordBeforePlaying: partial.exposeWordBeforePlaying ?? false,
    wordExposeDelayMs: partial.wordExposeDelayMs ?? 150,
    wordExposeLeadMs: partial.wordExposeLeadMs ?? 0,
    autoAdvance: partial.autoAdvance ?? true,
    autoAdvanceMaxUnits: partial.autoAdvanceMaxUnits ?? 1,
    pluginSettings: { ...(partial.pluginSettings ?? {}) },
  };
}

export function resolveFieldDefault(
  spec: FieldSpec,
  coreLanguage: string,
  allValues: Readonly<Record<string, SettingScalar>>,
): SettingScalar {
  if ("default" in spec) {
    return spec.default;
  }
  const depKey = spec.dependsOn;
  const depVal =
    depKey === "core.language"
      ? coreLanguage
      : String(allValues[depKey] ?? "*");
  return spec.defaultByValue[depVal] ?? spec.defaultByValue["*"] ?? "";
}

/**
 * Resolves all declared presentation rules in `schema` against global/thread settings.
 */
export function resolvePresentationStates(
  pluginId: string,
  schema: SettingsSchema | undefined,
  syncedSettings: SyncedSettings,
  thread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
): Record<string, PresentationSettingState> {
  if (!schema) {
    return {};
  }
  const globalMap = syncedSettings.pluginSettings[pluginId] ?? {};
  const threadMap = thread?.pluginSettings ?? {};
  const combined: Record<string, SettingScalar> = { ...globalMap, ...threadMap };
  const lang = thread?.language ?? "en";

  const out: Record<string, PresentationSettingState> = {};
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!spec.presentation) {
      continue;
    }
    const val =
      spec.scope === "global"
        ? (globalMap[key] ?? resolveFieldDefault(spec, lang, combined))
        : (threadMap[key] ?? resolveFieldDefault(spec, lang, combined));
    out[spec.presentation.annotationType] = {
      rule: spec.presentation,
      enabled: Boolean(val),
    };
  }
  return out;
}

/**
 * Encodes non-presentation content-variant settings for `/v1/*` requests as
 * `?<pluginId>.<key>=<value>` sorted lexicographically by `<key>`.
 */
export function encodeContentVariantQuery(
  pluginId: string,
  schema: SettingsSchema | undefined,
  syncedSettings: SyncedSettings,
  thread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
): URLSearchParams {
  const params = new URLSearchParams();
  if (!schema) {
    return params;
  }
  const globalMap = syncedSettings.pluginSettings[pluginId] ?? {};
  const threadMap = thread?.pluginSettings ?? {};
  const combined: Record<string, SettingScalar> = { ...globalMap, ...threadMap };
  const lang = thread?.language ?? "en";

  const keys = Object.keys(schema.properties).sort();
  for (const key of keys) {
    const spec = schema.properties[key];
    if (!spec || spec.presentation) {
      continue;
    }
    const raw =
      spec.scope === "global"
        ? (globalMap[key] ?? resolveFieldDefault(spec, lang, combined))
        : (threadMap[key] ?? resolveFieldDefault(spec, lang, combined));
    params.set(`${pluginId}.${key}`, String(raw));
  }
  return params;
}

/**
 * Evaluates whether a field's `visibleWhen` condition is currently satisfied.
 */
export function isFieldVisible(
  spec: FieldSpec,
  coreLanguage: string,
  schema: SettingsSchema,
  values: Readonly<Record<string, SettingScalar>>,
): boolean {
  if (!spec.visibleWhen) {
    return true;
  }
  const targetKey = spec.visibleWhen.setting;
  const targetSpec = schema.properties[targetKey];
  const current =
    values[targetKey] ??
    (targetSpec ? resolveFieldDefault(targetSpec, coreLanguage, values) : undefined);
  return current === spec.visibleWhen.equals;
}
