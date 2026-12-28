import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTopBarNavModel,
  computeUnitOrderIndex,
  findAlignedEditions,
  findAlignedTargetUnit,
  flattenWorkOutline,
  getBrowseNodeAcquisition,
  getBrowseNodeWorkRef,
  isBrowseNodeLibraryEntry,
  isContentVariantChange,
  mergeCatalogNodesForWork,
  mergeWorkUnitsForNavigation,
  namespaceCatalogNodeId,
  pickMatchingVariantUnit,
  resolveEffectiveTopBarNavDepth,
  selectCatalogNodesForWork,
  selectNextPrefetchUnit,
  selectStaleOnDemandWorks,
} from "../../src/core/remote_catalog.js";
import {
  createDefaultListeningThread,
  createDefaultSyncedSettings,
} from "../../src/core/storage.js";
import type {
  BootstrapPlugin,
  BrowseNode,
  CatalogNodeRecord,
  LibraryWorkRecord,
  SettingsSchema,
  WorkOutlineResponse,
} from "../../src/core/types.js";

function makeUnitNode(
  workId: string,
  unitId: string,
  orderIndex: number,
  origin: "local" | "remote" = "remote",
): CatalogNodeRecord {
  return {
    pluginId: "bible",
    nodeId: `${workId}:${unitId}`,
    parentId: null,
    orderIndex,
    kind: "unit",
    title: unitId,
    workId,
    workTitle: workId,
    unitId,
    role: "bodymatter",
    origin,
    pluginRef: unitId,
  };
}

function makeBrowseUnit(workId: string, unitId: string, title: string): BrowseNode {
  return {
    id: unitId,
    kind: "unit",
    title,
    workId,
    workTitle: workId,
    role: "bodymatter",
    downloadable: true,
  };
}

test("remote_catalog: computeUnitOrderIndex preserves canonical order and numeric fallback", () => {
  const outline: BrowseNode[] = [
    makeBrowseUnit("ESV/john", "ESV/john/1", "Chapter 1"),
    makeBrowseUnit("ESV/john", "ESV/john/2", "Chapter 2"),
    makeBrowseUnit("ESV/john", "ESV/john/3", "Chapter 3"),
  ];
  assert.equal(computeUnitOrderIndex("ESV/john/3", outline, []), 2);
  assert.equal(computeUnitOrderIndex("ESV/john/1", outline, []), 0);

  // Without outline (e.g. direct /v1/search downloads of Ch 5 then Ch 3), trailing chapter index sorts 3 before 5.
  const idx5 = computeUnitOrderIndex("ESV/john/5", undefined, []);
  const idx3 = computeUnitOrderIndex("ESV/john/3", undefined, [
    makeUnitNode("ESV/john", "ESV/john/5", idx5),
  ]);
  assert.equal(idx5, 4);
  assert.equal(idx3, 2);
  assert.ok(idx3 < idx5);

  // Existing index takes precedence over length fallback for non-numeric units.
  const existing = [makeUnitNode("w", "intro", 7)];
  assert.equal(computeUnitOrderIndex("intro", undefined, existing), 7);
  assert.equal(computeUnitOrderIndex("appendix", undefined, existing), 1);
});

test("remote_catalog: mergeWorkUnitsForNavigation merges online outline and restricts offline to cached units", () => {
  const downloaded = [
    makeUnitNode("ESV/john", "ESV/john/3", 2),
    makeUnitNode("ESV/john", "ESV/john/1", 0),
  ];
  const outline: BrowseNode[] = [
    makeBrowseUnit("ESV/john", "ESV/john/1", "Chapter 1"),
    makeBrowseUnit("ESV/john", "ESV/john/2", "Chapter 2"),
    makeBrowseUnit("ESV/john", "ESV/john/3", "Chapter 3"),
    makeBrowseUnit("ESV/john", "ESV/john/4", "Chapter 4"),
  ];

  const onlineMerged = mergeWorkUnitsForNavigation(
    downloaded,
    outline,
    "bible",
    true,
  );
  assert.deepEqual(
    onlineMerged.map((u) => [u.unitId, u.orderIndex]),
    [
      ["ESV/john/1", 0],
      ["ESV/john/2", 1],
      ["ESV/john/3", 2],
      ["ESV/john/4", 3],
    ],
  );

  // Offline returns only downloaded units sorted canonically (Ch 1 then Ch 3).
  const offlineMerged = mergeWorkUnitsForNavigation(
    downloaded,
    outline,
    "bible",
    false,
  );
  assert.deepEqual(
    offlineMerged.map((u) => u.unitId),
    ["ESV/john/1", "ESV/john/3"],
  );

  // Location Picker catalog merge leaves unrelated works intact.
  const other = makeUnitNode("other-work", "other/1", 0, "local");
  const pickerNodes = mergeCatalogNodesForWork(
    [downloaded[0]!, other, downloaded[1]!],
    "ESV/john",
    onlineMerged,
  );
  assert.deepEqual(
    pickerNodes.map((n) => n.unitId),
    [
      "ESV/john/1",
      "ESV/john/2",
      "ESV/john/3",
      "ESV/john/4",
      "other/1",
    ],
  );
});

