import type { AppLocale } from "../core/i18n.js";
import type {
  BrowseFacetGroup,
  BrowseResponse,
  BrowseSearchField,
  BrowseSearchScope,
} from "../core/types.js";

export interface SourceBrowseState {
  activeScopeId: string | null;
  activeFacetNodeId: string | null;
  initialFacetSelection: Set<string>;
  submittedQuery: string;
  draftQuery: string;
  submittedFields: Record<string, string>;
  draftFields: Record<string, string>;
  filterPanelOpen: boolean;
  expiredTokenError: boolean;
}

export interface SourceBrowseControlsCallbacks {
  onSearch: (
    scope: string | undefined,
    query: string,
    fields: Record<string, string>,
  ) => void;
  onSelectFacet: (nodeId: string | null) => void;
  onReset: () => void;
  onReturnToFeedRoot: () => void;
}

export interface SourceBrowseSyncContext {
  atRoot: boolean;
  isFacetNavigation: boolean;
  locale: AppLocale;
  manifestSearchSupported?: boolean;
  fallbackLabel?: string;
}

export interface SourceBrowseStrings {
  feed: string;
  search: string;
  filter: string;
  reset: string;
  refineResults: string;
  searchFields: string;
  all: string;
  applyFieldChangesHint: string;
  expiredMessage: string;
  returnToFeed: string;
  emptyPageNotice: string;
}

/**
 * Returns localized EN/ES strings matching Sources drawer conventions.
 */
export function getSourceBrowseStrings(locale: AppLocale): SourceBrowseStrings {
  if (locale.langCode === "es") {
    return {
      feed: "Catálogo",
      search: "Buscar",
      filter: "Filtrar",
      reset: "Restablecer",
      refineResults: "Refinar resultados",
      searchFields: "Campos de búsqueda",
      all: "Todos",
      applyFieldChangesHint: "Pulsa Buscar para aplicar los cambios",
      expiredMessage: "Esta vista expiró. Vuelve al inicio del catálogo.",
      returnToFeed: "Volver al catálogo",
      emptyPageNotice: "No hay EPUBs compatibles en esta página.",
    };
  }
  return {
    feed: "Feed",
    search: "Search",
    filter: "Filter",
    reset: "Reset",
    refineResults: "Refine results",
    searchFields: "Search fields",
    all: "All",
    applyFieldChangesHint: "Press Search to apply field changes",
    expiredMessage: "This view expired. Return to the feed root.",
    returnToFeed: "Return to feed",
    emptyPageNotice: "No matching EPUBs on this page.",
  };
}

function createInitialState(): SourceBrowseState {
  return {
    activeScopeId: null,
    activeFacetNodeId: null,
    initialFacetSelection: new Set<string>(),
    submittedQuery: "",
    draftQuery: "",
    submittedFields: {},
    draftFields: {},
    filterPanelOpen: false,
    expiredTokenError: false,
  };
}

function trimFieldMap(
  fields: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    const trimmed = v.trim();
    if (trimmed) {
      out[k] = trimmed;
    }
  }
  return out;
}

function selectOptionValue(select: HTMLSelectElement, value: string): void {
  let target: HTMLOptionElement | null = null;
  for (let i = 0; i < select.options.length; i++) {
    const opt = select.options[i];
    if (!opt) continue;
    if (opt.value === value && target === null) {
      target = opt;
    } else {
      opt.selected = false;
    }
  }
  if (target) {
    target.selected = true;
  }
}

/**
 * Manages Sources browse/search filter state, scope switching, adaptive facets,
 * and `410 browse_token_expired` recovery across drawer DOM rebuilds.
 */
export class SourceBrowseControls {
  private state: SourceBrowseState = createInitialState();
  private lastResponse: BrowseResponse | null = null;
  private atRoot = true;
  private locale: AppLocale;
  private manifestSearchSupported = false;
  private fallbackLabel = "";

  constructor(
    private readonly callbacks: SourceBrowseControlsCallbacks,
    initialLocale: AppLocale = { langCode: "en" } as AppLocale,
  ) {
    this.locale = initialLocale;
  }

  setLocale(locale: AppLocale): void {
    this.locale = locale;
  }

