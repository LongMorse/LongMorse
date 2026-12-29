import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { parseHTML } from "linkedom";
import type {
  AudioEngine,
  UnitTransitionOptions,
} from "../../src/adapters/audio-engine.js";
import { LongMorseHttpClient } from "../../src/adapters/http_client.js";
import { LongMorseIDB, openLongMorseDB } from "../../src/adapters/idb.js";
import { getLocale } from "../../src/core/i18n.js";
import {
  createDefaultDeviceSettings,
  createDefaultListeningThread,
} from "../../src/core/storage.js";
import type {
  BootstrapPlugin,
  CatalogNodeRecord,
  LibraryWorkRecord,
  LongMorseDocument,
  PluginCapabilities,
  ThreadRecord,
  TimingParams,
  UnitTimeline,
  WorkOutlineResponse,
} from "../../src/core/types.js";
import {
  LongMorseApp,
  planActiveThreadHydration,
} from "../../src/ui/app.js";

function findWebRoot(): string {
  const cwd = process.cwd();
  return fs.existsSync(path.join(cwd, "web/index.html"))
    ? path.join(cwd, "web")
    : path.resolve(cwd, "..");
}

function loadAppDom(): Document {
  const html = fs.readFileSync(path.join(findWebRoot(), "index.html"), "utf8");
  const { document, window } = parseHTML(html);
  const proto = (window as unknown as { HTMLElement?: { prototype: Record<string, unknown> } })
    .HTMLElement?.prototype;
  if (proto && typeof proto["focus"] !== "function") {
    proto["focus"] = () => {};
  }
  return document;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for async UI update.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeCapabilities(
  overrides: Partial<PluginCapabilities> = {},
): PluginCapabilities {
  return {
    browse: false,
    search: false,
    localExtensions: [],
    userCleanup: false,
    ...overrides,
  };
}

function makeDoc(
  pluginId: string,
  unitId: string,
  text: string,
  title = `Unit ${unitId}`,
): LongMorseDocument {
  return {
    schemaVersion: 1,
    pluginId,
    unitId,
    parserVersion: 1,
    language: "en",
    title,
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [{ kind: "text", text }],
      },
    ],
    warnings: [],
  };
}