test("remote_catalog: selectNextPrefetchUnit selects immediate undownloaded remote unit only", () => {
  const units = [
    makeUnitNode("ESV/john", "ESV/john/1", 0, "remote"),
    makeUnitNode("ESV/john", "ESV/john/2", 1, "remote"),
    makeUnitNode("ESV/john", "ESV/john/3", 2, "remote"),
  ];

  // Next unit (Ch 2) is undownloaded -> prefetch Ch 2 only.
  const downloadedOnly1 = new Set(["ESV/john/1"]);
  assert.equal(
    selectNextPrefetchUnit(units, "ESV/john/1", downloadedOnly1)?.unitId,
    "ESV/john/2",
  );

  // Next unit (Ch 2) is already downloaded -> do NOT skip ahead to Ch 3.
  const downloaded1And2 = new Set(["ESV/john/1", "ESV/john/2"]);
  assert.equal(
    selectNextPrefetchUnit(units, "ESV/john/1", downloaded1And2),
    null,
  );

  // At final unit -> null.
  assert.equal(
    selectNextPrefetchUnit(units, "ESV/john/3", new Set(["ESV/john/3"])),
    null,
  );

  // Local work -> never prefetched.
  const localUnits = [
    makeUnitNode("loc", "loc/1", 0, "local"),
    makeUnitNode("loc", "loc/2", 1, "local"),
  ];
  assert.equal(
    selectNextPrefetchUnit(localUnits, "loc/1", new Set(["loc/1"])),
    null,
  );
});

test("remote_catalog: isContentVariantChange and pickMatchingVariantUnit handle translation switches cleanly", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      translation: {
        type: "enum",
        scope: "thread",
        label: { en: "Translation", es: "Traducción" },
        dependsOn: "core.language",
        optionsByValue: {
          en: [
            { value: "ESV", label: "ESV" },
            { value: "NLT", label: "NLT" },
          ],
          es: [{ value: "RVR1960", label: "RVR1960" }],
          "*": [
            { value: "ESV", label: "ESV" },
            { value: "RVR1960", label: "RVR1960" },
          ],
        },
        defaultByValue: { en: "ESV", es: "RVR1960", "*": "ESV" },
      },
      showVerseNumbers: {
        type: "boolean",
        scope: "global",
        label: "Verse numbers",
        default: true,
        presentation: { annotationType: "verse", whenFalse: "hide" },
      },
    },
  };

  const baseSynced = createDefaultSyncedSettings();
  const esvThread = createDefaultListeningThread({
    id: "t1",
    name: "John",
    pluginId: "bible",
    workId: "ESV/john",
    workTitle: "John (ESV)",
    pluginRef: "ESV/john/3",
    unitId: "ESV/john/3",
    language: "en",
    pluginSettings: { translation: "ESV" },
  });
  const nltThread = { ...esvThread, pluginSettings: { translation: "NLT" } };
  const esThread = { ...esvThread, language: "es", pluginSettings: {} };

  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      baseSynced,
      baseSynced,
      esvThread,
      nltThread,
    ),
    true,
  );
  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      baseSynced,
      baseSynced,
      esvThread,
      esThread,
    ),
    true,
  );

  // Toggling presentation-only showVerseNumbers must NOT trigger remote variant reload.
  const toggledSynced = {
    ...baseSynced,
    pluginSettings: { bible: { showVerseNumbers: false } },
  };
  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      baseSynced,
      toggledSynced,
      esvThread,
      esvThread,
    ),
    false,
  );

  const nltChapters: BrowseNode[] = [
    makeBrowseUnit("NLT/john", "NLT/john/1", "Chapter 1"),
    makeBrowseUnit("NLT/john", "NLT/john/2", "Chapter 2"),
    makeBrowseUnit("NLT/john", "NLT/john/3", "Chapter 3"),
  ];
  assert.equal(pickMatchingVariantUnit(nltChapters, 2)?.id, "NLT/john/3");
  assert.equal(pickMatchingVariantUnit(nltChapters, 10), null);

  // Group-only nodes (no unit match) return null cleanly.
  const rootGroups: BrowseNode[] = [
    {
      id: "john",
      kind: "group",
      title: "John",
      workId: "NLT/john",
      workTitle: "John (NLT)",
      downloadable: false,
    },
  ];
  assert.equal(pickMatchingVariantUnit(rootGroups, 0), null);
});

