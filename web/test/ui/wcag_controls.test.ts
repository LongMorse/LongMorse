import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { getLocale } from "../../src/core/i18n.js";
import {
  createDefaultDeviceSettings,
  createDefaultListeningThread,
  createDefaultSyncedSettings,
} from "../../src/core/storage.js";
import type { LibraryWorkRecord, ThreadRecord } from "../../src/core/types.js";
import {
  bindGuardedNumericSlider,
  SettingsDrawerController,
  type SettingsTabId,
} from "../../src/ui/settings_drawer.js";
import { makeWorkKey, ThreadsModalController } from "../../src/ui/threads_modal.js";

function findWebRoot(): string {
  const cwd = process.cwd();
  return fs.existsSync(path.join(cwd, "web/index.html"))
    ? path.join(cwd, "web")
    : path.resolve(cwd, "..");
}

function loadShellDom() {
  const webRoot = findWebRoot();
  const html = fs.readFileSync(path.join(webRoot, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(webRoot, "styles.css"), "utf8");
  const dom = parseHTML(html);
  return { document: dom.document, window: dom.window, css };
}

test("wcag_controls: transcript has zero aria-live attributes, dialogs are modal, Admin is omitted, and responsive tabs exist", () => {
  const { document, css } = loadShellDom();

  const viewport = document.getElementById("transcript-viewport");
  assert.ok(viewport);
  assert.equal(viewport.getAttribute("aria-live"), null);
  assert.equal(viewport.querySelector("[aria-live]"), null);

  for (const dialogId of [
    "nav-drawer",
    "settings-drawer",
    "threads-modal",
    "location-modal",
    "cw-abbreviations-modal",
  ]) {
    const dlg = document.getElementById(dialogId);
    assert.ok(dlg, `Expected dialog #${dialogId}`);
    assert.equal(dlg.getAttribute("role"), "dialog");
    assert.equal(dlg.getAttribute("aria-modal"), "true");
  }

  // Primary nav tabs stay clean while conditional Admin link lives in hidden footer.
  const navTabs = [...document.querySelectorAll(".nav-tab")].map((el) =>
    (el.textContent ?? "").trim(),
  );
  assert.deepEqual(navTabs, [
    "Library",
    "Sources",
    "Account & Sync",
    "Help & About",
  ]);
  const adminFooter = document.getElementById("nav-admin-footer");
  const adminLink = document.getElementById("nav-admin-link") as HTMLAnchorElement | null;
  assert.ok(adminFooter);
  assert.equal(adminFooter.hidden, true);
  assert.ok(adminLink);
  assert.equal(adminLink.getAttribute("href"), "/admin/");

  // 5-tab Settings drawer with responsive short/long labels switching at 640px
  const settingsTabs = [...document.querySelectorAll("[data-settings-tab]")];
  assert.equal(settingsTabs.length, 5);
  assert.match(css, /@media\s*\(\s*min-width:\s*640px\s*\)/);

  // Non-gesture semantic button alternatives exist for every transport action
  for (const btnId of [
    "threads-btn",
    "unit-start-btn",
    "prev-sentence-btn",
    "play-pause-btn",
    "next-sentence-btn",
    "prev-unit-btn",
    "next-unit-btn",
  ]) {
    const btn = document.getElementById(btnId);
    assert.ok(btn);
    assert.equal(btn.tagName.toLowerCase(), "button");
  }

  // Threads button uses a bookmark SVG in #bottom-controls (far lower-left) and is removed from #top-bar
  const topBar = document.getElementById("top-bar")!;
  assert.equal(topBar.getAttribute("data-nav-depth"), "0");
  assert.equal(topBar.querySelector("#threads-btn"), null);
  assert.match(css, /#top-bar\s*\{[^}]*flex-wrap:\s*nowrap/s);
  assert.match(css, /#menu-btn\s*\{[^}]*flex:\s*0 0 auto[^}]*margin-right:\s*auto/s);
  assert.match(css, /#settings-btn\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(css, /\.top-nav-select\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.unit-step-group\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.title-ellipsis-prefix\s*\{[^}]*text-overflow:\s*ellipsis/s);
  assert.match(css, /\.title-ellipsis-suffix\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(
    css,
    /@media\s*\(\s*max-width:\s*479px\s*\)\s*\{[\s\S]*#top-bar\[data-nav-depth="2"\]\s*\{[^}]*display:\s*grid[\s\S]*#top-group-select-wrap\s*\{[^}]*grid-column:\s*2;\s*grid-row:\s*1;\s*justify-self:\s*end[\s\S]*#settings-btn\s*\{[^}]*grid-column:\s*3;\s*grid-row:\s*1[\s\S]*#unit-step-group\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;\s*grid-row:\s*2;\s*justify-self:\s*end/s,
  );
  const bottomControls = document.getElementById("bottom-controls")!;
  const bottomButtons = [...bottomControls.querySelectorAll("button")];
  assert.equal(bottomButtons[0]?.id, "threads-btn");
  assert.ok(bottomButtons[0]?.querySelector("svg path"));
  assert.match(css, /\.settings-tabs\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /\.drawer-right\s*\{[^}]*35rem/s);

  // Play/Pause button uses SVG icons and hidden attribute is enforced globally in CSS
  const playPauseBtn = document.getElementById("play-pause-btn")!;
  assert.ok(playPauseBtn.querySelector("#play-icon polygon"));
  const pauseIcon = playPauseBtn.querySelector("#pause-icon");
  assert.ok(pauseIcon);
  assert.ok(pauseIcon.querySelector("rect"));
  assert.equal(pauseIcon.hasAttribute("hidden"), true);
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s);
  assert.match(css, /button:disabled\s*\{[^}]*opacity:\s*0\.45[^}]*cursor:\s*not-allowed/s);
  assert.match(
    css,
    /button\.primary-btn:disabled\s*\{[^}]*background:\s*var\(--bg-subtle\)[^}]*color:\s*var\(--fg-muted\)/s,
  );
  assert.equal(css.includes(".word-token.is-current"), false);
  assert.equal(css.includes(".word-token.is-hidden-word"), false);
});

function createControllerHarness() {
  const { document, window } = loadShellDom();
  const cleared: string[] = [];
  const threadPatches: Array<Record<string, unknown>> = [];
  const syncedPatches: Array<Record<string, unknown>> = [];

  const controller = new SettingsDrawerController(
    {
      drawer: document.getElementById("settings-drawer") as HTMLElement,
      backdrop: document.getElementById("settings-backdrop") as HTMLElement,
      closeBtn: document.getElementById("settings-close-btn") as HTMLButtonElement,
      resetBtn: document.getElementById("settings-reset-btn") as HTMLButtonElement,
      tabButtons: [
        ...document.querySelectorAll("[data-settings-tab]"),
      ] as HTMLButtonElement[],
      panels: {
        cw: document.getElementById("settings-panel-cw") as HTMLElement,
        text: document.getElementById("settings-panel-text") as HTMLElement,
        src: document.getElementById("settings-panel-src") as HTMLElement,
        style: document.getElementById("settings-panel-style") as HTMLElement,
        sys: document.getElementById("settings-panel-sys") as HTMLElement,
      } as Record<SettingsTabId, HTMLElement>,
      abbrevBackdrop: document.getElementById("cw-abbreviations-backdrop") as HTMLElement,
      abbrevModal: document.getElementById("cw-abbreviations-modal") as HTMLElement,
      abbrevModalTitle: document.getElementById("cw-abbreviations-modal-title") as HTMLElement,
      abbrevModalCount: document.getElementById("cw-abbreviations-modal-count") as HTMLElement,
      abbrevSelectAllBtn: document.getElementById("cw-abbreviations-select-all-btn") as HTMLButtonElement,
      abbrevSelectNoneBtn: document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement,
      abbrevList: document.getElementById("cw-abbreviations-list") as HTMLElement,
      abbrevDoneBtn: document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement,
    },
    {
      onDeviceChange: () => {},
      onSyncedChange: (p) => syncedPatches.push(p as Record<string, unknown>),
      onThreadChange: (p) => threadPatches.push(p as Record<string, unknown>),
      onThreadPluginSettingChange: () => {},
      onGlobalPluginSettingChange: () => {},
      onClearRemoteContent: () => cleared.push("remote"),
      onClearLocalImports: () => cleared.push("local"),
      onResetAllLocalData: () => cleared.push("all"),
      onReloadApp: () => cleared.push("reload"),
      onExportDiagnostics: () => cleared.push("diag"),
      onResetDefaults: () => {},
    },
  );
  return { document, window, controller, cleared, threadPatches, syncedPatches };
}

test("wcag_controls: SettingsDrawerController renders scope headings and Clear-Data Matrix buttons", () => {
  const { document, controller, cleared } = createControllerHarness();

  controller.open(
    {
      device: createDefaultDeviceSettings(),
      synced: createDefaultSyncedSettings(),
      thread: createDefaultListeningThread({
        id: "t1",
        name: "T1",
        pluginId: "demo",
        workId: "w1",
        workTitle: "W1",
        pluginRef: "w1",
        unitId: "u1",
      }),
      activePlugin: null,
      swStatusLabel: "Active",
    },
    "cw",
  );

  const cwHeadings = [
    ...document
      .getElementById("settings-panel-cw")!
      .querySelectorAll(".scope-heading"),
  ].map((h) => h.textContent);
  assert.deepEqual(cwHeadings, ["This thread", "Synced", "This device"]);

  controller.selectTab("sys");
  const sysPanel = document.getElementById("settings-panel-sys")!;
  assert.ok(sysPanel.querySelector("#set-audio-backend"));
  assert.ok(sysPanel.querySelector("#set-wake-lock"));
  assert.equal(document.getElementById("settings-panel-cw")!.querySelector("#set-audio-backend"), null);
  assert.equal(document.getElementById("settings-panel-style")!.querySelector("#set-wake-lock"), null);
  assert.ok(sysPanel.querySelector("#sys-reload-app-btn"));
  (document.getElementById("sys-reload-app-btn") as HTMLButtonElement).click();

  // Destructive System actions arm inline confirmation before firing callbacks.
  (document.getElementById("sys-clear-remote-btn") as HTMLButtonElement).click();
  assert.deepEqual(cleared, ["reload"]);
  (document.getElementById("sys-clear-remote-btn-cancel") as HTMLButtonElement).click();
  assert.deepEqual(cleared, ["reload"]);
  (document.getElementById("sys-clear-remote-btn") as HTMLButtonElement).click();
  (document.getElementById("sys-clear-remote-btn-confirm") as HTMLButtonElement).click();

  (document.getElementById("sys-clear-local-btn") as HTMLButtonElement).click();
  (document.getElementById("sys-clear-local-btn-confirm") as HTMLButtonElement).click();

  (document.getElementById("sys-reset-all-btn") as HTMLButtonElement).click();
  assert.ok(sysPanel.textContent!.includes("Reset all local settings, cached works, and local threads"));
  (document.getElementById("sys-reset-all-btn-confirm") as HTMLButtonElement).click();
  assert.ok(sysPanel.textContent!.includes("Resetting local data…"));

  (document.getElementById("sys-export-diag-btn") as HTMLButtonElement).click();
  assert.deepEqual(cleared, ["reload", "remote", "local", "all", "diag"]);
});

test("wcag_controls: ThreadsModalController displays conflict banner, Current work, >= 7 search threshold, and Add/Source unavailable", () => {
  const { document } = loadShellDom();

  const modal = new ThreadsModalController({
    modal: document.getElementById("threads-modal") as HTMLElement,
    backdrop: document.getElementById("threads-backdrop") as HTMLElement,
    closeBtn: document.getElementById("threads-close-btn") as HTMLButtonElement,
    conflictBanner: document.getElementById("threads-conflict-banner") as HTMLElement,
    searchWrap: document.getElementById("threads-search-wrap") as HTMLElement,
    searchInput: document.getElementById("threads-search-input") as HTMLInputElement,
    currentSection: document.getElementById("threads-current-section") as HTMLElement,
    otherList: document.getElementById("threads-other-list") as HTMLElement,
    newThreadBtn: document.getElementById("new-thread-btn") as HTMLButtonElement,
    onSelectThread: () => {},
    onCreateThread: () => {},
    onRenameThread: () => {},
    onDeleteThread: () => {},
    onDownloadWork: () => {},
    onResolveKeepOffline: () => {},
    onResolveUseServer: () => {},
    onResolveKeepBoth: () => {},
  });

  const makeRec = (id: string, workId: string, workTitle: string, pluginId: string, conflictOf: string | null = null): ThreadRecord => ({
    id,
    currentThread: createDefaultListeningThread({
      id,
      name: `Thread ${id}`,
      pluginId,
      workId,
      workTitle,
      pluginRef: workId,
      unitId: "u1",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: "u1",
    conflictOfThreadId: conflictOf,
    origin: "remote",
  });

  const baseRecords = [
    makeRec("t1", "w1", "Odyssey", "src-ready"),
    makeRec("t2", "w2", "Iliad", "src-ready"),
    makeRec("t3", "w3", "Aeneid", "src-down", "t1"),
  ];

  modal.open({
    records: baseRecords,
    activeThreadId: "t1",
    downloadedWorkIds: new Set(["w1"]),
    plugins: [
      { id: "src-ready", displayName: "Ready Source", status: "ready" },
      { id: "src-down", displayName: "Down Source", status: "unavailable" },
    ],
    sourceNames: { "src-ready": "Ready Source", "src-down": "Down Source" },
  });

  assert.equal(document.getElementById("threads-search-wrap")!.hasAttribute("hidden"), true);
  assert.equal(document.getElementById("threads-conflict-banner")!.hasAttribute("hidden"), false);
  assert.ok(
    document
      .getElementById("threads-current-section")!
      .textContent!.includes("Current: Odyssey"),
  );
  const otherHtml = document.getElementById("threads-other-list")!.innerHTML;
  assert.ok(otherHtml.includes("Add Iliad"));
  assert.ok(otherHtml.includes("Source unavailable"));
  assert.ok(otherHtml.includes("Keep offline copy"));

  // Expanding to >= 7 threads reveals search filter
  const sevenRecords = [
    ...baseRecords,
    makeRec("t4", "w1", "Odyssey", "src-ready"),
    makeRec("t5", "w2", "Iliad", "src-ready"),
    makeRec("t6", "w2", "Iliad", "src-ready"),
    makeRec("t7", "w2", "Iliad", "src-ready"),
  ];
  modal.update({
    records: sevenRecords,
    activeThreadId: "t1",
    downloadedWorkIds: new Set(["w1"]),
    plugins: [{ id: "src-ready", displayName: "Ready Source", status: "ready" }],
    sourceNames: {},
  });
  assert.equal(document.getElementById("threads-search-wrap")!.hasAttribute("hidden"), false);

  // Aligned editions sharing canonicalWorkId group together under Current work with edition labels.
  const alignedWorks: LibraryWorkRecord[] = [
    {
      pluginId: "src-ready",
      workId: "w1",
      workTitle: "Odyssey (A)",
      workRef: "w1",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "canon-epic",
      editionLabel: "Ed-A",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00Z",
    },
    {
      pluginId: "src-ready",
      workId: "w4",
      workTitle: "Odyssey (B)",
      workRef: "w4",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "canon-epic",
      editionLabel: "Ed-B",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00Z",
    },
  ];
  modal.update({
    records: [
      makeRec("t1", "w1", "Odyssey (A)", "src-ready"),
      makeRec("t4", "w4", "Odyssey (B)", "src-ready"),
      makeRec("t2", "w2", "Iliad", "src-ready"),
    ],
    activeThreadId: "t1",
    downloadedWorkIds: new Set(["w1", "w4"]),
    plugins: [{ id: "src-ready", displayName: "Ready Source", status: "ready" }],
    sourceNames: {},
    libraryWorks: alignedWorks,
  });
  const currentHtml = document.getElementById("threads-current-section")!.innerHTML;
  assert.ok(currentHtml.includes("Thread t1"));
  assert.ok(currentHtml.includes("Thread t4"));
  assert.ok(currentHtml.includes("Ed-A"));
  assert.ok(currentHtml.includes("Ed-B"));
  assert.equal(document.getElementById("threads-other-list")!.innerHTML.includes("Thread t4"), false);

  // Composite work keys prevent cross-source workId collisions while keeping legacy bare workId compatible.
  modal.update({
    records: [
      makeRec("t1", "w1", "Odyssey (Src A)", "src-a"),
      makeRec("t2", "w1", "Genesis (Src B)", "src-b"),
    ],
    activeThreadId: "t1",
    downloadedWorkIds: new Set([makeWorkKey("src-a", "w1")]),
    plugins: [
      { id: "src-a", displayName: "Source A", status: "ready" },
      { id: "src-b", displayName: "Source B", status: "ready" },
    ],
    sourceNames: { "src-a": "Source A", "src-b": "Source B" },
  });
  const t2CardHtml =
    document.querySelector('[data-thread-id="t2"]')?.innerHTML ?? "";
  assert.equal(t2CardHtml.includes("Switch"), false);
  assert.ok(t2CardHtml.includes("Add Genesis (Src B)"));
});

test("wcag_controls: thread settings remain visible when thread is null and CW Abbreviations open in a second modal", () => {
  const { document, window, controller, threadPatches, syncedPatches } =
    createControllerHarness();
  const device = createDefaultDeviceSettings();
  const synced = createDefaultSyncedSettings();

  controller.open(
    {
      device,
      synced,
      thread: null,
      activePlugin: null,
      swStatusLabel: "Active",
    },
    "cw",
  );

  // Thread-scoped sliders & inputs exist even when thread is null
  const wpmSlider = document.getElementById("set-wpm") as HTMLInputElement;
  const wpmNumber = document.getElementById("wpm-value") as HTMLInputElement;
  assert.equal(wpmSlider.type, "range");
  assert.equal(wpmSlider.value, "20");
  assert.equal(wpmNumber.value, "20");
  wpmSlider.value = "28";
  wpmSlider.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.deepEqual(threadPatches[0], { wpm: 28 });

  // Switch to Text tab: expose settings and Configure button exist; language lives in Appearance, no inline abbr list
  controller.selectTab("text");
  assert.ok(document.getElementById("set-expose-delay"));
  assert.ok(document.getElementById("set-expose-lead"));
  const langSelect = document.getElementById("set-language") as HTMLSelectElement;
  assert.ok(langSelect);
  assert.ok(document.getElementById("settings-panel-style")!.contains(langSelect));
  assert.equal(document.getElementById("settings-panel-text")!.contains(langSelect), false);
  assert.equal(document.querySelectorAll("[id^='set-cw-abbr-item-']").length, 0);

  const abbrToggle = document.getElementById("set-cw-abbr-lang-enabled") as HTMLInputElement;
  const abbrShow = document.getElementById("set-cw-abbr-show") as HTMLInputElement;
  assert.equal(abbrToggle.checked, false);
  assert.equal(abbrShow.checked, true);
  assert.equal(abbrShow.disabled, true);

  const cfgBtn = document.getElementById("cw-abbreviations-configure-btn") as HTMLButtonElement;
  assert.match(cfgBtn.textContent ?? "", /^Configure \(\d+\/\d+\)$/);
  cfgBtn.click();

  const abbrModal = document.getElementById("cw-abbreviations-modal") as HTMLElement;
  assert.equal(abbrModal.hidden, false);
  const modalItems = document.querySelectorAll("#cw-abbreviations-list input[type='checkbox']");
  assert.ok(modalItems.length > 0);

  (document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement).click();
  assert.equal(
    document.getElementById("cw-abbreviations-modal-count")!.textContent,
    `0/${modalItems.length}`,
  );
  (document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement).click();
  assert.equal(abbrModal.hidden, true);
  assert.equal(syncedPatches.length, 1);
  const abbrUpdate = (syncedPatches[0]!["cwAbbreviationsByLanguage"] as Record<string, { disabledIds: string[] }>)["en"]!;
  assert.equal(abbrUpdate.disabledIds.length, modalItems.length);
});

test("wcag_controls: bindGuardedNumericSlider suppresses accidental touch taps and vertical scrolls", () => {
  const { document, window } = loadShellDom();
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "5";
  slider.max = "60";
  slider.step = "1";
  slider.value = "20";
  const num = document.createElement("input");
  num.type = "text";
  num.value = "20";
  document.body.append(slider, num);

  const emitted: number[] = [];
  bindGuardedNumericSlider({
    slider,
    numberInput: num,
    min: 5,
    max: 60,
    step: 1,
    onChange: (v) => emitted.push(v),
  });

  // 1. Accidental touch tap without horizontal drag
  slider.dispatchEvent(
    Object.assign(new window.Event("pointerdown"), {
      pointerType: "touch",
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    }),
  );
  slider.value = "42";
  slider.dispatchEvent(new window.Event("input"));
  assert.equal(slider.value, "20");
  slider.dispatchEvent(
    Object.assign(new window.Event("pointerup"), {
      pointerType: "touch",
      pointerId: 1,
      clientX: 101,
      clientY: 100,
    }),
  );
  assert.deepEqual(emitted, []);
  assert.equal(slider.value, "20");

  // 2. Vertical scroll inside drawer cancels slider move
  slider.dispatchEvent(
    Object.assign(new window.Event("pointerdown"), {
      pointerType: "touch",
      pointerId: 2,
      clientX: 100,
      clientY: 100,
    }),
  );
  slider.dispatchEvent(
    Object.assign(new window.Event("pointermove"), {
      pointerType: "touch",
      pointerId: 2,
      clientX: 102,
      clientY: 120,
    }),
  );
  slider.value = "48";
  slider.dispatchEvent(new window.Event("input"));
  assert.equal(slider.value, "20");
  assert.deepEqual(emitted, []);

  // 3. Explicit horizontal touch drag (>= 10px, dx > dy) commits
  slider.dispatchEvent(
    Object.assign(new window.Event("pointerdown"), {
      pointerType: "touch",
      pointerId: 3,
      clientX: 100,
      clientY: 100,
    }),
  );
  slider.value = "35";
  slider.dispatchEvent(new window.Event("input"));
  slider.dispatchEvent(
    Object.assign(new window.Event("pointermove"), {
      pointerType: "touch",
      pointerId: 3,
      clientX: 122,
      clientY: 103,
    }),
  );
  assert.equal(slider.value, "35");
  assert.equal(num.value, "35");
  assert.deepEqual(emitted, [35]);
  slider.dispatchEvent(
    Object.assign(new window.Event("pointerup"), {
      pointerType: "touch",
      pointerId: 3,
      clientX: 122,
      clientY: 103,
    }),
  );

  // 4. Number input validates/clamps on Enter and reverts on Escape
  num.value = "99";
  num.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "Enter" }));
  assert.equal(num.value, "60");
  assert.equal(slider.value, "60");
  assert.deepEqual(emitted, [35, 60]);

  num.value = "10";
  num.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "Escape" }));
  assert.equal(num.value, "60");
  assert.deepEqual(emitted, [35, 60]);
});