function makeThread(params: {
  id: string;
  pluginId: string;
  workId: string;
  workTitle: string;
  workRef?: string;
  unitId: string;
  pluginRef: string;
  tokenIndex: number;
  origin?: "remote" | "local";
}): ThreadRecord {
  return {
    id: params.id,
    currentThread: createDefaultListeningThread({
      id: params.id,
      name: params.workTitle,
      pluginId: params.pluginId,
      workId: params.workId,
      workTitle: params.workTitle,
      ...(params.workRef ? { workRef: params.workRef } : {}),
      pluginRef: params.pluginRef,
      unitId: params.unitId,
      tokenIndex: params.tokenIndex,
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: params.origin ?? "remote",
  };
}

function resetIdbFactory(): void {
  Object.defineProperty(globalThis, "indexedDB", {
    value: new IDBFactory(),
    writable: true,
    configurable: true,
  });
}

function stubOnline(online: boolean): () => void {
  const prevDescriptor = Object.getOwnPropertyDescriptor(
    globalThis.navigator ?? {},
    "onLine",
  );
  Object.defineProperty(globalThis.navigator, "onLine", {
    value: online,
    writable: true,
    configurable: true,
  });
  return () => {
    if (prevDescriptor) {
      Object.defineProperty(globalThis.navigator, "onLine", prevDescriptor);
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>)["onLine"];
    }
  };
}

test("planActiveThreadHydration covers fetch, anti-resurrection, offline, local, and workOutline cases", () => {
  const remoteRec = makeThread({
    id: "t-remote",
    pluginId: "src-b",
    workId: "work-b",
    workTitle: "Genesis",
    workRef: "work-ref-b",
    unitId: "gen-1",
    pluginRef: "unit-ref-gen-1",
    tokenIndex: 2,
  });
  const outlinePlugin: BootstrapPlugin = {
    id: "src-b",
    displayName: "Source B",
    status: "ready",
    capabilities: makeCapabilities({ workOutline: true }),
  };
  const plainPlugin: BootstrapPlugin = {
    id: "src-a",
    displayName: "Source A",
    status: "ready",
  };
  const libWork: LibraryWorkRecord = {
    pluginId: "src-b",
    workId: "work-b",
    workTitle: "Genesis",
    workRef: "lib-work-ref",
    origin: "remote",
    acquisition: "on-demand",
    topBarNavDepth: 1,
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  const unitNode: CatalogNodeRecord = {
    pluginId: "src-b",
    nodeId: "work-b:gen-1",
    workId: "work-b",
    workTitle: "Genesis",
    parentId: null,
    kind: "unit",
    title: "Chapter 1",
    unitId: "gen-1",
    pluginRef: "catalog-unit-ref",
    orderIndex: 4,
    origin: "remote",
  };

  assert.equal(
    planActiveThreadHydration({
      record: remoteRec,
      allowRemoteFetch: false,
      requireInLibrary: false,
      online: true,
      plugin: outlinePlugin,
      libraryWork: libWork,
      knownUnit: unitNode,
    }).shouldFetch,
    false,
  );

  // Deleted work on boot (requireInLibrary=true, libraryWork=undefined) must not resurrect.
  const bootRemoved = planActiveThreadHydration({
    record: remoteRec,
    allowRemoteFetch: true,
    requireInLibrary: true,
    online: true,
    plugin: outlinePlugin,
    libraryWork: undefined,
    knownUnit: undefined,
  });
  assert.equal(bootRemoved.shouldFetch, false);
  assert.equal(bootRemoved.unavailableReason, undefined);

  // Switching explicitly to a workOutline thread whose work is not in library fetches outline + unit via pluginRef.
  const explicitOutline = planActiveThreadHydration({
    record: remoteRec,
    allowRemoteFetch: true,
    requireInLibrary: false,
    online: true,
    plugin: outlinePlugin,
    libraryWork: undefined,
    knownUnit: undefined,
  });
  assert.equal(explicitOutline.shouldFetch, true);
  assert.equal(explicitOutline.needOutline, true);
  assert.equal(explicitOutline.workRef, "work-ref-b");
  assert.equal(explicitOutline.targetRef, "unit-ref-gen-1");

  // Local origin missing file gives unavailableReason without network fetch.
  const localPlan = planActiveThreadHydration({
    record: makeThread({
      id: "t-local",
      pluginId: "src-a",
      workId: "local:1",
      workTitle: "Local",
      unitId: "u1",
      pluginRef: "u1",
      tokenIndex: 0,
      origin: "local",
    }),
    allowRemoteFetch: true,
    requireInLibrary: false,
    online: true,
    plugin: plainPlugin,
    libraryWork: undefined,
    knownUnit: undefined,
  });
  assert.equal(localPlan.shouldFetch, false);
  assert.ok(localPlan.unavailableReason);

  // Offline & unavailable plugin cases surface reasons.
  assert.ok(
    planActiveThreadHydration({
      record: remoteRec,
      allowRemoteFetch: true,
      requireInLibrary: false,
      online: false,
      plugin: outlinePlugin,
      libraryWork: libWork,
      knownUnit: unitNode,
    }).unavailableReason,
  );
  assert.ok(
    planActiveThreadHydration({
      record: remoteRec,
      allowRemoteFetch: true,
      requireInLibrary: false,
      online: true,
      plugin: { id: "src-b", displayName: "B", status: "unavailable" },
      libraryWork: libWork,
      knownUnit: unitNode,
    }).unavailableReason,
  );
});

test("Bug #22: switching to an uncached thread from another source fetches its unit and restores position", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const docA = makeDoc("src-a", "unit-a1", "Alpha bravo charlie delta.", "Chapter A1");
    const docB = makeDoc("src-b", "unit-b1", "One two three four five.", "Genesis 1");

    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-a",
    });
    const libWorkA: LibraryWorkRecord = {
      pluginId: "src-a",
      workId: "work-a",
      workTitle: "Work A",
      workRef: "work-a",
      origin: "remote",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const nodeA: CatalogNodeRecord = {
      pluginId: "src-a",
      nodeId: "work-a:unit-a1",
      workId: "work-a",
      workTitle: "Work A",
      parentId: null,
      kind: "unit",
      title: "Chapter A1",
      unitId: "unit-a1",
      pluginRef: "unit-a1",
      orderIndex: 0,
      origin: "remote",
    };
    await idb.stageDocument("imp-a", docA, "work-a", "remote");
    await idb.promoteImportStaging("imp-a", [nodeA], libWorkA);

    // Source B is an on-demand work already in Library, with catalog node cached,
    // but unit-b1 document is NOT yet in STORE_DOCUMENTS.
    await idb.putWorkOutline(
      {
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Bible",
        workRef: "bible",
        origin: "remote",
        acquisition: "on-demand",
        topBarNavDepth: 1,
        addedAt: "2026-01-01T00:00:00.000Z",
      },
      [
        {
          pluginId: "src-b",
          nodeId: "work-b:unit-b1",
          workId: "work-b",
          workTitle: "Bible",
          parentId: null,
          kind: "unit",
          title: "Genesis 1",
          unitId: "unit-b1",
          pluginRef: "bible/gen-1",
          orderIndex: 0,
          origin: "remote",
        },
      ],
    );
    await idb.saveThread(
      makeThread({
        id: "t-a",
        pluginId: "src-a",
        workId: "work-a",
        workTitle: "Work A",
        unitId: "unit-a1",
        pluginRef: "unit-a1",
        tokenIndex: 1,
      }),
    );
    await idb.saveThread(
      makeThread({
        id: "t-b",
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Bible",
        workRef: "bible",
        unitId: "unit-b1",
        pluginRef: "bible/gen-1",
        tokenIndex: 2,
      }),
    );
    idb.close();

    const fetchedPaths: string[] = [];
    const plugins: BootstrapPlugin[] = [
      { id: "src-a", displayName: "Source A", status: "ready" },
      {
        id: "src-b",
        displayName: "Source B",
        status: "ready",
        capabilities: makeCapabilities({ workOutline: true }),
      },
    ];
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        fetchedPaths.push(url);
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: plugins,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.startsWith("/plugins/src-b/api/content/bible/gen-1")) {
          return new Response(JSON.stringify(docB), {
            status: 200,
            headers: { "Content-Type": "application/vnd.longmorse.doc+json" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();

    assert.equal(document.getElementById("empty-state")!.hidden, true);
    assert.ok(
      document.getElementById("transcript-content")!.textContent!.includes("Alpha"),
    );

    // Open Threads modal and switch to Source B's uncached thread.
    (document.getElementById("threads-btn") as HTMLButtonElement).click();
    const cardB = document.querySelector('#threads-other-list [data-thread-id="t-b"]');
    assert.ok(cardB, "expected t-b card in threads modal");
    const switchBtn = [...cardB.querySelectorAll("button")].find(
      (b) => b.textContent === "Switch",
    );
    assert.ok(switchBtn, "expected Switch button on t-b");
    switchBtn.click();

    await waitForCondition(() =>
      document.getElementById("transcript-content")!.textContent!.includes("One"),
    );

    assert.ok(
      fetchedPaths.some((p) => p.startsWith("/plugins/src-b/api/content/bible/gen-1")),
    );
    assert.equal(document.getElementById("empty-state")!.hidden, true);
    assert.equal(document.getElementById("error-banner")!.hidden, true);
    assert.ok(
      document.getElementById("location-label")!.textContent!.includes("Bible"),
    );
    assert.equal(
      document.getElementById("transcript-content")!.querySelectorAll(".word-token").length,
      2,
      "should reveal previously heard tokens 0..1 at tokenIndex 2",
    );
    assert.notEqual(
      document.getElementById("time-progress")!.textContent,
      "00:00 / 00:00 (0%)",
    );
  } finally {
    restoreOnline();
  }
});

test("Bug #22 reload: booting with active uncached Library work hydrates unit and preserves tokenIndex", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const docB = makeDoc("src-b", "unit-b1", "One two three four five.", "Genesis 1");
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-b",
    });
    await idb.putWorkOutline(
      {
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Bible",
        workRef: "bible",
        origin: "remote",
        acquisition: "on-demand",
        topBarNavDepth: 1,
        addedAt: "2026-01-01T00:00:00.000Z",
      },
      [
        {
          pluginId: "src-b",
          nodeId: "work-b:unit-b1",
          workId: "work-b",
          workTitle: "Bible",
          parentId: null,
          kind: "unit",
          title: "Genesis 1",
          unitId: "unit-b1",
          pluginRef: "bible/gen-1",
          orderIndex: 0,
          origin: "remote",
        },
      ],
    );
    await idb.saveThread(
      makeThread({
        id: "t-b",
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Bible",
        workRef: "bible",
        unitId: "unit-b1",
        pluginRef: "bible/gen-1",
        tokenIndex: 2,
      }),
    );
    idb.close();

    const outlineResp: WorkOutlineResponse = {
      workId: "work-b",
      workTitle: "Bible",
      nodes: [
        {
          nodeId: "work-b:unit-b1",
          kind: "unit",
          title: "Genesis 1",
          workId: "work-b",
          workTitle: "Bible",
          unitId: "unit-b1",
          pluginRef: "bible/gen-1",
        },
      ],
    };

    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [
                {
                  id: "src-b",
                  displayName: "Source B",
                  status: "ready",
                  capabilities: makeCapabilities({ workOutline: true }),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.startsWith("/plugins/src-b/api/outline/")) {
          return new Response(JSON.stringify(outlineResp), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.startsWith("/plugins/src-b/api/content/bible/gen-1")) {
          return new Response(JSON.stringify(docB), {
            status: 200,
            headers: { "Content-Type": "application/vnd.longmorse.doc+json" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();

    assert.equal(document.getElementById("empty-state")!.hidden, true);
    assert.equal(
      document.getElementById("transcript-content")!.querySelectorAll(".word-token").length,
      2,
    );
    assert.notEqual(
      document.getElementById("time-progress")!.textContent,
      "00:00 / 00:00 (0%)",
    );
  } finally {
    restoreOnline();
  }
});

test("Anti-resurrection and footer reset: deleted Library work does not auto-download and resets progress", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-deleted",
    });
    // Thread exists, but work is NOT in libraryWorks.
    await idb.saveThread(
      makeThread({
        id: "t-deleted",
        pluginId: "src-b",
        workId: "work-deleted",
        workTitle: "Removed Book",
        unitId: "u1",
        pluginRef: "u1",
        tokenIndex: 3,
      }),
    );
    idb.close();

    const contentFetches: string[] = [];
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [
                { id: "src-b", displayName: "Source B", status: "ready" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        contentFetches.push(url);
        return new Response("Unexpected fetch", { status: 500 });
      },
    });

    const document = loadAppDom();
    document.getElementById("time-progress")!.textContent = "00:12 / 01:00 (20%)";
    document.getElementById("sentence-progress")!.textContent = "Sentence 2 / 5";

    const app = new LongMorseApp(document, http);
    await app.init();

    assert.deepEqual(contentFetches, []);
    assert.equal(document.getElementById("empty-state")!.hidden, false);
    assert.equal(document.getElementById("error-banner")!.hidden, true);
    assert.equal(
      document.getElementById("location-label")!.textContent,
      "Choose reading",
    );
    assert.equal(document.getElementById("thread-progress")!.hidden, true);
    assert.equal(
      document.getElementById("time-progress")!.textContent,
      "00:00 / 00:00 (0%)",
    );
    assert.equal(
      document.getElementById("sentence-progress")!.textContent,
      "Sentence 0 / 0",
    );
  } finally {
    restoreOnline();
  }
});