test("remote_catalog: browse metadata helpers, WorkOutline flattening, topBarNavDepth, and aligned editions", () => {
  const onDemandGroup: BrowseNode = {
    id: "ed-a",
    kind: "group",
    title: "Anthology (Ed A)",
    workId: "ed-a",
    workTitle: "Anthology (Ed A)",
    libraryEntry: true,
    acquisition: "on-demand",
    canonicalWorkId: "anthology",
    editionLabel: "Ed A",
    topBarNavDepth: 2,
  };
  const drillUnit: BrowseNode = {
    id: "ed-a/part-1/ch-1",
    kind: "unit",
    title: "Ch 1",
    workId: "ed-a",
    workTitle: "Anthology (Ed A)",
    workRef: "ed-a",
    libraryEntry: false,
    acquisition: "on-demand",
    canonicalUnitKey: "part-1/ch-1",
  };
  const legacyUnit: BrowseNode = {
    id: "poem-1",
    kind: "unit",
    title: "Poem 1",
    workId: "poem-1",
    workTitle: "Poem 1",
  };

  assert.equal(isBrowseNodeLibraryEntry(onDemandGroup), true);
  assert.equal(isBrowseNodeLibraryEntry(drillUnit), false);
  assert.equal(isBrowseNodeLibraryEntry(legacyUnit), true);
  assert.equal(getBrowseNodeAcquisition(onDemandGroup), "on-demand");
  assert.equal(getBrowseNodeAcquisition(legacyUnit), "download");
  assert.equal(getBrowseNodeWorkRef(onDemandGroup), "ed-a");
  assert.equal(getBrowseNodeWorkRef(drillUnit), "ed-a");
  assert.equal(namespaceCatalogNodeId("ed-a", "part-1"), "ed-a::part-1");
  assert.equal(namespaceCatalogNodeId("ed-a", "ed-a::part-1"), "ed-a::part-1");

  // 3-level WorkOutline flattens cleanly, inheriting workId/workTitle & defaulting role="bodymatter",
  // and buildTopBarNavModel promotes bottom 2 levels ([Book, Chapter]).
  const deepOutline: WorkOutlineResponse = {
    workId: "ed-a",
    workTitle: "Anthology (Ed A)",
    canonicalWorkId: "anthology",
    editionLabel: "Ed A",
    topBarNavDepth: 2,
    nodes: [
      {
        nodeId: "vol-1",
        kind: "group",
        title: "Volume I",
        children: [
          {
            nodeId: "part-1",
            kind: "group",
            title: "Part I",
            children: [
              {
                nodeId: "ch-1",
                kind: "unit",
                title: "Chapter 1",
                unitId: "ed-a/ch-1",
                canonicalUnitKey: "part-1/ch-1",
              },
              {
                nodeId: "ch-2",
                kind: "unit",
                title: "Chapter 2",
                unitId: "ed-a/ch-2",
                canonicalUnitKey: "part-1/ch-2",
              },
            ],
          },
          {
            nodeId: "part-2",
            kind: "group",
            title: "Part II",
            children: [
              {
                nodeId: "ch-3",
                kind: "unit",
                title: "Chapter 3",
                unitId: "ed-a/ch-3",
                canonicalUnitKey: "part-2/ch-1",
              },
            ],
          },
        ],
      },
    ],
  };

  const flat = flattenWorkOutline("canon", deepOutline, "remote");
  assert.equal(flat.length, 6);
  const ch1 = flat.find((n) => n.unitId === "ed-a/ch-1");
  assert.equal(ch1?.workId, "ed-a");
  assert.equal(ch1?.role, "bodymatter");
  assert.equal(ch1?.nodeId, "ed-a::ch-1");
  assert.equal(ch1?.parentId, "ed-a::part-1");

  const nav2 = buildTopBarNavModel({ topBarNavDepth: 2 }, flat, "ed-a/ch-2");
  assert.equal(nav2.depth, 2);
  assert.deepEqual(
    nav2.groups.map((g) => g.title),
    ["Part I", "Part II"],
  );
  assert.equal(nav2.activeGroupId, "ed-a::part-1");
  assert.equal(nav2.unitsInActiveGroup.length, 2);
  assert.equal(nav2.canPrevUnit, true);
  assert.equal(nav2.canNextUnit, true);

  // Clamps depth=2 down to 1 when units are flat, and 0 for single-unit works.
  const flatMulti = [makeUnitNode("w-flat", "u1", 0), makeUnitNode("w-flat", "u2", 1)];
  assert.equal(resolveEffectiveTopBarNavDepth(2, flatMulti), 1);
  assert.equal(resolveEffectiveTopBarNavDepth(2, [flatMulti[0]!]), 0);
  const nav1 = buildTopBarNavModel({ topBarNavDepth: 1 }, flatMulti, "u1");
  assert.equal(nav1.depth, 1);
  assert.equal(nav1.unitsInActiveGroup.length, 2);
  const nav0 = buildTopBarNavModel({ topBarNavDepth: 0 }, flatMulti, "u1");
  assert.equal(nav0.depth, 0);

  // Aligned editions and target unit fallback.
  const works: LibraryWorkRecord[] = [
    {
      pluginId: "canon",
      workId: "ed-b",
      workTitle: "Edition B",
      workRef: "ed-b",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "anthology",
      editionLabel: "Edition B",
      topBarNavDepth: 2,
      addedAt: "2026-12-15T00:00:00Z",
    },
    {
      pluginId: "canon",
      workId: "ed-a",
      workTitle: "Edition A",
      workRef: "ed-a",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "anthology",
      editionLabel: "Edition A",
      topBarNavDepth: 2,
      addedAt: "2026-12-15T00:00:00Z",
    },
  ];
  const editions = findAlignedEditions(works, works[0]);
  assert.deepEqual(
    editions.map((e) => e.workId),
    ["ed-a", "ed-b"],
  );
  assert.equal(findAlignedTargetUnit(flat, "part-1/ch-2").matchedCanonical, true);
  const fallback = findAlignedTargetUnit(flat, "missing-unit");
  assert.equal(fallback.matchedCanonical, false);
  assert.equal(fallback.unit?.unitId, "ed-a/ch-1");
});