test("wcag_controls: SettingsDrawerController switches labels, scope headings, and modal controls to Spanish", () => {
  const { document, controller } = createControllerHarness();
  const device = createDefaultDeviceSettings("", "es");
  const synced = createDefaultSyncedSettings();

  controller.open(
    {
      device,
      synced,
      thread: null,
      activePlugin: null,
      swStatusLabel: "Active",
    },
    "cw",
  );

  const cwHeadings = [
    ...document
      .getElementById("settings-panel-cw")!
      .querySelectorAll(".scope-heading"),
  ].map((h) => h.textContent);
  assert.deepEqual(cwHeadings, [
    "Este hilo",
    "Sincronizado",
    "Este dispositivo",
  ]);
  const wpmLabel = document.querySelector('label[for="set-wpm"]');
  assert.equal(wpmLabel?.textContent, "Velocidad");

  controller.selectTab("sys");
  assert.equal(
    document.getElementById("sys-reload-app-btn")?.textContent,
    "Recargar app",
  );

  controller.selectTab("style");
  const langLabel = document.querySelector('label[for="set-language"]');
  assert.equal(langLabel?.textContent, "Idioma");

  controller.selectTab("text");
  const cfgBtn = document.getElementById("cw-abbreviations-configure-btn") as HTMLButtonElement;
  assert.match(cfgBtn.textContent ?? "", /^Configurar \(\d+\/\d+\)$/);
  cfgBtn.click();
  assert.equal(document.getElementById("cw-abbreviations-modal")!.hidden, false);
  assert.ok(
    document.querySelectorAll("#cw-abbreviations-list input[type='checkbox']").length > 0,
  );
});

