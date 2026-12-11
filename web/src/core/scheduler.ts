import { resolveTiming } from "./morse.js";
import {
  ScheduledTokenEnd,
  ScheduledTokenStart,
  TimingParams,
  TransitionPrefixItem,
  UnitTimeline,
  UnitTransitionPrefix,
} from "./types.js";

export const LOOKAHEAD_SEC = 0.35;
export const UNDERRUN_REBASE_SEC = 0.05;
export const IDLE_LEAD_IN_SEC = 0.20;

export interface SchedulerTransitionInput {
  prefix: UnitTransitionPrefix;
  ditSec?: number;
  timing?: TimingParams;
  alreadyElapsedSilenceSec?: number;
}

export interface SchedulerCursor {
  tokenIndex: number;
  charIndex: number;
  nextCharStartSec: number;
  pendingLeadIn: boolean;
  finished: boolean;
  prefixItems?: readonly TransitionPrefixItem[];
  prefixItemIndex?: number;
  prefixCharIndex?: number;
}

export interface ScheduledTone {
  startSec: number;
  endSec: number;
}

export interface ScheduleWindowResult {
  tones: ScheduledTone[];
  tokenStarts: ScheduledTokenStart[];
  tokenEnds: ScheduledTokenEnd[];
  cursor: SchedulerCursor;
  underrun: boolean;
  completed: boolean;
}

/**
 * Creates an initial lookahead scheduler cursor at the target token index,
 * optionally preceded by an audio-only auto-advance unit-transition prefix.
 */
export function createSchedulerCursor(
  startTokenIndex: number,
  audioNowSec: number,
  includeIdleLeadIn: boolean,
  transition?: SchedulerTransitionInput,
): SchedulerCursor {
  const tokenIndex = Math.max(0, Math.trunc(startTokenIndex));

  if (transition) {
    const resolved = resolveTiming(transition.timing ?? transition.ditSec ?? 0);
    const alreadyElapsed = Math.max(
      0,
      transition.alreadyElapsedSilenceSec ?? 0,
    );
    const leadingSilenceSec =
      transition.prefix.leadingGapDits > 0
        ? transition.prefix.leadingGapDits * resolved.spaceDitSec +
          resolved.additionalWordSpaceSec
        : 0;
    const remainingLeadSec = Math.max(0, leadingSilenceSec - alreadyElapsed);
    return {
      tokenIndex,
      charIndex: 0,
      nextCharStartSec: audioNowSec + remainingLeadSec,
      pendingLeadIn: false,
      finished: false,
      ...(transition.prefix.items.length > 0
        ? {
            prefixItems: transition.prefix.items,
            prefixItemIndex: 0,
            prefixCharIndex: 0,
          }
        : {}),
    };
  }

  return {
    tokenIndex,
    charIndex: 0,
    nextCharStartSec: audioNowSec + (includeIdleLeadIn ? IDLE_LEAD_IN_SEC : 0),
    pendingLeadIn: includeIdleLeadIn,
    finished: false,
  };
}

/**
 * Projects upcoming unit token start timestamps beyond the rolling
 * scheduler lookahead frontier assuming constant `timing`, accounting for any
 * remaining audio-only auto-advance transition prefix items.
 */
