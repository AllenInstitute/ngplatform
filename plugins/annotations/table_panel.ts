/**
 * The annotation table, in the Activity dock: every annotation of the
 * scene's local annotation layers, found by a query, sorted by a column;
 * a click goes to one and selects it, and the editor beside the table sets
 * its name, group, values and comments, or deletes it.  The table is saved
 * as CSV, and CSV read into the layers.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, el, emptyState, icon, select } from "@ngplatform/sdk/dom";
import { askUnit } from "@ngplatform/sdk/units";
import type { Annotate, Selected } from "./annotate.js";
import { csvChooser, openCsv, saveCsv } from "./csv_files.js";
import { commentControls, valueControls } from "./editor.js";
import { BUILTIN_COLUMNS, type Column, fieldColumns, matches, parseQuery, type Row, rowName, sortRows, type TableLayer } from "./table.js";
import { ANNOTATIONS_PANEL } from "./manifest.js";
import { physical } from "./ui.js";
import { type Field, fieldsOf } from "./values.js";

/** A line icon inside a heading's text, at its size; `label` names it where it stands for a word. */
function inline(name: string, label?: string): SVGSVGElement {
  const mark = icon(name);
  mark.classList.add("inline-icon");
  if (label !== undefined) {
    mark.removeAttribute("aria-hidden");
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", label);
  }
  return mark;
}

/** Rows drawn at once; a query finds the others. */
const MAX_ROWS = 500;

const POWER = { length: 1, area: 2, volume: 3 } as const;

