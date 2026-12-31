import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { parseHTML } from "linkedom";
import { LongMorseHttpClient } from "../../src/adapters/http_client.js";
import { LongMorseIDB, openLongMorseDB } from "../../src/adapters/idb.js";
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
  SettingsSchema,
  ThreadRecord,
  WorkOutlineResponse,
} from "../../src/core/types.js";
import { LongMorseApp } from "../../src/ui/app.js";

function findWebRoot(): string {
  const cwd = process.cwd();
  return fs.existsSync(path.join(cwd, "web/index.html"))
    ? path.join(cwd, "web")
    : path.resolve(cwd, "..");
}

function loadAppDom(): Document {
  const html = fs.readFileSync(path.join(findWebRoot(), "index.html"), "utf8");
  const { document, window } = parseHTML(html);
  const proto = (
    window as unknown as { HTMLElement?: { prototype: Record<string, unknown> } }
  ).HTMLElement?.prototype;
  if (proto && typeof proto["focus"] !== "function") {
    proto["focus"] = () => {};
  }
  return document;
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
      delete (globalThis.navigator as unknown as Record<string, unknown>)[
        "onLine"
      ];
    }
  };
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

const PLAN_SCHEMA: SettingsSchema = {
  type: "object",
  properties: {
    includePsalms: {
      type: "boolean",
      scope: "thread",
      label: "Include Psalms",
      default: true,
      visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
      affectsOutline: true,
    },
    globalOutlineFlag: {
      type: "boolean",
      scope: "global",
      label: "Global Outline Flag",
      default: false,
      visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
      affectsOutline: true,
    },
    includeOptionalVerses: {
      type: "boolean",
      scope: "thread",
      label: "Optional Verses",
      default: false,
      visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
    },
    showNotes: {
      type: "boolean",
      scope: "thread",
      label: "Show Notes",
      default: true,
      presentation: { annotationType: "note", whenFalse: "hide" },
      affectsOutline: true,
    },
    otherWorkOnly: {
      type: "boolean",
      scope: "thread",
      label: "Other Work Only",
      default: true,
      visibleForWork: { canonicalWorkId: "unrelated-work" },
    },
  },
};

interface SeedOpts {
  online?: boolean;
  canonicalWorkId?: string;
  activeUnitId?: string;
  tokenIndex?: number;
  outlineSchemaVersion?: number;
  outlineHandler?: (url: URL) => Response;
  contentHandler?: (url: URL) => Response;
}

