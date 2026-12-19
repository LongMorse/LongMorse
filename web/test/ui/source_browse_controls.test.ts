import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { getLocale } from "../../src/core/i18n.js";
import type { BrowseResponse } from "../../src/core/types.js";
import { SourceBrowseControls } from "../../src/ui/source_browse_controls.js";

function makeDom(): { document: Document; host: HTMLElement } {
  const { document } = parseHTML('<div id="host"></div>');
  return {
    document,
    host: document.getElementById("host") as HTMLElement,
  };
}

function makeScopesResponse(): BrowseResponse {
  return {
    nodes: [],
    search: {
      supported: true,
      activeScope: "opds-main",
      scopes: [
        {
          id: "opds-main",
          label: "Main OPDS",
          fields: [
            { name: "title", label: "Title", placeholder: "Book title" },
            { name: "author", label: "Author", placeholder: "Author name" },
          ],
        },
        {
          id: "opds-alt",
          label: "Alternate Feed",
          fields: [{ name: "subject", label: "Subject" }],
        },
      ],
    },
  };
}

function fireEvent(el: Element, doc: Document, type: string): void {
  el.dispatchEvent(new doc.defaultView!.Event(type, { bubbles: true, cancelable: true }));
}

function selectByValue(select: HTMLSelectElement, value: string): void {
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

test("source_browse_controls: hides root Feed selector for <=1 scope and shows for >=2 scopes", () => {
  const { host } = makeDom();
  const controls = new SourceBrowseControls({
    onSearch: () => {},
    onSelectFacet: () => {},
    onReset: () => {},
    onReturnToFeedRoot: () => {},
  });

  // Single deduplicated scope -> zero Feed: select.
  controls.syncResponse(
    {
      nodes: [],
      search: {
        supported: true,
        activeScope: "gutenberg",
        scopes: [{ id: "gutenberg", label: "Project Gutenberg" }],
      },
    },
    { atRoot: true, isFacetNavigation: false, locale: getLocale("en") },
  );
  controls.render(host);
  assert.equal(host.querySelector("#source-browse-scope-select"), null);
  // No fields or facets -> Filter button omitted, Reset hidden when empty.
  assert.equal(host.querySelector(".source-filter-toggle"), null);
  assert.equal(
    host.querySelector<HTMLButtonElement>(".source-reset-btn")?.hidden,
    true,
  );

  // Two distinct scopes at root -> renders Feed: select; omitted when not at root.
  controls.syncResponse(makeScopesResponse(), {
    atRoot: true,
    isFacetNavigation: false,
    locale: getLocale("en"),
  });
  controls.render(host);
  assert.ok(host.querySelector("#source-browse-scope-select"));

  controls.syncResponse(makeScopesResponse(), {
    atRoot: false,
    isFacetNavigation: false,
    locale: getLocale("en"),
  });
  controls.render(host);
  assert.equal(host.querySelector("#source-browse-scope-select"), null);
});

test("source_browse_controls: switching root scope preserves draftQuery and clears field values", () => {
  const { document, host } = makeDom();
  let searched = false;
  const controls = new SourceBrowseControls({
    onSearch: () => {
      searched = true;
    },
    onSelectFacet: () => {},
    onReset: () => {},
    onReturnToFeedRoot: () => {},
  });

  controls.syncResponse(makeScopesResponse(), {
    atRoot: true,
    isFacetNavigation: false,
    locale: getLocale("en"),
  });
  controls.render(host);

  // Open Filter panel, type draftQuery + author field, then switch Feed:.
  host.querySelector<HTMLButtonElement>(".source-filter-toggle")!.click();
  const qInput = host.querySelector<HTMLInputElement>(".source-search-input")!;
  qInput.value = "Odyssey";
  fireEvent(qInput, document, "input");

  const authorInput = host.querySelector<HTMLInputElement>("#source-field-author")!;
  authorInput.value = "Homer";
  fireEvent(authorInput, document, "input");

  const scopeSel = host.querySelector<HTMLSelectElement>(
    "#source-browse-scope-select",
  )!;
  selectByValue(scopeSel, "opds-alt");
  fireEvent(scopeSel, document, "change");

  assert.equal(searched, false);
  assert.equal(controls.getState().activeScopeId, "opds-alt");
  assert.equal(controls.getState().draftQuery, "Odyssey");
  assert.deepEqual(controls.getState().draftFields, {});
  assert.equal(
    host.querySelector<HTMLInputElement>(".source-search-input")?.value,
    "Odyssey",
  );
  assert.ok(host.querySelector("#source-field-subject"));
  assert.equal(host.querySelector("#source-field-author"), null);
});

test("source_browse_controls: falls back to manifest capabilities.search when response omits search", () => {
  const { document, host } = makeDom();
  let gotSearch: { scope?: string; query: string; fields: Record<string, string> } | null =
    null;
  const controls = new SourceBrowseControls({
    onSearch: (scope, query, fields) => {
      gotSearch = { scope, query, fields };
    },
    onSelectFacet: () => {},
    onReset: () => {},
    onReturnToFeedRoot: () => {},
  });

  controls.syncResponse(
    { nodes: [] },
    {
      atRoot: false,
      isFacetNavigation: false,
      locale: getLocale("en"),
      manifestSearchSupported: true,
      fallbackLabel: "Samples",
    },
  );
  controls.render(host);

  const qInput = host.querySelector<HTMLInputElement>(".source-search-input")!;
  assert.equal(qInput.placeholder, "Search Samples");
  qInput.value = "Frankenstein";
  fireEvent(host.querySelector("form")!, document, "submit");
  assert.deepEqual(gotSearch, {
    scope: undefined,
    query: "Frankenstein",
    fields: {},
  });
});

test("source_browse_controls: adaptive Filter panel, badge count, summary, unsubmitted-edit disable guard, All facet reset & Reset modes", () => {
  const { document, host } = makeDom();
  const searches: Array<{ scope?: string; query: string; fields: Record<string, string> }> = [];
  const facetSelections: Array<string | null> = [];
  let resets = 0;

  const controls = new SourceBrowseControls({
    onSearch: (scope, query, fields) => searches.push({ scope, query, fields }),
    onSelectFacet: (nodeId) => facetSelections.push(nodeId),
    onReset: () => {
      resets++;
    },
    onReturnToFeedRoot: () => {},
  });

  // Initial load with unsubmitted draft only -> [Reset] clears locally with 0 network callbacks.
  controls.syncResponse(makeScopesResponse(), {
    atRoot: true,
    isFacetNavigation: false,
    locale: getLocale("en"),
  });
  controls.render(host);

  const qInput = host.querySelector<HTMLInputElement>(".source-search-input")!;
  qInput.value = "draft only";
  fireEvent(qInput, document, "input");
  const resetBtn = host.querySelector<HTMLButtonElement>(".source-reset-btn")!;
  assert.equal(resetBtn.hidden, false);
  resetBtn.click();
  assert.equal(resets, 0);
  assert.equal(controls.getState().draftQuery, "");

  // Submit a Search -> server returns facets (Group 0 has active server default, Group 1 has none -> prepends All).
  host.querySelector<HTMLButtonElement>(".source-filter-toggle")!.click();
  const titleIn = host.querySelector<HTMLInputElement>("#source-field-title")!;
  titleIn.value = "Moby";
  fireEvent(titleIn, document, "input");
  fireEvent(host.querySelector("form")!, document, "submit");
  assert.deepEqual(searches[0], {
    scope: "opds-main",
    query: "",
    fields: { title: "Moby" },
  });

  const searchResponse: BrowseResponse = {
    nodes: [],
    search: makeScopesResponse().search,
    facets: [
      {
        title: "Sort By",
        options: [
          { id: "n/opds-main/rel", title: "Relevance", count: 12, active: true },
          { id: "n/opds-main/pop", title: "Popularity", count: 8 },
        ],
      },
      {
        title: "Language",
        options: [
          { id: "n/opds-main/en", title: "English", count: 10 },
          { id: "n/opds-main/es", title: "Spanish", count: 2 },
        ],
      },
    ],
  };
  controls.syncResponse(searchResponse, {
    atRoot: false,
    isFacetNavigation: false,
    locale: getLocale("en"),
  });
  controls.render(host);

  // Filter badge N=1 (title submitted, default active server facet not counted as user modification).
  assert.equal(
    host.querySelector(".source-filter-toggle")?.textContent,
    "Filter (1)",
  );
  // Refine results appears above Search fields, and second facet prepends "All".
  const headings = [...host.querySelectorAll(".source-filter-heading")].map(
    (h) => h.textContent,
  );
  assert.deepEqual(headings, ["Refine results", "Search fields"]);
  const langSelect = host.querySelector<HTMLSelectElement>("#source-facet-select-1")!;
  assert.equal(langSelect.options[0]?.value, "");
  assert.equal(langSelect.options[0]?.textContent, "All");

  // Unsubmitted draft edit disables Refine results + shows hint; reverting re-enables without submit.
  const authorIn = host.querySelector<HTMLInputElement>("#source-field-author")!;
  authorIn.value = "Herman";
  fireEvent(authorIn, document, "input");
  assert.equal(langSelect.disabled, true);
  assert.equal(host.querySelector<HTMLElement>(".source-filter-hint")?.hidden, false);

  authorIn.value = "";
  fireEvent(authorIn, document, "input");
  assert.equal(langSelect.disabled, false);
  assert.equal(host.querySelector<HTMLElement>(".source-filter-hint")?.hidden, true);

  // Pick a non-default facet -> N becomes 2, collapsed summary shows Title + facet title.
  selectByValue(langSelect, "n/opds-main/en");
  fireEvent(langSelect, document, "change");
  assert.deepEqual(facetSelections, ["n/opds-main/en"]);
  controls.syncResponse(searchResponse, {
    atRoot: false,
    isFacetNavigation: true,
    locale: getLocale("en"),
  });
  // Collapse Filter panel to check summary + badge count.
  controls.render(host);
  host.querySelector<HTMLButtonElement>(".source-filter-toggle")!.click();
  assert.equal(
    host.querySelector(".source-filter-toggle")?.textContent,
    "Filter (2)",
  );
  assert.equal(
    host.querySelector(".source-filter-summary")?.textContent,
    "Title: Moby · English",
  );

  // Re-open Filter and pick "All" ("") -> clears activeFacetNodeId and invokes onSelectFacet(null).
  host.querySelector<HTMLButtonElement>(".source-filter-toggle")!.click();
  const langSel2 = host.querySelector<HTMLSelectElement>("#source-facet-select-1")!;
  selectByValue(langSel2, "");
  fireEvent(langSel2, document, "change");
  assert.deepEqual(facetSelections, ["n/opds-main/en", null]);
  assert.equal(controls.getState().activeFacetNodeId, null);

  // Clicking [Reset] while search is submitted triggers onReset callback.
  host.querySelector<HTMLButtonElement>(".source-reset-btn")!.click();
  assert.equal(resets, 1);
});

test("source_browse_controls: Spanish copy and 410 browse_token_expired banner", () => {
  const { host } = makeDom();
  let returned = 0;
  const controls = new SourceBrowseControls({
    onSearch: () => {},
    onSelectFacet: () => {},
    onReset: () => {},
    onReturnToFeedRoot: () => {
      returned++;
    },
  });

  controls.syncResponse(
    {
      nodes: [],
      search: makeScopesResponse().search,
      facets: [
        {
          title: "Idioma",
          options: [{ id: "n/s/en", title: "Inglés", count: 5 }],
        },
      ],
    },
    { atRoot: true, isFacetNavigation: false, locale: getLocale("es") },
  );
  controls.setExpiredTokenError(true);
  controls.render(host);

  assert.equal(
    host.querySelector(".source-scope-label")?.textContent,
    "Catálogo:",
  );
  assert.equal(
    host.querySelector(".source-search-submit")?.textContent,
    "Buscar",
  );
  assert.equal(
    host.querySelector(".source-filter-toggle")?.textContent,
    "Filtrar",
  );
  assert.equal(
    host.querySelector(".source-expired-banner p")?.textContent,
    "Esta vista expiró. Vuelve al inicio del catálogo.",
  );
  const returnBtn = host.querySelector<HTMLButtonElement>(
    ".source-expired-return-btn",
  )!;
  assert.equal(returnBtn.textContent, "Volver al catálogo");
  returnBtn.click();
  assert.equal(returned, 1);
});
