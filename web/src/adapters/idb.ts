import {
  IDB_NAME,
  IDB_VERSION,
  MAX_DOCUMENT_JSON_BYTES,
  WORKERS_CACHE_NAME,
} from "../core/constants.js";
import {
  createDefaultDeviceSettings,
  createDefaultSyncedSettings,
} from "../core/storage.js";
import type {
  BootstrapPlugin,
  CachedPluginHelp,
  CatalogNodeRecord,
  ContentOrigin,
  DeviceSettings,
  ImportStagingRecord,
  LibraryWorkRecord,
  LongMorseDocument,
  PluginMetadataRecord,
  SessionMeta,
  StoredDocumentRecord,
  SyncOutboxOp,
  SyncedSettingsRecord,
  ThreadRecord,
} from "../core/types.js";

export const STORE_LIBRARY_WORKS = "library_works";
export const STORE_CATALOG_NODES = "catalog_nodes";
export const STORE_DOCUMENTS = "documents";
export const STORE_IMPORT_STAGING = "import_staging";
export const STORE_PLUGIN_METADATA = "plugin_metadata";
export const STORE_THREADS = "threads";
export const STORE_DEVICE_SETTINGS = "device_settings";
export const STORE_SYNCED_SETTINGS = "synced_settings";
export const STORE_SYNC_OUTBOX = "sync_outbox";

const ALL_OBJECT_STORES = [
  STORE_LIBRARY_WORKS,
  STORE_CATALOG_NODES,
  STORE_DOCUMENTS,
  STORE_IMPORT_STAGING,
  STORE_PLUGIN_METADATA,
  STORE_THREADS,
  STORE_DEVICE_SETTINGS,
  STORE_SYNCED_SETTINGS,
  STORE_SYNC_OUTBOX,
] as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function gzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const buf = raw.buffer.slice(
    raw.byteOffset,
    raw.byteOffset + raw.byteLength,
  ) as ArrayBuffer;
  void writer.write(new Uint8Array(buf));
  void writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

export async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const buf = compressed.buffer.slice(
    compressed.byteOffset,
    compressed.byteOffset + compressed.byteLength,
  ) as ArrayBuffer;
  void writer.write(new Uint8Array(buf));
  void writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

export async function gzipDocument(doc: LongMorseDocument): Promise<Uint8Array> {
  const jsonText = JSON.stringify(doc);
  const raw = encoder.encode(jsonText);
  if (raw.byteLength > MAX_DOCUMENT_JSON_BYTES) {
    throw new Error(
      `Document ${doc.unitId} exceeds 1 MB limit (${raw.byteLength} bytes).`,
    );
  }
  return gzipBytes(raw);
}

