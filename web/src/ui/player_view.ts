import { CARRYOVER_CONTEXT_LINES } from "../core/constants.js";
import { getLocale, type AppLocale } from "../core/i18n.js";
import {
  computeProgress,
  PlaybackState,
  SCRUB_PX_PER_WORD,
} from "../core/playback.js";
import type { TimelineToken, TimingParams, UnitTimeline } from "../core/types.js";

export interface PlayerViewElements {
  viewport: HTMLElement;
  prevContextWrap: HTMLElement;
  prevContextText: HTMLElement;
  emptyState: HTMLElement;
  transcriptContent: HTMLElement;
  timeProgress: HTMLElement;
  threadProgress: HTMLElement;
  sentenceProgress: HTMLElement;
  muteIndicator: HTMLElement;
  playPauseBtn: HTMLButtonElement;
  prevSentenceBtn: HTMLButtonElement;
  nextSentenceBtn: HTMLButtonElement;
  unitStartBtn: HTMLButtonElement;
  prevUnitBtn: HTMLButtonElement;
  nextUnitBtn: HTMLButtonElement;
  locationLabel: HTMLElement;
  wakeLockBadge: HTMLElement;
  authBanner: HTMLElement;
  authBannerMessage: HTMLElement;
  errorBanner: HTMLElement;
  errorMessage: HTMLElement;
  undoBanner: HTMLElement;
  undoMessage: HTMLElement;
}

export interface PlayerViewCallbacks {
  onTokenClick: (tokenIndex: number) => void;
  onScrubStart: () => void;
  onScrubMoveDeltaY: (deltaY: number) => void;
  onScrubEnd: () => void;
}

function getHeadingTag(level: 1 | 2 | 3 | 4 | 5 | 6): "h2" | "h3" | "h4" | "h5" | "h6" {
  // Top bar and modals use h2, keep section headings inside main h2..h6 cleanly.
  if (level <= 2) return "h2";
  if (level === 3) return "h3";
  if (level === 4) return "h4";
  if (level === 5) return "h5";
  return "h6";
}

export function resolveHighlightedTokenIndex(
  state: PlaybackState,
  wordTokenIndices: Iterable<number>,
): number | null {
  if (
    state.status === "idle" ||
    state.status === "ended" ||
    state.revealedThroughIndex < 0
  ) {
    return null;
  }
  let best: number | null = null;
  for (const idx of wordTokenIndices) {
    if (idx <= state.revealedThroughIndex && (best === null || idx > best)) {
      best = idx;
    }
  }
  return best;
}

export class PlayerView {
  private readonly wordSpans = new Map<number, HTMLSpanElement>();
  private renderedTimeline: UnitTimeline | null = null;
  private scrubStartY: number | null = null;
  private scrubMoved = false;
  private locale: AppLocale = getLocale("en");

  constructor(
    private readonly el: PlayerViewElements,
    private readonly callbacks: PlayerViewCallbacks,
  ) {
    this.bindViewportInteractions();
  }

  setLocale(locale: AppLocale): void {
    this.locale = locale;
    this.el.muteIndicator.textContent = locale.player.mutedLabel;
  }

