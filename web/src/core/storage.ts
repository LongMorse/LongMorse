import {
  detectDefaultLanguage,
  normalizePrimaryLanguage,
  resolveUiLocale,
} from "./i18n.js";
import {
  DEFAULT_OMIT_PUNCTUATION_MODES,
  OMITTABLE_PUNCTUATION,
  type OmitPunctuationMode,
} from "./morse.js";
import { PresentationSettingState } from "./timeline.js";
import type {
  AudioBackend,
  DeviceSettings,
  EnumOptionSpec,
  FieldSpec,
  ListeningThread,
  SettingScalar,
  SettingsSchema,
  SyncedSettings,
  ThreadPreferenceDefaults,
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

export function createDefaultThreadPrefs(
  navigatorLanguage = "",
): ThreadPreferenceDefaults {
  return {
    language: resolveUiLocale(detectDefaultLanguage(navigatorLanguage)),
    wpm: 20,
    trainingSpaceEnabled: false,
    effectiveWpm: 15,
    additionalWordSpaceMs: 0,
    exposeWordBeforePlaying: false,
    hideText: false,
    wordExposeDelayMs: 150,
    wordExposeLeadMs: 0,
    autoAdvance: true,
    autoAdvanceMaxUnits: 1,
  };
}

export function createDefaultDeviceSettings(
  userAgent = "",
  navigatorLanguage = "",
): DeviceSettings {
  return {
    audioBackend: detectDefaultAudioBackend(userAgent),
    volume: 0.8,
    theme: "system",
    fontFamily: "system-ui, sans-serif",
    fontSizePx: 20,
    wakeLockEnabled: true,
    activeThreadId: null,
    defaultThreadPrefs: createDefaultThreadPrefs(navigatorLanguage),
  };
}

const STRICT_DECIMAL_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function clampSteppedNumber(
  value: unknown,
  min: number,
  max: number,
  step: number,
  fallback: number,
  decimals = 0,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, value));
  const stepped = min + Math.round((clamped - min) / step) * step;
  const bounded = Math.min(max, Math.max(min, stepped));
  return decimals > 0 ? Number(bounded.toFixed(decimals)) : Math.round(bounded);
}

/**
 * Parses a numeric settings entry string, clamping to `[min, max]` on `step`
 * increments and falling back to clamped `fallback` on empty or invalid text.
 */
export function parseClampedSteppedNumber(
  raw: string,
  min: number,
  max: number,
  step: number,
  fallback: number,
  decimals = 0,
): number {
  const safeFallback = clampSteppedNumber(
    fallback,
    min,
    max,
    step,
    min,
    decimals,
  );
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !STRICT_DECIMAL_PATTERN.test(trimmed)) {
    return safeFallback;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return safeFallback;
  }
  return clampSteppedNumber(parsed, min, max, step, safeFallback, decimals);
}

export function createDefaultSyncedSettings(): SyncedSettings {
  return {
    pitchHz: 600,
    toneShape: "sine",
    toneRampMs: 5,
    paragraphSeparator: "==",
    poetryLineSeparator: "<AA>",
    cwAbbreviationsShowInTranscript: true,
    cwAbbreviationsByLanguage: {},
    omitPunctuationEnabled: false,
    omittedPunctuation: [],
    omittedPunctuationModes: {},
    pluginSettings: {},
  };
}

const OMITTABLE_PUNCT_SET = new Set(OMITTABLE_PUNCTUATION);

/**
 * Normalizes untrusted `omittedPunctuationModes` input using `Object.hasOwn`
 * against `OMITTABLE_PUNCTUATION`, keeping only valid non-default overrides.
 */
export function normalizeOmittedPunctuationModes(
  raw: unknown,
): Record<string, OmitPunctuationMode> {
  const out: Record<string, OmitPunctuationMode> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return out;
  }
  const rec = raw as Record<string, unknown>;
  for (const ch of OMITTABLE_PUNCTUATION) {
    if (!OMITTABLE_PUNCT_SET.has(ch) || !Object.hasOwn(rec, ch)) {
      continue;
    }
    const mode = rec[ch];
    if (mode !== "delete" && mode !== "space") {
      continue;
    }
    if (mode !== DEFAULT_OMIT_PUNCTUATION_MODES[ch]) {
      out[ch] = mode;
    }
  }
  return out;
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
    ...(partial.workRef ? { workRef: partial.workRef } : {}),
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
    hideText: partial.hideText ?? false,
    wordExposeDelayMs: partial.wordExposeDelayMs ?? 150,
    wordExposeLeadMs: partial.wordExposeLeadMs ?? 0,
    autoAdvance: partial.autoAdvance ?? true,
    autoAdvanceMaxUnits: partial.autoAdvanceMaxUnits ?? 1,
    pluginSettings: { ...(partial.pluginSettings ?? {}) },
  };
}

