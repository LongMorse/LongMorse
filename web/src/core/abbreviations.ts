import type { LanguageCwAbbreviationSettings } from "./types.js";

export interface CwAbbreviationEntry {
  readonly id: string;
  readonly word: string;
  readonly abbrev: string;
}

export interface TransformedWordToken {
  displayText: string;
  encodeText: string;
}

function makeEntry(word: string, abbrev: string): CwAbbreviationEntry {
  return Object.freeze({
    id: `${word}:${abbrev}`,
    word,
    abbrev,
  });
}

export const CW_ABBREVIATION_CATALOG: readonly CwAbbreviationEntry[] =
  Object.freeze([
    makeEntry("ABOUT", "ABT"),
    makeEntry("AGAIN", "AGN"),
    makeEntry("AND", "ES"),
    makeEntry("ARE", "R"),
    makeEntry("BECAUSE", "CUZ"),
    makeEntry("BEEN", "BN"),
    makeEntry("BEFORE", "B4"),
    makeEntry("COULD", "CUD"),
    makeEntry("FOR", "FER"),
    makeEntry("FROM", "FM"),
    makeEntry("GOOD", "GD"),
    makeEntry("GOOD", "GUD"),
    makeEntry("GREAT", "GRT"),
    makeEntry("GROUND", "GND"),
    makeEntry("HAVE", "HV"),
    makeEntry("HEAR", "HR"),
    makeEntry("HERE", "HR"),
    makeEntry("HOPE", "HP"),
    makeEntry("HOPE", "HPE"),
    makeEntry("HOW", "HW"),
    makeEntry("MANY", "MNI"),
    makeEntry("NOW", "NW"),
    makeEntry("NUMBER", "NR"),
    makeEntry("PLEASE", "PLS"),
    makeEntry("PLEASE", "PSE"),
    makeEntry("POWER", "PWR"),
    makeEntry("SAID", "SED"),
    makeEntry("SAYS", "SEZ"),
    makeEntry("SHOULD", "SHD"),
    makeEntry("SOON", "SN"),
    makeEntry("SORRY", "SRI"),
    makeEntry("THANKS", "TKS"),
    makeEntry("THANKS", "TNX"),
    makeEntry("THAT", "TT"),
    makeEntry("THERE", "TRE"),
    makeEntry("VERY", "VY"),
    makeEntry("WILL", "WL"),
    makeEntry("WITH", "WID"),
    makeEntry("WOULD", "WUD"),
    makeEntry("YOU", "U"),
    makeEntry("YOUR", "UR"),
  ]);

export const CW_ABBREVIATION_CATALOG_ES: readonly CwAbbreviationEntry[] =
  Object.freeze([
    makeEntry("ADIÓS", "ADS"),
    makeEntry("AQUÍ", "HR"),
    makeEntry("ERES", "UR"),
    makeEntry("EXCELENTE", "FB"),
    makeEntry("GRACIAS", "GRS"),
    makeEntry("PARA", "P"),
    makeEntry("POR", "P"),
    makeEntry("POTENCIA", "PWR"),
    makeEntry("QUE", "Q"),
    makeEntry("SALUDOS", "SLDS"),
    makeEntry("TAMBIÉN", "TBN"),
    makeEntry("TU", "UR"),
    makeEntry("TÚ", "UR"),
    makeEntry("Y", "ES"),
  ]);

export const CW_ABBREVIATION_CATALOG_BY_LANGUAGE: Readonly<
  Record<string, readonly CwAbbreviationEntry[]>
> = Object.freeze({
  en: CW_ABBREVIATION_CATALOG,
  es: CW_ABBREVIATION_CATALOG_ES,
});

export const SUPPORTED_CW_ABBREVIATION_LANGUAGES: readonly string[] =
  Object.freeze(Object.keys(CW_ABBREVIATION_CATALOG_BY_LANGUAGE));

const CW_ABBREVIATION_ID_SET_BY_LANGUAGE: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  en: new Set(CW_ABBREVIATION_CATALOG.map((entry) => entry.id)),
  es: new Set(CW_ABBREVIATION_CATALOG_ES.map((entry) => entry.id)),
};

/**
 * Extracts the lowercase BCP-47 primary language subtag (e.g. "en-US" -> "en").
 */
export function normalizeAbbreviationLanguage(language: string): string {
  const trimmed = language.trim();
  if (!trimmed) {
    return "en";
  }
  const primary = trimmed.split(/[-_]/)[0];
  return (primary ?? "en").toLowerCase();
}

/**
 * Returns true if LongMorse ships a CW abbreviation table for `language`.
 */
export function hasCwAbbreviationCatalog(language: string): boolean {
  const key = normalizeAbbreviationLanguage(language);
  return Object.hasOwn(CW_ABBREVIATION_CATALOG_BY_LANGUAGE, key);
}

/**
 * Returns the CW abbreviation catalog for `language` (empty array if unsupported).
 */
export function getCwAbbreviationCatalog(
  language: string,
): readonly CwAbbreviationEntry[] {
  const key = normalizeAbbreviationLanguage(language);
  return CW_ABBREVIATION_CATALOG_BY_LANGUAGE[key] ?? [];
}

/**
 * Filters arbitrary saved IDs to known built-in pair IDs for `language`.
 */