test("selectCatalogNodesForWork and buildTopBarNavModel isolate aligned multi-book editions", () => {
  const buildEditionOutline = (workId: string, editionLabel: string): WorkOutlineResponse => ({
    workId,
    workTitle: `Anthology (${editionLabel})`,
    canonicalWorkId: "anthology",
    editionLabel,
    topBarNavDepth: 2,
    nodes: [
      {
        nodeId: `${workId}/b1`,
        kind: "group",
        title: "Book 1",
        children: [
          {
            nodeId: `${workId}/b1/1`,
            kind: "unit",
            title: "1",
            unitId: `${workId}/b1/1`,
            canonicalUnitKey: "b1/1",
          },
          {
            nodeId: `${workId}/b1/2`,
            kind: "unit",
            title: "2",
            unitId: `${workId}/b1/2`,
            canonicalUnitKey: "b1/2",
          },
        ],
      },
      {
        nodeId: `${workId}/b2`,
        kind: "group",
        title: "Book 2",
        children: [
          {
            nodeId: `${workId}/b2/1`,
            kind: "unit",
            title: "1",
            unitId: `${workId}/b2/1`,
            canonicalUnitKey: "b2/1",
          },
          {
            nodeId: `${workId}/b2/2`,
            kind: "unit",
            title: "2",
            unitId: `${workId}/b2/2`,
            canonicalUnitKey: "b2/2",
          },
        ],
      },
    ],
  });

  const edANodes = flattenWorkOutline("canon", buildEditionOutline("ed-a", "Ed A"), "remote");
  const edBNodes = flattenWorkOutline("canon", buildEditionOutline("ed-b", "Ed B"), "remote");
  const singlePoem: CatalogNodeRecord[] = [
    {
      pluginId: "text",
      nodeId: "poem-1::poem-1/u1",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Poem 1",
      workId: "poem-1",
      workTitle: "Poem 1",
      unitId: "poem-1/u1",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "poem-1/u1",
    },
  ];
  const allCatalogNodes: CatalogNodeRecord[] = [...edANodes, ...edBNodes, ...singlePoem];

  assert.deepEqual(selectCatalogNodesForWork(allCatalogNodes, null, null, []), []);

  const edAUnits = edANodes.filter((n) => n.kind === "unit");
  const selectedEdA = selectCatalogNodesForWork(allCatalogNodes, "canon", "ed-a", edAUnits);
  assert.equal(selectedEdA.length, edANodes.length);
  assert.ok(selectedEdA.every((n) => n.pluginId === "canon" && n.workId === "ed-a"));

  const navA = buildTopBarNavModel(
    { pluginId: "canon", workId: "ed-a", topBarNavDepth: 2 },
    allCatalogNodes,
    "ed-a/b1/1",
  );
  assert.equal(navA.depth, 2);
  assert.deepEqual(
    navA.groups.map((g) => g.title),
    ["Book 1", "Book 2"],
  );
  assert.deepEqual(
    navA.unitsInActiveGroup.map((u) => u.unitId),
    ["ed-a/b1/1", "ed-a/b1/2"],
  );
  assert.equal(navA.canPrevUnit, false);
  assert.equal(navA.canNextUnit, true);

  const navB = buildTopBarNavModel(
    { pluginId: "canon", workId: "ed-b", topBarNavDepth: 2 },
    allCatalogNodes,
    "ed-b/b2/2",
  );
  assert.equal(navB.depth, 2);
  assert.deepEqual(
    navB.groups.map((g) => g.title),
    ["Book 1", "Book 2"],
  );
  assert.deepEqual(
    navB.unitsInActiveGroup.map((u) => u.unitId),
    ["ed-b/b2/1", "ed-b/b2/2"],
  );
  assert.equal(navB.canPrevUnit, true);
  assert.equal(navB.canNextUnit, false);

  const navPoem = buildTopBarNavModel(
    { pluginId: "text", workId: "poem-1", topBarNavDepth: 0 },
    allCatalogNodes,
    "poem-1/u1",
  );
  assert.equal(navPoem.depth, 0);
  assert.equal(navPoem.allUnits.length, 1);
  assert.equal(navPoem.canPrevUnit, false);
  assert.equal(navPoem.canNextUnit, false);
});

