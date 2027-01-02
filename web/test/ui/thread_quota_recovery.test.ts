import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { parseHTML } from "linkedom";
import {
  HttpStatusError,
  LongMorseHttpClient,
} from "../../src/adapters/http_client.js";
import { LongMorseIDB, openLongMorseDB } from "../../src/adapters/idb.js";
import {
  createDefaultDeviceSettings,
  createDefaultListeningThread,
  createDefaultSyncedSettings,
} from "../../src/core/storage.js";
import type { ListeningThread, ThreadRecord } from "../../src/core/types.js";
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

function makeThread(
  id: string,
  lastSyncedRevision = 0,
  syncedOwnerUserId: string | null = null,
): ThreadRecord {
  return {
    id,
    currentThread: createDefaultListeningThread({
      id,
      name: `Thread ${id}`,
      pluginId: "demo",
      workId: "w1",
      workTitle: "Work 1",
      pluginRef: "u1",
      unitId: "u1",
      tokenIndex: 0,
    }),
    lastSyncedRevision,
    lastSyncedSnapshot: null,
    syncedOwnerUserId,
    conflictOfThreadId: null,
    origin: "remote",
  };
}

test("Issue #60: flushOutbox continues past 422 quota, persists error, keeps banner, and retries after delete", async () => {
  globalThis.indexedDB = new IDBFactory();
  const db = await openLongMorseDB();
  const idb = new LongMorseIDB(db);
  const doc = loadAppDom();

  const existing = makeThread("t-existing", 1, "u-1");
  const blocked = makeThread("t-blocked", 0, null);
  await idb.saveDeviceSettings({
    ...createDefaultDeviceSettings(),
    activeThreadId: "t-existing",
  });
  await idb.saveSyncedSettingsRecord({
    key: "current",
    settings: createDefaultSyncedSettings(),
    lastSyncedRevision: 1,
    dirty: false,
  });
  await idb.saveSessionMeta({
    lastSignedInUser: { userId: "u-1", username: "alice", role: "user" },
  });
  await idb.saveThread(existing);
  await idb.saveThread(blocked);
  await idb.enqueueSyncOp({
    opKey: "thread:t-blocked",
    kind: "put_thread",
    threadId: "t-blocked",
    queuedAt: 1,
    expectedRevision: 0,
    payload: blocked.currentThread,
  });
  await idb.enqueueSyncOp({
    opKey: "settings",
    kind: "put_settings",
    queuedAt: 2,
    payload: createDefaultSyncedSettings(),
  });
  await idb.enqueueSyncOp({
    opKey: "thread:t-existing",
    kind: "delete_thread",
    threadId: "t-existing",
    queuedAt: 3,
    expectedRevision: 1,
  });

  let putBlockedAttempts = 0;
  let settingsFlushed = false;
  let deletedExisting = false;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";

    if (url.endsWith("/api/me/bootstrap")) {
      return new Response(
        JSON.stringify({
          authenticated: true,
          principal: { userId: "u-1", username: "alice", role: "user" },
          allowedPlugins: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/settings") && method === "GET") {
      return new Response(
        JSON.stringify({ revision: 1, settings: createDefaultSyncedSettings() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/settings") && method === "PUT") {
      settingsFlushed = true;
      return new Response(
        JSON.stringify({ revision: 2, settings: createDefaultSyncedSettings() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/threads") && method === "GET") {
      return new Response(
        JSON.stringify({
          threads: deletedExisting
            ? []
            : [
                {
                  id: "t-existing",
                  revision: 1,
                  updatedAt: new Date().toISOString(),
                  payload: existing.currentThread,
                },
              ],
          maxActiveThreads: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/threads/t-blocked") && method === "PUT") {
      putBlockedAttempts += 1;
      if (!deletedExisting) {
        return new Response(
          JSON.stringify({
            error: {
              code: "thread_quota_exceeded",
              message: "active listening thread limit reached",
            },
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        payload: ListeningThread;
      };
      return new Response(
        JSON.stringify({
          id: "t-blocked",
          revision: 1,
          updatedAt: new Date().toISOString(),
          payload: body.payload,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/threads/t-existing") && method === "DELETE") {
      deletedExisting = true;
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const http = new LongMorseHttpClient({ fetchFn: mockFetch });
  const app = new LongMorseApp(doc, http);
  await app.init();

  // Pass 1 hit 422, continued flushing settings and delete_thread, then pass 2 retried t-blocked and succeeded.
  assert.equal(settingsFlushed, true);
  assert.equal(deletedExisting, true);
  assert.equal(putBlockedAttempts, 2);

  const meta = await idb.getSessionMeta();
  assert.equal(meta?.maxActiveThreads, 1);
  assert.equal((await idb.listSyncOutbox()).length, 0);
  const savedBlocked = await idb.getThread("t-blocked");
  assert.equal(savedBlocked?.lastSyncedRevision, 1);
  assert.equal(savedBlocked?.syncedOwnerUserId, "u-1");
  idb.close();
});

test("Issue #60: 422 quota error persists in outbox, shows banner on non-interactive sync, and rehydrates on reload", async () => {
  globalThis.indexedDB = new IDBFactory();
  const db = await openLongMorseDB();
  const idb = new LongMorseIDB(db);
  const doc = loadAppDom();

  const blocked = makeThread("t-stuck", 0, null);
  await idb.saveDeviceSettings({
    ...createDefaultDeviceSettings(),
    activeThreadId: "t-stuck",
  });
  await idb.saveSyncedSettingsRecord({
    key: "current",
    settings: createDefaultSyncedSettings(),
    lastSyncedRevision: 1,
    dirty: false,
  });
  await idb.saveSessionMeta({
    lastSignedInUser: { userId: "u-1", username: "alice", role: "user" },
  });
  await idb.saveThread(blocked);
  await idb.enqueueSyncOp({
    opKey: "thread:t-stuck",
    kind: "put_thread",
    threadId: "t-stuck",
    queuedAt: 1,
    expectedRevision: 0,
    payload: blocked.currentThread,
  });

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/me/bootstrap")) {
      return new Response(
        JSON.stringify({
          authenticated: true,
          principal: { userId: "u-1", username: "alice", role: "user" },
          allowedPlugins: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/settings") && method === "GET") {
      return new Response(
        JSON.stringify({ revision: 1, settings: createDefaultSyncedSettings() }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/threads") && method === "GET") {
      return new Response(
        JSON.stringify({ threads: [], maxActiveThreads: 1 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/sync/threads/t-stuck") && method === "PUT") {
      return new Response(
        JSON.stringify({
          error: {
            code: "thread_quota_exceeded",
            message: "active listening thread limit reached",
          },
        }),
        { status: 422, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const http = new LongMorseHttpClient({ fetchFn: mockFetch });
  const app = new LongMorseApp(doc, http);
  await app.init();

  const outboxAfter = await idb.listSyncOutbox();
  assert.equal(outboxAfter.length, 1);
  const op = outboxAfter[0];
  assert.equal(op?.kind, "put_thread");
  if (op?.kind === "put_thread") {
    assert.equal(op.lastErrorCode, "thread_quota_exceeded");
  }

  // Banner stays visible even on non-interactive sync.
  const errBanner = doc.getElementById("error-banner");
  assert.equal(errBanner?.hidden, false);
  assert.match(errBanner?.textContent ?? "", /server thread limit was reached/i);

  // Verify offline rehydration preserves maxActiveThreads and Not synced badge.
  const doc2 = loadAppDom();
  const offlineHttp = new LongMorseHttpClient({
    fetchFn: async () => {
      throw new TypeError("offline");
    },
  });
  const app2 = new LongMorseApp(doc2, offlineHttp);
  await app2.init();
  (doc2.getElementById("threads-btn") as HTMLButtonElement).click();
  const card = doc2.querySelector<HTMLElement>('[data-thread-id="t-stuck"]');
  assert.equal(card?.dataset["syncError"], "thread_quota_exceeded");
  assert.match(card?.textContent ?? "", /Not synced \(Thread limit reached\)/);
  idb.close();
});
