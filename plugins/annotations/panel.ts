/**
 * The Annotations panel: the drawing tools, the list of what is drawn
 * (newest first), and below it everything about the one selected: its name
 * and size, an image's values at it, its group, values, label and comments.
 * Layers, groups and fields are in a card below, and reading an image
 * inside an atlas label in another.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, card, checkbox, el, emptyState, field, icon, iconButton, info, numberInput, region, select, statusLine } from "@ngplatform/sdk/dom";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { incomplete } from "@ngplatform/sdk/pieces";
import { askUnit } from "@ngplatform/sdk/units";
import { asJob } from "@ngplatform/sdk/work";
import type { Annotate, Selected } from "./annotate.js";
import type { AnnotatePanel } from "./annotate_panel.js";
import { csvChooser, openCsv, saveCsv } from "./csv_files.js";
import { degrees, ICON_OF, mmPerCoordinate, sidesOf, sizeText, withSide } from "./draw.js";
import type { Drawing } from "./drawing.js";
import { commentControls, valueControls } from "./editor.js";
import { type GlobalSpace, mmOf } from "./geometry.js";
import { groupPath, groupsOf, groupTree, writeGroups } from "./groups.js";
import type { Label, Labels } from "./labels.js";
import { SHOWN, TABLE_PANEL } from "./manifest.js";
import { type AnnotationJson, linesAngle, measure, powerOf } from "./measure.js";
import { linePlot } from "./plot.js";
import { type Method, read, type ProfileReading, readableShapes, type Reading, saveProfile, saveStatistics, TooMuch } from "./readings.js";
import { rankOf, space, toGlobalOf } from "./scene.js";
import type { Statistics } from "./statistics_panel.js";
import { BUILTIN_COLUMNS, matches, parseQuery, type Row, rowName, TYPE_NAMES } from "./table.js";
import { type Tool, toolInfo, TOOLS } from "./tools.js";
import { fmt, lengthUnit, physical } from "./ui.js";
import { fieldsOf } from "./values.js";
import { layerStore, readableImages, type Voxels } from "./voxels.js";

/** Rows drawn at first, and added by Show more. */
export const ROWS_STEP = 200;
/** With more than this many, the list has a box to find one. */
const FIND_FROM = 12;

const READ_TITLE: Record<Reading["kind"], string> = { point: "Image at it", profile: "Image along it", shape: "Image inside it" };
const kindOf = (a: AnnotationJson): Reading["kind"] => (a.type === "point" ? "point" : a.type === "line" || a.type === "polyline" ? "profile" : "shape");

interface PanelParts {
  model: Annotate;
  drawing: Drawing;
  labels: Labels;
  voxels: Voxels;
  setup: AnnotatePanel;
  statistics: Statistics;
}

