import { THREAD_SEARCH_MIN_COUNT } from "../core/constants.js";
import { getLocale, type AppLocale } from "../core/i18n.js";
import { groupThreadsByWork, isSyncableThread } from "../core/threads.js";
import type {
  BootstrapPlugin,
  LibraryWorkRecord,
  ThreadRecord,
} from "../core/types.js";

/** Returns a collision-free composite key for `(pluginId, workId)` pairs. */
export function makeWorkKey(pluginId: string, workId: string): string {
  return `${pluginId}\u0000${workId}`;
}

export interface ThreadsModalOptions {
  modal: HTMLElement;
  backdrop: HTMLElement;
  closeBtn: HTMLButtonElement;
  conflictBanner: HTMLElement;
  searchWrap: HTMLElement;
  searchInput: HTMLInputElement;
  currentSection: HTMLElement;
  otherList: HTMLElement;
  quotaStatusEl?: HTMLElement;
  newThreadBtn: HTMLButtonElement;
  onSelectThread: (threadId: string) => void;
  onCreateThread: () => void;
  onRenameThread: (threadId: string, newName: string) => void;
  onDeleteThread: (threadId: string) => void;
  onDownloadWork: (
    pluginId: string,
    workId: string,
    pluginRef: string,
    workRef?: string,
    unitId?: string,
  ) => void;
  onResolveKeepOffline: (conflictThreadId: string) => void;
  onResolveUseServer: (conflictThreadId: string) => void;
  onResolveKeepBoth: (conflictThreadId: string) => void;
}

export interface ThreadsModalOpenData {
  records: ThreadRecord[];
  activeThreadId: string | null;
  downloadedWorkIds: ReadonlySet<string>;
  plugins: readonly BootstrapPlugin[];
  sourceNames: Readonly<Record<string, string>>;
  libraryWorks?: readonly LibraryWorkRecord[];
  signedIn?: boolean;
  maxActiveThreads?: number | null;
  threadSyncErrors?: ReadonlyMap<string, { code: string; message: string }>;
}

export class ThreadsModalController {
  private data: ThreadsModalOpenData | null = null;
  private locale: AppLocale = getLocale("en");

  constructor(private readonly opts: ThreadsModalOptions) {
    this.opts.closeBtn.addEventListener("click", () => this.close());
    this.opts.backdrop.addEventListener("click", () => this.close());
    this.opts.searchInput.addEventListener("input", () => this.render());
    this.opts.newThreadBtn.addEventListener("click", () => {
      this.opts.onCreateThread();
    });
  }

  open(data: ThreadsModalOpenData): void {
    this.data = data;
    this.opts.searchInput.value = "";
    this.opts.modal.hidden = false;
    this.opts.backdrop.hidden = false;
    this.render();
    this.opts.closeBtn.focus();
  }

  update(data: ThreadsModalOpenData): void {
    this.data = data;
    if (!this.opts.modal.hidden) {
      this.render();
    }
  }

  close(): void {
    this.opts.modal.hidden = true;
    this.opts.backdrop.hidden = true;
  }

  isOpen(): boolean {
    return !this.opts.modal.hidden;
  }

  setLocale(locale: AppLocale): void {
    this.locale = locale;
    if (!this.opts.modal.hidden) {
      this.render();
    }
  }

