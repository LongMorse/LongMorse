import { selectDefaultUnitNode } from "./playback.js";
import { encodeContentVariantQuery } from "./storage.js";
import type {
  AcquisitionMode,
  BootstrapPlugin,
  BrowseNode,
  CatalogNodeRecord,
  CatalogTreeNode,
  ContentOrigin,
  LibraryWorkRecord,
  ListeningThread,
  SettingsSchema,
  SyncedSettings,
  TopBarNavDepth,
  WorkOutlineResponse,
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
  const coveredByPluginRef = new Set<string>();
  for (const unit of sortedLocal) {
    if (unit.unitId) {
      byUnitId.set(unit.unitId, unit);
    }
    if (unit.pluginRef) {
      coveredByPluginRef.add(unit.pluginRef);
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
    if (coveredByPluginRef.has(node.id)) {
      return;
    }
    merged.push({
      pluginId,
      nodeId: namespaceCatalogNodeId(node.workId, node.id),
      parentId: null,
      orderIndex: idx,
      kind: "unit",
      title: node.title,
      workId: node.workId,
      workTitle: node.workTitle,
      unitId: node.id,
      ...(node.canonicalUnitKey ? { canonicalUnitKey: node.canonicalUnitKey } : {}),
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
 * Selects catalog nodes belonging exclusively to `(pluginId, workId)` and
 * merges `mergedActiveUnits` for single-work navigation (top-bar pull-downs).
 */
export function selectCatalogNodesForWork(
  allCatalogNodes: readonly CatalogNodeRecord[],
  pluginId: string | null,
  workId: string | null,
  mergedActiveUnits: readonly CatalogNodeRecord[],
): CatalogNodeRecord[] {
  if (!pluginId || !workId) {
    return [];
  }
  const workOnly = allCatalogNodes.filter(
    (n) => n.pluginId === pluginId && n.workId === workId,
  );
  return mergeCatalogNodesForWork(workOnly, workId, mergedActiveUnits);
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
  canonicalWorkId?: string,
): boolean {
  const prevQs = encodeContentVariantQuery(
    pluginId,
    schema,
    prevSynced,
    prevThread,
    canonicalWorkId,
  ).toString();
  const nextQs = encodeContentVariantQuery(
    pluginId,
    schema,
    nextSynced,
    nextThread,
    canonicalWorkId,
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

/**
 * Returns whether a `/v1/browse` or `/v1/search` node declares a Library-addable entry.
 * Defaults to `true` for `kind === "unit"` or legacy `downloadable === true`, else `false`.
 */
export function isBrowseNodeLibraryEntry(node: BrowseNode): boolean {
  return node.libraryEntry ?? (node.kind === "unit" || node.downloadable === true);
}

/**
 * Returns the declared acquisition mode (`"download"` default).
 */
export function getBrowseNodeAcquisition(node: BrowseNode): AcquisitionMode {
  return node.acquisition ?? "download";
}

/**
 * Returns the parent `{workRef}` used for `GET /v1/outline/{workRef...}`.
 */
export function getBrowseNodeWorkRef(node: BrowseNode): string {
  if (isBrowseNodeLibraryEntry(node)) {
    return node.id || node.workId;
  }
  return node.workRef || node.workId;
}

/**
 * Defensively namespaces `CatalogTreeNode` IDs under `workId::nodeId` in IndexedDB
 * so distinct works/editions can never collide even across third-party plugins.
 */
export function namespaceCatalogNodeId(workId: string, rawNodeId: string): string {
  const prefix = `${workId}::`;
  return rawNodeId.startsWith(prefix) ? rawNodeId : `${prefix}${rawNodeId}`;
}

/**
 * Flattens a `WorkOutlineResponse` tree into IndexedDB `CatalogNodeRecord` entries,
 * inheriting root `workId`/`workTitle` when omitted on child nodes and defaulting
 * omitted `role` values to `"bodymatter"`.
 */
export function flattenWorkOutline(
  pluginId: string,
  outline: WorkOutlineResponse,
  origin: ContentOrigin = "remote",
): CatalogNodeRecord[] {
  const out: CatalogNodeRecord[] = [];
  let order = 0;

  const visit = (
    nodes: readonly CatalogTreeNode[],
    parentNamespacedId: string | null,
  ): void => {
    for (const node of nodes) {
      const workId = node.workId ?? outline.workId;
      const workTitle = node.workTitle ?? outline.workTitle;
      const nodeId = namespaceCatalogNodeId(workId, node.nodeId);
      out.push({
        pluginId,
        nodeId,
        parentId: parentNamespacedId,
        orderIndex: order++,
        kind: node.kind,
        title: node.title,
        workId,
        workTitle,
        ...(node.unitId ? { unitId: node.unitId } : {}),
        ...(node.canonicalUnitKey ? { canonicalUnitKey: node.canonicalUnitKey } : {}),
        role: node.role ?? "bodymatter",
        ...(node.subtitle ? { subtitle: node.subtitle } : {}),
        ...(node.language ? { language: node.language } : {}),
        ...(node.byteSizeEstimate !== undefined
          ? { byteSizeEstimate: node.byteSizeEstimate }
          : {}),
        origin,
        pluginRef: node.pluginRef ?? node.unitId ?? "",
      });
      if (node.kind === "group" && node.children && node.children.length > 0) {
        visit(node.children, nodeId);
      }
    }
  };

  visit(outline.nodes, null);
  return out;
}

/**
 * Resolves effective top-bar navigation depth (`0 | 1 | 2 | 3`), clamping declared
 * hints down cleanly when the active Work is shallower. Never promotes a work
 * to depth `3` unless `declared === 3`.
 */
export function resolveEffectiveTopBarNavDepth(
  declared: TopBarNavDepth | undefined,
  workNodes: readonly CatalogNodeRecord[],
): TopBarNavDepth {
  const units = workNodes.filter((n) => n.kind === "unit" && Boolean(n.unitId));
  if (units.length <= 1 || declared === 0) {
    return 0;
  }
  const nodeById = new Map<string, CatalogNodeRecord>();
  for (const n of workNodes) {
    nodeById.set(n.nodeId, n);
  }
  const groupIds = new Set<string>();
  const outerGroupIds = new Set<string>();
  for (const unit of units) {
    if (!unit.parentId) continue;
    const grp = nodeById.get(unit.parentId);
    if (!grp) continue;
    groupIds.add(grp.nodeId);
    if (grp.parentId && nodeById.has(grp.parentId)) {
      outerGroupIds.add(grp.parentId);
    }
  }
  if (groupIds.size === 0 || declared === 1) {
    return 1;
  }
  if (declared === 3 && outerGroupIds.size > 0) {
    return 3;
  }
  return 2;
}

export interface TopBarNavModel {
  depth: TopBarNavDepth;
  allUnits: CatalogNodeRecord[];
  activeUnitIndex: number;
  canPrevUnit: boolean;
  canNextUnit: boolean;
  outerGroups: CatalogNodeRecord[];
  activeOuterGroupId: string | null;
  groups: CatalogNodeRecord[];
  activeGroupId: string | null;
  unitsInActiveGroup: CatalogNodeRecord[];
}

/**
 * Computes the adaptive top-bar native `<select>` navigation model for the active Work.
 * Supports up to 3 levels (`outerGroup -> group -> unit`) when `topBarNavDepth === 3`
 * and grandparent groups exist; otherwise clamps down to `0 | 1 | 2`.
 */
export function buildTopBarNavModel(
  work:
    | (Pick<LibraryWorkRecord, "topBarNavDepth"> &
        Partial<Pick<LibraryWorkRecord, "pluginId" | "workId">>)
    | undefined,
  workNodes: readonly CatalogNodeRecord[],
  activeUnitId: string | null,
): TopBarNavModel {
  const scoped =
    work?.workId
      ? workNodes.filter(
          (n) =>
            n.workId === work.workId &&
            (!work.pluginId || n.pluginId === work.pluginId),
        )
      : workNodes;
  const sorted = scoped.slice().sort((a, b) => a.orderIndex - b.orderIndex);
  const allUnits = sorted.filter((n) => n.kind === "unit" && Boolean(n.unitId));
  const depth = resolveEffectiveTopBarNavDepth(work?.topBarNavDepth, sorted);

  const activeUnitIndex = activeUnitId
    ? allUnits.findIndex((u) => u.unitId === activeUnitId)
    : -1;
  const activeUnit = activeUnitIndex >= 0 ? allUnits[activeUnitIndex] : allUnits[0];
  const canPrevUnit = activeUnitIndex > 0;
  const canNextUnit = activeUnitIndex >= 0 && activeUnitIndex < allUnits.length - 1;

  if (depth === 0) {
    return {
      depth: 0,
      allUnits,
      activeUnitIndex,
      canPrevUnit,
      canNextUnit,
      outerGroups: [],
      activeOuterGroupId: null,
      groups: [],
      activeGroupId: null,
      unitsInActiveGroup: [],
    };
  }

  if (depth === 1) {
    return {
      depth: 1,
      allUnits,
      activeUnitIndex,
      canPrevUnit,
      canNextUnit,
      outerGroups: [],
      activeOuterGroupId: null,
      groups: [],
      activeGroupId: null,
      unitsInActiveGroup: allUnits,
    };
  }

  const nodeById = new Map<string, CatalogNodeRecord>();
  for (const n of sorted) {
    nodeById.set(n.nodeId, n);
  }
  const seenGroupIds = new Set<string>();
  const allGroups: CatalogNodeRecord[] = [];
  for (const unit of allUnits) {
    if (!unit.parentId || seenGroupIds.has(unit.parentId)) continue;
    const grp = nodeById.get(unit.parentId);
    if (grp) {
      seenGroupIds.add(unit.parentId);
      allGroups.push(grp);
    }
  }

  if (depth === 3) {
    const seenOuterIds = new Set<string>();
    const outerGroups: CatalogNodeRecord[] = [];
    for (const unit of allUnits) {
      if (!unit.parentId) continue;
      const grp = nodeById.get(unit.parentId);
      if (!grp?.parentId || seenOuterIds.has(grp.parentId)) continue;
      const outer = nodeById.get(grp.parentId);
      if (outer) {
        seenOuterIds.add(outer.nodeId);
        outerGroups.push(outer);
      }
    }
    const activeUnitGroup = activeUnit?.parentId
      ? nodeById.get(activeUnit.parentId)
      : undefined;
    const activeOuterGroupId =
      (activeUnitGroup?.parentId && seenOuterIds.has(activeUnitGroup.parentId)
        ? activeUnitGroup.parentId
        : outerGroups[0]?.nodeId) ?? null;
    const groups = activeOuterGroupId
      ? allGroups.filter((g) => g.parentId === activeOuterGroupId)
      : allGroups;
    const groupIdsInOuter = new Set(groups.map((g) => g.nodeId));
    const activeGroupId =
      (activeUnit?.parentId && groupIdsInOuter.has(activeUnit.parentId)
        ? activeUnit.parentId
        : groups[0]?.nodeId) ?? null;
    const unitsInActiveGroup = activeGroupId
      ? allUnits.filter((u) => u.parentId === activeGroupId)
      : allUnits;

    return {
      depth: 3,
      allUnits,
      activeUnitIndex,
      canPrevUnit,
      canNextUnit,
      outerGroups,
      activeOuterGroupId,
      groups,
      activeGroupId,
      unitsInActiveGroup,
    };
  }

  const activeGroupId =
    (activeUnit?.parentId && seenGroupIds.has(activeUnit.parentId)
      ? activeUnit.parentId
      : allGroups[0]?.nodeId) ?? null;
  const unitsInActiveGroup = activeGroupId
    ? allUnits.filter((u) => u.parentId === activeGroupId)
    : allUnits;

  return {
    depth: 2,
    allUnits,
    activeUnitIndex,
    canPrevUnit,
    canNextUnit,
    outerGroups: [],
    activeOuterGroupId: null,
    groups: allGroups,
    activeGroupId,
    unitsInActiveGroup,
  };
}

/**
 * Returns Added Library Works sharing `activeWork.canonicalWorkId`, sorted stably
 * by edition label (falling back to workTitle). Core promotes Edition Switcher when `length >= 2`.
 */
export function findAlignedEditions(
  libraryWorks: readonly LibraryWorkRecord[],
  activeWork: LibraryWorkRecord | undefined,
): LibraryWorkRecord[] {
  const canonicalId = activeWork?.canonicalWorkId;
  if (!canonicalId) {
    return [];
  }
  return libraryWorks
    .filter((w) => w.canonicalWorkId === canonicalId)
    .slice()
    .sort((a, b) =>
      (a.editionLabel ?? a.workTitle).localeCompare(b.editionLabel ?? b.workTitle),
    );
}

/**
 * Resolves the target unit inside an aligned target Work by `canonicalUnitKey`,
 * falling back to the first `"bodymatter"` unit when unmatched.
 */
export function findAlignedTargetUnit(
  targetWorkNodes: readonly CatalogNodeRecord[],
  sourceCanonicalUnitKey: string | undefined,
): { unit: CatalogNodeRecord | null; matchedCanonical: boolean } {
  const units = targetWorkNodes
    .filter((n) => n.kind === "unit" && Boolean(n.unitId))
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (units.length === 0) {
    return { unit: null, matchedCanonical: false };
  }
  if (sourceCanonicalUnitKey) {
    const exact = units.find((u) => u.canonicalUnitKey === sourceCanonicalUnitKey);
    if (exact) {
      return { unit: exact, matchedCanonical: true };
    }
  }
  return { unit: selectDefaultUnitNode(units), matchedCanonical: false };
}

/**
 * Selects remote `on-demand` library works whose ready plugin declares an
 * `outlineSchemaVersion` that differs from (or is missing on) the stored record.
 * If `activeWork` is stale, it is placed first so the user's current work refreshes
 * before background works.
 */
export function selectStaleOnDemandWorks(
  libraryWorks: readonly LibraryWorkRecord[],
  plugins: readonly BootstrapPlugin[],
  activeWork?: { pluginId: string; workId: string } | null,
  skippedKeys?: ReadonlySet<string>,
): Array<{ work: LibraryWorkRecord; plugin: BootstrapPlugin }> {
  const pluginById = new Map<string, BootstrapPlugin>();
  for (const p of plugins) {
    if (
      p.status === "ready" &&
      p.capabilities?.workOutline &&
      p.outlineSchemaVersion !== undefined
    ) {
      pluginById.set(p.id, p);
    }
  }

  const stale: Array<{ work: LibraryWorkRecord; plugin: BootstrapPlugin }> = [];
  let activeEntry: { work: LibraryWorkRecord; plugin: BootstrapPlugin } | null = null;
  for (const work of libraryWorks) {
    if (work.acquisition !== "on-demand" || work.origin !== "remote") {
      continue;
    }
    const key = `${work.pluginId}:${work.workId}`;
    if (skippedKeys?.has(key)) {
      continue;
    }
    const plugin = pluginById.get(work.pluginId);
    if (!plugin || work.outlineSchemaVersion === plugin.outlineSchemaVersion) {
      continue;
    }
    const entry = { work, plugin };
    if (
      activeWork &&
      work.pluginId === activeWork.pluginId &&
      work.workId === activeWork.workId
    ) {
      activeEntry = entry;
    } else {
      stale.push(entry);
    }
  }
  return activeEntry ? [activeEntry, ...stale] : stale;
}
