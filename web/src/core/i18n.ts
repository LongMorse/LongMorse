import { EN_LOCALE } from "./locales/en.js";
import { ES_LOCALE } from "./locales/es.js";
import type { SeparatorValidation } from "./morse.js";
import type { LocalizedLabel, UiLocaleCode } from "./types.js";

export interface AppErrorMessages {
  readonly schemaTooNew: string;
  readonly parseError: string;
  readonly unsupportedScript: string;
  readonly authRequired: string;
  readonly rateLimited: string;
  readonly upstreamWithStatus: (status: number) => string;
  readonly upstreamGeneric: string;
  readonly networkError: string;
  readonly aborted: string;
  readonly unexpectedError: string;
  readonly noFileImporter: string;
  readonly unsupportedFileExt: (ext: string) => string;
}

export interface AppLocale {
  readonly langCode: UiLocaleCode;
  readonly defaultThreadName: string;
  readonly threadPrefix: string;
  readonly staticText: Readonly<Record<string, string>>;
  readonly staticAriaLabels: Readonly<Record<string, string>>;
  readonly staticPlaceholders: Readonly<Record<string, string>>;
  readonly player: {
    readonly playAriaLabel: string;
    readonly pauseAriaLabel: string;
    readonly playUnavailableAriaLabel: string;
    readonly unitStartUnavailableNoDocAriaLabel: string;
    readonly unitStartUnavailableAtStartAriaLabel: string;
    readonly prevSentenceUnavailableNoDocAriaLabel: string;
    readonly prevSentenceUnavailableAtStartAriaLabel: string;
    readonly nextSentenceUnavailableNoDocAriaLabel: string;
    readonly nextSentenceUnavailableAtEndAriaLabel: string;
    readonly prevUnitUnavailableAriaLabel: string;
    readonly nextUnitUnavailableAriaLabel: string;
    readonly locationUnavailableAriaLabel: string;
    readonly threadsUnavailableAriaLabel: string;
    readonly formatSentenceProgress: (current: number, total: number) => string;
    readonly mutedLabel: string;
    readonly undoUnitStartDefault: string;
    readonly wakeLockDeniedDefault: string;
    readonly wakeLockDeniedWithDetail: (detail: string) => string;
    readonly wakeLockUnsupported: string;
    readonly noActiveUnit: string;
  };
  readonly settings: {
    readonly configureAbbrevLabel: (enabled: number, total: number) => string;
    readonly configureAbbrevUnavailableAriaLabel: string;
    readonly selectAllUnavailableAriaLabel: string;
    readonly selectNoneUnavailableAriaLabel: string;
    readonly abbrevLanguageName: (langCode: string) => string;
    readonly abbrevModalTitle: (langName: string) => string;
    readonly toneRampCap: (effectiveMs: string, wpm: number) => string;
    readonly effectiveWpmCapped: (wpm: number) => string;
    readonly effectiveWpmMatches: (wpm: number) => string;
    readonly paragraphSepName: string;
    readonly poetrySepName: string;
    readonly separatorEmpty: (fieldName: string) => string;
    readonly separatorTooLong: (fieldName: string, allowEmpty: boolean) => string;
    readonly separatorContainsSpace: (fieldName: string) => string;
    readonly separatorUnsupportedChar: (fieldName: string, ch: string) => string;
    readonly separatorUnclosedProsign: (fieldName: string) => string;
    readonly separatorUnexpectedCloseProsign: (fieldName: string) => string;
    readonly separatorProsignLength: (fieldName: string) => string;
    readonly separatorProsignInvalidChar: (fieldName: string, ch: string) => string;
    readonly separatorInvalidFallback: (allowEmpty: boolean) => string;
    readonly confirmClearRemote: string;
    readonly confirmClearLocal: string;
    readonly confirmResetAll: string;
  };
  readonly threads: {
    readonly currentWorkHeading: (workTitle: string) => string;
    readonly otherWorksHeading: string;
    readonly offlineConflictBanner: (count: number) => string;
    readonly downloadWorkAction: (workTitle: string) => string;
    readonly sourceUnavailable: string;
    readonly localBadge: string;
    readonly useThisPositionAction: string;
    readonly saveSeparateAction: string;
    readonly renameButton: string;
    readonly deleteButton: string;
    readonly saveButton: string;
    readonly cancelButton: string;
    readonly renameInputAriaLabel: (name: string) => string;
    readonly confirmDelete: (name: string) => string;
    readonly newThreadUnavailableAriaLabel: string;
    readonly newThreadQuotaReachedAriaLabel: (max: number) => string;
    readonly notSyncedBadge: string;
    readonly quotaExceededReason: string;
    readonly quotaStatus: (count: number, max: number) => string;
    readonly quotaReachedStatus: (count: number, max: number) => string;
  };
  readonly errors: AppErrorMessages;
}