test("wcag_controls: SettingsDrawerController shows edition selector for >=2 aligned editions and keeps UI language separate from documentLanguage", () => {
  const { document, controller } = createControllerHarness();
  const device = createDefaultDeviceSettings("", "en");
  const synced = createDefaultSyncedSettings();
  const thread = createDefaultListeningThread({
    id: "t1",
    name: "Spanish Work",
    pluginId: "src-a",
    workId: "ed-es",
    workTitle: "Spanish Edition",
    pluginRef: "ed-es",
    unitId: "u1",
    language: "en",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
  });
  const editions: LibraryWorkRecord[] = [
    {
      pluginId: "src-a",
      workId: "ed-en",
      workTitle: "English Edition",
      workRef: "ed-en",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "canon-w",
      editionLabel: "Edition EN",
      topBarNavDepth: 2,
      language: "en",
      addedAt: "2026-01-01T00:00:00Z",
    },
    {
      pluginId: "src-a",
      workId: "ed-es",
      workTitle: "Spanish Edition",
      workRef: "ed-es",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "canon-w",
      editionLabel: "Edition ES",
      topBarNavDepth: 2,
      language: "es",
      addedAt: "2026-01-01T00:00:00Z",
    },
  ];

  controller.open(
    {
      device,
      synced,
      thread,
      activePlugin: {
        id: "src-a",
        displayName: "Source A",
        status: "ready",
        settingsSchema: {
          type: "object",
          properties: {
            verseNumbers: {
              type: "boolean",
              scope: "thread",
              default: true,
              label: { en: "Verse Numbers", es: "Versículos" },
            },
          },
        },
      },
      swStatusLabel: "Active",
      alignedEditions: editions,
      activeWorkKey: "src-a\u0000ed-es",
      documentLanguage: "es",
    },
    "src",
  );

  // Edition switcher renders in Settings -> Source alongside plugin settings (and not in Text).
  const srcPanel = document.getElementById("settings-panel-src")!;
  const textPanel = document.getElementById("settings-panel-text")!;
  const edSelect = document.getElementById("set-edition") as HTMLSelectElement;
  assert.ok(srcPanel.contains(edSelect));
  assert.equal(textPanel.contains(edSelect), false);
  assert.equal(edSelect.parentElement!.hidden, false);
  assert.equal(edSelect.options.length, 2);
  assert.ok(srcPanel.textContent!.includes("Source: Source A"));
  assert.ok(srcPanel.textContent!.includes("Verse Numbers"));

  // UI language stays English ("Language") under Appearance while using documentLanguage ("es") for CW abbreviations on Text.
  controller.selectTab("style");
  assert.equal(document.querySelector('label[for="set-language"]')?.textContent, "Language");
  controller.selectTab("text");
  const cfgBtn = document.getElementById("cw-abbreviations-configure-btn") as HTMLButtonElement;
  assert.match(cfgBtn.textContent ?? "", /^Configure \(\d+\/\d+\)$/);
});

