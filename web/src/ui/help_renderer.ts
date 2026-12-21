import type {
  HelpBlock,
  HelpDocument,
  HelpListItem,
  HelpRun,
} from "../core/types.js";

function renderHelpRuns(
  doc: Document,
  parent: HTMLElement,
  runs: readonly HelpRun[],
): void {
  for (const run of runs) {
    if (run.kind === "strong") {
      const strong = doc.createElement("strong");
      strong.textContent = run.text;
      parent.appendChild(strong);
    } else if (run.kind === "code") {
      const code = doc.createElement("code");
      code.textContent = run.text;
      parent.appendChild(code);
    } else if (run.kind === "link" && run.href.startsWith("https://")) {
      const anchor = doc.createElement("a");
      anchor.href = run.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = run.text;
      parent.appendChild(anchor);
    } else {
      parent.appendChild(doc.createTextNode(run.text));
    }
  }
}

function renderHelpList(
  doc: Document,
  ordered: boolean,
  items: readonly HelpListItem[],
): HTMLElement {
  const listEl = doc.createElement(ordered ? "ol" : "ul");
  listEl.className = "help-list";
  for (const item of items) {
    const li = doc.createElement("li");
    renderHelpRuns(doc, li, item.runs);
    if (item.children && item.children.items.length > 0) {
      li.appendChild(
        renderHelpList(doc, item.children.ordered, item.children.items),
      );
    }
    listEl.appendChild(li);
  }
  return listEl;
}

function renderHelpBlocks(
  doc: Document,
  container: HTMLElement,
  blocks: readonly HelpBlock[],
): void {
  for (const blk of blocks) {
    if (blk.kind === "paragraph") {
      const p = doc.createElement("p");
      p.className = "help-paragraph";
      renderHelpRuns(doc, p, blk.runs);
      container.appendChild(p);
    } else if (blk.kind === "list") {
      container.appendChild(renderHelpList(doc, blk.ordered, blk.items));
    } else if (blk.kind === "note") {
      const note = doc.createElement("div");
      note.className =
        blk.tone === "warning"
          ? "help-note help-note-warning"
          : "help-note help-note-info";
      renderHelpRuns(doc, note, blk.runs);
      container.appendChild(note);
    }
  }
}

export interface RenderHelpDocumentOptions {
  openFirst?: boolean;
}

/**
 * Renders a compiled HelpDocument into accessible, collapsible DOM nodes using
 * strict createElement/textContent operations (zero innerHTML).
 */
export function renderHelpDocument(
  doc: Document,
  container: HTMLElement,
  helpDoc: HelpDocument,
  options: RenderHelpDocumentOptions = {},
): void {
  if (helpDoc.intro && helpDoc.intro.length > 0) {
    const introWrap = doc.createElement("div");
    introWrap.className = "help-intro";
    renderHelpBlocks(doc, introWrap, helpDoc.intro);
    container.appendChild(introWrap);
  }

  helpDoc.sections.forEach((sec, idx) => {
    const details = doc.createElement("details");
    details.className = "help-section";
    if (sec.id) {
      details.dataset["helpSectionId"] = sec.id;
    }
    if (options.openFirst && idx === 0) {
      details.open = true;
      details.setAttribute("open", "");
    }
    const summary = doc.createElement("summary");
    summary.className = "help-section-summary";
    summary.textContent = sec.title;
    const body = doc.createElement("div");
    body.className = "help-section-body";
    renderHelpBlocks(doc, body, sec.blocks);
    details.append(summary, body);
    container.appendChild(details);
  });
}
