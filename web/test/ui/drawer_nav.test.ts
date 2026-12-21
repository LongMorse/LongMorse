import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { getLocale } from "../../src/core/i18n.js";
import type {
  BootstrapPlugin,
  BrowseNode,
  CatalogNodeRecord,
  LibraryWorkRecord,
} from "../../src/core/types.js";
import {
  NavDrawerController,
  findDownloadedUnitForBrowseNode,
  formatBrowseNodeMeta,
  formatByteSizeEstimate,
  groupDuplicateBrowseNodes,
  type NavDrawerCallbacks,
  type NavDrawerState,
} from "../../src/ui/drawer_nav.js";

function setupNavDrawer(
  overrides: Partial<NavDrawerCallbacks> = {},
): {
  document: Document;
  drawer: HTMLElement;
  sourcesPanel: HTMLElement;
  controller: NavDrawerController;
} {
  const { document } = parseHTML(`
    <div>
      <div id="backdrop" hidden></div>
      <aside id="drawer" hidden>
        <button id="close-btn" type="button">Close</button>
        <button data-nav-section="library" type="button">Library</button>
        <button data-nav-section="sources" type="button">Sources</button>
        <button data-nav-section="account" type="button">Account</button>
        <button data-nav-section="about" type="button">About</button>
        <div id="panel-library" hidden></div>
        <div id="panel-sources" hidden></div>
        <div id="panel-account" hidden></div>
        <div id="panel-about" hidden></div>
        <div id="nav-admin-footer" hidden><a id="nav-admin-link" href="/admin/">Admin</a></div>
      </aside>
    </div>
  `);

  const closeBtn = document.getElementById("close-btn") as HTMLButtonElement;
  if (typeof closeBtn.focus !== "function") {
    closeBtn.focus = () => {};
  }
  const drawer = document.getElementById("drawer") as HTMLElement;
  const backdrop = document.getElementById("backdrop") as HTMLElement;
  const sourcesPanel = document.getElementById("panel-sources") as HTMLElement;

  const callbacks: NavDrawerCallbacks = {
    onOpenWork: () => {},
    onDeleteWork: () => {},
    onBrowsePlugin: async () => ({ nodes: [] }),
    onDownloadBrowseNode: async () => {},
    onImportLocalFile: async () => {},
    onLogin: async () => {},
    onLogout: async () => {},
    onChangePassword: async () => {},
    onSyncNow: async () => {},
    ...overrides,
  };

  const controller = new NavDrawerController(
    {
      drawer,
      backdrop,
      closeBtn,
      tabButtons: [
        ...document.querySelectorAll<HTMLButtonElement>("[data-nav-section]"),
      ],
      panels: {
        library: document.getElementById("panel-library") as HTMLElement,
        sources: sourcesPanel,
        account: document.getElementById("panel-account") as HTMLElement,
        about: document.getElementById("panel-about") as HTMLElement,
      },
      navAdminFooter: document.getElementById("nav-admin-footer") as HTMLElement,
    },
    callbacks,
  );

  return { document, drawer, sourcesPanel, controller };
}

function makeReadyPlugin(): BootstrapPlugin {
  return {
    id: "text",
    displayName: "Sample & Plain Text",
    status: "ready",
    capabilities: {
      browse: true,
      search: true,
      localExtensions: [".txt"],
      userCleanup: false,
    },
  };
}

