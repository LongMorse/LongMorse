import type { SentenceSpan } from "./types.js";

export interface RawTokenInput {
  kind: "header" | "word" | "separator";
  text: string;
  blockBoundaryAfter?: boolean;
  standaloneSentence?: boolean;
}

/**
 * Returns true if `wordText` ends a sentence: final non-closing character
 * (after stripping trailing `"`, `'`, `)`, guillemet) is `.`, `?`, or `!`,
 * except tokens ending in `...` do not terminate unless followed by `?` or `!`.
 */
export function isSentenceTerminator(wordText: string): boolean {
  let end = wordText.length;
  while (
    end > 0 &&
    (wordText[end - 1] === '"' ||
      wordText[end - 1] === "'" ||
      wordText[end - 1] === ")" ||
      wordText[end - 1] === "\u00BB")
  ) {
    end -= 1;
  }

  if (end === 0) {
    return false;
  }

  const core = wordText.slice(0, end);
  if (core.endsWith("...")) {
    return false;
  }

  const lastChar = core[core.length - 1];
  return lastChar === "." || lastChar === "?" || lastChar === "!";
}

/**
 * Assigns 0-based sentence indices and builds inclusive `SentenceSpan` records
 * over header, word, and keyed separator tokens.
 */
export function assignSentences(tokens: readonly RawTokenInput[]): {
  tokenSentenceIndices: number[];
  sentences: SentenceSpan[];
} {
  if (tokens.length === 0) {
    return {
      tokenSentenceIndices: [],
      sentences: [],
    };
  }

  const tokenSentenceIndices: number[] = [];
  const sentences: SentenceSpan[] = [];
  let currentSentenceIndex = -1;
  let pendingBreak = true;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    if (token.kind === "separator") {
      if (currentSentenceIndex < 0) {
        currentSentenceIndex = 0;
        sentences.push({
          sentenceIndex: 0,
          startTokenIndex: i,
          endTokenIndex: i,
        });
        pendingBreak = false;
      } else {
        const lastSentence = sentences[sentences.length - 1];
        if (lastSentence) {
          lastSentence.endTokenIndex = i;
        }
      }
      tokenSentenceIndices.push(currentSentenceIndex);
      if (token.blockBoundaryAfter) {
        pendingBreak = true;
      }
      continue;
    }

    if (pendingBreak || currentSentenceIndex < 0) {
      currentSentenceIndex += 1;
      sentences.push({
        sentenceIndex: currentSentenceIndex,
        startTokenIndex: i,
        endTokenIndex: i,
      });
      pendingBreak = false;
    } else {
      const lastSentence = sentences[sentences.length - 1];
      if (lastSentence) {
        lastSentence.endTokenIndex = i;
      }
    }

    tokenSentenceIndices.push(currentSentenceIndex);

    if (
      token.kind === "header" ||
      token.standaloneSentence ||
      token.blockBoundaryAfter ||
      (token.kind === "word" && isSentenceTerminator(token.text))
    ) {
      pendingBreak = true;
    }
  }

  return {
    tokenSentenceIndices,
    sentences,
  };
}
