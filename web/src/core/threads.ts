import { createDefaultListeningThread } from "./storage.js";
import type { ListeningThread, ThreadRecord } from "./types.js";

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

/**
 * Groups threads by `workId`, pinning `activeWorkId` first, sorting other Works
 * by most-recent `lastUsedAt` descending, and applying optional search filtering.
 */
export function groupThreadsByWork(
  records: readonly ThreadRecord[],
  activeWorkId: string | null,
  searchQuery = "",
  sourceNames: Readonly<Record<string, string>> = {},
): GroupedThreadsView {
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

  const byWork = new Map<string, WorkThreadGroup>();
  let conflictsInOtherWorks = 0;

  for (const rec of filtered) {
    const t = rec.currentThread;
    if (rec.conflictOfThreadId !== null && t.workId !== activeWorkId) {
      conflictsInOtherWorks += 1;
    }
    let group = byWork.get(t.workId);
    if (!group) {
      group = {
        workId: t.workId,
        workTitle: t.workTitle,
        pluginId: t.pluginId,
        latestUsedAt: t.lastUsedAt,
        threads: [],
      };
      byWork.set(t.workId, group);
    }
    group.threads.push(rec);
    if (t.lastUsedAt > group.latestUsedAt) {
      group.latestUsedAt = t.lastUsedAt;
    }
  }

  for (const group of byWork.values()) {
    group.threads.sort((a, b) =>
      b.currentThread.lastUsedAt.localeCompare(a.currentThread.lastUsedAt),
    );
  }

  let currentWork: WorkThreadGroup | null = null;
  const otherWorks: WorkThreadGroup[] = [];
  for (const group of byWork.values()) {
    if (activeWorkId !== null && group.workId === activeWorkId) {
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