test("mergeWorkUnitsForNavigation skips archive container BrowseNode when unpacked units share its pluginRef", () => {
  const archiveBrowseNode: BrowseNode = {
    id: "samples/book",
    kind: "unit",
    title: "Sample Book",
    workId: "samples/book",
    workTitle: "Sample Book",
    libraryEntry: true,
    acquisition: "download",
    contentType: "application/epub+zip",
  };
  const downloadedMulti: CatalogNodeRecord[] = [
    {
      pluginId: "epub",
      nodeId: "samples/book::01-ch1",
      parentId: null,
      orderIndex: 0,
      kind: "unit",
      title: "Chapter 1",
      workId: "samples/book",
      workTitle: "Sample Book",
      unitId: "samples/book/01-ch1",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "samples/book",
    },
    {
      pluginId: "epub",
      nodeId: "samples/book::02-ch2",
      parentId: null,
      orderIndex: 1,
      kind: "unit",
      title: "Chapter 2",
      workId: "samples/book",
      workTitle: "Sample Book",
      unitId: "samples/book/02-ch2",
      role: "bodymatter",
      origin: "remote",
      pluginRef: "samples/book",
    },
  ];

  const mergedMulti = mergeWorkUnitsForNavigation(
    downloadedMulti,
    [archiveBrowseNode],
    "epub",
    true,
  );
  assert.deepEqual(
    mergedMulti.map((u) => u.unitId),
    ["samples/book/01-ch1", "samples/book/02-ch2"],
  );

  // Single-chapter archive stays length 1 so resolveEffectiveTopBarNavDepth stays 0.
  const mergedSingle = mergeWorkUnitsForNavigation(
    [downloadedMulti[0]!],
    [archiveBrowseNode],
    "epub",
    true,
  );
  assert.equal(mergedSingle.length, 1);
  assert.equal(mergedSingle[0]?.unitId, "samples/book/01-ch1");
  assert.equal(resolveEffectiveTopBarNavDepth(undefined, mergedSingle), 0);
});