function lookupByDependencyValue<T>(
  byValue: Readonly<Record<string, T>>,
  dependsOn: string,
  coreLanguage: string,
  allValues: Readonly<Record<string, SettingScalar>>,
): T | undefined {
  if (dependsOn === "core.language") {
    const exact = coreLanguage.trim();
    if (exact && Object.hasOwn(byValue, exact)) {
      return byValue[exact];
    }
    const primary = normalizePrimaryLanguage(coreLanguage);
    if (primary && Object.hasOwn(byValue, primary)) {
      return byValue[primary];
    }
    return byValue["*"];
  }
  const depVal = String(allValues[dependsOn] ?? "*");
  return Object.hasOwn(byValue, depVal) ? byValue[depVal] : byValue["*"];
}

/**
 * Resolves enum options for a field, applying BCP-47 primary-language fallback
 * when `dependsOn` is `"core.language"`.
 */
export function resolveEnumOptions(
  spec: Extract<FieldSpec, { type: "enum" }>,
  coreLanguage: string,
  allValues: Readonly<Record<string, SettingScalar>>,
): EnumOptionSpec[] {
  if ("options" in spec) {
    return spec.options;
  }
  return (
    lookupByDependencyValue(
      spec.optionsByValue,
      spec.dependsOn,
      coreLanguage,
      allValues,
    ) ?? []
  );
}

export function resolveFieldDefault(
  spec: FieldSpec,
  coreLanguage: string,
  allValues: Readonly<Record<string, SettingScalar>>,
): SettingScalar {
  if ("default" in spec) {
    return spec.default;
  }
  return (
    lookupByDependencyValue(
      spec.defaultByValue,
      spec.dependsOn,
      coreLanguage,
      allValues,
    ) ?? ""
  );
}

/**
 * Drops stale thread-scoped `dependsOn` enum settings whose stored value is no
 * longer valid for `coreLanguage` so the new language's default applies cleanly.
 */
export function reconcileThreadPluginSettings(
  schema: SettingsSchema | undefined,
  coreLanguage: string,
  threadValues: Readonly<Record<string, SettingScalar>>,
  globalValues: Readonly<Record<string, SettingScalar>> = {},
): Record<string, SettingScalar> {
  const next: Record<string, SettingScalar> = { ...threadValues };
  if (!schema) {
    return next;
  }
  const allValues: Record<string, SettingScalar> = {
    ...globalValues,
    ...next,
  };
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (spec.scope !== "thread" || spec.type !== "enum" || !("dependsOn" in spec)) {
      continue;
    }
    if (!Object.hasOwn(next, key)) {
      continue;
    }
    const validOptions = resolveEnumOptions(spec, coreLanguage, allValues);
    const current = String(next[key]);
    if (!validOptions.some((opt) => opt.value === current)) {
      delete next[key];
      delete allValues[key];
    }
  }
  return next;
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
  canonicalWorkId?: string,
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
    if (!isFieldVisibleForWork(spec, schema, canonicalWorkId)) {
      continue;
    }
    const scopedRaw = spec.scope === "global" ? globalMap[key] : threadMap[key];
    let raw = scopedRaw ?? resolveFieldDefault(spec, lang, combined);
    if (
      scopedRaw !== undefined &&
      spec.type === "enum" &&
      "dependsOn" in spec
    ) {
      const valid = resolveEnumOptions(spec, lang, combined);
      if (!valid.some((opt) => opt.value === String(raw))) {
        raw = resolveFieldDefault(spec, lang, combined);
      }
    }
    params.set(`${pluginId}.${key}`, String(raw));
  }
  return params;
}

/**
 * Computes a deterministic key representing the active thread's `affectsOutline: true`
 * thread-scoped settings for a work. Returns `""` when no such settings apply.
 */