test("drawer_nav: Browse group shows Browse/Explorar and unit shows Add then Open after add", async () => {
  const gettysburgNode: BrowseNode = {
    id: "en/gettysburg-address",
    kind: "unit",
    title: "Gettysburg Address",
    subtitle: "Abraham Lincoln (1863)",
    workId: "gettysburg-address",
    workTitle: "Gettysburg Address",
    downloadable: true,
  };
  const classicPoetryGroup: BrowseNode = {
    id: "classic-poetry",
    kind: "group",
    title: "Classic Poetry",
    subtitle: "2 classic poems",
    workId: "classic-poetry",
    workTitle: "Classic Poetry",
    downloadable: false,
  };
  const ozymandiasNode: BrowseNode = {
    id: "en/poetry/ozymandias",
    kind: "unit",
    title: "Ozymandias",
    workId: "classic-poetry",
    workTitle: "Classic Poetry",
    downloadable: true,
  };
  const roadNode: BrowseNode = {
    id: "en/poetry/the-road-not-taken",
    kind: "unit",
    title: "The Road Not Taken",
    workId: "classic-poetry",
    workTitle: "Classic Poetry",
    downloadable: true,
  };

  const browseCalls: Array<{ pluginId: string; parentId?: string; query?: string }> = [];
  const downloadCalls: Array<{ node: BrowseNode; openAfterAdd?: boolean }> = [];
  const openCalls: Array<{
    pluginId: string;
    workId: string;
    workTitle: string;
    unitId: string;
    pluginRef: string;
    origin: string;
  }> = [];

  const { drawer, sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async (pluginId, parentId, query) => {
      browseCalls.push({ pluginId, parentId, query });
      if (parentId === "classic-poetry") {
        return { nodes: [ozymandiasNode, roadNode] };
      }
      return { nodes: [gettysburgNode, classicPoetryGroup] };
    },
    onDownloadBrowseNode: async (_pluginId, node, openAfterAdd) => {
      downloadCalls.push({ node, openAfterAdd });
    },
    onOpenWork: (pluginId, workId, workTitle, unitId, pluginRef, origin) => {
      openCalls.push({ pluginId, workId, workTitle, unitId, pluginRef, origin });
    },
  });

  const baseState: NavDrawerState = {
    plugins: [makeReadyPlugin()],
    catalogNodes: [],
    principal: null,
    online: true,
    pendingOutboxCount: 0,
  };

  controller.open(baseState, "sources");

  const browseSourceBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Browse Source",
  );
  assert.ok(browseSourceBtn, "Browse Source button should render");
  browseSourceBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const rowButtonMap = (): Map<string, HTMLButtonElement> => {
    const out = new Map<string, HTMLButtonElement>();
    for (const row of sourcesPanel.querySelectorAll(".card-item-row")) {
      const label = row.querySelector("span")?.textContent ?? "";
      const btn = row.querySelector("button");
      if (label && btn) out.set(label, btn);
    }
    return out;
  };

  let rows = rowButtonMap();
  const gettysburgBtnBefore = rows.get(
    "Gettysburg Address — Abraham Lincoln (1863)",
  );
  assert.equal(gettysburgBtnBefore?.textContent, "Add");
  assert.equal(gettysburgBtnBefore?.className, "");

  const poetryBtn = rows.get("Classic Poetry — 2 classic poems");
  assert.equal(poetryBtn?.textContent, "Browse");
  assert.equal(poetryBtn?.className, "");

  // Clicking Add invokes onDownloadBrowseNode(..., false) and keeps drawer open.
  gettysburgBtnBefore?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(downloadCalls.length, 1);
  assert.equal(downloadCalls[0]?.node.id, "en/gettysburg-address");
  assert.equal(downloadCalls[0]?.openAfterAdd, false);
  assert.equal(drawer.hidden, false);

  // Once Gettysburg Address is cached locally, it shows Open (primary-btn) while Classic Poetry still shows Browse.
  const downloadedGettysburg: CatalogNodeRecord = {
    pluginId: "text",
    nodeId: "gettysburg-address:en/gettysburg-address",
    parentId: null,
    orderIndex: 0,
    kind: "unit",
    title: "Gettysburg Address",
    workId: "gettysburg-address",
    workTitle: "Gettysburg Address",
    unitId: "en/gettysburg-address",
    role: "bodymatter",
    origin: "remote",
    pluginRef: "en/gettysburg-address",
  };
  controller.update({
    ...baseState,
    catalogNodes: [downloadedGettysburg],
  });

  rows = rowButtonMap();
  const gettysburgBtnAfter = rows.get(
    "Gettysburg Address — Abraham Lincoln (1863)",
  );
  assert.equal(gettysburgBtnAfter?.textContent, "Open");
  assert.equal(gettysburgBtnAfter?.className, "primary-btn");
  assert.equal(
    rows.get("Classic Poetry — 2 classic poems")?.textContent,
    "Browse",
  );

  // Spanish locale changes folder action label to Explorar.
  controller.setLocale(getLocale("es"));
  assert.equal(
    rowButtonMap().get("Classic Poetry — 2 classic poems")?.textContent,
    "Explorar",
  );
  assert.equal(
    rowButtonMap().get("Gettysburg Address — Abraham Lincoln (1863)")
      ?.textContent,
    "Abrir",
  );
  controller.setLocale(getLocale("en"));

  // Clicking Open closes drawer and opens the downloaded work unit.
  rowButtonMap()
    .get("Gettysburg Address — Abraham Lincoln (1863)")
    ?.click();
  assert.equal(drawer.hidden, true);
  assert.deepEqual(openCalls, [
    {
      pluginId: "text",
      workId: "gettysburg-address",
      workTitle: "Gettysburg Address",
      unitId: "en/gettysburg-address",
      pluginRef: "en/gettysburg-address",
      origin: "remote",
    },
  ]);

  // Reopen and browse Classic Poetry folder: downloading Ozymandias marks only Ozymandias as Open.
  controller.open(baseState, "sources");
  rowButtonMap().get("Classic Poetry — 2 classic poems")?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(browseCalls.at(-1), {
    pluginId: "text",
    parentId: "classic-poetry",
    query: "",
  });

  const ozymandiasCached: CatalogNodeRecord = {
    pluginId: "text",
    nodeId: "classic-poetry:en/poetry/ozymandias",
    parentId: null,
    orderIndex: 0,
    kind: "unit",
    title: "Ozymandias",
    workId: "classic-poetry",
    workTitle: "Classic Poetry",
    unitId: "en/poetry/ozymandias",
    role: "bodymatter",
    origin: "remote",
    pluginRef: "en/poetry/ozymandias",
  };
  controller.update({
    ...baseState,
    catalogNodes: [ozymandiasCached],
  });

  rows = rowButtonMap();
  assert.equal(rows.get("Ozymandias")?.textContent, "Open");
  assert.equal(rows.get("The Road Not Taken")?.textContent, "Add");
});

