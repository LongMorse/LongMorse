import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import {
  HttpStatusError,
  LongMorseHttpClient,
} from "../../src/adapters/http_client.js";
import { LongMorseIDB, openLongMorseDB } from "../../src/adapters/idb.js";
import {
  extractLowerExtension,
  getSupportedLocalExtensions,
  resolvePluginsForFile,
} from "../../src/adapters/local_import.js";
import {
  runWorkerImport,
  type WorkerPortLike,
} from "../../src/adapters/worker_host.js";
import type {
  ClientToWorkerMessage,
  LongMorseDocument,
  PluginMetadataRecord,
  WorkerToClientMessage,
} from "../../src/core/types.js";

function makeDoc(unitId: string, oversized = false): LongMorseDocument {
  return {
    schemaVersion: 1,
    pluginId: "demo-src",
    unitId,
    parserVersion: 1,
    language: "en",
    title: unitId,
    role: "bodymatter",
    blocks: [
      {
        blockId: "b1",
        kind: "prose",
        runs: [
          {
            kind: "text",
            text: oversized ? "a".repeat(1_050_000) : "Valid text",
          },
        ],
      },
    ],
    warnings: [],
  };
}

class MockWorker implements WorkerPortLike {
  onmessage: ((ev: MessageEvent<WorkerToClientMessage>) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  public readonly received: ClientToWorkerMessage[] = [];
  public terminated = false;

  constructor(
    private readonly script: (
      msg: ClientToWorkerMessage,
      self: MockWorker,
    ) => void,
  ) {}

  postMessage(message: ClientToWorkerMessage): void {
    this.received.push(message);
    queueMicrotask(() => this.script(message, this));
  }

  emit(msg: WorkerToClientMessage): void {
    this.onmessage?.({ data: msg } as MessageEvent<WorkerToClientMessage>);
  }

  terminate(): void {
    this.terminated = true;
  }
}

async function freshIDB(): Promise<LongMorseIDB> {
  return new LongMorseIDB(await openLongMorseDB(new IDBFactory()));
}

test("worker_host: 1-in-flight emitAck protocol promotes complete catalog atomically", async () => {
  const idb = await freshIDB();
  let ackCount = 0;

  const result = await runWorkerImport({
    importId: "imp-ok",
    pluginId: "demo-src",
    workerEntryUrl: "/plugins/demo-src/worker.js",
    origin: "remote",
    pluginRef: "w1",
    workIdFallback: "w1",
    idb,
    initialMessage: {
      type: "parseStream",
      importId: "imp-ok",
      pluginId: "demo-src",
      contentType: "text/plain",
      buffer: new ArrayBuffer(4),
      metadata: { workId: "w1", workTitle: "Work 1" },
    },
    workerFactory: () =>
      new MockWorker((msg, w) => {
        if (msg.type === "parseStream") {
          w.emit({
            type: "emitDocument",
            importId: "imp-ok",
            document: makeDoc("u1"),
          });
        } else if (msg.type === "emitAck") {
          ackCount += 1;
          w.emit({
            type: "parseComplete",
            importId: "imp-ok",
            catalogTree: [
              {
                nodeId: "n1",
                kind: "unit",
                title: "Unit 1",
                workId: "w1",
                workTitle: "Work 1",
                unitId: "u1",
                role: "bodymatter",
              },
            ],
          });
        }
      }),
  });

  assert.equal(ackCount, 1);
  assert.equal(result.promotedCount, 1);
  assert.ok((await idb.getLatestDocumentByUnit("demo-src", "u1")) !== null);
  idb.close();
});

test("worker_host: rolls back staging and preserves committed docs on parseError, cancelImport, QuotaExceededError, and >1MB limit", async () => {
  const idb = await freshIDB();

  // Seed pre-existing committed document u-keep
  await idb.stageDocument("seed", makeDoc("u-keep"), "w-keep", "remote");
  await idb.promoteImportStaging("seed", []);

  // 1. parseError rollback
  await assert.rejects(() =>
    runWorkerImport({
      importId: "imp-err",
      pluginId: "demo-src",
      workerEntryUrl: "/w.js",
      origin: "remote",
      pluginRef: "w1",
      workIdFallback: "w1",
      idb,
      initialMessage: {
        type: "parseStream",
        importId: "imp-err",
        pluginId: "demo-src",
        contentType: "text/plain",
        buffer: new ArrayBuffer(2),
        metadata: {},
      },
      workerFactory: () =>
        new MockWorker((msg, w) => {
          if (msg.type === "parseStream") {
            w.emit({
              type: "emitDocument",
              importId: "imp-err",
              document: makeDoc("u-bad"),
            });
          } else if (msg.type === "emitAck") {
            w.emit({
              type: "parseError",
              importId: "imp-err",
              code: "invalid_format",
              message: "corrupt file",
            });
          }
        }),
    }),
  );
  assert.equal(await idb.getLatestDocumentByUnit("demo-src", "u-bad"), null);
  assert.ok((await idb.getLatestDocumentByUnit("demo-src", "u-keep")) !== null);

  // 2. AbortSignal sends cancelImport and rolls back
  const ac = new AbortController();
  let sawCancel = false;
  await assert.rejects(() =>
    runWorkerImport({
      importId: "imp-cancel",
      pluginId: "demo-src",
      workerEntryUrl: "/w.js",
      origin: "local",
      pluginRef: "book.txt",
      workIdFallback: "w-cancel",
      signal: ac.signal,
      idb,
      initialMessage: {
        type: "parseLocalFile",
        importId: "imp-cancel",
        pluginId: "demo-src",
        file: new Blob(["hi"]) as unknown as File,
        extension: ".txt",
      },
      workerFactory: () =>
        new MockWorker((msg) => {
          if (msg.type === "parseLocalFile") {
            ac.abort();
          } else if (msg.type === "cancelImport") {
            sawCancel = true;
          }
        }),
    }),
  );
  assert.equal(sawCancel, true);

  // 3. > 1 MB document JSON rejection
  await assert.rejects(
    () =>
      runWorkerImport({
        importId: "imp-big",
        pluginId: "demo-src",
        workerEntryUrl: "/w.js",
        origin: "remote",
        pluginRef: "w1",
        workIdFallback: "w1",
        idb,
        initialMessage: {
          type: "parseStream",
          importId: "imp-big",
          pluginId: "demo-src",
          contentType: "text/plain",
          buffer: new ArrayBuffer(2),
          metadata: {},
        },
        workerFactory: () =>
          new MockWorker((msg, w) => {
            if (msg.type === "parseStream") {
              w.emit({
                type: "emitDocument",
                importId: "imp-big",
                document: makeDoc("u-big", true),
              });
            }
          }),
      }),
    /exceeded/i,
  );

  // 4. QuotaExceededError from stageDocument triggers rollback
  const origStage = idb.stageDocument.bind(idb);
  let rollbackCalled = false;
  const origRollback = idb.rollbackImportStaging.bind(idb);
  idb.rollbackImportStaging = async (id: string) => {
    rollbackCalled = true;
    return origRollback(id);
  };
  idb.stageDocument = async () => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  };
  await assert.rejects(() =>
    runWorkerImport({
      importId: "imp-quota",
      pluginId: "demo-src",
      workerEntryUrl: "/w.js",
      origin: "remote",
      pluginRef: "w1",
      workIdFallback: "w1",
      idb,
      initialMessage: {
        type: "parseStream",
        importId: "imp-quota",
        pluginId: "demo-src",
        contentType: "text/plain",
        buffer: new ArrayBuffer(2),
        metadata: {},
      },
      workerFactory: () =>
        new MockWorker((msg, w) => {
          if (msg.type === "parseStream") {
            w.emit({
              type: "emitDocument",
              importId: "imp-quota",
              document: makeDoc("u-q"),
            });
          }
        }),
    }),
  );
  assert.equal(rollbackCalled, true);
  idb.stageDocument = origStage;
  assert.ok((await idb.getLatestDocumentByUnit("demo-src", "u-keep")) !== null);

  idb.close();
});

