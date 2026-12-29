import { assignOfflineCopyName, isSyncableThread } from "./threads.js";
import type {
  ListeningThread,
  ServerThreadPayload,
  SettingScalar,
  SyncedSettings,
  ThreadRecord,
} from "./types.js";

const READING_POSITION_KEYS = [
  "pluginId",
  "pluginRef",
  "unitId",
  "tokenIndex",
] as const;

const THREAD_PREF_SCALAR_KEYS = [
  "name",
  "workId",
  "workTitle",
  "language",
  "wpm",
  "trainingSpaceEnabled",
  "effectiveWpm",
  "additionalWordSpaceMs",
  "exposeWordBeforePlaying",
  "hideText",
  "wordExposeDelayMs",
  "wordExposeLeadMs",
  "autoAdvance",
  "autoAdvanceMaxUnits",
] as const;

export function sameReadingPosition(
  a: ListeningThread,
  b: ListeningThread,
): boolean {
  for (const k of READING_POSITION_KEYS) {
    if (a[k] !== b[k]) {
      return false;
    }
  }
  return true;
}

function pluginSettingsEqual(
  a: Readonly<Record<string, SettingScalar>>,
  b: Readonly<Record<string, SettingScalar>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const k of keysA) {
    if (a[k] !== b[k]) {
      return false;
    }
  }
  return true;
}

export function threadsSemanticallyEqual(
  a: ListeningThread,
  b: ListeningThread,
): boolean {
  if (!sameReadingPosition(a, b)) {
    return false;
  }
  for (const k of THREAD_PREF_SCALAR_KEYS) {
    if (a[k] !== b[k]) {
      return false;
    }
  }
  return pluginSettingsEqual(a.pluginSettings, b.pluginSettings);
}

function mergePreferenceFields(
  local: ListeningThread,
  server: ListeningThread,
  base: ListeningThread | null,
  chosenPositionSource: ListeningThread,
): ListeningThread {
  const merged: ListeningThread = {
    ...chosenPositionSource,
    pluginSettings: {},
  };

  for (const k of THREAD_PREF_SCALAR_KEYS) {
    const localVal = local[k];
    const serverVal = server[k];
    const baseVal = base ? base[k] : undefined;
    let chosen = serverVal;
    if (base === null || localVal !== baseVal) {
      chosen = localVal;
    } else if (serverVal !== baseVal) {
      chosen = serverVal;
    }
    (merged as unknown as Record<string, unknown>)[k] = chosen;
  }

  const allPluginKeys = new Set([
    ...Object.keys(base?.pluginSettings ?? {}),
    ...Object.keys(server.pluginSettings),
    ...Object.keys(local.pluginSettings),
  ]);
  for (const pk of allPluginKeys) {
    const lv = local.pluginSettings[pk];
    const sv = server.pluginSettings[pk];
    const bv = base?.pluginSettings[pk];
    let val: SettingScalar | undefined = sv;
    if (base === null || lv !== bv) {
      val = lv;
    } else if (sv !== bv) {
      val = sv;
    }
    if (val !== undefined) {
      merged.pluginSettings[pk] = val;
    }
  }

  merged.lastUsedAt =
    local.lastUsedAt >= server.lastUsedAt ? local.lastUsedAt : server.lastUsedAt;
  return merged;
}

export type Thread412Resolution =
  | {
      kind: "delete_local";
    }
  | {
      kind: "detach_deleted_copy";
      offlineCopy: ThreadRecord;
    }
  | {
      kind: "noop_adopt_server";
      updatedRecord: ThreadRecord;
    }
  | {
      kind: "fork_offline_copy";
      serverRecord: ThreadRecord;
      offlineCopy: ThreadRecord;
    }
  | {
      kind: "merge_and_retry";
      mergedThread: ListeningThread;
      expectedRevision: number;
    };

/**
 * Resolves an HTTP 412 Precondition Failed conflict on `PUT /api/sync/threads/{id}`
 * by three-way diffing `local` and `server` against `base = lastSyncedSnapshot`.
 */