export function projectUpcomingTokenStarts(
  timeline: UnitTimeline,
  cursor: SchedulerCursor,
  timing: TimingParams | number,
  upToSec: number,
): ScheduledTokenStart[] {
  const { ditSec, spaceDitSec, additionalWordSpaceSec } = resolveTiming(timing);
  if (
    cursor.finished ||
    cursor.tokenIndex >= timeline.tokens.length ||
    !Number.isFinite(ditSec) ||
    ditSec <= 0 ||
    !Number.isFinite(upToSec)
  ) {
    return [];
  }

  let firstUnstartedToken: number;
  let baseStartSec: number;
  let anchorKeyedDits: number;
  let anchorSpaceDits: number;
  let anchorWordSpaces: number;

  if (
    cursor.prefixItems &&
    cursor.prefixItemIndex !== undefined &&
    cursor.prefixItemIndex < cursor.prefixItems.length
  ) {
    let remainingPrefixSec = 0;
    const itemIdxStart = cursor.prefixItemIndex;
    const charIdxStart = cursor.prefixCharIndex ?? 0;

    for (let idx = itemIdxStart; idx < cursor.prefixItems.length; idx++) {
      const item = cursor.prefixItems[idx];
      if (!item) {
        continue;
      }
      const chars = item.characters;
      const startCharIdx = idx === itemIdxStart ? charIdxStart : 0;
      for (let c = startCharIdx; c < chars.length; c++) {
        const ch = chars[c];
        if (!ch) {
          continue;
        }
        remainingPrefixSec += (ch.endDit - ch.startDit) * ditSec;
        const nextCh = chars[c + 1];
        if (nextCh) {
          const gapDits = nextCh.startDit - ch.endDit;
          remainingPrefixSec +=
            gapDits * spaceDitSec +
            (nextCh.precededByWordSpace ? additionalWordSpaceSec : 0);
        }
      }
      remainingPrefixSec +=
        item.trailingGapDits * spaceDitSec +
        (item.trailingGapDits > 0 ? additionalWordSpaceSec : 0);
    }

    firstUnstartedToken = Math.max(0, cursor.tokenIndex);
    const firstTok = timeline.tokens[firstUnstartedToken];
    if (!firstTok) {
      return [];
    }
    anchorKeyedDits = firstTok.startKeyedDits;
    anchorSpaceDits = firstTok.startSpaceDits;
    anchorWordSpaces = firstTok.startWordSpaces;
    baseStartSec = cursor.nextCharStartSec + remainingPrefixSec;
  } else {
    const curToken = timeline.tokens[cursor.tokenIndex];
    if (!curToken) {
      return [];
    }
    anchorKeyedDits = curToken.startKeyedDits;
    anchorSpaceDits = curToken.startSpaceDits;
    anchorWordSpaces = curToken.startWordSpaces;
    const consumedCount = Math.min(
      cursor.charIndex,
      curToken.characters.length,
    );
    for (let c = 0; c < consumedCount; c++) {
      const ch = curToken.characters[c];
      if (!ch) {
        continue;
      }
      anchorKeyedDits += ch.endDit - ch.startDit;
      const nextCh = curToken.characters[c + 1];
      if (nextCh) {
        anchorSpaceDits += nextCh.startDit - ch.endDit;
        if (nextCh.precededByWordSpace) {
          anchorWordSpaces += 1;
        }
      }
    }
    firstUnstartedToken =
      cursor.charIndex === 0 ? cursor.tokenIndex : cursor.tokenIndex + 1;
    baseStartSec = cursor.nextCharStartSec;
  }

  const sameDitRate = spaceDitSec === ditSec;
  const projected: ScheduledTokenStart[] = [];
  for (let i = firstUnstartedToken; i < timeline.tokens.length; i++) {
    const tok = timeline.tokens[i];
    if (!tok) {
      continue;
    }
    const deltaKeyed = tok.startKeyedDits - anchorKeyedDits;
    const deltaSpace = tok.startSpaceDits - anchorSpaceDits;
    const ditsSec = sameDitRate
      ? (deltaKeyed + deltaSpace) * ditSec
      : deltaKeyed * ditSec + deltaSpace * spaceDitSec;
    const projectedStartSec =
      baseStartSec +
      ditsSec +
      (tok.startWordSpaces - anchorWordSpaces) * additionalWordSpaceSec;
    if (projectedStartSec > upToSec) {
      break;
    }
    projected.push({
      tokenIndex: tok.tokenIndex,
      startSec: projectedStartSec,
    });
  }

  return projected;
}

/**
 * Pure rolling lookahead scheduler that schedules characters atomically so live
 * WPM changes apply cleanly at the next unscheduled character boundary.
 */