test("wcag_controls: CW Abbreviations selector lets user switch languages while defaulting to documentLanguage and normalizing keys", () => {
  const { document, controller, syncedPatches } = createControllerHarness();
  const device = createDefaultDeviceSettings("", "es");
  const synced = createDefaultSyncedSettings();

  controller.open(
    {
      device,
      synced,
      thread: null,
      activePlugin: null,
      swStatusLabel: "Active",
      documentLanguage: "en-US",
    },
    "text",
  );

  const langSelect = document.getElementById("set-cw-abbr-lang") as HTMLSelectElement;
  const cfgBtn = document.getElementById("cw-abbreviations-configure-btn") as HTMLButtonElement;
  const modalTitle = document.getElementById("cw-abbreviations-modal-title") as HTMLElement;
  const doneBtn = document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement;
  const abbrevLine = document.querySelector(".setting-abbrev-line") as HTMLElement;
  assert.ok(abbrevLine);
  assert.ok(abbrevLine.contains(document.getElementById("set-cw-abbr-lang-enabled")));
  assert.ok(abbrevLine.contains(langSelect));
  assert.ok(abbrevLine.contains(cfgBtn));

  // Defaults to normalized active document language ("en-US" -> "en") even when UI is Spanish.
  assert.equal(
    [...langSelect.options].find((o) => o.selected)?.value,
    "en",
  );
  assert.deepEqual(
    [...langSelect.options].map((o) => [o.value, o.textContent]),
    [
      ["en", "Inglés"],
      ["es", "Español"],
    ],
  );
  assert.equal(cfgBtn.textContent, "Configurar (41/41)");

  cfgBtn.click();
  assert.equal(modalTitle.textContent, "Abreviaturas CW — Inglés");
  assert.match(
    document.getElementById("cw-abbreviations-list")?.textContent ?? "",
    /ABOUT → ABT/,
  );
  doneBtn.click();

  // Switching selector to Spanish lets user browse/configure Spanish abbreviations while viewing English work.
  for (const opt of langSelect.options) {
    if (opt.value !== "es") opt.selected = false;
  }
  [...langSelect.options].find((o) => o.value === "es")!.selected = true;
  langSelect.dispatchEvent(new document.defaultView!.Event("change"));

  assert.equal(cfgBtn.textContent, "Configurar (14/14)");
  cfgBtn.click();
  assert.equal(modalTitle.textContent, "Abreviaturas CW — Español");
  assert.match(
    document.getElementById("cw-abbreviations-list")?.textContent ?? "",
    /ADIÓS → ADS/,
  );
  (document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement).click();
  doneBtn.click();

  const abbrPatch = syncedPatches[syncedPatches.length - 1]?.["cwAbbreviationsByLanguage"] as
    | Record<string, { enabled: boolean; disabledIds: string[] }>
    | undefined;
  assert.ok(abbrPatch?.["es"]);
  assert.equal(abbrPatch["es"]!.disabledIds.length, 14);

  // Switching documentLanguage via update() resets the selector to the new document's normalized language.
  controller.update({
    device,
    synced: {
      ...synced,
      cwAbbreviationsByLanguage: abbrPatch,
    },
    thread: null,
    activePlugin: null,
    swStatusLabel: "Active",
    documentLanguage: "es-MX",
  });
  assert.equal(
    [...langSelect.options].find((o) => o.selected)?.value,
    "es",
  );
  assert.equal(cfgBtn.textContent, "Configurar (0/14)");

  // Toggling enabled while documentLanguage is "es-MX" stores under canonical key "es".
  const toggleCheck = document.getElementById("set-cw-abbr-lang-enabled") as HTMLInputElement;
  toggleCheck.checked = true;
  toggleCheck.dispatchEvent(new document.defaultView!.Event("change"));
  const togglePatch = syncedPatches[syncedPatches.length - 1]?.["cwAbbreviationsByLanguage"] as
    | Record<string, { enabled: boolean; disabledIds: string[] }>
    | undefined;
  assert.equal(togglePatch?.["es"]?.enabled, true);
  assert.equal(togglePatch?.["es-MX"], undefined);
});