test("http_client: CSRF/Language headers, diagnostics ring buffer, and 410 Gone single-retry cap", async () => {
  const seenHeaders: Array<{ method: string; csrf: string | null; lang: string | null }> = [];
  let attempts = 0;

  const client = new LongMorseHttpClient({
    fetchFn: async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        method: init?.method ?? "GET",
        csrf: headers.get("X-LongMorse-CSRF"),
        lang: headers.get("X-LongMorse-Language"),
      });
      attempts += 1;
      return new Response(
        JSON.stringify({
          error: { code: "stale_plugin_bundle", message: "Refresh bootstrap" },
        }),
        {
          status: 410,
          headers: {
            "Content-Type": "application/json",
            "X-Request-ID": `req-${attempts}`,
          },
        },
      );
    },
  });

  let refreshCount = 0;
  await assert.rejects(
    () =>
      client.withStaleBundleRetry(
        () =>
          client.fetchPluginContent(
            "demo",
            "u1",
            "es",
            new URLSearchParams(),
          ),
        async () => {
          refreshCount += 1;
        },
      ),
    (err: unknown) => err instanceof HttpStatusError && err.status === 410,
  );

  // Max 1 retry after initial 410 -> 2 total attempts, 1 bootstrap refresh
  assert.equal(attempts, 2);
  assert.equal(refreshCount, 1);
  assert.equal(seenHeaders[0]?.lang, "es");
  assert.equal(seenHeaders[0]?.csrf, null);
  assert.equal(client.getRecentFailures().length, 2);

  // Verify POST adds X-LongMorse-CSRF: 1
  const postClient = new LongMorseHttpClient({
    fetchFn: async (_input, init) => {
      const h = new Headers(init?.headers);
      assert.equal(h.get("X-LongMorse-CSRF"), "1");
      return new Response(
        JSON.stringify({ principal: { userId: "u1", username: "bob", role: "user" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  const principal = await postClient.login("bob", "password12345");
  assert.equal(principal.username, "bob");
});

test("http_client: fetchPluginOutline forwards multi-segment workRef, query params, and X-LongMorse-Language", async () => {
  let seenUrl = "";
  let seenLang = "";
  const client = new LongMorseHttpClient({
    fetchFn: async (input, init) => {
      seenUrl = String(input);
      seenLang = new Headers(init?.headers).get("X-LongMorse-Language") ?? "";
      return new Response(
        JSON.stringify({
          workId: "ed-a",
          workTitle: "Edition A",
          nodes: [
            {
              nodeId: "ed-a/part-1/ch-1",
              kind: "unit",
              title: "Chapter 1",
              unitId: "ed-a/part-1/ch-1",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const outline = await client.fetchPluginOutline(
    "canon",
    "series/ed-a",
    "es-MX",
    new URLSearchParams({ "canon.notes": "false" }),
  );
  assert.equal(
    seenUrl,
    "/plugins/canon/api/outline/series/ed-a?canon.notes=false",
  );
  assert.equal(seenLang, "es-MX");
  assert.equal(outline.workId, "ed-a");
  assert.equal(outline.nodes.length, 1);
});

test("local_import: dynamic extension aggregation and collision lookup", () => {
  const plugins: PluginMetadataRecord[] = [
    {
      pluginId: "epub-reader",
      displayName: "EPUB Reader",
      status: "ready",
      capabilities: {
        browse: false,
        search: false,
        localExtensions: [".epub", ".txt"],
        userCleanup: false,
      },
      clientPlugin: { entry: "/plugins/epub/worker.js", sha256: "abc", assets: [] },
    },
    {
      pluginId: "plain-text",
      displayName: "Plain Text",
      status: "ready",
      capabilities: {
        browse: false,
        search: false,
        localExtensions: [".txt", ".md"],
        userCleanup: false,
      },
      clientPlugin: { entry: "/plugins/txt/worker.js", sha256: "def", assets: [] },
    },
    {
      pluginId: "no-worker",
      displayName: "Server Only",
      status: "ready",
      capabilities: {
        browse: true,
        search: false,
        localExtensions: [".pdf"],
        userCleanup: false,
      },
    },
  ];

  assert.equal(extractLowerExtension("Book.EPUB"), ".epub");
  assert.equal(extractLowerExtension("README"), "");
  assert.deepEqual(getSupportedLocalExtensions(plugins), [".epub", ".md", ".txt"]);
  assert.equal(resolvePluginsForFile("notes.TXT", plugins).length, 2);
  assert.equal(resolvePluginsForFile("novel.epub", plugins).length, 1);
  assert.equal(resolvePluginsForFile("scan.pdf", plugins).length, 0);
});