test("Failure + Retry: failed thread switch shows error banner, resets progress, and Retry recovers", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const docA = makeDoc("src-a", "unit-a1", "Alpha bravo charlie.", "Chapter A1");
    const docB = makeDoc("src-b", "unit-b1", "Recovered text unit.", "Chapter B1");

    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-a",
    });
    const libWorkA: LibraryWorkRecord = {
      pluginId: "src-a",
      workId: "work-a",
      workTitle: "Work A",
      workRef: "work-a",
      origin: "remote",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const nodeA: CatalogNodeRecord = {
      pluginId: "src-a",
      nodeId: "work-a:unit-a1",
      workId: "work-a",
      workTitle: "Work A",
      parentId: null,
      kind: "unit",
      title: "Chapter A1",
      unitId: "unit-a1",
      pluginRef: "unit-a1",
      orderIndex: 0,
      origin: "remote",
    };
    await idb.stageDocument("imp-a", docA, "work-a", "remote");
    await idb.promoteImportStaging("imp-a", [nodeA], libWorkA);

    await idb.putWorkOutline(
      {
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Work B",
        workRef: "work-b",
        origin: "remote",
        acquisition: "download",
        topBarNavDepth: 1,
        addedAt: "2026-01-01T00:00:00.000Z",
      },
      [
        {
          pluginId: "src-b",
          nodeId: "work-b:unit-b1",
          workId: "work-b",
          workTitle: "Work B",
          parentId: null,
          kind: "unit",
          title: "Chapter B1",
          unitId: "unit-b1",
          pluginRef: "unit-b1",
          orderIndex: 0,
          origin: "remote",
        },
      ],
    );
    await idb.saveThread(
      makeThread({
        id: "t-a",
        pluginId: "src-a",
        workId: "work-a",
        workTitle: "Work A",
        unitId: "unit-a1",
        pluginRef: "unit-a1",
        tokenIndex: 1,
      }),
    );
    await idb.saveThread(
      makeThread({
        id: "t-b",
        pluginId: "src-b",
        workId: "work-b",
        workTitle: "Work B",
        unitId: "unit-b1",
        pluginRef: "unit-b1",
        tokenIndex: 1,
      }),
    );
    idb.close();

    let shouldFailContent = true;
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [
                { id: "src-a", displayName: "Source A", status: "ready" },
                { id: "src-b", displayName: "Source B", status: "ready" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.startsWith("/plugins/src-b/api/content/")) {
          if (shouldFailContent) {
            return new Response(
              JSON.stringify({
                error: { code: "upstream_down", message: "Source temporarily down" },
              }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify(docB), {
            status: 200,
            headers: { "Content-Type": "application/vnd.longmorse.doc+json" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();
    assert.notEqual(
      document.getElementById("time-progress")!.textContent,
      "00:00 / 00:00 (0%)",
    );

    // Switch to t-b while source fails.
    (document.getElementById("threads-btn") as HTMLButtonElement).click();
    const cardB = document.querySelector('#threads-other-list [data-thread-id="t-b"]');
    const switchBtn = [...cardB!.querySelectorAll("button")].find(
      (b) => b.textContent === "Switch",
    )!;
    switchBtn.click();

    await waitForCondition(() => !document.getElementById("error-banner")!.hidden);
    assert.ok(
      document
        .getElementById("error-message")!
        .textContent!.includes("Source temporarily down"),
    );
    assert.equal(document.getElementById("empty-state")!.hidden, false);
    assert.equal(
      document.getElementById("time-progress")!.textContent,
      "00:00 / 00:00 (0%)",
    );
    assert.equal(
      document.getElementById("sentence-progress")!.textContent,
      "Sentence 0 / 0",
    );

    // Recover source and click Retry.
    shouldFailContent = false;
    (document.getElementById("retry-btn") as HTMLButtonElement).click();

    await waitForCondition(() =>
      document.getElementById("transcript-content")!.textContent!.includes("Recovered"),
    );
    assert.equal(document.getElementById("error-banner")!.hidden, true);
    assert.equal(document.getElementById("empty-state")!.hidden, true);
  } finally {
    restoreOnline();
  }
});

test("Issue #23: Welcome screen disables inactive player and shell buttons with explicit aria-labels", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const enLocale = getLocale("en");
    const app = new LongMorseApp(document, http);
    await app.init();

    assert.equal(document.getElementById("empty-state")!.hidden, false);
    const checkBtn = (id: string, expectedLabel: string) => {
      const btn = document.getElementById(id) as HTMLButtonElement;
      assert.equal(btn.disabled, true, `${id} should be disabled on welcome screen`);
      assert.equal(btn.getAttribute("aria-label"), expectedLabel);
    };
    checkBtn("play-pause-btn", enLocale.player.playUnavailableAriaLabel);
    checkBtn("unit-start-btn", enLocale.player.unitStartUnavailableNoDocAriaLabel);
    checkBtn("prev-sentence-btn", enLocale.player.prevSentenceUnavailableNoDocAriaLabel);
    checkBtn("next-sentence-btn", enLocale.player.nextSentenceUnavailableNoDocAriaLabel);
    checkBtn("prev-unit-btn", enLocale.player.prevUnitUnavailableAriaLabel);
    checkBtn("next-unit-btn", enLocale.player.nextUnitUnavailableAriaLabel);
    checkBtn("location-btn", enLocale.player.locationUnavailableAriaLabel);
    checkBtn("threads-btn", enLocale.player.threadsUnavailableAriaLabel);
  } finally {
    restoreOnline();
  }
});

test("Issue #24: navigating during active playback inserts configured word-separator silence without changing paused navigation", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const doc1 = makeDoc(
      "local-src",
      "u1",
      "First sentence here. Second sentence here. Third sentence here.",
      "Chapter 1",
    );
    const doc2 = makeDoc(
      "local-src",
      "u2",
      "Next unit opens cleanly.",
      "Chapter 2",
    );
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-nav",
    });
    const libWork: LibraryWorkRecord = {
      pluginId: "local-src",
      workId: "work-nav",
      workTitle: "Nav Book",
      workRef: "work-nav",
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const nodes: CatalogNodeRecord[] = [
      {
        pluginId: "local-src",
        nodeId: "work-nav:u1",
        workId: "work-nav",
        workTitle: "Nav Book",
        parentId: null,
        kind: "unit",
        title: "Chapter 1",
        unitId: "u1",
        pluginRef: "u1",
        orderIndex: 0,
        origin: "local",
      },
      {
        pluginId: "local-src",
        nodeId: "work-nav:u2",
        workId: "work-nav",
        workTitle: "Nav Book",
        parentId: null,
        kind: "unit",
        title: "Chapter 2",
        unitId: "u2",
        pluginRef: "u2",
        orderIndex: 1,
        origin: "local",
      },
    ];
    await idb.stageDocument("imp-nav-1", doc1, "work-nav", "local");
    await idb.promoteImportStaging("imp-nav-1", [nodes[0]!], libWork);
    await idb.stageDocument("imp-nav-2", doc2, "work-nav", "local");
    await idb.promoteImportStaging("imp-nav-2", nodes, libWork);

    const thread = makeThread({
      id: "t-nav",
      pluginId: "local-src",
      workId: "work-nav",
      workTitle: "Nav Book",
      unitId: "u1",
      pluginRef: "u1",
      tokenIndex: 0,
      origin: "local",
    });
    thread.currentThread.wpm = 20;
    thread.currentThread.trainingSpaceEnabled = true;
    thread.currentThread.effectiveWpm = 12;
    thread.currentThread.additionalWordSpaceMs = 350;
    await idb.saveThread(thread);

    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    interface StartCall {
      startTokenIndex: number;
      includeIdleLeadIn: boolean;
      transition: UnitTransitionOptions | undefined;
    }
    const startCalls: StartCall[] = [];
    const timingCalls: TimingParams[] = [];
    const stubEngine: AudioEngine = {
      unlock: async () => {},
      startSegment: (
        _timeline: UnitTimeline,
        startTokenIndex: number,
        _epoch: number,
        includeIdleLeadIn: boolean,
        transition?: UnitTransitionOptions,
      ) => {
        startCalls.push({ startTokenIndex, includeIdleLeadIn, transition });
      },
      stopSegment: () => {},
      setTiming: (t: TimingParams) => {
        timingCalls.push(t);
      },
      setPitchHz: () => {},
      setToneShape: () => {},
      setRampSec: () => {},
      setVolume: () => {},
      getCurrentTimeSec: () => 0,
      getProjectedTokenStarts: () => [],
      getAudioState: () => "running",
      dispose: () => {},
    };

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    (app as unknown as { audioEngine: AudioEngine }).audioEngine = stubEngine;
    await app.init();

    const playPauseBtn = document.getElementById("play-pause-btn") as HTMLButtonElement;
    const nextSentBtn = document.getElementById("next-sentence-btn") as HTMLButtonElement;
    const prevSentBtn = document.getElementById("prev-sentence-btn") as HTMLButtonElement;
    const unitStartBtn = document.getElementById("unit-start-btn") as HTMLButtonElement;

    const assertWordSpaceTransition = (call: StartCall | undefined, expectedToken?: number) => {
      assert.ok(call);
      assert.equal(call.includeIdleLeadIn, false);
      assert.ok(call.transition);
      assert.equal(call.transition.prefix.leadingGapDits, 7);
      assert.deepEqual(call.transition.prefix.items, []);
      assert.equal(call.transition.alreadyElapsedSilenceSec, 0);
      if (expectedToken !== undefined) {
        assert.equal(call.startTokenIndex, expectedToken);
      }
      const lastTiming = timingCalls[timingCalls.length - 1];
      assert.equal(lastTiming?.charWpm, 20);
      assert.equal(lastTiming?.effectiveWpm, 12);
      assert.equal(lastTiming?.additionalWordSpaceSec, 0.35);
    };

    // 1. Play from idle -> standard idle lead-in, no word-space transition.
    playPauseBtn.click();
    await waitForCondition(() => startCalls.length === 1);
    assert.equal(startCalls[0]?.includeIdleLeadIn, true);
    assert.equal(startCalls[0]?.transition, undefined);

    // 2. Navigate forward by sentence while playing -> word-space transition.
    nextSentBtn.click();
    await waitForCondition(() => startCalls.length === 2);
    assertWordSpaceTransition(startCalls[1], 3);

    // 3. Step word forward while playing -> word-space transition.
    const WinEvent = document.defaultView!.Event;
    document.dispatchEvent(
      Object.assign(new WinEvent("keydown", { bubbles: true, cancelable: true }), {
        key: "ArrowRight",
      }),
    );
    await waitForCondition(() => startCalls.length === 3);
    assertWordSpaceTransition(startCalls[2], 4);

    // 4. Jump to unit start while playing -> word-space transition.
    unitStartBtn.click();
    await waitForCondition(() => startCalls.length === 4);
    assertWordSpaceTransition(startCalls[3], 0);

    // 5. Navigate backward from sentence 0 (at token 0) -> no unit before u1, stays in u1 sentence 0.
    // Step to last sentence of u1 and then cross into u2 while playing -> word-space transition (not == ==).
    nextSentBtn.click();
    await waitForCondition(() => startCalls.length === 5);
    nextSentBtn.click();
    await waitForCondition(() => startCalls.length === 6);
    assertWordSpaceTransition(startCalls[5], 6);

    nextSentBtn.click();
    await waitForCondition(() => startCalls.length === 7);
    assertWordSpaceTransition(startCalls[6], 0);
    assert.ok(document.getElementById("location-label")!.textContent!.includes("Chapter 2"));

    // 6. Cross backward from u2 back to u1 last sentence while playing -> word-space transition.
    prevSentBtn.click();
    await waitForCondition(() => startCalls.length === 8);
    assertWordSpaceTransition(startCalls[7], 6);

    // 7. Pause playback, navigate while paused (must NOT start audio), then Resume -> normal idle lead-in.
    playPauseBtn.click();
    const callsWhilePaused = startCalls.length;
    prevSentBtn.click();
    nextSentBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(startCalls.length, callsWhilePaused);

    playPauseBtn.click();
    await waitForCondition(() => startCalls.length === callsWhilePaused + 1);
    const resumed = startCalls[startCalls.length - 1];
    assert.equal(resumed?.includeIdleLeadIn, true);
    assert.equal(resumed?.transition, undefined);
  } finally {
    restoreOnline();
  }
});

