import {
  getAbbreviationSettingsForLanguage,
  getCwAbbreviationCatalog,
  hasCwAbbreviationCatalog,
  normalizeAbbreviationLanguage,
  normalizeDisabledAbbreviationIds,
  SUPPORTED_CW_ABBREVIATION_LANGUAGES,
  withAbbreviationSettingsForLanguage,
} from "../core/abbreviations.js";
import {
  formatSeparatorValidationError,
  getLocale,
  type AppLocale,
} from "../core/i18n.js";
import {
  computeEffectiveRampSec,
  DEFAULT_OMIT_PUNCTUATION_MODES,
  OMITTABLE_PUNCTUATION,
  resolveOmitPunctuationMode,
  validateParagraphSeparator,
  validatePoetryLineSeparator,
  type OmitPunctuationMode,
  type SeparatorValidation,
} from "../core/morse.js";
import { parseClampedSteppedNumber } from "../core/storage.js";
import type {
  AudioBackend,
  BootstrapPlugin,
  DeviceSettings,
  LibraryWorkRecord,
  ListeningThread,
  SettingScalar,
  SyncedSettings,
  ThemeMode,
  ThreadPreferenceDefaults,
  ToneShape,
} from "../core/types.js";
import { renderSourceSettings } from "./source_settings_renderer.js";

export type SettingsTabId = "cw" | "text" | "src" | "style" | "sys";

export interface SettingsDrawerElements {
  drawer: HTMLElement;
  backdrop: HTMLElement;
  closeBtn: HTMLButtonElement;
  resetBtn: HTMLButtonElement;
  tabButtons: HTMLButtonElement[];
  panels: Record<SettingsTabId, HTMLElement>;
  abbrevBackdrop: HTMLElement;
  abbrevModal: HTMLElement;
  abbrevModalTitle?: HTMLElement;
  abbrevModalCount: HTMLElement;
  abbrevModalHint?: HTMLElement;
  abbrevSelectAllBtn: HTMLButtonElement;
  abbrevSelectNoneBtn: HTMLButtonElement;
  abbrevList: HTMLElement;
  abbrevDoneBtn: HTMLButtonElement;
  omitPunctBackdrop?: HTMLElement;
  omitPunctModal?: HTMLElement;
  omitPunctModalTitle?: HTMLElement;
  omitPunctModalCount?: HTMLElement;
  omitPunctModalHint?: HTMLElement;
  omitPunctKeepEndingsBtn?: HTMLButtonElement;
  omitPunctSelectAllBtn?: HTMLButtonElement;
  omitPunctSelectNoneBtn?: HTMLButtonElement;
  omitPunctList?: HTMLElement;
  omitPunctDoneBtn?: HTMLButtonElement;
}

export interface SettingsDrawerCallbacks {
  onDeviceChange: (patch: Partial<DeviceSettings>) => void;
  onSyncedChange: (patch: Partial<SyncedSettings>) => void;
  onThreadChange: (patch: Partial<ListeningThread>) => void;
  onThreadPluginSettingChange: (key: string, value: SettingScalar) => void;
  onGlobalPluginSettingChange: (
    pluginId: string,
    key: string,
    value: SettingScalar,
  ) => void;
  onClearRemoteContent: () => void;
  onClearLocalImports: () => void;
  onResetAllLocalData: () => void;
  onReloadApp: () => void;
  onExportDiagnostics: () => void;
  onResetDefaults: () => void;
  onSwitchEdition?: (pluginId: string, workId: string) => void;
}

export interface SettingsDrawerState {
  device: DeviceSettings;
  synced: SyncedSettings;
  thread: ListeningThread | null;
  activePlugin: BootstrapPlugin | null;
  swStatusLabel: string;
  alignedEditions?: readonly LibraryWorkRecord[];
  activeWorkKey?: string;
  canonicalWorkId?: string;
  documentLanguage?: string;
}

export interface GuardedNumericSliderOptions {
  slider: HTMLInputElement;
  numberInput: HTMLInputElement;
  min: number;
  max: number;
  step: number;
  decimals?: number;
  onChange: (value: number) => void;
}

export interface GuardedNumericSliderBinding {
  setValue(value: number): void;
  setDisabled(disabled: boolean): void;
}

const TOUCH_DRAG_THRESHOLD_PX = 10;
const POST_TOUCH_SUPPRESS_MS = 450;

type TouchSliderMode = "idle" | "pending" | "dragging" | "cancelled";

/**
 * Pairs a range slider with a validated numeric entry box and defends against
 * accidental touch taps or vertical scrolls moving a range slider inside a
 * scrollable settings drawer.
 */
export function bindGuardedNumericSlider(
  options: GuardedNumericSliderOptions,
): GuardedNumericSliderBinding {
  const { slider, numberInput, min, max, step, decimals = 0, onChange } =
    options;
  const doc = slider.ownerDocument;
  let lastSyncedValue = parseClampedSteppedNumber(
    slider.value || String(min),
    min,
    max,
    step,
    min,
    decimals,
  );
  let lastSyncedText =
    decimals > 0 ? lastSyncedValue.toFixed(decimals) : String(lastSyncedValue);
  let touchMode: TouchSliderMode = "idle";
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startSliderValue = lastSyncedText;
  let latestNativeValue = lastSyncedText;
  let suppressUntilMs = 0;

  const formatValue = (value: number): string =>
    decimals > 0 ? value.toFixed(decimals) : String(value);

  const syncDom = (value: number): void => {
    const normalized = parseClampedSteppedNumber(
      String(value),
      min,
      max,
      step,
      lastSyncedValue,
      decimals,
    );
    const formatted = formatValue(normalized);
    lastSyncedValue = normalized;
    lastSyncedText = formatted;
    if (slider.value !== formatted) {
      slider.value = formatted;
    }
    if (doc.activeElement !== numberInput && numberInput.value !== formatted) {
      numberInput.value = formatted;
    }
  };

  const applySliderValue = (rawNum: number): void => {
    const next = parseClampedSteppedNumber(
      String(rawNum),
      min,
      max,
      step,
      lastSyncedValue,
      decimals,
    );
    const changed = next !== lastSyncedValue;
    syncDom(next);
    if (numberInput.value !== lastSyncedText) {
      numberInput.value = lastSyncedText;
    }
    if (changed) {
      onChange(next);
    }
  };

  const restoreIfSuppressed = (event?: Event): boolean => {
    if (touchMode !== "cancelled" && performance.now() >= suppressUntilMs) {
      return false;
    }
    event?.preventDefault();
    event?.stopPropagation();
    slider.value = startSliderValue;
    return true;
  };

  const resetTouchState = (shouldSuppressTap: boolean): void => {
    if (touchMode === "pending" || touchMode === "cancelled") {
      if (shouldSuppressTap) {
        suppressUntilMs = performance.now() + POST_TOUCH_SUPPRESS_MS;
      }
      slider.value = startSliderValue;
    }
    touchMode = "idle";
    activePointerId = null;
  };

  slider.addEventListener("pointerdown", (rawEvent) => {
    const ev = rawEvent as Partial<PointerEvent>;
    if (ev.pointerType !== "touch" || slider.disabled) {
      return;
    }
    activePointerId = ev.pointerId ?? 0;
    startX = ev.clientX ?? 0;
    startY = ev.clientY ?? 0;
    startSliderValue = lastSyncedText;
    latestNativeValue = slider.value || lastSyncedText;
    touchMode = "pending";
    suppressUntilMs = 0;
  });

  slider.addEventListener("pointermove", (rawEvent) => {
    const ev = rawEvent as Partial<PointerEvent>;
    if (touchMode !== "pending") {
      return;
    }
    const pointerId = ev.pointerId ?? 0;
    if (activePointerId !== null && pointerId !== activePointerId) {
      return;
    }
    const dx = Math.abs((ev.clientX ?? 0) - startX);
    const dy = Math.abs((ev.clientY ?? 0) - startY);
    if (dy >= TOUCH_DRAG_THRESHOLD_PX && dy > dx) {
      touchMode = "cancelled";
      slider.value = startSliderValue;
      suppressUntilMs = performance.now() + POST_TOUCH_SUPPRESS_MS;
    } else if (dx >= TOUCH_DRAG_THRESHOLD_PX && dx > dy) {
      touchMode = "dragging";
      if (latestNativeValue !== startSliderValue) {
        slider.value = latestNativeValue;
        applySliderValue(Number(latestNativeValue));
      }
    }
  });

  slider.addEventListener("pointerup", (rawEvent) => {
    const ev = rawEvent as Partial<PointerEvent>;
    const pointerId = ev.pointerId ?? 0;
    if (activePointerId !== null && pointerId !== activePointerId) {
      return;
    }
    resetTouchState(true);
  });

  slider.addEventListener("pointercancel", (rawEvent) => {
    const ev = rawEvent as Partial<PointerEvent>;
    const pointerId = ev.pointerId ?? 0;
    if (activePointerId !== null && pointerId !== activePointerId) {
      return;
    }
    resetTouchState(true);
  });

  slider.addEventListener("input", (event) => {
    if (touchMode === "pending") {
      latestNativeValue = slider.value;
      slider.value = startSliderValue;
      return;
    }
    if (restoreIfSuppressed(event)) {
      return;
    }
    applySliderValue(Number(slider.value));
  });

  slider.addEventListener("change", (event) => {
    restoreIfSuppressed(event);
  });

  slider.addEventListener("click", (event) => {
    restoreIfSuppressed(event);
  });

  const commitNumberInput = (): void => {
    const parsed = parseClampedSteppedNumber(
      numberInput.value,
      min,
      max,
      step,
      lastSyncedValue,
      decimals,
    );
    const changed = parsed !== lastSyncedValue;
    const formatted = formatValue(parsed);
    lastSyncedValue = parsed;
    lastSyncedText = formatted;
    slider.value = formatted;
    numberInput.value = formatted;
    if (changed) {
      onChange(parsed);
    }
  };

  numberInput.addEventListener("focus", () => {
    numberInput.select?.();
  });

  numberInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitNumberInput();
      numberInput.blur?.();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      numberInput.value = lastSyncedText;
      numberInput.blur?.();
    }
  });

  numberInput.addEventListener("blur", () => {
    commitNumberInput();
  });

  return {
    setValue(value: number): void {
      syncDom(value);
    },
    setDisabled(disabled: boolean): void {
      slider.disabled = disabled;
      numberInput.disabled = disabled;
    },
  };
}

