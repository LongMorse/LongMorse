import { HttpStatusError } from "../adapters/http_client.js";
import {
  getSupportedLocalExtensions,
  resolvePluginsForFile,
} from "../adapters/local_import.js";
import { formatCompositeTitle, getLocale, type AppLocale } from "../core/i18n.js";
import { selectDefaultUnitNode } from "../core/playback.js";
import {
  getBrowseNodeAcquisition,
  isBrowseNodeLibraryEntry,
} from "../core/remote_catalog.js";
import type {
  AcquisitionMode,
  BootstrapPlugin,
  BrowseNode,
  BrowseResponse,
  CatalogNodeRecord,
  ContentOrigin,
  HelpDocument,
  LibraryWorkRecord,
  PluginMetadataRecord,
} from "../core/types.js";
import { renderHelpDocument } from "./help_renderer.js";
import {
  getSourceBrowseStrings,
  SourceBrowseControls,
} from "./source_browse_controls.js";

function isExpiredBrowseTokenError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const rec = err as { status?: unknown; code?: unknown };
  return rec.status === 410 && rec.code === "browse_token_expired";
}

export type NavSectionId = "library" | "sources" | "account" | "about";

/**
 * Resolves the offline cached unit matching a plugin browse node, if already downloaded/cached.
 */
export function findDownloadedUnitForBrowseNode(
  pluginId: string,
  node: BrowseNode,
  catalogNodes: readonly CatalogNodeRecord[],
): CatalogNodeRecord | null {
  if (node.kind === "group" && !isBrowseNodeLibraryEntry(node)) {
    return null;
  }
  if (node.kind === "unit") {
    const exact = catalogNodes.find(
      (c) =>
        c.pluginId === pluginId &&
        c.kind === "unit" &&
        Boolean(c.unitId) &&
        c.unitId === node.id,
    );
    if (exact) return exact;
    const pluginRefMatches = catalogNodes
      .filter(
        (c) =>
          c.pluginId === pluginId &&
          c.kind === "unit" &&
          Boolean(c.unitId) &&
          c.pluginRef === node.id,
      )
      .sort((a, b) => a.orderIndex - b.orderIndex);
    return selectDefaultUnitNode(pluginRefMatches);
  }
  const matches = catalogNodes
    .filter(
      (c) =>
        c.pluginId === pluginId &&
        c.kind === "unit" &&
        Boolean(c.unitId) &&
        (c.pluginRef === node.id || c.workId === node.workId),
    )
    .sort((a, b) => a.orderIndex - b.orderIndex);
  return selectDefaultUnitNode(matches);
}

export type GroupedBrowseEntry =
  | { kind: "single"; node: BrowseNode }
  | {
      kind: "duplicate-group";
      title: string;
      subtitle?: string;
      nodes: BrowseNode[];
    };

