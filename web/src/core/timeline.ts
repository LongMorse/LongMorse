import { transformWordTokenForAbbreviation } from "./abbreviations.js";
import { CORE_DOC_SCHEMA_VERSION } from "./constants.js";
import {
  INTER_WORD_GAP_DITS,
  type ParsedSeparatorSpec,
  encodeProsignElements,
  encodeTextToCharacters,
  normalizeMorseText,
  parseSeparatorSpec,
  validateParagraphSeparator,
  validatePoetryLineSeparator,
} from "./morse.js";
import { RawTokenInput, assignSentences } from "./sentences.js";
import {
  DocumentRun,
  LongMorseDocument,
  PresentationRule,
  TimelineToken,
  TimingParams,
  UnitTimeline,
  UnitTransitionPrefix,
  createAppError,
} from "./types.js";

interface PendingRawToken {
  kind: "header" | "word" | "separator";
  text: string;
  encodeText?: string;
  allowProsigns?: boolean;
  annotationLabel?: string;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  blockId?: string;
  dividerBefore?: boolean;
  standaloneSentence?: boolean;
  trailingNewline: boolean;
  trailingPauseDits: number;
  blockBoundaryAfter: boolean;
}

export interface CompileAbbreviationOptions {
  enabled: boolean;
  showInTranscript: boolean;
  sessionMap: ReadonlyMap<string, string>;
}

export interface PresentationSettingState {
  rule: PresentationRule;
  enabled: boolean;
}

export interface CompileUnitTimelineOptions {
  paragraphSeparator?: string;
  poetryLineSeparator?: string;
  spacingParams?: Pick<TimingParams, "extraWordSpaceDits">;
  abbreviationOptions?: CompileAbbreviationOptions;
  presentationStates?: Readonly<Record<string, PresentationSettingState>>;
}

function splitWords(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split(/\s+/);
}

function resolveExtraWordSpaceDits(
  spacingParams?: Pick<TimingParams, "extraWordSpaceDits">,
): number {
  const rawExtra = spacingParams?.extraWordSpaceDits ?? 0;
  return Number.isFinite(rawExtra) && rawExtra > 0 ? Math.trunc(rawExtra) : 0;
}

function resolveParagraphSeparator(
  paragraphSeparator: string,
): ParsedSeparatorSpec {
  const validation = validateParagraphSeparator(paragraphSeparator);
  return validation.valid
    ? parseSeparatorSpec(paragraphSeparator)
    : parseSeparatorSpec("==");
}

function resolvePoetryLineSeparator(
  poetryLineSeparator: string,
): ParsedSeparatorSpec {
  const validation = validatePoetryLineSeparator(poetryLineSeparator);
  return validation.valid
    ? parseSeparatorSpec(poetryLineSeparator)
    : parseSeparatorSpec("<AA>");
}

function applyParagraphSeparator(
  rawTokens: PendingRawToken[],
  spec: ParsedSeparatorSpec,
): void {
  if (rawTokens.length === 0) {
    return;
  }
  const prev = rawTokens[rawTokens.length - 1];
  if (!prev) {
    return;
  }
  if (spec.kind === "silent") {
    prev.trailingNewline = true;
    prev.trailingPauseDits += spec.leadingPauseDits;
    prev.blockBoundaryAfter = true;
    return;
  }
  if (spec.kind === "keyed") {
    prev.trailingPauseDits += spec.leadingPauseDits;
    rawTokens.push({
      kind: "separator",
      text: spec.displayText,
      encodeText: spec.encodedSource,
      allowProsigns: true,
      trailingNewline: true,
      trailingPauseDits: spec.trailingPauseDits,
      blockBoundaryAfter: true,
    });
  }
}

function applyPoetryLineSeparator(
  rawTokens: PendingRawToken[],
  spec: ParsedSeparatorSpec,
): void {
  if (spec.kind === "empty" || rawTokens.length === 0) {
    return;
  }
  const prev = rawTokens[rawTokens.length - 1];
  if (!prev) {
    return;
  }
  if (spec.kind === "silent") {
    prev.trailingNewline = true;
    prev.trailingPauseDits += spec.leadingPauseDits;
    return;
  }
  prev.trailingPauseDits += spec.leadingPauseDits;
  rawTokens.push({
    kind: "separator",
    text: spec.displayText,
    encodeText: spec.encodedSource,
    allowProsigns: true,
    trailingNewline: true,
    trailingPauseDits: spec.trailingPauseDits,
    blockBoundaryAfter: false,
  });
}