interface SelectBinding {
  rowEl: HTMLElement;
  labelEl: HTMLLabelElement;
  selectEl: HTMLSelectElement;
  setOptions(options: Array<{ value: string; label: string }>): void;
  setValue(value: string): void;
}

interface SliderControlRow {
  row: HTMLElement;
  labelEl: HTMLLabelElement;
  unitEl: HTMLElement;
  numberInput: HTMLInputElement;
  sliderInput: HTMLInputElement;
  hintEl?: HTMLElement;
  binding: GuardedNumericSliderBinding;
  setDisabled(disabled: boolean): void;
}

interface CheckboxControlRow {
  row: HTMLElement;
  labelEl: HTMLLabelElement;
  inputEl: HTMLInputElement;
  setDisabled(disabled: boolean): void;
}

interface SeparatorControlRow {
  labelEl: HTMLLabelElement;
  inputEl: HTMLInputElement;
  applyBtn: HTMLButtonElement;
  errorEl: HTMLElement;
  hintEl?: HTMLElement;
  setValue(value: string): void;
  refreshError(): void;
}

function setSelectValueSafe(selectEl: HTMLSelectElement, value: string): void {
  let target: HTMLOptionElement | null = null;
  for (const opt of [...selectEl.options]) {
    if (opt.value === value) {
      target = opt;
    } else {
      opt.selected = false;
    }
  }
  if (target) {
    target.selected = true;
  }
}

function getSelectValueSafe(selectEl: HTMLSelectElement): string {
  const selectedOpt = [...selectEl.options].find((opt) => opt.selected);
  return selectedOpt ? selectedOpt.value : selectEl.value;
}

function setElementDisabled(
  container: HTMLElement,
  controls: Array<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>,
  disabled: boolean,
): void {
  for (const el of controls) {
    el.disabled = disabled;
  }
  container.classList.toggle("setting-row-disabled", disabled);
}

function createScopeHeading(doc: Document, parent: HTMLElement): HTMLElement {
  const h = doc.createElement("h3");
  h.className = "scope-heading";
  parent.appendChild(h);
  return h;
}

function createGuardedSliderRow(
  doc: Document,
  parent: HTMLElement,
  opts: {
    sliderId: string;
    numberId: string;
    numberAriaLabel: string;
    min: number;
    max: number;
    step: number;
    decimals?: number;
    unit: string;
    withHint?: boolean;
    onChange: (value: number) => void;
  },
): SliderControlRow {
  const row = doc.createElement("div");
  row.className = "setting-row";

  const labelLine = doc.createElement("div");
  labelLine.className = "setting-label-line";

  const labelEl = doc.createElement("label");
  labelEl.htmlFor = opts.sliderId;
  labelEl.setAttribute("for", opts.sliderId);

  const numGroup = doc.createElement("span");
  numGroup.className = "setting-number-group";

  const numberInput = doc.createElement("input");
  numberInput.id = opts.numberId;
  numberInput.type = "text";
  numberInput.inputMode = opts.decimals && opts.decimals > 0 ? "decimal" : "numeric";
  numberInput.className = "setting-number-input";
  numberInput.setAttribute("aria-label", opts.numberAriaLabel);

  const unitEl = doc.createElement("span");
  unitEl.className = "setting-unit";
  unitEl.textContent = opts.unit;

  numGroup.append(numberInput, unitEl);
  labelLine.append(labelEl, numGroup);

  const sliderInput = doc.createElement("input");
  sliderInput.id = opts.sliderId;
  sliderInput.type = "range";
  sliderInput.min = String(opts.min);
  sliderInput.max = String(opts.max);
  sliderInput.step = String(opts.step);
  sliderInput.value = String(opts.min);

  row.append(labelLine, sliderInput);

  let hintEl: HTMLElement | undefined;
  if (opts.withHint) {
    hintEl = doc.createElement("p");
    hintEl.className = "setting-hint";
    hintEl.hidden = true;
    row.appendChild(hintEl);
  }

  parent.appendChild(row);

  const binding = bindGuardedNumericSlider({
    slider: sliderInput,
    numberInput,
    min: opts.min,
    max: opts.max,
    step: opts.step,
    ...(opts.decimals !== undefined ? { decimals: opts.decimals } : {}),
    onChange: opts.onChange,
  });

  return {
    row,
    labelEl,
    unitEl,
    numberInput,
    sliderInput,
    ...(hintEl ? { hintEl } : {}),
    binding,
    setDisabled(disabled: boolean): void {
      binding.setDisabled(disabled);
      row.classList.toggle("setting-row-disabled", disabled);
    },
  };
}

function createSelectRow(
  doc: Document,
  parent: HTMLElement,
  id: string,
  options: Array<{ value: string; label: string }>,
  onChange: (value: string) => void,
): SelectBinding {
  const row = doc.createElement("div");
  row.className = "setting-row setting-inline-select";

  const labelEl = doc.createElement("label");
  labelEl.htmlFor = id;
  labelEl.setAttribute("for", id);

  const selectEl = doc.createElement("select");
  selectEl.id = id;

  const populate = (items: Array<{ value: string; label: string }>): void => {
    const selectedVal = [...selectEl.options].find((o) => o.selected)?.value;
    selectEl.textContent = "";
    for (const item of items) {
      const opt = doc.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      if (item.value === selectedVal) {
        opt.selected = true;
      }
      selectEl.appendChild(opt);
    }
  };
  populate(options);

  selectEl.addEventListener("change", () => {
    const selectedOpt = [...selectEl.options].find((o) => o.selected);
    const val = selectedOpt ? selectedOpt.value : selectEl.value;
    onChange(val);
  });

  row.append(labelEl, selectEl);
  parent.appendChild(row);

  return {
    rowEl: row,
    labelEl,
    selectEl,
    setOptions: populate,
    setValue(value: string): void {
      setSelectValueSafe(selectEl, value);
    },
  };
}

function createCheckboxRow(
  doc: Document,
  parent: HTMLElement,
  id: string,
  extraRowClass: string | null,
  onChange: (checked: boolean) => void,
): CheckboxControlRow {
  const row = doc.createElement("div");
  row.className = extraRowClass
    ? `setting-row ${extraRowClass}`
    : "setting-row";

  const labelWrap = doc.createElement("label");
  labelWrap.className = "setting-inline-toggle";
  labelWrap.htmlFor = id;
  labelWrap.setAttribute("for", id);

  const inputEl = doc.createElement("input");
  inputEl.id = id;
  inputEl.type = "checkbox";

  const labelEl = doc.createElement("span") as unknown as HTMLLabelElement;
  inputEl.addEventListener("change", () => onChange(inputEl.checked));

  labelWrap.append(inputEl, labelEl);
  row.appendChild(labelWrap);
  parent.appendChild(row);

  return {
    row,
    labelEl,
    inputEl,
    setDisabled(disabled: boolean): void {
      inputEl.disabled = disabled;
      row.classList.toggle("setting-row-disabled", disabled);
    },
  };
}

const PUNCTUATION_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  ".": ["Period", "Punto"],
  ",": ["Comma", "Coma"],
  "?": ["Question mark", "Signo de interrogación"],
  "'": ["Apostrophe", "Apóstrofo"],
  "!": ["Exclamation mark", "Signo de exclamación"],
  "/": ["Slash", "Barra"],
  "(": ["Left parenthesis", "Paréntesis izquierdo"],
  ")": ["Right parenthesis", "Paréntesis derecho"],
  "&": ["Ampersand", "Signo &"],
  ":": ["Colon", "Dos puntos"],
  ";": ["Semicolon", "Punto y coma"],
  "=": ["Equals sign", "Signo igual"],
  "+": ["Plus sign", "Signo más"],
  "-": ["Hyphen / dash", "Guion"],
  "_": ["Underscore", "Guion bajo"],
  '"': ["Quotation mark", "Comillas"],
  $: ["Dollar sign", "Signo dólar"],
  "@": ["At sign", "Arroba"],
};

function getPunctuationLabel(ch: string, isEs: boolean): string {
  const pair = PUNCTUATION_LABELS[ch];
  if (!pair) return ch;
  return isEs ? pair[1] : pair[0];
}

export class SettingsDrawerController {
  private activeTab: SettingsTabId = "cw";
  private state: SettingsDrawerState | null = null;
  private currentLocale: AppLocale = getLocale("en");
  private modalBoxes: Array<{ id: string; checkbox: HTMLInputElement }> = [];
  private modalLang = "en";
  private omitPunctBoxes: Array<{
    ch: string;
    checkbox: HTMLInputElement;
    select: HTMLSelectElement;
  }> = [];
  private selectedAbbrevLang: string | null = null;
  private lastContextAbbrevLang: string | null = null;

  // CW panel controls
  private readonly cwThreadHeading: HTMLElement;
  private readonly cwSyncedHeading: HTMLElement;
  private readonly cwDeviceHeading: HTMLElement;
  private readonly wpmControl: SliderControlRow;
  private readonly trainingSpaceControl: CheckboxControlRow;
  private readonly effectiveWpmControl: SliderControlRow;
  private readonly extraWordSpaceControl: SliderControlRow;
  private readonly pitchControl: SliderControlRow;
  private readonly toneShapeControl: SelectBinding;
  private readonly toneRampControl: SliderControlRow;
  private readonly audioBackendControl: SelectBinding;
  private readonly volumeControl: SliderControlRow;