export function scheduleLookaheadWindow(
  timeline: UnitTimeline,
  cursor: SchedulerCursor,
  audioNowSec: number,
  timing: TimingParams,
  lookaheadSec = LOOKAHEAD_SEC,
  underrunRebaseSec = UNDERRUN_REBASE_SEC,
): ScheduleWindowResult {
  let tokenIndex = cursor.tokenIndex;
  let charIndex = cursor.charIndex;
  let nextCharStartSec = cursor.nextCharStartSec;
  let pendingLeadIn = cursor.pendingLeadIn;
  let finished = cursor.finished;
  let prefixItems = cursor.prefixItems;
  let prefixItemIndex = cursor.prefixItemIndex ?? 0;
  let prefixCharIndex = cursor.prefixCharIndex ?? 0;

  if (finished || tokenIndex >= timeline.tokens.length) {
    return {
      tones: [],
      tokenStarts: [],
      tokenEnds: [],
      cursor: {
        tokenIndex,
        charIndex,
        nextCharStartSec,
        pendingLeadIn: false,
        finished: true,
      },
      underrun: false,
      completed: true,
    };
  }

  const { ditSec, spaceDitSec, additionalWordSpaceSec } = resolveTiming(timing);
  let underrun = false;

  if (nextCharStartSec < audioNowSec) {
    nextCharStartSec = audioNowSec + underrunRebaseSec;
    underrun = true;
    pendingLeadIn = false;
  }

  const tones: ScheduledTone[] = [];
  const tokenStarts: ScheduledTokenStart[] = [];
  const tokenEnds: ScheduledTokenEnd[] = [];
  const windowEndSec = audioNowSec + lookaheadSec;

  while (!finished && nextCharStartSec < windowEndSec) {
    if (prefixItems && prefixItemIndex < prefixItems.length) {
      const item = prefixItems[prefixItemIndex];
      if (!item) {
        prefixItemIndex += 1;
        prefixCharIndex = 0;
        continue;
      }
      const ch = item.characters[prefixCharIndex];

      if (!ch) {
        nextCharStartSec +=
          item.trailingGapDits * spaceDitSec +
          (item.trailingGapDits > 0 ? additionalWordSpaceSec : 0);
        prefixItemIndex += 1;
        prefixCharIndex = 0;
        if (prefixItemIndex >= prefixItems.length) {
          prefixItems = undefined;
        }
        continue;
      }

      const charStartSec = nextCharStartSec;
      for (const el of ch.elements) {
        const charRelOffsetDit = el.offsetDit - ch.startDit;
        const startSec = charStartSec + charRelOffsetDit * ditSec;
        const endSec = startSec + el.durationDit * ditSec;
        tones.push({ startSec, endSec });
      }
      pendingLeadIn = false;

      const charEndSec = charStartSec + (ch.endDit - ch.startDit) * ditSec;
      const nextPrefixCh = item.characters[prefixCharIndex + 1];
      if (nextPrefixCh) {
        const gapDits = nextPrefixCh.startDit - ch.endDit;
        nextCharStartSec =
          charEndSec +
          gapDits * spaceDitSec +
          (nextPrefixCh.precededByWordSpace ? additionalWordSpaceSec : 0);
        prefixCharIndex += 1;
      } else {
        nextCharStartSec =
          charEndSec +
          item.trailingGapDits * spaceDitSec +
          (item.trailingGapDits > 0 ? additionalWordSpaceSec : 0);
        prefixItemIndex += 1;
        prefixCharIndex = 0;
        if (prefixItemIndex >= prefixItems.length) {
          prefixItems = undefined;
        }
      }
      continue;
    }

    const token = timeline.tokens[tokenIndex];
    if (!token) {
      finished = true;
      break;
    }
    const ch = token.characters[charIndex];

    if (!ch) {
      tokenStarts.push({
        tokenIndex: token.tokenIndex,
        startSec: nextCharStartSec,
      });
      tokenEnds.push({ tokenIndex: token.tokenIndex, endSec: nextCharStartSec });
      if (tokenIndex + 1 >= timeline.tokens.length) {
        tokenIndex += 1;
        charIndex = 0;
        finished = true;
      } else {
        const gapDits = token.nextStartDit - token.endDit;
        nextCharStartSec =
          nextCharStartSec +
          gapDits * spaceDitSec +
          (gapDits > 0 ? additionalWordSpaceSec : 0);
        tokenIndex += 1;
        charIndex = 0;
      }
      continue;
    }

    const charStartSec = nextCharStartSec;
    if (charIndex === 0) {
      tokenStarts.push({ tokenIndex: token.tokenIndex, startSec: charStartSec });
    }
    for (const el of ch.elements) {
      const charRelOffsetDit = token.startDit + el.offsetDit - ch.startDit;
      const startSec = charStartSec + charRelOffsetDit * ditSec;
      const endSec = startSec + el.durationDit * ditSec;
      tones.push({ startSec, endSec });
    }
    pendingLeadIn = false;

    const charEndSec = charStartSec + (ch.endDit - ch.startDit) * ditSec;
    const nextCh = token.characters[charIndex + 1];
    if (nextCh) {
      const gapDits = nextCh.startDit - ch.endDit;
      nextCharStartSec =
        charEndSec +
        gapDits * spaceDitSec +
        (nextCh.precededByWordSpace ? additionalWordSpaceSec : 0);
      charIndex += 1;
    } else {
      tokenEnds.push({ tokenIndex: token.tokenIndex, endSec: charEndSec });
      if (tokenIndex + 1 >= timeline.tokens.length) {
        tokenIndex += 1;
        charIndex = 0;
        nextCharStartSec = charEndSec;
        finished = true;
      } else {
        const gapDits = token.nextStartDit - token.endDit;
        nextCharStartSec =
          charEndSec +
          gapDits * spaceDitSec +
          (gapDits > 0 ? additionalWordSpaceSec : 0);
        tokenIndex += 1;
        charIndex = 0;
      }
    }
  }

  const hasRemainingPrefix =
    !finished &&
    prefixItems !== undefined &&
    prefixItemIndex < prefixItems.length;

  return {
    tones,
    tokenStarts,
    tokenEnds,
    cursor: {
      tokenIndex,
      charIndex,
      nextCharStartSec,
      pendingLeadIn,
      finished,
      ...(hasRemainingPrefix
        ? {
            prefixItems,
            prefixItemIndex,
            prefixCharIndex,
          }
        : {}),
    },
    underrun,
    completed: finished,
  };
}