test("selectStaleOnDemandWorks refreshes only declared outlineSchemaVersion changes and prioritizes active work", () => {
  const mkWork = (overrides: Partial<LibraryWorkRecord>): LibraryWorkRecord => ({
    pluginId: "plugin-a",
    workId: "w1",
    workTitle: "Work 1",
    workRef: "w1",
    origin: "remote",
    acquisition: "on-demand",
    topBarNavDepth: 2,
    addedAt: "2026-12-28T00:00:00Z",
    ...overrides,
  });
  const plugins: BootstrapPlugin[] = [
    {
      id: "plugin-a",
      displayName: "Plugin A",
      version: "2.0.0",
      outlineSchemaVersion: 2,
      status: "ready",
      capabilities: {
        browse: true,
        search: true,
        localExtensions: [],
        userCleanup: false,
        workOutline: true,
      },
    },
    {
      id: "plugin-no-schema-ver",
      displayName: "Plugin No Schema Ver",
      version: "9.9.9",
      status: "ready",
      capabilities: {
        browse: true,
        search: true,
        localExtensions: [],
        userCleanup: false,
        workOutline: true,
      },
    },
    {
      id: "plugin-offline",
      displayName: "Plugin Offline",
      version: "1.0.0",
      outlineSchemaVersion: 3,
      status: "unavailable",
      capabilities: {
        browse: true,
        search: true,
        localExtensions: [],
        userCleanup: false,
        workOutline: true,
      },
    },
    {
      id: "plugin-no-outline",
      displayName: "Plugin No Outline",
      version: "1.0.0",
      outlineSchemaVersion: 2,
      status: "ready",
      capabilities: {
        browse: true,
        search: true,
        localExtensions: [],
        userCleanup: false,
        workOutline: false,
      },
    },
  ];
  const works: LibraryWorkRecord[] = [
    mkWork({ workId: "legacy", workRef: "legacy" }), // missing outlineSchemaVersion -> stale
    mkWork({ workId: "current-match", outlineSchemaVersion: 2 }), // matches (even after plugin.version bump) -> skip
    mkWork({ workId: "old-ver", workRef: "old-ver", outlineSchemaVersion: 1 }), // mismatch -> stale
    mkWork({ workId: "skipped", outlineSchemaVersion: 1 }), // in skippedKeys -> skip
    mkWork({ workId: "dl-only", acquisition: "download", outlineSchemaVersion: 1 }), // not on-demand -> skip
    mkWork({ workId: "local-only", origin: "local", outlineSchemaVersion: 1 }), // local -> skip
    mkWork({ pluginId: "plugin-no-schema-ver", workId: "no-ver" }), // plugin omits field -> skip
    mkWork({ pluginId: "plugin-offline", workId: "off", outlineSchemaVersion: 1 }), // plugin unavailable -> skip
    mkWork({ pluginId: "plugin-no-outline", workId: "no-ol", outlineSchemaVersion: 1 }), // workOutline:false -> skip
  ];

  const stale = selectStaleOnDemandWorks(
    works,
    plugins,
    { pluginId: "plugin-a", workId: "old-ver" },
    new Set(["plugin-a:skipped"]),
  );

  assert.deepEqual(
    stale.map((s) => `${s.work.pluginId}:${s.work.workId}`),
    ["plugin-a:old-ver", "plugin-a:legacy"],
  );
});