export function computeOutlineSettingsKey(
  schema: SettingsSchema | undefined,
  thread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
  canonicalWorkId?: string,
): string {
  if (!schema) {
    return "";
  }
  const threadMap = thread?.pluginSettings ?? {};
  const lang = thread?.language ?? "en";
  const parts: string[] = [];
  for (const key of Object.keys(schema.properties).sort()) {
    const spec = schema.properties[key];
    if (
      !spec ||
      spec.presentation ||
      spec.scope !== "thread" ||
      spec.affectsOutline !== true
    ) {
      continue;
    }
    if (!isFieldVisibleForWork(spec, schema, canonicalWorkId)) {
      continue;
    }
    const raw = threadMap[key] ?? resolveFieldDefault(spec, lang, threadMap);
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(raw))}`);
  }
  return parts.join("&");
}

/**
 * Builds `/v1/browse` and `/v1/search` query params combining non-presentation
 * content-variant settings with optional `node`, `q`, `cursor`, `scope`, and
 * dot-less `field_<name>` parameters.
 */
export function buildPluginBrowseParams(
  pluginId: string,
  schema: SettingsSchema | undefined,
  syncedSettings: SyncedSettings,
  thread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
  parentId?: string,
  query?: string,
  cursor?: string,
  scope?: string,
  fields?: Readonly<Record<string, string>>,
  canonicalWorkId?: string,
): URLSearchParams {
  const params = encodeContentVariantQuery(
    pluginId,
    schema,
    syncedSettings,
    thread,
    canonicalWorkId,
  );
  if (parentId) {
    params.set("node", parentId);
  }
  const trimmedQuery = typeof query === "string" ? query.trim() : "";
  if (trimmedQuery) {
    params.set("q", trimmedQuery);
  }
  if (cursor) {
    params.set("cursor", cursor);
  }
  const trimmedScope = typeof scope === "string" ? scope.trim() : "";
  if (trimmedScope) {
    params.set("scope", trimmedScope);
  }
  if (fields) {
    for (const key of Object.keys(fields).sort()) {
      const val = fields[key]?.trim();
      if (val) {
        params.set(`field_${key}`, val);
      }
    }
  }
  return params;
}

function matchesVisibleForWork(
  rule: FieldSpec["visibleForWork"],
  canonicalWorkId?: string,
): boolean {
  if (!rule) {
    return true;
  }
  if (!canonicalWorkId) {
    return false;
  }
  if (rule.canonicalWorkId !== undefined) {
    return canonicalWorkId === rule.canonicalWorkId;
  }
  if (rule.canonicalWorkIdPrefix !== undefined) {
    return canonicalWorkId.startsWith(rule.canonicalWorkIdPrefix);
  }
  return false;
}

function isFieldVisibleForWork(
  spec: FieldSpec,
  schema: SettingsSchema,
  canonicalWorkId?: string,
  visited = new Set<FieldSpec>(),
): boolean {
  if (visited.has(spec)) {
    return true;
  }
  visited.add(spec);
  if (!matchesVisibleForWork(spec.visibleForWork, canonicalWorkId)) {
    return false;
  }
  if (spec.visibleWhen) {
    const targetSpec = schema.properties[spec.visibleWhen.setting];
    if (
      targetSpec &&
      !isFieldVisibleForWork(targetSpec, schema, canonicalWorkId, visited)
    ) {
      return false;
    }
  }
  if (spec.type === "enum" && "dependsOn" in spec) {
    const parentSpec = schema.properties[spec.dependsOn];
    if (
      parentSpec &&
      !isFieldVisibleForWork(parentSpec, schema, canonicalWorkId, visited)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates whether a field's `visibleForWork`, transitive parent visibility,
 * and `visibleWhen` conditions are currently satisfied.
 */
export function isFieldVisible(
  spec: FieldSpec,
  coreLanguage: string,
  schema: SettingsSchema,
  values: Readonly<Record<string, SettingScalar>>,
  canonicalWorkId?: string,
  visited = new Set<FieldSpec>(),
): boolean {
  if (visited.has(spec)) {
    return true;
  }
  visited.add(spec);
  if (!isFieldVisibleForWork(spec, schema, canonicalWorkId)) {
    return false;
  }
  if (spec.type === "enum" && "dependsOn" in spec) {
    const parentSpec = schema.properties[spec.dependsOn];
    if (
      parentSpec &&
      !isFieldVisible(parentSpec, coreLanguage, schema, values, canonicalWorkId, visited)
    ) {
      return false;
    }
  }
  if (!spec.visibleWhen) {
    return true;
  }
  const targetKey = spec.visibleWhen.setting;
  const targetSpec = schema.properties[targetKey];
  if (
    targetSpec &&
    !isFieldVisible(targetSpec, coreLanguage, schema, values, canonicalWorkId, visited)
  ) {
    return false;
  }
  const current =
    values[targetKey] ??
    (targetSpec ? resolveFieldDefault(targetSpec, coreLanguage, values) : undefined);
  return current === spec.visibleWhen.equals;
}
