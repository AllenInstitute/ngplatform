/**
 * The tool bar over the views while a label volume is edited: what is being
 * done (the whole organ, a structure, painting by hand) with that job's few
 * tools and what it waits for, the active segment and New segment, undo,
 * redo and saving; the rest is in the panel.  It sits at the top of the 2-D views, centred over them (not
 * over the 3-D view, where the left button rotates).
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { el, select } from "@ngplatform/sdk/dom";
import type { Editor } from "./editor.js";
import { iconButton } from "./icons.js";
import { LABEL_MAX } from "./label_volume.js";
import { type SegmentRow, segmentName } from "./segments.js";
import { BOXES, LEAST_BOXES } from "./organ_flow.js";
import { brushes, EDGES, type Job, JOBS, PAINT_TOOLS, type Tool, wayName, WAYS } from "./tools.js";

/** Narrower than this (px), the bar leaves out its hints and shortens the segment's name. */
const COMPACT = 800;

export class Toolbar {
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly bar: HTMLElement;
  private readonly offs: Disposer[] = [];
  private placed = "";
  private undoButton: HTMLButtonElement | undefined;
  private redoButton: HTMLButtonElement | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly editor: Editor,
  ) {
    this.overlay = ctx.ui.overlay();
    this.bar = el("div", { class: "sg-bar over-3d", role: "toolbar", "aria-label": "Segmentation tools" });
    this.overlay.element.append(this.bar);
    // Clicks on the bar are its own, not the views' under it.
    for (const type of ["mousedown", "dblclick", "wheel"]) this.bar.addEventListener(type, (e) => e.stopPropagation());
    // A button keeps no focus once clicked: Space and the tools' keys stay the views'.
    this.bar.addEventListener("click", () => {
      if (document.activeElement instanceof HTMLButtonElement && this.bar.contains(document.activeElement)) document.activeElement.blur();
    });
    this.offs.push(
      editor.onChanged(() => this.draw()),
      // Undo and Redo name what they take back, which may be a change to the workspace.
      ctx.workspace.onChanged(() => this.drawUndo()),
      ctx.viewer.onRendered(() => this.place()),
    );
    this.draw();
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    this.overlay.dispose();
  }

  /** Keeps the bar centred at the top of the 2-D views (below Neuroglancer's position bar). */
  private place(): void {
    if (this.bar.hidden) return;
    const panels = this.ctx.viewer.panels();
    if (panels.length === 0) return;
    const base = this.overlay.element.getBoundingClientRect();
    const span = barSpan(panels.map((p) => ({ kind: p.kind, rect: p.element.getBoundingClientRect() })));
    const top = span.top - base.top;
    const centre = (span.left + span.right) / 2 - base.left;
    const width = span.right - span.left;
    const key = `${Math.round(top)}/${Math.round(centre)}/${Math.round(width)}`;
    if (key === this.placed) return;
    this.placed = key;
    // Below the views' corner buttons (maximise, layout), which it would cover.
    this.bar.style.top = `${Math.round(top) + 30}px`;
    this.bar.style.left = `${Math.round(centre)}px`;
    // Narrow: only what is pressed, so that it stays on one line.
    this.bar.classList.toggle("sg-compact", width < COMPACT);
    this.bar.style.maxWidth = `${Math.max(120, Math.round(width) - 6)}px`;
  }

  /** Undo and Redo: what each takes, the last stroke or a change to the workspace (they undo as one history). */
  private drawUndo(): void {
    const e = this.editor;
    const what = (t: ReturnType<Editor["undoTarget"]>, redo: boolean) =>
      t === undefined ? "nothing" : t.kind === "stroke" ? (redo ? "the stroke undone" : "the last stroke") : `${t.label} (a change to the workspace)`;
    for (const [button, redo] of [[this.undoButton, false], [this.redoButton, true]] as const) {
      if (button === undefined) continue;
      const target = e.undoTarget(redo);
      button.title = `${redo ? "Redo" : "Undo"}: ${what(target, redo)} (${redo ? "Ctrl+Y" : "Ctrl+Z"})`;
      button.disabled = target === undefined;
    }
  }

  private draw(): void {
    const e = this.editor;
    const session = e.current;
    this.bar.hidden = !e.editing || session === undefined;
    if (this.bar.hidden || session === undefined) return;
    // Not while the segment picker is typed in: drawn when it is left.
    const typing = document.activeElement as HTMLElement | null;
    if (typing?.classList?.contains("sg-segment-select") && this.bar.contains(typing)) {
      typing.addEventListener("blur", () => this.draw(), { once: true });
      return;
    }
    const group = (...children: (Node | null)[]) => el("div", { class: "sg-group" }, ...children);
    const jobs = select(JOBS.map((j) => [j.id, j.short]), e.job, (v) => {
      // Declined (a mask made is not dropped): the job as it was.
      void e.setJob(v as Job).then(() => this.draw());
    }, "What to do");
    jobs.classList.add("sg-jobs");
    jobs.title = "What to do: its tools are shown here, its settings in the Segmentation panel";
    const work = e.job === "organ" ? this.organ(group) : e.job === "structure" ? this.structure(group) : this.paint(group);

    // The active segment: its colour, id and name, the others to choose from, and New segment.
    const rows = e.rows();
    const active = rows.find((r) => r.value === e.value);
    const segment =
      e.job === "organ"
        ? null
        : group(
            el("span", { class: "sg-chip", style: `background:${active?.colour ?? session.colour(e.value)}`, title: `Painting segment ${e.value}` }),
            segmentPicker(rows, e.value, (v) => e.activate(v)),
            iconButton("plus", `New segment (C): ${rowsMax(rows.map((r) => r.value), LABEL_MAX[session.volume.type])}`, () => e.newSegment()),
          );

    const undo = (this.undoButton = iconButton("undo", "Undo (Ctrl+Z)", () => e.undo(false)));
    const redo = (this.redoButton = iconButton("redo", "Redo (Ctrl+Y)", () => e.undo(true)));
    this.drawUndo();
    const save = iconButton("save", `Save ${session.layer} (${{ zarr: "OME-Zarr", "nii.gz": "NIfTI", dicom: "DICOM", outlines: "DICOM outlines" }[e.formatFor(session)]}; the format is in the Segmentation panel)${session.unsaved ? `: ${session.unsaved} change${session.unsaved === 1 ? "" : "s"} not saved` : ""}`, () => void e.save());
    save.classList.toggle("sg-unsaved", session.unsaved > 0);

    this.bar.replaceChildren(
      ...[group(jobs), ...work, segment, group(undo, redo, save)].filter((x): x is HTMLElement => x !== null),
      group(iconButton("close", "Stop editing: hide the tool bar (the Segmentation panel shows it again)", () => e.setEditing(false))),
    );
    this.placed = "";
    this.place();
  }

  /** Painting by hand: its tools, and the brush's size or how the tool works. */
  private paint(group: Group): (HTMLElement | null)[] {
    const e = this.editor;
    const tools = group(...PAINT_TOOLS.map((t) => iconButton(t.id, `${t.title} (${t.key}): ${t.hint}`, () => e.setTool(t.id), e.tool === t.id)));
    /** Two settings to choose between. */
    const either = (now: boolean, of: [boolean, string, string][], set: (v: boolean) => void) => {
      const s = el("div", { class: "segmented sg-dims" });
      for (const [v, label, title] of of) {
        s.append(el("button", { type: "button", title, "aria-pressed": String(now === v), onclick: () => {
          set(v);
          e.changed();
        } }, label));
      }
      return group(s);
    };
    if (brushes(e.tool)) {
      const unit = e.unit === "voxels" ? (e.radius === 1 ? "voxel" : "voxels") : e.unit;
      return [
        tools,
        group(
          iconButton("minus", "Smaller brush ([ or Alt+wheel)", () => e.brushSize(-1)),
          el("span", { class: "sg-value", title: "The brush's radius" }, `${e.radius} ${unit}`),
          iconButton("plus", "Larger brush (] or Alt+wheel)", () => e.brushSize(1)),
        ),
      ];
    }
    if (e.tool === "cut") return [tools, either(e.cutBy === "outline", [[false, "Line", "Cut in two along a line, which goes on past its ends"], [true, "Outline", "Cut out what is inside an outline"]], (v) => (e.cutBy = v ? "outline" : "line"))];
    if (e.tool === "lasso") return [tools, either(e.lassoErase, [[false, "Paint", "Paint inside the outline with the active segment"], [true, "Erase", "Erase inside the outline"]], (v) => (e.lassoErase = v))];
    if (e.tool === "fill") return [tools, either(e.fill3d, [[false, "2-D", "Fill the section clicked (F)"], [true, "3-D", "Fill in a box round the click (Shift+F)"]], (v) => (e.fill3d = v))];
    return [tools];
  }

  /** What is being done and how far along, with Stop. */
  private progress(group: Group, s: { text: string; fraction?: number }, stop: () => void, title: string): HTMLElement {
    return group(
      el("span", { class: "sg-status", title: s.text }, s.text),
      s.fraction === undefined ? null : el("progress", { class: "sg-progress", max: "1", value: String(s.fraction), "aria-label": s.text }),
      textButton("Stop", stop, title),
    );
  }

  /** Moving the views, or marking in them. */
  private hand(group: Group, mark: Tool, title: string): HTMLElement {
    const e = this.editor;
    return group(iconButton("move", "Move (M): the views as usual", () => e.setTool("move"), e.tool === "move"), iconButton("ai", title, () => e.setTool(mark), e.tool === mark));
  }

  /** Picking out a structure: how, then what it found, to accept, carry on or drop. */
  private structure(group: Group): HTMLElement[] {
    const e = this.editor;
    const way = e.way();
    if (e.quickStatus) return [this.progress(group, e.quickStatus, () => e.cancelPreview(), "Stop (Escape): nothing is painted")];
    const mark = way.ai === true ? "ai" : "quick";
    const hand = this.hand(group, mark, `${way.ai === true ? "Pick out (A)" : "Pick out (Q)"}: ${WAYS[way.id]?.hint ?? way.description ?? way.title}`);
    if (e.pending) {
      const spread = e.canSpread() ? textButton(`Follow ±${e.spreadCount}`, () => e.spread(), `Find it in up to ${e.spreadCount} sections each way too${way.propagate ? ", until it ends" : ""} (how many is in the Segmentation panel)`) : null;
      const accept = textButton("Accept", () => e.acceptPreview(), `Paint these ${e.pending.voxels.toLocaleString()} voxels with segment ${e.value} (Enter)`);
      accept.classList.add("sg-accept");
      return [hand, group(el("span", { class: "sg-value sg-wide-only" }, `${e.pending.voxels.toLocaleString()} voxels`), spread, accept, iconButton("close", "Drop it (Escape)", () => e.cancelPreview()))];
    }
    const ways = select(e.ways().map((m) => [m.id, wayName(m)]), way.id, (v) => e.chooseWay(v), "How to find it");
    ways.classList.add("sg-ways");
    ways.title = way.description ?? way.title;
    return [hand, group(ways)];
  }

  /** The whole organ: how far along, or the mask made, with its edge, to accept or drop. */
  private organ(group: Group): HTMLElement[] {
    const e = this.editor;
    const o = e.organ;
    if (o === undefined) {
      const find = textButton("Find the organ", () => void e.maskOrgan(), "Find the whole organ in the image: a mask to check, then accept");
      return [group(find)];
    }
    const drop = iconButton("close", "Drop the mask (Escape)", () => e.cancelPreview());
    if (o.state === "running") return [this.progress(group, o.status ?? { text: "Working…" }, () => e.stopOrgan(), o.made ? "Stop: the mask stays as it was" : "Stop: nothing is kept")];
    if (o.state === "failed") return [group(el("span", { class: "sg-status", title: o.problem }, "The model could not be loaded"), textButton("Try again", () => void e.retryOrgan(), o.problem), drop)];
    if (o.state === "boxes") {
      const run = textButton("Find the organ", () => void e.runOrganBoxes(), "Find it from these boxes");
      run.disabled = o.boxes.length < LEAST_BOXES;
      return [group(el("span", { class: "sg-status" }, `Drag tight boxes round it: ${o.boxes.length} of about ${BOXES}`), run, iconButton("close", e.pending ? "Back to the mask" : "Cancel", () => (e.pending ? o.dropBoxes() : e.stopOrgan())))];
    }
    const accept = textButton("Accept", () => e.acceptPreview(), `Paint the mask with segment ${e.value} (Enter)`);
    accept.classList.add("sg-accept");
    return [this.hand(group, "ai", "Correct the mask (A): click a piece left out, Shift+click one that does not belong"), group(el("span", { class: "sg-status sg-wide-only" }, "Click adds · Shift+click takes away")), group(edges(e)), group(accept, drop)];
  }
}