test("drawer_nav: renders offline/online badges in Library and Add+Browse for on-demand libraryEntry group", async () => {
  const actions: Array<{ id: string; openAfterAdd?: boolean }> = [];
  const { document, drawer, controller } = setupNavDrawer({
    onDownloadBrowseNode: async (_pluginId, node, openAfterAdd) => {
      actions.push({ id: node.id, openAfterAdd });
    },
    onBrowsePlugin: async () => ({
      nodes: [
        {
          id: "work-alpha",
          kind: "group",
          title: "Work Alpha",
          workId: "work-alpha",
          workTitle: "Work Alpha",
          libraryEntry: true,
          acquisition: "on-demand",
          workRef: "work-alpha",
        },
        {
          id: "ch-1",
          kind: "unit",
          title: "Chapter 1",
          workId: "work-alpha",
          workTitle: "Work Alpha",
          libraryEntry: false,
          acquisition: "on-demand",
          workRef: "work-alpha",
        },
      ],
    }),
  });
  controller.setLocale(getLocale("en"));
  const libraryWorks: LibraryWorkRecord[] = [
    {
      pluginId: "demo-src",
      workId: "w-offline",
      workTitle: "Offline Book",
      workRef: "w-offline",
      origin: "remote",
      acquisition: "download",
      topBarNavDepth: 0,
      addedAt: "2026-01-01T00:00:00Z",
    },
    {
      pluginId: "demo-src",
      workId: "work-alpha",
      workTitle: "Work Alpha",
      workRef: "work-alpha",
      origin: "remote",
      acquisition: "on-demand",
      topBarNavDepth: 2,
      addedAt: "2026-01-01T00:00:00Z",
    },
  ];
  const state: NavDrawerState = {
    plugins: [makeReadyPlugin()],
    catalogNodes: [],
    libraryWorks,
    principal: { userId: "u1", username: "alice", role: "user" },
    online: true,
    pendingOutboxCount: 0,
  };

  controller.open(state, "library");
  const badges = [...document.querySelectorAll("#panel-library .work-status-icon")];
  assert.equal(badges.length, 2);
  assert.equal(badges[0]?.textContent, "✓");
  assert.equal(badges[0]?.getAttribute("aria-label"), "Available offline");
  assert.equal(badges[1]?.textContent, "☁");
  assert.equal(
    badges[1]?.getAttribute("aria-label"),
    "Online — caches read sections",
  );

  controller.open({ ...state, libraryWorks: [] }, "sources");
  const browseSourceBtn = [...document.querySelectorAll<HTMLButtonElement>("#panel-sources button")].find(
    (b) => b.textContent === "Browse Source",
  )!;
  browseSourceBtn.click();
  await new Promise((r) => setTimeout(r, 0));

  const browseRows = [...document.querySelectorAll("#panel-sources .card-item-row")];
  const groupRow = browseRows.find((r) => r.textContent?.includes("Work Alpha"))!;
  const groupBtns = [...groupRow.querySelectorAll("button")];
  assert.deepEqual(groupBtns.map((b) => b.textContent), ["Add", "Browse"]);
  groupBtns[0]!.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(actions[0], { id: "work-alpha", openAfterAdd: false });
  assert.equal(drawer.hidden, false);

  const unitRow = browseRows.find((r) => r.textContent?.includes("Chapter 1"))!;
  const unitBtns = [...unitRow.querySelectorAll("button")];
  assert.deepEqual(unitBtns.map((b) => b.textContent), ["Open"]);
  unitBtns[0]!.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(actions[1], { id: "ch-1", openAfterAdd: true });
});

test("findDownloadedUnitForBrowseNode: handles downloadable groups preferring bodymatter", () => {
  const downloadableGroup: BrowseNode = {
    id: "book-1",
    kind: "group",
    title: "Book 1",
    workId: "book-1",
    workTitle: "Book 1",
    downloadable: true,
  };
  const catalogNodes: CatalogNodeRecord[] = [
    {
      pluginId: "demo-src",
      nodeId: "book-1:front",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Introduction",
      workId: "book-1",
      workTitle: "Book 1",
      unitId: "book-1/front",
      role: "frontmatter",
      origin: "remote",
      pluginRef: "book-1",
    },
    {
      pluginId: "demo-src",
      nodeId: "book-1:ch1",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Chapter 1",
      workId: "book-1",
      workTitle: "Book 1",
      unitId: "book-1/ch1",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "book-1",
    },
  ];

  const match = findDownloadedUnitForBrowseNode(
    "demo-src",
    downloadableGroup,
    catalogNodes,
  );
  assert.equal(match?.unitId, "book-1/ch1");

  const nonDownloadableGroup: BrowseNode = {
    ...downloadableGroup,
    downloadable: false,
  };
  assert.equal(
    findDownloadedUnitForBrowseNode("demo-src", nonDownloadableGroup, catalogNodes),
    null,
  );
});

test("drawer_nav: invalidateBrowseCache reloads active query on open or immediately when visible", async () => {
  const calls: Array<{ pluginId: string; parentId?: string; query?: string }> = [];
  const { document, controller } = setupNavDrawer({
    onBrowsePlugin: async (pluginId, parentId, query) => {
      calls.push({ pluginId, parentId, query });
      return { nodes: [] };
    },
  });

  controller.setLocale(getLocale("en"));
  const state: NavDrawerState = {
    plugins: [makeReadyPlugin()],
    catalogNodes: [],
    principal: { userId: "u1", username: "alice", role: "user" },
    online: true,
    pendingOutboxCount: 0,
  };

  controller.open(state, "sources");
  const browseBtn = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === "Browse Source",
  )!;
  browseBtn.click();
  await new Promise((r) => setTimeout(r, 0));

  const searchInput = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  searchInput.value = "Jude";
  const form = searchInput.closest("form")!;
  form.dispatchEvent(new document.defaultView!.Event("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.query, "Jude");

  // While open on Sources, invalidateBrowseCache triggers an immediate refresh with query preserved.
  controller.invalidateBrowseCache();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.query, "Jude");

  // While closed, invalidateBrowseCache marks stale and refreshes on next Sources open.
  controller.close();
  controller.invalidateBrowseCache();
  assert.equal(calls.length, 3);
  controller.open(state, "sources");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 4);
  assert.equal(calls[3]?.query, "Jude");
});

test("drawer_nav: Sync now shows busy state and updates pending outbox count in Account tab", async () => {
  let resolveSync: (() => void) | null = null;
  const { document, controller } = setupNavDrawer({
    onSyncNow: () =>
      new Promise<void>((resolve) => {
        resolveSync = resolve;
      }),
  });
  controller.setLocale(getLocale("en"));
  const state: NavDrawerState = {
    plugins: [],
    catalogNodes: [],
    principal: { userId: "u1", username: "alice", role: "user" },
    online: true,
    pendingOutboxCount: 3,
  };
  controller.open(state, "account");
  const accountPanel = document.getElementById("panel-account")!;
  assert.ok(accountPanel.textContent!.includes("Pending sync operations: 3"));

  const syncBtn = [...accountPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Sync now",
  ) as HTMLButtonElement;
  syncBtn.click();
  assert.equal(syncBtn.disabled, true);
  assert.equal(syncBtn.textContent, "Syncing…");

  resolveSync!();
  controller.update({ ...state, pendingOutboxCount: 0 });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(accountPanel.textContent!.includes("Pending sync operations: 0"));
});