  private bindViewportInteractions(): void {
    this.el.transcriptContent.addEventListener("click", (ev) => {
      if (this.scrubMoved) {
        this.scrubMoved = false;
        return;
      }
      const target = ev.target as HTMLElement | null;
      const wordEl = target?.closest?.("[data-token-index]") as HTMLElement | null;
      if (!wordEl) return;
      const idx = Number(wordEl.dataset["tokenIndex"]);
      if (Number.isInteger(idx) && idx >= 0) {
        this.callbacks.onTokenClick(idx);
      }
    });

    this.el.viewport.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      this.scrubStartY = ev.clientY;
      this.scrubMoved = false;
    });

    this.el.viewport.addEventListener("pointermove", (ev) => {
      if (this.scrubStartY === null) return;
      const deltaY = ev.clientY - this.scrubStartY;
      if (!this.scrubMoved && Math.abs(deltaY) >= SCRUB_PX_PER_WORD) {
        this.scrubMoved = true;
        this.callbacks.onScrubStart();
      }
      if (this.scrubMoved) {
        this.callbacks.onScrubMoveDeltaY(deltaY);
      }
    });

    const finishScrub = (): void => {
      if (this.scrubMoved) {
        this.callbacks.onScrubEnd();
      }
      this.scrubStartY = null;
    };

    this.el.viewport.addEventListener("pointerup", finishScrub);
    this.el.viewport.addEventListener("pointercancel", finishScrub);
  }

  setLocationAndThreadLabels(
    workTitle: string,
    unitTitle: string,
    threadName: string,
    hasPrevUnit: boolean,
    hasNextUnit: boolean,
  ): void {
    this.el.locationLabel.textContent = workTitle
      ? unitTitle
        ? `${workTitle} — ${unitTitle}`
        : workTitle
      : (this.locale.staticText["location-choose"] ?? "Choose reading");
    this.el.threadProgress.textContent = threadName;
    this.el.threadProgress.hidden = !threadName;
    this.el.prevUnitBtn.disabled = !hasPrevUnit;
    this.el.nextUnitBtn.disabled = !hasNextUnit;
  }

  setEmptyState(empty: boolean): void {
    this.el.emptyState.hidden = !empty;
    if (empty) {
      this.el.transcriptContent.textContent = "";
      this.el.prevContextWrap.hidden = true;
      this.wordSpans.clear();
      this.renderedTimeline = null;
    }
  }

  setCarryoverContext(lines: readonly string[]): void {
    const trimmed = lines.slice(-CARRYOVER_CONTEXT_LINES).filter((l) => l.length > 0);
    if (trimmed.length === 0) {
      this.el.prevContextWrap.hidden = true;
      this.el.prevContextText.textContent = "";
      return;
    }
    this.el.prevContextWrap.hidden = false;
    this.el.prevContextText.textContent = trimmed.join("\n");
  }

  renderTimeline(timeline: UnitTimeline, state: PlaybackState): void {
    const doc = this.el.transcriptContent.ownerDocument;
    if (this.renderedTimeline !== timeline) {
      this.renderedTimeline = timeline;
      this.el.transcriptContent.textContent = "";
      this.wordSpans.clear();

      let currentContainer: HTMLElement | null = null;
      let currentKey = "";

      const flushParagraph = (): void => {
        currentContainer = null;
        currentKey = "";
      };

      const ensureContainerForToken = (tok: TimelineToken): HTMLElement => {
        if (tok.dividerBefore) {
          flushParagraph();
          const hr = doc.createElement("hr");
          hr.className = "unit-divider";
          this.el.transcriptContent.appendChild(hr);
        }
        if (tok.kind === "header") {
          const key = `header:${tok.blockId ?? "hdr"}`;
          if (currentKey !== key || !currentContainer) {
            const p = doc.createElement("p");
            p.className = "unit-block unit-header";
            this.el.transcriptContent.appendChild(p);
            currentContainer = p;
            currentKey = key;
          }
          return currentContainer;
        }
        if (tok.headingLevel) {
          const key = `heading:${tok.blockId ?? tok.headingLevel}`;
          if (currentKey !== key || !currentContainer) {
            const h = doc.createElement(getHeadingTag(tok.headingLevel));
            h.className = "unit-block unit-heading";
            this.el.transcriptContent.appendChild(h);
            currentContainer = h;
            currentKey = key;
          }
          return currentContainer;
        }
        const key = `block:${tok.blockId ?? "body"}`;
        if (currentKey !== key || !currentContainer) {
          const p = doc.createElement("p");
          p.className = "unit-block";
          this.el.transcriptContent.appendChild(p);
          currentContainer = p;
          currentKey = key;
        }
        return currentContainer;
      };

      for (const tok of timeline.tokens) {
        const container = ensureContainerForToken(tok);
        if (tok.kind === "separator") {
          flushParagraph();
          continue;
        }
        if (tok.annotationLabel) {
          const ann = doc.createElement("span");
          ann.className = "transcript-annotation";
          ann.textContent = tok.annotationLabel;
          container.appendChild(ann);
        }
        const span = doc.createElement("span");
        span.className = "word-token";
        span.dataset["tokenIndex"] = String(tok.tokenIndex);
        span.textContent = tok.text;
        container.appendChild(span);
        container.appendChild(doc.createTextNode(tok.trailingNewline ? "\n" : " "));
        this.wordSpans.set(tok.tokenIndex, span);
        if (tok.trailingNewline) {
          container.appendChild(doc.createElement("br"));
        }
      }
    }

    this.updateTokenHighlights(state);
  }

  updateTokenHighlights(state: PlaybackState): void {
    const highlightIdx = resolveHighlightedTokenIndex(
      state,
      this.wordSpans.keys(),
    );
    for (const [idx, span] of this.wordSpans) {
      const isRevealed = idx <= state.revealedThroughIndex;
      const isCurrent = isRevealed && highlightIdx !== null && idx === highlightIdx;
      span.classList.toggle("is-current", isCurrent);
      span.classList.toggle("is-revealed", !isCurrent && isRevealed);
      span.classList.toggle("is-hidden-word", !isRevealed);
    }
  }

  updateProgress(
    state: PlaybackState,
    timing: TimingParams,
    muted: boolean,
    volume: number,
  ): void {
    const progress = computeProgress(state, timing);
    this.el.timeProgress.textContent = `${progress.elapsedFormatted} / ${progress.totalFormatted} (${progress.percent}%)`;
    this.el.sentenceProgress.textContent =
      this.locale.player.formatSentenceProgress(
        progress.currentSentence,
        progress.totalSentences,
      );
    this.el.muteIndicator.hidden = !(muted || volume <= 0);
    const isPlaying = state.status === "playing";
    this.el.playPauseBtn.textContent = isPlaying
      ? this.locale.player.pauseAriaLabel
      : this.locale.player.playAriaLabel;
    this.el.playPauseBtn.setAttribute(
      "aria-label",
      isPlaying
        ? this.locale.player.pauseAriaLabel
        : this.locale.player.playAriaLabel,
    );
  }

  showAuthBanner(message: string | null): void {
    this.el.authBanner.hidden = !message;
    this.el.authBannerMessage.textContent = message ?? "";
  }

  showErrorBanner(message: string | null): void {
    this.el.errorBanner.hidden = !message;
    this.el.errorMessage.textContent = message ?? "";
  }

  showUndoBanner(message: string | null): void {
    this.el.undoBanner.hidden = !message;
    this.el.undoMessage.textContent = message ?? "";
  }

  showWakeLockBadge(message: string | null): void {
    this.el.wakeLockBadge.hidden = !message;
    this.el.wakeLockBadge.textContent = message ?? "";
  }
}
