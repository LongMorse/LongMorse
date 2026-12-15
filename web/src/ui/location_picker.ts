import { formatCompositeTitle, getLocale, type AppLocale } from "../core/i18n.js";
import type {
  CatalogNodeRecord,
  ContentOrigin,
  LibraryWorkRecord,
} from "../core/types.js";

export interface LocationPickerOptions {
  modal: HTMLElement;
  backdrop: HTMLElement;
  closeBtn: HTMLButtonElement;
  searchInput: HTMLInputElement;
  breadcrumbEl: HTMLElement;
  treeEl: HTMLElement;
  onSelectUnit: (
    pluginId: string,
    workId: string,
    workTitle: string,
    unitId: string,
    pluginRef: string,
    origin: ContentOrigin,
  ) => void;
  onSelectEdition?: (pluginId: string, workId: string) => void;
}

export class LocationPickerController {
  private nodes: CatalogNodeRecord[] = [];
  private selectedWorkId: string | null = null;
  private activeUnitId: string | null = null;
  private alignedEditions: readonly LibraryWorkRecord[] = [];
  private activeWorkKey: string | null = null;
  private locale: AppLocale = getLocale("en");

  constructor(private readonly opts: LocationPickerOptions) {
    this.opts.closeBtn.addEventListener("click", () => this.close());
    this.opts.backdrop.addEventListener("click", () => this.close());
    this.opts.searchInput.addEventListener("input", () => this.render());
  }