test("wcag_controls: CW Abbreviations prefers documentLanguage over thread.language while falling back to active thread language", () => {
  const { document, controller } = createControllerHarness();
  const device = createDefaultDeviceSettings("", "en");
  const synced = createDefaultSyncedSettings();
  const thread = createDefaultListeningThread({
    id: "t-stale-lang",
    name: "English Work",
    pluginId: "text",
    workId: "en/gettysburg-address",
    workTitle: "Gettysburg Address",
    pluginRef: "en/gettysburg-address",
    unitId: "en/gettysburg-address",
    language: "es",
    lastUsedAt: "2026-12-17T00:00:00.000Z",
  });

  // Explicit documentLanguage ("en") overrides thread.language ("es") for abbreviations while UI stays Spanish.
  controller.open(
    {
      device,
      synced,
      thread,
      activePlugin: null,
      swStatusLabel: "Active",
      documentLanguage: "en",
    },
    "text",
  );

  const langSelect = document.getElementById("set-cw-abbr-lang") as HTMLSelectElement;
  const cfgBtn = document.getElementById("cw-abbreviations-configure-btn") as HTMLButtonElement;
  const modalTitle = document.getElementById("cw-abbreviations-modal-title") as HTMLElement;

  assert.equal(
    [...langSelect.options].find((o) => o.selected)?.value,
    "en",
  );
  assert.equal(cfgBtn.textContent, "Configurar (41/41)");
  cfgBtn.click();
  assert.equal(modalTitle.textContent, "Abreviaturas CW — Inglés");
  assert.match(
    document.getElementById("cw-abbreviations-list")?.textContent ?? "",
    /ABOUT → ABT/,
  );

  // Issue #23: Select All / Select None & Configure inactive states and aria-labels.
  const esLocale = getLocale("es");
  const enLocale = getLocale("en");
  const selectAllBtn = document.getElementById("cw-abbreviations-select-all-btn") as HTMLButtonElement;
  const selectNoneBtn = document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement;
  assert.equal(selectAllBtn.disabled, true);
  assert.equal(
    selectAllBtn.getAttribute("aria-label"),
    esLocale.settings.selectAllUnavailableAriaLabel,
  );
  assert.equal(selectNoneBtn.disabled, false);
  assert.equal(selectNoneBtn.getAttribute("aria-label"), null);

  selectNoneBtn.click();
  assert.equal(selectNoneBtn.disabled, true);
  assert.equal(
    selectNoneBtn.getAttribute("aria-label"),
    esLocale.settings.selectNoneUnavailableAriaLabel,
  );
  assert.equal(selectAllBtn.disabled, false);
  assert.equal(selectAllBtn.getAttribute("aria-label"), null);
  (document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement).click();

  // When documentLanguage is omitted, abbreviations fall back to the active thread language ("es").
  controller.update({
    device,
    synced,
    thread,
    activePlugin: null,
    swStatusLabel: "Active",
  });
  assert.equal(
    [...langSelect.options].find((o) => o.selected)?.value,
    "es",
  );

  controller.update({
    device,
    synced,
    thread: null,
    activePlugin: null,
    swStatusLabel: "Active",
    documentLanguage: "fr",
  });
  assert.equal(cfgBtn.disabled, true);
  assert.equal(
    cfgBtn.getAttribute("aria-label"),
    enLocale.settings.configureAbbrevUnavailableAriaLabel,
  );
});

test("Issue #26: Language sits under This thread in Appearance and follows active thread language", () => {
  const { document, controller } = createControllerHarness();
  const device = createDefaultDeviceSettings("", "en");
  const synced = createDefaultSyncedSettings();
  const thread = createDefaultListeningThread({
    id: "t-es",
    name: "Spanish Thread",
    pluginId: "text",
    workId: "es/doc",
    workTitle: "Obra",
    pluginRef: "es/doc",
    unitId: "es/doc",
    language: "es",
    lastUsedAt: "2026-12-19T00:00:00.000Z",
  });

  // Even when device default language is "en", opening with a "es" thread applies Spanish UI & selects "es".
  controller.open(
    {
      device,
      synced,
      thread,
      activePlugin: null,
      swStatusLabel: "Active",
    },
    "style",
  );

  const stylePanel = document.getElementById("settings-panel-style")!;
  const scopeHeadings = [...stylePanel.querySelectorAll(".scope-heading")];
  assert.deepEqual(
    scopeHeadings.map((el) => el.textContent),
    ["Este hilo", "Este dispositivo"],
  );

  const langSelect = document.getElementById("set-language") as HTMLSelectElement;
  const themeSelect = document.getElementById("set-theme") as HTMLSelectElement;
  const langRow = langSelect.closest(".setting-row")!;
  const themeRow = themeSelect.closest(".setting-row")!;
  const children = [...stylePanel.children];
  const threadHeadingIdx = children.indexOf(scopeHeadings[0]!);
  const langRowIdx = children.indexOf(langRow);
  const deviceHeadingIdx = children.indexOf(scopeHeadings[1]!);
  const themeRowIdx = children.indexOf(themeRow);
  assert.ok(
    threadHeadingIdx >= 0 &&
      threadHeadingIdx < langRowIdx &&
      langRowIdx < deviceHeadingIdx &&
      deviceHeadingIdx < themeRowIdx,
  );

  assert.equal(document.querySelector('label[for="set-language"]')?.textContent, "Idioma");
  assert.equal(langSelect.value, "es");

  // With thread: null, falls back to device defaultThreadPrefs.language ("en").
  controller.update({
    device,
    synced,
    thread: null,
    activePlugin: null,
    swStatusLabel: "Active",
  });
  assert.deepEqual(
    scopeHeadings.map((el) => el.textContent),
    ["This thread", "This device"],
  );
  assert.equal(document.querySelector('label[for="set-language"]')?.textContent, "Language");
  assert.equal(langSelect.value, "en");
});

