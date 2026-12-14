import { getLocale, type AppLocale } from "../core/i18n.js";
import type { CatalogNodeRecord, ContentOrigin } from "../core/types.js";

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
}

export class LocationPickerController {
  private nodes: CatalogNodeRecord[] = [];
  private selectedWorkId: string | null = null;
  private activeUnitId: string | null = null;
  private locale: AppLocale = getLocale("en");

  constructor(private readonly opts: LocationPickerOptions) {
    this.opts.closeBtn.addEventListener("click", () => this.close());
    this.opts.backdrop.addEventListener("click", () => this.close());
    this.opts.searchInput.addEventListener("input", () => this.render());
  }

  open(nodes: CatalogNodeRecord[], currentWorkId: string | null, currentUnitId: string | null): void {
    this.nodes = nodes;
    this.selectedWorkId = currentWorkId;
    this.activeUnitId = currentUnitId;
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

    // Build distinct works sorted by first occurrence / title.
    const worksMap = new Map<
      string,
      {
        workId: string;
        workTitle: string;
        pluginId: string;
        origin: ContentOrigin;
        units: CatalogNodeRecord[];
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
        };
        worksMap.set(node.workId, w);
      }
      if (node.kind === "unit" && node.unitId) {
        w.units.push(node);
      }
    }

    // Collapse redundant single-layer Work wrapper when only 1 work is loaded or a work is selected.
    const works = [...worksMap.values()];
    if (works.length === 1 && !this.selectedWorkId && works[0]) {
      this.selectedWorkId = works[0].workId;
    }

    const isEs = this.locale.langCode === "es";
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
        .filter((u) => !q || u.title.toLowerCase().includes(q));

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
        btn.textContent = `${rolePrefix}${unit.title}`;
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
        ? "Aún no hay obras descargadas o importadas."
        : "No downloaded or imported works yet.";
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