test("drawer_nav: findDownloadedUnitForBrowseNode and Open skip frontmatter for unpacked archives", async () => {
  const archiveBrowseNode: BrowseNode = {
    id: "samples/book",
    kind: "unit",
    title: "Sample Book",
    workId: "sample-book",
    workTitle: "Sample Book",
    downloadable: true,
    libraryEntry: true,
  };
  const unpackedCatalogNodes: CatalogNodeRecord[] = [
    {
      pluginId: "text",
      nodeId: "sample-book:titlepage",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Titlepage",
      workId: "sample-book",
      workTitle: "Sample Book",
      unitId: "samples/book#titlepage.xhtml",
      role: "frontmatter",
      origin: "remote",
      pluginRef: "samples/book",
    },
    {
      pluginId: "text",
      nodeId: "sample-book:ch1",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Chapter 1",
      workId: "sample-book",
      workTitle: "Sample Book",
      unitId: "samples/book#chapter-1.xhtml",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "samples/book",
    },
  ];

  const resolvedArchive = findDownloadedUnitForBrowseNode(
    "text",
    archiveBrowseNode,
    unpackedCatalogNodes,
  );
  assert.equal(resolvedArchive?.unitId, "samples/book#chapter-1.xhtml");

  const exactUnitNode: BrowseNode = {
    id: "samples/book#titlepage.xhtml",
    kind: "unit",
    title: "Titlepage",
    workId: "sample-book",
    workTitle: "Sample Book",
    downloadable: true,
  };
  const resolvedExact = findDownloadedUnitForBrowseNode(
    "text",
    exactUnitNode,
    unpackedCatalogNodes,
  );
  assert.equal(resolvedExact?.unitId, "samples/book#titlepage.xhtml");

  const openCalls: Array<{
    unitId: string;
    preserveThreadPosition: boolean | undefined;
  }> = [];
  const { sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async () => ({ nodes: [archiveBrowseNode] }),
    onOpenWork: (
      _pluginId,
      _workId,
      _workTitle,
      unitId,
      _pluginRef,
      _origin,
      preserveThreadPosition,
    ) => {
      openCalls.push({ unitId, preserveThreadPosition });
    },
  });
  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [makeReadyPlugin()],
      catalogNodes: unpackedCatalogNodes,
      principal: null,
      online: true,
      pendingOutboxCount: 0,
    },
    "sources",
  );

  const browseSourceBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Browse Source",
  ) as HTMLButtonElement | undefined;
  assert.ok(browseSourceBtn, "Browse Source button should render");
  browseSourceBtn.click();
  await new Promise((r) => setTimeout(r, 0));

  const openBtn = [
    ...sourcesPanel.querySelectorAll(".card-item-row button"),
  ].find((b) => b.textContent === "Open") as HTMLButtonElement | undefined;
  assert.ok(openBtn, "Open button should render for cached archive");
  openBtn.click();

  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0]?.unitId, "samples/book#chapter-1.xhtml");
  assert.equal(openCalls[0]?.preserveThreadPosition, true);
});

test("drawer_nav: Refresh catalog sends noCache=true while preserving active folder or search query", async () => {
  const calls: Array<{
    pluginId: string;
    parentId?: string;
    query?: string;
    noCache?: boolean;
  }> = [];

  const folderNode: BrowseNode = {
    id: "folder-1",
    kind: "group",
    title: "Folder 1",
    workId: "folder-1",
    workTitle: "Folder 1",
    downloadable: false,
  };
  const childNode: BrowseNode = {
    id: "folder-1/item-1",
    kind: "unit",
    title: "Item 1",
    workId: "item-1",
    workTitle: "Item 1",
    downloadable: true,
  };

  const { document, sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async (pluginId, parentId, query, noCache) => {
      calls.push({ pluginId, parentId, query, noCache });
      if (parentId === "folder-1") {
        return { nodes: [childNode] };
      }
      return { nodes: [folderNode] };
    },
  });

  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [makeReadyPlugin()],
      catalogNodes: [],
      principal: null,
      online: true,
      pendingOutboxCount: 0,
    },
    "sources",
  );

  // 1. Initial Browse Source uses noCache=false.
  const browseSourceBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Browse Source",
  ) as HTMLButtonElement | undefined;
  assert.ok(browseSourceBtn);
  browseSourceBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[0], {
    pluginId: "text",
    parentId: undefined,
    query: "",
    noCache: false,
  });

  // 2. Refresh catalog at root preserves root context and sends noCache=true.
  const refreshAtRootBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Refresh catalog",
  ) as HTMLButtonElement | undefined;
  assert.ok(refreshAtRootBtn);
  refreshAtRootBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[1], {
    pluginId: "text",
    parentId: undefined,
    query: "",
    noCache: true,
  });

  // 3. Drilling into a folder uses noCache=false; Refresh catalog preserves folder and sends noCache=true.
  const folderBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Browse",
  ) as HTMLButtonElement | undefined;
  assert.ok(folderBtn);
  folderBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[2], {
    pluginId: "text",
    parentId: "folder-1",
    query: "",
    noCache: false,
  });

  const refreshInFolderBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Refresh catalog",
  ) as HTMLButtonElement | undefined;
  assert.ok(refreshInFolderBtn);
  refreshInFolderBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[3], {
    pluginId: "text",
    parentId: "folder-1",
    query: "",
    noCache: true,
  });

  // 4. Submitting a search uses noCache=false; Refresh catalog preserves query and sends noCache=true.
  const searchInput = sourcesPanel.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  searchInput.value = "Usher";
  const form = searchInput.closest("form")!;
  form.dispatchEvent(
    new document.defaultView!.Event("submit", { cancelable: true }),
  );
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[4], {
    pluginId: "text",
    parentId: undefined,
    query: "Usher",
    noCache: false,
  });

  const refreshInSearchBtn = [...sourcesPanel.querySelectorAll("button")].find(
    (b) => b.textContent === "Refresh catalog",
  ) as HTMLButtonElement | undefined;
  assert.ok(refreshInSearchBtn);
  refreshInSearchBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[5], {
    pluginId: "text",
    parentId: undefined,
    query: "Usher",
    noCache: true,
  });

  // 5. invalidateBrowseCache reloads without forcing noCache=true.
  controller.invalidateBrowseCache();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls[6], {
    pluginId: "text",
    parentId: undefined,
    query: "Usher",
    noCache: false,
  });
});

