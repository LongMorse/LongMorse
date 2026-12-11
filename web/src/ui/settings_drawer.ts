import {
  getCwAbbreviationCatalog,
  hasCwAbbreviationCatalog,
  normalizeDisabledAbbreviationIds,
} from "../core/abbreviations.js";
import {
  getLocale,
  formatSeparatorValidationError,
} from "../core/i18n.js";
import {
  validateParagraphSeparator,
  validatePoetryLineSeparator,
} from "../core/morse.js";
import type {
  AudioBackend,
  BootstrapPlugin,
  DeviceSettings,
  ListeningThread,
  SettingScalar,
  SyncedSettings,
  ThemeMode,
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
  onExportDiagnostics: () => void;
  onResetDefaults: () => void;
}

export interface SettingsDrawerState {
  device: DeviceSettings;
  synced: SyncedSettings;
  thread: ListeningThread | null;
  activePlugin: BootstrapPlugin | null;
  swStatusLabel: string;
}

function addScopeHeading(doc: Document, parent: HTMLElement, text: string): void {
  const h = doc.createElement("h3");
  h.className = "scope-heading";
  h.textContent = text;
  parent.appendChild(h);
}

function addNumberField(
  doc: Document,
  parent: HTMLElement,
  id: string,
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onCommit: (next: number) => void,
): void {
  const row = doc.createElement("div");
  row.className = "field-row";
  const lbl = doc.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const input = doc.createElement("input");
  input.id = id;
  input.type = "number";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener("change", () => {
    const num = Number(input.value);
    if (Number.isFinite(num)) {
      const clamped = Math.max(min, Math.min(max, num));
      input.value = String(clamped);
      onCommit(clamped);
    }
  });
  row.append(lbl, input);
  parent.appendChild(row);
}

function addCheckboxField(
  doc: Document,
  parent: HTMLElement,
  id: string,
  label: string,
  checked: boolean,
  onCommit: (next: boolean) => void,
): void {
  const row = doc.createElement("div");
  row.className = "field-row-inline";
  const lbl = doc.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const input = doc.createElement("input");
  input.id = id;
  input.type = "checkbox";
  input.checked = checked;
  input.addEventListener("change", () => onCommit(input.checked));
  row.append(lbl, input);
  parent.appendChild(row);
}

function addSelectField(
  doc: Document,
  parent: HTMLElement,
  id: string,
  label: string,
  options: Array<{ value: string; label: string }>,
  currentValue: string,
  onCommit: (next: string) => void,
): void {
  const row = doc.createElement("div");
  row.className = "field-row";
  const lbl = doc.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const select = doc.createElement("select");
  select.id = id;
  for (const o of options) {
    const opt = doc.createElement("option");
    opt.value = o.value;
    opt.textContent = o.label;
    opt.selected = o.value === currentValue;
    select.appendChild(opt);
  }
  select.addEventListener("change", () => onCommit(select.value));
  row.append(lbl, select);
  parent.appendChild(row);
}