export function resolveThread412Conflict(
  localRecord: ThreadRecord,
  serverThread: ServerThreadPayload,
  ownerUserId: string,
  existingNames: Iterable<string>,
  newOfflineCopyId: string,
): Thread412Resolution {
  const local = localRecord.currentThread;
  const base = localRecord.lastSyncedSnapshot;

  // Case 0: Server deleted (deleted: true)
  if (serverThread.deleted) {
    if (base && threadsSemanticallyEqual(local, base)) {
      return { kind: "delete_local" };
    }
    const copyName = assignOfflineCopyName(local.name, existingNames);
    return {
      kind: "detach_deleted_copy",
      offlineCopy: {
        id: localRecord.id,
        currentThread: { ...local, name: copyName },
        lastSyncedRevision: 0,
        lastSyncedSnapshot: null,
        syncedOwnerUserId: null,
        conflictOfThreadId: localRecord.id,
        origin: localRecord.origin,
      },
    };
  }

  const server = serverThread.payload;

  // Case 1: Identical (dropped-ACK retry)
  if (threadsSemanticallyEqual(local, server)) {
    return {
      kind: "noop_adopt_server",
      updatedRecord: {
        ...localRecord,
        currentThread: { ...server, id: localRecord.id },
        lastSyncedRevision: serverThread.revision,
        lastSyncedSnapshot: { ...server, id: localRecord.id },
        syncedOwnerUserId: ownerUserId,
      },
    };
  }

  // Case 2: Both moved reading position to different targets -> local-only offline copy
  const localMovedPos = !base || !sameReadingPosition(local, base);
  const serverMovedPos = !base || !sameReadingPosition(server, base);
  const posDiffers = !sameReadingPosition(local, server);

  if (localMovedPos && serverMovedPos && posDiffers) {
    const copyName = assignOfflineCopyName(local.name, existingNames);
    return {
      kind: "fork_offline_copy",
      serverRecord: {
        id: localRecord.id,
        currentThread: { ...server, id: localRecord.id },
        lastSyncedRevision: serverThread.revision,
        lastSyncedSnapshot: { ...server, id: localRecord.id },
        syncedOwnerUserId: ownerUserId,
        conflictOfThreadId: null,
        origin: "remote",
      },
      offlineCopy: {
        id: newOfflineCopyId,
        currentThread: {
          ...local,
          id: newOfflineCopyId,
          name: copyName,
        },
        lastSyncedRevision: 0,
        lastSyncedSnapshot: null,
        syncedOwnerUserId: null,
        conflictOfThreadId: localRecord.id,
        origin: localRecord.origin,
      },
    };
  }

  // Case 3: At most one moved reading position -> merge cleanly & retry PUT
  const chosenPos = localMovedPos ? local : server;
  const merged = mergePreferenceFields(local, server, base, chosenPos);
  return {
    kind: "merge_and_retry",
    mergedThread: merged,
    expectedRevision: serverThread.revision,
  };
}

export interface FullListReconciliation {
  upserts: ThreadRecord[];
  deletes: string[];
}

/**
 * Reconciles `GET /api/sync/threads` against local IndexedDB `threads`:
 * - Foreign-owned (`syncedOwnerUserId !== null && !== currentUserId`) threads are replaced.
 * - Previously synced threads owned by `currentUserId` missing from server are treated as
 *   server-deleted (deleted locally if unmodified, or preserved as local-only offline copies).
 */