test("drawer_nav: Load more paginates via nextCursor, keeps page 1 on error, clears search on folder click, and ignores stale responses", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const findBtn = (panel: HTMLElement, label: string): HTMLButtonElement | undefined =>
    [...panel.querySelectorAll("button")].find((b) => b.textContent === label) as
      | HTMLButtonElement
      | undefined;

  const folderA: BrowseNode = {
    id: "folder-a",
    kind: "group",
    title: "Folder A",
    workId: "folder-a",
    workTitle: "Folder A",
    downloadable: false,
  };
  const unit1: BrowseNode = {
    id: "gutenberg/1",
    kind: "unit",
    title: "Book One",
    workId: "gutenberg/1",
    workTitle: "Book One",
    libraryEntry: true,
    acquisition: "download",
  };
  const unit2: BrowseNode = {
    id: "gutenberg/2",
    kind: "unit",
    title: "Book Two",
    workId: "gutenberg/2",
    workTitle: "Book Two",
    libraryEntry: true,
    acquisition: "download",
  };
  const unit3: BrowseNode = {
    id: "gutenberg/3",
    kind: "unit",
    title: "Book Three",
    workId: "gutenberg/3",
    workTitle: "Book Three",
    libraryEntry: true,
    acquisition: "download",
  };

  const calls: Array<{
    parentId?: string;
    query?: string;
    noCache?: boolean;
    cursor?: string;
  }> = [];
  let failPage2Once = true;
  let resolveSlowLoadMore:
    | ((val: { nodes: BrowseNode[]; nextCursor?: string }) => void)
    | null = null;

  const { document, sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async (_pluginId, parentId, query, noCache, cursor) => {
      calls.push({ parentId, query, noCache, cursor });
      if (query === "Moby") {
        return { nodes: [unit3], nextCursor: "p2" };
      }
      if (parentId === "folder-a") {
        if (cursor === "p2") {
          if (failPage2Once) {
            failPage2Once = false;
            throw new Error("Temporary upstream error");
          }
          return { nodes: [unit1, unit2] }; // includes duplicate unit1 to verify dedup
        }
        return { nodes: [unit1], nextCursor: "p2" };
      }
      if (cursor === "o25") {
        return new Promise((resolve) => {
          resolveSlowLoadMore = resolve;
        });
      }
      return { nodes: [folderA], nextCursor: "o25" };
    },
  });

  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [makeReadyPlugin()],
      catalogNodes: [],
      principal: null,
      online: true,
      pendingOutboxCount: 0,
    },
    "sources",
  );

  // 1. Open root (has nextCursor o25). Start slow Load more, then interrupt by entering Folder A.
  findBtn(sourcesPanel, "Browse Source")!.click();
  await flush();
  assert.ok(findBtn(sourcesPanel, "Load more"));
  findBtn(sourcesPanel, "Load more")!.click();
  assert.equal(findBtn(sourcesPanel, "Loading…")?.disabled, true);

  // Drill into Folder A before slow Load more finishes.
  findBtn(sourcesPanel, "Browse")!.click();
  await flush();
  assert.deepEqual(calls[2], {
    parentId: "folder-a",
    query: "",
    noCache: false,
    cursor: undefined,
  });

  // Resolve stale root Load more -> must NOT pollute Folder A's nodes or cursor.
  resolveSlowLoadMore!({ nodes: [unit3], nextCursor: "o50" });
  await flush();
  assert.equal(sourcesPanel.textContent!.includes("Book One"), true);
  assert.equal(sourcesPanel.textContent!.includes("Book Three"), false);

  // 2. Verify Spanish label on Load more inside Folder A, then switch back to English.
  controller.setLocale(getLocale("es"));
  assert.ok(findBtn(sourcesPanel, "Cargar más"));
  controller.setLocale(getLocale("en"));

  // 3. Load more inside Folder A fails once -> keeps Book One visible, renders inline error, and stays retryable.
  findBtn(sourcesPanel, "Load more")!.click();
  await flush();
  assert.equal(sourcesPanel.textContent!.includes("Book One"), true);
  assert.equal(sourcesPanel.textContent!.includes("Temporary upstream error"), true);
  assert.ok(findBtn(sourcesPanel, "Load more"));

  // Retry Load more -> sends cursor=p2, deduplicates unit1, appends unit2, hides Load more.
  findBtn(sourcesPanel, "Load more")!.click();
  await flush();
  assert.deepEqual(calls[4], {
    parentId: "folder-a",
    query: "",
    noCache: false,
    cursor: "p2",
  });
  const rowLabels = [
    ...sourcesPanel.querySelectorAll(".card-item-row > span:not(.field-help)"),
  ].map((s) => s.textContent);
  assert.deepEqual(rowLabels, ["Book One", "Book Two"]);
  assert.equal(findBtn(sourcesPanel, "Load more"), undefined);

  // 4. Refresh catalog resets cursor cleanly.
  failPage2Once = false;
  findBtn(sourcesPanel, "Refresh catalog")!.click();
  await flush();
  assert.deepEqual(calls[5], {
    parentId: "folder-a",
    query: "",
    noCache: true,
    cursor: undefined,
  });
  assert.ok(findBtn(sourcesPanel, "Load more"));

  // 5. Submit search, then click root breadcrumb -> clears browseQuery so Load more browses root instead of stale search.
  const searchInput = sourcesPanel.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  searchInput.value = "Moby";
  searchInput
    .closest("form")!
    .dispatchEvent(new document.defaultView!.Event("submit", { cancelable: true }));
  await flush();
  assert.equal(calls[6]?.query, "Moby");

  findBtn(sourcesPanel, "Sample & Plain Text")!.click();
  await flush();
  assert.deepEqual(calls[7], {
    parentId: undefined,
    query: "",
    noCache: false,
    cursor: undefined,
  });

  // Trigger Load more from root -> query must be "", NOT "Moby".
  findBtn(sourcesPanel, "Load more")!.click();
  assert.deepEqual(calls[8], {
    parentId: undefined,
    query: "",
    noCache: false,
    cursor: "o25",
  });
  resolveSlowLoadMore!({ nodes: [unit2] });
  await flush();
});