test("Issue #25: disabling Add training space suppresses additionalWordSpaceSec without losing stored value", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const doc = makeDoc("local-src", "u1", "Alpha bravo charlie.", "Chapter 1");
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-space",
    });
    const libWork: LibraryWorkRecord = {
      pluginId: "local-src",
      workId: "work-space",
      workTitle: "Space Book",
      workRef: "work-space",
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const node: CatalogNodeRecord = {
      pluginId: "local-src",
      nodeId: "work-space:u1",
      workId: "work-space",
      workTitle: "Space Book",
      parentId: null,
      kind: "unit",
      title: "Chapter 1",
      unitId: "u1",
      pluginRef: "u1",
      orderIndex: 0,
      origin: "local",
    };
    await idb.stageDocument("imp-space", doc, "work-space", "local");
    await idb.promoteImportStaging("imp-space", [node], libWork);

    const thread = makeThread({
      id: "t-space",
      pluginId: "local-src",
      workId: "work-space",
      workTitle: "Space Book",
      unitId: "u1",
      pluginRef: "u1",
      tokenIndex: 0,
      origin: "local",
    });
    thread.currentThread.wpm = 20;
    thread.currentThread.trainingSpaceEnabled = true;
    thread.currentThread.effectiveWpm = 12;
    thread.currentThread.additionalWordSpaceMs = 500;
    await idb.saveThread(thread);

    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const timingCalls: TimingParams[] = [];
    let startCount = 0;
    const stubEngine: AudioEngine = {
      unlock: async () => {},
      startSegment: () => {
        startCount += 1;
      },
      stopSegment: () => {},
      setTiming: (t: TimingParams) => {
        timingCalls.push(t);
      },
      setPitchHz: () => {},
      setToneShape: () => {},
      setRampSec: () => {},
      setVolume: () => {},
      getCurrentTimeSec: () => 0,
      getProjectedTokenStarts: () => [],
      getAudioState: () => "running",
      dispose: () => {},
    };

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    (app as unknown as { audioEngine: AudioEngine }).audioEngine = stubEngine;
    await app.init();

    // Start playing -> setTiming receives effectiveWpm=12 and additionalWordSpaceSec=0.5.
    (document.getElementById("play-pause-btn") as HTMLButtonElement).click();
    await waitForCondition(() => startCount === 1);
    assert.deepEqual(timingCalls[timingCalls.length - 1], {
      charWpm: 20,
      effectiveWpm: 12,
      additionalWordSpaceSec: 0.5,
    });

    // Open Settings drawer and disable "Add training space".
    (document.getElementById("settings-btn") as HTMLButtonElement).click();
    const trainingCheckbox = document.getElementById("set-training-space") as HTMLInputElement;
    const extraSlider = document.getElementById("set-extra-word-space") as HTMLInputElement;
    assert.equal(trainingCheckbox.checked, true);

    const callsBeforeDisable = timingCalls.length;
    trainingCheckbox.checked = false;
    trainingCheckbox.dispatchEvent(
      new document.defaultView!.Event("change", { bubbles: true }),
    );
    await waitForCondition(() => timingCalls.length > callsBeforeDisable);
    assert.deepEqual(timingCalls[timingCalls.length - 1], {
      charWpm: 20,
      additionalWordSpaceSec: 0,
    });

    // Stored additionalWordSpaceMs is preserved and restored if re-enabled.
    const callsBeforeReenable = timingCalls.length;
    trainingCheckbox.checked = true;
    trainingCheckbox.dispatchEvent(
      new document.defaultView!.Event("change", { bubbles: true }),
    );
    await waitForCondition(() => timingCalls.length > callsBeforeReenable);
    assert.deepEqual(timingCalls[timingCalls.length - 1], {
      charWpm: 20,
      effectiveWpm: 12,
      additionalWordSpaceSec: 0.5,
    });
    assert.equal(extraSlider.value, "500");
  } finally {
    restoreOnline();
  }
});