  private renderThreadCard(
    doc: Document,
    rec: ThreadRecord,
    data: ThreadsModalOpenData,
  ): HTMLElement {
    const t = rec.currentThread;
    const isActive = t.id === data.activeThreadId;
    const card = doc.createElement("div");
    card.className = "card-item";
    card.dataset["threadId"] = t.id;

    const topRow = doc.createElement("div");
    topRow.className = "card-item-row";

    const isEs = this.locale.langCode === "es";
    const title = doc.createElement("strong");
    const activeSuffix = isEs ? "Activo" : "Active";
    title.textContent = isActive ? `${t.name} (${activeSuffix})` : t.name;

    const meta = doc.createElement("span");
    meta.className = "field-help";
    const originTag = rec.origin === "local" ? ` · ${this.locale.threads.localBadge}` : "";
    const conflictTag =
      rec.conflictOfThreadId !== null
        ? isEs
          ? " · Copia de conflicto sin conexión"
          : " · Offline conflict copy"
        : "";
    const secWord = isEs ? "Sección" : "Section";
    const libWork = data.libraryWorks?.find(
      (w) => w.pluginId === t.pluginId && w.workId === t.workId,
    );
    const editionTag =
      libWork?.canonicalWorkId && libWork.editionLabel
        ? ` · ${libWork.editionLabel}`
        : "";
    const syncError = data.threadSyncErrors?.get(t.id);
    const syncErrorTag = syncError
      ? ` · ${this.locale.threads.notSyncedBadge} (${
          syncError.code === "thread_quota_exceeded"
            ? this.locale.threads.quotaExceededReason
            : syncError.message
        })`
      : "";
    if (syncError) {
      card.dataset["syncError"] = syncError.code;
    }
    meta.textContent = `${t.wpm} WPM · ${secWord} ${t.unitId}${editionTag}${originTag}${conflictTag}${syncErrorTag}`;

    topRow.append(title, meta);
    card.appendChild(topRow);

    const workAvailable =
      data.downloadedWorkIds.has(makeWorkKey(t.pluginId, t.workId)) ||
      data.downloadedWorkIds.has(t.workId);
    const pluginInfo = data.plugins.find((p) => p.id === t.pluginId);
    const actions = doc.createElement("div");
    actions.className = "banner-actions";

    if (workAvailable) {
      if (!isActive) {
        const switchBtn = doc.createElement("button");
        switchBtn.type = "button";
        switchBtn.textContent = isEs ? "Cambiar" : "Switch";
        switchBtn.addEventListener("click", () => {
          this.close();
          this.opts.onSelectThread(t.id);
        });
        actions.appendChild(switchBtn);
      }
    } else if (
      rec.origin === "remote" &&
      pluginInfo &&
      pluginInfo.status === "ready"
    ) {
      const dlBtn = doc.createElement("button");
      dlBtn.type = "button";
      dlBtn.textContent = this.locale.threads.downloadWorkAction(t.workTitle);
      dlBtn.addEventListener("click", () => {
        this.opts.onDownloadWork(t.pluginId, t.workId, t.pluginRef, t.workRef, t.unitId);
      });
      actions.appendChild(dlBtn);
    } else {
      const unavail = doc.createElement("span");
      unavail.className = "field-help";
      unavail.textContent =
        rec.origin === "local"
          ? isEs
            ? "Archivo local no disponible"
            : "Local file unavailable"
          : this.locale.threads.sourceUnavailable;
      actions.appendChild(unavail);
    }

    const renameBtn = doc.createElement("button");
    renameBtn.type = "button";
    renameBtn.textContent = this.locale.threads.renameButton;
    renameBtn.addEventListener("click", () => {
      const promptLabel = isEs ? "Renombrar hilo:" : "Rename thread:";
      const nextName = doc.defaultView?.prompt?.(promptLabel, t.name);
      if (nextName && nextName.trim()) {
        this.opts.onRenameThread(t.id, nextName.trim());
      }
    });
    actions.appendChild(renameBtn);

    if (!isActive) {
      const deleteBtn = doc.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.textContent = this.locale.threads.deleteButton;
      deleteBtn.addEventListener("click", () => {
        this.opts.onDeleteThread(t.id);
      });
      actions.appendChild(deleteBtn);
    }

    card.appendChild(actions);

    if (rec.conflictOfThreadId !== null) {
      const conflictRow = doc.createElement("div");
      conflictRow.className = "banner-actions";

      const keepOffline = doc.createElement("button");
      keepOffline.type = "button";
      keepOffline.textContent = isEs
        ? this.locale.threads.useThisPositionAction
        : "Keep offline copy";
      keepOffline.addEventListener("click", () =>
        this.opts.onResolveKeepOffline(t.id),
      );

      const useServer = doc.createElement("button");
      useServer.type = "button";
      useServer.textContent = isEs
        ? "Usar versión del servidor"
        : "Use server version";
      useServer.addEventListener("click", () =>
        this.opts.onResolveUseServer(t.id),
      );

      const keepBoth = doc.createElement("button");
      keepBoth.type = "button";
      keepBoth.textContent = isEs
        ? this.locale.threads.saveSeparateAction
        : "Keep both as separate thread";
      keepBoth.addEventListener("click", () =>
        this.opts.onResolveKeepBoth(t.id),
      );

      conflictRow.append(keepOffline, useServer, keepBoth);
      card.appendChild(conflictRow);
    }

    return card;
  }