export function reconcileFullThreadList(
  localThreads: readonly ThreadRecord[],
  serverThreads: readonly ServerThreadPayload[],
  currentUserId: string,
  pendingDeletedThreadIds?: ReadonlySet<string>,
): FullListReconciliation {
  const upserts: ThreadRecord[] = [];
  const deletes: string[] = [];

  const serverById = new Map<string, ServerThreadPayload>();
  for (const st of serverThreads) {
    serverById.set(st.id, st);
  }

  const localById = new Map<string, ThreadRecord>();
  const existingNames = new Set<string>();
  for (const lt of localThreads) {
    localById.set(lt.id, lt);
    existingNames.add(lt.currentThread.name);
  }

  for (const lt of localThreads) {
    if (
      lt.syncedOwnerUserId !== null &&
      lt.syncedOwnerUserId !== currentUserId
    ) {
      if (!serverById.has(lt.id)) {
        deletes.push(lt.id);
      }
      continue;
    }

    if (
      lt.syncedOwnerUserId === currentUserId &&
      lt.lastSyncedRevision > 0 &&
      !serverById.has(lt.id)
    ) {
      const base = lt.lastSyncedSnapshot;
      if (base && threadsSemanticallyEqual(lt.currentThread, base)) {
        deletes.push(lt.id);
      } else {
        const copyName = assignOfflineCopyName(
          lt.currentThread.name,
          existingNames,
        );
        existingNames.add(copyName);
        upserts.push({
          ...lt,
          currentThread: { ...lt.currentThread, name: copyName },
          lastSyncedRevision: 0,
          lastSyncedSnapshot: null,
          syncedOwnerUserId: null,
          conflictOfThreadId: lt.id,
        });
      }
    }
  }

  for (const st of serverThreads) {
    if (pendingDeletedThreadIds?.has(st.id)) {
      // Skip locally deleted threads awaiting delete_thread outbox flush.
      continue;
    }
    const existing = localById.get(st.id);
    if (
      existing &&
      existing.syncedOwnerUserId === currentUserId &&
      existing.lastSyncedSnapshot &&
      !threadsSemanticallyEqual(existing.currentThread, existing.lastSyncedSnapshot)
    ) {
      // Preserve dirty local thread until sync_outbox PUT runs (normal update or 412 diff).
      continue;
    }
    upserts.push({
      id: st.id,
      currentThread: { ...st.payload, id: st.id },
      lastSyncedRevision: st.revision,
      lastSyncedSnapshot: { ...st.payload, id: st.id },
      syncedOwnerUserId: currentUserId,
      conflictOfThreadId: null,
      origin: "remote",
    });
  }

  return { upserts, deletes };
}

export interface PostAuthBootstrapPlan {
  uploadSettings: SyncedSettings | null;
  adoptServerSettings: { settings: SyncedSettings; revision: number } | null;
  uploadThreads: ThreadRecord[];
  reconcile: FullListReconciliation;
}

/**
 * Plans post-authentication sync bootstrap (shared across local login, future OAuth,
 * and open self-registration):
 * - Brand-new empty account uploads anonymous `synced_settings` and remote-work threads.
 * - Returning account loads server state while keeping locally modified anonymous threads
 *   (skipping untouched starter threads) and never uploading `origin: "local"` or
 *   foreign-owned threads.
 */
export function planPostAuthSyncBootstrap(
  localSettings: SyncedSettings,
  localSettingsModified: boolean,
  serverSettings: { revision: number; settings: SyncedSettings | null },
  localThreads: readonly ThreadRecord[],
  serverThreads: readonly ServerThreadPayload[],
  currentUserId: string,
  isDefaultStarterThread: (t: ThreadRecord) => boolean = () => false,
  pendingDeletedThreadIds?: ReadonlySet<string>,
): PostAuthBootstrapPlan {
  const serverEmpty =
    serverSettings.revision === 0 && serverThreads.length === 0;

  const uploadThreads: ThreadRecord[] = [];
  for (const lt of localThreads) {
    if (!isSyncableThread(lt)) {
      continue;
    }
    if (
      lt.syncedOwnerUserId !== null &&
      lt.syncedOwnerUserId !== currentUserId
    ) {
      continue;
    }
    if (lt.syncedOwnerUserId === null) {
      if (!serverEmpty && isDefaultStarterThread(lt)) {
        continue;
      }
      if (serverEmpty || localSettingsModified || lt.currentThread.tokenIndex > 0) {
        uploadThreads.push(lt);
      }
    }
  }

  let uploadSettings: SyncedSettings | null = null;
  let adoptServerSettings: { settings: SyncedSettings; revision: number } | null =
    null;

  if (serverSettings.revision === 0 || serverSettings.settings === null) {
    if (localSettingsModified || serverEmpty) {
      uploadSettings = localSettings;
    }
  } else {
    adoptServerSettings = {
      settings: serverSettings.settings,
      revision: serverSettings.revision,
    };
  }

  return {
    uploadSettings,
    adoptServerSettings,
    uploadThreads,
    reconcile: reconcileFullThreadList(
      localThreads,
      serverThreads,
      currentUserId,
      pendingDeletedThreadIds,
    ),
  };
}
