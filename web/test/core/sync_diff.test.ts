import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultListeningThread, createDefaultSyncedSettings } from "../../src/core/storage.js";
import {
  planPostAuthSyncBootstrap,
  reconcileFullThreadList,
  resolveThread412Conflict,
  sameReadingPosition,
  threadsSemanticallyEqual,
} from "../../src/core/sync_diff.js";
import {
  assignOfflineCopyName,
  cloneThreadFromActive,
  findReusableThreadForWork,
  groupThreadsByWork,
  isSyncableThread,
  resolveThreadNameForWorkChange,
  resolveThreadWorkGroupKey,
  stripOfflineCopySuffix,
} from "../../src/core/threads.js";
import type {
  LibraryWorkRecord,
  ListeningThread,
  ServerThreadPayload,
  ThreadRecord,
} from "../../src/core/types.js";

function makeThread(overrides: Partial<ListeningThread> = {}): ListeningThread {
  return createDefaultListeningThread({
    id: overrides.id ?? "t1",
    name: overrides.name ?? "Main",
    pluginId: overrides.pluginId ?? "demo-src",
    workId: overrides.workId ?? "w1",
    workTitle: overrides.workTitle ?? "Work One",
    pluginRef: overrides.pluginRef ?? "w1",
    unitId: overrides.unitId ?? "u1",
    tokenIndex: overrides.tokenIndex ?? 0,
    lastUsedAt: overrides.lastUsedAt ?? "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
}

test("threads: naming, cloning, grouping, and sync eligibility", () => {
  assert.equal(stripOfflineCopySuffix("Morning (offline copy)"), "Morning");
  assert.equal(stripOfflineCopySuffix("Morning (offline copy 3)"), "Morning");
  assert.equal(
    assignOfflineCopyName("Morning", ["Morning", "Morning (offline copy)"]),
    "Morning (offline copy 2)",
  );

  const remoteRec: ThreadRecord = {
    id: "t1",
    currentThread: makeThread(),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: "u1",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const localOriginRec: ThreadRecord = { ...remoteRec, origin: "local" };
  const conflictRec: ThreadRecord = { ...remoteRec, conflictOfThreadId: "t0" };

  assert.equal(isSyncableThread(remoteRec), true);
  assert.equal(isSyncableThread(localOriginRec), false);
  assert.equal(isSyncableThread(conflictRec), false);

  const cloned = cloneThreadFromActive(
    "t2",
    "Cloned",
    remoteRec.currentThread,
    "2026-02-01T00:00:00.000Z",
  );
  assert.equal(cloned.id, "t2");
  assert.equal(cloned.name, "Cloned");

  assert.equal(
    resolveThreadNameForWorkChange("Work One", "Work One", "Work Two"),
    "Work Two",
  );
  assert.equal(
    resolveThreadNameForWorkChange("My Bookmark", "Work One", "Work Two"),
    "My Bookmark",
  );

  const recW2: ThreadRecord = {
    id: "t3",
    currentThread: makeThread({
      id: "t3",
      name: "Evening",
      workId: "w2",
      workTitle: "Work Two",
      pluginId: "src-b",
      lastUsedAt: "2026-02-02T00:00:00.000Z",
    }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: "t_orig",
    origin: "remote",
  };

  const grouped = groupThreadsByWork(
    [remoteRec, recW2],
    "w1",
    "",
    { "demo-src": "Archive Source", "src-b": "Local Texts" },
  );
  assert.equal(grouped.currentWork?.workId, "w1");
  assert.equal(grouped.otherWorks.length, 1);
  assert.equal(grouped.conflictsInOtherWorks, 1);

  const filtered = groupThreadsByWork(
    [remoteRec, recW2],
    "w1",
    "local texts",
    { "demo-src": "Archive Source", "src-b": "Local Texts" },
  );
  assert.equal(filtered.currentWork, null);
  assert.equal(filtered.otherWorks.length, 1);

  // Aligned editions sharing canonicalWorkId reuse & group threads together; distinct works stay separate.
  const worksMeta: LibraryWorkRecord[] = [
    {
      pluginId: "demo-src",
      workId: "ed-a",
      workTitle: "Edition Alpha",
      workRef: "ed-a",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "shared-canon",
      editionLabel: "Alpha",
      topBarNavDepth: 2,
      addedAt: "2026-01-01T00:00:00Z",
    },
    {
      pluginId: "other-src",
      workId: "ed-b",
      workTitle: "Edition Beta",
      workRef: "ed-b",
      origin: "remote",
      acquisition: "on-demand",
      canonicalWorkId: "shared-canon",
      editionLabel: "Beta",
      topBarNavDepth: 2,
      addedAt: "2026-01-01T00:00:00Z",
    },
  ];
  assert.equal(resolveThreadWorkGroupKey("demo-src", "ed-a", worksMeta), "canonical:shared-canon");
  assert.equal(resolveThreadWorkGroupKey("src-b", "w2", worksMeta), "w2");

  const recEdA: ThreadRecord = {
    ...remoteRec,
    id: "t-ed-a",
    currentThread: makeThread({
      id: "t-ed-a",
      name: "Edition Alpha",
      pluginId: "demo-src",
      workId: "ed-a",
      workTitle: "Edition Alpha",
      lastUsedAt: "2026-03-01T00:00:00.000Z",
    }),
  };
  const recEdA2: ThreadRecord = {
    ...remoteRec,
    id: "t-ed-a2",
    currentThread: makeThread({
      id: "t-ed-a2",
      name: "Edition Beta",
      pluginId: "other-src",
      workId: "ed-b",
      workTitle: "Edition Beta",
      lastUsedAt: "2026-03-02T00:00:00.000Z",
    }),
  };
  const reusedMostRecent = findReusableThreadForWork(
    [recEdA, recEdA2, recW2],
    "demo-src",
    "ed-a",
    worksMeta,
  );
  assert.equal(reusedMostRecent?.id, "t-ed-a2");
  const reusedActive = findReusableThreadForWork(
    [recEdA, recEdA2],
    "other-src",
    "ed-b",
    worksMeta,
    "t-ed-a",
  );
  assert.equal(reusedActive?.id, "t-ed-a");
  assert.equal(findReusableThreadForWork([recEdA], "src-b", "w99", worksMeta), null);

  const groupedShared = groupThreadsByWork(
    [recEdA, recEdA2, recW2],
    "ed-a",
    "",
    {},
    worksMeta,
    "demo-src",
  );
  assert.equal(groupedShared.currentWork?.threads.length, 2);
  assert.equal(groupedShared.currentWork?.workTitle, "Edition Alpha");
  assert.equal(groupedShared.otherWorks.length, 1);
  assert.equal(groupedShared.conflictsInOtherWorks, 1);
});

test("sync_diff: 412 conflict resolution Cases 0, 1, 2, and 3", () => {
  const base = makeThread({ tokenIndex: 5, wpm: 20 });
  const localRec: ThreadRecord = {
    id: "t1",
    currentThread: { ...base, wpm: 24 },
    lastSyncedRevision: 3,
    lastSyncedSnapshot: base,
    syncedOwnerUserId: "user1",
    conflictOfThreadId: null,
    origin: "remote",
  };

  // Case 0: server deleted (unmodified -> delete_local; modified -> detach_deleted_copy)
  const deletedPayload: ServerThreadPayload = {
    id: "t1",
    revision: 4,
    deleted: true,
    updatedAt: "2026-01-02T00:00:00.000Z",
    payload: base,
  };
  assert.equal(
    resolveThread412Conflict(
      { ...localRec, currentThread: base },
      deletedPayload,
      "user1",
      ["Main"],
      "copy1",
    ).kind,
    "delete_local",
  );
  const resCase0Mod = resolveThread412Conflict(
    localRec,
    deletedPayload,
    "user1",
    ["Main"],
    "copy1",
  );
  assert.equal(resCase0Mod.kind, "detach_deleted_copy");

  // Case 1: Identical (dropped-ACK)
  const identicalServer: ServerThreadPayload = {
    id: "t1",
    revision: 4,
    updatedAt: "2026-01-02T00:00:00.000Z",
    payload: localRec.currentThread,
  };
  assert.equal(
    threadsSemanticallyEqual(localRec.currentThread, identicalServer.payload),
    true,
  );
  assert.equal(
    resolveThread412Conflict(
      localRec,
      identicalServer,
      "user1",
      ["Main"],
      "copy1",
    ).kind,
    "noop_adopt_server",
  );

  // Case 2: Both moved reading position to different targets -> fork offline copy
  const localMovedPos = { ...base, unitId: "u2", tokenIndex: 10 };
  const serverMovedPos = { ...base, unitId: "u3", tokenIndex: 2 };
  assert.equal(sameReadingPosition(localMovedPos, serverMovedPos), false);
  const resCase2 = resolveThread412Conflict(
    { ...localRec, currentThread: localMovedPos },
    {
      id: "t1",
      revision: 5,
      updatedAt: "2026-01-02T00:00:00.000Z",
      payload: serverMovedPos,
    },
    "user1",
    ["Main"],
    "copy2",
  );
  assert.equal(resCase2.kind, "fork_offline_copy");
  if (resCase2.kind === "fork_offline_copy") {
    assert.equal(resCase2.offlineCopy.conflictOfThreadId, "t1");
    assert.equal(resCase2.offlineCopy.currentThread.name, "Main (offline copy)");
  }

  // Case 3: Only one moved position + other changed preference -> merge_and_retry
  const resCase3 = resolveThread412Conflict(
    {
      ...localRec,
      currentThread: {
        ...base,
        wpm: 28,
        tokenIndex: 5,
        pluginSettings: { a: "local", b: "base" },
      },
      lastSyncedSnapshot: { ...base, pluginSettings: { a: "base", b: "base" } },
    },
    {
      id: "t1",
      revision: 5,
      updatedAt: "2026-01-02T00:00:00.000Z",
      payload: {
        ...base,
        tokenIndex: 42,
        pluginSettings: { a: "base", b: "server" },
      },
    },
    "user1",
    ["Main"],
    "copy3",
  );
  assert.equal(resCase3.kind, "merge_and_retry");
  if (resCase3.kind === "merge_and_retry") {
    assert.equal(resCase3.mergedThread.tokenIndex, 42);
    assert.equal(resCase3.mergedThread.wpm, 28);
    assert.equal(resCase3.mergedThread.pluginSettings.a, "local");
    assert.equal(resCase3.mergedThread.pluginSettings.b, "server");
    assert.equal(resCase3.expectedRevision, 5);
  }
});

test("sync_diff: full-list tombstone reconciliation and post-auth bootstrap", () => {
  const base = makeThread({ id: "synced-1", tokenIndex: 3 });
  const foreignRec: ThreadRecord = {
    id: "foreign-1",
    currentThread: makeThread({ id: "foreign-1", name: "UserA" }),
    lastSyncedRevision: 2,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: "user-a",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const sweptUnmodified: ThreadRecord = {
    id: "swept-clean",
    currentThread: base,
    lastSyncedRevision: 2,
    lastSyncedSnapshot: base,
    syncedOwnerUserId: "user-b",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const sweptModified: ThreadRecord = {
    id: "swept-dirty",
    currentThread: { ...base, id: "swept-dirty", tokenIndex: 99 },
    lastSyncedRevision: 2,
    lastSyncedSnapshot: base,
    syncedOwnerUserId: "user-b",
    conflictOfThreadId: null,
    origin: "remote",
  };

  const recon = reconcileFullThreadList(
    [foreignRec, sweptUnmodified, sweptModified],
    [],
    "user-b",
  );
  assert.ok(recon.deletes.includes("foreign-1"));
  assert.ok(recon.deletes.includes("swept-clean"));
  assert.ok(
    recon.upserts.some(
      (u) => u.id === "swept-dirty" && u.conflictOfThreadId === "swept-dirty",
    ),
  );

  // Post-auth bootstrap never leaks origin:"local" or foreign threads
  const localFileThread: ThreadRecord = {
    id: "local-doc-thread",
    currentThread: makeThread({ id: "local-doc-thread", name: "My EPUB" }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: "local",
  };
  const anonRemoteModified: ThreadRecord = {
    id: "anon-remote",
    currentThread: makeThread({ id: "anon-remote", tokenIndex: 12 }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: "remote",
  };

  const plan = planPostAuthSyncBootstrap(
    createDefaultSyncedSettings(),
    true,
    { revision: 0, settings: null },
    [localFileThread, foreignRec, anonRemoteModified],
    [],
    "user-b",
  );
  assert.ok(plan.uploadSettings !== null);
  assert.deepEqual(
    plan.uploadThreads.map((t) => t.id),
    ["anon-remote"],
  );

  // Returning account: adopts server settings, skips untouched default starter thread,
  // and keeps dirty local thread pending 412 conflict check during reconcileFullThreadList
  const starterThread: ThreadRecord = {
    id: "starter-1",
    currentThread: makeThread({ id: "starter-1", tokenIndex: 0 }),
    lastSyncedRevision: 0,
    lastSyncedSnapshot: null,
    syncedOwnerUserId: null,
    conflictOfThreadId: null,
    origin: "remote",
  };
  const dirtySynced: ThreadRecord = {
    id: "dirty-1",
    currentThread: makeThread({ id: "dirty-1", tokenIndex: 19, wpm: 25 }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: base,
    syncedOwnerUserId: "user-b",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const returningServerSettings = createDefaultSyncedSettings();
  returningServerSettings.pitchHz = 750;
  const returningPlan = planPostAuthSyncBootstrap(
    createDefaultSyncedSettings(),
    false,
    { revision: 4, settings: returningServerSettings },
    [starterThread, dirtySynced],
    [
      {
        id: "dirty-1",
        revision: 3,
        updatedAt: "2026-02-01T00:00:00.000Z",
        payload: base,
      },
    ],
    "user-b",
    (r) => r.id === "starter-1",
  );
  assert.equal(returningPlan.uploadSettings, null);
  assert.equal(returningPlan.adoptServerSettings?.settings.pitchHz, 750);
  assert.equal(returningPlan.uploadThreads.length, 0);
  assert.equal(returningPlan.reconcile.upserts.length, 0);

  // Clean server thread upserted on reconcileFullThreadList
  const cleanRecon = reconcileFullThreadList(
    [],
    [
      {
        id: "srv-new",
        revision: 1,
        updatedAt: "2026-02-01T00:00:00.000Z",
        payload: makeThread({ id: "srv-new", name: "From Server" }),
      },
    ],
    "user-b",
  );
  assert.equal(cleanRecon.upserts.length, 1);
  assert.equal(cleanRecon.upserts[0]?.syncedOwnerUserId, "user-b");

  // Dirty local thread at SAME server revision is preserved until flushOutbox pushes it,
  // and pending local deletions are not resurrected from server list.
  const sameRevDirty: ThreadRecord = {
    id: "srv-same-rev",
    currentThread: makeThread({ id: "srv-same-rev", tokenIndex: 12 }),
    lastSyncedRevision: 1,
    lastSyncedSnapshot: makeThread({ id: "srv-same-rev", tokenIndex: 0 }),
    syncedOwnerUserId: "user-b",
    conflictOfThreadId: null,
    origin: "remote",
  };
  const sameRevRecon = reconcileFullThreadList(
    [sameRevDirty],
    [
      {
        id: "srv-same-rev",
        revision: 1,
        updatedAt: "2026-02-01T00:00:00.000Z",
        payload: makeThread({ id: "srv-same-rev", tokenIndex: 0 }),
      },
      {
        id: "srv-deleted-locally",
        revision: 2,
        updatedAt: "2026-02-01T00:00:00.000Z",
        payload: makeThread({ id: "srv-deleted-locally" }),
      },
    ],
    "user-b",
    new Set(["srv-deleted-locally"]),
  );
  assert.equal(sameRevRecon.upserts.length, 0);
});