  setDefaultContext(
    manifestSearchSupported: boolean,
    fallbackLabel: string,
    atRoot: boolean,
  ): void {
    this.manifestSearchSupported = manifestSearchSupported;
    this.fallbackLabel = fallbackLabel;
    this.atRoot = atRoot;
  }

  setExpiredTokenError(expired: boolean): void {
    this.state.expiredTokenError = expired;
  }

  reset(): void {
    this.state = createInitialState();
    this.lastResponse = null;
    this.atRoot = true;
    this.manifestSearchSupported = false;
    this.fallbackLabel = "";
  }

  getState(): Readonly<SourceBrowseState> {
    return this.state;
  }

  isFacetModified(): boolean {
    return (
      this.state.activeFacetNodeId !== null &&
      !this.state.initialFacetSelection.has(this.state.activeFacetNodeId)
    );
  }

  hasSubmittedSearch(): boolean {
    return (
      this.state.submittedQuery.trim().length > 0 ||
      Object.values(this.state.submittedFields).some(
        (v) => v.trim().length > 0,
      )
    );
  }

  private hasAnyNonEmptyInput(): boolean {
    return (
      this.state.draftQuery.trim().length > 0 ||
      this.state.submittedQuery.trim().length > 0 ||
      Object.values(this.state.draftFields).some((v) => v.trim().length > 0) ||
      Object.values(this.state.submittedFields).some(
        (v) => v.trim().length > 0,
      )
    );
  }

  private hasUnsubmittedEdits(): boolean {
    if (this.state.draftQuery.trim() !== this.state.submittedQuery.trim()) {
      return true;
    }
    const keys = new Set([
      ...Object.keys(this.state.draftFields),
      ...Object.keys(this.state.submittedFields),
    ]);
    for (const key of keys) {
      const draftVal = (this.state.draftFields[key] ?? "").trim();
      const submittedVal = (this.state.submittedFields[key] ?? "").trim();
      if (draftVal !== submittedVal) {
        return true;
      }
    }
    return false;
  }

  private getScopes(): BrowseSearchScope[] {
    return this.lastResponse?.search?.scopes ?? [];
  }

  private getActiveScope(): BrowseSearchScope | undefined {
    const scopes = this.getScopes();
    if (scopes.length === 0) {
      return undefined;
    }
    if (this.state.activeScopeId) {
      const matched = scopes.find((s) => s.id === this.state.activeScopeId);
      if (matched) {
        return matched;
      }
    }
    return scopes[0];
  }

  private getFacets(): BrowseFacetGroup[] {
    return this.lastResponse?.facets ?? [];
  }

  syncResponse(response: BrowseResponse, ctx: SourceBrowseSyncContext): void {
    this.lastResponse = response;
    this.atRoot = ctx.atRoot;
    this.locale = ctx.locale;
    this.manifestSearchSupported = Boolean(ctx.manifestSearchSupported);
    this.fallbackLabel = ctx.fallbackLabel ?? "";
    this.state.expiredTokenError = false;

    const scopes = response.search?.scopes ?? [];
    if (scopes.length > 0) {
      const requestedActive = response.search?.activeScope;
      const keepExisting =
        ctx.atRoot &&
        this.state.activeScopeId !== null &&
        scopes.some((s) => s.id === this.state.activeScopeId);
      if (!keepExisting) {
        if (requestedActive && scopes.some((s) => s.id === requestedActive)) {
          this.state.activeScopeId = requestedActive;
        } else {
          this.state.activeScopeId = scopes[0]?.id ?? null;
        }
      }
    } else {
      this.state.activeScopeId = null;
    }

    if (!ctx.isFacetNavigation) {
      const nextInitial = new Set<string>();
      for (const grp of response.facets ?? []) {
        for (const opt of grp.options) {
          if (opt.active) {
            nextInitial.add(opt.id);
          }
        }
      }
      this.state.initialFacetSelection = nextInitial;
      this.state.activeFacetNodeId = null;
    }
  }

  private countSubmittedFilters(): number {
    const fieldCount = Object.values(this.state.submittedFields).filter(
      (v) => v.trim().length > 0,
    ).length;
    return fieldCount + (this.isFacetModified() ? 1 : 0);
  }

