import type { CharacterElements, KeyedElement, TimingParams } from "./types.js";

export const DIT_UNITS = 1;
export const DAH_UNITS = 3;
export const INTRA_CHAR_GAP_DITS = 1;
export const INTER_CHAR_GAP_DITS = 3;
export const INTER_WORD_GAP_DITS = 7;
export const SILENT_PAUSE_UNIT_DITS = 7;
export const RAMP_CAP_DIT_RATIO = 0.25;

export const MORSE_TABLE: Readonly<Record<string, string>> = Object.freeze({
  A: ".-",
  B: "-...",
  C: "-.-.",
  D: "-..",
  E: ".",
  F: "..-.",
  G: "--.",
  H: "....",
  I: "..",
  J: ".---",
  K: "-.-",
  L: ".-..",
  M: "--",
  N: "-.",
  O: "---",
  P: ".--.",
  Q: "--.-",
  R: ".-.",
  S: "...",
  T: "-",
  U: "..-",
  V: "...-",
  W: ".--",
  X: "-..-",
  Y: "-.--",
  Z: "--..",
  Ñ: "--.--",
  "0": "-----",
  "1": ".----",
  "2": "..---",
  "3": "...--",
  "4": "....-",
  "5": ".....",
  "6": "-....",
  "7": "--...",
  "8": "---..",
  "9": "----.",
  ".": ".-.-.-",
  ",": "--..--",
  "?": "..--..",
  "'": ".----.",
  "!": "-.-.--",
  "/": "-..-.",
  "(": "-.--.",
  ")": "-.--.-",
  "&": ".-...",
  ":": "---...",
  ";": "-.-.-.",
  "=": "-...-",
  "+": ".-.-.",
  "-": "-....-",
  _: "..--.-",
  '"': ".-..-.",
  $: "...-..-",
  "@": ".--.-.",
});

export type SeparatorValidationErrorCode =
  | "empty"
  | "too-long"
  | "contains-space"
  | "unsupported-char";

export interface SeparatorValidation {
  valid: boolean;
  kind?: "empty" | "keyed" | "silent";
  error?: string;
  errorCode?: SeparatorValidationErrorCode;
  invalidChar?: string;
}

export type ParagraphSeparatorValidation = SeparatorValidation;

export interface ParsedSeparatorSpec {
  kind: "empty" | "keyed" | "silent";
  leadingPauseDits: number;
  trailingPauseDits: number;
  encodedSource: string;
  displayText: string;
}

export interface NormalizedTextResult {
  text: string;
  warnings: string[];
}

const MORSE_KEY_ALIAS_MAP: Readonly<Record<string, string>> = Object.freeze({
  Á: "A",
  À: "A",
  Â: "A",
  Ã: "A",
  Ä: "A",
  Å: "A",
  É: "E",
  È: "E",
  Ê: "E",
  Ë: "E",
  Í: "I",
  Ì: "I",
  Î: "I",
  Ï: "I",
  Ó: "O",
  Ò: "O",
  Ô: "O",
  Ö: "O",
  Õ: "O",
  Ú: "U",
  Ù: "U",
  Û: "U",
  Ü: "U",
  "\u00AB": '"',
  "\u00BB": '"',
  "\u2014": "-",
});

const PRESERVED_DISPLAY_CHARS = new Set([
  "á",
  "é",
  "í",
  "ó",
  "ú",
  "ü",
  "ñ",
  "Á",
  "É",
  "Í",
  "Ó",
  "Ú",
  "Ü",
  "Ñ",
  "\u00BF",
  "\u00A1",
  "\u00AB",
  "\u00BB",
  "\u2014",
]);

/**
 * Looks up the ITU/conventional Morse pattern for a single character using
 * uppercase normalization (plus vowel accent and quote/em-dash aliasing).
 */
export function lookupMorse(ch: string): string | undefined {
  if (ch.length === 0) {
    return undefined;
  }
  const upper = ch.toUpperCase();
  if (Object.hasOwn(MORSE_TABLE, upper)) {
    return MORSE_TABLE[upper];
  }
  const aliased = Object.hasOwn(MORSE_KEY_ALIAS_MAP, upper)
    ? MORSE_KEY_ALIAS_MAP[upper]
    : undefined;
  return aliased !== undefined ? MORSE_TABLE[aliased] : undefined;
}

/**
 * Computes the duration of one dit in seconds using PARIS 50-dit calibration.
 */
export function ditDurationSec(wpm: number): number {
  return 1.2 / wpm;
}

export interface ResolvedTiming {
  ditSec: number;
  spaceDitSec: number;
  additionalWordSpaceSec: number;
}

/**
 * Computes the Farnsworth spacing unit (in seconds per spacing dit) using the
 * ARRL PARIS formula: `(60 / effectiveWpm - 37.2 / charWpm) / 19` when
 * `effectiveWpm < charWpm`, or the character dit duration otherwise.
 */