export function normalizeDisabledAbbreviationIds(
  input: readonly unknown[],
  language = "en",
): string[] {
  const key = normalizeAbbreviationLanguage(language);
  const validIds = CW_ABBREVIATION_ID_SET_BY_LANGUAGE[key];
  if (!validIds) {
    return [];
  }
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item === "string" && validIds.has(item)) {
      seen.add(item);
    }
  }
  return Array.from(seen).sort();
}

export function defaultAbbreviationSettingsForLanguage(
  language: string,
): LanguageCwAbbreviationSettings {
  void language;
  return { enabled: false, disabledIds: [] };
}

/**
 * Looks up per-language CW abbreviation settings using the normalized primary
 * subtag, with fallback to legacy regional-tag entries.
 */
export function getAbbreviationSettingsForLanguage(
  byLanguage: Readonly<Record<string, LanguageCwAbbreviationSettings>>,
  language: string,
): LanguageCwAbbreviationSettings {
  const key = normalizeAbbreviationLanguage(language);
  if (Object.hasOwn(byLanguage, key)) {
    return byLanguage[key]!;
  }
  if (Object.hasOwn(byLanguage, language)) {
    return byLanguage[language]!;
  }
  for (const [k, v] of Object.entries(byLanguage)) {
    if (normalizeAbbreviationLanguage(k) === key) {
      return v;
    }
  }
  return defaultAbbreviationSettingsForLanguage(key);
}

/**
 * Returns a copy of `byLanguage` storing `next` under the normalized primary
 * subtag and pruning any redundant regional alias keys for that language.
 */
export function withAbbreviationSettingsForLanguage(
  byLanguage: Readonly<Record<string, LanguageCwAbbreviationSettings>>,
  language: string,
  next: LanguageCwAbbreviationSettings,
): Record<string, LanguageCwAbbreviationSettings> {
  const key = normalizeAbbreviationLanguage(language);
  const result: Record<string, LanguageCwAbbreviationSettings> = {};
  for (const [k, v] of Object.entries(byLanguage)) {
    if (normalizeAbbreviationLanguage(k) !== key) {
      result[k] = v;
    }
  }
  result[key] = next;
  return result;
}

/**
 * Resolves one active abbreviation per enabled source word for a session in `language`.
 */
export function resolveSessionAbbreviations(
  disabledIds: readonly string[],
  rng: () => number = Math.random,
  language = "en",
): ReadonlyMap<string, string> {
  const catalog = getCwAbbreviationCatalog(language);
  if (catalog.length === 0) {
    return new Map();
  }
  const disabledSet = new Set(disabledIds);
  const grouped = new Map<string, string[]>();

  for (const entry of catalog) {
    if (disabledSet.has(entry.id)) {
      continue;
    }
    const existing = grouped.get(entry.word);
    if (existing) {
      existing.push(entry.abbrev);
    } else {
      grouped.set(entry.word, [entry.abbrev]);
    }
  }

  const resolved = new Map<string, string>();
  for (const [word, options] of grouped) {
    if (options.length === 1) {
      const only = options[0];
      if (only !== undefined) {
        resolved.set(word, only);
      }
    } else if (options.length > 1) {
      const raw = rng();
      const clamped = Number.isFinite(raw)
        ? Math.min(0.999999999999, Math.max(0, raw))
        : 0;
      const idx = Math.min(
        options.length - 1,
        Math.floor(clamped * options.length),
      );
      const chosen = options[idx];
      if (chosen !== undefined) {
        resolved.set(word, chosen);
      }
    }
  }
  return resolved;
}

export function applySourceWordCase(
  sourceCore: string,
  abbrevUpper: string,
): string {
  const firstChar = abbrevUpper[0] ?? "";
  if (sourceCore.length === 1) {
    if (sourceCore === sourceCore.toUpperCase()) {
      return abbrevUpper.length > 1
        ? firstChar.toUpperCase() + abbrevUpper.slice(1).toLowerCase()
        : abbrevUpper;
    }
    return abbrevUpper.toLowerCase();
  }
  if (sourceCore === sourceCore.toUpperCase()) {
    return abbrevUpper;
  }
  const srcFirst = sourceCore[0] ?? "";
  if (
    sourceCore.length > 0 &&
    srcFirst === srcFirst.toUpperCase() &&
    sourceCore.slice(1) === sourceCore.slice(1).toLowerCase()
  ) {
    return firstChar.toUpperCase() + abbrevUpper.slice(1).toLowerCase();
  }
  return abbrevUpper.toLowerCase();
}

const WORD_CORE_PATTERN = /^([^\p{L}\p{N}]*)([\p{L}]+)([^\p{L}\p{N}]*)$/u;

export function transformWordTokenForAbbreviation(
  word: string,
  sessionMap: ReadonlyMap<string, string>,
  showInTranscript: boolean,
): TransformedWordToken {
  if (sessionMap.size === 0) {
    return { displayText: word, encodeText: word };
  }
  const match = WORD_CORE_PATTERN.exec(word);
  if (!match) {
    return { displayText: word, encodeText: word };
  }
  const prefix = match[1] ?? "";
  const core = match[2] ?? "";
  const suffix = match[3] ?? "";
  const abbrevUpper = sessionMap.get(core.toUpperCase());
  if (abbrevUpper === undefined) {
    return { displayText: word, encodeText: word };
  }
  const abbrevWord = prefix + applySourceWordCase(core, abbrevUpper) + suffix;
  return {
    displayText: showInTranscript ? abbrevWord : word,
    encodeText: abbrevWord,
  };
}