async function setupAppScenario(opts: SeedOpts = {}) {
  resetIdbFactory();
  const restoreOnline = stubOnline(opts.online ?? true);
  const document = loadAppDom();

  const pluginId = "plan-src";
  const workId = "five-day";
  const workRef = "five-day";
  const canonicalWorkId = opts.canonicalWorkId ?? "reading-plan/five-day-2027";
  const activeUnitId = opts.activeUnitId ?? "plan/psalm-1";

  const plugin: BootstrapPlugin = {
    id: pluginId,
    displayName: "Plan Source",
    version: "1.0.0",
    status: "ready",
    capabilities: makeCapabilities({ workOutline: true }),
    settingsSchema: PLAN_SCHEMA,
    ...(opts.outlineSchemaVersion !== undefined
      ? { outlineSchemaVersion: opts.outlineSchemaVersion }
      : {}),
  };

  const libWork: LibraryWorkRecord = {
    pluginId,
    workId,
    workTitle: "Five Day Plan",
    workRef,
    origin: "remote",
    acquisition: "on-demand",
    canonicalWorkId,
    topBarNavDepth: 1,
    addedAt: "2026-01-01T00:00:00.000Z",
  };

  const initialNodes: CatalogNodeRecord[] = [
    {
      pluginId,
      nodeId: `${workId}::day-1`,
      workId,
      workTitle: "Five Day Plan",
      parentId: null,
      orderIndex: 0,
      kind: "group",
      title: "Day 1",
      origin: "remote",
      pluginRef: `${workId}::day-1`,
    },
    {
      pluginId,
      nodeId: `${workId}::u-gen`,
      workId,
      workTitle: "Five Day Plan",
      parentId: `${workId}::day-1`,
      orderIndex: 1,
      kind: "unit",
      title: "Genesis 1",
      unitId: "plan/gen-1",
      origin: "remote",
      pluginRef: "plan/gen-1",
      role: "bodymatter",
    },
    {
      pluginId,
      nodeId: `${workId}::u-ps`,
      workId,
      workTitle: "Five Day Plan",
      parentId: `${workId}::day-1`,
      orderIndex: 2,
      kind: "unit",
      title: "Psalm 1",
      unitId: "plan/psalm-1",
      origin: "remote",
      pluginRef: "plan/psalm-1",
      role: "bodymatter",
    },
  ];

  const threadRec: ThreadRecord = {
    id: "t-plan",
    currentThread: createDefaultListeningThread({
      id: "t-plan",
      name: "Five Day Plan",
      pluginId,
      workId,
      workTitle: "Five Day Plan",
      workRef,
      pluginRef: activeUnitId,
      unitId: activeUnitId,
      tokenIndex: opts.tokenIndex ?? 3,
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: "remote",
  };

  const db = await openLongMorseDB();
  const idb = new LongMorseIDB(db);
  await idb.saveDeviceSettings({
    ...createDefaultDeviceSettings(),
    activeThreadId: threadRec.id,
  });
  await idb.putWorkOutline(libWork, initialNodes);
  await idb.stageDocument(
    "imp-1",
    makeDoc(pluginId, "plan/gen-1", "In the beginning"),
    workId,
    "remote",
  );
  await idb.stageDocument(
    "imp-2",
    makeDoc(pluginId, "plan/psalm-1", "Blessed is the one"),
    workId,
    "remote",
  );
  await idb.promoteImportStaging("imp-1", initialNodes, libWork);
  await idb.promoteImportStaging("imp-2", initialNodes, libWork);
  await idb.saveThread(threadRec);
  idb.close();

  const requests: URL[] = [];
  const http = new LongMorseHttpClient({
    baseUrl: "http://longmorse.local",
    fetchFn: async (input) => {
      const url = new URL(String(input), "http://longmorse.local");
      requests.push(url);
      if (url.pathname === "/api/me/bootstrap") {
        return new Response(
          JSON.stringify({
            authenticated: false,
            principal: null,
            coreDocSchemaVersion: 1,
            allowedPlugins: [plugin],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.startsWith(`/plugins/${pluginId}/api/outline/`)) {
        if (opts.outlineHandler) {
          return opts.outlineHandler(url);
        }
        const outline: WorkOutlineResponse = {
          workId,
          workTitle: "Five Day Plan",
          canonicalWorkId,
          topBarNavDepth: 1,
          nodes: [
            {
              nodeId: "day-1",
              kind: "group",
              title: "Day 1",
              children: [
                {
                  nodeId: "u-gen",
                  kind: "unit",
                  title: "Genesis 1",
                  unitId: "plan/gen-1",
                },
                {
                  nodeId: "u-ps",
                  kind: "unit",
                  title: "Psalm 1",
                  unitId: "plan/psalm-1",
                },
              ],
            },
          ],
        };
        return new Response(JSON.stringify(outline), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname.startsWith(`/plugins/${pluginId}/api/content/`)) {
        if (opts.contentHandler) {
          return opts.contentHandler(url);
        }
        const unitId = decodeURIComponent(
          url.pathname.slice(`/plugins/${pluginId}/api/content/`.length),
        );
        return new Response(
          JSON.stringify(makeDoc(pluginId, unitId, `Fetched ${unitId}`)),
          {
            status: 200,
            headers: { "Content-Type": "application/vnd.longmorse.doc+json" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const app = new LongMorseApp(document, http);
  await app.init();

  const openSourceTab = () => {
    (document.getElementById("settings-btn") as HTMLButtonElement).click();
    const tabBtn = document.querySelector<HTMLButtonElement>(
      '[data-settings-tab="src"]',
    );
    tabBtn?.click();
  };

  const toggleCheckbox = (id: string, checked: boolean) => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    assert.ok(input, `expected checkbox #${id}`);
    input.checked = checked;
    input.dispatchEvent(new document.defaultView!.Event("change"));
  };

  const readState = async () => {
    const checkDb = await openLongMorseDB();
    const checkIdb = new LongMorseIDB(checkDb);
    const works = await checkIdb.listLibraryWorks();
    const nodes = await checkIdb.listCatalogNodes();
    const threads = await checkIdb.listThreads();
    const doc = await checkIdb.getLatestDocumentByUnit(pluginId, "plan/gen-1");
    checkIdb.close();
    return {
      work: works.find((w) => w.pluginId === pluginId && w.workId === workId),
      nodes: nodes.filter((n) => n.pluginId === pluginId && n.workId === workId),
      thread: threads.find((t) => t.id === threadRec.id)?.currentThread,
      genDoc: doc,
    };
  };

  return {
    document,
    requests,
    openSourceTab,
    toggleCheckbox,
    readState,
    cleanup: restoreOnline,
  };
}

test("per-work settings app: settings drawer forwards canonicalWorkId and filters controls", async () => {
  const ctx = await setupAppScenario();
  try {
    ctx.openSourceTab();
    assert.ok(ctx.document.getElementById("src-plan-src-thread-includePsalms"));
    assert.ok(
      ctx.document.getElementById("src-plan-src-global-globalOutlineFlag"),
    );
    assert.equal(
      ctx.document.getElementById("src-plan-src-thread-otherWorkOnly"),
      null,
    );
  } finally {
    ctx.cleanup();
  }
});

test("per-work settings app: affectsOutline keeps unitId when present and omits undefined outlineSchemaVersion", async () => {
  const ctx = await setupAppScenario({
    activeUnitId: "plan/psalm-1",
    tokenIndex: 3,
  });
  try {
    ctx.openSourceTab();
    ctx.requests.length = 0;

    ctx.toggleCheckbox("src-plan-src-thread-includePsalms", false);
    await waitForCondition(() =>
      ctx.requests.some((u) => u.pathname.includes("/api/outline/")),
    );
    await new Promise((r) => setTimeout(r, 30));

    const outlineReq = ctx.requests.find((u) =>
      u.pathname.includes("/api/outline/"),
    );
    assert.ok(outlineReq);
    assert.equal(
      outlineReq.searchParams.get("plan-src.includePsalms"),
      "false",
    );
    assert.equal(outlineReq.searchParams.get("plan-src.otherWorkOnly"), null);
    assert.equal(
      ctx.requests.some((u) => u.pathname.includes("/api/browse")),
      false,
    );
    assert.equal(
      ctx.requests.some((u) => u.pathname.includes("/api/content/")),
      false,
    );

    const state = await ctx.readState();
    assert.equal(state.thread?.unitId, "plan/psalm-1");
    assert.equal(state.thread?.tokenIndex, 3);
    assert.equal("outlineSchemaVersion" in (state.work ?? {}), false);
  } finally {
    ctx.cleanup();
  }
});

test("per-work settings app: affectsOutline falls back to available unit and shows banner when active unitId is removed", async () => {
  const ctx = await setupAppScenario({
    activeUnitId: "plan/psalm-1",
    tokenIndex: 4,
    outlineHandler: () => {
      const reduced: WorkOutlineResponse = {
        workId: "five-day",
        workTitle: "Five Day Plan",
        canonicalWorkId: "reading-plan/five-day-2027",
        topBarNavDepth: 1,
        nodes: [
          {
            nodeId: "day-1",
            kind: "group",
            title: "Day 1",
            children: [
              {
                nodeId: "u-gen",
                kind: "unit",
                title: "Genesis 1",
                unitId: "plan/gen-1",
              },
            ],
          },
        ],
      };
      return new Response(JSON.stringify(reduced), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  try {
    ctx.openSourceTab();
    ctx.requests.length = 0;

    ctx.toggleCheckbox("src-plan-src-thread-includePsalms", false);
    await waitForCondition(
      () =>
        !ctx.document.getElementById("error-banner")?.hidden &&
        (ctx.document.getElementById("error-banner")?.textContent ?? "").length >
          0,
    );

    const state = await ctx.readState();
    assert.equal(state.thread?.unitId, "plan/gen-1");
    assert.equal(state.thread?.pluginRef, "plan/gen-1");
    assert.equal(state.thread?.tokenIndex, 0);
    assert.equal(
      state.nodes.some((n) => n.unitId === "plan/psalm-1"),
      false,
    );
    const banner = ctx.document.getElementById("error-banner");
    assert.ok(banner?.textContent?.includes("unavailable"));
  } finally {
    ctx.cleanup();
  }
});

test("per-work settings app: affectsOutline offline and HTTP 500 preserve cached outline and show error banner", async () => {
  const offlineCtx = await setupAppScenario({ online: false });
  try {
    offlineCtx.openSourceTab();
    offlineCtx.requests.length = 0;

    offlineCtx.toggleCheckbox("src-plan-src-thread-includePsalms", false);
    await waitForCondition(
      () => !offlineCtx.document.getElementById("error-banner")?.hidden,
    );

    assert.equal(offlineCtx.requests.length, 0);
    const state = await offlineCtx.readState();
    assert.equal(state.thread?.pluginSettings["includePsalms"], false);
    assert.equal(state.nodes.filter((n) => n.kind === "unit").length, 2);
  } finally {
    offlineCtx.cleanup();
  }

  const errCtx = await setupAppScenario({
    online: true,
    outlineHandler: () => new Response("boom", { status: 500 }),
  });
  try {
    errCtx.openSourceTab();
    errCtx.requests.length = 0;

    errCtx.toggleCheckbox("src-plan-src-thread-includePsalms", false);
    await waitForCondition(
      () => !errCtx.document.getElementById("error-banner")?.hidden,
    );

    const state = await errCtx.readState();
    assert.equal(state.thread?.pluginSettings["includePsalms"], false);
    assert.equal(state.nodes.filter((n) => n.kind === "unit").length, 2);
  } finally {
    errCtx.cleanup();
  }
});

test("per-work settings app: presentation wins over affectsOutline and makes zero network requests", async () => {
  const ctx = await setupAppScenario();
  try {
    ctx.openSourceTab();
    ctx.requests.length = 0;

    ctx.toggleCheckbox("src-plan-src-thread-showNotes", false);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(ctx.requests.length, 0);
    const state = await ctx.readState();
    assert.equal(state.thread?.pluginSettings["showNotes"], false);
  } finally {
    ctx.cleanup();
  }
});

test("per-work settings app: content-only setting re-fetches content online and skips network offline", async () => {
  const onlineCtx = await setupAppScenario({
    activeUnitId: "plan/gen-1",
    contentHandler: (url) => {
      const opt = url.searchParams.get("plan-src.includeOptionalVerses");
      return new Response(
        JSON.stringify(
          makeDoc("plan-src", "plan/gen-1", `Optional=${opt}`),
        ),
        {
          status: 200,
          headers: { "Content-Type": "application/vnd.longmorse.doc+json" },
        },
      );
    },
  });
  try {
    onlineCtx.openSourceTab();
    onlineCtx.requests.length = 0;

    onlineCtx.toggleCheckbox(
      "src-plan-src-thread-includeOptionalVerses",
      true,
    );
    await waitForCondition(() =>
      onlineCtx.requests.some((u) => u.pathname.includes("/api/content/")),
    );
    let state = await onlineCtx.readState();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const b = state.genDoc?.blocks[0];
      if (
        b?.kind === "prose" &&
        b.runs[0]?.kind === "text" &&
        b.runs[0].text === "Optional=true"
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
      state = await onlineCtx.readState();
    }

    assert.equal(
      onlineCtx.requests.some((u) => u.pathname.includes("/api/outline/")),
      false,
    );
    const block = state.genDoc?.blocks[0];
    assert.equal(block?.kind, "prose");
    if (block?.kind === "prose" && block.runs[0]?.kind === "text") {
      assert.equal(block.runs[0].text, "Optional=true");
    }
  } finally {
    onlineCtx.cleanup();
  }

  const offlineCtx = await setupAppScenario({
    online: false,
    activeUnitId: "plan/gen-1",
  });
  try {
    offlineCtx.openSourceTab();
    offlineCtx.requests.length = 0;

    offlineCtx.toggleCheckbox(
      "src-plan-src-thread-includeOptionalVerses",
      true,
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(offlineCtx.requests.length, 0);
    const state = await offlineCtx.readState();
    assert.equal(state.thread?.pluginSettings["includeOptionalVerses"], true);
  } finally {
    offlineCtx.cleanup();
  }
});

test("per-work settings app: global affectsOutline setting refreshes outline with updated query param", async () => {
  const ctx = await setupAppScenario();
  try {
    ctx.openSourceTab();
    ctx.requests.length = 0;

    ctx.toggleCheckbox("src-plan-src-global-globalOutlineFlag", true);
    await waitForCondition(() =>
      ctx.requests.some((u) => u.pathname.includes("/api/outline/")),
    );

    const outlineReq = ctx.requests.find((u) =>
      u.pathname.includes("/api/outline/"),
    );
    assert.equal(
      outlineReq?.searchParams.get("plan-src.globalOutlineFlag"),
      "true",
    );
  } finally {
    ctx.cleanup();
  }
});

test("Issue #52: changing per-thread affectsOutline preserves another thread's cached outline variant", async () => {
  const ctx = await setupAppScenario();
  try {
    // Seed a second thread sharing the same workId with includePsalms=true and its own outline variant.
    const db = await openLongMorseDB();
    const idb = new LongMorseIDB(db);
    const otherWork: LibraryWorkRecord = {
      pluginId: "plan-src",
      workId: "five-day-2027",
      workTitle: "Five Day Plan",
      workRef: "plan/five-day-2027",
      canonicalWorkId: "reading-plan/five-day-2027",
      origin: "remote",
      acquisition: "on-demand",
      topBarNavDepth: 2,
      addedAt: "2026-01-01T00:00:00.000Z",
    };
    const otherThread: ThreadRecord = {
      id: "t-plan-other",
      currentThread: createDefaultListeningThread({
        id: "t-plan-other",
        name: "Five Day Plan (With Psalms)",
        pluginId: "plan-src",
        workId: "five-day-2027",
        workTitle: "Five Day Plan",
        workRef: "plan/five-day-2027",
        pluginRef: "plan/gen-1",
        unitId: "plan/gen-1",
        pluginSettings: { includePsalms: true },
        lastUsedAt: "2026-01-01T00:00:00.000Z",
      }),
      lastSyncedRevision: 1,
      lastSyncedSnapshot: null,
      syncedOwnerUserId: null,
      conflictOfThreadId: null,
      origin: "remote",
    };
    await idb.saveThread(otherThread);
    await idb.putWorkOutline(
      otherWork,
      [
        {
          pluginId: "plan-src",
          nodeId: "five-day-2027::other-only",
          workId: "five-day-2027",
          workTitle: "Five Day Plan",
          parentId: null,
          orderIndex: 0,
          kind: "unit",
          title: "Other Variant Unit",
          unitId: "plan/gen-1",
          origin: "remote",
          pluginRef: "plan/gen-1",
          role: "bodymatter",
        },
      ],
      "includePsalms=true",
    );
    idb.close();

    // Update the active thread's includePsalms=false (re-fetching outline for t-plan).
    ctx.openSourceTab();
    ctx.requests.length = 0;
    ctx.toggleCheckbox("src-plan-src-thread-includePsalms", false);
    await waitForCondition(() =>
      ctx.requests.some((u) => u.pathname.includes("/api/outline/")),
    );
    // Allow putWorkOutline + prune to finish.
    await new Promise((r) => setTimeout(r, 20));

    const verifyDB = new LongMorseIDB(await openLongMorseDB());
    const allNodes = await verifyDB.listCatalogNodes();
    verifyDB.close();

    // The other thread's includePsalms=true variant must remain intact!
    assert.ok(
      allNodes.some(
        (n) =>
          n.outlineSettingsKey === "includePsalms=true" &&
          n.nodeId === "five-day-2027::other-only",
      ),
      "expected other thread's outline variant to remain intact",
    );
  } finally {
    ctx.cleanup();
  }
});