export async function gunzipDocument(
  compressed: Uint8Array,
): Promise<LongMorseDocument> {
  const raw = await gunzipBytes(compressed);
  return JSON.parse(decoder.decode(raw)) as LongMorseDocument;
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request error"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction error"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openOnce(idbFactory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idbFactory.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const upgradeTx = req.transaction;
      const oldVersion = event.oldVersion;
      if (!db.objectStoreNames.contains(STORE_LIBRARY_WORKS)) {
        const s = db.createObjectStore(STORE_LIBRARY_WORKS, {
          keyPath: ["pluginId", "workId"],
        });
        s.createIndex("by_canonical", "canonicalWorkId", { unique: false });
        s.createIndex("by_origin", "origin", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CATALOG_NODES)) {
        const s = db.createObjectStore(STORE_CATALOG_NODES, {
          keyPath: ["pluginId", "workId", "outlineSettingsKey", "nodeId"],
        });
        s.createIndex("by_work", ["pluginId", "workId"], { unique: false });
        s.createIndex(
          "by_work_variant",
          ["pluginId", "workId", "outlineSettingsKey"],
          { unique: false },
        );
        s.createIndex("by_origin", "origin", { unique: false });
      } else if (oldVersion < 2 && upgradeTx) {
        const oldStore = upgradeTx.objectStore(STORE_CATALOG_NODES);
        const getReq = oldStore.getAll();
        getReq.onsuccess = () => {
          const rows = (getReq.result ?? []) as CatalogNodeRecord[];
          db.deleteObjectStore(STORE_CATALOG_NODES);
          const s = db.createObjectStore(STORE_CATALOG_NODES, {
            keyPath: ["pluginId", "workId", "outlineSettingsKey", "nodeId"],
          });
          s.createIndex("by_work", ["pluginId", "workId"], { unique: false });
          s.createIndex(
            "by_work_variant",
            ["pluginId", "workId", "outlineSettingsKey"],
            { unique: false },
          );
          s.createIndex("by_origin", "origin", { unique: false });
          for (const row of rows) {
            s.put({
              ...row,
              outlineSettingsKey: row.outlineSettingsKey ?? "",
            });
          }
        };
      }
      if (!db.objectStoreNames.contains(STORE_DOCUMENTS)) {
        const s = db.createObjectStore(STORE_DOCUMENTS, {
          keyPath: ["pluginId", "parserVersion", "unitId"],
        });
        s.createIndex("by_work", ["pluginId", "workId"], { unique: false });
        s.createIndex("by_origin", "origin", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_IMPORT_STAGING)) {
        const s = db.createObjectStore(STORE_IMPORT_STAGING, {
          keyPath: ["importId", "unitId"],
        });
        s.createIndex("by_import", "importId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PLUGIN_METADATA)) {
        db.createObjectStore(STORE_PLUGIN_METADATA, { keyPath: "pluginId" });
      }
      if (!db.objectStoreNames.contains(STORE_THREADS)) {
        const s = db.createObjectStore(STORE_THREADS, { keyPath: "id" });
        s.createIndex("by_work", ["pluginId", "workId"], { unique: false });
        s.createIndex("by_owner", "syncedOwnerUserId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_DEVICE_SETTINGS)) {
        db.createObjectStore(STORE_DEVICE_SETTINGS, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORE_SYNCED_SETTINGS)) {
        db.createObjectStore(STORE_SYNCED_SETTINGS, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORE_SYNC_OUTBOX)) {
        const s = db.createObjectStore(STORE_SYNC_OUTBOX, { keyPath: "opKey" });
        s.createIndex("by_queued", "queuedAt", { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

function deleteDatabase(idbFactory: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = idbFactory.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () =>
      reject(req.error ?? new Error("Failed to delete IndexedDB database"));
    req.onblocked = () =>
      reject(new Error("IndexedDB delete blocked by another open connection"));
  });
}

export async function deleteLongMorseDB(
  idbFactory: IDBFactory = globalThis.indexedDB,
): Promise<void> {
  await deleteDatabase(idbFactory, IDB_NAME);
}

export async function openLongMorseDB(
  idbFactory: IDBFactory = globalThis.indexedDB,
): Promise<IDBDatabase> {
  const db = await openOnce(idbFactory);
  const missingStore = ALL_OBJECT_STORES.some(
    (name) => !db.objectStoreNames.contains(name),
  );
  if (!missingStore) {
    return db;
  }
  db.close();
  await deleteDatabase(idbFactory, IDB_NAME);
  return openOnce(idbFactory);
}

interface StoredThreadRow extends ThreadRecord {
  pluginId: string;
  workId: string;
}

function toStoredThreadRow(rec: ThreadRecord): StoredThreadRow {
  return {
    ...rec,
    pluginId: rec.currentThread.pluginId,
    workId: rec.currentThread.workId,
  };
}

function fromStoredThreadRow(row: StoredThreadRow): ThreadRecord {
  return {
    id: row.id,
    currentThread: row.currentThread,
    lastSyncedRevision: row.lastSyncedRevision,
    lastSyncedSnapshot: row.lastSyncedSnapshot,
    syncedOwnerUserId: row.syncedOwnerUserId,
    conflictOfThreadId: row.conflictOfThreadId,
    origin: row.origin,
  };
}

export class LongMorseIDB {
  constructor(private readonly db: IDBDatabase) {}

  close(): void {
    this.db.close();
  }

  async stageDocument(
    importId: string,
    doc: LongMorseDocument,
    workId: string,
    origin: ContentOrigin,
    nowMs = Date.now(),
  ): Promise<void> {
    const compressedGzip = await gzipDocument(doc);
    const row: ImportStagingRecord = {
      importId,
      unitId: doc.unitId,
      pluginId: doc.pluginId,
      parserVersion: doc.parserVersion,
      workId,
      origin,
      compressedGzip,
      createdAtMs: nowMs,
    };
    const tx = this.db.transaction([STORE_IMPORT_STAGING], "readwrite");
    tx.objectStore(STORE_IMPORT_STAGING).put(row);
    await txDone(tx);
  }

  async rollbackImportStaging(importId: string): Promise<number> {
    const tx = this.db.transaction([STORE_IMPORT_STAGING], "readwrite");
    const store = tx.objectStore(STORE_IMPORT_STAGING);
    const idx = store.index("by_import");
    const keys = await reqPromise(idx.getAllKeys(IDBKeyRange.only(importId)));
    for (const k of keys) {
      store.delete(k);
    }
    await txDone(tx);
    return keys.length;
  }

  async promoteImportStaging(
    importId: string,
    catalogNodes: readonly CatalogNodeRecord[],
    libraryWork?: LibraryWorkRecord,
  ): Promise<number> {
    const stores = libraryWork
      ? [
          STORE_IMPORT_STAGING,
          STORE_DOCUMENTS,
          STORE_CATALOG_NODES,
          STORE_LIBRARY_WORKS,
        ]
      : [STORE_IMPORT_STAGING, STORE_DOCUMENTS, STORE_CATALOG_NODES];
    const tx = this.db.transaction(stores, "readwrite");
    const stagingStore = tx.objectStore(STORE_IMPORT_STAGING);
    const docStore = tx.objectStore(STORE_DOCUMENTS);
    const catStore = tx.objectStore(STORE_CATALOG_NODES);

    const rows = (await reqPromise(
      stagingStore.index("by_import").getAll(IDBKeyRange.only(importId)),
    )) as ImportStagingRecord[];

    for (const row of rows) {
      const committed: StoredDocumentRecord = {
        pluginId: row.pluginId,
        parserVersion: row.parserVersion,
        unitId: row.unitId,
        workId: row.workId,
        origin: row.origin,
        ready: true,
        compressedGzip: new Uint8Array(row.compressedGzip),
      };
      docStore.put(committed);
      stagingStore.delete([row.importId, row.unitId]);
    }
    for (const node of catalogNodes) {
      catStore.put({
        ...node,
        outlineSettingsKey: node.outlineSettingsKey ?? "",
      });
    }
    if (libraryWork) {
      tx.objectStore(STORE_LIBRARY_WORKS).put(libraryWork);
    }
    await txDone(tx);
    return rows.length;
  }

  async listLibraryWorks(): Promise<LibraryWorkRecord[]> {
    const tx = this.db.transaction([STORE_LIBRARY_WORKS], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_LIBRARY_WORKS).getAll(),
    )) as LibraryWorkRecord[];
    await txDone(tx);
    return rows;
  }

  async getLibraryWork(
    pluginId: string,
    workId: string,
  ): Promise<LibraryWorkRecord | null> {
    const tx = this.db.transaction([STORE_LIBRARY_WORKS], "readonly");
    const row = (await reqPromise(
      tx.objectStore(STORE_LIBRARY_WORKS).get([pluginId, workId]),
    )) as LibraryWorkRecord | undefined;
    await txDone(tx);
    return row ?? null;
  }

  async putLibraryWork(work: LibraryWorkRecord): Promise<void> {
    const tx = this.db.transaction([STORE_LIBRARY_WORKS], "readwrite");
    tx.objectStore(STORE_LIBRARY_WORKS).put(work);
    await txDone(tx);
  }

  async putWorkOutline(
    work: LibraryWorkRecord,
    catalogNodes: readonly CatalogNodeRecord[],
    outlineSettingsKey = "",
  ): Promise<void> {
    const tx = this.db.transaction(
      [STORE_LIBRARY_WORKS, STORE_CATALOG_NODES],
      "readwrite",
    );
    const catStore = tx.objectStore(STORE_CATALOG_NODES);
    const existingKeys = await reqPromise(
      catStore
        .index("by_work_variant")
        .getAllKeys(
          IDBKeyRange.only([work.pluginId, work.workId, outlineSettingsKey]),
        ),
    );
    for (const k of existingKeys) {
      catStore.delete(k);
    }
    for (const node of catalogNodes) {
      catStore.put({
        ...node,
        outlineSettingsKey,
      });
    }
    tx.objectStore(STORE_LIBRARY_WORKS).put(work);
    await txDone(tx);
  }

  async pruneUnusedOutlineVariants(
    pluginId: string,
    workId: string,
    keepKeys: ReadonlySet<string>,
  ): Promise<number> {
    const tx = this.db.transaction([STORE_CATALOG_NODES], "readwrite");
    const catStore = tx.objectStore(STORE_CATALOG_NODES);
    const rows = (await reqPromise(
      catStore.index("by_work").getAll(IDBKeyRange.only([pluginId, workId])),
    )) as CatalogNodeRecord[];
    let deleted = 0;
    for (const row of rows) {
      const variant = row.outlineSettingsKey ?? "";
      if (!keepKeys.has(variant)) {
        catStore.delete([row.pluginId, row.workId, variant, row.nodeId]);
        deleted++;
      }
    }
    await txDone(tx);
    return deleted;
  }

  async sweepOrphanedStaging(
    locksApi: LockManager | undefined = typeof navigator !== "undefined"
      ? navigator.locks
      : undefined,
  ): Promise<number> {
    const readTx = this.db.transaction([STORE_IMPORT_STAGING], "readonly");
    const rows = (await reqPromise(
      readTx.objectStore(STORE_IMPORT_STAGING).getAll(),
    )) as ImportStagingRecord[];
    await txDone(readTx);

    const importIds = new Set<string>();
    for (const r of rows) {
      importIds.add(r.importId);
    }

    let removed = 0;
    for (const importId of importIds) {
      if (locksApi) {
        const deleted = await locksApi.request(
          `longmorse:import:${importId}`,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              return 0;
            }
            return this.rollbackImportStaging(importId);
          },
        );
        removed += deleted;
      } else {
        removed += await this.rollbackImportStaging(importId);
      }
    }
    return removed;
  }

  async getDocument(
    pluginId: string,
    parserVersion: number,
    unitId: string,
  ): Promise<LongMorseDocument | null> {
    const tx = this.db.transaction([STORE_DOCUMENTS], "readonly");
    const rec = (await reqPromise(
      tx
        .objectStore(STORE_DOCUMENTS)
        .get([pluginId, parserVersion, unitId]),
    )) as StoredDocumentRecord | undefined;
    await txDone(tx);
    if (!rec || !rec.ready) {
      return null;
    }
    return gunzipDocument(new Uint8Array(rec.compressedGzip));
  }

  async getLatestDocumentByUnit(
    pluginId: string,
    unitId: string,
  ): Promise<LongMorseDocument | null> {
    const tx = this.db.transaction([STORE_DOCUMENTS], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_DOCUMENTS).getAll(),
    )) as StoredDocumentRecord[];
    await txDone(tx);
    let best: StoredDocumentRecord | null = null;
    for (const row of rows) {
      if (
        row.ready &&
        row.pluginId === pluginId &&
        row.unitId === unitId &&
        (!best || row.parserVersion > best.parserVersion)
      ) {
        best = row;
      }
    }
    if (!best) {
      return null;
    }
    return gunzipDocument(new Uint8Array(best.compressedGzip));
  }

  async listAllDocumentsMeta(): Promise<
    Array<Omit<StoredDocumentRecord, "compressedGzip">>
  > {
    const tx = this.db.transaction([STORE_DOCUMENTS], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_DOCUMENTS).getAll(),
    )) as StoredDocumentRecord[];
    await txDone(tx);
    return rows.map(({ compressedGzip: _gz, ...rest }) => rest);
  }

  async listCatalogNodes(): Promise<CatalogNodeRecord[]> {
    const tx = this.db.transaction([STORE_CATALOG_NODES], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_CATALOG_NODES).getAll(),
    )) as CatalogNodeRecord[];
    await txDone(tx);
    rows.sort((a, b) => a.orderIndex - b.orderIndex);
    return rows;
  }

  async listCatalogNodesByWork(
    pluginId: string,
    workId: string,
  ): Promise<CatalogNodeRecord[]> {
    const tx = this.db.transaction([STORE_CATALOG_NODES], "readonly");
    const rows = (await reqPromise(
      tx
        .objectStore(STORE_CATALOG_NODES)
        .index("by_work")
        .getAll(IDBKeyRange.only([pluginId, workId])),
    )) as CatalogNodeRecord[];
    await txDone(tx);
    rows.sort((a, b) => a.orderIndex - b.orderIndex);
    return rows;
  }

  async deleteWork(pluginId: string, workId: string): Promise<void> {
    const tx = this.db.transaction(
      [STORE_LIBRARY_WORKS, STORE_DOCUMENTS, STORE_CATALOG_NODES, STORE_THREADS],
      "readwrite",
    );
    const libStore = tx.objectStore(STORE_LIBRARY_WORKS);
    const docStore = tx.objectStore(STORE_DOCUMENTS);
    const catStore = tx.objectStore(STORE_CATALOG_NODES);
    const threadStore = tx.objectStore(STORE_THREADS);

    libStore.delete([pluginId, workId]);
    const docKeys = await reqPromise(
      docStore.index("by_work").getAllKeys(IDBKeyRange.only([pluginId, workId])),
    );
    for (const k of docKeys) {
      docStore.delete(k);
    }
    const catKeys = await reqPromise(
      catStore.index("by_work").getAllKeys(IDBKeyRange.only([pluginId, workId])),
    );
    for (const k of catKeys) {
      catStore.delete(k);
    }
    const threadRows = (await reqPromise(
      threadStore.getAll(),
    )) as StoredThreadRow[];
    for (const tr of threadRows) {
      if (
        tr.origin === "local" &&
        tr.currentThread.pluginId === pluginId &&
        tr.currentThread.workId === workId
      ) {
        threadStore.delete(tr.id);
      }
    }
    await txDone(tx);
  }

  async listPluginMetadata(): Promise<PluginMetadataRecord[]> {
    const tx = this.db.transaction([STORE_PLUGIN_METADATA], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_PLUGIN_METADATA).getAll(),
    )) as PluginMetadataRecord[];
    await txDone(tx);
    return rows;
  }

  async mergePluginMetadata(
    allowedPlugins: readonly BootstrapPlugin[],
  ): Promise<PluginMetadataRecord[]> {
    const existing = await this.listPluginMetadata();
    const existingById = new Map<string, PluginMetadataRecord>();
    for (const e of existing) {
      existingById.set(e.pluginId, e);
    }

    const tx = this.db.transaction([STORE_PLUGIN_METADATA], "readwrite");
    const store = tx.objectStore(STORE_PLUGIN_METADATA);
    store.clear();

    const merged: PluginMetadataRecord[] = [];
    for (const bp of allowedPlugins) {
      const prev = existingById.get(bp.id);
      const rec: PluginMetadataRecord =
        bp.status === "ready"
          ? {
              pluginId: bp.id,
              displayName: bp.displayName,
              ...(bp.version ? { version: bp.version } : {}),
              ...(bp.outlineSchemaVersion !== undefined
                ? { outlineSchemaVersion: bp.outlineSchemaVersion }
                : {}),
              status: bp.status,
              capabilities: bp.capabilities,
              settingsSchema: bp.settingsSchema,
              clientPlugin: bp.clientPlugin,
              ...(prev?.helpByLocale ? { helpByLocale: prev.helpByLocale } : {}),
            }
          : {
              pluginId: bp.id,
              displayName: prev?.displayName ?? bp.displayName,
              ...(bp.version || prev?.version
                ? { version: bp.version ?? prev?.version }
                : {}),
              ...(bp.outlineSchemaVersion !== undefined ||
              prev?.outlineSchemaVersion !== undefined
                ? {
                    outlineSchemaVersion:
                      bp.outlineSchemaVersion ?? prev?.outlineSchemaVersion,
                  }
                : {}),
              status: bp.status,
              capabilities: bp.capabilities ?? prev?.capabilities,
              settingsSchema: bp.settingsSchema ?? prev?.settingsSchema,
              clientPlugin: bp.clientPlugin ?? prev?.clientPlugin,
              ...(prev?.helpByLocale ? { helpByLocale: prev.helpByLocale } : {}),
            };
      store.put(rec);
      merged.push(rec);
    }
    await txDone(tx);
    return merged;
  }

  async savePluginHelp(
    pluginId: string,
    locale: string,
    entry: CachedPluginHelp,
  ): Promise<void> {
    const tx = this.db.transaction([STORE_PLUGIN_METADATA], "readwrite");
    const store = tx.objectStore(STORE_PLUGIN_METADATA);
    const existing = (await reqPromise(store.get(pluginId))) as
      | PluginMetadataRecord
      | undefined;
    if (existing) {
      store.put({
        ...existing,
        helpByLocale: {
          ...(existing.helpByLocale ?? {}),
          [locale]: entry,
        },
      });
    }
    await txDone(tx);
  }

  async invalidatePluginHelpVersions(): Promise<void> {
    const tx = this.db.transaction([STORE_PLUGIN_METADATA], "readwrite");
    const store = tx.objectStore(STORE_PLUGIN_METADATA);
    const rows = (await reqPromise(store.getAll())) as PluginMetadataRecord[];
    for (const row of rows) {
      if (!row.helpByLocale) continue;
      const nextByLocale: Record<string, CachedPluginHelp> = {};
      for (const [locale, entry] of Object.entries(row.helpByLocale)) {
        nextByLocale[locale] = { ...entry, pluginVersion: "\u0000reload" };
      }
      store.put({
        ...row,
        helpByLocale: nextByLocale,
      });
    }
    await txDone(tx);
  }

  async getDeviceSettings(
    userAgent = "",
    navigatorLanguage = "",
  ): Promise<DeviceSettings> {
    const tx = this.db.transaction([STORE_DEVICE_SETTINGS], "readonly");
    const row = (await reqPromise(
      tx.objectStore(STORE_DEVICE_SETTINGS).get("current"),
    )) as ({ key: string } & Partial<DeviceSettings>) | undefined;
    await txDone(tx);
    const defaults = createDefaultDeviceSettings(userAgent, navigatorLanguage);
    if (!row) {
      return defaults;
    }
    const { key: _k, ...settings } = row;
    return {
      ...defaults,
      ...settings,
      defaultThreadPrefs: {
        ...defaults.defaultThreadPrefs,
        ...(settings.defaultThreadPrefs ?? {}),
      },
    };
  }

  async saveDeviceSettings(settings: DeviceSettings): Promise<void> {
    const tx = this.db.transaction([STORE_DEVICE_SETTINGS], "readwrite");
    tx.objectStore(STORE_DEVICE_SETTINGS).put({ key: "current", ...settings });
    await txDone(tx);
  }

  async getSessionMeta(): Promise<SessionMeta> {
    const tx = this.db.transaction([STORE_DEVICE_SETTINGS], "readonly");
    const row = (await reqPromise(
      tx.objectStore(STORE_DEVICE_SETTINGS).get("sessionMeta"),
    )) as ({ key: string } & SessionMeta) | undefined;
    await txDone(tx);
    if (!row) {
      return { lastSignedInUser: null };
    }
    return {
      lastSignedInUser: row.lastSignedInUser,
      ...(row.maxActiveThreads !== undefined
        ? { maxActiveThreads: row.maxActiveThreads }
        : {}),
    };
  }

  async saveSessionMeta(meta: SessionMeta): Promise<void> {
    const tx = this.db.transaction([STORE_DEVICE_SETTINGS], "readwrite");
    tx.objectStore(STORE_DEVICE_SETTINGS).put({
      key: "sessionMeta",
      lastSignedInUser: meta.lastSignedInUser,
      ...(meta.maxActiveThreads !== undefined
        ? { maxActiveThreads: meta.maxActiveThreads }
        : {}),
    });
    await txDone(tx);
  }

  async getSyncedSettingsRecord(): Promise<SyncedSettingsRecord> {
    const tx = this.db.transaction([STORE_SYNCED_SETTINGS], "readonly");
    const row = (await reqPromise(
      tx.objectStore(STORE_SYNCED_SETTINGS).get("current"),
    )) as SyncedSettingsRecord | undefined;
    await txDone(tx);
    if (!row) {
      return {
        key: "current",
        settings: createDefaultSyncedSettings(),
        lastSyncedRevision: 0,
        dirty: false,
      };
    }
    return row;
  }

  async saveSyncedSettingsRecord(rec: SyncedSettingsRecord): Promise<void> {
    const tx = this.db.transaction([STORE_SYNCED_SETTINGS], "readwrite");
    tx.objectStore(STORE_SYNCED_SETTINGS).put({ ...rec, key: "current" });
    await txDone(tx);
  }

  async listThreads(): Promise<ThreadRecord[]> {
    const tx = this.db.transaction([STORE_THREADS], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_THREADS).getAll(),
    )) as StoredThreadRow[];
    await txDone(tx);
    return rows.map(fromStoredThreadRow);
  }

  async getThread(id: string): Promise<ThreadRecord | null> {
    const tx = this.db.transaction([STORE_THREADS], "readonly");
    const row = (await reqPromise(
      tx.objectStore(STORE_THREADS).get(id),
    )) as StoredThreadRow | undefined;
    await txDone(tx);
    return row ? fromStoredThreadRow(row) : null;
  }

  async saveThread(record: ThreadRecord): Promise<void> {
    const tx = this.db.transaction([STORE_THREADS], "readwrite");
    tx.objectStore(STORE_THREADS).put(toStoredThreadRow(record));
    await txDone(tx);
  }

  async applyThreadBatch(
    upserts: readonly ThreadRecord[],
    deleteIds: readonly string[],
  ): Promise<void> {
    const tx = this.db.transaction([STORE_THREADS], "readwrite");
    const s = tx.objectStore(STORE_THREADS);
    for (const u of upserts) {
      s.put(toStoredThreadRow(u));
    }
    for (const id of deleteIds) {
      s.delete(id);
    }
    await txDone(tx);
  }

  async deleteThread(id: string): Promise<void> {
    const tx = this.db.transaction([STORE_THREADS], "readwrite");
    tx.objectStore(STORE_THREADS).delete(id);
    await txDone(tx);
  }

  async enqueueSyncOp(op: SyncOutboxOp): Promise<void> {
    const tx = this.db.transaction([STORE_SYNC_OUTBOX], "readwrite");
    tx.objectStore(STORE_SYNC_OUTBOX).put(op);
    await txDone(tx);
  }

  async listSyncOutbox(): Promise<SyncOutboxOp[]> {
    const tx = this.db.transaction([STORE_SYNC_OUTBOX], "readonly");
    const rows = (await reqPromise(
      tx.objectStore(STORE_SYNC_OUTBOX).index("by_queued").getAll(),
    )) as SyncOutboxOp[];
    await txDone(tx);
    return rows;
  }

  async removeSyncOp(opKey: string): Promise<void> {
    const tx = this.db.transaction([STORE_SYNC_OUTBOX], "readwrite");
    tx.objectStore(STORE_SYNC_OUTBOX).delete(opKey);
    await txDone(tx);
  }

  async clearSyncOutbox(): Promise<void> {
    const tx = this.db.transaction([STORE_SYNC_OUTBOX], "readwrite");
    tx.objectStore(STORE_SYNC_OUTBOX).clear();
    await txDone(tx);
  }

  /**
   * System Clear-Data Action 1: Delete remote library_works, documents, catalog_nodes,
   * and remote import_staging; preserve threads, local imports, and settings.
   */
  async clearRemoteContent(): Promise<void> {
    const tx = this.db.transaction(
      [
        STORE_LIBRARY_WORKS,
        STORE_DOCUMENTS,
        STORE_CATALOG_NODES,
        STORE_IMPORT_STAGING,
      ],
      "readwrite",
    );
    const libStore = tx.objectStore(STORE_LIBRARY_WORKS);
    const docStore = tx.objectStore(STORE_DOCUMENTS);
    const catStore = tx.objectStore(STORE_CATALOG_NODES);
    const stageStore = tx.objectStore(STORE_IMPORT_STAGING);

    const libKeys = await reqPromise(
      libStore.index("by_origin").getAllKeys(IDBKeyRange.only("remote")),
    );
    for (const k of libKeys) {
      libStore.delete(k);
    }
    const docKeys = await reqPromise(
      docStore.index("by_origin").getAllKeys(IDBKeyRange.only("remote")),
    );
    for (const k of docKeys) {
      docStore.delete(k);
    }
    const catKeys = await reqPromise(
      catStore.index("by_origin").getAllKeys(IDBKeyRange.only("remote")),
    );
    for (const k of catKeys) {
      catStore.delete(k);
    }
    const stageRows = (await reqPromise(
      stageStore.getAll(),
    )) as ImportStagingRecord[];
    for (const r of stageRows) {
      if (r.origin === "remote") {
        stageStore.delete([r.importId, r.unitId]);
      }
    }
    await txDone(tx);
  }

  /**
   * System Clear-Data Action 2: Delete local library_works, documents, catalog_nodes,
   * local import_staging, and threads referencing local-origin works.
   */
  async clearLocalImports(): Promise<void> {
    const tx = this.db.transaction(
      [
        STORE_LIBRARY_WORKS,
        STORE_DOCUMENTS,
        STORE_CATALOG_NODES,
        STORE_IMPORT_STAGING,
        STORE_THREADS,
      ],
      "readwrite",
    );
    const libStore = tx.objectStore(STORE_LIBRARY_WORKS);
    const docStore = tx.objectStore(STORE_DOCUMENTS);
    const catStore = tx.objectStore(STORE_CATALOG_NODES);
    const stageStore = tx.objectStore(STORE_IMPORT_STAGING);
    const threadStore = tx.objectStore(STORE_THREADS);

    const libKeys = await reqPromise(
      libStore.index("by_origin").getAllKeys(IDBKeyRange.only("local")),
    );
    for (const k of libKeys) {
      libStore.delete(k);
    }
    const docKeys = await reqPromise(
      docStore.index("by_origin").getAllKeys(IDBKeyRange.only("local")),
    );
    for (const k of docKeys) {
      docStore.delete(k);
    }
    const catKeys = await reqPromise(
      catStore.index("by_origin").getAllKeys(IDBKeyRange.only("local")),
    );
    for (const k of catKeys) {
      catStore.delete(k);
    }
    const stageRows = (await reqPromise(
      stageStore.getAll(),
    )) as ImportStagingRecord[];
    for (const r of stageRows) {
      if (r.origin === "local") {
        stageStore.delete([r.importId, r.unitId]);
      }
    }
    const threadRows = (await reqPromise(
      threadStore.getAll(),
    )) as StoredThreadRow[];
    for (const tr of threadRows) {
      if (tr.origin === "local") {
        threadStore.delete(tr.id);
      }
    }
    await txDone(tx);
  }

  /**
   * System Clear-Data Action 3: Wipe all 9 IndexedDB stores + `longmorse-workers` Cache API.
   */
  async resetAllLocalData(
    cacheStorage: CacheStorage | undefined = typeof caches !== "undefined"
      ? caches
      : undefined,
  ): Promise<void> {
    const stores = [
      STORE_LIBRARY_WORKS,
      STORE_CATALOG_NODES,
      STORE_DOCUMENTS,
      STORE_IMPORT_STAGING,
      STORE_PLUGIN_METADATA,
      STORE_THREADS,
      STORE_DEVICE_SETTINGS,
      STORE_SYNCED_SETTINGS,
      STORE_SYNC_OUTBOX,
    ].filter((name) => this.db.objectStoreNames.contains(name));
    if (stores.length > 0) {
      const tx = this.db.transaction(stores, "readwrite");
      for (const name of stores) {
        tx.objectStore(name).clear();
      }
      await txDone(tx);
    }

    if (cacheStorage) {
      await cacheStorage.delete(WORKERS_CACHE_NAME);
    }
  }
}
