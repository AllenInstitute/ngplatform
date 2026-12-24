/**
 * Drawing in the views: with a tool on, a click is a place (a drag still
 * moves the view), the shape is drawn as the pointer moves with its size
 * beside it, and it is added once its last place is clicked, in one undo
 * step.  Escape drops the shape begun, then puts the tool down.  The tool
 * is not part of the workspace: nothing is written until a shape is whole.
 *
 * Also drawn here: the selected shape's size beside it, and the place on a
 * line that its profile's plot is read at.
 */
import type { Disposer, PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { el, svgEl } from "@ngplatform/sdk/dom";
import { askUnit } from "@ngplatform/sdk/units";
import type { Annotate, Frame } from "./annotate.js";
import { clicksOf, keepOutOf, mmPerCoordinate, outline, placeReadout, shapeOf, sidesOf, sizeText } from "./draw.js";
import { unprojector } from "./geometry.js";
import { DRAFTING } from "./manifest.js";
import { type AnnotationJson, measure } from "./measure.js";
import { rankOf, space, statePart, toGlobalOf } from "./scene.js";
import type { ShapeTool, Tool } from "./tools.js";
import { fmt, lengthUnit } from "./ui.js";

/** A shape's size as shown beside it: a box's or ellipsoid's sides, then its area or volume. */
function sizeWords(ctx: PlatformContext, a: AnnotationJson, toGlobal: (p: ArrayLike<number>) => number[], rank: number): string {
  const global = space(ctx);
  // Nothing beside a shape whose size cannot be told.
  if (global.noUnit) return "";
  const m = measure(a, "", toGlobal, global);
  const sides = sidesOf(a, mmPerCoordinate(rank, toGlobal, global))?.filter((v) => v > 0);
  const size = sizeText(m);
  if (sides === undefined || sides.length < 2) return size;
  const [unit, mm] = lengthUnit(Math.max(...sides));
  return `${sides.map((v) => fmt(v / mm)).join(" × ")} ${unit}, ${size}`;
}

/** A click: let go this near where it was pressed (as the views' own tools take it). */
const SLOP = 4;

export class Drawing {
  tool: Tool | undefined;
  /** The places clicked for the shape begun, as global positions. */
  private places: number[][] = [];
  /** Where the pointer is now, for the shape's next place. */
  private next: number[] | undefined;
  /** The pointer on the page, and the view under it. */
  private pointer: { x: number; y: number; panel: ViewPanelInfo } | undefined;
  private lastClick = { x: 0, y: 0, time: 0 };
  /** A click in the 3-D view before Neuroglancer had read what is there. */
  private waiting: { x: number; y: number; time: number } | undefined;
  /** The coordinates of the layer drawn in, taken when a shape is begun. */
  private frame: Frame | undefined;
  private scene: string | undefined;
  /** A place on the selected line (a global position) marked in the views. */
  private marked: number[] | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly lines = svgEl("svg", { class: "an-draft" });
  private readonly readout = el("div", { class: "an-size", hidden: true });
  /** The selected shape's size, beside it. */
  private readonly size = el("div", { class: "an-size", hidden: true });
  private readonly offs: Disposer[] = [];
  private stop: Disposer | undefined;
  private queued = false;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly model: Annotate,
    /** A label is asked for at a place. */
    private readonly label: (at: number[]) => void,
  ) {
    this.overlay = ctx.ui.overlay();
    this.overlay.element.append(this.lines as unknown as Node, this.readout, this.size);
    this.offs.push(
      ctx.viewer.onRendered(() => this.schedule()),
      model.onChange(() => {
        // A shape begun in one scene is not finished in another.
        if (this.places.length > 0 && this.scene !== this.sceneId()) this.cancel();
        this.schedule();
      }),
    );
  }

  dispose(): void {
    this.set(undefined);
    this.offs.forEach((off) => off());
    this.overlay.dispose();
  }

  onChange(callback: () => void): Disposer {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /** Whether a shape is begun. */
  get drafting(): boolean {
    return this.places.length > 0;
  }

  /** Turns a tool on, or (`undefined`, or the one already on) puts it down; a shape begun is dropped. */
  set(tool: Tool | undefined): void {
    const next = tool === this.tool ? undefined : tool;
    this.places = [];
    this.waiting = undefined;
    this.tool = next;
    // For the styles: what Neuroglancer opens over a view's corner under the pointer takes no clicks meant for a shape.
    document.body.classList.toggle("an-drawing", next !== undefined);
    if (next === undefined) {
      this.stop?.();
      this.stop = undefined;
    } else if (this.stop === undefined) this.stop = this.listen();
    this.changed();
    // A shape is drawn with its size beside it: the unit of an image that states none is asked for first (once).
    if (next !== undefined && next !== "point" && next !== "label") void askUnit(this.ctx.viewer);
  }

  /** Drops the shape begun; the tool stays on. */
  cancel(): void {
    this.places = [];
    this.changed();
  }

  /** Takes back the last place clicked of the shape begun. */
  takeBack(): void {
    this.places.pop();
    this.changed();
  }

  /** Marks a global position in the views (the place a plot is read at), or none. */
  mark(at: number[] | undefined): void {
    this.marked = at;
    this.schedule();
  }

  private changed(): void {
    this.ctx.context.set(DRAFTING, this.drafting);
    this.listeners.forEach((l) => l());
    this.schedule();
  }

  private sceneId(): string | undefined {
    return this.ctx.workspace.scenes().find((s) => s.active)?.id;
  }

  // ------------------------------------------------------------- places

  /** The view under a pointer event, when it is on the view itself (not a control in it or over it). */
  private panelAt(e: MouseEvent): ViewPanelInfo | undefined {
    return this.ctx.viewer.panels().find((p) => p.element === e.target);
  }

  /** The global position under the pointer: in a 2-D view exactly, on its section; in the 3-D view, on what is drawn there. */
  private at(pointer: { x: number; y: number; panel: ViewPanelInfo }): number[] | undefined {
    const position = statePart<number[]>(this.ctx, "position");
    if (pointer.panel.kind === "2d" && position !== undefined) {
      const view = unprojector((g) => pointer.panel.project(g), position);
      if (view !== undefined) {
        const box = pointer.panel.element.getBoundingClientRect();
        const at = view.at(pointer.x - box.left, pointer.y - box.top);
        // The view's matrix is single precision: a coordinate a hair (under 0.02 pixels) off the section is on it.
        view.dims.forEach((d, i) => {
          if (Math.abs(at[d] - position[d]) * view.pixelsPerUnit[i] < 0.02 && Math.abs(at[d] - position[d]) < 0.01) at[d] = position[d];
        });
        return at;
      }
    }
    const cursor = this.ctx.viewer.cursor();
    return cursor.active && cursor.position.length > 0 && cursor.position.every(Number.isFinite) ? cursor.position.slice() : undefined;
  }

  private listen(): Disposer {
    const offs: Disposer[] = [];
    const on = <K extends keyof WindowEventMap>(type: K, f: (e: WindowEventMap[K]) => void) => {
      window.addEventListener(type, f, true);
      offs.push(() => window.removeEventListener(type, f, true));
    };
    const track = (e: PointerEvent) => {
      const panel = this.panelAt(e);
      this.pointer = panel && { x: e.clientX, y: e.clientY, panel };
      if (this.places.length > 0) this.follow();
    };
    on("pointermove", track);
    // A click is a press let go where it was made, in a view: a drag is the view's, or a handle's.
    let press: { x: number; y: number; ctrl: boolean } | undefined;
    on("pointerdown", (e) => {
      track(e);
      press = e.button === 0 && !e.shiftKey && !e.altKey && this.pointer !== undefined ? { x: e.clientX, y: e.clientY, ctrl: e.ctrlKey || e.metaKey } : undefined;
      // Ctrl+click is Neuroglancer's own way to draw: with a tool on here, it draws with that.
      if (press?.ctrl) e.stopPropagation();
    });
    on("mousedown", (e) => {
      if (press?.ctrl) e.stopPropagation();
    });
    on("pointerup", (e) => {
      const from = press;
      press = undefined;
      if (from === undefined) return;
      if (from.ctrl) e.stopPropagation();
      if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > SLOP) return;
      // After what else this click does (a label under it is selected).
      setTimeout(() => this.click());
    });
    // A double-click ends a polyline; it is not Neuroglancer's (which selects a segment).
    on("dblclick", (e) => {
      if (this.panelAt(e) !== undefined) e.stopPropagation();
    });
    on("keydown", (e) => this.key(e));
    // The views' own tools show their pointer for picking, and leave what is selected as it is.  They know the place only once
    // Neuroglancer has read it, too late for a quick click: the clicks are taken above.
    offs.push(this.ctx.views.pick(() => {}));
    // In the 3-D view the place under the pointer is known once Neuroglancer has read it.
    offs.push(
      this.ctx.viewer.onCursorChanged(() => {
        if (this.pointer?.panel.kind !== "3d") return;
        const wait = this.waiting;
        const at = wait && this.at(this.pointer);
        if (wait !== undefined && at !== undefined) {
          this.waiting = undefined;
          if (performance.now() - wait.time < 1500 && Math.hypot(this.pointer.x - wait.x, this.pointer.y - wait.y) <= SLOP) this.place(at);
        }
        if (this.places.length > 0) this.follow();
      }),
    );
    return () => {
      offs.forEach((off) => off());
      this.pointer = undefined;
    };
  }

  private follow(): void {
    this.next = this.pointer && this.at(this.pointer);
    this.schedule();
  }

  /** A click where the pointer is. */
  private click(): void {
    const tool = this.tool;
    if (tool === undefined) return;
    const pointer = this.pointer;
    if (pointer === undefined) return;
    // The second click of a double-click ends a polyline where the first put its last place, and is nothing to the others.
    const now = performance.now();
    const again = now - this.lastClick.time < 400 && Math.hypot(pointer.x - this.lastClick.x, pointer.y - this.lastClick.y) <= SLOP;
    this.lastClick = { x: pointer.x, y: pointer.y, time: now };
    if (again) {
      if (tool === "polyline") this.finish();
      return;
    }
    const at = this.at(pointer);
    this.waiting = at === undefined ? this.lastClick : undefined;
    if (at !== undefined) this.place(at);
  }

  /** The next place of the shape, at a global position. */
  private place(at: number[]): void {
    const tool = this.tool;
    if (tool === undefined) return;
    if (tool === "label") {
      this.label(at);
      return;
    }
    if (this.places.length === 0) {
      this.frame = this.model.frame();
      this.scene = this.sceneId();
      if (this.frame === undefined) {
        this.ctx.ui.toast("The layer shapes go to has dimensions of its own, so it cannot be drawn in from the views: choose another, or make one, under Layers, groups and fields.", "error");
        return;
      }
    }
    this.places.push(at);
    this.next = at;
    if (this.places.length >= clicksOf(tool)) this.finish();
    else this.changed();
  }

  /** Adds the shape begun, if its places make one. */
  finish(): void {
    const shape = this.places.length > 0 ? this.shape(this.places, crypto.randomUUID().replace(/-/g, "")) : undefined;
    if (shape === undefined) {
      // Two clicks in one place make no shape: the first stands.
      if (this.places.length > 1) this.places.length = 1;
      this.changed();
      return;
    }
    this.places = [];
    this.model.add(shape);
    this.changed();
  }

  private shape(places: number[][], id = ""): AnnotationJson | undefined {
    return shapeOf(this.tool as ShapeTool, places.map((p) => this.frame!.toLayer(p)), id);
  }

  private key(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    // A field's, a menu's or a dialog's own keys are left to it.
    if (e.altKey || e.ctrlKey || e.metaKey || target?.closest?.("input, textarea, select, [contenteditable], [role=menu], .scrim") != null || document.querySelector(".scrim, [role=menu]") !== null) return;
    if (e.key === "Escape") {
      if (this.places.length > 0) this.cancel();
      else this.set(undefined);
    } else if (e.key === "Enter" && this.tool === "polyline" && this.places.length > 1) this.finish();
    else if (e.key === "Backspace" && this.places.length > 0) this.takeBack();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // ------------------------------------------------------------ drawing

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.draw();
    });
  }

  private draw(): void {
    const marks: SVGElement[] = [];
    const drafting = this.places.length > 0 && this.frame !== undefined;
    const base = drafting || this.marked !== undefined || this.model.selected !== undefined ? this.overlay.element.getBoundingClientRect() : undefined;
    const panels = base === undefined ? [] : this.ctx.viewer.panels().map((panel) => ({ panel, rect: panel.element.getBoundingClientRect() }));
    let words = "";
    if (drafting) {
      const places = this.next === undefined ? this.places : [...this.places, this.next];
      const shape = this.shape(places);
      const colour = this.model.colour();
      const paths = shape ? outline(shape).map((path) => path.map((p) => this.frame!.toGlobal(p))) : [];
      for (const { panel, rect } of panels) {
        const clip = svgEl("svg", { x: rect.left - base!.left, y: rect.top - base!.top, width: rect.width, height: rect.height });
        for (const path of paths) {
          const points = path.map((g) => panel.project(this.filled(g))).filter((p) => p !== undefined);
          if (points.length < 2) continue;
          const text = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
          // A dark edge under the line, so it reads on any image.
          clip.append(svgEl("polyline", { points: text, class: "an-draft-edge" }), svgEl("polyline", { points: text, class: "an-draft-line", stroke: colour }));
        }
        for (const place of this.places) {
          const p = panel.project(place);
          if (p !== undefined) clip.append(svgEl("circle", { cx: p.x, cy: p.y, r: 3, class: "an-draft-place", fill: colour }));
        }
        marks.push(clip);
      }
      if (shape !== undefined) words = sizeWords(this.ctx, shape, this.frame!.toGlobal, this.frame!.rank);
    }
    if (this.marked !== undefined) {
      for (const { panel, rect } of panels) {
        const p = panel.project(this.filled(this.marked));
        if (p === undefined || (panel.kind === "2d" && Math.abs(p.depth) > 1) || p.x < 0 || p.y < 0 || p.x > rect.width || p.y > rect.height) continue;
        marks.push(svgEl("circle", { cx: rect.left - base!.left + p.x, cy: rect.top - base!.top + p.y, r: 5, class: "an-marked" }));
      }
    }
    this.lines.replaceChildren(...marks);
    const at = this.pointer;
    this.readout.hidden = words === "" || at === undefined;
    if (!this.readout.hidden) {
      this.readout.textContent = words;
      const rect = at!.panel.element.getBoundingClientRect();
      const [x, y] = [at!.x - rect.left, at!.y - rect.top];
      const w = this.readout.offsetWidth;
      const h = this.readout.offsetHeight;
      this.put(this.readout, at!.panel, rect, base!, [[x + 14, y + 14], [x + 14, y - h - 10], [x - w - 10, y + 14], [x - w - 10, y - h - 10]]);
    }
    this.drawSize(drafting ? [] : panels, base);
  }

  private put(element: HTMLElement, panel: ViewPanelInfo, rect: DOMRect, base: DOMRect, places: [number, number][]): void {
    const [left, top] = placeReadout(places, { width: element.offsetWidth, height: element.offsetHeight }, rect.width, rect.height, keepOutOf(panel.kind, rect.width, rect.height));
    element.style.left = `${Math.round(rect.left - base.left + left)}px`;
    element.style.top = `${Math.round(rect.top - base.top + top)}px`;
  }

  /** The selected shape's size beside it, in the 2-D view that shows most of it. */
  private drawSize(panels: { panel: ViewPanelInfo; rect: DOMRect }[], base: DOMRect | undefined): void {
    const selected = this.model.selected;
    const a = selected && panels.length > 0 ? this.model.layer(selected.layer)?.spec.annotations.find((x) => x.id === selected.id) : undefined;
    let best: { panel: ViewPanelInfo; rect: DOMRect; x: [number, number]; y: [number, number]; extent: number } | undefined;
    this.size.hidden = true;
    if (a === undefined || a.type === "point") return;
    const rank = rankOf(a);
    const toGlobal = toGlobalOf(this.ctx, selected!.layer, rank);
    const places = outline(a).flat().map((p) => this.filled(toGlobal(p)));
    for (const { panel, rect } of panels) {
      if (panel.kind !== "2d") continue;
      const points = places.map((g) => panel.project(g)).filter((p) => p !== undefined);
      const range = (f: (p: { x: number; y: number; depth: number }) => number): [number, number] => {
        const v = points.map(f);
        return [Math.min(...v), Math.max(...v)];
      };
      const depth = range((p) => p.depth);
      const x = range((p) => p.x);
      const y = range((p) => p.y);
      // Cut by the section, or lying in it; and in sight.
      if (points.length === 0 || depth[0] > 1 || depth[1] < -1 || x[1] < 0 || y[1] < 0 || x[0] > rect.width || y[0] > rect.height) continue;
      const extent = Math.hypot(x[1] - x[0], y[1] - y[0]);
      if (best === undefined || extent > best.extent + 1) best = { panel, rect, x, y, extent };
    }
    if (best === undefined) return;
    const { panel, rect, x, y } = best;
    this.size.textContent = sizeWords(this.ctx, a, toGlobal, rank);
    this.size.hidden = false;
    const middle = (y[0] + y[1]) / 2;
    this.put(this.size, panel, rect, base!, [[x[0], y[0] - this.size.offsetHeight - 4], [x[0], y[1] + 4], [x[1] + 6, middle], [x[0] - this.size.offsetWidth - 6, middle]]);
  }

  /** A global position with the views' own along dimensions the shape has not. */
  private filled(g: number[]): number[] {
    const position = statePart<number[]>(this.ctx, "position") ?? [];
    return g.map((v, i) => (Number.isFinite(v) ? v : (position[i] ?? 0)));
  }
}
