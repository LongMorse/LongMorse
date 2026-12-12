import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  createDefaultDeviceSettings,
  createDefaultListeningThread,
  createDefaultSyncedSettings,
} from "../../src/core/storage.js";
import type { ThreadRecord } from "../../src/core/types.js";
import {
  SettingsDrawerController,
  type SettingsTabId,
} from "../../src/ui/settings_drawer.js";
import { ThreadsModalController } from "../../src/ui/threads_modal.js";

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
  ]) {
    const dlg = document.getElementById(dialogId);
    assert.ok(dlg, `Expected dialog #${dialogId}`);
    assert.equal(dlg.getAttribute("role"), "dialog");
    assert.equal(dlg.getAttribute("aria-modal"), "true");
  }

  // Admin item must be omitted in Phase 5
  const navTabs = [...document.querySelectorAll(".nav-tab")].map((el) =>
    (el.textContent ?? "").trim(),
  );
  assert.deepEqual(navTabs, [
    "Library",
    "Sources",
    "Account & Sync",
    "Help & About",
  ]);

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
  assert.equal(topBar.querySelector("#threads-btn"), null);
  const bottomControls = document.getElementById("bottom-controls")!;
  const bottomButtons = [...bottomControls.querySelectorAll("button")];
  assert.equal(bottomButtons[0]?.id, "threads-btn");
  assert.ok(bottomButtons[0]?.querySelector("svg path"));
  assert.match(css, /\.settings-tabs\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /\.drawer-right\s*\{[^}]*35rem/s);
});

test("wcag_controls: SettingsDrawerController renders scope headings and Clear-Data Matrix buttons", () => {
  const { document } = loadShellDom();
  const cleared: string[] = [];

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
    },
    {
      onDeviceChange: () => {},
      onSyncedChange: () => {},
      onThreadChange: () => {},
      onThreadPluginSettingChange: () => {},
      onGlobalPluginSettingChange: () => {},
      onClearRemoteContent: () => cleared.push("remote"),
      onClearLocalImports: () => cleared.push("local"),
      onResetAllLocalData: () => cleared.push("all"),
      onExportDiagnostics: () => cleared.push("diag"),
      onResetDefaults: () => {},
    },
  );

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
  (document.getElementById("sys-clear-remote-btn") as HTMLButtonElement).click();
  (document.getElementById("sys-clear-local-btn") as HTMLButtonElement).click();
  (document.getElementById("sys-reset-all-btn") as HTMLButtonElement).click();
  (document.getElementById("sys-export-diag-btn") as HTMLButtonElement).click();
  assert.deepEqual(cleared, ["remote", "local", "all", "diag"]);
});

test("wcag_controls: ThreadsModalController displays conflict banner, Current work, >= 7 search threshold, and Download/Source unavailable", () => {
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
  assert.ok(otherHtml.includes("Download Iliad"));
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
});