test("issue #23: ThreadsModalController sets inactive aria-label on disabled New thread button", () => {
  const { document } = loadShellDom();
  const enLocale = getLocale("en");
  const modal = new ThreadsModalController({
    modal: document.getElementById("threads-modal") as HTMLElement,
    backdrop: document.getElementById("threads-backdrop") as HTMLElement,
    closeBtn: document.getElementById("threads-close-btn") as HTMLButtonElement,
    conflictBanner: document.getElementById("threads-conflict-banner") as HTMLElement,
    searchWrap: document.getElementById("threads-search-wrap") as HTMLElement,
    searchInput: document.getElementById("threads-search-input") as HTMLInputElement,
    currentSection: document.getElementById("threads-current-section") as HTMLElement,
    otherList: document.getElementById("threads-other-list") as HTMLElement,
    newThreadBtn: document.getElementById("new-thread-btn") as HTMLButtonElement,
    onSelectThread: () => {},
    onCreateThread: () => {},
    onRenameThread: () => {},
    onDeleteThread: () => {},
    onDownloadWork: () => {},
    onResolveKeepOffline: () => {},
    onResolveUseServer: () => {},
    onResolveKeepBoth: () => {},
  });

  modal.open({
    records: [],
    activeThreadId: null,
    downloadedWorkIds: new Set(),
    plugins: [],
    sourceNames: {},
  });
  const newBtn = document.getElementById("new-thread-btn") as HTMLButtonElement;
  assert.equal(newBtn.disabled, true);
  assert.equal(
    newBtn.getAttribute("aria-label"),
    enLocale.threads.newThreadUnavailableAriaLabel,
  );

  modal.update({
    records: [
      {
        id: "t1",
        currentThread: createDefaultListeningThread({
          id: "t1",
          name: "Thread 1",
          pluginId: "p1",
          workId: "w1",
          workTitle: "Work 1",
          pluginRef: "w1",
          unitId: "u1",
          lastUsedAt: "2026-01-01T00:00:00.000Z",
        }),
        lastSyncedRevision: 1,
        lastSyncedSnapshot: null,
        syncedOwnerUserId: null,
        conflictOfThreadId: null,
        origin: "remote",
      },
    ],
    activeThreadId: "t1",
    downloadedWorkIds: new Set(["p1\u0000w1"]),
    plugins: [{ id: "p1", displayName: "Source", status: "ready" }],
    sourceNames: { p1: "Source" },
  });
  assert.equal(newBtn.disabled, false);
  assert.equal(newBtn.getAttribute("aria-label"), null);
});

test("Issue #39: Omit Punctuation modal configures omitted keys without Morse patterns and notes headers excluded", () => {
  const { document } = loadShellDom();
  const syncedChanges: Array<Partial<ReturnType<typeof createDefaultSyncedSettings>>> = [];
  const ctrl = new SettingsDrawerController(
    {
      drawer: document.getElementById("settings-drawer") as HTMLElement,
      backdrop: document.getElementById("settings-backdrop") as HTMLElement,
      closeBtn: document.getElementById("settings-close-btn") as HTMLButtonElement,
      resetBtn: document.getElementById("settings-reset-btn") as HTMLButtonElement,
      tabButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]")),
      panels: {
        cw: document.getElementById("settings-panel-cw") as HTMLElement,
        text: document.getElementById("settings-panel-text") as HTMLElement,
        src: document.getElementById("settings-panel-src") as HTMLElement,
        style: document.getElementById("settings-panel-style") as HTMLElement,
        sys: document.getElementById("settings-panel-sys") as HTMLElement,
      },
      abbrevBackdrop: document.getElementById("cw-abbreviations-backdrop") as HTMLElement,
      abbrevModal: document.getElementById("cw-abbreviations-modal") as HTMLElement,
      abbrevModalTitle: document.getElementById("cw-abbreviations-modal-title") as HTMLElement,
      abbrevModalCount: document.getElementById("cw-abbreviations-modal-count") as HTMLElement,
      abbrevModalHint: document.getElementById("cw-abbreviations-modal-hint") as HTMLElement,
      abbrevSelectAllBtn: document.getElementById("cw-abbreviations-select-all-btn") as HTMLButtonElement,
      abbrevSelectNoneBtn: document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement,
      abbrevList: document.getElementById("cw-abbreviations-list") as HTMLElement,
      abbrevDoneBtn: document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement,
      omitPunctBackdrop: document.getElementById("omit-punctuation-backdrop") as HTMLElement,
      omitPunctModal: document.getElementById("omit-punctuation-modal") as HTMLElement,
      omitPunctModalTitle: document.getElementById("omit-punctuation-modal-title") as HTMLElement,
      omitPunctModalCount: document.getElementById("omit-punctuation-modal-count") as HTMLElement,
      omitPunctModalHint: document.getElementById("omit-punctuation-modal-hint") as HTMLElement,
      omitPunctKeepEndingsBtn: document.getElementById("omit-punctuation-keep-endings-btn") as HTMLButtonElement,
      omitPunctSelectAllBtn: document.getElementById("omit-punctuation-select-all-btn") as HTMLButtonElement,
      omitPunctSelectNoneBtn: document.getElementById("omit-punctuation-select-none-btn") as HTMLButtonElement,
      omitPunctList: document.getElementById("omit-punctuation-list") as HTMLElement,
      omitPunctDoneBtn: document.getElementById("omit-punctuation-done-btn") as HTMLButtonElement,
    },
    {
      onDeviceChange: () => {},
      onSyncedChange: (patch) => syncedChanges.push(patch),
      onThreadChange: () => {},
      onThreadPluginSettingChange: () => {},
      onGlobalPluginSettingChange: () => {},
      onClearRemoteContent: () => {},
      onClearLocalImports: () => {},
      onResetAllLocalData: () => {},
      onReloadApp: () => {},
      onExportDiagnostics: () => {},
      onResetDefaults: () => {},
    },
  );

  ctrl.open({
    device: createDefaultDeviceSettings(),
    synced: createDefaultSyncedSettings(),
    thread: null,
    activePlugin: null,
    swStatusLabel: "Ready",
  });
  ctrl.selectTab("text");

  const toggle = document.getElementById("set-omit-punct-toggle") as HTMLInputElement;
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  toggle.dispatchEvent(new document.defaultView!.Event("change"));
  assert.equal(syncedChanges[0]?.omitPunctuationEnabled, true);

  (document.getElementById("set-omit-punct-configure") as HTMLButtonElement).click();
  assert.equal(ctrl.isOmitPunctModalOpen(), true);
  const modalText = (document.getElementById("omit-punctuation-modal") as HTMLElement).textContent ?? "";
  assert.ok(modalText.includes("Does not apply to headers"));
  assert.equal(modalText.includes(".-.-.-"), false);
  assert.equal(modalText.includes("--..--"), false);

  (document.getElementById("omit-punctuation-keep-endings-btn") as HTMLButtonElement).click();
  assert.equal((document.getElementById("omit-punctuation-modal-count") as HTMLElement).textContent, "13/18");

  (document.getElementById("omit-punctuation-done-btn") as HTMLButtonElement).click();
  assert.equal(ctrl.isOmitPunctModalOpen(), false);
  const saved = syncedChanges[1]?.omittedPunctuation ?? [];
  assert.equal(saved.length, 13);
  assert.equal(saved.includes("."), false);
  assert.equal(saved.includes(","), false);
  assert.equal(saved.includes("?"), false);
  assert.equal(saved.includes("!"), false);
  assert.equal(saved.includes("/"), false);
  assert.equal(saved.includes(";"), true);
});