/**
 * Builds the audio-only transition prefix played between units on continuous
 * auto-advance (two keyed separators, or two silent pause multipliers).
 */
export function buildUnitTransitionPrefix(
  paragraphSeparator: string,
  spacingParams?: Pick<TimingParams, "extraWordSpaceDits">,
): UnitTransitionPrefix {
  const extraWordSpaceDits = resolveExtraWordSpaceDits(spacingParams);
  const wordGapDits = INTER_WORD_GAP_DITS + extraWordSpaceDits;
  const spec = resolveParagraphSeparator(paragraphSeparator);

  if (spec.kind === "silent") {
    return {
      leadingGapDits: wordGapDits + 2 * spec.leadingPauseDits,
      items: [],
    };
  }

  const { characters } = encodeTextToCharacters(
    spec.encodedSource,
    0,
    extraWordSpaceDits,
    true,
  );
  return {
    leadingGapDits: wordGapDits + spec.leadingPauseDits,
    items: [
      {
        characters,
        trailingGapDits:
          wordGapDits + spec.trailingPauseDits + spec.leadingPauseDits,
      },
      {
        characters,
        trailingGapDits: wordGapDits + spec.trailingPauseDits,
      },
    ],
  };
}

/**
 * Compiles a `LongMorseDocument` v1 into an immutable, WPM-independent `UnitTimeline`.
 */