  private buildSummaryText(fields: readonly BrowseSearchField[]): string {
    const parts: string[] = [];
    for (const f of fields) {
      const val = (this.state.submittedFields[f.name] ?? "").trim();
      if (val) {
        parts.push(`${f.label}: ${val}`);
      }
    }
    for (const [key, rawVal] of Object.entries(this.state.submittedFields)) {
      if (fields.some((f) => f.name === key)) {
        continue;
      }
      const val = rawVal.trim();
      if (val) {
        parts.push(`${key}: ${val}`);
      }
    }
    if (this.isFacetModified() && this.state.activeFacetNodeId) {
      for (const grp of this.getFacets()) {
        const matched = grp.options.find(
          (o) => o.id === this.state.activeFacetNodeId,
        );
        if (matched) {
          parts.push(matched.title);
          break;
        }
      }
    }
    return parts.join(" · ");
  }

  private submitCurrentSearch(): void {
    this.state.submittedQuery = this.state.draftQuery.trim();
    this.state.draftQuery = this.state.submittedQuery;
    this.state.submittedFields = trimFieldMap(this.state.draftFields);
    this.state.draftFields = { ...this.state.submittedFields };
    this.state.activeFacetNodeId = null;
    this.state.initialFacetSelection = new Set<string>();
    this.state.expiredTokenError = false;
    this.callbacks.onSearch(
      this.state.activeScopeId ?? undefined,
      this.state.submittedQuery,
      { ...this.state.submittedFields },
    );
  }