export function farnsworthSpaceDitSec(
  charWpm: number,
  effectiveWpm?: number,
): number {
  const ditSec = ditDurationSec(charWpm);
  if (
    effectiveWpm === undefined ||
    !Number.isFinite(effectiveWpm) ||
    effectiveWpm <= 0 ||
    effectiveWpm >= charWpm
  ) {
    return ditSec;
  }
  return (60 / effectiveWpm - 37.2 / charWpm) / 19;
}

/**
 * Resolves either a `TimingParams` object or a raw `ditSec` scalar into exact
 * keyed dit duration, Farnsworth spacing unit duration, and extra word-gap seconds.
 */
export function resolveTiming(timing: TimingParams | number): ResolvedTiming {
  if (typeof timing === "number") {
    const safeDit = Number.isFinite(timing) && timing > 0 ? timing : 0;
    return {
      ditSec: safeDit,
      spaceDitSec: safeDit,
      additionalWordSpaceSec: 0,
    };
  }
  const safeCharWpm =
    Number.isFinite(timing.charWpm) && timing.charWpm > 0
      ? timing.charWpm
      : 20;
  const ditSec = ditDurationSec(safeCharWpm);
  const spaceDitSec = farnsworthSpaceDitSec(safeCharWpm, timing.effectiveWpm);
  const additionalWordSpaceSec =
    timing.additionalWordSpaceSec !== undefined &&
    Number.isFinite(timing.additionalWordSpaceSec) &&
    timing.additionalWordSpaceSec > 0
      ? timing.additionalWordSpaceSec
      : 0;
  return {
    ditSec,
    spaceDitSec,
    additionalWordSpaceSec,
  };
}

/**
 * Bounds a target edge ramp duration by the speed-dependent dit ceiling
 * (`ditSec * RAMP_CAP_DIT_RATIO`) and optional element duration.
 */
export function computeEffectiveRampSec(
  targetRampSec: number,
  charWpm: number,
  toneDurationSec?: number,
): number {
  if (!Number.isFinite(targetRampSec) || targetRampSec <= 0) {
    return 0;
  }
  const maxByDit = ditDurationSec(charWpm) * RAMP_CAP_DIT_RATIO;
  if (toneDurationSec !== undefined && Number.isFinite(toneDurationSec)) {
    return Math.min(targetRampSec, maxByDit, Math.max(0, toneDurationSec));
  }
  return Math.min(targetRampSec, maxByDit);
}

/**
 * Encodes one character into element offsets relative to `tokenStartDit`.
 * Returns `null` if the character is not present in `MORSE_TABLE`.
 */
export function encodeCharacterElements(
  ch: string,
  charStartDit: number,
  tokenStartDit: number,
): CharacterElements | null {
  const pattern = lookupMorse(ch);
  if (!pattern) {
    return null;
  }

  const elements: KeyedElement[] = [];
  let cursor = charStartDit;
  for (let i = 0; i < pattern.length; i++) {
    if (i > 0) {
      cursor += INTRA_CHAR_GAP_DITS;
    }
    const durationDit = pattern[i] === "-" ? DAH_UNITS : DIT_UNITS;
    elements.push({
      offsetDit: cursor - tokenStartDit,
      durationDit,
    });
    cursor += durationDit;
  }

  return {
    startDit: charStartDit,
    endDit: cursor,
    elements,
  };
}

/**
 * Encodes a word, keyed separator (supporting internal `~` 7-dit pauses), or
 * multi-word header into character elements.
 */
export function encodeTextToCharacters(
  text: string,
  tokenStartDit: number,
  extraWordSpaceDits = 0,
): { characters: CharacterElements[]; endDit: number } {
  const characters: CharacterElements[] = [];
  let cursor = tokenStartDit;
  let pendingGapDits = 0;
  let pendingTildeCount = 0;
  let pendingWordSpace = false;

  for (const ch of text) {
    if (ch === "~") {
      if (characters.length > 0) {
        pendingWordSpace = false;
        pendingTildeCount += 1;
        pendingGapDits = pendingTildeCount * SILENT_PAUSE_UNIT_DITS;
      }
      continue;
    }

    if (ch === " ") {
      if (characters.length > 0) {
        pendingTildeCount = 0;
        pendingWordSpace = true;
        pendingGapDits = INTER_WORD_GAP_DITS + extraWordSpaceDits;
      }
      continue;
    }

    if (lookupMorse(ch) === undefined) {
      continue;
    }

    const charStartDit = cursor + pendingGapDits;
    const encoded = encodeCharacterElements(ch, charStartDit, tokenStartDit);
    if (!encoded) {
      continue;
    }
    if (pendingWordSpace) {
      encoded.precededByWordSpace = true;
    }

    characters.push(encoded);
    cursor = encoded.endDit;
    pendingTildeCount = 0;
    pendingWordSpace = false;
    pendingGapDits = INTER_CHAR_GAP_DITS;
  }

  return {
    characters,
    endDit: cursor,
  };
}