  open(
    nodes: CatalogNodeRecord[],
    currentWorkId: string | null,
    currentUnitId: string | null,
    editionCtx?: {
      alignedEditions?: readonly LibraryWorkRecord[];
      activeWorkKey?: string | null;
    },
  ): void {
    this.nodes = nodes;
    this.selectedWorkId = currentWorkId;
    this.activeUnitId = currentUnitId;
    this.alignedEditions = editionCtx?.alignedEditions ?? [];
    this.activeWorkKey = editionCtx?.activeWorkKey ?? null;
    this.opts.searchInput.value = "";
    this.opts.modal.hidden = false;
    this.opts.backdrop.hidden = false;
    this.render();
    this.opts.closeBtn.focus();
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

  private render(): void {
    const doc = this.opts.treeEl.ownerDocument;
    const q = this.opts.searchInput.value.trim().toLowerCase();
    this.opts.breadcrumbEl.textContent = "";
    this.opts.treeEl.textContent = "";

    const isEs = this.locale.langCode === "es";

    if (this.alignedEditions.length >= 2 && this.opts.onSelectEdition) {
      const bar = doc.createElement("div");
      bar.className = "location-edition-bar";
      const edLbl = doc.createElement("label");
      edLbl.htmlFor = "location-edition-select";
      edLbl.textContent =
        this.locale.staticText["text-edition-label"] ??
        (isEs ? "Edición" : "Edition");
      const edSel = doc.createElement("select");
      edSel.id = "location-edition-select";
      for (const ed of this.alignedEditions) {
        const opt = doc.createElement("option");
        opt.value = `${ed.pluginId}\u0000${ed.workId}`;
        opt.textContent = ed.editionLabel ?? ed.workTitle;
        if (this.activeWorkKey && opt.value === this.activeWorkKey) {
          opt.selected = true;
        }
        edSel.appendChild(opt);
      }
      bar.append(edLbl, edSel);
      edSel.addEventListener("change", () => {
        const parts = edSel.value.split("\u0000");
        if (parts.length === 2 && parts[0] && parts[1]) {
          this.close();
          this.opts.onSelectEdition?.(parts[0], parts[1]);
        }
      });
      this.opts.treeEl.appendChild(bar);
    }

    // Build distinct works sorted by first occurrence / title.
    const worksMap = new Map<
      string,
      {
        workId: string;
        workTitle: string;
        pluginId: string;
        origin: ContentOrigin;
        units: CatalogNodeRecord[];
        groupsById: Map<string, CatalogNodeRecord>;
      }
    >();

    for (const node of this.nodes) {
      let w = worksMap.get(node.workId);
      if (!w) {
        w = {
          workId: node.workId,
          workTitle: node.workTitle,
          pluginId: node.pluginId,
          origin: node.origin,
          units: [],
          groupsById: new Map(),
        };
        worksMap.set(node.workId, w);
      }
      if (node.kind === "group") {
        w.groupsById.set(node.nodeId, node);
      } else if (node.kind === "unit" && node.unitId) {
        w.units.push(node);
      }
    }

    // Collapse redundant single-layer Work wrapper when only 1 work is loaded or a work is selected.
    const works = [...worksMap.values()];
    if (works.length === 1 && !this.selectedWorkId && works[0]) {
      this.selectedWorkId = works[0].workId;
    }

    if (this.selectedWorkId && worksMap.has(this.selectedWorkId)) {
      const activeWork = worksMap.get(this.selectedWorkId)!;
      const allBtn = doc.createElement("button");
      allBtn.type = "button";
      allBtn.textContent = isEs ? "Todas las obras" : "All Works";
      allBtn.addEventListener("click", () => {
        this.selectedWorkId = null;
        this.render();
      });
      this.opts.breadcrumbEl.appendChild(allBtn);

      const sep = doc.createElement("span");
      sep.textContent = ` / ${activeWork.workTitle}`;
      this.opts.breadcrumbEl.appendChild(sep);

      const units = activeWork.units
        .slice()
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .filter((u) => {
          if (!q) return true;
          const groupTitle = u.parentId
            ? activeWork.groupsById.get(u.parentId)?.title ?? ""
            : "";
          return (
            u.title.toLowerCase().includes(q) ||
            groupTitle.toLowerCase().includes(q)
          );
        });

      if (units.length === 0) {
        const p = doc.createElement("p");
        p.className = "field-help";
        p.textContent = isEs
          ? "No hay secciones que coincidan en esta obra."
          : "No matching sections in this work.";
        this.opts.treeEl.appendChild(p);
        return;
      }

      for (const unit of units) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "card-item";
        if (unit.unitId === this.activeUnitId) {
          btn.classList.add("primary-btn");
        }
        const rolePrefix =
          unit.role && unit.role !== "bodymatter" ? `[${unit.role}] ` : "";
        const parentGroup = unit.parentId
          ? activeWork.groupsById.get(unit.parentId)
          : undefined;
        const unitLabel =
          parentGroup && activeWork.groupsById.size > 1
            ? formatCompositeTitle(parentGroup.title, unit.title)
            : unit.title;
        btn.textContent = `${rolePrefix}${unitLabel}`;
        btn.addEventListener("click", () => {
          this.close();
          this.opts.onSelectUnit(
            unit.pluginId,
            unit.workId,
            unit.workTitle,
            unit.unitId!,
            unit.pluginRef,
            unit.origin,
          );
        });
        this.opts.treeEl.appendChild(btn);
      }
      return;
    }

    const filteredWorks = works.filter(
      (w) => !q || w.workTitle.toLowerCase().includes(q),
    );
    if (filteredWorks.length === 0) {
      const p = doc.createElement("p");
      p.className = "field-help";
      p.textContent = isEs
        ? "Aún no hay obras añadidas o importadas."
        : "No added or imported works yet.";
      this.opts.treeEl.appendChild(p);
      return;
    }

    for (const work of filteredWorks) {
      const row = doc.createElement("button");
      row.type = "button";
      row.className = "card-item";
      const badge = work.origin === "local" ? " (Local)" : "";
      const secWord = isEs ? "sección(es)" : "section(s)";
      row.textContent = `${work.workTitle}${badge} — ${work.units.length} ${secWord}`;
      row.addEventListener("click", () => {
        this.selectedWorkId = work.workId;
        this.render();
      });
      this.opts.treeEl.appendChild(row);
    }
  }
}