export class MainPanel {
  private readonly model: Annotate;
  private readonly drawing: Drawing;
  private readonly labels: Labels;
  /** The label selected (an annotation selected is the model's). */
  private label: string | undefined;
  private query = "";
  private limit = ROWS_STEP;
  /** Choices for reading images, this visit. */
  private image = "";
  private level: number | undefined;
  private method: Method = "nearest";
  /** The reading shown or under way: what it is of, and what came of it. */
  private reading: { key: string; result?: Reading; error?: string; mend?: { label: string; run(): void }; done?: number } | undefined;
  private reader: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Statistics of every shape being saved. */
  private saving: { control: AbortController; text: string } | undefined;
  private redraw: (() => void) | undefined;
  private readonly selection: FollowSelection;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly parts: PanelParts,
  ) {
    this.selection = new FollowSelection(ctx, (name) => readableImages(ctx).includes(name), () => this.redraw?.());
    this.model = parts.model;
    this.drawing = parts.drawing;
    this.labels = parts.labels;
  }

  dispose(): void {
    this.selection.dispose();
    clearTimeout(this.timer);
    this.reader?.abort();
    this.saving?.control.abort();
  }

  /** Selects a label (its text ready to type over), or an annotation when none. */
  selectLabel(id: string | undefined, type = false): void {
    this.label = id;
    if (id !== undefined) this.model.selected = undefined;
    this.redraw?.();
    if (type) this.type();
  }

  /** Puts the keyboard in the name (or the label's text), to type over it. */
  private type(): void {
    this.nameInput?.focus();
    this.nameInput?.select();
  }
  private nameInput: HTMLInputElement | undefined;

  render(host: HTMLElement): Disposer {
    const { model, drawing, labels } = this;
    const buttons = TOOLS.map((t) =>
      el(
        "button",
        { type: "button", title: `${t.title} (${t.key.toUpperCase()}). ${t.how}`, "aria-keyshortcuts": t.key, "data-tool": t.id, onclick: () => drawing.set(t.id) },
        icon(t.icon),
        el("span", {}, t.title),
        el("kbd", { "aria-hidden": "true" }, t.key.toUpperCase()),
      ),
    );
    const tools = el("div", { class: "segmented an-tools", role: "group", "aria-label": "Drawing tools" }, ...buttons);
    const hint = region((state: { tool: Tool | undefined; drafting: boolean; named: number; groups: number }) => this.hint(state), { class: "an-hint", role: "status" });
    const into = region(() => this.into());
    const find = el("input", { class: "text-input", type: "search", placeholder: "Find", "aria-label": "Find an annotation" }) as HTMLInputElement;
    find.addEventListener("input", () => {
      this.query = find.value;
      this.limit = ROWS_STEP;
      draw();
    });
    const list = region((v: ReturnType<MainPanel["view"]>) => this.list(v), { class: "an-list", role: "group", "aria-label": "Drawn, newest first" });
    const file = csvChooser((f) => void openCsv(this.ctx, model, f));
    const foot = region(({ any, shapes, image, saving }: { any: boolean; shapes: number; image: string; saving: boolean }) => [
      any ? button("Table", () => this.ctx.ui.showPanel(TABLE_PANEL), "Every annotation in a table in the Activity dock: sorted, searched, edited") : null,
      any ? button("Save CSV", () => void this.saveAll(), "Every annotation with its coordinates, size, values and comments") : null,
      button("Open CSV…", () => file.click(), "Add or update annotations from a CSV table (as saved here, or a spreadsheet's)"),
      shapes > 0 && image && !saving ? button("Save statistics", () => void this.saveStatistics(), `${image}'s mean, SD, range and median inside every box and ellipsoid (${shapes}), as CSV`) : null,
    ], { class: "row" });
    const savingLine = statusLine();
    const drawn = el("div", { class: "stack", role: "region", "aria-label": "Drawn" }, find, list, foot, savingLine, file);
    // The one selected, in parts that are drawn again by themselves: typing in one is not lost when another changes.
    const head = region(() => this.head());
    const size = region(() => this.size());
    const values = region(() => this.values(), { class: "stack" });
    const status = statusLine();
    const more = region(() => this.more(), { class: "stack an-editor-in-panel" });
    const details = el("section", { class: "an-details stack", "aria-label": "Selected" }, head, size, values, status, more);
    const empty = emptyState("Nothing to draw on yet.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });

    const setupCard = this.card("annotations.layers", "Layers, groups and fields", (body) => this.parts.setup.render(body));
    const statisticsCard = this.card("annotations.statistics", "An image inside a label", (body) => this.parts.statistics.render(body));
    host.append(el("div", { class: "an" }, el("div", { class: "stack" }, empty, tools, hint, into, drawn, details), setupCard.element, statisticsCard.element));

    // Parts whose contents someone is typing in are drawn when they leave.
    const guarded = [head, size, more].map((part) => {
      let of = "";
      part.addEventListener("focusout", (e) => {
        if (!part.contains(e.relatedTarget as Node | null)) requestAnimationFrame(draw);
      });
      return (key: unknown, what: string) => {
        const typing = part.contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement!.tagName) && of === what;
        if (typing) return;
        of = what;
        part.update(key as never);
      };
    });

    const draw = () => {
      if (this.model.selected !== undefined) this.label = undefined;
      if (this.label !== undefined && !labels.list().some((l) => l.id === this.label)) this.label = undefined;
      const some = space(this.ctx).names.length > 0;
      empty.hidden = some;
      const tool = drawing.tool;
      buttons.forEach((b, i) => {
        b.setAttribute("aria-pressed", String(TOOLS[i].id === tool));
        b.disabled = !some;
      });
      const all = model.allRows();
      const named = all.filter((r) => r.description !== "" && labels.of(r.layer, r.id) === undefined).length;
      hint.hidden = !some;
      hint.update({ tool, drafting: drawing.drafting, named: tool === "label" ? named : 0, groups: tool === "label" ? labels.trackGroups() : 0 });
      const layers = model.layers().filter((l) => !l.managed);
      const chosen = model.chosen();
      into.update(layers.map((l) => [l.spec.name, l.spec.name === chosen && [l.meta.activeGroup, groupsOf(l.spec, l.meta)]]) as never);
      find.hidden = all.length <= FIND_FROM && this.query === "";
      const view = this.view(all);
      // The row someone is on with the keyboard keeps it.
      const on = list.contains(document.activeElement) ? document.activeElement!.getAttribute("data-key") : undefined;
      if (list.update(view) && on !== undefined) [...list.querySelectorAll<HTMLElement>("button[data-key]")].find((b) => b.getAttribute("data-key") === on)?.focus();
      list.hidden = view.sections.length === 0 && this.query === "";
      const images = this.images();
      foot.update({ any: all.length > 0, shapes: images.length ? readableShapes(this.ctx).length : 0, image: this.image, saving: this.saving !== undefined });
      if (this.saving) savingLine.progress(this.saving.text, () => this.saving?.control.abort());
      else savingLine.clear();
      // The one selected.
      const at = this.selected();
      const label = this.label === undefined ? undefined : labels.list().find((l) => l.id === this.label);
      const key = at ? `${at.target.layer}|${at.target.id}` : (this.label ?? "");
      details.hidden = key === "";
      drawing.mark(undefined);
      guarded[0]([key, at?.a.description, at?.managed, label?.text], key);
      guarded[1](at && [key, at.a, this.toGlobal(at)([0, 0, 0]), this.toGlobal(at)([1, 1, 1]), space(this.ctx)], key);
      const record = at && model.layer(at.target.layer)!;
      guarded[2](
        at ? [key, at.a.props, record!.meta.values[at.target.id], record!.meta.comments[at.target.id], record!.spec.annotationProperties, record!.meta.fields, record!.meta.groups, this.labels.of(at.target.layer, at.target.id)] : label,
        key,
      );
      this.readSoon(at);
      const r = this.reading;
      values.update([at && [key, images, this.image, this.level, this.method], r?.key, r?.result !== undefined, r?.error !== undefined] as never);
      if (at === undefined || r === undefined || r.result) status.clear();
      else if (r.error) {
        status.error(
          r.error,
          r.mend ?? {
            label: "Retry",
            run: () => {
              this.reading = undefined;
              draw();
            },
          },
        );
      } else if (r.done !== undefined) status.progress(`Reading ${this.image}: ${Math.round(100 * r.done)}%`);
      else status.progress(`Reading ${this.image}…`);
      setupCard.element.hidden = !some;
      statisticsCard.element.hidden = !this.parts.statistics.offered();
    };
    this.redraw = draw;
    draw();
    let last = "";
    const offs = [
      model.onChange(() => {
        draw();
        const now = model.selected?.id ?? "";
        if (now !== last) list.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
        last = now;
      }),
      drawing.onChange(draw),
      labels.onChange(draw),
      () => setupCard.off(),
      () => statisticsCard.off(),
    ];
    // Keys draw, and a tool stays on, only while the panel is in sight.
    const shown = (on: boolean) => {
      this.ctx.context.set(SHOWN, on);
      if (!on) {
        drawing.set(undefined);
        drawing.mark(undefined);
      } else draw();
    };
    const visible = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => shown(entries[entries.length - 1].isIntersecting));
    visible?.observe(host);
    return () => {
      visible?.disconnect();
      shown(false);
      offs.forEach((off) => off());
      this.redraw = undefined;
    };
  }

  /** A card whose contents are drawn once it is first opened. */
  private card(id: string, title: string, render: (body: HTMLElement) => Disposer): { element: HTMLDetailsElement; off(): void } {
    const element = card(id, title, {});
    let off: Disposer | undefined;
    const open = () => {
      if (element.open && off === undefined) off = render(element.querySelector<HTMLElement>(".card-body")!);
    };
    element.addEventListener("toggle", open);
    open();
    return { element, off: () => off?.() };
  }

  // -------------------------------------------------------------- tools

  private hint({ tool, drafting, named, groups }: { tool: Tool | undefined; drafting: boolean; named: number; groups: number }): (HTMLElement | null)[] {
    if (tool === undefined) return [el("p", { class: "hint" }, "Press a tool, or its key, then click in the views. Dragging still moves them.")];
    return [
      el("p", { class: "hint" }, `${toolInfo(tool).how} ${drafting ? "Esc drops it." : "Esc puts the tool down."}`),
      named > 0 || groups > 0
        ? el(
            "div",
            { class: "row" },
            named > 0 ? button(`Label the ${named} named`, () => this.labels.labelNamed(), "A label for each named annotation without one, following its name") : null,
            groups > 0 ? button("Label the track groups", () => this.labels.labelGroups(), "A label at the middle of each group of Track filtering") : null,
          )
        : null,
    ];
  }

  /** Where new shapes go, when there is a choice. */
  private into(): HTMLElement | null {
    const layers = this.model.layers().filter((l) => !l.managed);
    const name = this.model.chosen();
    const l = layers.find((x) => x.spec.name === name);
    if (l === undefined) return null;
    const groups = groupsOf(l.spec, l.meta);
    if (layers.length < 2 && groups.length === 0) return null;
    const layer = layers.length < 2 ? null : field("New ones go to", select(layers.map((x) => [x.spec.name, x.spec.name]), name!, (v) => this.model.choose(v), "New ones go to"));
    const group =
      groups.length === 0
        ? null
        : field(
            layer ? "In group" : "New ones go to",
            select([["0", "No group"], ...groupTree(groups).map(({ group: g }) => [String(g.value), groupPath(groups, g.value)] as [string, string])], String(l.meta.activeGroup ?? 0), (v) => {
              const now = this.model.layer(name!);
              if (now) this.model.write(name!, ...writeGroups(now.spec, now.meta, groupsOf(now.spec, now.meta), Number(v) || 0));
            }, "Group new ones go to"),
          );
    return el("div", { class: "grid-2" }, layer, group);
  }

  // --------------------------------------------------------------- list

  /** What the list shows: each layer's annotations newest first (the layer drawn in first), then the labels. */
  private view(all: Row[]): { sections: { title: string; count: number; rows: { key: string; icon: string; name: string; named: boolean; size: string; title: string }[] }[]; selected: string; rest: number } {
    const terms = parseQuery(this.query);
    const found = terms.length ? all.filter((r) => matches(r, terms, BUILTIN_COLUMNS)) : all;
    const byLayer = new Map<string, Row[]>();
    for (const r of found) {
      const rows = byLayer.get(r.layer);
      if (rows) rows.push(r);
      else byLayer.set(r.layer, [r]);
    }
    const chosen = this.model.chosen();
    const names = [...byLayer.keys()].sort((a, b) => Number(b === chosen) - Number(a === chosen));
    let left = this.limit;
    const sections: ReturnType<MainPanel["view"]>["sections"] = [];
    for (const name of names) {
      const rows = byLayer.get(name)!;
      const shown = rows.slice(Math.max(0, rows.length - left)).reverse();
      left -= shown.length;
      if (shown.length === 0) continue;
      sections.push({
        title: name,
        count: rows.length,
        rows: shown.map((r) => ({
          key: `${r.layer}|${r.id}`,
          icon: ICON_OF[r.type] ?? "dot",
          name: r.description || (TYPE_NAMES[r.type] ?? r.type),
          named: r.description !== "",
          size: r.size && Number.isFinite(r.size.value) ? sizeText(r.size) : "",
          title: [rowName(r), r.groupPath, r.comments.length ? `${r.comments.length} comment${r.comments.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "),
        })),
      });
    }
    // An annotation's label is with the annotation, unless that is gone.
    const q = this.query.trim().toLowerCase();
    const labels = this.labels
      .list()
      .filter((l) => (l.anchor.kind !== "annotation" || !this.labels.placed(l)) && (q === "" || l.text.toLowerCase().includes(q)))
      .map((l) => ({
        key: `label|${l.id}`,
        icon: "text",
        name: l.text || "Label",
        named: l.text !== "",
        size: this.labels.placed(l) ? (l.visible ? "" : "hidden") : l.anchor.kind === "group" ? "no such group" : "its shape is gone",
        title: l.anchor.kind === "group" ? "Label of a track group" : "Label",
      }))
      .reverse();
    if (labels.length) sections.push({ title: "Labels", count: labels.length, rows: labels });
    const s = this.model.selected;
    return { sections, selected: s ? `${s.layer}|${s.id}` : this.label ? `label|${this.label}` : "", rest: Math.max(0, found.length - this.limit) };
  }

  private list({ sections, selected, rest }: ReturnType<MainPanel["view"]>): HTMLElement[] {
    if (sections.length === 0) return [el("p", { class: "empty" }, "None found.")];
    // One layer needs no heading.
    const headed = sections.length > 1 || sections[0].title === "Labels";
    const press = (key: string) => {
      const cut = key.lastIndexOf("|");
      const [layer, id] = [key.slice(0, cut), key.slice(cut + 1)];
      const label = layer === "label" ? this.labels.list().find((l) => l.id === id) : undefined;
      if (label === undefined) {
        this.label = undefined;
        this.model.select({ layer, id });
        return;
      }
      this.selectLabel(id);
      if (label.anchor.kind === "point") this.ctx.viewer.setPosition(label.anchor.position);
    };
    const remove = (key: string) => {
      const cut = key.lastIndexOf("|");
      if (key.startsWith("label|")) this.labels.remove(key.slice(cut + 1));
      else this.model.delete([{ layer: key.slice(0, cut), id: key.slice(cut + 1) }]);
    };
    const out: HTMLElement[] = [];
    for (const s of sections) {
      if (headed) out.push(el("div", { class: "an-list-head faint" }, el("span", {}, s.title), el("span", { class: "an-count" }, s.count.toLocaleString("en-GB"))));
      for (const r of s.rows) {
        out.push(
          el(
            "button",
            {
              type: "button",
              class: `an-item${r.named ? "" : " an-unnamed"}`,
              "data-key": r.key,
              title: `${r.title}. Press to go to it.`,
              "aria-current": r.key === selected ? "true" : undefined,
              onclick: () => press(r.key),
              ondblclick: () => this.type(),
              onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Delete") remove(r.key);
                else if (e.key === "F2") this.type();
                else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  const all = [...(e.currentTarget as HTMLElement).parentElement!.querySelectorAll<HTMLElement>("button.an-item")];
                  all[all.indexOf(e.currentTarget as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                } else return;
                e.preventDefault();
              },
            },
            icon(r.icon),
            el("span", { class: "an-item-name" }, r.name),
            el("span", { class: "an-item-size" }, r.size),
          ),
        );
      }
    }
    if (rest > 0) {
      out.push(
        button(`Show ${Math.min(ROWS_STEP, rest).toLocaleString("en-GB")} more of ${rest.toLocaleString("en-GB")}`, () => {
          this.limit += ROWS_STEP;
          this.redraw?.();
        }),
      );
    }
    return out;
  }

  // ------------------------------------------------------ the one selected

  private selected(): { target: Selected; a: AnnotationJson; managed: boolean } | undefined {
    const target = this.model.selected;
    const l = target && this.model.layer(target.layer);
    const a = l?.spec.annotations.find((x) => x.id === target!.id);
    return a && { target: target!, a, managed: l!.managed };
  }

  private toGlobal(at: { target: Selected; a: AnnotationJson }): (p: ArrayLike<number>) => number[] {
    return toGlobalOf(this.ctx, at.target.layer, rankOf(at.a));
  }

  /** Its name, typed in place, and going to it or deleting it. */
  private head(): HTMLElement | null {
    this.nameInput = undefined;
    const at = this.selected();
    const label = this.labels.list().find((l) => l.id === this.label);
    if (at === undefined) {
      if (label === undefined) return null;
      return el("div", { class: "an-details-head" }, icon("text"), el("strong", {}, "Label"), iconButton("trash", "Delete the label (Undo brings it back)", () => this.labels.remove(label.id)));
    }
    const type = TYPE_NAMES[at.a.type] ?? at.a.type;
    let name: HTMLElement;
    if (at.managed) name = el("strong", {}, at.a.description || type);
    else {
      const input = (this.nameInput = el("input", { class: "text-input", value: at.a.description ?? "", placeholder: `${type}: name it`, "aria-label": "Name" }) as HTMLInputElement);
      input.addEventListener("change", () => this.model.rename(at.target, input.value));
      leaveOnKeys(input);
      name = input;
    }
    return el(
      "div",
      { class: "an-details-head" },
      icon(ICON_OF[at.a.type] ?? "dot"),
      name,
      iconButton("target", "Go to it", () => this.model.select(at.target)),
      iconButton("trash", "Delete it (Undo brings it back)", () => this.model.delete([at.target])),
    );
  }

  /** Its size (a box's or ellipsoid's sides to be typed) and where it is. */
  private size(): HTMLElement | null {
    const at = this.selected();
    if (at === undefined) return null;
    const { a, target } = at;
    const global = space(this.ctx);
    const toGlobal = this.toGlobal(at);
    const facts: [string, string][] = [];
    const m = measure(a, target.layer, toGlobal, global);
    if (m && !global.noUnit) facts.push([m.quantity === "length" ? "Length" : m.quantity === "area" ? "Area" : "Volume", physical(m.value, powerOf(m.quantity))]);
    if (m?.angle !== undefined) facts.unshift(["Angle", degrees(m.angle)]);
    if (a.type === "polyline") facts.push(["Points", String(a.points!.length)]);
    const centre = this.model.centre(target.layer, a);
    if (centre && !global.noUnit) {
      const [unit, mm] = placeUnit(centre, global.scales, global.units);
      const place = global.names.map((n, i) => (global.units[i] === "m" ? `${n} ${fmt((centre[i] * mmOf(global.scales[i], "m")) / mm)}` : "")).filter(Boolean);
      if (place.length) facts.push([a.type === "point" ? "At" : "Middle", `${place.join("  ")} ${unit}`]);
    }
    const rank = rankOf(a);
    const mmPer = mmPerCoordinate(rank, toGlobal, global);
    const sides = sidesOf(a, mmPer);
    let boxes: HTMLElement | null = null;
    if (sides && !at.managed && !global.noUnit) {
      const [unit, mm] = lengthUnit(Math.max(...sides));
      const names = axisNames(rank, toGlobal, global.names);
      // As people list them (x, y, z), whatever the layer's order.
      const order = sides.map((_, k) => k).sort((i, j) => names[i].localeCompare(names[j]));
      boxes = el(
        "div",
        { class: "an-sides" },
        el("span", { class: "faint" }, `Sides, ${unit}`, sides.some((s) => s === 0) ? info("A side of 0 is one section: type a depth to make the shape three-dimensional, about its middle.", "About the sides") : null),
        ...order.map((k) => {
          const side = numberInput(Number((sides[k] / mm).toPrecision(5)), (v) => this.model.change(target, (now) => withSide(now, k, v * mm, mmPer)), { min: 0, step: "any", "aria-label": `Side along ${names[k]}, ${unit}` });
          leaveOnKeys(side);
          return el("label", {}, names[k], side);
        }),
      );
    }
    // Why it has no size, and where to give the unit it needs.
    const unit = global.noUnit && a.type !== "point" && this.ctx.viewer.hasUnit?.() === false ? el("p", { class: "hint" }, "No size: the image states no unit. ", button("Give its unit…", () => void this.ctx.commands.invoke("image.unit"))) : null;
    return el("div", { class: "stack" }, facts.length > 0 ? factList(facts, "an-facts-wide") : null, unit, boxes, a.type === "line" && !global.noUnit ? this.angleTo(at, global) : null);
  }

  /** The line the selected one's angle is told to, while it is there. */
  private other = "";

  /** The angle between the selected line and another. */
  private angleTo(at: NonNullable<ReturnType<MainPanel["selected"]>>, global: GlobalSpace): HTMLElement | null {
    const key = (t: Selected) => JSON.stringify([t.layer, t.id]);
    // The newest: a scene can have a hundred thousand.
    const lines: Row[] = [];
    const rows = this.model.allRows();
    let row: Row | undefined;
    for (let i = rows.length - 1; i >= 0 && (lines.length < 50 || (this.other !== "" && row === undefined)); --i) {
      const r = rows[i];
      if (r.type !== "line" || (r.layer === at.target.layer && r.id === at.target.id)) continue;
      const chosen = this.other !== "" && key(r) === this.other;
      if (chosen) row = r;
      if (chosen || lines.length < 50) lines.push(r);
    }
    if (lines.length === 0) return null;
    const ends = (layer: string, a: AnnotationJson): [number[], number[]] => {
      const toGlobal = toGlobalOf(this.ctx, layer, rankOf(a));
      return [toGlobal(a.pointA!), toGlobal(a.pointB!)];
    };
    const angle = row && linesAngle(ends(at.target.layer, at.a), ends(row.layer, row.annotation), global);
    return el(
      "div",
      { class: "row" },
      el("span", { class: "faint" }, "Angle to"),
      select([["", "another line…"], ...lines.map((r): [string, string] => [key(r), r.description || `Line, ${sizeText(r.size)}`])], row ? this.other : "", (v) => {
        this.other = v;
        this.redraw?.();
      }, "Angle to another line"),
      angle === undefined ? null : el("strong", {}, degrees(angle)),
    );
  }

  // ------------------------------------------------------------ readings

  /** The images whose voxels can be read; the one shown last chosen when there is a choice to make. */
  private images(): string[] {
    const images = readableImages(this.ctx);
    const selected = this.selection.layer();
    if (selected !== undefined && selected !== this.image && images.includes(selected)) {
      this.image = selected;
      this.level = undefined;
    }
    if (!images.includes(this.image)) {
      const visible = new Set(this.ctx.viewer.layers().filter((l) => l.visible).map((l) => l.name));
      this.image = images.find((n) => visible.has(n)) ?? images[0] ?? "";
      this.level = undefined;
    }
    return images;
  }

  /** Reads the image at the one selected, a moment after it last changed; a reading of what it no longer is stops. */
  private readSoon(at: ReturnType<MainPanel["selected"]>): void {
    const t = this.image ? this.ctx.viewer.layerTransform(this.image) : undefined;
    const { description: _name, props: _props, ...shape } = at?.a ?? { id: "" };
    const key = at && this.image ? JSON.stringify([at.target.layer, shape, this.toGlobal(at)(new Array(rankOf(at.a)).fill(1)), this.image, layerStore(this.ctx, this.image), space(this.ctx).noUnit, t && Array.from(t.matrix), this.level, kindOf(at.a) === "profile" && this.method]) : undefined;
    if (key === this.reading?.key) return;
    clearTimeout(this.timer);
    this.reader?.abort();
    this.reading = key === undefined ? undefined : { key };
    if (key === undefined) return;
    this.timer = setTimeout(() => void this.read(key, at!), 200);
  }

  private async read(key: string, at: { target: Selected; a: AnnotationJson }): Promise<void> {
    const control = (this.reader = new AbortController());
    const current = () => this.reading?.key === key && !control.signal.aborted;
    const set = (r: Omit<NonNullable<MainPanel["reading"]>, "key">) => {
      if (!current()) return;
      this.reading = { key, ...r };
      this.redraw?.();
    };
    try {
      const ask = { image: this.image, level: this.level, method: this.method, unasked: true };
      const result = await read(this.ctx, this.parts.voxels, at.target.layer, at.a, ask, (done, total) => set({ done: done / Math.max(1, total) }), control.signal);
      set({ result });
    } catch (e) {
      const at = (level: number | undefined, label: string) => ({
        label,
        run: () => {
          this.level = level;
          this.redraw?.();
        },
      });
      if (e instanceof TooMuch && e.level !== undefined) set({ error: `Reading ${this.image} inside it takes ${megabytes(e.voxels)}, at its coarsest level.`, mend: at(e.level, "Read it") });
      else if (e instanceof TooMuch && this.level !== undefined) set({ error: `Reading level ${this.level} of ${this.image} inside it takes ${megabytes(e.voxels)}, more than is read at once.`, mend: at(undefined, "Read by size") });
      else set({ error: `Could not read ${this.image}: ${(e as Error).message}` });
    }
  }

  /** The image's values at the one selected. */
  private values(): (HTMLElement | null)[] {
    const at = this.selected();
    const images = readableImages(this.ctx);
    if (at === undefined || images.length === 0) return [];
    const kind = kindOf(at.a);
    const which =
      images.length === 1
        ? el("span", { class: "faint an-item-name" }, this.image)
        : select(images.map((n) => [n, n]), this.image, (v) => {
            this.selection.chosen();
            this.image = v;
            this.level = undefined;
            this.redraw?.();
          }, "Image");
    const out: (HTMLElement | null)[] = [el("div", { class: "an-values-head" }, el("h4", { class: "section-title" }, READ_TITLE[kind]), which)];
    const r = this.reading?.result;
    if (r === undefined) return out;
    const outside = "outside the image";
    if (r.kind === "point") out.push(factList([["Value", Number.isFinite(r.value) ? fmt(r.value) : outside]], "an-facts-wide"));
    else if (r.kind === "shape") {
      out.push(
        r.count === 0
          ? el("p", { class: "hint" }, "No voxel has its centre inside it.")
          : factList([
              ["Mean", fmt(r.mean)],
              ["SD", fmt(r.sd)],
              ["Min", fmt(r.min)],
              ["Max", fmt(r.max)],
              ["Median", fmt(r.median)],
              ["Voxels", r.count.toLocaleString("en-GB")],
            ]),
      );
    } else {
      const missing = Array.from(r.values).filter((v) => !Number.isFinite(v)).length;
      // Distances in the unit that suits the line.
      const length = r.distances[r.distances.length - 1];
      const [unit, mm] = r.noUnit ? ["share of its length", length || 1] : lengthUnit(length);
      if (missing < r.values.length) out.push(linePlot(r.distances.map((d) => d / mm), r.values, { x: unit, y: "value" }, (i) => this.drawing.mark(i === undefined ? undefined : r.positions[i])));
      if (missing > 0) out.push(el("p", { class: "hint" }, missing === r.values.length ? "All of it is outside the image." : `${missing} of ${r.values.length} samples are ${outside}.`));
    }
    if (r.unread) out.push(el("p", { class: "hint" }, incomplete(r.unread)));
    out.push(this.readAt(r));
    return out;
  }

  /** Which level was read, to be changed; a profile's sampling and file. */
  private readAt(r: Reading): HTMLElement {
    const voxel = (mm: number) => (Number.isFinite(mm) ? `, ${physical(mm)} voxels` : "");
    const level =
      r.choices.length > 1
        ? field(
            "Read at",
            select(
              [["", `By size: level ${r.level}${voxel(r.voxelSize)}`], ...r.choices.map((c) => [String(c.level), `Level ${c.level}${voxel(c.voxelSize)}${c.voxels === undefined ? "" : `, ${megabytes(c.voxels)}`}`] as [string, string])],
              this.level === undefined ? "" : String(this.level),
              (v) => {
                this.level = v === "" ? undefined : Number(v);
                this.redraw?.();
              },
              "Read at",
            ),
            { info: "Images are kept at several sizes. By size takes the finest whose voxels to read here are few (8 million in a shape, 600 along a line); a finer level reads more." },
          )
        : el("p", { class: "hint" }, `From level ${r.level}${voxel(r.voxelSize)}.`);
    if (r.kind !== "profile") return level;
    const method = select([["nearest", "Nearest voxel"], ["linear", "Between voxels"]], this.method, (v) => {
      this.method = v as Method;
      this.redraw?.();
    }, "Values from");
    const at = this.selected();
    const file = button("Save profile", () => void this.saveProfile(r, at), "Distance, position, voxel and value of each sample, as CSV");
    return el("div", { class: "stack" }, level, el("div", { class: "grid-2 an-method" }, field("Values from", method), file));
  }

  // --------------------------------------------- group, values, label, comments

  private more(): (HTMLElement | null)[] {
    const label = this.labels.list().find((l) => l.id === this.label);
    if (label !== undefined) {
      const controls = this.labels.controls(label);
      this.nameInput = controls.querySelector<HTMLInputElement>("input.text-input") ?? undefined;
      if (this.nameInput) leaveOnKeys(this.nameInput);
      return [controls, el("p", { class: "hint" }, "Drag it in a view to move it, by its corner to resize it; double-click puts it back. Labels are in screenshots.")];
    }
    const at = this.selected();
    if (at === undefined) return [];
    const { layer, id } = at.target;
    const own = this.labels.of(layer, id);
    const l = this.model.layer(layer)!;
    const several = groupsOf(l.spec, l.meta).length + fieldsOf(l.spec, l.meta).length > 0;
    return [
      ...(at.managed ? [el("p", { class: "hint" }, "A region of Track filtering: its name and shape are set there.")] : []),
      ...(several ? valueControls(this.ctx, this.model, at.target, () => this.redraw?.()) : []),
      checkbox("Label it in the views", own !== undefined, (on) => (on ? this.labels.add({ kind: "annotation", layer, annotation: id }, "") : this.labels.remove(own!.id)), { info: "Its name (its size while it has none), on the views and in screenshots." }),
      own ? this.labels.controls(own as Label) : null,
      ...commentControls(this.model, at.target),
    ];
  }

  // --------------------------------------------------------------- files

  /** Saves every annotation as CSV. */
  private async saveAll(): Promise<void> {
    const asked = askUnit(this.ctx.viewer);
    if (asked) await asked;
    saveCsv(this.ctx, this.model.allRows(), this.model.layers());
  }

  /** Saves a profile; read again when its image was given its unit only now. */
  private async saveProfile(r: ProfileReading, at: ReturnType<MainPanel["selected"]>): Promise<void> {
    const name = at?.a.description || r.image;
    if (r.noUnit && at !== undefined && (await askUnit(this.ctx.viewer, [r.image]))) {
      try {
        r = (await read(this.ctx, this.parts.voxels, at.target.layer, at.a, { image: r.image, level: r.level, method: r.method })) as ProfileReading;
      } catch (e) {
        return this.ctx.ui.toast(`Could not read ${r.image} again: ${(e as Error).message}`, "error");
      }
    }
    saveProfile(this.ctx, r, name);
  }

  /** Saves the image's statistics inside every box and ellipsoid. */
  async saveStatistics(): Promise<void> {
    this.images();
    if (this.saving || !this.image || readableShapes(this.ctx).length === 0) {
      if (!this.saving) this.ctx.ui.toast("Statistics are of an image inside boxes and ellipsoids: draw one over an image whose voxels can be read.");
      return;
    }
    const saving = (this.saving = { control: new AbortController(), text: `Reading ${this.image}…` });
    this.redraw?.();
    try {
      await asJob(this.ctx, `Statistics of ${this.image} in every shape`, saving.control, (tell) =>
        saveStatistics(this.ctx, this.parts.voxels, this.image, (done, total) => {
          tell(done, total);
          saving.text = `Reading ${this.image}: ${done} of ${total} shapes`;
          this.redraw?.();
        }, saving.control.signal),
      );
    } catch (e) {
      if (!saving.control.signal.aborted) this.ctx.ui.toast(`Could not save the statistics: ${(e as Error).message}`, "error", { label: "Retry", run: () => void this.saveStatistics() });
    } finally {
      this.saving = undefined;
      this.redraw?.();
    }
  }
}

/** Enter keeps what was typed and Escape leaves it: either way the keys are the views' again. */
function leaveOnKeys(input: HTMLInputElement): void {
  let before = input.value;
  input.addEventListener("focus", () => (before = input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    if (e.key === "Escape") input.value = before;
    e.preventDefault();
    e.stopPropagation();
    input.blur();
  });
}

const factList = (facts: [string, string][], cls = "") => el("dl", { class: `an-facts ${cls}` }, ...facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));

/** What reading this many voxels holds, 8 bytes each (its value, and again among those inside). */
const megabytes = (voxels: number) => {
  const mb = (voxels * 8) / 2 ** 20;
  return mb < 1 ? "under 1 MB" : `${Math.round(mb).toLocaleString("en-GB")} MB`;
};

/** The unit a position reads best in. */
function placeUnit(at: number[], scales: number[], units: string[]): [string, number] {
  return lengthUnit(Math.max(...at.map((v, i) => (units[i] === "m" ? Math.abs(v * mmOf(scales[i], "m")) : 0))));
}

/** What each of a layer's axes is called: the global dimension it runs along, or its number when it is turned. */
function axisNames(rank: number, toGlobal: (p: ArrayLike<number>) => number[], names: string[]): string[] {
  const at = (k: number) => toGlobal(Array.from({ length: rank }, (_, i) => (i === k ? 1 : 0)));
  const o = at(-1);
  return Array.from({ length: rank }, (_, k) => {
    const along = at(k).flatMap((v, i) => (Number.isFinite(v) && Math.abs(v - o[i]) > 1e-9 ? [i] : []));
    return along.length === 1 ? names[along[0]] : `side ${k + 1}`;
  });
}