function validateSeparator(
  value: string,
  allowEmpty: boolean,
  label: string,
): SeparatorValidation {
  if (value.length === 0) {
    return allowEmpty
      ? { valid: true, kind: "empty" }
      : {
          valid: false,
          error: `${label} must be 1 to 8 characters.`,
          errorCode: "empty",
        };
  }

  if (value.length > 8) {
    return {
      valid: false,
      error: `${label} must be ${allowEmpty ? "0" : "1"} to 8 characters.`,
      errorCode: "too-long",
    };
  }

  let keyedCount = 0;
  for (const ch of value) {
    if (ch === " ") {
      return {
        valid: false,
        error: `${label} cannot contain spaces.`,
        errorCode: "contains-space",
      };
    }
    if (ch === "~") {
      continue;
    }
    if (lookupMorse(ch) === undefined) {
      return {
        valid: false,
        error: `Unsupported Morse character '${ch}' in ${label.toLowerCase()}.`,
        errorCode: "unsupported-char",
        invalidChar: ch,
      };
    }
    keyedCount += 1;
  }

  return {
    valid: true,
    kind: keyedCount > 0 ? "keyed" : "silent",
  };
}

export function validateParagraphSeparator(
  value: string,
): SeparatorValidation {
  return validateSeparator(value, false, "Paragraph separator");
}

export function validatePoetryLineSeparator(
  value: string,
): SeparatorValidation {
  return validateSeparator(value, true, "Poetry line separator");
}

/**
 * Splits a validated separator string into leading/trailing `~` pause dits,
 * the core keyed source (preserving internal `~` gaps), and transcript display text.
 */
export function parseSeparatorSpec(value: string): ParsedSeparatorSpec {
  if (value.length === 0) {
    return {
      kind: "empty",
      leadingPauseDits: 0,
      trailingPauseDits: 0,
      encodedSource: "",
      displayText: "",
    };
  }

  let leadingTildes = 0;
  while (leadingTildes < value.length && value[leadingTildes] === "~") {
    leadingTildes += 1;
  }

  if (leadingTildes === value.length) {
    return {
      kind: "silent",
      leadingPauseDits: value.length * SILENT_PAUSE_UNIT_DITS,
      trailingPauseDits: 0,
      encodedSource: "",
      displayText: "",
    };
  }

  let trailingTildes = 0;
  while (
    trailingTildes < value.length - leadingTildes &&
    value[value.length - 1 - trailingTildes] === "~"
  ) {
    trailingTildes += 1;
  }

  const core = value.slice(leadingTildes, value.length - trailingTildes);
  return {
    kind: "keyed",
    leadingPauseDits: leadingTildes * SILENT_PAUSE_UNIT_DITS,
    trailingPauseDits: trailingTildes * SILENT_PAUSE_UNIT_DITS,
    encodedSource: core,
    displayText: core.replace(/~+/g, " "),
  };
}

/**
 * Normalizes raw input text into supported Morse-encodable text while preserving
 * ASCII letter case and emitting warnings for stripped unknown characters.
 */
export function normalizeMorseText(raw: string): NormalizedTextResult {
  const nfc = raw.normalize("NFC");

  const step2 = nfc
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u2014/g, " \u2014 ")
    .replace(/[\u2013\u2212\u2015]/g, " - ")
    .replace(/\u2026/g, "...")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .replace(/Æ/g, "Ae")
    .replace(/Œ/g, "Oe")
    .replace(/[[\]]/g, "");

  const step3 = step2.replace(/[\s\u00A0\u2000-\u200B\uFEFF]+/g, " ");

  let filtered = "";
  const strippedChars: string[] = [];
  const seenStripped = new Set<string>();

  for (const ch of step3) {
    if (ch === " ") {
      filtered += ch;
      continue;
    }
    if (PRESERVED_DISPLAY_CHARS.has(ch) || lookupMorse(ch) !== undefined) {
      filtered += ch;
      continue;
    }
    const folded = ch.normalize("NFD").replace(/\p{Mn}/gu, "");
    if (
      folded.length > 0 &&
      Array.from(folded).every((c) => Object.hasOwn(MORSE_TABLE, c.toUpperCase()))
    ) {
      filtered += folded;
      continue;
    }
    if (!seenStripped.has(ch)) {
      seenStripped.add(ch);
      strippedChars.push(ch);
    }
  }

  const warnings: string[] = [];
  if (strippedChars.length > 0) {
    warnings.push(
      `Removed unsupported character(s): ${strippedChars.join(" ")}`,
    );
  }

  const text = filtered.replace(/ +/g, " ").trim();
  return { text, warnings };
}
