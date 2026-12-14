import { encodeContentVariantQuery } from "./storage.js";
import type {
  BrowseNode,
  CatalogNodeRecord,
  ListeningThread,
  SettingsSchema,
  SyncedSettings,
} from "./types.js";

const TRAILING_INT_RE = /(?:^|\/|-)(\d+)$/;

/**
 * Computes canonical 0-based `orderIndex` for a downloaded unit using the active
 * remote outline when known, preserving an existing record's index, or falling back
 * to trailing chapter numbering so out-of-order single-unit downloads sort cleanly.
 */
export function computeUnitOrderIndex(
  unitId: string,
  remoteOutline?: readonly BrowseNode[],
  existingWorkUnits?: readonly CatalogNodeRecord[],
): number {
  if (remoteOutline && remoteOutline.length > 0) {
    let unitIdx = 0;
    for (const node of remoteOutline) {
      if (node.kind !== "unit") continue;
      if (node.id === unitId) {
        return unitIdx;
      }
      unitIdx += 1;
    }
  }

  const existing = existingWorkUnits?.find((u) => u.unitId === unitId);
  if (existing) {
    return existing.orderIndex;
  }

  const m = TRAILING_INT_RE.exec(unitId.trim());
  if (m && m[1]) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1) {
      return n - 1;
    }
  }

  return existingWorkUnits?.length ?? 0;
}

/**
 * Merges locally downloaded units of the active work with discovered remote
 * outline units when online, preserving downloaded units untouched when offline.
 */
export function mergeWorkUnitsForNavigation(
  downloadedUnits: readonly CatalogNodeRecord[],
  remoteOutline: readonly BrowseNode[] | undefined,
  pluginId: string,
  online: boolean,
): CatalogNodeRecord[] {
  const sortedLocal = downloadedUnits
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (!online || !remoteOutline || remoteOutline.length === 0) {
    return sortedLocal;
  }

  const remoteUnits = remoteOutline.filter((n) => n.kind === "unit");
  if (remoteUnits.length === 0) {
    return sortedLocal;
  }

  const byUnitId = new Map<string, CatalogNodeRecord>();
  for (const unit of sortedLocal) {
    if (unit.unitId) {
      byUnitId.set(unit.unitId, unit);
    }
  }

  const seen = new Set<string>();
  const merged: CatalogNodeRecord[] = [];
  remoteUnits.forEach((node, idx) => {
    seen.add(node.id);
    const local = byUnitId.get(node.id);
    if (local) {
      merged.push({ ...local, orderIndex: idx });
      return;
    }
    merged.push({
      pluginId,
      nodeId: `${node.workId}:${node.id}`,
      parentId: null,
      orderIndex: idx,
      kind: "unit",
      title: node.title,
      workId: node.workId,
      workTitle: node.workTitle,
      unitId: node.id,
      role: node.role ?? "bodymatter",
      ...(node.subtitle ? { subtitle: node.subtitle } : {}),
      ...(node.language ? { language: node.language } : {}),
      ...(node.byteSizeEstimate !== undefined
        ? { byteSizeEstimate: node.byteSizeEstimate }
        : {}),
      origin: "remote",
      pluginRef: node.id,
    });
  });

  for (const extra of sortedLocal) {
    if (extra.unitId && !seen.has(extra.unitId)) {
      merged.push(extra);
    }
  }
  return merged;
}

/**
 * Replaces the unit list of `activeWorkId` in `allCatalogNodes` with `mergedActiveUnits`
 * for Location Picker presentation without altering other cached works.
 */
export function mergeCatalogNodesForWork(
  allCatalogNodes: readonly CatalogNodeRecord[],
  activeWorkId: string | null,
  mergedActiveUnits: readonly CatalogNodeRecord[],
): CatalogNodeRecord[] {
  if (!activeWorkId || mergedActiveUnits.length === 0) {
    return allCatalogNodes.slice();
  }

  const out: CatalogNodeRecord[] = [];
  let inserted = false;
  for (const node of allCatalogNodes) {
    if (node.workId === activeWorkId && node.kind === "unit") {
      if (!inserted) {
        out.push(...mergedActiveUnits);
        inserted = true;
      }
      continue;
    }
    out.push(node);
  }
  if (!inserted) {
    out.push(...mergedActiveUnits);
  }
  return out;
}

/**
 * Returns the immediate next undownloaded remote unit after `currentUnitId`
 * for 1-unit-ahead prefetching, or `null` if none qualifies.
 */
export function selectNextPrefetchUnit(
  units: readonly CatalogNodeRecord[],
  currentUnitId: string,
  downloadedUnitIds: ReadonlySet<string>,
): CatalogNodeRecord | null {
  const curIdx = units.findIndex((u) => u.unitId === currentUnitId);
  if (curIdx < 0) {
    return null;
  }
  const next = units[curIdx + 1];
  if (!next || !next.unitId || next.origin !== "remote") {
    return null;
  }
  if (downloadedUnitIds.has(next.unitId)) {
    return null;
  }
  return next;
}

/**
 * Returns true when a setting or language update alters the non-presentation
 * content-variant query parameters for `pluginId`.
 */
export function isContentVariantChange(
  pluginId: string,
  schema: SettingsSchema | undefined,
  prevSynced: SyncedSettings,
  nextSynced: SyncedSettings,
  prevThread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
  nextThread: Pick<ListeningThread, "language" | "pluginSettings"> | null,
): boolean {
  const prevQs = encodeContentVariantQuery(
    pluginId,
    schema,
    prevSynced,
    prevThread,
  ).toString();
  const nextQs = encodeContentVariantQuery(
    pluginId,
    schema,
    nextSynced,
    nextThread,
  ).toString();
  return prevQs !== nextQs;
}

/**
 * Resolves the matching unit node in a new variant's `/v1/browse` response
 * by canonical `orderIndex` (or unique single unit), returning `null` if none matches.
 */
export function pickMatchingVariantUnit(
  newVariantNodes: readonly BrowseNode[],
  targetOrderIndex: number,
): BrowseNode | null {
  const units = newVariantNodes.filter((n) => n.kind === "unit");
  if (units.length === 0) {
    return null;
  }
  if (targetOrderIndex >= 0 && targetOrderIndex < units.length) {
    return units[targetOrderIndex] ?? null;
  }
  if (units.length === 1) {
    return units[0] ?? null;
  }
  return null;
}
