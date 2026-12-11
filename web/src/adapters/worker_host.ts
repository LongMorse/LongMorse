import { MAX_DOCUMENT_JSON_BYTES } from "../core/constants.js";
import type {
  CatalogNodeRecord,
  CatalogTreeNode,
  ClientToWorkerMessage,
  ContentOrigin,
  LongMorseDocument,
  WorkerToClientMessage,
} from "../core/types.js";
import type { LongMorseIDB } from "./idb.js";

export interface WorkerPortLike {
  postMessage(message: ClientToWorkerMessage, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<WorkerToClientMessage>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  terminate(): void;
}

export type WorkerFactory = (entryUrl: string) => WorkerPortLike;

export function defaultWorkerFactory(entryUrl: string): WorkerPortLike {
  return new Worker(entryUrl, { type: "module" }) as unknown as WorkerPortLike;
}

export function flattenCatalogTree(
  pluginId: string,
  tree: readonly CatalogTreeNode[],
  origin: ContentOrigin,
  pluginRef: string,
): CatalogNodeRecord[] {
  const out: CatalogNodeRecord[] = [];
  let order = 0;

  const visit = (nodes: readonly CatalogTreeNode[], parentId: string | null) => {
    for (const node of nodes) {
      out.push({
        pluginId,
        nodeId: node.nodeId,
        parentId,
        orderIndex: order++,
        kind: node.kind,
        title: node.title,
        workId: node.workId,
        workTitle: node.workTitle,
        ...(node.unitId ? { unitId: node.unitId } : {}),
        ...(node.role ? { role: node.role } : {}),
        ...(node.subtitle ? { subtitle: node.subtitle } : {}),
        ...(node.language ? { language: node.language } : {}),
        ...(node.byteSizeEstimate !== undefined
          ? { byteSizeEstimate: node.byteSizeEstimate }
          : {}),
        origin,
        pluginRef,
      });
      if (node.kind === "group" && node.children && node.children.length > 0) {
        visit(node.children, node.nodeId);
      }
    }
  };

  visit(tree, null);
  return out;
}

export interface WorkerImportOptions {
  importId: string;
  pluginId: string;
  workerEntryUrl: string;
  origin: ContentOrigin;
  pluginRef: string;
  workIdFallback: string;
  initialMessage: ClientToWorkerMessage;
  transfer?: Transferable[];
  idb: LongMorseIDB;
  workerFactory?: WorkerFactory;
  signal?: AbortSignal;
  onUnitStaged?: (unitId: string) => void;
}

export interface WorkerImportResult {
  promotedCount: number;
  catalogNodes: CatalogNodeRecord[];
}

export async function runWorkerImport(
  opts: WorkerImportOptions,
): Promise<WorkerImportResult> {
  const factory = opts.workerFactory ?? defaultWorkerFactory;
  const worker = factory(opts.workerEntryUrl);

  return new Promise<WorkerImportResult>((resolve, reject) => {
    let settled = false;
    let queueChain: Promise<void> = Promise.resolve();

    const finishError = async (err: unknown): Promise<void> => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        worker.postMessage({ type: "cancelImport", importId: opts.importId });
      } catch {
        // Ignore postMessage failure if worker already terminated.
      }
      worker.terminate();
      try {
        await opts.idb.rollbackImportStaging(opts.importId);
      } catch {
        // Best-effort staging cleanup.
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onAbort = (): void => {
      void finishError(new Error("Import cancelled."));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const handleEmitDocument = async (
      doc: LongMorseDocument,
    ): Promise<void> => {
      if (settled) {
        return;
      }
      const encodedLen = new TextEncoder().encode(JSON.stringify(doc)).byteLength;
      if (encodedLen > MAX_DOCUMENT_JSON_BYTES) {
        throw new Error(
          `Unit ${doc.unitId} exceeded ${MAX_DOCUMENT_JSON_BYTES} byte JSON limit.`,
        );
      }
      const workId = opts.workIdFallback || doc.unitId;
      await opts.idb.stageDocument(
        opts.importId,
        doc,
        workId,
        opts.origin,
      );
      if (!settled) {
        opts.onUnitStaged?.(doc.unitId);
        worker.postMessage({
          type: "emitAck",
          importId: opts.importId,
          unitId: doc.unitId,
        });
      }
    };

    worker.onmessage = (ev: MessageEvent<WorkerToClientMessage>) => {
      const msg = ev.data;
      if (!msg || msg.importId !== opts.importId || settled) {
        return;
      }

      if (msg.type === "emitDocument") {
        queueChain = queueChain
          .then(() => handleEmitDocument(msg.document))
          .catch((err: unknown) => {
            void finishError(err);
          });
        return;
      }

      if (msg.type === "parseError") {
        void finishError(new Error(`${msg.code}: ${msg.message}`));
        return;
      }

      if (msg.type === "parseComplete") {
        queueChain = queueChain
          .then(async () => {
            if (settled) {
              return;
            }
            const nodes = flattenCatalogTree(
              opts.pluginId,
              msg.catalogTree,
              opts.origin,
              opts.pluginRef,
            );
            const promotedCount = await opts.idb.promoteImportStaging(
              opts.importId,
              nodes,
            );
            settled = true;
            worker.terminate();
            if (opts.signal) {
              opts.signal.removeEventListener("abort", onAbort);
            }
            resolve({ promotedCount, catalogNodes: nodes });
          })
          .catch((err: unknown) => {
            void finishError(err);
          });
      }
    };

    worker.onerror = (ev: ErrorEvent) => {
      void finishError(new Error(ev.message || "Plugin worker error."));
    };

    try {
      worker.postMessage(opts.initialMessage, opts.transfer);
    } catch (err) {
      void finishError(err);
    }
  });
}
