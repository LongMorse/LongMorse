import { CARRYOVER_CONTEXT_LINES } from "../core/constants.js";
import { formatCompositeTitle, getLocale, type AppLocale } from "../core/i18n.js";
import {
  computePlaybackControlsState,
  computeProgress,
  PlaybackState,
  SCRUB_PX_PER_WORD,
} from "../core/playback.js";
import type { TopBarNavModel } from "../core/remote_catalog.js";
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
  topBar?: HTMLElement;
  locationLabel: HTMLElement;
  locationBtn?: HTMLButtonElement;
  threadsBtn?: HTMLButtonElement;
  topOuterGroupSelect?: HTMLSelectElement;
  topGroupSelect?: HTMLSelectElement;
  topUnitSelect?: HTMLSelectElement;
  unitStepGroup?: HTMLElement;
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

const STRICT_ROMAN_UPPER =
  /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;

const LOWERCASE_ROMAN_PREFIX =
  /(?:^|[\s\u2014\u2013\-:/(])(?:chapter|ch\.?|part|pt\.?|book|bk\.?|section|sec\.?|act|scene|canto|psalm|vol\.?|volume|capítulo|capitulo|cap\.?|parte|libro|sección|seccion|salmo)$/i;

/**
 * Splits a trailing Arabic number or Roman numeral (preserving its leading
 * whitespace) from a title so CSS ellipsis truncates the prefix before the
 * chapter/section number.
 */
export function splitTrailingNumericSuffix(rawTitle: string): {
  prefix: string;
  suffix: string;
} {
  const arabicMatch = rawTitle.match(/^(.*?\S)(\s+#?\d+(?:[.\-]\d+)*\.?)$/);
  if (arabicMatch && arabicMatch[1] && arabicMatch[2]) {
    return { prefix: arabicMatch[1], suffix: arabicMatch[2] };
  }

  const romanMatch = rawTitle.match(/^(.*?\S)(\s+)([A-Za-z]+)(\.?)$/);
  if (romanMatch && romanMatch[1] && romanMatch[2] && romanMatch[3]) {
    const prefix = romanMatch[1];
    const sep = romanMatch[2];
    const token = romanMatch[3];
    const dot = romanMatch[4] ?? "";
    const upper = token.toUpperCase();
    if (STRICT_ROMAN_UPPER.test(upper)) {
      const isAllUpper = token === upper;
      const isAllLower = token === token.toLowerCase();
      if (
        isAllUpper ||
        (isAllLower && LOWERCASE_ROMAN_PREFIX.test(prefix))
      ) {
        return { prefix, suffix: `${sep}${token}${dot}` };
      }
    }
  }

  return { prefix: rawTitle, suffix: "" };
}

function renderTruncatableTitle(container: HTMLElement, title: string): void {
  const doc = container.ownerDocument;
  const { prefix, suffix } = splitTrailingNumericSuffix(title);
  const prefixEl = doc.createElement("span");
  prefixEl.className = "title-ellipsis-prefix";
  prefixEl.textContent = prefix;
  if (!suffix) {
    container.replaceChildren(prefixEl);
    return;
  }
  const suffixEl = doc.createElement("span");
  suffixEl.className = "title-ellipsis-suffix";
  suffixEl.textContent = suffix;
  container.replaceChildren(prefixEl, suffixEl);
}

function syncWrappedSelectDisplay(
  sel: HTMLSelectElement,
  visible: boolean,
  selectedTitle: string,
): void {
  const wrap = sel.closest?.(".top-select-wrap") as HTMLElement | null;
  if (!wrap) return;
  wrap.hidden = !visible;
  const display = wrap.querySelector(".top-select-display") as HTMLElement | null;
  if (!display) return;
  if (visible) {
    renderTruncatableTitle(display, selectedTitle);
  } else {
    display.textContent = "";
  }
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
  private textHidden = false;
  private lastPrevContextRuns: readonly TranscriptRun[] = [];
  private activePointerId: number | null = null;
  private scrubStartY: number | null = null;
  private scrubMoved = false;
  private suppressNextClick = false;
  private locale: AppLocale = getLocale("en");
  private hasPrevUnit = false;
  private hasNextUnit = false;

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
    this.el.viewport.addEventListener("selectstart", (ev) => {
      ev.preventDefault();
    });
    this.el.viewport.addEventListener("dragstart", (ev) => {
      ev.preventDefault();
    });

    this.el.transcriptContent.addEventListener("click", (ev) => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false;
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
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      if (this.activePointerId !== null) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.("button, a, input, select, textarea")) return;
      this.activePointerId = ev.pointerId;
      this.scrubStartY = ev.clientY;
      this.scrubMoved = false;
      this.suppressNextClick = false;
    });

    this.el.viewport.addEventListener("pointermove", (ev) => {
      if (
        this.activePointerId === null ||
        ev.pointerId !== this.activePointerId ||
        this.scrubStartY === null
      ) {
        return;
      }
      const deltaY = ev.clientY - this.scrubStartY;
      if (!this.scrubMoved && Math.abs(deltaY) >= SCRUB_PX_PER_WORD) {
        this.scrubMoved = true;
        this.el.viewport.classList.add("is-scrubbing");
        this.el.viewport.ownerDocument.defaultView
          ?.getSelection?.()
          ?.removeAllRanges?.();
        try {
          this.el.viewport.setPointerCapture?.(ev.pointerId);
        } catch {
          // Ignore environments that reject pointer capture on synthetic events.
        }
        this.callbacks.onScrubStart();
      }
      if (this.scrubMoved) {
        ev.preventDefault();
        this.callbacks.onScrubMoveDeltaY(deltaY);
      }
    });

    const finishScrub = (pointerId: number): void => {
      if (this.activePointerId === null || pointerId !== this.activePointerId) {
        return;
      }
      const wasScrubbing = this.scrubMoved;
      try {
        if (this.el.viewport.hasPointerCapture?.(pointerId)) {
          this.el.viewport.releasePointerCapture?.(pointerId);
        }
      } catch {
        // Ignore synthetic/detached pointer capture cleanup errors.
      }
      this.activePointerId = null;
      this.scrubStartY = null;
      this.scrubMoved = false;
      this.el.viewport.classList.remove("is-scrubbing");
      if (wasScrubbing) {
        this.suppressNextClick = true;
        this.callbacks.onScrubEnd();
      }
    };

    this.el.viewport.addEventListener("pointerup", (ev) =>
      finishScrub(ev.pointerId),
    );
    this.el.viewport.addEventListener("pointercancel", (ev) =>
      finishScrub(ev.pointerId),
    );
    this.el.viewport.addEventListener("lostpointercapture", (ev) =>
      finishScrub(ev.pointerId),
    );
    this.el.viewport.ownerDocument.addEventListener("pointerup", (ev) =>
      finishScrub(ev.pointerId),
    );
    this.el.viewport.ownerDocument.addEventListener("pointercancel", (ev) =>
      finishScrub(ev.pointerId),
    );
  }

  private setButtonAvailability(
    btn: HTMLButtonElement | undefined,
    enabled: boolean,
    activeAriaLabel: string,
    inactiveAriaLabel: string,
  ): void {
    if (!btn) return;
    if (btn.disabled === enabled) {
      btn.disabled = !enabled;
    }
    const label = enabled ? activeAriaLabel : inactiveAriaLabel;
    if (btn.getAttribute("aria-label") !== label) {
      btn.setAttribute("aria-label", label);
    }
  }

  setShellButtonStates(opts: {
    canChooseLocation: boolean;
    canOpenThreads: boolean;
  }): void {
    this.setButtonAvailability(
      this.el.locationBtn,
      opts.canChooseLocation,
      this.locale.staticAriaLabels["location-picker-btn"] ??
        "Choose book or unit",
      this.locale.player.locationUnavailableAriaLabel,
    );
    this.setButtonAvailability(
      this.el.threadsBtn,
      opts.canOpenThreads,
      this.locale.staticAriaLabels["threads-btn"] ?? "Listening threads",
      this.locale.player.threadsUnavailableAriaLabel,
    );
  }

  setLocationAndThreadLabels(
    workTitle: string,
    unitTitle: string,
    threadName: string,
    hasPrevUnit: boolean,
    hasNextUnit: boolean,
  ): void {
    this.hasPrevUnit = hasPrevUnit;
    this.hasNextUnit = hasNextUnit;
    const locationText = workTitle.trim()
      ? formatCompositeTitle(workTitle, unitTitle)
      : (this.locale.staticText["location-choose"] ?? "Choose reading");
    renderTruncatableTitle(this.el.locationLabel, locationText);
    this.el.threadProgress.textContent = threadName;
    this.el.threadProgress.hidden = !threadName;
    this.setButtonAvailability(
      this.el.prevUnitBtn,
      hasPrevUnit,
      this.locale.staticAriaLabels["prev-unit-btn"] ?? "Previous unit",
      this.locale.player.prevUnitUnavailableAriaLabel,
    );
    this.setButtonAvailability(
      this.el.nextUnitBtn,
      hasNextUnit,
      this.locale.staticAriaLabels["next-unit-btn"] ?? "Next unit",
      this.locale.player.nextUnitUnavailableAriaLabel,
    );
  }

  setTopBarNavigation(
    model: TopBarNavModel,
    workTitle: string,
    activeUnitId: string | null,
    activeUnitTitle: string,
    threadName: string,
  ): void {
    this.setLocationAndThreadLabels(
      workTitle,
      activeUnitTitle,
      threadName,
      model.canPrevUnit,
      model.canNextUnit,
    );

    const outerGroupSel = this.el.topOuterGroupSelect;
    const groupSel = this.el.topGroupSelect;
    const unitSel = this.el.topUnitSelect;
    const locBtn = this.el.locationBtn;
    const stepGroup = this.el.unitStepGroup;
    const topBar =
      this.el.topBar ??
      stepGroup?.closest?.("#top-bar") ??
      locBtn?.closest?.("#top-bar") ??
      null;
    if (!groupSel || !unitSel || !locBtn || !stepGroup) {
      return;
    }

    if (model.depth === 0 || model.allUnits.length === 0) {
      topBar?.setAttribute("data-nav-depth", "0");
      locBtn.hidden = false;
      if (outerGroupSel) {
        outerGroupSel.hidden = true;
        syncWrappedSelectDisplay(outerGroupSel, false, "");
      }
      groupSel.hidden = true;
      unitSel.hidden = true;
      syncWrappedSelectDisplay(groupSel, false, "");
      syncWrappedSelectDisplay(unitSel, false, "");
      stepGroup.hidden = model.allUnits.length <= 1;
      return;
    }

    const hasOuterGroups =
      model.depth === 3 &&
      Boolean(outerGroupSel) &&
      model.outerGroups.length > 0 &&
      model.groups.length > 0;
    const effectiveDepth = hasOuterGroups
      ? "3"
      : model.depth >= 2 && model.groups.length > 0
        ? "2"
        : "1";
    topBar?.setAttribute("data-nav-depth", effectiveDepth);
    locBtn.hidden = true;
    stepGroup.hidden = false;

    if (outerGroupSel) {
      if (hasOuterGroups) {
        outerGroupSel.hidden = false;
        const doc = outerGroupSel.ownerDocument;
        let selectedOuter = model.outerGroups[0];
        outerGroupSel.replaceChildren(
          ...model.outerGroups.map((g) => {
            const opt = doc.createElement("option");
            opt.value = g.nodeId;
            opt.textContent = g.title;
            if (
              model.activeOuterGroupId &&
              g.nodeId === model.activeOuterGroupId
            ) {
              opt.selected = true;
              selectedOuter = g;
            }
            return opt;
          }),
        );
        syncWrappedSelectDisplay(
          outerGroupSel,
          true,
          selectedOuter?.title ?? "",
        );
      } else {
        outerGroupSel.hidden = true;
        syncWrappedSelectDisplay(outerGroupSel, false, "");
      }
    }

    if (model.depth >= 2 && model.groups.length > 0) {
      groupSel.hidden = false;
      const doc = groupSel.ownerDocument;
      let selectedGroup = model.groups[0];
      groupSel.replaceChildren(
        ...model.groups.map((g) => {
          const opt = doc.createElement("option");
          opt.value = g.nodeId;
          opt.textContent = g.title;
          if (model.activeGroupId && g.nodeId === model.activeGroupId) {
            opt.selected = true;
            selectedGroup = g;
          }
          return opt;
        }),
      );
      syncWrappedSelectDisplay(groupSel, true, selectedGroup?.title ?? "");
    } else {
      groupSel.hidden = true;
      syncWrappedSelectDisplay(groupSel, false, "");
    }

    const unitList = model.depth >= 2 ? model.unitsInActiveGroup : model.allUnits;
    unitSel.hidden = unitList.length === 0;
    if (unitList.length > 0) {
      const doc = unitSel.ownerDocument;
      let selectedUnit = unitList[0];
      unitSel.replaceChildren(
        ...unitList.map((u) => {
          const opt = doc.createElement("option");
          opt.value = u.unitId ?? "";
          opt.textContent = u.title;
          if (activeUnitId && u.unitId === activeUnitId) {
            opt.selected = true;
            selectedUnit = u;
          }
          return opt;
        }),
      );
      syncWrappedSelectDisplay(unitSel, true, selectedUnit?.title ?? "");
    } else {
      syncWrappedSelectDisplay(unitSel, false, "");
    }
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

  setTextHidden(hidden: boolean): void {
    if (this.textHidden === hidden) {
      return;
    }
    this.textHidden = hidden;
    this.lastRenderedReveal = -2;
    if (hidden) {
      this.el.transcriptContent.textContent = "";
      this.el.prevContextWrap.hidden = true;
    } else {
      this.el.prevContextWrap.hidden = this.lastPrevContextRuns.length === 0;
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
    this.el.prevContextWrap.hidden = this.textHidden;
  }

  renderTimeline(timeline: UnitTimeline, state: PlaybackState): void {
    this.renderedTimeline = timeline;
    this.renderRevealedTranscript(state);
  }

  syncTranscript(state: PlaybackState): void {
    this.renderRevealedTranscript(state);
  }

  private renderRevealedTranscript(state: PlaybackState): void {
    if (this.textHidden) {
      this.lastRenderedReveal = -2;
      this.el.transcriptContent.textContent = "";
      return;
    }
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

    const controls = computePlaybackControlsState(
      state,
      this.hasPrevUnit,
      this.hasNextUnit,
    );
    this.setButtonAvailability(
      this.el.playPauseBtn,
      controls.playPause.enabled,
      isPlaying
        ? this.locale.player.pauseAriaLabel
        : this.locale.player.playAriaLabel,
      this.locale.player.playUnavailableAriaLabel,
    );
    this.setButtonAvailability(
      this.el.unitStartBtn,
      controls.unitStart.enabled,
      this.locale.staticAriaLabels["unit-start-btn"] ?? "Jump to unit start",
      controls.unitStart.reason === "at-start"
        ? this.locale.player.unitStartUnavailableAtStartAriaLabel
        : this.locale.player.unitStartUnavailableNoDocAriaLabel,
    );
    this.setButtonAvailability(
      this.el.prevSentenceBtn,
      controls.prevSentence.enabled,
      this.locale.staticAriaLabels["prev-sentence-btn"] ?? "Previous sentence",
      controls.prevSentence.reason === "at-start"
        ? this.locale.player.prevSentenceUnavailableAtStartAriaLabel
        : this.locale.player.prevSentenceUnavailableNoDocAriaLabel,
    );
    this.setButtonAvailability(
      this.el.nextSentenceBtn,
      controls.nextSentence.enabled,
      this.locale.staticAriaLabels["next-sentence-btn"] ?? "Next sentence",
      controls.nextSentence.reason === "at-end"
        ? this.locale.player.nextSentenceUnavailableAtEndAriaLabel
        : this.locale.player.nextSentenceUnavailableNoDocAriaLabel,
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