type Group = (...children: (Node | null)[]) => HTMLElement;

const textButton = (label: string, onclick: () => void, title: string) => el("button", { type: "button", class: "sg-text", title, onclick }, label);

/** The organ's mask kept closer to it or further out. */
export function edges(e: Editor): HTMLElement {
  const o = e.organ;
  const of = el("div", { class: "segmented sg-dims", role: "group", "aria-label": "The mask's edge" });
  for (const { keep, label, title } of EDGES) of.append(el("button", { type: "button", title, "aria-pressed": String(o?.keep === keep), onclick: () => void o?.setKeep(keep) }, label));
  return of;
}

/** The most segments the picker lists at once: typing narrows them. */
export const PICKER_MAX = 50;

/** The segments a search finds: by id (those starting with the digits typed first), else by name; at most `max`, and how many in all. */
export function findSegments(rows: SegmentRow[], query: string, max = PICKER_MAX): { found: SegmentRow[]; total: number } {
  const q = query.trim().toLowerCase();
  if (q === "") return { found: rows.slice(0, max), total: rows.length };
  const byId = /^\d+$/.test(q);
  const found: SegmentRow[] = [];
  let total = 0;
  for (const r of rows) {
    const hit = byId ? String(r.value).startsWith(q) : segmentName(r).toLowerCase().includes(q);
    if (!hit) continue;
    if (found.length < max) found.push(r);
    total++;
  }
  return { found, total };
}

