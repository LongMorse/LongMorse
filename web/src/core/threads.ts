import { createDefaultListeningThread } from "./storage.js";
import type {
  LibraryWorkRecord,
  ListeningThread,
  ThreadRecord,
} from "./types.js";

const OFFLINE_COPY_SUFFIX_RE = /\s+\(offline copy(?:\s+\d+)?\)$/;

export function stripOfflineCopySuffix(name: string): string {
  return name.replace(OFFLINE_COPY_SUFFIX_RE, "").trim() || name;
}

/**
 * Assigns the lowest unused `"<BaseName> (offline copy)"` or
 * `"<BaseName> (offline copy N)"` name across existing threads.
 */
export function assignOfflineCopyName(
  baseName: string,
  existingNames: Iterable<string>,
): string {
  const cleanBase = stripOfflineCopySuffix(baseName);
  const taken = new Set<string>();
  for (const n of existingNames) {
    taken.add(n);
  }
  const firstCandidate = `${cleanBase} (offline copy)`;
  if (!taken.has(firstCandidate)) {
    return firstCandidate;
  }
  let n = 2;
  while (taken.has(`${cleanBase} (offline copy ${n})`)) {
    n += 1;
  }
  return `${cleanBase} (offline copy ${n})`;
}

/**
 * Returns true if a thread record is eligible to sync to `/api/sync/threads`.
 * Threads on `origin: "local"` works and offline conflict copies remain local-only.
 */
export function isSyncableThread(record: ThreadRecord): boolean {
  return record.origin !== "local" && record.conflictOfThreadId === null;
}

/**
 * Clones all preferences from `active` into a newly created ListeningThread at
 * `active`'s current reading position.
 */
export function cloneThreadFromActive(
  newId: string,
  newName: string,
  active: ListeningThread,
  nowIso: string,
): ListeningThread {
  return createDefaultListeningThread({
    ...active,
    id: newId,
    name: newName,
    lastUsedAt: nowIso,
    pluginSettings: { ...active.pluginSettings },
  });
}

export interface WorkThreadGroup {
  workId: string;
  workTitle: string;
  pluginId: string;
  latestUsedAt: string;
  threads: ThreadRecord[];
}

export interface GroupedThreadsView {
  currentWork: WorkThreadGroup | null;
  otherWorks: WorkThreadGroup[];
  conflictsInOtherWorks: number;
  totalCount: number;
}

type ThreadLibraryWorkMeta = Pick<
  LibraryWorkRecord,
  "pluginId" | "workId" | "canonicalWorkId"
>;

/**
 * Resolves the thread-sharing group key for a Work. Works sharing a non-empty
 * `canonicalWorkId` resolve to the same `canonical:<id>` group key so they
 * share threads across editions.
 */
export function resolveThreadWorkGroupKey(
  pluginId: string,
  workId: string,
  libraryWorks?: readonly ThreadLibraryWorkMeta[],
): string {
  const canonical = libraryWorks?.find(
    (w) => w.pluginId === pluginId && w.workId === workId && Boolean(w.canonicalWorkId),
  )?.canonicalWorkId;
  return canonical ? `canonical:${canonical}` : workId;
}

/**
 * Finds the best existing non-conflict thread for `(pluginId, workId)`, matching
 * exact Work matches or aligned editions sharing `canonicalWorkId`. Prefers
 * `activeThreadId` when multiple threads match, else most recently used.
 */
export function findReusableThreadForWork(
  records: readonly ThreadRecord[],
  pluginId: string,
  workId: string,
  libraryWorks?: readonly ThreadLibraryWorkMeta[],
  activeThreadId?: string | null,
): ThreadRecord | null {
  const targetCanonical = libraryWorks?.find(
    (w) => w.pluginId === pluginId && w.workId === workId && Boolean(w.canonicalWorkId),
  )?.canonicalWorkId;
  const targetGroupKey = targetCanonical ? `canonical:${targetCanonical}` : null;

  const matches = records.filter((r) => {
    if (r.conflictOfThreadId !== null) return false;
    const t = r.currentThread;
    if (t.pluginId === pluginId && t.workId === workId) {
      return true;
    }
    if (!targetGroupKey) return false;
    return (
      resolveThreadWorkGroupKey(t.pluginId, t.workId, libraryWorks) ===
      targetGroupKey
    );
  });
  if (matches.length === 0) {
    return null;
  }
  if (activeThreadId) {
    const activeMatch = matches.find((r) => r.id === activeThreadId);
    if (activeMatch) return activeMatch;
  }
  return matches
    .slice()
    .sort((a, b) =>
      b.currentThread.lastUsedAt.localeCompare(a.currentThread.lastUsedAt),
    )[0]!;
}