export class TablePanel {
  private query = "";
  /** "" for every layer. */
  private layer = "";
  private sort: { key: string; descending: boolean } | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly model: Annotate,
  ) {}

  /** Saves the rows found as CSV. */
  private async save(): Promise<void> {
    const asked = askUnit(this.ctx.viewer);
    if (asked) await asked;
    const v = this.view();
    saveCsv(this.ctx, v.rows, v.layers);
  }

  /** The layers shown, their rows (found and sorted) and columns. */
  private view(): { layers: TableLayer[]; rows: Row[]; all: number; columns: Column[]; fields: Field[] } {
    const layers = this.model.layers().filter((l) => this.layer === "" || l.spec.name === this.layer);
    const fields = layers.flatMap((l) => fieldsOf(l.spec, l.meta));
    // Fields after the name and group, before the size; the layer when there are several.
    const columnsOf = (f: Field[], several: boolean) => {
      const builtin = BUILTIN_COLUMNS.filter((c) => c.key !== "id" && (c.key !== "layer" || several));
      return [...builtin.slice(0, 3), ...fieldColumns(f), ...builtin.slice(3)];
    };
    const all = this.layer === "" ? this.model.allRows() : this.model.rows(layers);
    const terms = parseQuery(this.query);
    let rows = terms.length ? all.filter((r) => matches(r, terms, [...columnsOf(fields, true), BUILTIN_COLUMNS.find((c) => c.key === "id")!])) : all;
    // The fields of the layers whose annotations are found.
    const found = new Set(rows.map((r) => r.layer));
    const shown = rows.length ? layers.filter((l) => found.has(l.spec.name)).flatMap((l) => fieldsOf(l.spec, l.meta)) : fields;
    const columns = columnsOf(shown, (rows.length ? found.size : layers.length) > 1);
    const sortBy = this.sort && columns.find((c) => c.key === this.sort!.key);
    if (sortBy) rows = sortRows(rows, sortBy, this.sort!.descending);
    return { layers, rows, all: all.length, columns, fields: shown };
  }

  render(host: HTMLElement): Disposer {
    host.classList.add("an-table-panel");
    const search = el("input", { class: "text-input an-search", type: "search", placeholder: "Find: text, or celltype:basket, size>2, group=, -word", "aria-label": "Find annotations", value: this.query }) as HTMLInputElement;
    search.addEventListener("input", () => {
      this.query = search.value;
      draw(true);
    });
    const layerSlot = el("span", {});
    const count = el("span", { class: "faint an-count" });
    const file = csvChooser((f) => void openCsv(this.ctx, this.model, f, this.layer || undefined));
    const save = button("Save CSV", () => void this.save(), "The rows found, as CSV: values, sizes, comments and coordinates");
    const remove = button("Delete found…", () => void this.deleteFound(), "Delete every annotation the query finds");
    const toolbar = el(
      "div",
      { class: "row an-toolbar" },
      search,
      layerSlot,
      count,
      el("span", { class: "spacer" }),
      save,
      button("Open CSV…", () => file.click(), "Add or update annotations from a CSV table (as saved here, or a spreadsheet's)"),
      remove,
      file,
    );
    const tableWrap = el("div", { class: "an-table-scroll" });
    const editor = el("div", { class: "an-editor" });
    host.append(toolbar, el("div", { class: "an-table-body" }, tableWrap, editor));

    let shown = "";
    let shownEditor = "";
    const draw = (force = false) => {
      // Hidden (another tab of the dock, or the dock closed): drawn when shown again.
      if (host.offsetParent === null) {
        shown = shownEditor = "";
        return;
      }
      const v = this.view();
      const selected = this.model.selected;
      const key = JSON.stringify([v.rows.map((r) => [r.layer, r.id, r.description, r.groupPath, r.values, r.size?.value, r.comments.length]), v.columns.map((c) => c.key), this.sort, v.all, this.model.layers().map((l) => l.spec.name), this.layer]);
      if (key !== shown || force) {
        shown = key;
        save.disabled = remove.disabled = v.rows.length === 0;
        this.drawTable(tableWrap, v, layerSlot, count, () => draw(true));
      }
      // The selected row, and its editor.
      for (const tr of tableWrap.querySelectorAll<HTMLElement>("tr[data-key]")) tr.classList.toggle("an-current", tr.dataset.key === (selected ? `${selected.layer}|${selected.id}` : ""));
      const l = selected && this.model.layer(selected.layer);
      const a = l?.spec.annotations.find((x) => x.id === selected!.id);
      const editorKey = JSON.stringify([selected, a, l?.meta.values[selected?.id ?? ""], l?.meta.comments[selected?.id ?? ""], l?.spec.annotationProperties, l?.meta.fields, l?.meta.groups]);
      if (editorKey !== shownEditor || force) {
        // Keep what is being typed: an editor is drawn again only when it is not focused, or its annotation changed
        // (and when the focus leaves it).
        const typing = editor.contains(document.activeElement) && editor.dataset.key === (selected ? `${selected.layer}|${selected.id}` : "");
        if (!typing || force) {
          shownEditor = editorKey;
          this.drawEditor(editor, selected);
        }
      }
    };
    draw();
    let last: string | undefined;
    const off = this.model.onChange(() => {
      const now = this.model.selected ? `${this.model.selected.layer}|${this.model.selected.id}` : "";
      draw();
      if (now !== last) {
        last = now;
        tableWrap.querySelector("tr.an-current")?.scrollIntoView({ block: "nearest" });
      }
    });
    editor.addEventListener("focusout", (e) => {
      if (!editor.contains(e.relatedTarget as Node | null)) requestAnimationFrame(() => draw());
    });
    const visible = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) draw();
    });
    visible.observe(host);
    return () => {
      off();
      visible.disconnect();
    };
  }

  private drawTable(host: HTMLElement, v: ReturnType<TablePanel["view"]>, layerSlot: HTMLElement, count: HTMLElement, redraw: () => void): void {
    const names = this.model.layers().map((l) => l.spec.name);
    if (this.layer && !names.includes(this.layer)) this.layer = "";
    layerSlot.replaceChildren(
      select([["", "Every layer"], ...names.map((n) => [n, n] as [string, string])], this.layer, (value) => {
        this.layer = value;
        redraw();
      }, "Layer"),
    );
    count.textContent = v.rows.length === v.all ? `${v.all} annotation${v.all === 1 ? "" : "s"}` : `${v.rows.length} of ${v.all}`;
    if (v.all === 0) {
      // The Annotations panel has the tools.
      host.replaceChildren(emptyState("No annotations yet.", { label: "Draw…", run: () => this.ctx.ui.showPanel(ANNOTATIONS_PANEL) }));
      return;
    }
    const head = el(
      "tr",
      {},
      ...v.columns.map((c) => {
        const on = this.sort?.key === c.key;
        return el(
          "th",
          {
            class: `an-sortable${c.number ? " num" : ""}`,
            title: `Sort by ${c.title.toLowerCase()}`,
            "aria-sort": on ? (this.sort!.descending ? "descending" : "ascending") : undefined,
            onclick: () => {
              this.sort = on && !this.sort!.descending ? { key: c.key, descending: true } : on ? undefined : { key: c.key, descending: false };
              redraw();
            },
          },
          c.key === "comments" ? inline("comment", c.title) : c.title,
          on ? inline(this.sort!.descending ? "arrow-down" : "arrow-up") : "",
        );
      }),
    );
    const body = el("tbody", {});
    for (const r of v.rows.slice(0, MAX_ROWS)) {
      const cells = v.columns.map((c) => {
        if (c.key === "size") return el("td", { class: "num" }, r.size && Number.isFinite(r.size.value) ? physical(r.size.value, POWER[r.size.quantity]) : "");
        if (c.key === "comments") return el("td", { class: "num", title: r.comments.map((x) => x.text).join("\n") }, r.comments.length ? String(r.comments.length) : "");
        if (c.key === "type") return el("td", { class: "faint" }, c.text(r));
        if (c.number) return el("td", { class: "num" }, c.text(r));
        return el("td", {}, c.text(r));
      });
      body.append(el("tr", { class: "an-click", "data-key": `${r.layer}|${r.id}`, onclick: () => this.model.select({ layer: r.layer, id: r.id }) }, ...cells));
    }
    host.replaceChildren(
      el("table", { class: "an-table" }, el("thead", {}, head), body),
      v.rows.length > MAX_ROWS ? el("p", { class: "hint" }, `The first ${MAX_ROWS} of ${v.rows.length}: a query finds the others.`) : "",
      v.rows.length === 0 ? el("p", { class: "empty" }, "No annotation matches.") : "",
    );
  }

  // -------------------------------------------------------------- editor

  private drawEditor(host: HTMLElement, selected: Selected | undefined): void {
    const l = selected && this.model.layer(selected.layer);
    const a = l?.spec.annotations.find((x) => x.id === selected!.id);
    const key = selected ? `${selected.layer}|${selected.id}` : "";
    // Another annotation's editor starts at its top.
    if (host.dataset.key !== key) host.scrollTop = 0;
    host.dataset.key = key;
    if (!selected || l === undefined || a === undefined) {
      host.replaceChildren(el("p", { class: "hint" }, "Select a row to edit it here."));
      return;
    }
    const name = selected.layer;
    const row = this.model.rows([{ ...l, spec: { ...l.spec, annotations: [a] } }])[0];
    const parts: (HTMLElement | string)[] = [];
    parts.push(
      el(
        "div",
        { class: "an-editor-head" },
        el("strong", {}, rowName(row)),
        el("span", { class: "faint" }, `${row.size && Number.isFinite(row.size.value) ? physical(row.size.value, POWER[row.size.quantity]) + " · " : ""}${name}`),
      ),
      el(
        "div",
        { class: "row" },
        button("Go to", () => this.model.select(selected), "Move the views to it"),
        button("Delete", () => this.model.delete([selected]), "Delete the annotation (Undo brings it back)"),
      ),
    );
    if (l.managed) {
      parts.push(el("p", { class: "hint" }, "A region of track filtering: its name and shape are set in Track filtering. Comments are kept here."));
    } else {
      const description = el("input", { class: "text-input", value: a.description ?? "", placeholder: "Not named", "aria-label": "Name" }) as HTMLInputElement;
      description.addEventListener("change", () => this.model.rename(selected, description.value));
      parts.push(el("label", { class: "field" }, el("span", {}, "Name"), description));
      parts.push(...valueControls(this.ctx, this.model, selected, () => this.drawEditor(host, selected)));
    }
    parts.push(el("h4", { class: "section-title" }, "Comments"), ...commentControls(this.model, selected));
    host.replaceChildren(...parts);
  }

  // ------------------------------------------------------------- actions

  /** Deletes the annotations found, but track filtering's regions (deleted one at a time, or in its tab). */
  private async deleteFound(): Promise<void> {
    const found = this.view().rows;
    const rows = found.filter((r) => !r.managed);
    if (rows.length === 0) return this.ctx.ui.toast(found.length ? "The annotations found are track filtering's regions: delete them one at a time, or in the Filtering tab." : "Nothing found to delete.");
    const kept = found.length - rows.length;
    if (!(await this.ctx.ui.confirm(`Delete the ${rows.length} annotation${rows.length === 1 ? "" : "s"} found${this.query ? ` by “${this.query}”` : ""}${kept ? ` (not the ${kept} track filtering region${kept === 1 ? "" : "s"})` : ""}? Undo brings them back.`))) return;
    this.model.delete(rows.map((r) => ({ layer: r.layer, id: r.id })));
  }
}