export class SettingsDrawerController {
  private activeTab: SettingsTabId = "cw";
  private state: SettingsDrawerState | null = null;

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
  }

  open(state: SettingsDrawerState, tab: SettingsTabId = this.activeTab): void {
    this.state = state;
    this.el.drawer.hidden = false;
    this.el.backdrop.hidden = false;
    this.selectTab(tab);
    this.el.closeBtn.focus();
  }

  update(state: SettingsDrawerState): void {
    this.state = state;
    if (!this.el.drawer.hidden) {
      this.renderActiveTab();
    }
  }

  close(): void {
    this.el.drawer.hidden = true;
    this.el.backdrop.hidden = true;
  }

  selectTab(tab: SettingsTabId): void {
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
    this.renderActiveTab();
  }

  private renderActiveTab(): void {
    const st = this.state;
    if (!st) return;
    const panel = this.el.panels[this.activeTab];
    const doc = panel.ownerDocument;
    panel.textContent = "";

    if (this.activeTab === "cw") {
      this.renderCwTab(doc, panel, st);
    } else if (this.activeTab === "text") {
      this.renderTextTab(doc, panel, st);
    } else if (this.activeTab === "src") {
      this.renderSourceTab(panel, st);
    } else if (this.activeTab === "style") {
      this.renderStyleTab(doc, panel, st);
    } else {
      this.renderSysTab(doc, panel, st);
    }
  }

  private renderCwTab(
    doc: Document,
    panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    if (st.thread) {
      addScopeHeading(doc, panel, "This thread");
      addNumberField(
        doc,
        panel,
        "set-wpm",
        "Character speed (WPM)",
        st.thread.wpm,
        5,
        50,
        1,
        (wpm) => this.cb.onThreadChange({ wpm }),
      );
      addCheckboxField(
        doc,
        panel,
        "set-training-space",
        "Farnsworth spacing (slower effective WPM)",
        st.thread.trainingSpaceEnabled,
        (trainingSpaceEnabled) =>
          this.cb.onThreadChange({ trainingSpaceEnabled }),
      );
      addNumberField(
        doc,
        panel,
        "set-eff-wpm",
        "Effective WPM",
        st.thread.effectiveWpm,
        5,
        50,
        1,
        (effectiveWpm) => this.cb.onThreadChange({ effectiveWpm }),
      );
      addNumberField(
        doc,
        panel,
        "set-extra-word-space",
        "Extra word spacing (ms)",
        st.thread.additionalWordSpaceMs,
        0,
        3000,
        50,
        (additionalWordSpaceMs) =>
          this.cb.onThreadChange({ additionalWordSpaceMs }),
      );
    }

    addScopeHeading(doc, panel, "Synced");
    addNumberField(
      doc,
      panel,
      "set-pitch",
      "Tone pitch (Hz)",
      st.synced.pitchHz,
      300,
      1200,
      10,
      (pitchHz) => this.cb.onSyncedChange({ pitchHz }),
    );
    addSelectField(
      doc,
      panel,
      "set-tone-shape",
      "Tone shape",
      [
        { value: "sine", label: "Pure sine" },
        { value: "warm", label: "Warm" },
        { value: "rich", label: "Rich" },
      ],
      st.synced.toneShape,
      (val) => this.cb.onSyncedChange({ toneShape: val as ToneShape }),
    );
    addNumberField(
      doc,
      panel,
      "set-ramp-ms",
      "Keying edge ramp (ms)",
      st.synced.toneRampMs,
      2,
      25,
      1,
      (toneRampMs) => this.cb.onSyncedChange({ toneRampMs }),
    );

    addScopeHeading(doc, panel, "This device");
    addSelectField(
      doc,
      panel,
      "set-audio-backend",
      "Audio engine",
      [
        { value: "web-audio", label: "Web Audio oscillator" },
        { value: "wav-audio", label: "WAV HTMLAudio (Mobile Firefox fallback)" },
      ],
      st.device.audioBackend,
      (val) =>
        this.cb.onDeviceChange({ audioBackend: val as AudioBackend }),
    );
    addNumberField(
      doc,
      panel,
      "set-volume-pct",
      "Volume (%)",
      Math.round(st.device.volume * 100),
      0,
      100,
      5,
      (pct) => this.cb.onDeviceChange({ volume: pct / 100 }),
    );
  }

  private renderTextTab(
    doc: Document,
    panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    if (st.thread) {
      addScopeHeading(doc, panel, "This thread");
      addSelectField(
        doc,
        panel,
        "set-language",
        "Reading language",
        [
          { value: "en", label: "English (en)" },
          { value: "es", label: "Español (es)" },
        ],
        st.thread.language,
        (language) => this.cb.onThreadChange({ language }),
      );
      addCheckboxField(
        doc,
        panel,
        "set-expose-before",
        "Show word before playing",
        st.thread.exposeWordBeforePlaying,
        (exposeWordBeforePlaying) =>
          this.cb.onThreadChange({ exposeWordBeforePlaying }),
      );
      addNumberField(
        doc,
        panel,
        "set-expose-delay",
        "Word reveal delay (ms)",
        st.thread.wordExposeDelayMs,
        0,
        2000,
        25,
        (wordExposeDelayMs) => this.cb.onThreadChange({ wordExposeDelayMs }),
      );
      addNumberField(
        doc,
        panel,
        "set-expose-lead",
        "Word reveal lead (ms)",
        st.thread.wordExposeLeadMs,
        0,
        2000,
        25,
        (wordExposeLeadMs) => this.cb.onThreadChange({ wordExposeLeadMs }),
      );
      addCheckboxField(
        doc,
        panel,
        "set-auto-advance",
        "Auto-advance to next section",
        st.thread.autoAdvance,
        (autoAdvance) => this.cb.onThreadChange({ autoAdvance }),
      );
      addNumberField(
        doc,
        panel,
        "set-auto-advance-max",
        "Max auto-advance sections",
        st.thread.autoAdvanceMaxUnits,
        1,
        50,
        1,
        (autoAdvanceMaxUnits) =>
          this.cb.onThreadChange({ autoAdvanceMaxUnits }),
      );
    }

    addScopeHeading(doc, panel, "Synced");
    const addSeparatorField = (
      id: string,
      label: string,
      val: string,
      kind: "paragraph" | "poetry",
      onCommit: (next: string) => void,
    ): void => {
      const row = doc.createElement("div");
      row.className = "field-row";
      const lbl = doc.createElement("label");
      lbl.htmlFor = id;
      lbl.textContent = label;
      const input = doc.createElement("input");
      input.id = id;
      input.type = "text";
      input.maxLength = 16;
      input.value = val;
      const err = doc.createElement("p");
      err.className = "field-error";
      err.hidden = true;
      input.addEventListener("change", () => {
        const validation =
          kind === "paragraph"
            ? validateParagraphSeparator(input.value)
            : validatePoetryLineSeparator(input.value);
        if (!validation.valid) {
          err.textContent = formatSeparatorValidationError(
            validation,
            getLocale(st.thread?.language ?? "en"),
            kind,
          );
          err.hidden = false;
          return;
        }
        err.hidden = true;
        onCommit(input.value.trim());
      });
      row.append(lbl, input, err);
      panel.appendChild(row);
    };

    addSeparatorField(
      "set-para-sep",
      "Paragraph Morse separator",
      st.synced.paragraphSeparator,
      "paragraph",
      (paragraphSeparator) =>
        this.cb.onSyncedChange({ paragraphSeparator }),
    );
    addSeparatorField(
      "set-poetry-sep",
      "Poetry line Morse separator",
      st.synced.poetryLineSeparator,
      "poetry",
      (poetryLineSeparator) =>
        this.cb.onSyncedChange({ poetryLineSeparator }),
    );

    addCheckboxField(
      doc,
      panel,
      "set-cw-abbr-show",
      "Show expanded form for CW abbreviations in transcript",
      st.synced.cwAbbreviationsShowInTranscript,
      (cwAbbreviationsShowInTranscript) =>
        this.cb.onSyncedChange({ cwAbbreviationsShowInTranscript }),
    );

    const lang = st.thread?.language ?? "en";
    if (hasCwAbbreviationCatalog(lang)) {
      const current = st.synced.cwAbbreviationsByLanguage[lang] ?? {
        enabled: true,
        disabledIds: [],
      };
      addCheckboxField(
        doc,
        panel,
        "set-cw-abbr-lang-enabled",
        `Enable CW prosigns/abbreviations (${lang})`,
        current.enabled,
        (enabled) =>
          this.cb.onSyncedChange({
            cwAbbreviationsByLanguage: {
              ...st.synced.cwAbbreviationsByLanguage,
              [lang]: { ...current, enabled },
            },
          }),
      );
      if (current.enabled) {
        const catalog = getCwAbbreviationCatalog(lang);
        const disabledSet = new Set(
          normalizeDisabledAbbreviationIds(current.disabledIds, lang),
        );
        for (const item of catalog) {
          addCheckboxField(
            doc,
            panel,
            `set-cw-abbr-item-${item.id}`,
            `${item.word} (${item.abbrev})`,
            !disabledSet.has(item.id),
            (active) => {
              const nextSet = new Set(disabledSet);
              if (active) nextSet.delete(item.id);
              else nextSet.add(item.id);
              this.cb.onSyncedChange({
                cwAbbreviationsByLanguage: {
                  ...st.synced.cwAbbreviationsByLanguage,
                  [lang]: {
                    enabled: true,
                    disabledIds: [...nextSet],
                  },
                },
              });
            },
          );
        }
      }
    }
  }

  private renderSourceTab(
    panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    const doc = panel.ownerDocument;
    if (!st.thread || !st.activePlugin) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = "Open a reading to configure its Source settings.";
      panel.appendChild(p);
      return;
    }

    const globalValues = st.synced.pluginSettings[st.activePlugin.id] ?? {};
    renderSourceSettings({
      container: panel,
      pluginId: st.activePlugin.id,
      pluginDisplayName: st.activePlugin.displayName,
      schema: st.activePlugin.settingsSchema,
      coreLanguage: st.thread.language,
      uiLanguage: st.thread.language,
      threadValues: st.thread.pluginSettings,
      globalValues,
      onThreadSettingChange: (key, val) =>
        this.cb.onThreadPluginSettingChange(key, val),
      onGlobalSettingChange: (key, val) =>
        this.cb.onGlobalPluginSettingChange(st.activePlugin!.id, key, val),
    });
  }

  private renderStyleTab(
    doc: Document,
    panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    addScopeHeading(doc, panel, "This device");
    addSelectField(
      doc,
      panel,
      "set-theme",
      "Theme",
      [
        { value: "system", label: "System default" },
        { value: "dark", label: "Dark" },
        { value: "light", label: "Light" },
      ],
      st.device.theme,
      (val) => this.cb.onDeviceChange({ theme: val as ThemeMode }),
    );
    addSelectField(
      doc,
      panel,
      "set-font-family",
      "Transcript font",
      [
        { value: "system-ui, sans-serif", label: "System Sans" },
        { value: "Georgia, serif", label: "Serif" },
        { value: "ui-monospace, monospace", label: "Monospace" },
      ],
      st.device.fontFamily,
      (fontFamily) => this.cb.onDeviceChange({ fontFamily }),
    );
    addNumberField(
      doc,
      panel,
      "set-font-size",
      "Font size (px)",
      st.device.fontSizePx,
      14,
      36,
      1,
      (fontSizePx) => this.cb.onDeviceChange({ fontSizePx }),
    );
    addCheckboxField(
      doc,
      panel,
      "set-wake-lock",
      "Keep screen awake during playback",
      st.device.wakeLockEnabled,
      (wakeLockEnabled) => this.cb.onDeviceChange({ wakeLockEnabled }),
    );
  }

  private renderSysTab(
    doc: Document,
    panel: HTMLElement,
    st: SettingsDrawerState,
  ): void {
    addScopeHeading(doc, panel, "This device");

    const swLine = doc.createElement("p");
    swLine.className = "field-help";
    swLine.textContent = `Offline service worker: ${st.swStatusLabel}`;
    panel.appendChild(swLine);

    const actions = doc.createElement("div");
    actions.className = "card-list";

    const addAction = (
      id: string,
      label: string,
      help: string,
      fn: () => void,
    ): void => {
      const card = doc.createElement("div");
      card.className = "card-item";
      const btn = doc.createElement("button");
      btn.id = id;
      btn.type = "button";
      btn.textContent = label;
      btn.addEventListener("click", fn);
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = help;
      card.append(btn, p);
      actions.appendChild(card);
    };

    addAction(
      "sys-clear-remote-btn",
      "Clear downloaded content",
      "Removes server-downloaded texts and catalogs while keeping your local imports, threads, and settings.",
      () => this.cb.onClearRemoteContent(),
    );
    addAction(
      "sys-clear-local-btn",
      "Clear local imports",
      "Removes files imported from this device and their local-only threads.",
      () => this.cb.onClearLocalImports(),
    );
    addAction(
      "sys-reset-all-btn",
      "Reset all local data",
      "Clears all offline data, threads, and device settings from this browser.",
      () => this.cb.onResetAllLocalData(),
    );
    addAction(
      "sys-export-diag-btn",
      "Export diagnostics JSON",
      "Downloads sanitized diagnostic information (recent non-2xx request statuses and device config; no secrets).",
      () => this.cb.onExportDiagnostics(),
    );

    panel.appendChild(actions);
  }
}