  private render(): void {
    const data = this.data;
    if (!data) return;
    const doc = this.opts.modal.ownerDocument;
    const activeRecord = data.records.find(
      (r) => r.id === data.activeThreadId,
    );
    const activeWorkId = activeRecord?.currentThread.workId ?? null;

    this.opts.searchWrap.hidden = data.records.length < THREAD_SEARCH_MIN_COUNT;
    const hasActive = Boolean(activeRecord);
    const maxActiveThreads =
      typeof data.maxActiveThreads === "number" && data.maxActiveThreads > 0
        ? data.maxActiveThreads
        : null;
    const activeSyncedCount = data.records.filter(isSyncableThread).length;
    const isQuotaReached =
      Boolean(data.signedIn) &&
      maxActiveThreads !== null &&
      activeSyncedCount >= maxActiveThreads;
    const showQuotaStatus =
      Boolean(data.signedIn) &&
      maxActiveThreads !== null &&
      activeSyncedCount * 100 >= maxActiveThreads * 80;

    if (this.opts.quotaStatusEl) {
      if (showQuotaStatus && maxActiveThreads !== null) {
        this.opts.quotaStatusEl.hidden = false;
        this.opts.quotaStatusEl.textContent = isQuotaReached
          ? this.locale.threads.quotaReachedStatus(
              activeSyncedCount,
              maxActiveThreads,
            )
          : this.locale.threads.quotaStatus(activeSyncedCount, maxActiveThreads);
      } else {
        this.opts.quotaStatusEl.hidden = true;
        this.opts.quotaStatusEl.textContent = "";
      }
    }

    if (!hasActive) {
      this.opts.newThreadBtn.disabled = true;
      this.opts.newThreadBtn.setAttribute(
        "aria-label",
        this.locale.threads.newThreadUnavailableAriaLabel,
      );
    } else if (
      isQuotaReached &&
      activeRecord &&
      activeRecord.origin !== "local" &&
      maxActiveThreads !== null
    ) {
      this.opts.newThreadBtn.disabled = true;
      this.opts.newThreadBtn.setAttribute(
        "aria-label",
        this.locale.threads.newThreadQuotaReachedAriaLabel(maxActiveThreads),
      );
    } else {
      this.opts.newThreadBtn.disabled = false;
      this.opts.newThreadBtn.removeAttribute("aria-label");
    }

    const grouped = groupThreadsByWork(
      data.records,
      activeWorkId,
      this.opts.searchInput.value,
      data.sourceNames,
      data.libraryWorks ?? [],
      activeRecord?.currentThread.pluginId ?? null,
    );

    const totalConflicts = data.records.filter(
      (r) => r.conflictOfThreadId !== null,
    ).length;
    const isEs = this.locale.langCode === "es";
    if (totalConflicts > 0) {
      this.opts.conflictBanner.hidden = false;
      this.opts.conflictBanner.textContent = isEs
        ? this.locale.threads.offlineConflictBanner(totalConflicts)
        : `${totalConflicts} thread(s) have an offline conflict copy — expand below to resolve.`;
    } else {
      this.opts.conflictBanner.hidden = true;
      this.opts.conflictBanner.textContent = "";
    }

    this.opts.currentSection.textContent = "";
    if (grouped.currentWork) {
      const h = doc.createElement("h3");
      h.className = "scope-heading";
      h.textContent = this.locale.threads.currentWorkHeading(
        grouped.currentWork.workTitle,
      );
      this.opts.currentSection.appendChild(h);
      const list = doc.createElement("div");
      list.className = "card-list";
      for (const rec of grouped.currentWork.threads) {
        list.appendChild(this.renderThreadCard(doc, rec, data));
      }
      this.opts.currentSection.appendChild(list);
    }

    this.opts.otherList.textContent = "";
    if (grouped.otherWorks.length === 0 && !grouped.currentWork) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = isEs
        ? "No hay hilos de escucha todavía. Abre una obra para crear uno."
        : "No reading threads yet. Open a work to create one.";
      this.opts.otherList.appendChild(p);
      return;
    }

    if (grouped.otherWorks.length > 0) {
      const h = doc.createElement("h3");
      h.className = "scope-heading";
      h.textContent = this.locale.threads.otherWorksHeading;
      this.opts.otherList.appendChild(h);
      for (const wg of grouped.otherWorks) {
        const wrap = doc.createElement("div");
        wrap.className = "thread-group";
        const details = doc.createElement("details");
        const hasConflict = wg.threads.some(
          (t) => t.conflictOfThreadId !== null,
        );
        if (hasConflict) {
          details.open = true;
        }
        const summary = doc.createElement("summary");
        summary.textContent = `${wg.workTitle} (${wg.threads.length})`;
        details.appendChild(summary);
        const list = doc.createElement("div");
        list.className = "card-list";
        for (const rec of wg.threads) {
          list.appendChild(this.renderThreadCard(doc, rec, data));
        }
        details.appendChild(list);
        wrap.appendChild(details);
        this.opts.otherList.appendChild(wrap);
      }
    }
  }
}