/**
 * The active segment as a search box rather than a select: typing an id or
 * a name lists the segments found (at most PICKER_MAX), Enter takes the
 * first (or the id typed, a new one among them), Escape leaves it.  No
 * option is made per segment, so 100k segments cost nothing until searched.
 */
export function segmentPicker(rows: SegmentRow[], value: number, choose: (value: number) => void): HTMLElement {
  const label = (r: SegmentRow | undefined, v: number) => `${v} · ${r ? segmentName(r) : `Segment ${v}`}`;
  const current = rows.find((r) => r.value === value);
  const input = el("input", { class: "text-input sg-segment-select", type: "search", value: label(current, value), placeholder: "Segment id or name", title: "The active segment: tools paint it. Type an id or a name to find another", "aria-label": "Active segment", "aria-autocomplete": "list", role: "combobox", "aria-expanded": "false" }) as HTMLInputElement;
  const list = el("div", { class: "sg-picker-list", role: "listbox", hidden: true });
  let found: SegmentRow[] = [];
  const show = () => {
    const query = input.value === label(current, value) ? "" : input.value;
    const r = findSegments(rows, query);
    found = r.found;
    list.replaceChildren(
      ...found.map((row) => {
        const option = el("div", { class: `sg-picker-option${row.value === value ? " sg-active" : ""}`, role: "option", "aria-selected": String(row.value === value) }, el("span", { class: "sg-chip", style: `background:${row.colour}` }), el("span", { class: "sg-id" }, String(row.value)), el("span", { class: "sg-name" }, segmentName(row)));
        // Before the box loses its focus.
        option.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          pick(row.value);
        });
        return option;
      }),
      r.total > found.length ? el("div", { class: "sg-picker-more hint" }, `${(r.total - found.length).toLocaleString()} more: type to narrow`) : "",
      r.total === 0 ? el("div", { class: "sg-picker-more hint" }, /^\d+$/.test(query.trim()) ? `Enter: segment ${query.trim()} (new)` : "No segment found.") : "",
    );
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };
  const pick = (v: number) => {
    list.hidden = true;
    input.blur();
    choose(v);
  };
  input.addEventListener("focus", () => {
    input.select?.();
    show();
  });
  input.addEventListener("input", show);
  input.addEventListener("keydown", (k) => {
    if (k.key === "Enter") {
      const typed = input.value.trim();
      if (/^\d+$/.test(typed) && Number(typed) > 0) pick(Number(typed));
      else if (found[0] !== undefined) pick(found[0].value);
    } else if (k.key === "Escape") {
      input.value = label(current, value);
      input.blur();
    }
    // The tools' keys are not the views' while typing here.
    k.stopPropagation();
  });
  input.addEventListener("blur", () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.value = label(current, value);
  });
  return el("span", { class: "sg-picker" }, input, list);
}