test("topBarNavDepth=3 supports outerGroup -> group -> unit scoping and clamps down safely", () => {
  const mk = (
    nodeId: string,
    parentId: string | null,
    orderIndex: number,
    kind: "group" | "unit",
    title: string,
    unitId?: string,
  ): CatalogNodeRecord => ({
    pluginId: "bible",
    nodeId,
    parentId,
    orderIndex,
    kind,
    title,
    workId: "plan",
    workTitle: "Reading Plan",
    ...(unitId ? { unitId } : {}),
    origin: "remote",
    pluginRef: unitId ?? nodeId,
  });

  const nodes3: CatalogNodeRecord[] = [
    mk("w1", null, 0, "group", "Week 1 (Jan 3–9)"),
    mk("w1/d1", "w1", 1, "group", "Day 1"),
    mk("w1/d1/0", "w1/d1", 2, "unit", "Genesis 1–2", "u1"),
    mk("w1/d1/1", "w1/d1", 3, "unit", "Mark 1", "u2"),
    mk("w1/d2", "w1", 4, "group", "Day 2"),
    mk("w1/d2/0", "w1/d2", 5, "unit", "Genesis 3–5", "u3"),
    mk("w2", null, 6, "group", "Week 2 (Jan 10–16)"),
    mk("w2/d1", "w2", 7, "group", "Day 1"),
    mk("w2/d1/0", "w2/d1", 8, "unit", "Genesis 16–18", "u4"),
  ];

  // Never promotes undefined or 2 to depth 3.
  assert.equal(resolveEffectiveTopBarNavDepth(undefined, nodes3), 2);
  assert.equal(resolveEffectiveTopBarNavDepth(2, nodes3), 2);
  assert.equal(resolveEffectiveTopBarNavDepth(3, nodes3), 3);

  const m3 = buildTopBarNavModel({ topBarNavDepth: 3 }, nodes3, "u3");
  assert.equal(m3.depth, 3);
  assert.deepEqual(m3.outerGroups.map((g) => g.nodeId), ["w1", "w2"]);
  assert.equal(m3.activeOuterGroupId, "w1");
  assert.deepEqual(m3.groups.map((g) => g.nodeId), ["w1/d1", "w1/d2"]);
  assert.equal(m3.activeGroupId, "w1/d2");
  assert.deepEqual(m3.unitsInActiveGroup.map((u) => u.unitId), ["u3"]);
  assert.equal(m3.canPrevUnit, true);
  assert.equal(m3.canNextUnit, true);

  // Depth 3 clamps cleanly to 2 when only 2 levels exist.
  const nodes2: CatalogNodeRecord[] = [
    mk("g1", null, 0, "group", "Group 1"),
    mk("g1/u1", "g1", 1, "unit", "Unit 1", "u1"),
    mk("g1/u2", "g1", 2, "unit", "Unit 2", "u2"),
  ];
  assert.equal(resolveEffectiveTopBarNavDepth(3, nodes2), 2);
  const m2 = buildTopBarNavModel({ topBarNavDepth: 3 }, nodes2, "u1");
  assert.equal(m2.depth, 2);
  assert.deepEqual(m2.outerGroups, []);
  assert.equal(m2.activeOuterGroupId, null);

  // Dangling grandparent parentId clamps to 2.
  const danglingNodes: CatalogNodeRecord[] = [
    mk("g1", "missing-outer", 0, "group", "Group 1"),
    mk("g1/u1", "g1", 1, "unit", "Unit 1", "u1"),
    mk("g1/u2", "g1", 2, "unit", "Unit 2", "u2"),
  ];
  assert.equal(resolveEffectiveTopBarNavDepth(3, danglingNodes), 2);
});

test("remote_catalog: isContentVariantChange respects visibleForWork filtering", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      planTrack: {
        type: "enum",
        scope: "thread",
        label: "Track",
        options: [
          { value: "all", label: "All" },
          { value: "nt", label: "NT" },
        ],
        default: "all",
        visibleForWork: { canonicalWorkIdPrefix: "reading-plan/" },
      },
    },
  };
  const synced = createDefaultSyncedSettings();
  const prevThread = { language: "en", pluginSettings: { planTrack: "all" } };
  const nextThread = { language: "en", pluginSettings: { planTrack: "nt" } };

  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      synced,
      synced,
      prevThread,
      nextThread,
      "reading-plan/five-day-2027",
    ),
    true,
  );
  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      synced,
      synced,
      prevThread,
      nextThread,
      "bible-usx",
    ),
    false,
  );
  assert.equal(
    isContentVariantChange(
      "bible",
      schema,
      synced,
      synced,
      prevThread,
      nextThread,
      undefined,
    ),
    false,
  );
});