test("Issue #26: switching threads switches UI language and Settings Language control to follow active thread", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const docEn = makeDoc("local-src", "u-en", "Alpha bravo.", "English Unit");
    const docEs = makeDoc("local-src", "u-es", "Uno dos.", "Unidad");
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings("", "en"),
      activeThreadId: "t-en",
    });
    const libWork: LibraryWorkRecord = {
      pluginId: "local-src",
      workId: "work-lang",
      workTitle: "Lang Book",
      workRef: "work-lang",
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const nodes: CatalogNodeRecord[] = [
      {
        pluginId: "local-src",
        nodeId: "work-lang:u-en",
        workId: "work-lang",
        workTitle: "Lang Book",
        parentId: null,
        kind: "unit",
        title: "English Unit",
        unitId: "u-en",
        pluginRef: "u-en",
        orderIndex: 0,
        origin: "local",
      },
      {
        pluginId: "local-src",
        nodeId: "work-lang:u-es",
        workId: "work-lang",
        workTitle: "Lang Book",
        parentId: null,
        kind: "unit",
        title: "Unidad",
        unitId: "u-es",
        pluginRef: "u-es",
        orderIndex: 1,
        origin: "local",
      },
    ];
    await idb.stageDocument("imp-lang-1", docEn, "work-lang", "local");
    await idb.promoteImportStaging("imp-lang-1", [nodes[0]!], libWork);
    await idb.stageDocument("imp-lang-2", docEs, "work-lang", "local");
    await idb.promoteImportStaging("imp-lang-2", nodes, libWork);

    const threadEn = makeThread({
      id: "t-en",
      pluginId: "local-src",
      workId: "work-lang",
      workTitle: "Lang Book",
      unitId: "u-en",
      pluginRef: "u-en",
      tokenIndex: 0,
      origin: "local",
    });
    threadEn.currentThread.name = "English Thread";
    threadEn.currentThread.language = "en";

    const threadEs = makeThread({
      id: "t-es",
      pluginId: "local-src",
      workId: "work-lang",
      workTitle: "Lang Book",
      unitId: "u-es",
      pluginRef: "u-es",
      tokenIndex: 0,
      origin: "local",
    });
    threadEs.currentThread.name = "Spanish Thread";
    threadEs.currentThread.language = "es";

    await idb.saveThread(threadEn);
    await idb.saveThread(threadEs);

    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();

    // Boots on t-en -> English UI and Appearance Language under "This thread".
    const settingsBtn = document.getElementById("settings-btn") as HTMLButtonElement;
    assert.equal(document.documentElement.lang, "en");
    assert.equal(settingsBtn.textContent?.trim(), "Settings");

    settingsBtn.click();
    (document.querySelector('[data-settings-tab="style"]') as HTMLButtonElement).click();
    const stylePanel = document.getElementById("settings-panel-style")!;
    const langSelect = document.getElementById("set-language") as HTMLSelectElement;
    assert.deepEqual(
      [...stylePanel.querySelectorAll(".scope-heading")].map((h) => h.textContent),
      ["This thread", "This device"],
    );
    assert.equal(langSelect.value, "en");
    (document.getElementById("settings-close-btn") as HTMLButtonElement).click();

    // Switch to t-es -> UI switches to Spanish and Language selector updates to "es".
    (document.getElementById("threads-btn") as HTMLButtonElement).click();
    const cardEs = document.querySelector('[data-thread-id="t-es"]');
    const switchEsBtn = [...cardEs!.querySelectorAll("button")].find(
      (b) => b.textContent === "Switch",
    )!;
    switchEsBtn.click();

    await waitForCondition(() => document.documentElement.lang === "es");
    assert.equal(settingsBtn.textContent?.trim(), "Ajustes");
    settingsBtn.click();
    (document.querySelector('[data-settings-tab="style"]') as HTMLButtonElement).click();
    assert.deepEqual(
      [...stylePanel.querySelectorAll(".scope-heading")].map((h) => h.textContent),
      ["Este hilo", "Este dispositivo"],
    );
    assert.equal(langSelect.value, "es");
    (document.getElementById("settings-close-btn") as HTMLButtonElement).click();

    // Switch back to t-en -> UI returns to English.
    (document.getElementById("threads-btn") as HTMLButtonElement).click();
    const cardEn = document.querySelector('[data-thread-id="t-en"]');
    const switchEnBtn = [...cardEn!.querySelectorAll("button")].find(
      (b) => b.textContent === "Cambiar",
    )!;
    switchEnBtn.click();

    await waitForCondition(() => document.documentElement.lang === "en");
    assert.equal(settingsBtn.textContent?.trim(), "Settings");
  } finally {
    restoreOnline();
  }
});

