import { CARRYOVER_CONTEXT_LINES } from "../core/constants.js";
import { getLocale, type AppLocale } from "../core/i18n.js";
import {
  computeProgress,
  PlaybackState,
  SCRUB_PX_PER_WORD,
} from "../core/playback.js";
import type {
  TimelineToken,
  TimingParams,
  TranscriptRun,
  UnitTimeline,
} from "../core/types.js";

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
  playIcon: Element;
  pauseIcon: Element;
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

function sameTranscriptRuns(
  a: readonly TranscriptRun[],
  b: readonly TranscriptRun[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i];
    const rb = b[i];
    if (
      !ra ||
      !rb ||
      ra.kind !== rb.kind ||
      ra.text !== rb.text ||
      ra.annotationType !== rb.annotationType
    ) {
      return false;
    }
  }
  return true;
}

export class PlayerView {
  private renderedTimeline: UnitTimeline | null = null;
  private lastRenderedTimeline: UnitTimeline | null = null;
  private lastRenderedReveal = -2;
  private lastPrevContextRuns: readonly TranscriptRun[] = [];
  private scrubStartY: number | null = null;
  private scrubMoved = false;
  private locale: AppLocale = getLocale("en");

  constructor(
    private readonly el: PlayerViewElements,
    private readonly callbacks: PlayerViewCallbacks,
  ) {
    this.el.prevContextWrap.style.setProperty(
      "--carryover-context-lines",
      String(CARRYOVER_CONTEXT_LINES),
    );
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
      this.el.prevContextText.textContent = "";
      this.lastPrevContextRuns = [];
      this.renderedTimeline = null;
      this.lastRenderedTimeline = null;
      this.lastRenderedReveal = -2;
    }
  }

  setCarryoverContext(runs: readonly TranscriptRun[] | null): void {
    const normalized = runs ?? [];
    if (sameTranscriptRuns(normalized, this.lastPrevContextRuns)) {
      return;
    }
    this.lastPrevContextRuns = normalized;
    if (normalized.length === 0) {
      this.el.prevContextWrap.hidden = true;
      this.el.prevContextText.textContent = "";
      return;
    }

    const doc = this.el.prevContextText.ownerDocument;
    const fragment = doc.createDocumentFragment();
    for (const run of normalized) {
      if (run.kind === "annotation") {
        const ann = doc.createElement("span");
        ann.className = "transcript-annotation";
        ann.textContent = run.text;
        fragment.appendChild(ann);
      } else {
        fragment.appendChild(doc.createTextNode(run.text));
      }
    }
    this.el.prevContextText.replaceChildren(fragment);
    this.el.prevContextWrap.hidden = false;
  }

  renderTimeline(timeline: UnitTimeline, state: PlaybackState): void {
    this.renderedTimeline = timeline;
    this.renderRevealedTranscript(state);
  }

  syncTranscript(state: PlaybackState): void {
    this.renderRevealedTranscript(state);
  }

  private renderRevealedTranscript(state: PlaybackState): void {
    const timeline = this.renderedTimeline ?? state.timeline;
    const maxReveal = Math.min(
      state.revealedThroughIndex,
      timeline.tokens.length - 1,
    );
    if (
      this.lastRenderedTimeline === timeline &&
      this.lastRenderedReveal === maxReveal
    ) {
      return;
    }
    this.lastRenderedTimeline = timeline;
    this.lastRenderedReveal = maxReveal;

    if (maxReveal < 0 || timeline.tokens.length === 0) {
      this.el.transcriptContent.textContent = "";
      return;
    }

    const doc = this.el.transcriptContent.ownerDocument;
    const fragment = doc.createDocumentFragment();
    let currentContainer: HTMLElement | null = null;
    let currentKey = "";
    let pendingLineBreak = false;

    const flushParagraph = (): void => {
      currentContainer = null;
      currentKey = "";
      pendingLineBreak = false;
    };

    const appendToContainer = (
      tok: TimelineToken,
    ): { container: HTMLElement; continuedSameContainer: boolean } => {
      if (tok.dividerBefore) {
        flushParagraph();
        const hr = doc.createElement("hr");
        hr.className = "unit-divider";
        fragment.appendChild(hr);
      }
      if (tok.kind === "header") {
        const key = `header:${tok.blockId ?? "hdr"}`;
        if (currentKey !== key || !currentContainer) {
          const p = doc.createElement("p");
          p.className = "unit-block unit-header";
          fragment.appendChild(p);
          currentContainer = p;
          currentKey = key;
          return { container: p, continuedSameContainer: false };
        }
        return { container: currentContainer, continuedSameContainer: true };
      }
      if (tok.headingLevel) {
        const key = `heading:${tok.blockId ?? tok.headingLevel}`;
        if (currentKey !== key || !currentContainer) {
          const h = doc.createElement(getHeadingTag(tok.headingLevel));
          h.className = "unit-block unit-heading";
          fragment.appendChild(h);
          currentContainer = h;
          currentKey = key;
          return { container: h, continuedSameContainer: false };
        }
        return { container: currentContainer, continuedSameContainer: true };
      }
      const key = `block:${tok.blockId ?? "body"}`;
      if (currentKey !== key || !currentContainer) {
        const p = doc.createElement("p");
        p.className = "unit-block";
        fragment.appendChild(p);
        currentContainer = p;
        currentKey = key;
        return { container: p, continuedSameContainer: false };
      }
      return { container: currentContainer, continuedSameContainer: true };
    };

    for (let i = 0; i <= maxReveal; i++) {
      const tok = timeline.tokens[i];
      if (!tok) continue;
      if (tok.kind === "separator") {
        if (tok.trailingNewline) {
          pendingLineBreak = true;
        }
        continue;
      }
      const { container, continuedSameContainer } = appendToContainer(tok);
      if (continuedSameContainer) {
        if (pendingLineBreak) {
          container.appendChild(doc.createElement("br"));
        } else {
          container.appendChild(doc.createTextNode(" "));
        }
      }
      pendingLineBreak = tok.trailingNewline;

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
    }

    this.el.transcriptContent.replaceChildren(fragment);
    this.el.viewport.scrollTop = this.el.viewport.scrollHeight;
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
    this.el.playIcon.toggleAttribute("hidden", isPlaying);
    this.el.pauseIcon.toggleAttribute("hidden", !isPlaying);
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