test("drawer_nav: Sources browse rows use nowrap title/action layout and inline search form", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const findBtn = (panel: HTMLElement, label: string): HTMLButtonElement | undefined =>
    [...panel.querySelectorAll("button")].find((b) => b.textContent === label) as
      | HTMLButtonElement
      | undefined;

  const { sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async () => ({
      nodes: [
        {
          id: "gutenberg/123",
          kind: "unit",
          title:
            "A Very Long Title That Should Wrap Inside Its Column Without Bumping Actions",
          subtitle: "An Author Name",
          workId: "gutenberg/123",
          workTitle:
            "A Very Long Title That Should Wrap Inside Its Column Without Bumping Actions",
          libraryEntry: true,
          acquisition: "download",
        },
      ],
    }),
  });

  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [makeReadyPlugin()],
      catalogNodes: [],
      principal: null,
      online: true,
      pendingOutboxCount: 0,
    },
    "sources",
  );

  findBtn(sourcesPanel, "Browse Source")!.click();
  await flush();

  const searchForm = sourcesPanel.querySelector("form");
  assert.ok(searchForm);
  assert.ok(searchForm.classList.contains("source-search-form"));
  assert.ok(
    sourcesPanel.querySelector(".source-search-row.inline-input-group"),
  );

  const browseRows = [...sourcesPanel.querySelectorAll(".card-item-row")].filter(
    (row) => row.querySelector(":scope > .banner-actions"),
  );
  assert.equal(browseRows.length, 1);
  const row = browseRows[0]!;
  assert.ok(row.classList.contains("card-item-row-nowrap"));
  const titleSpan = row.querySelector(":scope > span.card-item-title");
  assert.ok(titleSpan);
  const actionBtn = row.querySelector(":scope > .banner-actions button");
  assert.ok(actionBtn);
  assert.equal(actionBtn.textContent, "Add");
});

test("drawer_nav: conditional Admin footer shows only for admin role across open() and closed update()", () => {
  const { document, drawer, controller } = setupNavDrawer();
  const footer = document.getElementById("nav-admin-footer")!;
  const baseState = {
    plugins: [],
    catalogNodes: [],
    online: true,
    pendingOutboxCount: 0,
  };

  controller.open({ ...baseState, principal: null }, "library");
  assert.equal(footer.hidden, true);

  controller.close();
  assert.equal(drawer.hidden, true);
  controller.update({
    ...baseState,
    principal: { userId: "u-1", username: "bob", role: "user" },
  });
  assert.equal(footer.hidden, true);

  // Even while closed, updating principal to admin must expose the footer link.
  controller.update({
    ...baseState,
    principal: { userId: "u-2", username: "alice", role: "admin" },
  });
  assert.equal(footer.hidden, false);

  controller.update({
    ...baseState,
    principal: { userId: "u-1", username: "bob", role: "user" },
  });
  assert.equal(footer.hidden, true);

  controller.open({
    ...baseState,
    principal: { userId: "u-2", username: "alice", role: "admin" },
  });
  assert.equal(footer.hidden, false);
});