  render(container: HTMLElement): void {
    const doc = container.ownerDocument;
    const strings = getSourceBrowseStrings(this.locale);
    const root = doc.createElement("div");
    root.className = "source-browse-controls";

    const scopes = this.getScopes();
    const activeScope = this.getActiveScope();
    const activeFields = activeScope?.fields ?? [];
    const facets = this.getFacets();
    const hasFilterControls = activeFields.length > 0 || facets.length > 0;

    const searchSupported = this.lastResponse?.search
      ? this.lastResponse.search.supported
      : this.manifestSearchSupported;

    if (searchSupported) {
      if (this.atRoot && scopes.length >= 2) {
        root.appendChild(
          this.renderScopeRow(doc, strings, scopes, activeScope, container),
        );
      }

      const facetSelects: HTMLSelectElement[] = [];
      let hintEl: HTMLParagraphElement | null = null;
      let resetBtn: HTMLButtonElement | null = null;

      const syncReactiveState = (): void => {
        const unsubmitted = this.hasUnsubmittedEdits();
        for (const sel of facetSelects) {
          sel.disabled = unsubmitted;
        }
        if (hintEl) {
          hintEl.hidden = !unsubmitted;
        }
        if (resetBtn) {
          resetBtn.hidden = !(
            this.hasAnyNonEmptyInput() || this.isFacetModified()
          );
        }
      };

      const form = doc.createElement("form");
      form.className = "source-search-form";

      const row1 = doc.createElement("div");
      row1.className = "source-search-row inline-input-group";
      const queryInput = doc.createElement("input");
      queryInput.type = "search";
      queryInput.className = "source-search-input";
      const scopeLabel = activeScope?.label || this.fallbackLabel;
      queryInput.placeholder = scopeLabel
        ? `${strings.search} ${scopeLabel}`
        : strings.search;
      queryInput.value = this.state.draftQuery;
      queryInput.addEventListener("input", () => {
        this.state.draftQuery = queryInput.value;
        syncReactiveState();
      });

      const searchBtn = doc.createElement("button");
      searchBtn.type = "submit";
      searchBtn.className = "source-search-submit";
      searchBtn.textContent = strings.search;
      row1.append(queryInput, searchBtn);
      form.appendChild(row1);

      const filterRow = doc.createElement("div");
      filterRow.className = "source-filter-row";

      if (hasFilterControls) {
        const filterCount = this.countSubmittedFilters();
        const filterBtn = doc.createElement("button");
        filterBtn.type = "button";
        filterBtn.className = "source-filter-toggle";
        filterBtn.setAttribute(
          "aria-expanded",
          String(this.state.filterPanelOpen),
        );
        filterBtn.textContent =
          filterCount > 0
            ? `${strings.filter} (${filterCount})`
            : strings.filter;
        filterBtn.addEventListener("click", () => {
          this.state.filterPanelOpen = !this.state.filterPanelOpen;
          this.render(container);
        });
        filterRow.appendChild(filterBtn);

        const summaryText = !this.state.filterPanelOpen
          ? this.buildSummaryText(activeFields)
          : "";
        if (summaryText) {
          const summaryEl = doc.createElement("span");
          summaryEl.className = "source-filter-summary";
          summaryEl.textContent = summaryText;
          filterRow.appendChild(summaryEl);
        }
      }

      resetBtn = doc.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "source-reset-btn";
      resetBtn.textContent = strings.reset;
      resetBtn.hidden = !(
        this.hasAnyNonEmptyInput() || this.isFacetModified()
      );
      resetBtn.addEventListener("click", () => {
        const needsNetworkReset =
          this.hasSubmittedSearch() || this.isFacetModified();
        this.state.draftQuery = "";
        this.state.submittedQuery = "";
        this.state.draftFields = {};
        this.state.submittedFields = {};
        this.state.activeFacetNodeId = null;
        this.state.initialFacetSelection = new Set<string>();
        this.state.expiredTokenError = false;
        if (!needsNetworkReset) {
          this.render(container);
          return;
        }
        this.callbacks.onReset();
      });
      filterRow.appendChild(resetBtn);
      form.appendChild(filterRow);

      const fieldInputs = new Map<string, HTMLInputElement>();
      if (this.state.filterPanelOpen && hasFilterControls) {
        const panel = doc.createElement("div");
        panel.className = "source-filter-panel";

        if (facets.length > 0) {
          const refineSec = this.renderFacetsSection(
            doc,
            strings,
            facets,
            facetSelects,
          );
          hintEl = doc.createElement("p");
          hintEl.className = "source-filter-hint field-help";
          hintEl.textContent = strings.applyFieldChangesHint;
          hintEl.hidden = !this.hasUnsubmittedEdits();
          refineSec.appendChild(hintEl);
          panel.appendChild(refineSec);
        }

        if (activeFields.length > 0) {
          panel.appendChild(
            this.renderFieldsSection(
              doc,
              strings,
              activeFields,
              fieldInputs,
              syncReactiveState,
            ),
          );
        }

        form.appendChild(panel);
      }

      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        this.state.draftQuery = queryInput.value;
        if (fieldInputs.size > 0) {
          const updatedDrafts: Record<string, string> = {
            ...this.state.draftFields,
          };
          for (const [name, inp] of fieldInputs.entries()) {
            updatedDrafts[name] = inp.value;
          }
          this.state.draftFields = updatedDrafts;
        }
        this.submitCurrentSearch();
      });