export function compileUnitTimeline(
  doc: LongMorseDocument,
  options: CompileUnitTimelineOptions = {},
): UnitTimeline {
  if (doc.schemaVersion > CORE_DOC_SCHEMA_VERSION) {
    throw createAppError(
      "PARSE_ERROR",
      `Unsupported LongMorseDocument schemaVersion ${doc.schemaVersion} (core supports v${CORE_DOC_SCHEMA_VERSION}).`,
    );
  }

  const extraWordSpaceDits = resolveExtraWordSpaceDits(options.spacingParams);
  const paragraphSpec = resolveParagraphSeparator(
    options.paragraphSeparator ?? "==",
  );
  const poetryLineSpec = resolvePoetryLineSeparator(
    options.poetryLineSeparator ?? "<AA>",
  );
  const abbreviationOptions = options.abbreviationOptions;
  const presentationStates = options.presentationStates ?? {};

  const rawTokens: PendingRawToken[] = [];
  let pendingDividerBefore = false;

  const pushToken = (token: PendingRawToken): void => {
    if (pendingDividerBefore) {
      token.dividerBefore = true;
      pendingDividerBefore = false;
    }
    rawTokens.push(token);
  };

  const announce = doc.header?.announceInMorse?.trim() ?? "";
  if (announce.length > 0) {
    const normalized = normalizeMorseText(announce);
    if (normalized.text.length > 0) {
      pushToken({
        kind: "header",
        text: normalized.text,
        trailingNewline: false,
        trailingPauseDits: 0,
        blockBoundaryAfter: false,
      });
    }
  }

  const emitWord = (
    word: string,
    bypassAbbreviations: boolean,
    annotationLabel: string | undefined,
    headingLevel: 1 | 2 | 3 | 4 | 5 | 6 | undefined,
    blockId: string,
  ): void => {
    if (
      !bypassAbbreviations &&
      abbreviationOptions?.enabled &&
      abbreviationOptions.sessionMap.size > 0
    ) {
      const transformed = transformWordTokenForAbbreviation(
        word,
        abbreviationOptions.sessionMap,
        abbreviationOptions.showInTranscript,
      );
      pushToken({
        kind: "word",
        text: transformed.displayText,
        encodeText: transformed.encodeText,
        ...(annotationLabel ? { annotationLabel } : {}),
        ...(headingLevel ? { headingLevel } : {}),
        blockId,
        trailingNewline: false,
        trailingPauseDits: 0,
        blockBoundaryAfter: false,
      });
      return;
    }

    pushToken({
      kind: "word",
      text: word,
      ...(annotationLabel ? { annotationLabel } : {}),
      ...(headingLevel ? { headingLevel } : {}),
      blockId,
      trailingNewline: false,
      trailingPauseDits: 0,
      blockBoundaryAfter: false,
    });
  };

  const emitRuns = (
    runs: readonly DocumentRun[],
    blockId: string,
    headingLevel?: 1 | 2 | 3 | 4 | 5 | 6,
  ): number => {
    const startLen = rawTokens.length;
    let pendingAnnotationLabel: string | undefined;

    for (const run of runs) {
      if (run.kind === "text") {
        const normalized = normalizeMorseText(run.text);
        const words = splitWords(normalized.text);
        for (const word of words) {
          emitWord(
            word,
            headingLevel !== undefined,
            pendingAnnotationLabel,
            headingLevel,
            blockId,
          );
          pendingAnnotationLabel = undefined;
        }
        continue;
      }

      if (run.kind === "prosign") {
        const prosign = run.prosign.trim();
        if (encodeProsignElements(prosign, 0, 0) === null) {
          continue;
        }
        const upperProsign = prosign.toUpperCase();
        pushToken({
          kind: "word",
          text: run.display?.trim() || `<${upperProsign}>`,
          encodeText: `<${upperProsign}>`,
          allowProsigns: true,
          ...(pendingAnnotationLabel ? { annotationLabel: pendingAnnotationLabel } : {}),
          ...(headingLevel ? { headingLevel } : {}),
          blockId,
          trailingNewline: false,
          trailingPauseDits: 0,
          blockBoundaryAfter: false,
        });
        pendingAnnotationLabel = undefined;
        continue;
      }

      const pres = presentationStates[run.annotationType];
      if (pres && !pres.enabled && pres.rule.whenFalse === "hide") {
        continue;
      }
      const effectivePlayability =
        pres && !pres.enabled && pres.rule.whenFalse === "mute"
          ? "visual-only"
          : run.playability;

      if (effectivePlayability === "visual-only") {
        pendingAnnotationLabel = pendingAnnotationLabel
          ? `${pendingAnnotationLabel} ${run.label}`
          : run.label;
      } else {
        const normalized = normalizeMorseText(run.label);
        const words = splitWords(normalized.text);
        for (const word of words) {
          emitWord(word, true, pendingAnnotationLabel, headingLevel, blockId);
          pendingAnnotationLabel = undefined;
        }
      }
    }

    if (pendingAnnotationLabel) {
      pushToken({
        kind: "word",
        text: "",
        encodeText: "",
        annotationLabel: pendingAnnotationLabel,
        ...(headingLevel ? { headingLevel } : {}),
        blockId,
        trailingNewline: false,
        trailingPauseDits: 0,
        blockBoundaryAfter: false,
      });
    }

    return rawTokens.length - startLen;
  };

  for (const block of doc.blocks) {
    if (block.kind === "divider") {
      if (rawTokens.length > 0 && !pendingDividerBefore) {
        pendingDividerBefore = true;
      }
      continue;
    }

    if (block.kind === "prose") {
      const tokenIdxBefore = rawTokens.length;
      if (rawTokens.length > 0) {
        applyParagraphSeparator(rawTokens, paragraphSpec);
      }
      const emitted = emitRuns(block.runs, block.blockId);
      if (emitted === 0) {
        rawTokens.length = tokenIdxBefore;
      }
      continue;
    }

    if (block.kind === "heading") {
      const tokenIdxBefore = rawTokens.length;
      if (rawTokens.length > 0) {
        applyParagraphSeparator(rawTokens, paragraphSpec);
      }
      const emitted = emitRuns(block.runs, block.blockId, block.level);
      if (emitted === 0) {
        rawTokens.length = tokenIdxBefore;
      } else {
        const last = rawTokens[rawTokens.length - 1];
        if (last) {
          last.standaloneSentence = true;
          last.blockBoundaryAfter = true;
        }
      }
      continue;
    }

    // Poetry block: each non-empty line separated by poetryLineSpec.
    const nonEmptyLines: DocumentRun[][] = [];
    for (const line of block.lines) {
      if (
        line.some((r) =>
          r.kind === "text"
            ? r.text.trim() !== ""
            : r.kind === "prosign"
              ? r.prosign.trim() !== ""
              : r.label.trim() !== "",
        )
      ) {
        nonEmptyLines.push(line);
      }
    }
    if (nonEmptyLines.length === 0) {
      continue;
    }
    const tokenIdxBefore = rawTokens.length;
    if (rawTokens.length > 0) {
      applyParagraphSeparator(rawTokens, paragraphSpec);
    }
    let totalEmitted = 0;
    for (let li = 0; li < nonEmptyLines.length; li++) {
      const lineRuns = nonEmptyLines[li];
      if (!lineRuns) {
        continue;
      }
      if (totalEmitted > 0) {
        applyPoetryLineSeparator(rawTokens, poetryLineSpec);
      }
      totalEmitted += emitRuns(lineRuns, block.blockId);
    }
    if (totalEmitted === 0) {
      rawTokens.length = tokenIdxBefore;
    }
  }

  const sentenceInputs: RawTokenInput[] = rawTokens.map((t) => ({
    kind: t.kind,
    text: t.text,
    blockBoundaryAfter: t.blockBoundaryAfter,
    standaloneSentence: t.standaloneSentence,
  }));
  const { tokenSentenceIndices, sentences } = assignSentences(sentenceInputs);

  let cursorDit = 0;
  let cursorKeyedDits = 0;
  let cursorSpaceDits = 0;
  let cursorWordSpaces = 0;
  const tokens: TimelineToken[] = [];
  const wordTokenIndices: number[] = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const raw = rawTokens[i];
    if (!raw) {
      continue;
    }
    const startDit = cursorDit;
    const startKeyedDits = cursorKeyedDits;
    const startSpaceDits = cursorSpaceDits;
    const startWordSpaces = cursorWordSpaces;
    const { characters, endDit } = encodeTextToCharacters(
      raw.encodeText ?? raw.text,
      startDit,
      extraWordSpaceDits,
      raw.allowProsigns === true,
    );

    let tokenKeyedDits = 0;
    let tokenSpaceDits = 0;
    let tokenWordSpaces = 0;
    for (let c = 0; c < characters.length; c++) {
      const ch = characters[c];
      if (!ch) {
        continue;
      }
      tokenKeyedDits += ch.endDit - ch.startDit;
      if (c > 0) {
        const prevCh = characters[c - 1];
        if (prevCh) {
          tokenSpaceDits += ch.startDit - prevCh.endDit;
        }
        if (ch.precededByWordSpace) {
          tokenWordSpaces += 1;
        }
      }
    }

    const endKeyedDits = startKeyedDits + tokenKeyedDits;
    const endSpaceDits = startSpaceDits + tokenSpaceDits;
    const endWordSpaces = startWordSpaces + tokenWordSpaces;

    const isFinalToken = i === rawTokens.length - 1;
    const trailingGapDits = isFinalToken
      ? 0
      : INTER_WORD_GAP_DITS + extraWordSpaceDits + raw.trailingPauseDits;
    const nextStartDit = endDit + trailingGapDits;

    tokens.push({
      tokenIndex: i,
      sentenceIndex: tokenSentenceIndices[i] ?? 0,
      kind: raw.kind,
      text: raw.text,
      ...(raw.annotationLabel ? { annotationLabel: raw.annotationLabel } : {}),
      ...(raw.headingLevel ? { headingLevel: raw.headingLevel } : {}),
      ...(raw.blockId ? { blockId: raw.blockId } : {}),
      ...(raw.dividerBefore ? { dividerBefore: true } : {}),
      trailingNewline: raw.trailingNewline,
      startDit,
      endDit,
      nextStartDit,
      startKeyedDits,
      startSpaceDits,
      startWordSpaces,
      endKeyedDits,
      endSpaceDits,
      endWordSpaces,
      characters,
    });

    if (raw.kind === "header" || raw.kind === "word") {
      wordTokenIndices.push(i);
    }

    cursorDit = nextStartDit;
    cursorKeyedDits = endKeyedDits;
    cursorSpaceDits = endSpaceDits + trailingGapDits;
    cursorWordSpaces = endWordSpaces + (isFinalToken ? 0 : 1);
  }

  const lastToken = tokens[tokens.length - 1];
  return {
    tokens,
    wordTokenIndices,
    sentences,
    totalDits: lastToken ? lastToken.endDit : 0,
    totalKeyedDits: lastToken ? lastToken.endKeyedDits : 0,
    totalSpaceDits: lastToken ? lastToken.endSpaceDits : 0,
    totalWordSpaces: lastToken ? lastToken.endWordSpaces : 0,
  };
}