test("drawer_nav: supports filter-only search, empty-page Load more, active facet pagination, state preservation across updates, and 410 recovery", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const findBtn = (
    panel: HTMLElement,
    label: string,
  ): HTMLButtonElement | undefined =>
    [...panel.querySelectorAll("button")].find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement | undefined;

  const calls: Array<{
    parentId?: string;
    query?: string;
    noCache?: boolean;
    cursor?: string;
    scope?: string;
    fields?: Readonly<Record<string, string>>;
  }> = [];
  let failExpiredOnce = false;

  const opdsSearchMeta = {
    supported: true,
    activeScope: "opds-main",
    scopes: [
      {
        id: "opds-main",
        label: "OPDS Catalog",
        fields: [{ name: "author", label: "Author" }],
      },
    ],
  };
  const facetsMeta = [
    {
      title: "Sort By",
      options: [{ id: "n/opds-main/sort-pop", title: "Popularity", count: 9 }],
    },
  ];

  const { document, sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async (
      _pluginId,
      parentId,
      query,
      noCache,
      cursor,
      scope,
      fields,
    ) => {
      calls.push({ parentId, query, noCache, cursor, scope, fields });
      if (failExpiredOnce) {
        failExpiredOnce = false;
        throw { status: 410, code: "browse_token_expired", message: "Expired." };
      }
      if (parentId === "n/opds-main/sort-pop" && !cursor) {
        return {
          nodes: [],
          nextCursor: "n/opds-main/page2",
          search: opdsSearchMeta,
          facets: facetsMeta,
        };
      }
      if (query === "" && fields?.["author"] === "Austen") {
        return {
          nodes: [
            {
              id: "opds-main/pride",
              kind: "unit",
              title: "Pride and Prejudice",
              workId: "opds-main/pride",
              workTitle: "Pride and Prejudice",
              libraryEntry: true,
            },
          ],
          search: opdsSearchMeta,
          facets: facetsMeta,
        };
      }
      return {
        nodes: [
          {
            id: "opds-main",
            kind: "group",
            title: "OPDS Catalog",
            workId: "opds-main",
            workTitle: "OPDS Catalog",
          },
        ],
        search: opdsSearchMeta,
      };
    },
  });

  const existingLibraryWork: LibraryWorkRecord = {
    pluginId: "epub",
    workId: "opds-main/saved",
    workTitle: "Saved Book",
    workRef: "opds-main/saved",
    origin: "remote",
    acquisition: "download",
    topBarNavDepth: 0,
    addedAt: "2026-12-18T00:00:00Z",
  };
  const plugin: BootstrapPlugin = {
    ...makeReadyPlugin(),
    id: "epub",
    displayName: "EPUB Books",
  };
  const baseState: NavDrawerState = {
    plugins: [plugin],
    catalogNodes: [],
    libraryWorks: [existingLibraryWork],
    principal: null,
    online: true,
    pendingOutboxCount: 0,
  };

  controller.open(baseState, "sources");
  findBtn(sourcesPanel, "Browse Source")!.click();
  await flush();

  // Open Filter, enter Author="Austen" with empty q -> dispatches scoped filter-only search.
  findBtn(sourcesPanel, "Filter")!.click();
  const authorIn = sourcesPanel.querySelector<HTMLInputElement>(
    "#source-field-author",
  )!;
  authorIn.value = "Austen";
  authorIn.dispatchEvent(
    new document.defaultView!.Event("input", { bubbles: true }),
  );

  // Trigger a background state update() -> Filter panel and typed field survive redraws!
  controller.update({ ...baseState, pendingOutboxCount: 2 });
  assert.equal(
    sourcesPanel.querySelector<HTMLInputElement>("#source-field-author")?.value,
    "Austen",
  );

  sourcesPanel
    .querySelector("form")!
    .dispatchEvent(
      new document.defaultView!.Event("submit", { cancelable: true }),
    );
  await flush();
  assert.equal(calls[1]?.query, "");
  assert.equal(calls[1]?.scope, "opds-main");
  assert.deepEqual(calls[1]?.fields, { author: "Austen" });

  // Pick facet -> response has empty nodes[] + non-empty nextCursor -> Load more renders & paginates on facet node.
  const facetSel = sourcesPanel.querySelector<HTMLSelectElement>(
    "#source-facet-select-0",
  )!;
  let facetTarget: HTMLOptionElement | null = null;
  for (let i = 0; i < facetSel.options.length; i++) {
    const opt = facetSel.options[i];
    if (!opt) continue;
    if (opt.value === "n/opds-main/sort-pop" && facetTarget === null) {
      facetTarget = opt;
    } else {
      opt.selected = false;
    }
  }
  if (facetTarget) {
    facetTarget.selected = true;
  }
  facetSel.dispatchEvent(
    new document.defaultView!.Event("change", { bubbles: true }),
  );
  await flush();
  assert.equal(calls[2]?.parentId, "n/opds-main/sort-pop");
  assert.ok(
    sourcesPanel.textContent?.includes("No matching EPUBs on this page."),
  );
  const loadMoreBtn = findBtn(sourcesPanel, "Load more");
  assert.ok(loadMoreBtn);
  loadMoreBtn.click();
  await flush();
  assert.equal(calls[3]?.parentId, "n/opds-main/sort-pop");
  assert.equal(calls[3]?.cursor, "n/opds-main/page2");

  // Refresh catalog also stays on activeFacetNodeId with noCache=true.
  findBtn(sourcesPanel, "Refresh catalog")!.click();
  await flush();
  assert.equal(calls[4]?.parentId, "n/opds-main/sort-pop");
  assert.equal(calls[4]?.noCache, true);

  // Simulate 410 browse_token_expired -> shows inline recovery banner; offline Library remains intact.
  failExpiredOnce = true;
  findBtn(sourcesPanel, "Refresh catalog")!.click();
  await flush();
  assert.ok(
    sourcesPanel.textContent?.includes("This view expired. Return to the feed root."),
  );
  findBtn(sourcesPanel, "Return to feed")!.click();
  await flush();
  assert.equal(calls[6]?.parentId, undefined);
  assert.equal(baseState.libraryWorks?.length, 1);
});