test("Issue #27: removing the active local work from Library returns to Welcome screen with cleared navigation and removes dead local thread", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const workId = "local:imp_123";
    const unitId = "local:imp_123/ch-1";
    const doc = makeDoc("text", unitId, "Alpha bravo charlie.", "Intro");
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-local",
    });
    const libWork: LibraryWorkRecord = {
      pluginId: "text",
      workId,
      workTitle: "guide",
      workRef: workId,
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const node: CatalogNodeRecord = {
      pluginId: "text",
      nodeId: `${workId}:${unitId}`,
      workId,
      workTitle: "guide",
      parentId: null,
      kind: "unit",
      title: "Intro",
      unitId,
      pluginRef: unitId,
      orderIndex: 0,
      origin: "local",
    };
    await idb.stageDocument("imp_123", doc, workId, "local");
    await idb.promoteImportStaging("imp_123", [node], libWork);
    await idb.saveThread(
      makeThread({
        id: "t-local",
        pluginId: "text",
        workId,
        workTitle: "guide",
        unitId,
        pluginRef: unitId,
        tokenIndex: 0,
        origin: "local",
      }),
    );

    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();

    assert.equal(document.getElementById("empty-state")!.hidden, true);
    assert.ok(document.getElementById("location-label")!.textContent!.includes("guide"));

    // Open Menu -> Library and click Remove on "guide".
    (document.getElementById("menu-btn") as HTMLButtonElement).click();
    await waitForCondition(() =>
      document.getElementById("nav-panel-library")!.textContent!.includes("guide"),
    );
    const removeBtn = [
      ...document.getElementById("nav-panel-library")!.querySelectorAll("button"),
    ].find((b) => b.textContent === "Remove") as HTMLButtonElement;
    assert.ok(removeBtn);
    removeBtn.click();

    await waitForCondition(() => !document.getElementById("empty-state")!.hidden);
    (document.getElementById("nav-close-btn") as HTMLButtonElement).click();

    assert.equal(document.getElementById("empty-state")!.hidden, false);
    assert.equal(document.getElementById("location-label")!.textContent, "Choose reading");
    assert.equal(document.getElementById("thread-progress")!.hidden, true);
    assert.equal((document.getElementById("location-btn") as HTMLButtonElement).disabled, true);
    assert.equal((document.getElementById("threads-btn") as HTMLButtonElement).disabled, true);
    assert.deepEqual(await idb.listThreads(), []);
  } finally {
    restoreOnline();
  }
});