      syncReactiveState();
      root.appendChild(form);
    }

    if (this.state.expiredTokenError) {
      root.appendChild(this.renderExpiredBanner(doc, strings));
    }

    container.textContent = "";
    container.appendChild(root);
  }

  private renderScopeRow(
    doc: Document,
    strings: SourceBrowseStrings,
    scopes: readonly BrowseSearchScope[],
    activeScope: BrowseSearchScope | undefined,
    container: HTMLElement,
  ): HTMLElement {
    const row = doc.createElement("div");
    row.className = "source-scope-row";

    const label = doc.createElement("label");
    label.className = "source-scope-label";
    label.htmlFor = "source-browse-scope-select";
    label.textContent = `${strings.feed}:`;

    const select = doc.createElement("select");
    select.id = "source-browse-scope-select";
    select.className = "source-scope-select";
    for (const s of scopes) {
      const opt = doc.createElement("option");
      opt.value = s.id;
      opt.textContent = s.label;
      select.appendChild(opt);
    }
    const activeId = activeScope?.id ?? scopes[0]?.id ?? "";
    selectOptionValue(select, activeId);
    select.addEventListener("change", () => {
      this.state.activeScopeId = select.value;
      this.state.submittedFields = {};
      this.state.draftFields = {};
      this.state.activeFacetNodeId = null;
      this.state.initialFacetSelection = new Set<string>();
      this.state.expiredTokenError = false;
      this.render(container);
    });

    row.append(label, select);
    return row;
  }

  private renderFacetsSection(
    doc: Document,
    strings: SourceBrowseStrings,
    facets: readonly BrowseFacetGroup[],
    facetSelects: HTMLSelectElement[],
  ): HTMLElement {
    const section = doc.createElement("div");
    section.className = "source-filter-section";

    const heading = doc.createElement("p");
    heading.className = "source-filter-heading";
    heading.textContent = strings.refineResults;
    section.appendChild(heading);

    for (let idx = 0; idx < facets.length; idx++) {
      const group = facets[idx];
      if (!group) continue;
      const row = doc.createElement("div");
      row.className = "source-facet-group";
      const selectId = `source-facet-select-${idx}`;

      const label = doc.createElement("label");
      label.htmlFor = selectId;
      label.textContent = group.title;

      const select = doc.createElement("select");
      select.id = selectId;
      select.className = "source-facet-select";

      const hasServerActive = group.options.some((o) => Boolean(o.active));
      if (!hasServerActive) {
        const allOpt = doc.createElement("option");
        allOpt.value = "";
        allOpt.textContent = strings.all;
        select.appendChild(allOpt);
      }

      for (const opt of group.options) {
        const optEl = doc.createElement("option");
        optEl.value = opt.id;
        optEl.textContent =
          opt.count !== undefined ? `${opt.title} (${opt.count})` : opt.title;
        select.appendChild(optEl);
      }

      const selectedId =
        this.state.activeFacetNodeId &&
        group.options.some((o) => o.id === this.state.activeFacetNodeId)
          ? this.state.activeFacetNodeId
          : (group.options.find((o) => Boolean(o.active))?.id ?? "");
      selectOptionValue(select, selectedId);

      select.addEventListener("change", () => {
        const chosen = select.value;
        if (!chosen) {
          this.state.activeFacetNodeId = null;
          this.callbacks.onSelectFacet(null);
          return;
        }
        this.state.activeFacetNodeId = chosen;
        this.callbacks.onSelectFacet(chosen);
      });

      facetSelects.push(select);
      row.append(label, select);
      section.appendChild(row);
    }

    return section;
  }

  private renderFieldsSection(
    doc: Document,
    strings: SourceBrowseStrings,
    fields: readonly BrowseSearchField[],
    fieldInputs: Map<string, HTMLInputElement>,
    onDraftChange: () => void,
  ): HTMLElement {
    const section = doc.createElement("div");
    section.className = "source-filter-section";

    const heading = doc.createElement("p");
    heading.className = "source-filter-heading";
    heading.textContent = strings.searchFields;
    section.appendChild(heading);

    for (const field of fields) {
      const row = doc.createElement("div");
      row.className = "source-search-field";
      const inputId = `source-field-${field.name}`;

      const label = doc.createElement("label");
      label.htmlFor = inputId;
      label.textContent = field.label;

      const input = doc.createElement("input");
      input.type = "text";
      input.id = inputId;
      input.name = field.name;
      if (field.placeholder) {
        input.placeholder = field.placeholder;
      }
      input.value = this.state.draftFields[field.name] ?? "";
      input.addEventListener("input", () => {
        this.state.draftFields = {
          ...this.state.draftFields,
          [field.name]: input.value,
        };
        onDraftChange();
      });
      fieldInputs.set(field.name, input);

      row.append(label, input);
      section.appendChild(row);
    }

    return section;
  }

  private renderExpiredBanner(
    doc: Document,
    strings: SourceBrowseStrings,
  ): HTMLElement {
    const banner = doc.createElement("div");
    banner.className = "source-expired-banner";

    const msg = doc.createElement("p");
    msg.className = "field-error";
    msg.textContent = strings.expiredMessage;

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "source-expired-return-btn";
    btn.textContent = strings.returnToFeed;
    btn.addEventListener("click", () => {
      this.state.expiredTokenError = false;
      this.callbacks.onReturnToFeedRoot();
    });

    banner.append(msg, btn);
    return banner;
  }
}