/**
 * What New segment will give, for its tooltip.  A loop, not Math.max over a
 * spread: a copied segmentation can have more segments than a call takes
 * arguments.
 */
export function rowsMax(values: number[], max: number): string {
  let top = 0;
  for (const v of values) if (v > top) top = v;
  return top < max ? `segment ${top + 1}` : "the smallest unused id";
}

interface PanelRect {
  kind: "2d" | "3d";
  rect: { left: number; right: number; top: number; bottom: number };
}

/**
 * Where the bar goes: across the top row of the 2-D views (those whose top
 * is the highest), so in a layout with a 3-D view beside them (xy-3d,
 * 4panel) it does not cover the 3-D view.  When a 3-D view sits between
 * 2-D views in that row, the widest 2-D view alone; with no 2-D view, all
 * the views.
 */
export function barSpan(panels: PanelRect[]): { left: number; right: number; top: number } {
  const flat = panels.filter((p) => p.kind === "2d");
  const use = flat.length ? flat : panels;
  const top = Math.min(...use.map((p) => p.rect.top));
  const row = use.filter((p) => p.rect.top < top + 4);
  let left = Math.min(...row.map((p) => p.rect.left));
  let right = Math.max(...row.map((p) => p.rect.right));
  const between = panels.some((p) => p.kind === "3d" && flat.length > 0 && p.rect.left < right - 1 && p.rect.right > left + 1 && p.rect.top < top + 40 && p.rect.bottom > top);
  if (between) {
    const widest = row.reduce((a, b) => (b.rect.right - b.rect.left > a.rect.right - a.rect.left ? b : a));
    left = widest.rect.left;
    right = widest.rect.right;
  }
  return { left, right, top };
}
