import { transformWordTokenForAbbreviation } from "./abbreviations.js";
import { CORE_DOC_SCHEMA_VERSION } from "./constants.js";
import {
  INTER_WORD_GAP_DITS,
  type OmitPunctuationMode,
  type ParsedSeparatorSpec,
  encodeProsignElements,
  encodeTextToCharacters,
  normalizeMorseText,
  parseSeparatorSpec,
  stripOmittedPunctuation,
  validateParagraphSeparator,
  validatePoetryLineSeparator,
} from "./morse.js";
import { RawTokenInput, assignSentences } from "./sentences.js";
import {
  AnnotationAnchor,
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
  annotationAnchors?: AnnotationAnchor[];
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
  /**
   * Punctuation characters omitted from Morse keying while remaining visible
   * in the transcript. Applies only to `kind: "word"` tokens — does NOT apply
   * to `kind: "header"` or `kind: "separator"` tokens.
   */
  omitPunctuation?: readonly string[];
  /**
   * Optional per-mark omission mode overrides (`"delete"` or `"space"`).
   * Missing marks fall back to `DEFAULT_OMIT_PUNCTUATION_MODES`.
   */
  omitPunctuationModes?: Readonly<Record<string, OmitPunctuationMode>>;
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
 * Builds a silent word-separator transition prefix (7 dits plus any configured
 * extra word-space dits) so active-playback navigation pauses cleanly before
 * keying the destination token. Farnsworth `spaceDitSec` and
 * `additionalWordSpaceSec` are applied by `createSchedulerCursor`.
 */
export function buildWordSpaceTransitionPrefix(
  spacingParams?: Pick<TimingParams, "extraWordSpaceDits">,
): UnitTransitionPrefix {
  const extraWordSpaceDits = resolveExtraWordSpaceDits(spacingParams);
  return {
    leadingGapDits: INTER_WORD_GAP_DITS + extraWordSpaceDits,
    items: [],
  };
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
  const omittedPunctSet = new Set(options.omitPunctuation ?? []);
  const omittedPunctModes = options.omitPunctuationModes;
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
    annotationAnchors: AnnotationAnchor[] | undefined,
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
      // Punctuation omission applies only to `kind: "word"` tokens (never headers or separators).
      const encodeText = stripOmittedPunctuation(
        transformed.encodeText,
        omittedPunctSet,
        omittedPunctModes,
      );
      pushToken({
        kind: "word",
        text: transformed.displayText,
        encodeText,
        ...(annotationLabel ? { annotationLabel } : {}),
        ...(annotationAnchors ? { annotationAnchors } : {}),
        ...(headingLevel ? { headingLevel } : {}),
        blockId,
        trailingNewline: false,
        trailingPauseDits: 0,
        blockBoundaryAfter: false,
      });
      return;
    }

    // Punctuation omission applies only to `kind: "word"` tokens (never headers or separators).
    const encodeText = stripOmittedPunctuation(
      word,
      omittedPunctSet,
      omittedPunctModes,
    );
    pushToken({
      kind: "word",
      text: word,
      ...(encodeText !== word ? { encodeText } : {}),
      ...(annotationLabel ? { annotationLabel } : {}),
      ...(annotationAnchors ? { annotationAnchors } : {}),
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
    let pendingAnchors: AnnotationAnchor[] = [];
    const consumeAnchors = (): AnnotationAnchor[] | undefined => {
      if (pendingAnchors.length === 0) return undefined;
      const out = pendingAnchors;
      pendingAnchors = [];
      return out;
    };

    for (const run of runs) {
      if (run.kind === "text") {
        const normalized = normalizeMorseText(run.text);
        const words = splitWords(normalized.text);
        for (const word of words) {
          emitWord(
            word,
            headingLevel !== undefined,
            pendingAnnotationLabel,
            consumeAnchors(),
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
        const anchors = consumeAnchors();
        pushToken({
          kind: "word",
          text: run.display?.trim() || `<${upperProsign}>`,
          encodeText: `<${upperProsign}>`,
          allowProsigns: true,
          ...(pendingAnnotationLabel ? { annotationLabel: pendingAnnotationLabel } : {}),
          ...(anchors ? { annotationAnchors: anchors } : {}),
          ...(headingLevel ? { headingLevel } : {}),
          blockId,
          trailingNewline: false,
          trailingPauseDits: 0,
          blockBoundaryAfter: false,
        });
        pendingAnnotationLabel = undefined;
        continue;
      }

      // Preserve inline annotation anchors on compiled tokens even when visually hidden.
      pendingAnchors.push({
        annotationType: run.annotationType,
        label: run.label,
      });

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
          emitWord(
            word,
            true,
            pendingAnnotationLabel,
            consumeAnchors(),
            headingLevel,
            blockId,
          );
          pendingAnnotationLabel = undefined;
        }
      }
    }

    if (pendingAnnotationLabel) {
      const anchors = consumeAnchors();
      pushToken({
        kind: "word",
        text: "",
        encodeText: "",
        annotationLabel: pendingAnnotationLabel,
        ...(anchors ? { annotationAnchors: anchors } : {}),
        ...(headingLevel ? { headingLevel } : {}),
        blockId,
        trailingNewline: false,
        trailingPauseDits: 0,
        blockBoundaryAfter: false,
      });
    } else if (pendingAnchors.length > 0 && rawTokens.length > startLen) {
      const last = rawTokens[rawTokens.length - 1];
      if (last) {
        last.annotationAnchors = [
          ...(last.annotationAnchors ?? []),
          ...pendingAnchors,
        ];
      }
      pendingAnchors = [];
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
      const emitted = emitRuns(block.runs, block.blockId, block.level);
      if (emitted === 0) {
        continue;
      }
      const hasKeyed = rawTokens
        .slice(tokenIdxBefore)
        .some((t) => (t.encodeText ?? t.text).trim().length > 0);
      if (hasKeyed && tokenIdxBefore > 0) {
        const added = rawTokens.splice(tokenIdxBefore);
        applyParagraphSeparator(rawTokens, paragraphSpec);
        rawTokens.push(...added);
      }
      const last = rawTokens[rawTokens.length - 1];
      if (last) {
        last.blockBoundaryAfter = true;
        if (hasKeyed) {
          last.standaloneSentence = true;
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

  // Pre-encode tokens so empty-character omitted word tokens do not emit extra
  // word gaps or cause a preceding word to emit a trailing gap at the end of a unit.
  const preEncoded = rawTokens.map((raw) =>
    encodeTextToCharacters(
      raw.encodeText ?? raw.text,
      0,
      extraWordSpaceDits,
      raw.allowProsigns === true,
    ),
  );
  let lastNonEmptyIndex = -1;
  for (let i = rawTokens.length - 1; i >= 0; i--) {
    const raw = rawTokens[i];
    const enc = preEncoded[i];
    if (!raw || !enc) continue;
    if (enc.characters.length > 0 || raw.kind !== "word") {
      lastNonEmptyIndex = i;
      break;
    }
  }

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

    const isOmittedEmptyWord = raw.kind === "word" && characters.length === 0;
    const isFinalNonEmpty = lastNonEmptyIndex >= 0 && i >= lastNonEmptyIndex;
    const emitWordGap = !isFinalNonEmpty && !isOmittedEmptyWord;
    const wordGapDits = emitWordGap
      ? INTER_WORD_GAP_DITS + extraWordSpaceDits
      : 0;
    const trailingPauseDits =
      i === rawTokens.length - 1 ? 0 : raw.trailingPauseDits;
    const trailingGapDits = wordGapDits + trailingPauseDits;
    const nextStartDit = endDit + trailingGapDits;

    tokens.push({
      tokenIndex: i,
      sentenceIndex: tokenSentenceIndices[i] ?? 0,
      kind: raw.kind,
      text: raw.text,
      ...(raw.annotationLabel ? { annotationLabel: raw.annotationLabel } : {}),
      ...(raw.annotationAnchors
        ? { annotationAnchors: raw.annotationAnchors }
        : {}),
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
    cursorWordSpaces = endWordSpaces + (emitWordGap ? 1 : 0);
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

const STRUCTURAL_ANNOTATION_TYPES = new Set([
  "verse",
  "marker",
  "line",
  "section",
]);

function annotationAnchorKey(a: AnnotationAnchor): string {
  return `${a.annotationType}\u0000${a.label}`;
}

/**
 * Resolves the best matching tokenIndex inside `targetTimeline` for an inline
 * position `anchorTokenIndex` inside `sourceTimeline` by walking backward to find
 * the nearest prior structural location annotation (prioritizing `verse`, `marker`,
 * `line`, and `section` over secondary annotations), falling back to `0`.
 */
export function findAlignedTokenIndex(
  sourceTimeline: UnitTimeline,
  anchorTokenIndex: number,
  targetTimeline: UnitTimeline,
): number {
  if (
    sourceTimeline.tokens.length === 0 ||
    targetTimeline.tokens.length === 0
  ) {
    return 0;
  }

  const targetByAnchor = new Map<string, number>();
  for (const tok of targetTimeline.tokens) {
    if (!tok.annotationAnchors) continue;
    for (const anchor of tok.annotationAnchors) {
      const key = annotationAnchorKey(anchor);
      if (!targetByAnchor.has(key)) {
        targetByAnchor.set(key, tok.tokenIndex);
      }
    }
  }
  if (targetByAnchor.size === 0) {
    return 0;
  }

  const clampedStart = Math.max(
    0,
    Math.min(anchorTokenIndex, sourceTimeline.tokens.length - 1),
  );

  for (const structuralOnly of [true, false]) {
    for (let i = clampedStart; i >= 0; i--) {
      const anchors = sourceTimeline.tokens[i]?.annotationAnchors;
      if (!anchors || anchors.length === 0) continue;
      for (let k = anchors.length - 1; k >= 0; k--) {
        const anchor = anchors[k];
        if (!anchor) continue;
        if (
          structuralOnly &&
          !STRUCTURAL_ANNOTATION_TYPES.has(anchor.annotationType)
        ) {
          continue;
        }
        const match = targetByAnchor.get(annotationAnchorKey(anchor));
        if (match !== undefined) {
          return match;
        }
      }
    }
  }

  return 0;
}