  // Text panel controls
  private readonly textThreadHeading: HTMLElement;
  private readonly textSyncedHeading: HTMLElement;
  private readonly textDisplayControl: SelectBinding;
  private readonly wordExposeDelayControl: SliderControlRow;
  private readonly exposeLeadControl: SliderControlRow;
  private readonly autoAdvanceRow: HTMLElement;
  private readonly autoAdvanceCheck: HTMLInputElement;
  private readonly autoAdvanceLabel: HTMLElement;
  private readonly autoAdvanceMaxGroup: HTMLElement;
  private readonly autoAdvanceMaxLabel: HTMLElement;
  private readonly autoAdvanceMaxInput: HTMLInputElement;
  private readonly autoAdvanceUnitEl: HTMLElement;
  private readonly autoAdvanceHintEl: HTMLElement;
  private readonly paragraphSepControl: SeparatorControlRow;
  private readonly poetrySepControl: SeparatorControlRow;
  private readonly cwAbbrevRow: HTMLElement;
  private readonly cwAbbrevToggleCheck: HTMLInputElement;
  private readonly cwAbbrevToggleLabel: HTMLElement;
  private readonly cwAbbrevLangSelect: HTMLSelectElement;
  private readonly cwAbbrevConfigureBtn: HTMLButtonElement;
  private readonly cwAbbrevShowControl: CheckboxControlRow;
  private readonly cwAbbrevUnsupportedEl: HTMLElement;
  private readonly omitPunctRow: HTMLElement;
  private readonly omitPunctToggleCheck: HTMLInputElement;
  private readonly omitPunctToggleLabel: HTMLElement;
  private readonly omitPunctConfigureBtn: HTMLButtonElement;

  // Source panel controls
  private readonly editionControl: SelectBinding;
  private readonly srcPluginSettingsContainer: HTMLElement;

  // Style panel controls
  private readonly styleThreadHeading: HTMLElement;
  private readonly languageControl: SelectBinding;
  private readonly styleDeviceHeading: HTMLElement;
  private readonly themeControl: SelectBinding;
  private readonly fontFamilyControl: SelectBinding;
  private readonly fontSizeControl: SliderControlRow;
  private readonly wakeLockControl: CheckboxControlRow;

  // Sys panel controls
  private readonly sysDeviceHeading: HTMLElement;
  private readonly swStatusLine: HTMLElement;
  private readonly sysButtons: {
    reloadApp: { btn: HTMLButtonElement; help: HTMLElement };
    clearRemote: {
      btn: HTMLButtonElement;
      help: HTMLElement;
      statusEl: HTMLElement;
      updateConfirmText: (prompt: string, confirmLabel: string, cancelLabel: string) => void;
      disarm: () => void;
      clearStatus: () => void;
    };
    clearLocal: {
      btn: HTMLButtonElement;
      help: HTMLElement;
      statusEl: HTMLElement;
      updateConfirmText: (prompt: string, confirmLabel: string, cancelLabel: string) => void;
      disarm: () => void;
      clearStatus: () => void;
    };
    resetAll: {
      btn: HTMLButtonElement;
      help: HTMLElement;
      statusEl: HTMLElement;
      updateConfirmText: (prompt: string, confirmLabel: string, cancelLabel: string) => void;
      disarm: () => void;
      clearStatus: () => void;
    };
    exportDiag: { btn: HTMLButtonElement; help: HTMLElement };
  };