test("Issue #21: duplicate work grouping, editionDetail rendering, and fallback ID disambiguation", async () => {
  assert.equal(formatByteSizeEstimate(512), "512 B");
  assert.equal(formatByteSizeEstimate(153600), "150 KB");
  assert.equal(formatByteSizeEstimate(2 * 1024 * 1024), "2.0 MB");

  const blankA: BrowseNode = {
    id: "gutenberg/19337",
    kind: "unit",
    title: "A Christmas Carol",
    subtitle: "Charles Dickens",
    workId: "gutenberg/19337",
    workTitle: "A Christmas Carol",
  };
  const blankB: BrowseNode = {
    id: "gutenberg/24022",
    kind: "unit",
    title: "A Christmas Carol",
    subtitle: "Charles Dickens",
    workId: "gutenberg/24022",
    workTitle: "A Christmas Carol",
  };
  // Without distinguishing metadata, duplicate siblings fall back to source IDs.
  assert.equal(formatBrowseNodeMeta(blankA, [blankA, blankB]), "#19337");
  assert.equal(formatBrowseNodeMeta(blankB, [blankA, blankB]), "#24022");

  // Differing languages across duplicate siblings appear; shared editionLabel is deduplicated.
  const edEn: BrowseNode = {
    id: "pub/1",
    kind: "unit",
    title: "The Odyssey",
    subtitle: "Homer",
    workId: "pub/1",
    workTitle: "The Odyssey",
    editionLabel: "Butler",
    editionDetail: "Trans. Samuel Butler · 1900",
    language: "en",
    byteSizeEstimate: 204800,
  };
  const edEs: BrowseNode = {
    id: "pub/2",
    kind: "unit",
    title: "The Odyssey",
    subtitle: "Homer",
    workId: "pub/2",
    workTitle: "The Odyssey",
    editionLabel: "Segalá",
    editionDetail: "Trad. Luis Segalá · 1910",
    language: "es",
    byteSizeEstimate: 245760,
  };
  assert.equal(
    formatBrowseNodeMeta(edEn, [edEn, edEs]),
    "Trans. Samuel Butler · 1900 · en · 200 KB",
  );
  assert.equal(
    formatBrowseNodeMeta(edEs, [edEn, edEs]),
    "Trad. Luis Segalá · 1910 · es · 240 KB",
  );

  // Pure navigation folders are never grouped even with identical labels.
  const folderA: BrowseNode = {
    id: "f1",
    kind: "group",
    title: "Fiction",
    workId: "f1",
    workTitle: "Fiction",
    libraryEntry: false,
  };
  const folderB: BrowseNode = {
    id: "f2",
    kind: "group",
    title: "Fiction",
    workId: "f2",
    workTitle: "Fiction",
    libraryEntry: false,
  };
  const otherUnit: BrowseNode = {
    id: "gutenberg/46",
    kind: "unit",
    title: "A Christmas Carol in Prose",
    subtitle: "Charles Dickens",
    workId: "gutenberg/46",
    workTitle: "A Christmas Carol in Prose",
    editionDetail: "1843 First Ed. · Illus. Leech · 145 KB",
  };
  const grouped = groupDuplicateBrowseNodes([
    folderA,
    folderB,
    edEn,
    otherUnit,
    edEs,
  ]);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[0]?.kind, "single");
  assert.equal(grouped[1]?.kind, "single");
  assert.equal(grouped[2]?.kind, "duplicate-group");
  if (grouped[2]?.kind === "duplicate-group") {
    assert.equal(grouped[2].nodes.length, 2);
  }
  assert.equal(grouped[3]?.kind, "single");

  // UI rendering: mixed page collapses duplicate group; single-group subpage auto-expands.
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const findBtn = (panel: HTMLElement, label: string): HTMLButtonElement | undefined =>
    [...panel.querySelectorAll("button")].find((b) => b.textContent === label) as
      | HTMLButtonElement
      | undefined;

  let pageMode: "mixed" | "single-group" = "mixed";
  const { sourcesPanel, controller } = setupNavDrawer({
    onBrowsePlugin: async () => ({
      nodes:
        pageMode === "mixed"
          ? [edEn, otherUnit, edEs]
          : [blankA, blankB],
    }),
  });
  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [makeReadyPlugin()],
      catalogNodes: [],
      principal: null,
      online: true,
      pendingOutboxCount: 0,
    },
    "sources",
  );
  findBtn(sourcesPanel, "Browse Source")!.click();
  await flush();

  const dupGroupMixed = sourcesPanel.querySelector("details.browse-dup-group") as
    | HTMLDetailsElement
    | null;
  assert.ok(dupGroupMixed);
  assert.equal(dupGroupMixed.hasAttribute("open"), false);
  assert.ok(
    dupGroupMixed
      .querySelector("summary.browse-dup-summary")
      ?.textContent?.includes("2 editions"),
  );
  assert.equal(dupGroupMixed.querySelectorAll(".browse-dup-list .card-item-row").length, 2);
  assert.ok(
    sourcesPanel
      .querySelector(".card-item-title .browse-item-meta")
      ?.textContent?.includes("1843 First Ed."),
  );

  // Switch to a sub-page consisting solely of one duplicate group -> auto-expanded with fallback IDs.
  pageMode = "single-group";
  findBtn(sourcesPanel, "Refresh catalog")!.click();
  await flush();
  const dupGroupOnly = sourcesPanel.querySelector("details.browse-dup-group") as
    | HTMLDetailsElement
    | null;
  assert.ok(dupGroupOnly);
  assert.equal(dupGroupOnly.hasAttribute("open"), true);
  const subRows = [...dupGroupOnly.querySelectorAll(".browse-dup-list .card-item-row")];
  assert.equal(subRows.length, 2);
  assert.equal(subRows[0]?.querySelector(":scope > span.card-item-title")?.textContent, "#19337");
  assert.equal(subRows[1]?.querySelector(":scope > span.card-item-title")?.textContent, "#24022");
});

test("Help & About: renders HelpDocument safely with intro, nested lists, collapsible sections, and plugin Sources", () => {
  const { document, controller } = setupNavDrawer();
  controller.setLocale(getLocale("en"));
  controller.open(
    {
      plugins: [],
      catalogNodes: [],
      principal: null,
      online: false,
      pendingOutboxCount: 0,
      coreHelp: {
        schemaVersion: 1,
        language: "en",
        title: "LongMorse User Guide",
        intro: [
          {
            kind: "paragraph",
            runs: [
              { kind: "text", text: "Visit " },
              { kind: "link", text: "LongMorse", href: "https://longmorse.net/" },
              { kind: "text", text: " or " },
              { kind: "link", text: "bad", href: "javascript:alert(1)" },
            ],
          },
        ],
        sections: [
          {
            id: "getting-content",
            title: "Getting Content",
            blocks: [
              {
                kind: "list",
                ordered: false,
                items: [
                  {
                    runs: [{ kind: "strong", text: "Sources" }],
                    children: {
                      ordered: false,
                      items: [{ runs: [{ kind: "code", text: ".txt" }] }],
                    },
                  },
                ],
              },
              {
                kind: "note",
                tone: "info",
                runs: [{ kind: "text", text: "Works offline." }],
              },
            ],
          },
          {
            id: "settings",
            title: "Settings",
            blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "Audio prefs." }] }],
          },
        ],
      },
      pluginHelp: [
        {
          pluginId: "text",
          displayName: "Sample & Plain Text",
          doc: {
            schemaVersion: 1,
            language: "en",
            sections: [
              {
                id: "samples",
                title: "Included Samples",
                blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "Includes classics." }] }],
              },
            ],
          },
        },
      ],
    },
    "about",
  );

  const aboutPanel = document.getElementById("panel-about")!;
  assert.ok(aboutPanel.querySelector(".help-intro")?.textContent?.includes("Visit LongMorse"));
  const anchors = [...aboutPanel.querySelectorAll("a")];
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0]?.getAttribute("href"), "https://longmorse.net/");
  assert.equal(anchors[0]?.getAttribute("rel"), "noopener noreferrer");

  const coreSections = [...aboutPanel.querySelectorAll(".help-doc-container > details.help-section")];
  assert.equal(coreSections.length, 2);
  assert.equal(coreSections[0]?.hasAttribute("open"), true);
  assert.equal(coreSections[1]?.hasAttribute("open"), false);
  assert.ok(aboutPanel.querySelector(".help-list .help-list code")?.textContent === ".txt");
  assert.ok(aboutPanel.querySelector(".help-source-section summary")?.textContent === "Sample & Plain Text");
  assert.equal(aboutPanel.querySelector(".help-about-footer"), null);
});