/** Formats an estimated archive byte size into a compact human-readable label. */
export function formatByteSizeEstimate(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeBrowseGroupPart(text: string | undefined): string {
  return (text ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractCompactNodeIdentifier(node: BrowseNode): string {
  const raw = (node.workId || node.id).trim();
  if (!raw) return "";
  const parts = raw.split("/").filter(Boolean);
  const seg = parts[parts.length - 1] ?? raw;
  if (/^\d+$/.test(seg)) {
    return `#${seg}`;
  }
  return seg.length > 24 ? seg.slice(0, 24) : seg;
}

function containsTokenFold(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(
    haystack,
  );
}

function formatBaseBrowseNodeMeta(
  node: BrowseNode,
  siblings?: readonly BrowseNode[],
): string {
  const parts: string[] = [];
  const detail = node.editionDetail?.trim() ?? "";
  if (detail) {
    parts.push(detail);
  }
  const edLabel = node.editionLabel?.trim() ?? "";
  if (edLabel && !detail.toLowerCase().includes(edLabel.toLowerCase())) {
    parts.push(edLabel);
  }
  const lang = node.language?.trim() ?? "";
  const langsDiffer =
    Boolean(siblings && siblings.length > 1) &&
    new Set(siblings!.map((s) => (s.language ?? "").trim().toLowerCase())).size > 1;
  const combinedText = `${detail} ${edLabel}`.trim();
  if (
    lang &&
    !containsTokenFold(combinedText, lang) &&
    (langsDiffer || (!detail && !edLabel))
  ) {
    parts.push(lang);
  }
  if (
    node.byteSizeEstimate &&
    node.byteSizeEstimate > 0 &&
    !/\b\d+(?:\.\d+)?\s*(?:KB|MB|B)\b/i.test(detail)
  ) {
    parts.push(formatByteSizeEstimate(node.byteSizeEstimate));
  }
  return parts.join(" · ");
}

/**
 * Builds a concise differentiator metadata string (`editionDetail`, `editionLabel`,
 * differing language, byte size, and a fallback source identifier when duplicate
 * siblings still have identical metadata).
 */
export function formatBrowseNodeMeta(
  node: BrowseNode,
  siblings?: readonly BrowseNode[],
): string {
  const base = formatBaseBrowseNodeMeta(node, siblings);
  if (siblings && siblings.length > 1) {
    const hasCollision = siblings.some(
      (s) => s !== node && formatBaseBrowseNodeMeta(s, siblings) === base,
    );
    if (hasCollision) {
      const idTag = extractCompactNodeIdentifier(node);
      if (idTag && !base.toLowerCase().includes(idTag.toLowerCase())) {
        return base ? `${base} · ${idTag}` : idTag;
      }
    }
  }
  return base;
}

/**
 * Groups leaf work nodes sharing normalized `(title, subtitle)` under collapsible
 * duplicate-work entries while preserving first-occurrence order and leaving
 * pure navigation folders untouched.
 */
export function groupDuplicateBrowseNodes(
  nodes: readonly BrowseNode[],
): GroupedBrowseEntry[] {
  const out: GroupedBrowseEntry[] = [];
  const indexByKey = new Map<string, number>();

  for (const node of nodes) {
    const isLeafWork = node.kind === "unit" || isBrowseNodeLibraryEntry(node);
    if (!isLeafWork) {
      out.push({ kind: "single", node });
      continue;
    }
    const key = `${normalizeBrowseGroupPart(node.title)}\u0000${normalizeBrowseGroupPart(node.subtitle)}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, out.length);
      out.push({ kind: "single", node });
      continue;
    }
    const cur = out[existingIdx]!;
    if (cur.kind === "single") {
      out[existingIdx] = {
        kind: "duplicate-group",
        title: cur.node.title,
        ...(cur.node.subtitle ? { subtitle: cur.node.subtitle } : {}),
        nodes: [cur.node, node],
      };
    } else {
      cur.nodes.push(node);
    }
  }
  return out;
}

export interface NavDrawerElements {
  drawer: HTMLElement;
  backdrop: HTMLElement;
  closeBtn: HTMLButtonElement;
  tabButtons: HTMLButtonElement[];
  panels: Record<NavSectionId, HTMLElement>;
  navAdminFooter?: HTMLElement;
}

export interface NavDrawerCallbacks {
  onOpenWork: (
    pluginId: string,
    workId: string,
    workTitle: string,
    unitId: string,
    pluginRef: string,
    origin: ContentOrigin,
    preserveThreadPosition?: boolean,
  ) => void;
  onDeleteWork: (workId: string, pluginId?: string) => void;
  onBrowsePlugin: (
    pluginId: string,
    parentId?: string,
    query?: string,
    noCache?: boolean,
    cursor?: string,
    scope?: string,
    fields?: Readonly<Record<string, string>>,
  ) => Promise<BrowseResponse>;
  onDownloadBrowseNode: (
    pluginId: string,
    node: BrowseNode,
    openAfterAdd?: boolean,
  ) => Promise<void>;
  onImportLocalFile: (pluginId: string, file: File) => Promise<void>;
  onLogin: (username: string, password: string) => Promise<void>;
  onLogout: () => Promise<void>;
  onChangePassword: (
    currentPassword: string,
    newPassword: string,
  ) => Promise<void>;
  onRegister?: (
    username: string,
    password: string,
    email: string,
  ) => Promise<void>;
  onVerifyEmail?: (token: string) => Promise<void>;
  onRequestPasswordReset?: (identifier: string) => Promise<void>;
  onConfirmPasswordReset?: (
    token: string,
    newPassword: string,
  ) => Promise<void>;
  onClearPendingAuthToken?: () => void;
  onSyncNow: () => Promise<void>;
}

export interface PluginHelpEntry {
  pluginId: string;
  displayName: string;
  doc: HelpDocument;
}

export interface PendingAuthLinkToken {
  mode: "verify" | "reset";
  token: string;
}

export interface NavDrawerState {
  plugins: readonly BootstrapPlugin[];
  catalogNodes: readonly CatalogNodeRecord[];
  libraryWorks?: readonly LibraryWorkRecord[];
  principal: { userId: string; username: string; role: string } | null;
  online: boolean;
  pendingOutboxCount: number;
  registrationEnabled?: boolean;
  pendingAuthToken?: PendingAuthLinkToken | null;
  coreHelp?: HelpDocument | null;
  pluginHelp?: readonly PluginHelpEntry[];
}

type AuthFormMode =
  | "signin"
  | "register"
  | "verify_paste"
  | "forgot"
  | "reset_paste";

export function extractAuthToken(raw: string, paramName: "verify" | "reset"): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    if (trimmed.includes("://") || trimmed.startsWith("/?") || trimmed.startsWith("?")) {
      const parsed = new URL(trimmed, "https://longmorse.local");
      const fromParam = parsed.searchParams.get(paramName);
      if (fromParam) return fromParam.trim();
    }
  } catch {
    // Fall back to treating input as a raw token.
  }
  const match = new RegExp(`[?&]${paramName}=([^&#\\s]+)`).exec(trimmed);
  return match?.[1] ? decodeURIComponent(match[1]).trim() : trimmed;
}

export class NavDrawerController {
  private activeSection: NavSectionId = "library";
  private state: NavDrawerState | null = null;
  private activeSourceId: string | null = null;
  private browseParentStack: Array<{ id?: string; label: string }> = [];
  private browseNodes: BrowseNode[] = [];
  private browseNextCursor: string | null = null;
  private browseLoading = false;
  private browseLoadingMore = false;
  private browseError: string | null = null;
  private browseLoadMoreError: string | null = null;
  private browseStale = false;
  private browseRequestSeq = 0;
  private readonly browseControls: SourceBrowseControls;
  private collisionFile: { file: File; candidates: BootstrapPlugin[] } | null = null;
  private locale: AppLocale = getLocale("en");
  private authMode: AuthFormMode = "signin";
  private authStatusMsg: string | null = null;
  private authErrorMsg: string | null = null;
  private lastLoginUsername = "";

  constructor(
    private readonly el: NavDrawerElements,
    private readonly cb: NavDrawerCallbacks,
  ) {
    this.browseControls = new SourceBrowseControls(
      {
        onSearch: (scope, query, fields) => {
          if (!this.activeSourceId) return;
          void this.loadBrowse(
            this.activeSourceId,
            undefined,
            query,
            false,
            undefined,
            scope,
            fields,
            false,
          );
        },
        onSelectFacet: (nodeId) => {
          if (!this.activeSourceId) return;
          if (nodeId) {
            void this.loadBrowse(
              this.activeSourceId,
              nodeId,
              undefined,
              false,
              undefined,
              undefined,
              undefined,
              true,
            );
            return;
          }
          const st = this.browseControls.getState();
          if (this.browseControls.hasSubmittedSearch()) {
            void this.loadBrowse(
              this.activeSourceId,
              undefined,
              st.submittedQuery,
              false,
              undefined,
              st.activeScopeId ?? undefined,
              st.submittedFields,
              false,
            );
            return;
          }
          const topCrumb =
            this.browseParentStack[this.browseParentStack.length - 1];
          void this.loadBrowse(
            this.activeSourceId,
            topCrumb?.id,
            "",
            false,
            undefined,
            undefined,
            undefined,
            false,
          );
        },
        onReset: () => {
          this.returnToFeedRoot(false);
        },
        onReturnToFeedRoot: () => {
          this.returnToFeedRoot(true);
        },
      },
      this.locale,
    );
    this.el.closeBtn.addEventListener("click", () => this.close());
    this.el.backdrop.addEventListener("click", () => this.close());
    for (const btn of this.el.tabButtons) {
      btn.addEventListener("click", () => {
        const sec = btn.dataset["navSection"] as NavSectionId | undefined;
        if (sec) this.selectSection(sec);
      });
    }
  }

  open(state: NavDrawerState, section: NavSectionId = this.activeSection): void {
    this.state = state;
    this.syncAdminFooterVisibility(state);
    this.el.drawer.hidden = false;
    this.el.backdrop.hidden = false;
    this.selectSection(section);
    this.el.closeBtn.focus();
  }

  update(state: NavDrawerState): void {
    this.state = state;
    this.syncAdminFooterVisibility(state);
    if (!this.el.drawer.hidden) {
      this.renderActiveSection();
    }
  }

  private syncAdminFooterVisibility(state: NavDrawerState): void {
    if (this.el.navAdminFooter) {
      this.el.navAdminFooter.hidden = state.principal?.role !== "admin";
    }
  }

  close(): void {
    this.el.drawer.hidden = true;
    this.el.backdrop.hidden = true;
  }

  isOpen(): boolean {
    return !this.el.drawer.hidden;
  }

  setLocale(locale: AppLocale): void {
    this.locale = locale;
    this.browseControls.setLocale(locale);
    if (!this.el.drawer.hidden) {
      this.renderActiveSection();
    }
  }

  selectSection(section: NavSectionId): void {
    this.activeSection = section;
    for (const btn of this.el.tabButtons) {
      btn.classList.toggle("is-active", btn.dataset["navSection"] === section);
    }
    for (const [key, panel] of Object.entries(this.el.panels) as Array<
      [NavSectionId, HTMLElement]
    >) {
      panel.hidden = key !== section;
    }
    if (section === "sources" && this.browseStale && this.activeSourceId) {
      this.reloadCurrentBrowse();
      return;
    }
    this.renderActiveSection();
  }

  /**
   * Marks active Source browse results stale after variant/language setting changes,
   * refreshing immediately if the Sources view is open or on next open/tab switch.
   */
  invalidateBrowseCache(): void {
    if (!this.activeSourceId) {
      return;
    }
    if (!this.el.drawer.hidden && this.activeSection === "sources") {
      this.reloadCurrentBrowse();
      return;
    }
    this.browseStale = true;
  }

  private returnToFeedRoot(fullReset: boolean): void {
    if (!this.activeSourceId) {
      return;
    }
    const targetIdx = this.browseParentStack.length > 1 ? 1 : 0;
    const targetCrumb = this.browseParentStack[targetIdx];
    this.browseParentStack = this.browseParentStack.slice(0, targetIdx + 1);
    if (fullReset) {
      this.browseControls.reset();
    }
    void this.loadBrowse(
      this.activeSourceId,
      targetCrumb?.id,
      "",
      false,
      undefined,
      undefined,
      undefined,
      false,
    );
  }

  private resolveCurrentBrowseArgs(): {
    parentId?: string;
    query: string;
    scope?: string;
    fields?: Record<string, string>;
    isFacet: boolean;
  } {
    const st = this.browseControls.getState();
    if (st.activeFacetNodeId) {
      return {
        parentId: st.activeFacetNodeId,
        query: "",
        isFacet: true,
      };
    }
    if (this.browseControls.hasSubmittedSearch()) {
      return {
        parentId: undefined,
        query: st.submittedQuery,
        scope: st.activeScopeId ?? undefined,
        fields: st.submittedFields,
        isFacet: false,
      };
    }
    const topCrumb = this.browseParentStack[this.browseParentStack.length - 1];
    return {
      parentId: topCrumb?.id,
      query: "",
      isFacet: false,
    };
  }

  private reloadCurrentBrowse(): void {
    if (!this.activeSourceId) {
      return;
    }
    this.browseStale = false;
    const args = this.resolveCurrentBrowseArgs();
    void this.loadBrowse(
      this.activeSourceId,
      args.parentId,
      args.query,
      false,
      undefined,
      args.scope,
      args.fields,
      args.isFacet,
    );
  }

  private renderActiveSection(): void {
    const st = this.state;
    if (!st) return;
    const panel = this.el.panels[this.activeSection];
    const doc = panel.ownerDocument;
    panel.textContent = "";

    if (this.activeSection === "library") {
      this.renderLibrary(doc, panel, st);
    } else if (this.activeSection === "sources") {
      this.renderSources(doc, panel, st);
    } else if (this.activeSection === "account") {
      this.renderAccount(doc, panel, st);
    } else {
      this.renderAbout(doc, panel, st);
    }
  }

  private renderLibrary(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
  ): void {
    const worksMap = new Map<
      string,
      {
        workId: string;
        workTitle: string;
        pluginId: string;
        origin: ContentOrigin;
        acquisition: AcquisitionMode;
        editionLabel?: string;
        firstUnit: CatalogNodeRecord | null;
        unitCount: number;
      }
    >();

    if (st.libraryWorks && st.libraryWorks.length > 0) {
      for (const lw of st.libraryWorks) {
        worksMap.set(`${lw.pluginId}::${lw.workId}`, {
          workId: lw.workId,
          workTitle: lw.workTitle,
          pluginId: lw.pluginId,
          origin: lw.origin,
          acquisition: lw.acquisition,
          ...(lw.editionLabel ? { editionLabel: lw.editionLabel } : {}),
          firstUnit: null,
          unitCount: 0,
        });
      }
    }

    for (const node of st.catalogNodes) {
      const key = `${node.pluginId}::${node.workId}`;
      let w = worksMap.get(key);
      if (!w) {
        w = {
          workId: node.workId,
          workTitle: node.workTitle,
          pluginId: node.pluginId,
          origin: node.origin,
          acquisition: "download",
          firstUnit: null,
          unitCount: 0,
        };
        worksMap.set(key, w);
      }
      if (node.kind === "unit" && node.unitId) {
        w.unitCount += 1;
        const nodeRole = node.role ?? "bodymatter";
        if (
          !w.firstUnit ||
          ((w.firstUnit.role ?? "bodymatter") !== "bodymatter" &&
            nodeRole === "bodymatter")
        ) {
          w.firstUnit = node;
        }
      }
    }

    const isEs = this.locale.langCode === "es";
    if (worksMap.size === 0) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = isEs
        ? "Tu biblioteca está vacía. Añade obras desde Fuentes o importa un documento local."
        : "Your library is empty. Add from Sources or import a local document.";
      panel.appendChild(p);
      return;
    }

    const list = doc.createElement("div");
    list.className = "card-list";
    for (const w of worksMap.values()) {
      const card = doc.createElement("div");
      card.className = "card-item";
      const titleRow = doc.createElement("div");
      titleRow.className = "card-item-row card-item-row-nowrap";
      const title = doc.createElement("strong");
      title.className = "card-item-title";
      title.textContent = `${w.workTitle}${w.origin === "local" ? " (Local)" : ""}`;

      const statusIcon = doc.createElement("span");
      statusIcon.className = "work-status-icon";
      statusIcon.setAttribute("role", "img");
      const isOfflineFull = w.origin === "local" || w.acquisition === "download";
      statusIcon.textContent = isOfflineFull ? "✓" : "☁";
      statusIcon.setAttribute(
        "aria-label",
        isOfflineFull
          ? isEs
            ? "Disponible sin conexión"
            : "Available offline"
          : isEs
            ? "En línea — guarda secciones leídas"
            : "Online — caches read sections",
      );
      titleRow.append(title, statusIcon);

      const info = doc.createElement("span");
      info.className = "field-help";
      info.textContent = `${w.unitCount} ${isEs ? "sección(es)" : "section(s)"}`;
      const row = doc.createElement("div");
      row.className = "banner-actions";

      if (w.firstUnit && w.firstUnit.unitId) {
        const openBtn = doc.createElement("button");
        openBtn.type = "button";
        openBtn.className = "primary-btn";
        openBtn.textContent = isEs ? "Abrir" : "Open";
        const u = w.firstUnit;
        openBtn.addEventListener("click", () => {
          this.close();
          this.cb.onOpenWork(
            u.pluginId,
            u.workId,
            u.workTitle,
            u.unitId!,
            u.pluginRef,
            u.origin,
            true,
          );
        });
        row.appendChild(openBtn);
      }

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = isEs ? "Quitar" : "Remove";
      delBtn.addEventListener("click", () =>
        this.cb.onDeleteWork(w.workId, w.pluginId),
      );
      row.appendChild(delBtn);

      card.append(titleRow, info, row);
      list.appendChild(card);
    }
    panel.appendChild(list);
  }

  private renderSources(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
  ): void {
    const isEs = this.locale.langCode === "es";
    const localCard = doc.createElement("div");
    localCard.className = "card-item";
    const localHeading = doc.createElement("strong");
    localHeading.textContent = isEs
      ? "Importar documento local"
      : "Import local document";
    localCard.appendChild(localHeading);

    const metaPlugins: PluginMetadataRecord[] = st.plugins.map((p) => ({
      pluginId: p.id,
      displayName: p.displayName,
      status: p.status,
      ...(p.capabilities ? { capabilities: p.capabilities } : {}),
      ...(p.settingsSchema ? { settingsSchema: p.settingsSchema } : {}),
      ...(p.clientPlugin ? { clientPlugin: p.clientPlugin } : {}),
    }));
    const exts = getSupportedLocalExtensions(metaPlugins);
    if (exts.length === 0) {
      const note = doc.createElement("p");
      note.className = "field-help";
      note.textContent = isEs
        ? "Ninguna Fuente activa admite extensiones locales."
        : "No ready Sources advertise local file extensions.";
      localCard.appendChild(note);
    } else {
      const row = doc.createElement("div");
      row.className = "field-row";
      const lbl = doc.createElement("label");
      lbl.htmlFor = "local-file-import-input";
      lbl.textContent = `${isEs ? "Elegir archivo" : "Choose file"} (${exts.join(", ")})`;
      const input = doc.createElement("input");
      input.id = "local-file-import-input";
      input.type = "file";
      input.accept = exts.join(",");
      input.addEventListener("change", () => {
        const file = input.files?.[0];
        if (!file) return;
        const matchedMeta = resolvePluginsForFile(file.name, metaPlugins);
        const candidates = st.plugins.filter((p) =>
          matchedMeta.some((m) => m.pluginId === p.id),
        );
        if (candidates.length === 1 && candidates[0]) {
          this.collisionFile = null;
          void this.cb.onImportLocalFile(candidates[0].id, file);
        } else if (candidates.length > 1) {
          this.collisionFile = { file, candidates };
          this.renderActiveSection();
        }
      });
      row.append(lbl, input);
      localCard.appendChild(row);
    }

    if (this.collisionFile) {
      const { file, candidates } = this.collisionFile;
      const box = doc.createElement("div");
      box.className = "card-item";
      const msg = doc.createElement("p");
      msg.textContent = `Multiple Sources support "${file.name}". Choose one:`;
      box.appendChild(msg);
      const btns = doc.createElement("div");
      btns.className = "banner-actions";
      for (const cand of candidates) {
        const b = doc.createElement("button");
        b.type = "button";
        b.textContent = cand.displayName;
        b.addEventListener("click", () => {
          this.collisionFile = null;
          this.renderActiveSection();
          void this.cb.onImportLocalFile(cand.id, file);
        });
        btns.appendChild(b);
      }
      box.appendChild(btns);
      localCard.appendChild(box);
    }
    panel.appendChild(localCard);

    const h = doc.createElement("h3");
    h.className = "scope-heading";
    h.textContent = "Available Sources";
    panel.appendChild(h);

    if (st.plugins.length === 0) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = "No Sources available.";
      panel.appendChild(p);
      return;
    }

    const srcList = doc.createElement("div");
    srcList.className = "card-list";
    for (const p of st.plugins) {
      const card = doc.createElement("div");
      card.className = "card-item";
      const top = doc.createElement("div");
      top.className = "card-item-row";
      const name = doc.createElement("strong");
      name.textContent = p.displayName;
      const status = doc.createElement("span");
      status.className = "field-help";
      status.textContent = p.status === "ready" ? "Ready" : p.status;
      top.append(name, status);
      card.appendChild(top);

      if (p.status === "ready" && p.capabilities?.browse) {
        const isActive = this.activeSourceId === p.id;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.textContent = isActive ? "Refresh catalog" : "Browse Source";
        btn.addEventListener("click", () => {
          if (isActive) {
            const args = this.resolveCurrentBrowseArgs();
            void this.loadBrowse(
              p.id,
              args.parentId,
              args.query,
              true,
              undefined,
              args.scope,
              args.fields,
              args.isFacet,
            );
            return;
          }
          this.activeSourceId = p.id;
          this.browseParentStack = [{ label: p.displayName }];
          this.browseControls.reset();
          this.browseControls.setDefaultContext(
            Boolean(p.capabilities?.search),
            p.displayName,
            true,
          );
          void this.loadBrowse(p.id, undefined, "", false);
        });
        card.appendChild(btn);
      }
      srcList.appendChild(card);
    }
    panel.appendChild(srcList);

    if (this.activeSourceId) {
      this.renderBrowseResults(doc, panel, st);
    }
  }

  private openBrowseFolder(pluginId: string, nodeId: string, label: string): void {
    this.browseControls.reset();
    this.browseParentStack.push({ id: nodeId, label });
    void this.loadBrowse(pluginId, nodeId, "");
  }

  private async loadBrowse(
    pluginId: string,
    parentId?: string,
    query?: string,
    noCache = false,
    cursor?: string,
    scope?: string,
    fields?: Readonly<Record<string, string>>,
    isFacetNavigation = false,
  ): Promise<void> {
    if (cursor && (this.browseLoading || this.browseLoadingMore)) {
      return;
    }
    const seq = ++this.browseRequestSeq;
    const isLoadMore = Boolean(cursor);
    if (isLoadMore) {
      this.browseLoadingMore = true;
      this.browseLoadMoreError = null;
    } else {
      this.browseLoading = true;
      this.browseLoadingMore = false;
      this.browseError = null;
      this.browseLoadMoreError = null;
      this.browseNextCursor = null;
      this.browseStale = false;
      this.browseControls.setExpiredTokenError(false);
    }
    this.renderActiveSection();
    try {
      const hasFields = fields !== undefined && Object.keys(fields).length > 0;
      const res =
        scope !== undefined || hasFields
          ? await this.cb.onBrowsePlugin(
              pluginId,
              parentId,
              query,
              noCache,
              cursor || undefined,
              scope,
              fields,
            )
          : await this.cb.onBrowsePlugin(
              pluginId,
              parentId,
              query,
              noCache,
              cursor || undefined,
            );
      if (seq !== this.browseRequestSeq) return;
      if (isLoadMore) {
        const seen = new Set(this.browseNodes.map((n) => n.id));
        const added = res.nodes.filter((n) => !seen.has(n.id));
        this.browseNodes = [...this.browseNodes, ...added];
      } else {
        this.browseNodes = res.nodes;
      }
      this.browseNextCursor = res.nextCursor || null;

      const plugin = this.state?.plugins.find((p) => p.id === pluginId);
      const atRoot =
        this.browseParentStack.length <= 1 &&
        !this.browseControls.hasSubmittedSearch();
      const preserveFacet =
        isFacetNavigation ||
        (isLoadMore && Boolean(this.browseControls.getState().activeFacetNodeId));
      this.browseControls.syncResponse(res, {
        atRoot,
        isFacetNavigation: preserveFacet,
        locale: this.locale,
        manifestSearchSupported: Boolean(plugin?.capabilities?.search),
        fallbackLabel: plugin?.displayName ?? "",
      });
    } catch (err) {
      if (seq !== this.browseRequestSeq) return;
      if (isExpiredBrowseTokenError(err)) {
        this.browseControls.setExpiredTokenError(true);
        if (isLoadMore) {
          this.browseLoadMoreError = null;
        } else {
          this.browseError = null;
          this.browseNodes = [];
          this.browseNextCursor = null;
        }
      } else if (isLoadMore) {
        this.browseLoadMoreError =
          err instanceof Error ? err.message : "Failed to load more items.";
      } else {
        this.browseError =
          err instanceof Error ? err.message : "Failed to load catalog.";
        this.browseNodes = [];
        this.browseNextCursor = null;
      }
    } finally {
      if (seq === this.browseRequestSeq) {
        if (isLoadMore) {
          this.browseLoadingMore = false;
        } else {
          this.browseLoading = false;
        }
        this.renderActiveSection();
      }
    }
  }

  private renderBrowseResults(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
  ): void {
    const plugin = st.plugins.find((p) => p.id === this.activeSourceId);
    if (!plugin) return;

    const box = doc.createElement("div");
    box.className = "card-item";

    const bc = doc.createElement("div");
    bc.className = "breadcrumb-row";
    this.browseParentStack.forEach((crumb, idx) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = crumb.label;
      btn.addEventListener("click", () => {
        this.browseControls.reset();
        this.browseParentStack = this.browseParentStack.slice(0, idx + 1);
        void this.loadBrowse(plugin.id, crumb.id, "");
      });
      bc.appendChild(btn);
    });
    box.appendChild(bc);

    this.browseControls.setLocale(this.locale);
    this.browseControls.setDefaultContext(
      Boolean(plugin.capabilities?.search),
      plugin.displayName,
      this.browseParentStack.length <= 1 &&
        !this.browseControls.hasSubmittedSearch(),
    );
    const controlsHost = doc.createElement("div");
    this.browseControls.render(controlsHost);
    if (controlsHost.firstChild) {
      box.appendChild(controlsHost);
    }

    if (this.browseLoading) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = "Loading…";
      box.appendChild(p);
    } else if (this.browseError) {
      const p = doc.createElement("p");
      p.className = "field-error";
      p.textContent = this.browseError;
      box.appendChild(p);
    } else {
      const isEs = this.locale.langCode === "es";
      if (this.browseNodes.length === 0) {
        const p = doc.createElement("p");
        p.className = "field-help";
        p.textContent = this.browseNextCursor
          ? getSourceBrowseStrings(this.locale).emptyPageNotice
          : "No items found.";
        box.appendChild(p);
      } else {
        const grouped = groupDuplicateBrowseNodes(this.browseNodes);
        const expandByDefault = grouped.length === 1;
        for (const entry of grouped) {
          if (entry.kind === "single") {
            box.appendChild(
              this.renderBrowseRow(doc, plugin, entry.node, st, isEs, {
                primaryLabel: formatCompositeTitle(
                  entry.node.title,
                  entry.node.subtitle,
                ),
                metaText: formatBrowseNodeMeta(entry.node),
              }),
            );
            continue;
          }

          const details = doc.createElement("details");
          details.className = "browse-dup-group";
          if (expandByDefault) {
            details.open = true;
            details.setAttribute("open", "");
          }
          const summary = doc.createElement("summary");
          summary.className = "browse-dup-summary";

          const titleSpan = doc.createElement("span");
          titleSpan.className = "card-item-title";
          titleSpan.textContent = formatCompositeTitle(
            entry.title,
            entry.subtitle,
          );
          const countSpan = doc.createElement("span");
          countSpan.className = "field-help browse-dup-count";
          countSpan.textContent = isEs
            ? `${entry.nodes.length} ediciones`
            : `${entry.nodes.length} editions`;
          summary.append(titleSpan, countSpan);
          details.appendChild(summary);

          const dupList = doc.createElement("div");
          dupList.className = "browse-dup-list";
          for (const child of entry.nodes) {
            dupList.appendChild(
              this.renderBrowseRow(doc, plugin, child, st, isEs, {
                primaryLabel: formatBrowseNodeMeta(child, entry.nodes),
                metaText: "",
              }),
            );
          }
          details.appendChild(dupList);
          box.appendChild(details);
        }
      }

      if (this.browseLoadMoreError) {
        const errP = doc.createElement("p");
        errP.className = "field-error";
        errP.textContent = this.browseLoadMoreError;
        box.appendChild(errP);
      }

      if (this.browseNextCursor) {
        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.disabled = this.browseLoadingMore;
        moreBtn.textContent = this.browseLoadingMore
          ? isEs
            ? "Cargando…"
            : "Loading…"
          : isEs
            ? "Cargar más"
            : "Load more";
        const nextCursor = this.browseNextCursor;
        const args = this.resolveCurrentBrowseArgs();
        moreBtn.addEventListener("click", () => {
          void this.loadBrowse(
            plugin.id,
            args.parentId,
            args.query,
            false,
            nextCursor,
            args.scope,
            args.fields,
            args.isFacet,
          );
        });
        box.appendChild(moreBtn);
      }
    }

    panel.appendChild(box);
  }

  private renderBrowseRow(
    doc: Document,
    plugin: BootstrapPlugin,
    node: BrowseNode,
    st: NavDrawerState,
    isEs: boolean,
    opts: { primaryLabel: string; metaText: string },
  ): HTMLElement {
    const item = doc.createElement("div");
    item.className = "card-item-row card-item-row-nowrap";
    const lbl = doc.createElement("span");
    lbl.className = "card-item-title";
    if (!opts.metaText) {
      lbl.textContent = opts.primaryLabel;
    } else {
      const heading = doc.createElement("span");
      heading.className = "browse-item-heading";
      heading.textContent = opts.primaryLabel;
      const meta = doc.createElement("span");
      meta.className = "field-help browse-item-meta";
      meta.textContent = opts.metaText;
      lbl.append(heading, meta);
    }
    item.appendChild(lbl);

    const isLibEntry = isBrowseNodeLibraryEntry(node);
    const acq = getBrowseNodeAcquisition(node);
    const addedWork = st.libraryWorks?.find(
      (w) => w.pluginId === plugin.id && w.workId === node.workId,
    );
    const downloaded = findDownloadedUnitForBrowseNode(
      plugin.id,
      node,
      st.catalogNodes,
    );
    const actionGroup = doc.createElement("div");
    actionGroup.className = "banner-actions";

    if (node.kind === "group" && !isLibEntry) {
      const browseBtn = doc.createElement("button");
      browseBtn.type = "button";
      browseBtn.textContent = isEs ? "Explorar" : "Browse";
      browseBtn.addEventListener("click", () => {
        this.openBrowseFolder(plugin.id, node.id, node.title);
      });
      actionGroup.appendChild(browseBtn);
    } else if (node.kind === "group" && isLibEntry) {
      if (addedWork || downloaded) {
        if (downloaded && downloaded.unitId) {
          const openBtn = doc.createElement("button");
          openBtn.type = "button";
          openBtn.className = "primary-btn";
          openBtn.textContent = isEs ? "Abrir" : "Open";
          const targetUnitId = downloaded.unitId;
          openBtn.addEventListener("click", () => {
            this.close();
            this.cb.onOpenWork(
              downloaded.pluginId,
              downloaded.workId,
              downloaded.workTitle,
              targetUnitId,
              downloaded.pluginRef,
              downloaded.origin,
              true,
            );
          });
          actionGroup.appendChild(openBtn);
        }
      } else {
        actionGroup.appendChild(
          this.createAddBrowseButton(doc, plugin.id, node, isEs),
        );
      }
      const browseBtn = doc.createElement("button");
      browseBtn.type = "button";
      browseBtn.textContent = isEs ? "Explorar" : "Browse";
      browseBtn.addEventListener("click", () => {
        this.openBrowseFolder(plugin.id, node.id, node.title);
      });
      actionGroup.appendChild(browseBtn);
    } else if (acq === "on-demand" && !isLibEntry) {
      const openBtn = doc.createElement("button");
      openBtn.type = "button";
      openBtn.className = "primary-btn";
      openBtn.textContent = isEs ? "Abrir" : "Open";
      openBtn.addEventListener("click", () => {
        void this.cb.onDownloadBrowseNode(plugin.id, node, true);
      });
      actionGroup.appendChild(openBtn);
    } else if (downloaded && downloaded.unitId) {
      const openBtn = doc.createElement("button");
      openBtn.type = "button";
      openBtn.className = "primary-btn";
      openBtn.textContent = isEs ? "Abrir" : "Open";
      const targetUnitId = downloaded.unitId;
      openBtn.addEventListener("click", () => {
        this.close();
        this.cb.onOpenWork(
          downloaded.pluginId,
          downloaded.workId,
          downloaded.workTitle,
          targetUnitId,
          downloaded.pluginRef,
          downloaded.origin,
          isLibEntry,
        );
      });
      actionGroup.appendChild(openBtn);
    } else {
      actionGroup.appendChild(
        this.createAddBrowseButton(doc, plugin.id, node, isEs),
      );
    }

    item.appendChild(actionGroup);
    return item;
  }

  private createAddBrowseButton(
    doc: Document,
    pluginId: string,
    node: BrowseNode,
    isEs: boolean,
  ): HTMLButtonElement {
    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    const idleLabel = isEs ? "Añadir" : "Add";
    addBtn.textContent = idleLabel;
    addBtn.addEventListener("click", () => {
      addBtn.disabled = true;
      addBtn.textContent = isEs ? "Añadiendo…" : "Adding…";
      void this.cb.onDownloadBrowseNode(pluginId, node, false).finally(() => {
        if (addBtn.isConnected) {
          addBtn.disabled = false;
          addBtn.textContent = idleLabel;
        }
      });
    });
    return addBtn;
  }

  private renderAccount(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
  ): void {
    const isEs = this.locale.langCode === "es";
    const syncInfo = doc.createElement("p");
    syncInfo.className = "field-help";
    syncInfo.textContent = isEs
      ? `Estado: ${st.online ? "En línea" : "Sin conexión"} · Cambios pendientes: ${st.pendingOutboxCount}`
      : `Status: ${st.online ? "Online" : "Offline"} · Pending sync operations: ${st.pendingOutboxCount}`;
    panel.appendChild(syncInfo);

    if (st.pendingAuthToken) {
      this.renderPendingAuthLink(doc, panel, st, st.pendingAuthToken, isEs);
      return;
    }

    if (st.principal) {
      const who = doc.createElement("p");
      who.textContent = isEs
        ? `Sesión iniciada como ${st.principal.username}`
        : `Signed in as ${st.principal.username}`;
      panel.appendChild(who);

      const syncBtn = doc.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "primary-btn";
      const idleSyncLabel = isEs ? "Sincronizar ahora" : "Sync now";
      syncBtn.textContent = idleSyncLabel;
      syncBtn.addEventListener("click", () => {
        syncBtn.disabled = true;
        syncBtn.textContent = isEs ? "Sincronizando…" : "Syncing…";
        void this.cb.onSyncNow().finally(() => {
          if (syncBtn.isConnected) {
            syncBtn.disabled = false;
            syncBtn.textContent = idleSyncLabel;
          }
        });
      });

      const logoutBtn = doc.createElement("button");
      logoutBtn.type = "button";
      logoutBtn.textContent = isEs ? "Cerrar sesión" : "Sign out";
      logoutBtn.addEventListener("click", () => void this.cb.onLogout());

      const row = doc.createElement("div");
      row.className = "banner-actions";
      row.append(syncBtn, logoutBtn);
      panel.appendChild(row);

      const h = doc.createElement("h3");
      h.className = "scope-heading";
      h.textContent = isEs ? "Cambiar contraseña" : "Change password";
      panel.appendChild(h);

      const form = doc.createElement("form");
      form.className = "card-list";
      const curInput = doc.createElement("input");
      curInput.type = "password";
      curInput.placeholder = isEs ? "Contraseña actual" : "Current password";
      curInput.autocomplete = "current-password";
      curInput.required = true;
      const newInput = doc.createElement("input");
      newInput.type = "password";
      newInput.placeholder = isEs
        ? "Nueva contraseña (mín. 12 caracteres)"
        : "New password (min 12 characters)";
      newInput.autocomplete = "new-password";
      newInput.required = true;
      const submitBtn = doc.createElement("button");
      submitBtn.type = "submit";
      submitBtn.textContent = isEs ? "Actualizar contraseña" : "Update password";
      form.append(curInput, newInput, submitBtn);
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        void this.cb.onChangePassword(curInput.value, newInput.value);
      });
      panel.appendChild(form);
      return;
    }

    const regEnabled = Boolean(st.registrationEnabled);
    if (!regEnabled) {
      this.authMode = "signin";
    }

    if (regEnabled) {
      const tabs = doc.createElement("div");
      tabs.className = "auth-mode-tabs";
      tabs.setAttribute("role", "tablist");
      const defs: Array<{ mode: AuthFormMode; label: string; active: boolean }> = [
        {
          mode: "signin",
          label: this.locale.staticText["auth-signin-btn"] ?? "Sign in",
          active: this.authMode === "signin",
        },
        {
          mode: "register",
          label: isEs ? "Crear cuenta" : "Create account",
          active: this.authMode === "register" || this.authMode === "verify_paste",
        },
        {
          mode: "forgot",
          label: isEs ? "Olvidé mi contraseña" : "Forgot password",
          active: this.authMode === "forgot" || this.authMode === "reset_paste",
        },
      ];
      for (const d of defs) {
        const b = doc.createElement("button");
        b.type = "button";
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(d.active));
        b.textContent = d.label;
        b.addEventListener("click", () => {
          this.authMode = d.mode;
          this.authStatusMsg = null;
          this.authErrorMsg = null;
          this.renderActiveSection();
        });
        tabs.appendChild(b);
      }
      panel.appendChild(tabs);
    }

    if (this.authStatusMsg) {
      const msg = doc.createElement("p");
      msg.className = "auth-status-msg";
      msg.setAttribute("role", "status");
      msg.textContent = this.authStatusMsg;
      panel.appendChild(msg);
    }
    if (this.authErrorMsg) {
      const errEl = doc.createElement("p");
      errEl.className = "auth-error-msg";
      errEl.setAttribute("role", "alert");
      errEl.textContent = this.authErrorMsg;
      panel.appendChild(errEl);
    }

    if (this.authMode === "register" && regEnabled) {
      this.renderRegisterForm(doc, panel, isEs);
      return;
    }
    if (this.authMode === "verify_paste" && regEnabled) {
      this.renderVerifyPasteForm(doc, panel, isEs);
      return;
    }
    if (this.authMode === "forgot" && regEnabled) {
      this.renderForgotForm(doc, panel, isEs);
      return;
    }
    if (this.authMode === "reset_paste" && regEnabled) {
      this.renderResetPasteForm(doc, panel, isEs);
      return;
    }

    const form = doc.createElement("form");
    form.className = "card-list";

    const uRow = doc.createElement("div");
    uRow.className = "field-row";
    const uLbl = doc.createElement("label");
    uLbl.htmlFor = "login-username";
    uLbl.textContent = isEs ? "Usuario" : "Username";
    const uInput = doc.createElement("input");
    uInput.id = "login-username";
    uInput.type = "text";
    uInput.autocomplete = "username";
    uInput.required = true;
    uInput.value = this.lastLoginUsername;
    uRow.append(uLbl, uInput);

    const pRow = doc.createElement("div");
    pRow.className = "field-row";
    const pLbl = doc.createElement("label");
    pLbl.htmlFor = "login-password";
    pLbl.textContent = isEs ? "Contraseña" : "Password";
    const pInput = doc.createElement("input");
    pInput.id = "login-password";
    pInput.type = "password";
    pInput.autocomplete = "current-password";
    pInput.required = true;
    pRow.append(pLbl, pInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    const idleLabel = this.locale.staticText["auth-signin-btn"] ?? "Sign in";
    submit.textContent = idleLabel;

    form.append(uRow, pRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const username = uInput.value.trim();
      this.lastLoginUsername = username;
      this.authErrorMsg = null;
      this.authStatusMsg = null;
      submit.disabled = true;
      submit.textContent = isEs ? "Iniciando sesión…" : "Signing in…";
      void this.cb.onLogin(username, pInput.value).then(
        () => {
          this.lastLoginUsername = "";
        },
        (err: unknown) => {
          if (err instanceof HttpStatusError && err.status === 401 && err.code === "invalid_credentials") {
            this.authErrorMsg = isEs
              ? "Usuario o contraseña incorrectos."
              : "Incorrect username or password.";
          } else if (err instanceof HttpStatusError && err.status === 403 && err.code === "email_not_verified") {
            this.authErrorMsg = isEs
              ? "Verifica tu correo antes de iniciar sesión. Pega tu token o vuelve a enviar Crear cuenta con el mismo usuario y correo para reenviarlo (se conserva tu contraseña original)."
              : "Please verify your email before signing in. Paste your token or re-submit Create account with the same username and email to resend (your original password is kept).";
          } else {
            this.authErrorMsg = err instanceof Error ? err.message : String(err);
          }
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private renderPendingAuthLink(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
    pending: PendingAuthLinkToken,
    isEs: boolean,
  ): void {
    if (this.authErrorMsg) {
      const errEl = doc.createElement("p");
      errEl.className = "auth-error-msg";
      errEl.setAttribute("role", "alert");
      errEl.textContent = this.authErrorMsg;
      panel.appendChild(errEl);
    }

    if (pending.mode === "verify") {
      const p = doc.createElement("p");
      p.textContent = isEs
        ? "Confirma tu dirección de correo electrónico para activar tu cuenta."
        : "Confirm your email address to activate your account.";
      panel.appendChild(p);
      if (st.principal) {
        const notice = doc.createElement("p");
        notice.className = "auth-status-msg";
        notice.textContent = isEs
          ? `Sesión activa como ${st.principal.username}. Confirmar cambiará la cuenta activa.`
          : `Currently signed in as ${st.principal.username}. Confirming will switch the active account.`;
        panel.appendChild(notice);
      }
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "primary-btn";
      btn.textContent = isEs ? "Confirmar correo" : "Confirm email";
      btn.addEventListener("click", () => {
        if (!this.cb.onVerifyEmail) return;
        this.authErrorMsg = null;
        void this.cb.onVerifyEmail(pending.token).then(
          () => {
            this.authStatusMsg = null;
            this.authMode = "signin";
            this.cb.onClearPendingAuthToken?.();
          },
          (err: unknown) => {
            this.authErrorMsg = this.formatTokenError(err, isEs);
            this.renderActiveSection();
          },
        );
      });
      const cancel = doc.createElement("button");
      cancel.type = "button";
      cancel.textContent = isEs ? "Cancelar" : "Cancel";
      cancel.addEventListener("click", () => {
        this.authErrorMsg = null;
        this.cb.onClearPendingAuthToken?.();
        this.renderActiveSection();
      });
      const row = doc.createElement("div");
      row.className = "banner-actions";
      row.append(btn, cancel);
      panel.appendChild(row);
      return;
    }

    const p = doc.createElement("p");
    p.textContent = isEs
      ? "Elige una nueva contraseña para tu cuenta."
      : "Choose a new password for your account.";
    panel.appendChild(p);

    const form = doc.createElement("form");
    form.className = "card-list";
    const pwRow = doc.createElement("div");
    pwRow.className = "field-row";
    const pwLbl = doc.createElement("label");
    pwLbl.htmlFor = "reset-link-password";
    pwLbl.textContent = isEs ? "Nueva contraseña" : "New password";
    const pwInput = doc.createElement("input");
    pwInput.id = "reset-link-password";
    pwInput.type = "password";
    pwInput.autocomplete = "new-password";
    pwInput.minLength = 12;
    pwInput.required = true;
    pwRow.append(pwLbl, pwInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    submit.textContent = isEs ? "Restablecer contraseña" : "Reset password";
    form.append(pwRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!this.cb.onConfirmPasswordReset) return;
      this.authErrorMsg = null;
      void this.cb.onConfirmPasswordReset(pending.token, pwInput.value).then(
        () => {
          this.authMode = "signin";
          this.authStatusMsg = isEs
            ? "Contraseña actualizada. Inicia sesión con tu nueva contraseña."
            : "Password updated. Sign in with your new password.";
          this.cb.onClearPendingAuthToken?.();
          this.renderActiveSection();
        },
        (err: unknown) => {
          this.authErrorMsg = this.formatTokenError(err, isEs);
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private renderRegisterForm(doc: Document, panel: HTMLElement, isEs: boolean): void {
    const form = doc.createElement("form");
    form.className = "card-list";

    const uRow = doc.createElement("div");
    uRow.className = "field-row";
    const uLbl = doc.createElement("label");
    uLbl.htmlFor = "reg-username";
    uLbl.textContent = isEs ? "Usuario" : "Username";
    const uInput = doc.createElement("input");
    uInput.id = "reg-username";
    uInput.type = "text";
    uInput.autocomplete = "username";
    uInput.required = true;
    uRow.append(uLbl, uInput);

    const eRow = doc.createElement("div");
    eRow.className = "field-row";
    const eLbl = doc.createElement("label");
    eLbl.htmlFor = "reg-email";
    eLbl.textContent = isEs ? "Correo electrónico" : "Email";
    const eInput = doc.createElement("input");
    eInput.id = "reg-email";
    eInput.type = "email";
    eInput.autocomplete = "email";
    eInput.required = true;
    eRow.append(eLbl, eInput);

    const pRow = doc.createElement("div");
    pRow.className = "field-row";
    const pLbl = doc.createElement("label");
    pLbl.htmlFor = "reg-password";
    pLbl.textContent = isEs ? "Contraseña (mín. 12 caracteres)" : "Password (min 12 characters)";
    const pInput = doc.createElement("input");
    pInput.id = "reg-password";
    pInput.type = "password";
    pInput.autocomplete = "new-password";
    pInput.minLength = 12;
    pInput.required = true;
    pRow.append(pLbl, pInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    submit.textContent = isEs ? "Crear cuenta" : "Create account";

    form.append(uRow, eRow, pRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!this.cb.onRegister) return;
      this.authErrorMsg = null;
      this.authStatusMsg = null;
      void this.cb.onRegister(uInput.value.trim(), pInput.value, eInput.value.trim()).then(
        () => {
          this.authMode = "verify_paste";
          this.authStatusMsg = isEs
            ? "Revisa tu correo. Haz clic en el enlace o pega el token abajo para verificar tu cuenta."
            : "Check your email. Click the link or paste your verification token below.";
          this.renderActiveSection();
        },
        (err: unknown) => {
          this.authErrorMsg = err instanceof Error ? err.message : String(err);
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private renderVerifyPasteForm(doc: Document, panel: HTMLElement, isEs: boolean): void {
    const form = doc.createElement("form");
    form.className = "card-list";
    const tRow = doc.createElement("div");
    tRow.className = "field-row";
    const tLbl = doc.createElement("label");
    tLbl.htmlFor = "verify-token-input";
    tLbl.textContent = isEs ? "Token de verificación" : "Verification token";
    const tInput = doc.createElement("input");
    tInput.id = "verify-token-input";
    tInput.type = "text";
    tInput.required = true;
    tRow.append(tLbl, tInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    submit.textContent = isEs ? "Verificar correo" : "Verify email";
    form.append(tRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!this.cb.onVerifyEmail) return;
      const token = extractAuthToken(tInput.value, "verify");
      this.authErrorMsg = null;
      void this.cb.onVerifyEmail(token).then(
        () => {
          this.authStatusMsg = null;
          this.authMode = "signin";
        },
        (err: unknown) => {
          this.authErrorMsg = this.formatTokenError(err, isEs);
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private renderForgotForm(doc: Document, panel: HTMLElement, isEs: boolean): void {
    const form = doc.createElement("form");
    form.className = "card-list";
    const iRow = doc.createElement("div");
    iRow.className = "field-row";
    const iLbl = doc.createElement("label");
    iLbl.htmlFor = "forgot-identifier";
    iLbl.textContent = isEs ? "Usuario o correo electrónico" : "Username or email";
    const iInput = doc.createElement("input");
    iInput.id = "forgot-identifier";
    iInput.type = "text";
    iInput.required = true;
    iRow.append(iLbl, iInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    submit.textContent = isEs ? "Enviar enlace de restablecimiento" : "Send reset email";
    form.append(iRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!this.cb.onRequestPasswordReset) return;
      this.authErrorMsg = null;
      this.authStatusMsg = null;
      void this.cb.onRequestPasswordReset(iInput.value.trim()).then(
        () => {
          this.authMode = "reset_paste";
          this.authStatusMsg = isEs
            ? "Revisa tu correo. Haz clic en el enlace o pega el token abajo para elegir una nueva contraseña."
            : "Check your email. Click the link or paste the token below to set a new password.";
          this.renderActiveSection();
        },
        (err: unknown) => {
          this.authErrorMsg = err instanceof Error ? err.message : String(err);
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private renderResetPasteForm(doc: Document, panel: HTMLElement, isEs: boolean): void {
    const form = doc.createElement("form");
    form.className = "card-list";
    const tRow = doc.createElement("div");
    tRow.className = "field-row";
    const tLbl = doc.createElement("label");
    tLbl.htmlFor = "reset-token-input";
    tLbl.textContent = isEs ? "Token de restablecimiento" : "Reset token";
    const tInput = doc.createElement("input");
    tInput.id = "reset-token-input";
    tInput.type = "text";
    tInput.required = true;
    tRow.append(tLbl, tInput);

    const pRow = doc.createElement("div");
    pRow.className = "field-row";
    const pLbl = doc.createElement("label");
    pLbl.htmlFor = "reset-new-password";
    pLbl.textContent = isEs ? "Nueva contraseña (mín. 12 caracteres)" : "New password (min 12 characters)";
    const pInput = doc.createElement("input");
    pInput.id = "reset-new-password";
    pInput.type = "password";
    pInput.autocomplete = "new-password";
    pInput.minLength = 12;
    pInput.required = true;
    pRow.append(pLbl, pInput);

    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "primary-btn";
    submit.textContent = isEs ? "Restablecer contraseña" : "Reset password";
    form.append(tRow, pRow, submit);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!this.cb.onConfirmPasswordReset) return;
      const token = extractAuthToken(tInput.value, "reset");
      this.authErrorMsg = null;
      void this.cb.onConfirmPasswordReset(token, pInput.value).then(
        () => {
          this.authMode = "signin";
          this.authStatusMsg = isEs
            ? "Contraseña actualizada. Inicia sesión con tu nueva contraseña."
            : "Password updated. Sign in with your new password.";
          this.renderActiveSection();
        },
        (err: unknown) => {
          this.authErrorMsg = this.formatTokenError(err, isEs);
          this.renderActiveSection();
        },
      );
    });
    panel.appendChild(form);
  }

  private formatTokenError(err: unknown, isEs: boolean): string {
    if (err instanceof HttpStatusError && err.code === "invalid_or_expired_token") {
      return isEs
        ? "Token inválido o caducado. Si ya verificaste mediante el enlace del correo, inicia sesión con tu usuario y contraseña."
        : "Invalid or expired token. If you already verified via the email link, sign in with your username and password.";
    }
    return err instanceof Error ? err.message : String(err);
  }

  private renderAbout(
    doc: Document,
    panel: HTMLElement,
    st: NavDrawerState,
  ): void {
    const isEs = this.locale.langCode === "es";
    if (st.coreHelp) {
      const wrap = doc.createElement("div");
      wrap.className = "help-doc-container";
      renderHelpDocument(doc, wrap, st.coreHelp, { openFirst: true });
      panel.appendChild(wrap);
    } else {
      const p1 = doc.createElement("p");
      p1.textContent = isEs
        ? "LongMorse reproduce textos largos en Código Morse Internacional con revelación progresiva sincronizada e hilos de lectura sin conexión."
        : "LongMorse plays long-form texts as International Morse Code audio with synchronized progressive text reveal and offline reading threads.";
      const p2 = doc.createElement("p");
      p2.className = "field-help";
      p2.textContent = isEs
        ? "Navegación: usa Reproducir/Pausar, Frase anterior/siguiente, Inicio o pulsa cualquier palabra en la transcripción para ir a esa frase."
        : "Navigation: use Play/Pause, Previous/Next sentence, Start, or click any word in the transcript to seek cleanly to that sentence.";
      panel.append(p1, p2);
    }

    const pluginDocs = st.pluginHelp ?? [];
    if (pluginDocs.length > 0) {
      const srcHeading = doc.createElement("h3");
      srcHeading.className = "help-sources-heading";
      srcHeading.textContent = isEs ? "Fuentes" : "Sources";
      panel.appendChild(srcHeading);
      for (const entry of pluginDocs) {
        const details = doc.createElement("details");
        details.className = "help-section help-source-section";
        details.dataset["helpPluginId"] = entry.pluginId;
        const summary = doc.createElement("summary");
        summary.className = "help-section-summary";
        summary.textContent = entry.displayName;
        const body = doc.createElement("div");
        body.className = "help-section-body";
        renderHelpDocument(doc, body, entry.doc, { openFirst: false });
        details.append(summary, body);
        panel.appendChild(details);
      }
    }
  }
}
