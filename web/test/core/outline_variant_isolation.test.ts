import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import {
  LongMorseIDB,
  openLongMorseDB,
  STORE_CATALOG_NODES,
  STORE_LIBRARY_WORKS,
} from "../../src/adapters/idb.js";
import { IDB_NAME } from "../../src/core/constants.js";
import { computeOutlineSettingsKey } from "../../src/core/storage.js";
import type {
  CatalogNodeRecord,
  LibraryWorkRecord,
  SettingsSchema,
} from "../../src/core/types.js";

function makeWork(): LibraryWorkRecord {
  return {
    pluginId: "bible",
    workId: "eng_weu",
    workTitle: "WEB British",
    workRef: "eng_weu",
    canonicalWorkId: "bible-usx",
    topBarNavDepth: 2,
    origin: "remote",
    acquisition: "on-demand",
    addedAt: "2026-12-31T00:00:00Z",
  };
}

function makeNode(nodeId: string, title: string): CatalogNodeRecord {
  return {
    pluginId: "bible",
    nodeId,
    parentId: null,
    orderIndex: 0,
    kind: "group",
    title,
    workId: "eng_weu",
    workTitle: "WEB British",
    origin: "remote",
    pluginRef: "",
  };
}

test("Issue #52: computeOutlineSettingsKey includes only visible affectsOutline thread settings", () => {
  const schema: SettingsSchema = {
    type: "object",
    properties: {
      canon: {
        type: "enum",
        scope: "thread",
        label: "Canon",
        default: "protestant",
        visibleForWork: { canonicalWorkId: "bible-usx" },
        affectsOutline: true,
        options: [
          { value: "protestant", label: "Protestant" },
          { value: "catholic", label: "Catholic" },
        ],
      },
      otTrack: {
        type: "enum",
        scope: "thread",
        label: "OT Track",
        default: "semi-continuous",
        visibleForWork: { canonicalWorkId: "reading-plan/rcl" },
        affectsOutline: true,
        options: [
          { value: "semi-continuous", label: "Semi" },
          { value: "complementary", label: "Comp" },
        ],
      },
      showVerseNumbers: {
        type: "boolean",
        scope: "global",
        label: "Verses",
        default: true,
        affectsOutline: true,
      },
      includeOptionalVerses: {
        type: "boolean",
        scope: "thread",
        label: "Optional",
        default: true,
        affectsOutline: false,
      },
    },
  };

  assert.equal(computeOutlineSettingsKey(undefined, null), "");
  assert.equal(
    computeOutlineSettingsKey(
      schema,
      { language: "en", pluginSettings: {} },
      "bible-usx",
    ),
    "canon=protestant",
  );
  assert.equal(
    computeOutlineSettingsKey(
      schema,
      { language: "en", pluginSettings: { canon: "catholic" } },
      "bible-usx",
    ),
    "canon=catholic",
  );
  assert.equal(
    computeOutlineSettingsKey(
      schema,
      { language: "en", pluginSettings: { canon: "catholic" } },
      "reading-plan/rcl",
    ),
    "otTrack=semi-continuous",
  );
});

test("Issue #52: putWorkOutline isolates variants, prune removes unused, deleteWork clears all", async () => {
  const factory = new IDBFactory();
  const idb = new LongMorseIDB(await openLongMorseDB(factory));
  const work = makeWork();

  await idb.putWorkOutline(
    work,
    [makeNode("prot-1", "Protestant Order")],
    "canon=protestant",
  );
  await idb.putWorkOutline(
    work,
    [makeNode("cath-1", "Catholic Order")],
    "canon=catholic",
  );

  let rows = await idb.listCatalogNodes();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => `${r.outlineSettingsKey}:${r.title}`).sort(),
    ["canon=catholic:Catholic Order", "canon=protestant:Protestant Order"],
  );

  // Overwriting one variant leaves the other intact.
  await idb.putWorkOutline(
    work,
    [makeNode("cath-2", "Catholic Updated")],
    "canon=catholic",
  );
  rows = await idb.listCatalogNodes();
  assert.deepEqual(
    rows.map((r) => `${r.outlineSettingsKey}:${r.title}`).sort(),
    ["canon=catholic:Catholic Updated", "canon=protestant:Protestant Order"],
  );

  // Pruning removes only unreferenced variants.
  const deleted = await idb.pruneUnusedOutlineVariants(
    "bible",
    "eng_weu",
    new Set(["canon=catholic"]),
  );
  assert.equal(deleted, 1);
  rows = await idb.listCatalogNodes();
  assert.deepEqual(
    rows.map((r) => `${r.outlineSettingsKey}:${r.title}`),
    ["canon=catholic:Catholic Updated"],
  );

  // deleteWork removes all remaining variants.
  await idb.putWorkOutline(
    work,
    [makeNode("orth-1", "Orthodox Order")],
    "canon=orthodox-eastern",
  );
  await idb.deleteWork("bible", "eng_weu");
  rows = await idb.listCatalogNodes();
  assert.equal(rows.length, 0);
  idb.close();
});

test("Issue #52: IDB v1 -> v2 migrates catalog_nodes with outlineSettingsKey default", async () => {
  const factory = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = factory.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const works = db.createObjectStore(STORE_LIBRARY_WORKS, {
        keyPath: ["pluginId", "workId"],
      });
      works.createIndex("by_canonical", "canonicalWorkId", { unique: false });
      works.createIndex("by_origin", "origin", { unique: false });
      const cats = db.createObjectStore(STORE_CATALOG_NODES, {
        keyPath: ["pluginId", "nodeId"],
      });
      cats.createIndex("by_work", ["pluginId", "workId"], { unique: false });
      cats.createIndex("by_origin", "origin", { unique: false });
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction([STORE_CATALOG_NODES], "readwrite");
      tx.objectStore(STORE_CATALOG_NODES).put(makeNode("legacy-1", "Legacy"));
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  const upgraded = new LongMorseIDB(await openLongMorseDB(factory));
  const rows = await upgraded.listCatalogNodes();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.nodeId, "legacy-1");
  assert.equal(rows[0]?.outlineSettingsKey, "");
  upgraded.close();
});
