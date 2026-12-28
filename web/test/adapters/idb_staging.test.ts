import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { IDB_NAME, IDB_VERSION } from "../../src/core/constants.js";
import {
  deleteLongMorseDB,
  LongMorseIDB,
  openLongMorseDB,
} from "../../src/adapters/idb.js";
import { createDefaultListeningThread } from "../../src/core/storage.js";
import type {
  CatalogNodeRecord,
  LongMorseDocument,
  ThreadRecord,
} from "../../src/core/types.js";

function makeDoc(unitId: string, text = "Hello world"): LongMorseDocument {
  return {
    schemaVersion: 1,
    pluginId: "demo-src",
    unitId,
    parserVersion: 1,
    language: "en",
    title: `Title ${unitId}`,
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

function makeCatalogNode(
  unitId: string,
  workId: string,
  origin: "remote" | "local",
): CatalogNodeRecord {
  return {
    pluginId: "demo-src",
    nodeId: `${workId}:${unitId}`,
    parentId: null,
    orderIndex: 0,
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

async function createTestIDB(): Promise<LongMorseIDB> {
  const db = await openLongMorseDB(new IDBFactory());
  return new LongMorseIDB(db);
}

test("idb: gzipped stage -> promote -> read, plus staging isolation & rollback", async () => {
  const idb = await createTestIDB();

  // Commit an initial version of u1
  await idb.stageDocument("imp-1", makeDoc("u1", "Original v1"), "w1", "remote");
  // While staged only, it must not be visible in committed documents store
  assert.equal(await idb.getDocument("demo-src", 1, "u1"), null);

  const promoted = await idb.promoteImportStaging("imp-1", [
    makeCatalogNode("u1", "w1", "remote"),
  ]);
  assert.equal(promoted, 1);

  const loaded = await idb.getLatestDocumentByUnit("demo-src", "u1");
  assert.ok(loaded !== null);
  assert.equal(loaded.unitId, "u1");

  // Stage a second failed import that rolls back without touching committed v1
  await idb.stageDocument("imp-2", makeDoc("u2", "Partial"), "w2", "remote");
  const removed = await idb.rollbackImportStaging("imp-2");
  assert.equal(removed, 1);
  assert.equal(await idb.getDocument("demo-src", 1, "u2"), null);
  assert.ok((await idb.getLatestDocumentByUnit("demo-src", "u1")) !== null);

  idb.close();
});

test("idb: sweepOrphanedStaging respects navigator.locks ifAvailable lock state", async () => {
  const idb = await createTestIDB();
  await idb.stageDocument("active-imp", makeDoc("u1"), "w1", "remote");
  await idb.stageDocument("orphan-imp", makeDoc("u2"), "w1", "remote");

  const mockLocks = {
    request: async (
      name: string,
      _opts: LockOptions,
      cb: (lock: Lock | null) => Promise<number>,
    ) => {
      if (name === "longmorse:import:active-imp") {
        return cb(null);
      }
      return cb({ name, mode: "exclusive" });
    },
  } as unknown as LockManager;

  const swept = await idb.sweepOrphanedStaging(mockLocks);
  assert.equal(swept, 1);

  // orphan-imp was removed while active-imp remained staged so promoteImportStaging finds 1 row
  assert.equal(
    await idb.promoteImportStaging("orphan-imp", []),
    0,
  );
  assert.equal(
    await idb.promoteImportStaging("active-imp", [
      makeCatalogNode("u1", "w1", "remote"),
    ]),
    1,
  );
  idb.close();
});

test("idb: mergePluginMetadata preserves cached settingsSchema when unavailable", async () => {
  const idb = await createTestIDB();
  const initial = await idb.mergePluginMetadata([
    {
      id: "src-1",
      displayName: "Source 1",
      outlineSchemaVersion: 2,
      status: "ready",
      capabilities: {
        browse: true,
        search: false,
        localExtensions: [".txt"],
        userCleanup: false,
      },
      settingsSchema: {
        type: "object",
        properties: {
          edition: {
            type: "string",
            scope: "thread",
            label: "Edition",
            maxLength: 20,
            default: "std",
          },
        },
      },
    },
  ]);
  assert.equal(initial.length, 1);
  assert.equal(initial[0]?.outlineSchemaVersion, 2);
  assert.ok(initial[0]?.settingsSchema);

  const afterOutage = await idb.mergePluginMetadata([
    {
      id: "src-1",
      displayName: "Source 1",
      status: "unavailable",
    },
  ]);
  assert.equal(afterOutage[0]?.status, "unavailable");
  assert.equal(afterOutage[0]?.outlineSchemaVersion, 2);
  assert.ok(afterOutage[0]?.settingsSchema);
  assert.deepEqual(afterOutage[0]?.capabilities?.localExtensions, [".txt"]);

  idb.close();
});

test("idb: System Clear-Data Matrix (clearRemoteContent, clearLocalImports, resetAllLocalData)", async () => {
  const idb = await createTestIDB();

  await idb.stageDocument("r1", makeDoc("u-rem"), "w-rem", "remote");
  await idb.promoteImportStaging(
    "r1",
    [makeCatalogNode("u-rem", "w-rem", "remote")],
    {
      pluginId: "demo-src",
      workId: "w-rem",
      workTitle: "Remote Work",
      workRef: "w-rem",
      origin: "remote",
      acquisition: "download",
      topBarNavDepth: 1,
      addedAt: "2026-12-15T00:00:00Z",
    },
  );

  await idb.putWorkOutline(
    {
      pluginId: "demo-src",
      workId: "w-od",
      workTitle: "On-Demand Work",
      workRef: "w-od",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "anthology",
      editionLabel: "Ed A",
      topBarNavDepth: 2,
      addedAt: "2026-12-15T00:00:00Z",
    },
    [makeCatalogNode("u-od-1", "w-od", "remote")],
  );

  await idb.stageDocument("l1", makeDoc("u-loc"), "w-loc", "local");
  await idb.promoteImportStaging(
    "l1",
    [makeCatalogNode("u-loc", "w-loc", "local")],
    {
      pluginId: "demo-src",
      workId: "w-loc",
      workTitle: "Local Work",
      workRef: "w-loc",
      origin: "local",
      acquisition: "download",
      topBarNavDepth: 0,
      addedAt: "2026-12-15T00:00:00Z",
    },
  );

  assert.equal((await idb.listLibraryWorks()).length, 3);
  assert.equal((await idb.getLibraryWork("demo-src", "w-od"))?.canonicalWorkId, "anthology");

  const remoteThread: ThreadRecord = {
    id: "t-rem",
    currentThread: createDefaultListeningThread({
      id: "t-rem",
      name: "Remote",
      pluginId: "demo-src",
      workId: "w-rem",
      workTitle: "w-rem",
      pluginRef: "w-rem",
      unitId: "u-rem",
    }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: "u1",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const localThread: ThreadRecord = {
    id: "t-loc",
    currentThread: createDefaultListeningThread({
      id: "t-loc",
      name: "Local",
      pluginId: "demo-src",
      workId: "w-loc",
      workTitle: "w-loc",
      pluginRef: "w-loc",
      unitId: "u-loc",
    }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: "local",
  };
  await idb.applyThreadBatch([remoteThread, localThread], []);

  // 1. Clear remote content deletes remote library_works, docs, and catalog_nodes while keeping threads & local imports
  await idb.clearRemoteContent();
  assert.equal(await idb.getLatestDocumentByUnit("demo-src", "u-rem"), null);
  assert.equal(await idb.getLibraryWork("demo-src", "w-rem"), null);
  assert.equal(await idb.getLibraryWork("demo-src", "w-od"), null);
  assert.ok((await idb.getLibraryWork("demo-src", "w-loc")) !== null);
  assert.ok((await idb.getLatestDocumentByUnit("demo-src", "u-loc")) !== null);
  assert.equal((await idb.listThreads()).length, 2);

  // 2. Clear local imports removes local library_works, docs, catalog nodes, and local threads
  await idb.clearLocalImports();
  assert.equal(await idb.getLatestDocumentByUnit("demo-src", "u-loc"), null);
  assert.equal(await idb.getLibraryWork("demo-src", "w-loc"), null);
  const remainingThreads = await idb.listThreads();
  assert.deepEqual(
    remainingThreads.map((t) => t.id),
    ["t-rem"],
  );

  // 3. Re-add a work and verify deleteWork removes library_works + catalog_nodes + documents cleanly, then resetAllLocalData wipes all 9 stores
  await idb.putLibraryWork({
    pluginId: "demo-src",
    workId: "w-del",
    workTitle: "Delete Me",
    workRef: "w-del",
    origin: "remote",
    acquisition: "on-demand",
    topBarNavDepth: 1,
    addedAt: "2026-12-15T00:00:00Z",
  });
  await idb.deleteWork("demo-src", "w-del");
  assert.equal(await idb.getLibraryWork("demo-src", "w-del"), null);
  const deletedCaches: string[] = [];
  const mockCacheStorage = {
    delete: async (name: string) => {
      deletedCaches.push(name);
      return true;
    },
  } as unknown as CacheStorage;
  await idb.resetAllLocalData(mockCacheStorage);
  assert.equal((await idb.listThreads()).length, 0);
  assert.equal((await idb.listLibraryWorks()).length, 0);
  assert.deepEqual(deletedCaches, ["longmorse-workers"]);

  idb.close();
});

test("idb: openLongMorseDB rebuilds incomplete or empty v1 databases automatically", async () => {
  // Case 1: Empty v1 DB (0 object stores)
  const factoryEmpty = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = factoryEmpty.open(IDB_NAME, IDB_VERSION);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
  const recoveredEmpty = await openLongMorseDB(factoryEmpty);
  assert.equal(recoveredEmpty.objectStoreNames.contains("import_staging"), true);
  assert.equal(recoveredEmpty.objectStoreNames.contains("library_works"), true);
  const idbEmpty = new LongMorseIDB(recoveredEmpty);
  assert.equal(await idbEmpty.sweepOrphanedStaging(undefined), 0);
  idbEmpty.close();

  // Case 2: Incomplete v1 DB missing only library_works (pre-Works schema)
  const factoryPartial = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = factoryPartial.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("import_staging", {
        keyPath: ["importId", "unitId"],
      });
    };
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
  const recoveredPartial = await openLongMorseDB(factoryPartial);
  assert.equal(recoveredPartial.objectStoreNames.contains("library_works"), true);
  assert.equal(recoveredPartial.objectStoreNames.contains("synced_settings"), true);
  const idbPartial = new LongMorseIDB(recoveredPartial);
  assert.deepEqual(await idbPartial.listLibraryWorks(), []);
  // Calling resetAllLocalData on a DB missing object stores does not throw.
  const partialDb = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factoryPartial.open("partial_only", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("import_staging", { keyPath: ["importId", "unitId"] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new LongMorseIDB(partialDb).resetAllLocalData(undefined);
  partialDb.close();

  idbPartial.close();
  await deleteLongMorseDB(factoryPartial);
  const recreated = await openLongMorseDB(factoryPartial);
  assert.equal(recreated.objectStoreNames.contains("library_works"), true);
  recreated.close();
});