test("Issue #38: Text Display select switches after/before/never and hides inapplicable sliders", () => {
  const { document, controller, threadPatches } = createControllerHarness();
  const baseDevice = createDefaultDeviceSettings("", "en");
  const baseSynced = createDefaultSyncedSettings();
  const baseThread = createDefaultListeningThread({
    id: "t-display",
    name: "Display Test",
    pluginId: "text",
    workId: "w1",
    workTitle: "Work 1",
    pluginRef: "ref1",
    unitId: "u1",
    language: "en",
  });

  const renderMode = (exposeWordBeforePlaying: boolean, hideText: boolean): void => {
    controller.open(
      {
        device: baseDevice,
        synced: baseSynced,
        thread: { ...baseThread, exposeWordBeforePlaying, hideText },
        activePlugin: null,
        swStatusLabel: "Active",
      },
      "text",
    );
  };

  renderMode(false, false);
  const select = document.getElementById("set-text-display") as HTMLSelectElement;
  const delayRow = document.getElementById("set-expose-delay")?.closest(".setting-row") as HTMLElement;
  const leadRow = document.getElementById("set-expose-lead")?.closest(".setting-row") as HTMLElement;
  assert.equal(select.value, "after");
  assert.equal(delayRow.hidden, false);
  assert.equal(leadRow.hidden, true);

  const selectOption = (el: HTMLSelectElement, value: string): void => {
    let target: HTMLOptionElement | null = null;
    for (const opt of [...el.options]) {
      if (opt.value === value) {
        target = opt;
      } else {
        opt.selected = false;
      }
    }
    if (target) {
      target.selected = true;
    }
    el.dispatchEvent(new document.defaultView!.Event("change"));
  };

  // Switch to before
  selectOption(select, "before");
  assert.deepEqual(threadPatches.at(-1), { hideText: false, exposeWordBeforePlaying: true });
  renderMode(true, false);
  assert.equal(delayRow.hidden, false);
  assert.equal(leadRow.hidden, false);

  // Switch to never (preserves exposeWordBeforePlaying by patching only hideText)
  selectOption(select, "never");
  assert.deepEqual(threadPatches.at(-1), { hideText: true });
  renderMode(true, true);
  assert.equal(delayRow.hidden, true);
  assert.equal(leadRow.hidden, true);

  // Switch back to after
  selectOption(select, "after");
  assert.deepEqual(threadPatches.at(-1), { hideText: false, exposeWordBeforePlaying: false });
});

test("Issue #57: Omit Punctuation modal renders mode selects, syncs bulk buttons, prunes defaults, and localizes to Spanish", () => {
  const { document } = loadShellDom();
  const syncedChanges: Array<Partial<ReturnType<typeof createDefaultSyncedSettings>>> = [];
  const ctrl = new SettingsDrawerController(
    {
      drawer: document.getElementById("settings-drawer") as HTMLElement,
      backdrop: document.getElementById("settings-backdrop") as HTMLElement,
      closeBtn: document.getElementById("settings-close-btn") as HTMLButtonElement,
      resetBtn: document.getElementById("settings-reset-btn") as HTMLButtonElement,
      tabButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]")),
      panels: {
        cw: document.getElementById("settings-panel-cw") as HTMLElement,
        text: document.getElementById("settings-panel-text") as HTMLElement,
        src: document.getElementById("settings-panel-src") as HTMLElement,
        style: document.getElementById("settings-panel-style") as HTMLElement,
        sys: document.getElementById("settings-panel-sys") as HTMLElement,
      },
      abbrevBackdrop: document.getElementById("cw-abbreviations-backdrop") as HTMLElement,
      abbrevModal: document.getElementById("cw-abbreviations-modal") as HTMLElement,
      abbrevModalTitle: document.getElementById("cw-abbreviations-modal-title") as HTMLElement,
      abbrevModalCount: document.getElementById("cw-abbreviations-modal-count") as HTMLElement,
      abbrevModalHint: document.getElementById("cw-abbreviations-modal-hint") as HTMLElement,
      abbrevSelectAllBtn: document.getElementById("cw-abbreviations-select-all-btn") as HTMLButtonElement,
      abbrevSelectNoneBtn: document.getElementById("cw-abbreviations-select-none-btn") as HTMLButtonElement,
      abbrevList: document.getElementById("cw-abbreviations-list") as HTMLElement,
      abbrevDoneBtn: document.getElementById("cw-abbreviations-done-btn") as HTMLButtonElement,
      omitPunctBackdrop: document.getElementById("omit-punctuation-backdrop") as HTMLElement,
      omitPunctModal: document.getElementById("omit-punctuation-modal") as HTMLElement,
      omitPunctModalTitle: document.getElementById("omit-punctuation-modal-title") as HTMLElement,
      omitPunctModalCount: document.getElementById("omit-punctuation-modal-count") as HTMLElement,
      omitPunctModalHint: document.getElementById("omit-punctuation-modal-hint") as HTMLElement,
      omitPunctKeepEndingsBtn: document.getElementById("omit-punctuation-keep-endings-btn") as HTMLButtonElement,
      omitPunctSelectAllBtn: document.getElementById("omit-punctuation-select-all-btn") as HTMLButtonElement,
      omitPunctSelectNoneBtn: document.getElementById("omit-punctuation-select-none-btn") as HTMLButtonElement,
      omitPunctList: document.getElementById("omit-punctuation-list") as HTMLElement,
      omitPunctDoneBtn: document.getElementById("omit-punctuation-done-btn") as HTMLButtonElement,
    },
    {
      onDeviceChange: () => {},
      onSyncedChange: (patch) => syncedChanges.push(patch),
      onThreadChange: () => {},
      onThreadPluginSettingChange: () => {},
      onGlobalPluginSettingChange: () => {},
      onClearRemoteContent: () => {},
      onClearLocalImports: () => {},
      onResetAllLocalData: () => {},
      onReloadApp: () => {},
      onExportDiagnostics: () => {},
      onResetDefaults: () => {},
    },
  );

  const synced = {
    ...createDefaultSyncedSettings(),
    omitPunctuationEnabled: true,
    omittedPunctuation: ["-"],
  };
  ctrl.open({
    device: createDefaultDeviceSettings(),
    synced,
    thread: null,
    activePlugin: null,
    swStatusLabel: "Ready",
  });
  ctrl.selectTab("text");
  (document.getElementById("set-omit-punct-configure") as HTMLButtonElement).click();

  const rows = Array.from(document.querySelectorAll<HTMLDivElement>(".omit-punct-row"));
  assert.equal(rows.length, 18);
  const findRow = (prefix: string) =>
    rows.find((r) => (r.querySelector(".omit-punct-text")?.textContent ?? "").startsWith(prefix))!;

  const hyphenSelect = findRow("- ").querySelector("select") as HTMLSelectElement;
  const colonSelect = findRow(": ").querySelector("select") as HTMLSelectElement;
  const commaSelect = findRow(", ").querySelector("select") as HTMLSelectElement;
  assert.equal(hyphenSelect.value, "space");
  assert.equal(hyphenSelect.disabled, false);
  assert.equal(colonSelect.value, "space");
  assert.equal(colonSelect.disabled, true);
  assert.equal(commaSelect.value, "delete");
  assert.equal(commaSelect.disabled, true);

  // Bulk buttons update select.disabled without firing change events.
  (document.getElementById("omit-punctuation-select-all-btn") as HTMLButtonElement).click();
  assert.equal(colonSelect.disabled, false);
  (document.getElementById("omit-punctuation-select-none-btn") as HTMLButtonElement).click();
  assert.equal(hyphenSelect.disabled, true);
  (document.getElementById("omit-punctuation-keep-endings-btn") as HTMLButtonElement).click();
  assert.equal(commaSelect.disabled, true);
  assert.equal(colonSelect.disabled, false);

  // Override ':' to delete and save.
  for (const opt of Array.from(colonSelect.options)) {
    if (opt.value !== "delete") opt.selected = false;
  }
  Array.from(colonSelect.options).find((opt) => opt.value === "delete")!.selected = true;
  (document.getElementById("omit-punctuation-done-btn") as HTMLButtonElement).click();
  assert.deepEqual(syncedChanges.at(-1)?.omittedPunctuationModes, { ":": "delete" });

  // Reopen in Spanish, verify labels, revert ':' to default 'space', and verify key is pruned.
  ctrl.open({
    device: createDefaultDeviceSettings(),
    synced: {
      ...synced,
      omittedPunctuation: [":"],
      omittedPunctuationModes: { ":": "delete" },
    },
    thread: createDefaultListeningThread({
      id: "t-es",
      name: "ES",
      pluginId: "demo",
      workId: "w",
      workTitle: "W",
      pluginRef: "u1",
      unitId: "u1",
      language: "es",
    }),
    activePlugin: null,
    swStatusLabel: "Listo",
  });
  ctrl.selectTab("text");
  (document.getElementById("set-omit-punct-configure") as HTMLButtonElement).click();
  const esRows = Array.from(document.querySelectorAll<HTMLDivElement>(".omit-punct-row"));
  const esColon = esRows
    .find((r) => (r.querySelector(".omit-punct-text")?.textContent ?? "").startsWith(": "))!
    .querySelector("select") as HTMLSelectElement;
  assert.equal(esColon.options[0]?.textContent, "Eliminar");
  assert.equal(esColon.options[1]?.textContent, "Espacio");
  assert.equal(esColon.value, "delete");
  for (const opt of Array.from(esColon.options)) {
    if (opt.value !== "space") opt.selected = false;
  }
  Array.from(esColon.options).find((opt) => opt.value === "space")!.selected = true;
  (document.getElementById("omit-punctuation-done-btn") as HTMLButtonElement).click();
  assert.deepEqual(syncedChanges.at(-1)?.omittedPunctuationModes, {});
});