test("Welcome screen Help & About button opens nav drawer to Help & About and loads help document", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/help/en.json")) {
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              language: "en",
              title: "LongMorse User Guide",
              sections: [
                {
                  id: "welcome",
                  title: "Getting Started",
                  blocks: [
                    {
                      kind: "paragraph",
                      runs: [{ kind: "text", text: "Quick guide." }],
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const document = loadAppDom();
    const app = new LongMorseApp(document, http);
    await app.init();

    assert.equal(document.getElementById("empty-state")!.hidden, false);
    const helpBtn = document.getElementById("empty-open-help-btn") as HTMLButtonElement;
    assert.ok(helpBtn);
    assert.equal(helpBtn.textContent?.trim(), "Help & About");

    helpBtn.click();

    await waitForCondition(
      () =>
        !document.getElementById("nav-drawer")!.hidden &&
        !document.getElementById("nav-panel-about")!.hidden &&
        (document.getElementById("nav-panel-about")!.textContent ?? "").includes("Quick guide."),
    );
    assert.ok(
      document.getElementById("nav-panel-about")!.querySelector(".help-doc-container"),
    );
  } finally {
    restoreOnline();
  }
});

async function runReloadAppScenario(serverReachable: boolean): Promise<{
  remainingCaches: string[];
  unregisteredCount: number;
  reloadCount: number;
  cachedHelpVersion: string | undefined;
  cachedHelpEtag: string | undefined;
  cachedHelpTitle: string | undefined;
}> {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  const origCachesDesc = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const cacheKeys = new Set([
    "longmorse-shell-dev",
    "longmorse-shell-v0.1.0",
    "longmorse-workers",
    "unrelated-cache",
  ]);
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      keys: async () => [...cacheKeys],
      delete: async (name: string) => cacheKeys.delete(name),
    },
  });

  let unregisteredCount = 0;
  const currentNav = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      onLine: currentNav.onLine,
      userAgent: currentNav.userAgent ?? "",
      language: currentNav.language ?? "en-US",
      serviceWorker: {
        getRegistrations: async () => [
          {
            unregister: async () => {
              unregisteredCount += 1;
              return true;
            },
          },
        ],
      },
    },
  });

  const db = await openLongMorseDB();
  const idb = new LongMorseIDB(db);
  await idb.mergePluginMetadata([
    {
      id: "pub",
      displayName: "Public Source",
      version: "1.2.3",
      status: "ready",
      capabilities: makeCapabilities({ help: true }),
    },
  ]);
  await idb.savePluginHelp("pub", "en", {
    pluginVersion: "1.2.3",
    etag: '"h1"',
    doc: {
      schemaVersion: 1,
      language: "en",
      title: "Plugin Guide",
      sections: [{ id: "s1", title: "Usage", blocks: [] }],
    },
  });
  idb.close();

  const document = loadAppDom();
  const view = document.defaultView as unknown as {
    location?: { reload: () => void };
  };
  const origLocation = view.location;
  let reloadCount = 0;
  view.location = {
    reload: () => {
      reloadCount += 1;
    },
  };

  try {
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/healthz") {
          if (!serverReachable) {
            throw new Error("network down");
          }
          return new Response(JSON.stringify({ status: "ok" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [
                {
                  id: "pub",
                  displayName: "Public Source",
                  version: "1.2.3",
                  status: "ready",
                  capabilities: makeCapabilities({ help: true }),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const app = new LongMorseApp(document, http);
    await app.init();

    (document.getElementById("settings-btn") as HTMLButtonElement).click();
    (document.getElementById("sys-reload-app-btn") as HTMLButtonElement).click();
    await waitForCondition(() => reloadCount > 0);

    const dbAfter = await openLongMorseDB();
    const idbAfter = new LongMorseIDB(dbAfter);
    const meta = (await idbAfter.listPluginMetadata()).find(
      (m) => m.pluginId === "pub",
    );
    idbAfter.close();

    return {
      remainingCaches: [...cacheKeys].sort(),
      unregisteredCount,
      reloadCount,
      cachedHelpVersion: meta?.helpByLocale?.["en"]?.pluginVersion,
      cachedHelpEtag: meta?.helpByLocale?.["en"]?.etag,
      cachedHelpTitle: meta?.helpByLocale?.["en"]?.doc.title,
    };
  } finally {
    view.location = origLocation;
    if (origCachesDesc) {
      Object.defineProperty(globalThis, "caches", origCachesDesc);
    } else {
      delete (globalThis as Record<string, unknown>)["caches"];
    }
    if (origNavDesc) {
      Object.defineProperty(globalThis, "navigator", origNavDesc);
    }
    restoreOnline();
  }
}

test("Issue #29: Reload App expires app caches, SW registration, and IDB plugin help versions when online", async () => {
  const res = await runReloadAppScenario(true);
  assert.deepEqual(res.remainingCaches, ["unrelated-cache"]);
  assert.equal(res.unregisteredCount, 1);
  assert.equal(res.reloadCount, 1);
  assert.equal(res.cachedHelpVersion, "\u0000reload");
  assert.equal(res.cachedHelpEtag, '"h1"');
  assert.equal(res.cachedHelpTitle, "Plugin Guide");
});

test("Issue #29: Reload App preserves offline caches and SW registration when server is unreachable", async () => {
  const res = await runReloadAppScenario(false);
  assert.deepEqual(res.remainingCaches, [
    "longmorse-shell-dev",
    "longmorse-shell-v0.1.0",
    "longmorse-workers",
    "unrelated-cache",
  ]);
  assert.equal(res.unregisteredCount, 0);
  assert.equal(res.reloadCount, 1);
  assert.equal(res.cachedHelpVersion, "1.2.3");
});

test("Issue #38: changing Text Display to never hides transcript, preserves nav and exposeWordBeforePlaying, and persists", async () => {
  resetIdbFactory();
  const restoreOnline = stubOnline(true);
  try {
    const doc1 = makeDoc(
      "local-src",
      "u1",
      "First sentence here. Second sentence here.",
      "Chapter 1",
    );
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    await idb.saveDeviceSettings({
      ...createDefaultDeviceSettings(),
      activeThreadId: "t-hide",
    });
    const libWork: LibraryWorkRecord = {
      pluginId: "local-src",
      workId: "work-hide",
      workTitle: "Hide Book",
      workRef: "work-hide",
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const node: CatalogNodeRecord = {
      pluginId: "local-src",
      nodeId: "work-hide:u1",
      workId: "work-hide",
      workTitle: "Hide Book",
      parentId: null,
      kind: "unit",
      title: "Chapter 1",
      unitId: "u1",
      pluginRef: "u1",
      orderIndex: 0,
      origin: "local",
    };
    await idb.stageDocument("imp-hide-1", doc1, "work-hide", "local");
    await idb.promoteImportStaging("imp-hide-1", [node], libWork);
    const thread = makeThread({
      id: "t-hide",
      pluginId: "local-src",
      workId: "work-hide",
      workTitle: "Hide Book",
      pluginRef: "u1",
      unitId: "u1",
      tokenIndex: 0,
      origin: "local",
    });
    thread.currentThread.exposeWordBeforePlaying = true;
    thread.currentThread.hideText = false;
    await idb.saveThread(thread);
    idb.close();

    const document = loadAppDom();
    const http = new LongMorseHttpClient({
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/me/bootstrap") {
          return new Response(
            JSON.stringify({
              authenticated: false,
              principal: null,
              coreDocSchemaVersion: 1,
              allowedPlugins: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    const app = new LongMorseApp(document, http);
    await app.init();

    const transcript = document.getElementById("transcript-content") as HTMLElement;
    const navLabel = document.getElementById("location-label") as HTMLElement;
    await waitForCondition(() => (transcript.textContent ?? "").length > 0);
    assert.ok((navLabel.textContent ?? "").includes("Chapter 1"));

    (document.getElementById("settings-btn") as HTMLButtonElement).click();
    const select = document.getElementById("set-text-display") as HTMLSelectElement;
    const selectOption = (value: string): void => {
      let target: HTMLOptionElement | null = null;
      for (const opt of [...select.options]) {
        if (opt.value === value) {
          target = opt;
        } else {
          opt.selected = false;
        }
      }
      if (target) {
        target.selected = true;
      }
      select.dispatchEvent(new document.defaultView!.Event("change"));
    };

    selectOption("never");
    await waitForCondition(() => (transcript.textContent ?? "") === "");
    assert.ok((navLabel.textContent ?? "").includes("Chapter 1"));

    const delayRow = document.getElementById("set-expose-delay")?.closest(".setting-row") as HTMLElement;
    const leadRow = document.getElementById("set-expose-lead")?.closest(".setting-row") as HTMLElement;
    assert.equal(delayRow.hidden, true);
    assert.equal(leadRow.hidden, true);

    const dbCheck = await openLongMorseDB();
    const idbCheck = new LongMorseIDB(dbCheck);
    const saved = await idbCheck.getThread("t-hide");
    const devCheck = await idbCheck.getDeviceSettings();
    idbCheck.close();
    assert.equal(saved?.currentThread.hideText, true);
    assert.equal(saved?.currentThread.exposeWordBeforePlaying, true);
    assert.equal(devCheck?.defaultThreadPrefs.hideText, true);

    selectOption("before");
    await waitForCondition(() => (transcript.textContent ?? "").length > 0);
    assert.equal(delayRow.hidden, false);
    assert.equal(leadRow.hidden, false);
  } finally {
    restoreOnline();
  }
});