const LOCALES_BY_UI_CODE: Readonly<Record<UiLocaleCode, AppLocale>> = {
  en: EN_LOCALE,
  es: ES_LOCALE,
};

/**
 * Normalizes a BCP-47 tag to its lowercase primary subtag (e.g. "es-419" -> "es").
 */
export function normalizePrimaryLanguage(tag = ""): string {
  const trimmed = tag.trim();
  if (!trimmed) {
    return "en";
  }
  const primary = trimmed.split(/[-_]/)[0];
  return (primary ?? "en").toLowerCase();
}

/**
 * Resolves a BCP-47 language tag to a supported UI locale ("en" or "es"),
 * gracefully falling back to "en" for unsupported languages.
 */
export function resolveUiLocale(language = ""): UiLocaleCode {
  return normalizePrimaryLanguage(language) === "es" ? "es" : "en";
}

export function detectDefaultLanguage(navigatorLanguage = ""): string {
  const trimmed = navigatorLanguage.trim();
  return trimmed || "en";
}

export function getLocale(language: string): AppLocale {
  return LOCALES_BY_UI_CODE[resolveUiLocale(language)];
}

/**
 * Normalizes a LocalizedLabel (plain string or BCP-47 map) against `language`,
 * checking exact tag, primary subtag, "en", then any first entry.
 */
export function resolveLocalizedLabel(
  label: LocalizedLabel,
  language = "en",
): string {
  if (typeof label === "string") {
    return label;
  }
  const trimmed = language.trim();
  if (trimmed) {
    const exact = label[trimmed] ?? label[trimmed.toLowerCase()];
    if (exact !== undefined) {
      return exact;
    }
    const primary = normalizePrimaryLanguage(trimmed);
    const byPrimary = label[primary];
    if (byPrimary !== undefined) {
      return byPrimary;
    }
  }
  if (label.en !== undefined) {
    return label.en;
  }
  const first = Object.values(label)[0];
  return first ?? "";
}

export function formatSeparatorValidationError(
  validation: SeparatorValidation,
  locale: AppLocale,
  kind: "paragraph" | "poetry",
): string {
  const allowEmpty = kind === "poetry";
  const fieldName =
    kind === "paragraph"
      ? locale.settings.paragraphSepName
      : locale.settings.poetrySepName;

  switch (validation.errorCode) {
    case "empty":
      return locale.settings.separatorEmpty(fieldName);
    case "too-long":
      return locale.settings.separatorTooLong(fieldName, allowEmpty);
    case "contains-space":
      return locale.settings.separatorContainsSpace(fieldName);
    case "unsupported-char":
      return locale.settings.separatorUnsupportedChar(
        fieldName,
        validation.invalidChar ?? "",
      );
    case "unclosed-prosign":
      return locale.settings.separatorUnclosedProsign(fieldName);
    case "unexpected-close-prosign":
      return locale.settings.separatorUnexpectedCloseProsign(fieldName);
    case "prosign-length":
      return locale.settings.separatorProsignLength(fieldName);
    case "prosign-invalid-char":
      return locale.settings.separatorProsignInvalidChar(
        fieldName,
        validation.invalidChar ?? "",
      );
    default:
      return (
        validation.error ??
        locale.settings.separatorInvalidFallback(allowEmpty)
      );
  }
}

/**
 * Formats a composite `primary — secondary` label, omitting `secondary` when
 * blank or case-insensitively equal to `primary`.
 */
export function formatCompositeTitle(
  primary: string,
  secondary?: string | null,
): string {
  const p = primary.trim();
  const s = secondary?.trim() ?? "";
  if (!p) return s;
  if (!s || p.toLowerCase() === s.toLowerCase()) {
    return p;
  }
  return `${p} — ${s}`;
}