/**
 * Groups threads by `canonicalWorkId` (falling back to `workId`), pinning the
 * active Work/Edition group first, sorting other groups by most-recent
 * `lastUsedAt` descending, and applying optional search filtering.
 */
export function groupThreadsByWork(
  records: readonly ThreadRecord[],
  activeWorkId: string | null,
  searchQuery = "",
  sourceNames: Readonly<Record<string, string>> = {},
  libraryWorks: readonly ThreadLibraryWorkMeta[] = [],
  activePluginId: string | null = null,
): GroupedThreadsView {
  const activeGroupKey =
    activeWorkId === null
      ? null
      : activePluginId
        ? resolveThreadWorkGroupKey(activePluginId, activeWorkId, libraryWorks)
        : (() => {
            const matched = libraryWorks.find(
              (w) => w.workId === activeWorkId && Boolean(w.canonicalWorkId),
            )?.canonicalWorkId;
            return matched ? `canonical:${matched}` : activeWorkId;
          })();

  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? records.filter((r) => {
        const t = r.currentThread;
        const srcName = sourceNames[t.pluginId] ?? t.pluginId;
        return (
          t.name.toLowerCase().includes(q) ||
          t.workTitle.toLowerCase().includes(q) ||
          srcName.toLowerCase().includes(q)
        );
      })
    : [...records];

  const byGroup = new Map<string, WorkThreadGroup>();
  let conflictsInOtherWorks = 0;

  for (const rec of filtered) {
    const t = rec.currentThread;
    const groupKey = resolveThreadWorkGroupKey(
      t.pluginId,
      t.workId,
      libraryWorks,
    );
    if (rec.conflictOfThreadId !== null && groupKey !== activeGroupKey) {
      conflictsInOtherWorks += 1;
    }
    let group = byGroup.get(groupKey);
    if (!group) {
      group = {
        workId: t.workId,
        workTitle: t.workTitle,
        pluginId: t.pluginId,
        latestUsedAt: t.lastUsedAt,
        threads: [],
      };
      byGroup.set(groupKey, group);
    }
    if (
      activeWorkId !== null &&
      t.workId === activeWorkId &&
      (!activePluginId || t.pluginId === activePluginId)
    ) {
      group.workId = t.workId;
      group.workTitle = t.workTitle;
      group.pluginId = t.pluginId;
    }
    group.threads.push(rec);
    if (t.lastUsedAt > group.latestUsedAt) {
      group.latestUsedAt = t.lastUsedAt;
    }
  }

  for (const group of byGroup.values()) {
    group.threads.sort((a, b) =>
      b.currentThread.lastUsedAt.localeCompare(a.currentThread.lastUsedAt),
    );
  }

  let currentWork: WorkThreadGroup | null = null;
  const otherWorks: WorkThreadGroup[] = [];
  for (const [groupKey, group] of byGroup.entries()) {
    if (activeGroupKey !== null && groupKey === activeGroupKey) {
      currentWork = group;
    } else {
      otherWorks.push(group);
    }
  }

  otherWorks.sort((a, b) => b.latestUsedAt.localeCompare(a.latestUsedAt));
  return {
    currentWork,
    otherWorks,
    conflictsInOtherWorks,
    totalCount: records.length,
  };
}

/**
 * Updates an auto-named thread's `name` when switching Works/Editions while
 * preserving any custom user-chosen thread name.
 */
export function resolveThreadNameForWorkChange(
  currentName: string,
  previousWorkTitle: string,
  nextWorkTitle: string,
): string {
  return currentName === previousWorkTitle ? nextWorkTitle : currentName;
}