test("Issue #60: ThreadsModalController shows quota status at >=80%, Not synced badge, and disable precedence", () => {
  const { document } = loadShellDom();
  const quotaStatusEl = document.getElementById("threads-quota-status") as HTMLElement;
  const newThreadBtn = document.getElementById("new-thread-btn") as HTMLButtonElement;
  const ctrl = new ThreadsModalController({
    modal: document.getElementById("threads-modal") as HTMLElement,
    backdrop: document.getElementById("threads-backdrop") as HTMLElement,
    closeBtn: document.getElementById("threads-close-btn") as HTMLButtonElement,
    conflictBanner: document.getElementById("threads-conflict-banner") as HTMLElement,
    searchWrap: document.getElementById("threads-search-wrap") as HTMLElement,
    searchInput: document.getElementById("threads-search-input") as HTMLInputElement,
    currentSection: document.getElementById("threads-current-section") as HTMLElement,
    otherList: document.getElementById("threads-other-list") as HTMLElement,
    quotaStatusEl,
    newThreadBtn,
    onSelectThread: () => {},
    onCreateThread: () => {},
    onRenameThread: () => {},
    onDeleteThread: () => {},
    onDownloadWork: () => {},
    onResolveKeepOffline: () => {},
    onResolveUseServer: () => {},
    onResolveKeepBoth: () => {},
  });

  const makeRec = (
    id: string,
    origin: "remote" | "local" = "remote",
    conflictOfThreadId: string | null = null,
  ): ThreadRecord => ({
    id,
    currentThread: createDefaultListeningThread({
      id,
      name: `Thread ${id}`,
      pluginId: "demo",
      workId: "w1",
      workTitle: "Work 1",
      pluginRef: "u1",
      unitId: "u1",
    }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId,
    origin,
  });

  const baseData = {
    downloadedWorkIds: new Set(["demo\u0000w1"]),
    plugins: [{ id: "demo", displayName: "Demo", status: "ready" as const }],
    sourceNames: { demo: "Demo" },
    signedIn: true,
    maxActiveThreads: 5,
  };

  // 3 syncable + 1 local + 1 conflict copy => activeSyncedCount = 3 (60% < 80%): hidden.
  ctrl.open({
    ...baseData,
    records: [
      makeRec("t1"),
      makeRec("t2"),
      makeRec("t3"),
      makeRec("local1", "local"),
      makeRec("conf1", "remote", "t1"),
    ],
    activeThreadId: "t1",
    threadSyncErrors: new Map([
      ["t3", { code: "thread_quota_exceeded", message: "Active limit reached" }],
    ]),
  });
  assert.equal(quotaStatusEl.hidden, true);
  assert.equal(newThreadBtn.disabled, false);
  const failedCard = document.querySelector<HTMLElement>('[data-thread-id="t3"]');
  assert.equal(failedCard?.dataset["syncError"], "thread_quota_exceeded");
  assert.match(failedCard?.textContent ?? "", /Not synced \(Thread limit reached\)/);

  // 4 syncable (80%): quota status visible, + New thread still enabled.
  ctrl.update({
    ...baseData,
    records: [makeRec("t1"), makeRec("t2"), makeRec("t3"), makeRec("t4")],
    activeThreadId: "t1",
  });
  assert.equal(quotaStatusEl.hidden, false);
  assert.equal(quotaStatusEl.textContent, "4 / 5 synced threads");
  assert.equal(newThreadBtn.disabled, false);

  // 5 syncable (100%): disabled for remote active thread, enabled for local active thread.
  const fullRecords = [
    makeRec("t1"),
    makeRec("t2"),
    makeRec("t3"),
    makeRec("t4"),
    makeRec("t5"),
    makeRec("local-active", "local"),
  ];
  ctrl.update({
    ...baseData,
    records: fullRecords,
    activeThreadId: "t1",
  });
  assert.equal(newThreadBtn.disabled, true);
  assert.match(newThreadBtn.getAttribute("aria-label") ?? "", /server thread limit of 5/i);
  assert.match(quotaStatusEl.textContent ?? "", /limit reached/i);

  ctrl.update({
    ...baseData,
    records: fullRecords,
    activeThreadId: "local-active",
  });
  assert.equal(newThreadBtn.disabled, false);

  // Anonymous users see no quota UI or disable.
  ctrl.update({
    ...baseData,
    signedIn: false,
    records: fullRecords,
    activeThreadId: "t1",
  });
  assert.equal(quotaStatusEl.hidden, true);
  assert.equal(newThreadBtn.disabled, false);

  // !hasActive takes precedence over quota-reached.
  ctrl.update({
    ...baseData,
    records: fullRecords,
    activeThreadId: null,
  });
  assert.equal(newThreadBtn.disabled, true);
  assert.equal(
    newThreadBtn.getAttribute("aria-label"),
    getLocale("en").threads.newThreadUnavailableAriaLabel,
  );

  // Spanish labels for badge and quota status.
  ctrl.setLocale(getLocale("es"));
  ctrl.update({
    ...baseData,
    records: fullRecords,
    activeThreadId: "t1",
    threadSyncErrors: new Map([
      ["t5", { code: "thread_quota_exceeded", message: "Active limit reached" }],
    ]),
  });
  const esFailed = document.querySelector<HTMLElement>('[data-thread-id="t5"]');
  assert.match(esFailed?.textContent ?? "", /No sincronizado \(Límite de hilos alcanzado\)/);
  assert.match(quotaStatusEl.textContent ?? "", /límite alcanzado/i);
});