  constructor(
    private readonly el: SettingsDrawerElements,
    private readonly cb: SettingsDrawerCallbacks,
  ) {
    this.el.closeBtn.addEventListener("click", () => this.close());
    this.el.backdrop.addEventListener("click", () => this.close());
    this.el.resetBtn.addEventListener("click", () => this.cb.onResetDefaults());

    for (const btn of this.el.tabButtons) {
      btn.addEventListener("click", () => {
        const tab = btn.dataset["settingsTab"] as SettingsTabId | undefined;
        if (tab) this.selectTab(tab);
      });
    }

    this.el.abbrevBackdrop.addEventListener("click", () =>
      this.commitAndCloseAbbrevModal(),
    );
    this.el.abbrevModal.addEventListener("click", (event) => {
      if (event.target === this.el.abbrevModal) {
        this.commitAndCloseAbbrevModal();
      }
    });
    this.el.abbrevDoneBtn.addEventListener("click", () =>
      this.commitAndCloseAbbrevModal(),
    );
    this.el.abbrevSelectAllBtn.addEventListener("click", () => {
      for (const box of this.modalBoxes) box.checkbox.checked = true;
      this.updateAbbrevModalCount();
    });
    this.el.abbrevSelectNoneBtn.addEventListener("click", () => {
      for (const box of this.modalBoxes) box.checkbox.checked = false;
      this.updateAbbrevModalCount();
    });

    this.el.omitPunctBackdrop?.addEventListener("click", () =>
      this.commitAndCloseOmitPunctModal(),
    );
    this.el.omitPunctModal?.addEventListener("click", (event) => {
      if (event.target === this.el.omitPunctModal) {
        this.commitAndCloseOmitPunctModal();
      }
    });
    this.el.omitPunctDoneBtn?.addEventListener("click", () =>
      this.commitAndCloseOmitPunctModal(),
    );
    this.el.omitPunctKeepEndingsBtn?.addEventListener("click", () => {
      for (const box of this.omitPunctBoxes) {
        box.checkbox.checked =
          box.ch !== "." &&
          box.ch !== "," &&
          box.ch !== "?" &&
          box.ch !== "!" &&
          box.ch !== "/";
      }
      this.updateOmitPunctModalCount();
    });
    this.el.omitPunctSelectAllBtn?.addEventListener("click", () => {
      for (const box of this.omitPunctBoxes) box.checkbox.checked = true;
      this.updateOmitPunctModalCount();
    });
    this.el.omitPunctSelectNoneBtn?.addEventListener("click", () => {
      for (const box of this.omitPunctBoxes) box.checkbox.checked = false;
      this.updateOmitPunctModalCount();
    });

    const cwPanel = this.el.panels.cw;
    const cwDoc = cwPanel.ownerDocument;
    cwPanel.textContent = "";
    this.cwThreadHeading = createScopeHeading(cwDoc, cwPanel);
    this.wpmControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-wpm",
      numberId: "wpm-value",
      numberAriaLabel: "Speed in WPM",
      min: 5,
      max: 60,
      step: 1,
      unit: "WPM",
      onChange: (wpm) => this.cb.onThreadChange({ wpm }),
    });
    this.trainingSpaceControl = createCheckboxRow(
      cwDoc,
      cwPanel,
      "set-training-space",
      null,
      (trainingSpaceEnabled) =>
        this.cb.onThreadChange({ trainingSpaceEnabled }),
    );
    this.effectiveWpmControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-eff-wpm",
      numberId: "effective-wpm-value",
      numberAriaLabel: "Effective WPM",
      min: 5,
      max: 60,
      step: 1,
      unit: "WPM",
      withHint: true,
      onChange: (effectiveWpm) => this.cb.onThreadChange({ effectiveWpm }),
    });
    this.extraWordSpaceControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-extra-word-space",
      numberId: "additional-word-space-value",
      numberAriaLabel: "Additional word space in ms",
      min: 0,
      max: 3000,
      step: 50,
      unit: "ms",
      onChange: (additionalWordSpaceMs) =>
        this.cb.onThreadChange({ additionalWordSpaceMs }),
    });

    this.cwSyncedHeading = createScopeHeading(cwDoc, cwPanel);
    this.pitchControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-pitch",
      numberId: "pitch-value",
      numberAriaLabel: "Pitch in Hz",
      min: 300,
      max: 1200,
      step: 10,
      unit: "Hz",
      onChange: (pitchHz) => this.cb.onSyncedChange({ pitchHz }),
    });
    this.toneShapeControl = createSelectRow(
      cwDoc,
      cwPanel,
      "set-tone-shape",
      [
        { value: "sine", label: "Pure Sine" },
        { value: "warm", label: "Warm" },
        { value: "rich", label: "Rich" },
      ],
      (val) => this.cb.onSyncedChange({ toneShape: val as ToneShape }),
    );
    this.toneRampControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-ramp-ms",
      numberId: "tone-ramp-value",
      numberAriaLabel: "Tone rise/fall duration in ms",
      min: 1,
      max: 25,
      step: 0.5,
      decimals: 1,
      unit: "ms",
      withHint: true,
      onChange: (toneRampMs) => this.cb.onSyncedChange({ toneRampMs }),
    });

    this.cwDeviceHeading = createScopeHeading(cwDoc, cwPanel);
    this.volumeControl = createGuardedSliderRow(cwDoc, cwPanel, {
      sliderId: "set-volume-pct",
      numberId: "volume-value",
      numberAriaLabel: "Volume percentage",
      min: 0,
      max: 100,
      step: 1,
      unit: "%",
      onChange: (pct) => this.cb.onDeviceChange({ volume: pct / 100 }),
    });

    // Build Text tab once
    const textPanel = this.el.panels.text;
    const textDoc = textPanel.ownerDocument;
    textPanel.textContent = "";
    this.textThreadHeading = createScopeHeading(textDoc, textPanel);
    this.textDisplayControl = createSelectRow(
      textDoc,
      textPanel,
      "set-text-display",
      [
        { value: "after", label: "After playing" },
        { value: "before", label: "Before playing" },
        { value: "never", label: "Never (hide text)" },
      ],
      (mode) => {
        if (mode === "never") {
          this.cb.onThreadChange({ hideText: true });
        } else {
          this.cb.onThreadChange({
            hideText: false,
            exposeWordBeforePlaying: mode === "before",
          });
        }
      },
    );
    this.wordExposeDelayControl = createGuardedSliderRow(textDoc, textPanel, {
      sliderId: "set-expose-delay",
      numberId: "word-expose-delay-value",
      numberAriaLabel: "Word expose delay in ms",
      min: 0,
      max: 2000,
      step: 25,
      unit: "ms",
      onChange: (wordExposeDelayMs) =>
        this.cb.onThreadChange({ wordExposeDelayMs }),
    });
    this.exposeLeadControl = createGuardedSliderRow(textDoc, textPanel, {
      sliderId: "set-expose-lead",
      numberId: "expose-lead-value",
      numberAriaLabel: "Expose lead in ms",
      min: 0,
      max: 2000,
      step: 25,
      unit: "ms",
      onChange: (wordExposeLeadMs) =>
        this.cb.onThreadChange({ wordExposeLeadMs }),
    });

    // Auto-Advance row
    this.autoAdvanceRow = textDoc.createElement("div");
    this.autoAdvanceRow.className = "setting-row";
    const autoTopLine = textDoc.createElement("div");
    autoTopLine.className = "setting-label-line";
    const autoToggleWrap = textDoc.createElement("label");
    autoToggleWrap.className = "setting-inline-toggle";
    autoToggleWrap.htmlFor = "set-auto-advance";
    autoToggleWrap.setAttribute("for", "set-auto-advance");
    this.autoAdvanceCheck = textDoc.createElement("input");
    this.autoAdvanceCheck.id = "set-auto-advance";
    this.autoAdvanceCheck.type = "checkbox";
    this.autoAdvanceLabel = textDoc.createElement("span");
    autoToggleWrap.append(this.autoAdvanceCheck, this.autoAdvanceLabel);

    this.autoAdvanceMaxGroup = textDoc.createElement("span");
    this.autoAdvanceMaxGroup.className = "setting-number-group";
    this.autoAdvanceMaxLabel = textDoc.createElement("span");
    this.autoAdvanceMaxLabel.className = "setting-unit";
    this.autoAdvanceMaxInput = textDoc.createElement("input");
    this.autoAdvanceMaxInput.id = "set-auto-advance-max";
    this.autoAdvanceMaxInput.type = "text";
    this.autoAdvanceMaxInput.inputMode = "numeric";
    this.autoAdvanceMaxInput.className = "setting-number-input";
    this.autoAdvanceUnitEl = textDoc.createElement("span");
    this.autoAdvanceUnitEl.className = "setting-unit";
    this.autoAdvanceMaxGroup.append(
      this.autoAdvanceMaxLabel,
      this.autoAdvanceMaxInput,
      this.autoAdvanceUnitEl,
    );
    autoTopLine.append(autoToggleWrap, this.autoAdvanceMaxGroup);
    this.autoAdvanceHintEl = textDoc.createElement("p");
    this.autoAdvanceHintEl.className = "setting-hint";
    this.autoAdvanceRow.append(autoTopLine, this.autoAdvanceHintEl);
    textPanel.appendChild(this.autoAdvanceRow);

    this.autoAdvanceCheck.addEventListener("change", () =>
      this.cb.onThreadChange({ autoAdvance: this.autoAdvanceCheck.checked }),
    );
    const commitAutoMax = (): void => {
      const current = this.getEffectiveThreadPrefs()?.autoAdvanceMaxUnits ?? 1;
      const next = parseClampedSteppedNumber(
        this.autoAdvanceMaxInput.value,
        0,
        50,
        1,
        current,
      );
      this.autoAdvanceMaxInput.value = String(next);
      if (next !== current) {
        this.cb.onThreadChange({ autoAdvanceMaxUnits: next });
      }
    };
    this.autoAdvanceMaxInput.addEventListener("focus", () =>
      this.autoAdvanceMaxInput.select?.(),
    );
    this.autoAdvanceMaxInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitAutoMax();
        this.autoAdvanceMaxInput.blur?.();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const current = this.getEffectiveThreadPrefs()?.autoAdvanceMaxUnits ?? 1;
        this.autoAdvanceMaxInput.value = String(current);
        this.autoAdvanceMaxInput.blur?.();
      }
    });
    this.autoAdvanceMaxInput.addEventListener("blur", commitAutoMax);

    // Synced Text controls
    this.textSyncedHeading = createScopeHeading(textDoc, textPanel);
    this.paragraphSepControl = this.createSeparatorControl(
      textDoc,
      textPanel,
      "set-para-sep",
      "set-para-sep-apply",
      true,
      validateParagraphSeparator,
      "paragraph",
      (paragraphSeparator) => this.cb.onSyncedChange({ paragraphSeparator }),
    );
    this.poetrySepControl = this.createSeparatorControl(
      textDoc,
      textPanel,
      "set-poetry-sep",
      "set-poetry-sep-apply",
      false,
      validatePoetryLineSeparator,
      "poetry",
      (poetryLineSeparator) =>
        this.cb.onSyncedChange({ poetryLineSeparator }),
    );

    // CW Abbreviations toggle + language selector + Configure button + Show abbreviated sub-toggle
    this.cwAbbrevRow = textDoc.createElement("div");
    this.cwAbbrevRow.className = "setting-row";
    const abbrevLine = textDoc.createElement("div");
    abbrevLine.className = "setting-label-line setting-abbrev-line";
    const abbrevToggleLabel = textDoc.createElement("label");
    abbrevToggleLabel.className = "setting-inline-toggle";
    abbrevToggleLabel.htmlFor = "set-cw-abbr-lang-enabled";
    abbrevToggleLabel.setAttribute("for", "set-cw-abbr-lang-enabled");
    this.cwAbbrevToggleCheck = textDoc.createElement("input");
    this.cwAbbrevToggleCheck.id = "set-cw-abbr-lang-enabled";
    this.cwAbbrevToggleCheck.type = "checkbox";
    this.cwAbbrevToggleLabel = textDoc.createElement("span");
    abbrevToggleLabel.append(
      this.cwAbbrevToggleCheck,
      this.cwAbbrevToggleLabel,
    );
    const abbrevControls = textDoc.createElement("div");
    abbrevControls.className = "setting-abbrev-controls";
    this.cwAbbrevLangSelect = textDoc.createElement("select");
    this.cwAbbrevLangSelect.id = "set-cw-abbr-lang";
    this.cwAbbrevLangSelect.className = "setting-compact-select";
    this.cwAbbrevConfigureBtn = textDoc.createElement("button");
    this.cwAbbrevConfigureBtn.id = "cw-abbreviations-configure-btn";
    this.cwAbbrevConfigureBtn.type = "button";
    this.cwAbbrevConfigureBtn.className = "setting-action-btn";
    abbrevControls.append(this.cwAbbrevLangSelect, this.cwAbbrevConfigureBtn);
    abbrevLine.append(abbrevToggleLabel, abbrevControls);
    this.cwAbbrevRow.appendChild(abbrevLine);

    this.cwAbbrevShowControl = createCheckboxRow(
      textDoc,
      this.cwAbbrevRow,
      "set-cw-abbr-show",
      "setting-subtoggle",
      (cwAbbreviationsShowInTranscript) =>
        this.cb.onSyncedChange({ cwAbbreviationsShowInTranscript }),
    );
    this.cwAbbrevUnsupportedEl = textDoc.createElement("p");
    this.cwAbbrevUnsupportedEl.id = "cw-abbreviations-unsupported";
    this.cwAbbrevUnsupportedEl.className = "setting-hint";
    this.cwAbbrevUnsupportedEl.hidden = true;
    this.cwAbbrevRow.appendChild(this.cwAbbrevUnsupportedEl);
    textPanel.appendChild(this.cwAbbrevRow);

    this.cwAbbrevLangSelect.addEventListener("change", () => {
      if (!this.state) return;
      this.selectedAbbrevLang = normalizeAbbreviationLanguage(
        getSelectValueSafe(this.cwAbbrevLangSelect),
      );
      this.syncControls(this.state);
    });
    this.cwAbbrevToggleCheck.addEventListener("change", () => {
      const st = this.state;
      if (!st) return;
      const lang = this.getAbbrevEditorLanguage(st);
      const current = getAbbreviationSettingsForLanguage(
        st.synced.cwAbbreviationsByLanguage,
        lang,
      );
      this.cb.onSyncedChange({
        cwAbbreviationsByLanguage: withAbbreviationSettingsForLanguage(
          st.synced.cwAbbreviationsByLanguage,
          lang,
          { ...current, enabled: this.cwAbbrevToggleCheck.checked },
        ),
      });
    });
    this.cwAbbrevConfigureBtn.addEventListener("click", () =>
      this.openAbbrevModal(),
    );

    // Omit punctuation (word tokens only; does not apply to headers or separators)
    this.omitPunctRow = textDoc.createElement("div");
    this.omitPunctRow.className = "setting-row";
    const omitPunctLine = textDoc.createElement("div");
    omitPunctLine.className = "setting-label-line setting-abbrev-line";
    const omitPunctToggleWrap = textDoc.createElement("label");
    omitPunctToggleWrap.className = "setting-inline-toggle";
    omitPunctToggleWrap.htmlFor = "set-omit-punct-toggle";
    omitPunctToggleWrap.setAttribute("for", "set-omit-punct-toggle");
    this.omitPunctToggleCheck = textDoc.createElement("input");
    this.omitPunctToggleCheck.id = "set-omit-punct-toggle";
    this.omitPunctToggleCheck.type = "checkbox";
    this.omitPunctToggleLabel = textDoc.createElement("span");
    this.omitPunctToggleLabel.textContent = "Omit some punctuation";
    omitPunctToggleWrap.append(
      this.omitPunctToggleCheck,
      this.omitPunctToggleLabel,
    );
    const omitPunctControls = textDoc.createElement("div");
    omitPunctControls.className = "setting-abbrev-controls";
    this.omitPunctConfigureBtn = textDoc.createElement("button");
    this.omitPunctConfigureBtn.id = "set-omit-punct-configure";
    this.omitPunctConfigureBtn.type = "button";
    this.omitPunctConfigureBtn.className = "setting-action-btn";
    this.omitPunctConfigureBtn.textContent = "Configure (0)";
    omitPunctControls.appendChild(this.omitPunctConfigureBtn);
    omitPunctLine.append(omitPunctToggleWrap, omitPunctControls);
    this.omitPunctRow.appendChild(omitPunctLine);
    textPanel.appendChild(this.omitPunctRow);

    this.omitPunctToggleCheck.addEventListener("change", () => {
      this.cb.onSyncedChange({
        omitPunctuationEnabled: this.omitPunctToggleCheck.checked,
      });
    });
    this.omitPunctConfigureBtn.addEventListener("click", () =>
      this.openOmitPunctModal(),
    );

    // Source panel
    const srcPanel = this.el.panels.src;
    const srcDoc = srcPanel.ownerDocument;
    srcPanel.textContent = "";
    this.editionControl = createSelectRow(
      srcDoc,
      srcPanel,
      "set-edition",
      [],
      (val) => {
        const parts = val.split("\u0000");
        if (parts.length === 2 && parts[0] && parts[1]) {
          this.cb.onSwitchEdition?.(parts[0], parts[1]);
        }
      },
    );
    this.editionControl.rowEl.hidden = true;
    this.srcPluginSettingsContainer = srcDoc.createElement("div");
    srcPanel.appendChild(this.srcPluginSettingsContainer);

    // Style panel
    const stylePanel = this.el.panels.style;
    const styleDoc = stylePanel.ownerDocument;
    stylePanel.textContent = "";
    this.styleThreadHeading = createScopeHeading(styleDoc, stylePanel);
    this.languageControl = createSelectRow(
      styleDoc,
      stylePanel,
      "set-language",
      [
        { value: "en", label: "English" },
        { value: "es", label: "Español" },
      ],
      (language) => this.cb.onThreadChange({ language }),
    );
    this.styleDeviceHeading = createScopeHeading(styleDoc, stylePanel);
    this.themeControl = createSelectRow(
      styleDoc,
      stylePanel,
      "set-theme",
      [
        { value: "system", label: "System" },
        { value: "dark", label: "Dark" },
        { value: "light", label: "Light" },
      ],
      (val) => this.cb.onDeviceChange({ theme: val as ThemeMode }),
    );
    this.fontFamilyControl = createSelectRow(
      styleDoc,
      stylePanel,
      "set-font-family",
      [
        { value: "ui-monospace, monospace", label: "Monospace" },
        { value: "system-ui, sans-serif", label: "Sans-serif" },
        { value: "Georgia, serif", label: "Serif" },
      ],
      (fontFamily) => this.cb.onDeviceChange({ fontFamily }),
    );
    this.fontSizeControl = createGuardedSliderRow(styleDoc, stylePanel, {
      sliderId: "set-font-size",
      numberId: "font-size-value",
      numberAriaLabel: "Font size in pixels",
      min: 14,
      max: 36,
      step: 1,
      unit: "px",
      onChange: (fontSizePx) => this.cb.onDeviceChange({ fontSizePx }),
    });

    // Sys panel
    const sysPanel = this.el.panels.sys;
    const sysDoc = sysPanel.ownerDocument;
    sysPanel.textContent = "";
    this.sysDeviceHeading = createScopeHeading(sysDoc, sysPanel);
    this.audioBackendControl = createSelectRow(
      sysDoc,
      sysPanel,
      "set-audio-backend",
      [
        { value: "web-audio", label: "Web Audio API (AudioContext)" },
        { value: "wav-audio", label: "Buffered Audio (<audio> WAV)" },
      ],
      (val) => this.cb.onDeviceChange({ audioBackend: val as AudioBackend }),
    );
    this.wakeLockControl = createCheckboxRow(
      sysDoc,
      sysPanel,
      "set-wake-lock",
      null,
      (wakeLockEnabled) => this.cb.onDeviceChange({ wakeLockEnabled }),
    );
    this.swStatusLine = sysDoc.createElement("p");
    this.swStatusLine.className = "field-help";
    sysPanel.appendChild(this.swStatusLine);
    const actions = sysDoc.createElement("div");
    actions.className = "card-list";
    const makeSysCard = (
      id: string,
      fn: () => void,
    ): { btn: HTMLButtonElement; help: HTMLElement } => {
      const card = sysDoc.createElement("div");
      card.className = "card-item";
      const btn = sysDoc.createElement("button");
      btn.id = id;
      btn.type = "button";
      btn.addEventListener("click", fn);
      const help = sysDoc.createElement("p");
      help.className = "field-help";
      card.append(btn, help);
      actions.appendChild(card);
      return { btn, help };
    };
    const makeConfirmableSysCard = (
      id: string,
      getDoneStatus: () => string,
      fn: () => void,
    ) => {
      const card = sysDoc.createElement("div");
      card.className = "card-item";
      const btn = sysDoc.createElement("button");
      btn.id = id;
      btn.type = "button";
      const help = sysDoc.createElement("p");
      help.className = "field-help";
      const statusEl = sysDoc.createElement("p");
      statusEl.className = "field-help";
      statusEl.hidden = true;

      const confirmWrap = sysDoc.createElement("div");
      confirmWrap.hidden = true;
      const promptEl = sysDoc.createElement("p");
      const btnRow = sysDoc.createElement("div");
      btnRow.className = "banner-actions";
      const confirmBtn = sysDoc.createElement("button");
      confirmBtn.id = `${id}-confirm`;
      confirmBtn.type = "button";
      const cancelBtn = sysDoc.createElement("button");
      cancelBtn.id = `${id}-cancel`;
      cancelBtn.type = "button";
      btnRow.append(confirmBtn, cancelBtn);
      confirmWrap.append(promptEl, btnRow);

      const disarm = (): void => {
        confirmWrap.hidden = true;
        btn.hidden = false;
      };
      btn.addEventListener("click", () => {
        this.disarmSysConfirmations();
        statusEl.hidden = true;
        statusEl.textContent = "";
        btn.hidden = true;
        confirmWrap.hidden = false;
        cancelBtn.focus?.();
      });
      cancelBtn.addEventListener("click", () => {
        disarm();
        btn.focus?.();
      });
      confirmBtn.addEventListener("click", () => {
        disarm();
        statusEl.textContent = getDoneStatus();
        statusEl.hidden = false;
        fn();
      });

      card.append(btn, help, confirmWrap, statusEl);
      actions.appendChild(card);
      return {
        btn,
        help,
        statusEl,
        updateConfirmText: (
          prompt: string,
          confirmLabel: string,
          cancelLabel: string,
        ): void => {
          promptEl.textContent = prompt;
          confirmBtn.textContent = confirmLabel;
          cancelBtn.textContent = cancelLabel;
        },
        disarm,
        clearStatus: (): void => {
          statusEl.hidden = true;
          statusEl.textContent = "";
        },
      };
    };
    this.sysButtons = {
      reloadApp: makeSysCard("sys-reload-app-btn", () =>
        this.cb.onReloadApp(),
      ),
      clearRemote: makeConfirmableSysCard(
        "sys-clear-remote-btn",
        () =>
          this.currentLocale.langCode === "es"
            ? "Contenido remoto eliminado."
            : "Cleared remote content.",
        () => this.cb.onClearRemoteContent(),
      ),
      clearLocal: makeConfirmableSysCard(
        "sys-clear-local-btn",
        () =>
          this.currentLocale.langCode === "es"
            ? "Importaciones locales eliminadas."
            : "Cleared local imports.",
        () => this.cb.onClearLocalImports(),
      ),
      resetAll: makeConfirmableSysCard(
        "sys-reset-all-btn",
        () =>
          this.currentLocale.langCode === "es"
            ? "Restableciendo datos locales…"
            : "Resetting local data…",
        () => this.cb.onResetAllLocalData(),
      ),
      exportDiag: makeSysCard("sys-export-diag-btn", () =>
        this.cb.onExportDiagnostics(),
      ),
    };
    sysPanel.appendChild(actions);
  }

  private createSeparatorControl(
    doc: Document,
    parent: HTMLElement,
    inputId: string,
    applyId: string,
    withHint: boolean,
    validate: (raw: string) => SeparatorValidation,
    kind: "paragraph" | "poetry",
    onApply: (val: string) => void,
  ): SeparatorControlRow {
    const row = doc.createElement("div");
    row.className = "setting-row";
    const labelEl = doc.createElement("label");
    labelEl.htmlFor = inputId;
    labelEl.setAttribute("for", inputId);

    const group = doc.createElement("div");
    group.className = "inline-input-group";
    const inputEl = doc.createElement("input");
    inputEl.id = inputId;
    inputEl.type = "text";
    inputEl.maxLength = 32;
    const applyBtn = doc.createElement("button");
    applyBtn.id = applyId;
    applyBtn.type = "button";
    group.append(inputEl, applyBtn);

    const errorEl = doc.createElement("p");
    errorEl.className = "field-error";
    errorEl.hidden = true;

    row.append(labelEl, group);
    let hintEl: HTMLElement | undefined;
    if (withHint) {
      hintEl = doc.createElement("p");
      hintEl.className = "setting-hint";
      row.appendChild(hintEl);
    }
    row.appendChild(errorEl);
    parent.appendChild(row);

    const setErr = (msg: string | null): void => {
      if (msg) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
        inputEl.setAttribute("aria-invalid", "true");
      } else {
        errorEl.textContent = "";
        errorEl.hidden = true;
        inputEl.removeAttribute("aria-invalid");
      }
    };

    const apply = (): void => {
      const validation = validate(inputEl.value);
      if (!validation.valid) {
        setErr(formatSeparatorValidationError(validation, this.currentLocale, kind));
        return;
      }
      setErr(null);
      onApply(inputEl.value.trim());
    };

    inputEl.addEventListener("input", () => {
      const validation = validate(inputEl.value);
      setErr(
        validation.valid
          ? null
          : formatSeparatorValidationError(validation, this.currentLocale, kind),
      );
    });
    inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        apply();
      }
    });
    applyBtn.addEventListener("click", apply);

    return {
      labelEl,
      inputEl,
      applyBtn,
      errorEl,
      ...(hintEl ? { hintEl } : {}),
      setValue(val: string): void {
        if (doc.activeElement !== inputEl) {
          inputEl.value = val;
          setErr(null);
        }
      },
      refreshError: () => {
        if (!errorEl.hidden) {
          const v = validate(inputEl.value);
          setErr(v.valid ? null : formatSeparatorValidationError(v, this.currentLocale, kind));
        }
      },
    };
  }

  private getEffectiveThreadPrefs(): ThreadPreferenceDefaults | null {
    const st = this.state;
    if (!st) return null;
    return st.thread ?? st.device.defaultThreadPrefs;
  }

  private getContextAbbrevLanguage(st: SettingsDrawerState): string {
    return normalizeAbbreviationLanguage(
      st.documentLanguage || this.getUiLanguage(st),
    );
  }

  private getAbbrevEditorLanguage(st: SettingsDrawerState): string {
    const contextLang = this.getContextAbbrevLanguage(st);
    if (
      this.lastContextAbbrevLang !== null &&
      this.lastContextAbbrevLang !== contextLang
    ) {
      this.selectedAbbrevLang = null;
    }
    this.lastContextAbbrevLang = contextLang;
    return this.selectedAbbrevLang ?? contextLang;
  }

  private getUiLanguage(st: SettingsDrawerState): string {
    return st.thread?.language || st.device.defaultThreadPrefs.language;
  }

  open(state: SettingsDrawerState, tab: SettingsTabId = this.activeTab): void {
    this.selectedAbbrevLang = null;
    this.lastContextAbbrevLang = null;
    this.state = state;
    this.el.drawer.hidden = false;
    this.el.backdrop.hidden = false;
    this.selectTab(tab);
    this.syncControls(state);
    this.el.closeBtn.focus();
  }

  update(state: SettingsDrawerState): void {
    this.state = state;
    this.syncControls(state);
    if (!this.el.drawer.hidden && this.activeTab === "src") {
      this.renderSourceTab(this.el.panels.src, state);
    }
  }

  private disarmSysConfirmations(): void {
    this.sysButtons.clearRemote.disarm();
    this.sysButtons.clearLocal.disarm();
    this.sysButtons.resetAll.disarm();
  }

  close(): void {
    this.disarmSysConfirmations();
    this.dismissAbbrevModal();
    this.el.drawer.hidden = true;
    this.el.backdrop.hidden = true;
  }

  isOpen(): boolean {
    return !this.el.drawer.hidden;
  }

  isAbbrevModalOpen(): boolean {
    return !this.el.abbrevModal.hidden;
  }

  isOmitPunctModalOpen(): boolean {
    return Boolean(this.el.omitPunctModal && !this.el.omitPunctModal.hidden);
  }

  selectTab(tab: SettingsTabId): void {
    this.disarmSysConfirmations();
    this.activeTab = tab;
    for (const btn of this.el.tabButtons) {
      const match = btn.dataset["settingsTab"] === tab;
      btn.setAttribute("aria-selected", match ? "true" : "false");
    }
    for (const [key, panel] of Object.entries(this.el.panels) as Array<
      [SettingsTabId, HTMLElement]
    >) {
      panel.hidden = key !== tab;
    }
    if (this.state && tab === "src") {
      this.renderSourceTab(this.el.panels.src, this.state);
    }
  }

  private syncControls(st: SettingsDrawerState): void {
    const prefs = st.thread ?? st.device.defaultThreadPrefs;
    const lang = this.getAbbrevEditorLanguage(st);
    const uiLang = this.getUiLanguage(st);
    const locale = getLocale(uiLang);
    this.currentLocale = locale;
    const t = locale.staticText;

    // Scope headings
    this.cwThreadHeading.textContent = t["scope-thread"] ?? "This thread";
    this.textThreadHeading.textContent = t["scope-thread"] ?? "This thread";
    this.styleThreadHeading.textContent = t["scope-thread"] ?? "This thread";
    this.cwSyncedHeading.textContent = t["scope-synced"] ?? "Synced";
    this.textSyncedHeading.textContent = t["scope-synced"] ?? "Synced";
    this.cwDeviceHeading.textContent = t["scope-device"] ?? "This device";
    this.styleDeviceHeading.textContent = t["scope-device"] ?? "This device";
    this.sysDeviceHeading.textContent = t["scope-device"] ?? "This device";

    // CW tab labels + values
    this.wpmControl.labelEl.textContent = t["cw-speed-label"] ?? "Speed";
    this.wpmControl.binding.setValue(prefs.wpm);
    this.trainingSpaceControl.labelEl.textContent =
      t["cw-training-space-label"] ?? "Add training space";
    this.trainingSpaceControl.inputEl.checked = prefs.trainingSpaceEnabled;

    this.effectiveWpmControl.labelEl.textContent =
      t["cw-effective-wpm-label"] ?? "Effective WPM";
    this.effectiveWpmControl.binding.setValue(prefs.effectiveWpm);
    this.effectiveWpmControl.setDisabled(!prefs.trainingSpaceEnabled);
    if (this.effectiveWpmControl.hintEl) {
      if (!prefs.trainingSpaceEnabled || prefs.effectiveWpm < prefs.wpm) {
        this.effectiveWpmControl.hintEl.textContent = "";
        this.effectiveWpmControl.hintEl.hidden = true;
      } else {
        this.effectiveWpmControl.hintEl.textContent =
          prefs.effectiveWpm > prefs.wpm
            ? locale.settings.effectiveWpmCapped(prefs.wpm)
            : locale.settings.effectiveWpmMatches(prefs.wpm);
        this.effectiveWpmControl.hintEl.hidden = false;
      }
    }

    this.extraWordSpaceControl.labelEl.textContent =
      t["cw-additional-word-space-label"] ?? "Additional word space";
    this.extraWordSpaceControl.binding.setValue(prefs.additionalWordSpaceMs);
    this.extraWordSpaceControl.setDisabled(!prefs.trainingSpaceEnabled);

    this.pitchControl.labelEl.textContent = t["cw-pitch-label"] ?? "Pitch";
    this.pitchControl.binding.setValue(st.synced.pitchHz);

    this.toneShapeControl.labelEl.textContent =
      t["cw-tone-shape-label"] ?? "Tone Shape";
    this.toneShapeControl.setOptions([
      { value: "sine", label: t["cw-tone-sine"] ?? "Pure Sine" },
      { value: "warm", label: t["cw-tone-warm"] ?? "Warm" },
      { value: "rich", label: t["cw-tone-rich"] ?? "Rich" },
    ]);
    this.toneShapeControl.setValue(st.synced.toneShape);

    this.toneRampControl.labelEl.textContent =
      t["cw-tone-ramp-label"] ?? "Tone rise/fall duration";
    this.toneRampControl.binding.setValue(st.synced.toneRampMs);
    if (this.toneRampControl.hintEl) {
      const effectiveMs =
        computeEffectiveRampSec(st.synced.toneRampMs / 1000, prefs.wpm) * 1000;
      if (effectiveMs < st.synced.toneRampMs - 1e-6) {
        this.toneRampControl.hintEl.textContent = locale.settings.toneRampCap(
          effectiveMs.toFixed(1),
          prefs.wpm,
        );
        this.toneRampControl.hintEl.hidden = false;
      } else {
        this.toneRampControl.hintEl.textContent = "";
        this.toneRampControl.hintEl.hidden = true;
      }
    }

    this.audioBackendControl.labelEl.textContent =
      t["cw-audio-engine-label"] ?? "Audio Engine";
    this.audioBackendControl.setOptions([
      {
        value: "web-audio",
        label: t["cw-audio-web"] ?? "Web Audio API (AudioContext)",
      },
      {
        value: "wav-audio",
        label: t["cw-audio-wav"] ?? "Buffered Audio (<audio> WAV)",
      },
    ]);
    this.audioBackendControl.setValue(st.device.audioBackend);

    this.volumeControl.labelEl.textContent = t["cw-volume-label"] ?? "Volume";
    this.volumeControl.binding.setValue(Math.round(st.device.volume * 100));

    // Text tab labels + values
    const displayMode = prefs.hideText
      ? "never"
      : prefs.exposeWordBeforePlaying
        ? "before"
        : "after";
    this.textDisplayControl.labelEl.textContent =
      t["text-display-label"] ?? "Text Display";
    this.textDisplayControl.setOptions([
      { value: "after", label: t["text-display-after"] ?? "After playing" },
      { value: "before", label: t["text-display-before"] ?? "Before playing" },
      { value: "never", label: t["text-display-never"] ?? "Never (hide text)" },
    ]);
    this.textDisplayControl.setValue(displayMode);

    this.wordExposeDelayControl.labelEl.textContent =
      t["text-word-expose-delay-label"] ?? "Word Expose Delay";
    this.wordExposeDelayControl.binding.setValue(prefs.wordExposeDelayMs);
    this.wordExposeDelayControl.row.hidden = displayMode === "never";

    this.exposeLeadControl.labelEl.textContent =
      t["text-lead-label"] ?? "Lead";
    this.exposeLeadControl.binding.setValue(prefs.wordExposeLeadMs);
    this.exposeLeadControl.row.hidden = displayMode !== "before";
    this.exposeLeadControl.setDisabled(displayMode !== "before");

    this.editionControl.labelEl.textContent =
      t["text-edition-label"] ?? "Edition";
    const editions = st.alignedEditions ?? [];
    if (editions.length >= 2) {
      const edDoc = this.editionControl.selectEl.ownerDocument;
      this.editionControl.selectEl.replaceChildren(
        ...editions.map((ed) => {
          const opt = edDoc.createElement("option");
          opt.value = `${ed.pluginId}\u0000${ed.workId}`;
          opt.textContent = ed.editionLabel ?? ed.workTitle;
          return opt;
        }),
      );
      if (st.activeWorkKey) {
        this.editionControl.setValue(st.activeWorkKey);
      }
      this.editionControl.rowEl.hidden = false;
    } else {
      this.editionControl.rowEl.hidden = true;
    }

    this.languageControl.labelEl.textContent =
      t["text-language-label"] ?? "Language";
    this.languageControl.setValue(prefs.language);

    this.autoAdvanceLabel.textContent =
      t["text-auto-advance-label"] ?? "Auto-Advance";
    this.autoAdvanceCheck.checked = prefs.autoAdvance;
    this.autoAdvanceMaxLabel.textContent =
      t["text-auto-advance-max-label"] ?? "Max";
    this.autoAdvanceUnitEl.textContent =
      t["text-auto-advance-unit"] ?? "units";
    this.autoAdvanceHintEl.textContent =
      t["text-auto-advance-hint"] ?? "0 = no limit; total units per Play press.";
    if (this.el.panels.text.ownerDocument.activeElement !== this.autoAdvanceMaxInput) {
      this.autoAdvanceMaxInput.value = String(prefs.autoAdvanceMaxUnits);
    }
    setElementDisabled(
      this.autoAdvanceMaxGroup,
      [this.autoAdvanceMaxInput],
      !prefs.autoAdvance,
    );

    this.paragraphSepControl.labelEl.textContent =
      t["text-paragraph-sep-label"] ?? "Paragraph Separator";
    this.paragraphSepControl.applyBtn.textContent =
      t["text-paragraph-sep-apply"] ?? "Apply";
    if (this.paragraphSepControl.hintEl) {
      this.paragraphSepControl.hintEl.textContent =
        t["text-paragraph-sep-hint"] ?? "";
    }
    this.paragraphSepControl.setValue(st.synced.paragraphSeparator);
    this.paragraphSepControl.refreshError();

    this.poetrySepControl.labelEl.textContent =
      t["text-poetry-sep-label"] ?? "Poetry Line Separator";
    this.poetrySepControl.applyBtn.textContent =
      t["text-poetry-sep-apply"] ?? "Apply";
    this.poetrySepControl.inputEl.placeholder =
      locale.staticPlaceholders["poetry-sep-input"] ?? "Word space (empty)";
    this.poetrySepControl.setValue(st.synced.poetryLineSeparator);
    this.poetrySepControl.refreshError();

    // CW Abbreviations controls
    this.cwAbbrevToggleLabel.textContent =
      t["text-cw-abbreviations-label"] ?? "CW Abbreviations";
    this.cwAbbrevShowControl.labelEl.textContent =
      t["text-cw-abbreviations-show-label"] ?? "Show abbreviated text";
    this.cwAbbrevUnsupportedEl.textContent =
      t["text-cw-abbreviations-unsupported"] ??
      "No built-in CW abbreviations for this language.";

    const abbrevLangChoices = SUPPORTED_CW_ABBREVIATION_LANGUAGES.includes(lang)
      ? [...SUPPORTED_CW_ABBREVIATION_LANGUAGES]
      : [...SUPPORTED_CW_ABBREVIATION_LANGUAGES, lang];
    this.cwAbbrevLangSelect.setAttribute(
      "aria-label",
      locale.staticAriaLabels["cw-abbreviations-lang-select"] ??
        "CW Abbreviations language",
    );
    const desiredAbbrevOpts = abbrevLangChoices.map((code) => ({
      value: code,
      label: locale.settings.abbrevLanguageName(code),
    }));
    const currentAbbrevOpts = [...this.cwAbbrevLangSelect.options];
    const abbrevOptsChanged =
      currentAbbrevOpts.length !== desiredAbbrevOpts.length ||
      desiredAbbrevOpts.some(
        (item, idx) =>
          currentAbbrevOpts[idx]?.value !== item.value ||
          currentAbbrevOpts[idx]?.textContent !== item.label,
      );
    if (abbrevOptsChanged) {
      const abbrevSelectDoc = this.cwAbbrevLangSelect.ownerDocument;
      this.cwAbbrevLangSelect.replaceChildren(
        ...desiredAbbrevOpts.map((item) => {
          const opt = abbrevSelectDoc.createElement("option");
          opt.value = item.value;
          opt.textContent = item.label;
          return opt;
        }),
      );
    }
    setSelectValueSafe(this.cwAbbrevLangSelect, lang);

    const supported = hasCwAbbreviationCatalog(lang);
    const catalog = supported ? getCwAbbreviationCatalog(lang) : [];
    const abbrCfg = getAbbreviationSettingsForLanguage(
      st.synced.cwAbbreviationsByLanguage,
      lang,
    );
    const disabledIds = supported
      ? normalizeDisabledAbbreviationIds(abbrCfg.disabledIds, lang)
      : [];
    const enabledCount = Math.max(0, catalog.length - disabledIds.length);
    this.cwAbbrevToggleCheck.checked = supported ? abbrCfg.enabled : false;
    this.cwAbbrevToggleCheck.disabled = !supported;
    this.setActionAvailability(
      this.cwAbbrevConfigureBtn,
      !supported,
      locale.settings.configureAbbrevUnavailableAriaLabel,
    );
    this.cwAbbrevConfigureBtn.textContent = locale.settings.configureAbbrevLabel(
      enabledCount,
      catalog.length,
    );
    this.cwAbbrevShowControl.inputEl.checked =
      st.synced.cwAbbreviationsShowInTranscript;
    this.cwAbbrevShowControl.setDisabled(!supported || !abbrCfg.enabled);
    this.cwAbbrevUnsupportedEl.hidden = supported;
    if (this.isAbbrevModalOpen() && this.el.abbrevModalTitle) {
      this.el.abbrevModalTitle.textContent = locale.settings.abbrevModalTitle(
        locale.settings.abbrevLanguageName(this.modalLang),
      );
    }

    const isEsPunct = locale.langCode === "es";
    const omittedCount = (st.synced.omittedPunctuation ?? []).length;
    this.omitPunctToggleLabel.textContent =
      t["text-omit-punctuation-label"] ?? "Omit some punctuation";
    this.omitPunctToggleCheck.checked = Boolean(st.synced.omitPunctuationEnabled);
    this.omitPunctConfigureBtn.textContent = isEsPunct
      ? `Configurar (${omittedCount})`
      : `Configure (${omittedCount})`;
    if (this.el.omitPunctModalTitle) {
      this.el.omitPunctModalTitle.textContent =
        t["omit-punct-modal-title"] ?? "Omit Punctuation";
    }
    if (this.el.omitPunctModalHint) {
      this.el.omitPunctModalHint.textContent =
        t["omit-punct-modal-hint"] ??
        "Checked punctuation stays visible in the transcript but is omitted from keying. Does not apply to headers or separators.";
    }
    if (this.el.omitPunctKeepEndingsBtn) {
      this.el.omitPunctKeepEndingsBtn.textContent =
        t["omit-punct-keep-endings-btn"] ?? "Keep . , ? ! /";
    }
    if (this.el.omitPunctSelectAllBtn) {
      this.el.omitPunctSelectAllBtn.textContent =
        t["omit-punct-omit-all-btn"] ?? "Omit All";
    }
    if (this.el.omitPunctSelectNoneBtn) {
      this.el.omitPunctSelectNoneBtn.textContent =
        t["omit-punct-clear-btn"] ?? "Clear All";
    }
    if (this.el.omitPunctDoneBtn) {
      this.el.omitPunctDoneBtn.textContent = t["omit-punct-done-btn"] ?? "Done";
    }

    // Style controls
    this.themeControl.labelEl.textContent = t["style-theme-label"] ?? "Theme";
    this.themeControl.setOptions([
      { value: "system", label: t["style-theme-system"] ?? "System" },
      { value: "dark", label: t["style-theme-dark"] ?? "Dark" },
      { value: "light", label: t["style-theme-light"] ?? "Light" },
    ]);
    this.themeControl.setValue(st.device.theme);

    this.fontFamilyControl.labelEl.textContent =
      t["style-font-family-label"] ?? "Font Family";
    this.fontFamilyControl.setOptions([
      { value: "ui-monospace, monospace", label: t["style-font-mono"] ?? "Monospace" },
      { value: "system-ui, sans-serif", label: t["style-font-sans"] ?? "Sans-serif" },
      { value: "Georgia, serif", label: t["style-font-serif"] ?? "Serif" },
    ]);
    this.fontFamilyControl.setValue(st.device.fontFamily);

    this.fontSizeControl.labelEl.textContent =
      t["style-font-size-label"] ?? "Font Size";
    this.fontSizeControl.binding.setValue(st.device.fontSizePx);

    this.wakeLockControl.labelEl.textContent =
      t["sys-wake-lock-label"] ?? "Keep screen awake while playing";
    this.wakeLockControl.inputEl.checked = st.device.wakeLockEnabled;

    // Sys controls
    const isEs = locale.langCode === "es";
    this.swStatusLine.textContent = isEs
      ? `Service worker sin conexión: ${st.swStatusLabel}`
      : `Offline service worker: ${st.swStatusLabel}`;
    this.sysButtons.reloadApp.btn.textContent =
      t["sys-reload-app-btn"] ?? "Reload App";
    this.sysButtons.reloadApp.help.textContent = isEs
      ? "Comprueba si hay actualizaciones y recarga LongMorse."
      : "Checks for app updates and reloads LongMorse.";
    this.sysButtons.clearRemote.btn.textContent =
      t["sys-clear-remote-btn"] ?? "Clear Remote Content";
    this.sysButtons.clearRemote.help.textContent = isEs
      ? "Elimina textos y catálogos descargados del servidor conservando tus importaciones locales, hilos y ajustes."
      : "Removes server-downloaded texts and catalogs while keeping your local imports, threads, and settings.";
    this.sysButtons.clearRemote.updateConfirmText(
      locale.settings.confirmClearRemote,
      this.sysButtons.clearRemote.btn.textContent,
      locale.threads.cancelButton,
    );
    this.sysButtons.clearLocal.btn.textContent =
      t["sys-clear-local-btn"] ?? "Clear Local Imports";
    this.sysButtons.clearLocal.help.textContent = isEs
      ? "Elimina los archivos importados desde este dispositivo y sus hilos locales."
      : "Removes files imported from this device and their local-only threads.";
    this.sysButtons.clearLocal.updateConfirmText(
      locale.settings.confirmClearLocal,
      this.sysButtons.clearLocal.btn.textContent,
      locale.threads.cancelButton,
    );
    this.sysButtons.resetAll.btn.textContent =
      t["sys-reset-state-btn"] ?? "Reset All Local Data";
    this.sysButtons.resetAll.help.textContent = isEs
      ? "Borra todos los datos sin conexión, hilos y ajustes de dispositivo de este navegador."
      : "Clears all offline data, threads, and device settings from this browser.";
    this.sysButtons.resetAll.updateConfirmText(
      locale.settings.confirmResetAll,
      this.sysButtons.resetAll.btn.textContent,
      locale.threads.cancelButton,
    );
    this.sysButtons.exportDiag.btn.textContent =
      t["sys-export-diag-btn"] ?? "Export Diagnostics";
    this.sysButtons.exportDiag.help.textContent = isEs
      ? "Descarga información de diagnóstico anonimizada (errores recientes y configuración del dispositivo; sin secretos)."
      : "Downloads sanitized diagnostic information (recent non-2xx request statuses and device config; no secrets).";
  }

  private openAbbrevModal(): void {
    const st = this.state;
    if (!st) return;
    const lang = this.getAbbrevEditorLanguage(st);
    if (!hasCwAbbreviationCatalog(lang)) return;

    const catalog = getCwAbbreviationCatalog(lang);
    const abbrCfg = getAbbreviationSettingsForLanguage(
      st.synced.cwAbbreviationsByLanguage,
      lang,
    );
    const disabledSet = new Set(
      normalizeDisabledAbbreviationIds(abbrCfg.disabledIds, lang),
    );
    const doc = this.el.abbrevList.ownerDocument;
    const items: HTMLElement[] = [];
    const boxes: Array<{ id: string; checkbox: HTMLInputElement }> = [];

    for (const entry of catalog) {
      const label = doc.createElement("label");
      label.className = "abbrev-modal-item";
      const checkbox = doc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = !disabledSet.has(entry.id);
      checkbox.addEventListener("change", () => this.updateAbbrevModalCount());
      const span = doc.createElement("span");
      span.textContent = `${entry.word} \u2192 ${entry.abbrev}`;
      label.append(checkbox, span);
      items.push(label);
      boxes.push({ id: entry.id, checkbox });
    }

    this.modalLang = lang;
    this.modalBoxes = boxes;
    this.el.abbrevList.replaceChildren(...items);
    this.el.abbrevList.scrollTop = 0;
    if (this.el.abbrevModalTitle) {
      this.el.abbrevModalTitle.textContent =
        this.currentLocale.settings.abbrevModalTitle(
          this.currentLocale.settings.abbrevLanguageName(lang),
        );
    }
    this.updateAbbrevModalCount();

    this.el.abbrevBackdrop.hidden = false;
    this.el.abbrevModal.hidden = false;
    this.el.abbrevDoneBtn.focus();
  }

  private setActionAvailability(
    btn: HTMLButtonElement,
    disabled: boolean,
    inactiveAriaLabel: string,
  ): void {
    btn.disabled = disabled;
    if (disabled) {
      btn.setAttribute("aria-label", inactiveAriaLabel);
    } else {
      btn.removeAttribute("aria-label");
    }
  }

  private updateAbbrevModalCount(): void {
    const total = this.modalBoxes.length;
    let enabled = 0;
    for (const box of this.modalBoxes) {
      if (box.checkbox.checked) enabled += 1;
    }
    this.el.abbrevModalCount.textContent = `${enabled}/${total}`;
    const allSelected = total === 0 || enabled >= total;
    const noneSelected = total === 0 || enabled === 0;
    this.setActionAvailability(
      this.el.abbrevSelectAllBtn,
      allSelected,
      this.currentLocale.settings.selectAllUnavailableAriaLabel,
    );
    this.setActionAvailability(
      this.el.abbrevSelectNoneBtn,
      noneSelected,
      this.currentLocale.settings.selectNoneUnavailableAriaLabel,
    );
  }

  private dismissAbbrevModal(): void {
    this.el.abbrevBackdrop.hidden = true;
    this.el.abbrevModal.hidden = true;
    this.modalBoxes = [];
    this.el.abbrevList.textContent = "";
  }

  commitAndCloseAbbrevModal(): void {
    if (!this.isAbbrevModalOpen()) {
      return;
    }
    const st = this.state;
    const lang = this.modalLang;
    const uncheckedIds = this.modalBoxes
      .filter((b) => !b.checkbox.checked)
      .map((b) => b.id);
    const nextDisabled = normalizeDisabledAbbreviationIds(uncheckedIds, lang);
    this.dismissAbbrevModal();

    if (st) {
      const current = getAbbreviationSettingsForLanguage(
        st.synced.cwAbbreviationsByLanguage,
        lang,
      );
      this.cb.onSyncedChange({
        cwAbbreviationsByLanguage: withAbbreviationSettingsForLanguage(
          st.synced.cwAbbreviationsByLanguage,
          lang,
          { enabled: current.enabled, disabledIds: nextDisabled },
        ),
      });
    }
    this.cwAbbrevConfigureBtn.focus();
  }

  private openOmitPunctModal(): void {
    const st = this.state;
    if (
      !st ||
      !this.el.omitPunctModal ||
      !this.el.omitPunctBackdrop ||
      !this.el.omitPunctList ||
      !this.el.omitPunctDoneBtn
    ) {
      return;
    }
    const uiLang = this.getUiLanguage(st);
    const isEs = uiLang.startsWith("es");
    const omittedSet = new Set(st.synced.omittedPunctuation ?? []);
    const modes = st.synced.omittedPunctuationModes;
    const doc = this.el.omitPunctList.ownerDocument;
    const items: HTMLElement[] = [];
    const boxes: Array<{
      ch: string;
      checkbox: HTMLInputElement;
      select: HTMLSelectElement;
    }> = [];

    for (const ch of OMITTABLE_PUNCTUATION) {
      const row = doc.createElement("div");
      row.className = "abbrev-modal-item omit-punct-row";

      const label = doc.createElement("label");
      label.className = "omit-punct-label";
      const checkbox = doc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = omittedSet.has(ch);
      checkbox.addEventListener("change", () =>
        this.updateOmitPunctModalCount(),
      );
      const span = doc.createElement("span");
      span.className = "omit-punct-text";
      const punctName = getPunctuationLabel(ch, isEs);
      span.textContent = `${ch}  ${punctName}`;
      label.append(checkbox, span);

      const select = doc.createElement("select");
      select.className = "omit-punct-mode-select";
      select.setAttribute(
        "aria-label",
        isEs
          ? `Modo al omitir ${punctName}`
          : `Omission mode for ${punctName}`,
      );
      const initialMode = resolveOmitPunctuationMode(ch, modes);
      const optDelete = doc.createElement("option");
      optDelete.value = "delete";
      optDelete.textContent = isEs ? "Eliminar" : "Delete";
      optDelete.selected = initialMode === "delete";
      const optSpace = doc.createElement("option");
      optSpace.value = "space";
      optSpace.textContent = isEs ? "Espacio" : "Space";
      optSpace.selected = initialMode === "space";
      select.append(optDelete, optSpace);
      select.disabled = !checkbox.checked;

      row.append(label, select);
      items.push(row);
      boxes.push({ ch, checkbox, select });
    }

    this.omitPunctBoxes = boxes;
    this.el.omitPunctList.replaceChildren(...items);
    this.el.omitPunctList.scrollTop = 0;
    this.updateOmitPunctModalCount();

    this.el.omitPunctBackdrop.hidden = false;
    this.el.omitPunctModal.hidden = false;
    this.el.omitPunctDoneBtn.focus();
  }

  private updateOmitPunctModalCount(): void {
    const total = this.omitPunctBoxes.length;
    let omitted = 0;
    for (const box of this.omitPunctBoxes) {
      box.select.disabled = !box.checkbox.checked;
      if (box.checkbox.checked) omitted += 1;
    }
    if (this.el.omitPunctModalCount) {
      this.el.omitPunctModalCount.textContent = `${omitted}/${total}`;
    }
  }

  private dismissOmitPunctModal(): void {
    if (this.el.omitPunctBackdrop) this.el.omitPunctBackdrop.hidden = true;
    if (this.el.omitPunctModal) this.el.omitPunctModal.hidden = true;
    this.omitPunctBoxes = [];
    if (this.el.omitPunctList) this.el.omitPunctList.textContent = "";
  }

  commitAndCloseOmitPunctModal(): void {
    if (!this.isOmitPunctModalOpen()) {
      return;
    }
    const nextOmitted = this.omitPunctBoxes
      .filter((b) => b.checkbox.checked)
      .map((b) => b.ch);
    const nextModes: Record<string, OmitPunctuationMode> = {};
    for (const b of this.omitPunctBoxes) {
      const val = b.select.value;
      if (val !== "delete" && val !== "space") {
        continue;
      }
      if (val !== DEFAULT_OMIT_PUNCTUATION_MODES[b.ch]) {
        nextModes[b.ch] = val;
      }
    }
    this.dismissOmitPunctModal();
    this.cb.onSyncedChange({
      omittedPunctuation: nextOmitted,
      omittedPunctuationModes: nextModes,
    });
    this.omitPunctConfigureBtn.focus();
  }

  private renderSourceTab(
    _panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    const container = this.srcPluginSettingsContainer;
    const doc = container.ownerDocument;
    container.textContent = "";
    const lang = this.getUiLanguage(st);
    const locale = getLocale(lang);
    if (!st.thread || !st.activePlugin) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent =
        locale.staticText["src-empty-state"] ??
        "Open a reading to configure its Source settings.";
      container.appendChild(p);
      return;
    }

    const globalValues = st.synced.pluginSettings[st.activePlugin.id] ?? {};
    renderSourceSettings({
      container,
      pluginId: st.activePlugin.id,
      pluginDisplayName: st.activePlugin.displayName,
      schema: st.activePlugin.settingsSchema,
      coreLanguage: st.thread.language,
      uiLanguage: lang,
      ...(st.canonicalWorkId !== undefined
        ? { canonicalWorkId: st.canonicalWorkId }
        : {}),
      threadValues: st.thread.pluginSettings,
      globalValues,
      onThreadSettingChange: (key, val) =>
        this.cb.onThreadPluginSettingChange(key, val),
      onGlobalSettingChange: (key, val) =>
        this.cb.onGlobalPluginSettingChange(st.activePlugin!.id, key, val),
    });
  }
}
