/**
 * Labels on the views, for figures, as an anatomy atlas draws them: a pin on
 * what is named (a point, a track group's centre, an annotation), a thin
 * leader line, and the name beside it or lined up at the view's edge.  Shown
 * in the 2-D views, the 3-D view or both; dragged off their place and
 * resized in the views; painted into Neuroglancer's screenshots.  Kept in
 * the workspace (this plugin's state).
 */
import type { Disposer, PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { checkbox, el, field, select, slider } from "@ngplatform/sdk/dom";
import type { AnnotationJson } from "./measure.js";
import { rankOf, stateLayers, statePart, toGlobalOf } from "./scene.js";

export type Placement = "top-left" | "top" | "top-right" | "left" | "center" | "right" | "bottom-left" | "bottom" | "bottom-right" | "side";
type Anchor = { kind: "point"; position: number[] } | { kind: "group"; group: string } | { kind: "annotation"; layer: string; annotation: string };

export interface Label {
  id: string;
  text: string;
  anchor: Anchor;
  placement: Placement;
  /** Text size, CSS pixels. */
  size: number;
  views: "both" | "2d" | "3d";
  /** In a 2-D view, only when its pin is near the section shown. */
  nearSection: boolean;
  colour: string;
  visible: boolean;
  /** Where it was dragged to from its place, CSS pixels, in 2-D and 3-D views. */
  offset2d: [number, number];
  offset3d: [number, number];
}

const GAP = 6;
const MARGIN = 10;

export const PLACEMENTS: [Placement, string][] = [
  ["side", "At the side"],
  ["top-right", "Above right"],
  ["top", "Above"],
  ["top-left", "Above left"],
  ["right", "Right"],
  ["center", "On it"],
  ["left", "Left"],
  ["bottom-right", "Below right"],
  ["bottom", "Below"],
  ["bottom-left", "Below left"],
];

/** A label box's alignment to its point (fractions of its size) and the gap's direction, beside its pin. */
export function shift(placement: Exclude<Placement, "side">): { fx: number; fy: number; gx: number; gy: number } {
  const col = placement.endsWith("left") ? 0 : placement.endsWith("right") ? 2 : 1;
  const row = placement.startsWith("top") ? 0 : placement.startsWith("bottom") ? 2 : 1;
  return { fx: [-1, -0.5, 0][col], fy: [-1, -0.5, 0][row], gx: col - 1, gy: row - 1 };
}

/**
 * Callouts at a view's sides: labels whose pins are left of the middle go
 * to the left edge, the others to the right, each in its pin's order down
 * the view and pushed apart so none overlap.  Returns each one's y (its
 * middle), in the order given.
 */
export function stackColumn(wanted: number[], heights: number[], top: number, bottom: number): number[] {
  const order = wanted.map((y, i) => i).sort((a, b) => wanted[a] - wanted[b]);
  const out = new Array<number>(wanted.length);
  let next = top;
  for (const i of order) {
    const y = Math.max(wanted[i], next + heights[i] / 2);
    out[i] = y;
    next = y + heights[i] / 2 + 4;
  }
  // Past the bottom: shift the column up, as far as its top allows.
  const over = next - 4 - bottom;
  if (over > 0) {
    const room = Math.max(0, Math.min(...order.map((i) => out[i] - heights[i] / 2)) - top);
    const by = Math.min(over, room);
    for (const i of order) out[i] -= by;
  }
  return out;
}

interface TrackGroups {
  list(): { id: string; name: string; colour: string; version: number }[];
  onChanged(callback: () => void): () => void;
  curves(id: string, maxPoints: number): Promise<{ positions: Float32Array }>;
}

/** A label as laid out in one panel: overlay pixels for its pin and its box's reference point, and the box's alignment. */
interface Placed {
  label: Label;
  text: string;
  kind: "2d" | "3d";
  key: string;
  pin: [number, number];
  at: [number, number];
  fx: number;
  fy: number;
}

export class Labels {
  private labels: Label[] = [];
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly lines = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private readonly elements = new Map<string, HTMLElement>();
  /** Group centres in RAS mm, by group id and answer version. */
  private readonly centres = new Map<string, { version: number; mm?: [number, number, number] }>();
  private groups: TrackGroups | undefined;
  private readonly listeners = new Set<() => void>();
  private queued = false;
  private readonly offs: Disposer[] = [];

  /** `nameOf` gives what an annotation's label reads while it has no text of its own (its name, or its size). */
  constructor(
    private readonly ctx: PlatformContext,
    private readonly nameOf: (layer: string, annotation: string) => string,
  ) {
    this.overlay = ctx.ui.overlay();
    this.lines.setAttribute("class", "labels-lines");
    this.overlay.element.append(this.lines);
    this.read();
    this.offs.push(
      ctx.state.onChanged(() => {
        this.read();
        this.schedule();
        this.changed();
      }),
      ctx.viewer.onRendered(() => this.schedule()),
      ctx.viewer.onStateChanged(() => this.schedule()),
      ctx.ui.screenshotOverlay((context, canvas) => this.paint(context, canvas)),
    );
    void ctx.services.get<TrackGroups>("trackFiltering.groups").then((groups) => {
      this.groups = groups;
      this.offs.push(
        groups.onChanged(() => {
          this.schedule();
          this.changed();
        }),
      );
      this.schedule();
      this.changed();
    });
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    this.overlay.dispose();
  }

  /** Calls back when the labels, or the track groups there are, change. */
  onChange(callback: () => void): Disposer {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  private changed(): void {
    this.listeners.forEach((l) => l());
  }

  list(): readonly Label[] {
    return this.labels;
  }

  /** An annotation's label. */
  of(layer: string, annotation: string): Label | undefined {
    return this.labels.find((l) => l.anchor.kind === "annotation" && l.anchor.layer === layer && l.anchor.annotation === annotation);
  }

  /** What a label reads in the views. */
  textOf(label: Label): string {
    return label.text.trim() !== "" || label.anchor.kind !== "annotation" ? label.text : this.nameOf(label.anchor.layer, label.anchor.annotation);
  }

  /** Whether what it names is in the scene. */
  placed(label: Label): boolean {
    return this.position(label) !== undefined;
  }

  private read(): void {
    const raw = this.ctx.state.get<{ labels?: Label[] }>();
    this.labels = Array.isArray(raw?.labels) ? raw.labels : [];
  }

  private write(labels: Label[]): void {
    this.labels = labels;
    // The slice holds the Annotate section's record too (under `annotate`).
    this.ctx.state.set({ ...(this.ctx.state.get<object>() ?? {}), labels });
  }

  private update(id: string, patch: Partial<Label>): void {
    this.write(this.labels.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }

  remove(id: string): void {
    this.write(this.labels.filter((l) => l.id !== id));
  }

  add(anchor: Anchor, text: string, colour = "#ffffff"): Label {
    const label: Label = {
      id: crypto.randomUUID().slice(0, 8),
      text,
      anchor,
      placement: "side",
      size: 14,
      views: "both",
      nearSection: anchor.kind !== "group",
      colour,
      visible: true,
      offset2d: [0, 0],
      offset3d: [0, 0],
    };
    this.write([...this.labels, label]);
    return label;
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.place();
    });
  }

  // ---------------------------------------------------------- anchors

  /** A label's pin as a global position, when it can be found. */
  private position(label: Label): number[] | undefined {
    const anchor = label.anchor;
    if (anchor.kind === "point") return anchor.position;
    if (anchor.kind === "annotation") {
      // The layers as last read: placing labels each frame does not write out every annotation.
      const layer = (stateLayers(this.ctx) as { name?: string; annotations?: Record<string, unknown>[] }[]).find((l) => l.name === anchor.layer);
      const a = layer?.annotations?.find((x) => x.id === anchor.annotation);
      if (a === undefined) return undefined;
      // The middle of its points (a line's middle, a box's or polyline's centre), placed by the layer's transform.
      const own = a as unknown as AnnotationJson;
      const points = own.point ? [own.point] : own.center ? [own.center] : (own.points ?? (own.pointA && own.pointB ? [own.pointA, own.pointB] : []));
      if (points.length === 0) return undefined;
      const toGlobal = toGlobalOf(this.ctx, anchor.layer, rankOf(own));
      const g = points.map((p) => toGlobal(p));
      const position = statePart<number[]>(this.ctx, "position") ?? [];
      return g[0].map((_, i) => {
        const v = g.reduce((s, p) => s + p[i], 0) / g.length;
        return Number.isFinite(v) ? v : (position[i] ?? 0);
      });
    }
    const group = this.groups?.list().find((g) => g.id === anchor.group);
    if (group === undefined) return undefined;
    const known = this.centres.get(group.id);
    if (known === undefined || known.version !== group.version) {
      this.centres.set(group.id, { version: group.version });
      void this.groups!.curves(group.id, 200_000).then(
        ({ positions }) => {
          const n = positions.length / 3;
          if (n === 0) return;
          const mm: [number, number, number] = [0, 0, 0];
          for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; ++k) mm[k] += positions[i + k];
          this.centres.set(group.id, { version: group.version, mm: mm.map((v) => v / n) as [number, number, number] });
          this.schedule();
        },
        () => {},
      );
    }
    const mm = this.centres.get(group.id)?.mm;
    const dimensions = statePart<Record<string, [number, string]>>(this.ctx, "dimensions");
    if (mm === undefined || dimensions === undefined) return undefined;
    const position = statePart<number[]>(this.ctx, "position");
    return Object.entries(dimensions).map(([name, [scale, unit]], i) => {
      const axis = ["x", "y", "z"].indexOf(name);
      if (axis === -1) return position?.[i] ?? 0;
      return unit === "m" ? (mm[axis] * 1e-3) / scale : mm[axis];
    });
  }

  // ---------------------------------------------------------- layout

  /** Every shown label in every panel, in overlay pixels. */
  private layout(): Placed[] {
    const out: Placed[] = [];
    const base = this.overlay.element.getBoundingClientRect();
    const panels = this.ctx.viewer.panels();
    const texts = new Map(this.labels.map((l) => [l.id, l.visible ? this.textOf(l) : ""]));
    const positions = new Map(this.labels.map((l) => [l.id, texts.get(l.id)!.trim() !== "" ? this.position(l) : undefined]));
    panels.forEach((panel: ViewPanelInfo, index) => {
      const rect = panel.element.getBoundingClientRect();
      const left = rect.left - base.left;
      const top = rect.top - base.top;
      const side: { label: Label; pin: [number, number]; right: boolean }[] = [];
      for (const label of this.labels) {
        const position = positions.get(label.id);
        if (position === undefined) continue;
        if (label.views !== "both" && label.views !== panel.kind) continue;
        const p = panel.project(position);
        if (p === undefined) continue;
        if (panel.kind === "2d" && label.nearSection && Math.abs(p.depth) > 1) continue;
        if (p.x < 0 || p.y < 0 || p.x > rect.width || p.y > rect.height) continue;
        const pin: [number, number] = [left + p.x, top + p.y];
        const offset = panel.kind === "2d" ? label.offset2d : label.offset3d;
        const key = `${label.id}|${index}`;
        if (label.placement === "side") {
          side.push({ label, pin, right: p.x > rect.width / 2 });
          continue;
        }
        const { fx, fy, gx, gy } = shift(label.placement);
        out.push({ label, text: texts.get(label.id)!, kind: panel.kind, key, pin, at: [pin[0] + offset[0] + gx * GAP, pin[1] + offset[1] + gy * GAP], fx, fy });
      }
      for (const right of [false, true]) {
        const column = side.filter((s) => s.right === right);
        if (column.length === 0) continue;
        const ys = stackColumn(
          column.map((s) => s.pin[1]),
          column.map((s) => s.label.size * 1.2 + 6),
          top + MARGIN,
          top + rect.height - MARGIN,
        );
        column.forEach(({ label, pin }, i) => {
          const offset = panel.kind === "2d" ? label.offset2d : label.offset3d;
          const x = right ? left + rect.width - MARGIN : left + MARGIN;
          out.push({ label, text: texts.get(label.id)!, kind: panel.kind, key: `${label.id}|${index}`, pin, at: [x + offset[0], ys[i] + offset[1]], fx: right ? -1 : 0, fy: -0.5 });
        });
      }
    });
    return out;
  }

  private place(): void {
    const placed = this.layout();
    const seen = new Set<string>();
    const ns = "http://www.w3.org/2000/svg";
    const marks: SVGElement[] = [];
    for (const { label, text, kind, key, pin, at, fx, fy } of placed) {
      seen.add(key);
      let element = this.elements.get(key);
      if (element === undefined) {
        element = this.makeElement();
        this.elements.set(key, element);
        this.overlay.element.append(element);
      }
      element.firstChild!.textContent = text;
      element.style.font = `500 ${label.size}px/1.2 var(--ui, sans-serif)`;
      element.style.color = label.colour;
      element.style.left = `${at[0]}px`;
      element.style.top = `${at[1]}px`;
      element.style.transform = `translate(${fx * 100}%, ${fy * 100}%)`;
      element.dataset.label = label.id;
      element.dataset.kind = kind;
      const dot = document.createElementNS(ns, "circle");
      dot.setAttribute("cx", String(pin[0]));
      dot.setAttribute("cy", String(pin[1]));
      dot.setAttribute("r", "3");
      dot.setAttribute("fill", label.colour);
      marks.push(dot);
      // The line runs to the box's nearer side.
      const box = element.getBoundingClientRect();
      const end = lineEnd(pin, at, fx, fy, box.width, box.height);
      if (Math.hypot(end[0] - pin[0], end[1] - pin[1]) > 4) {
        const line = document.createElementNS(ns, "line");
        line.setAttribute("x1", String(pin[0]));
        line.setAttribute("y1", String(pin[1]));
        line.setAttribute("x2", String(end[0]));
        line.setAttribute("y2", String(end[1]));
        line.setAttribute("stroke", label.colour);
        marks.push(line);
      }
    }
    for (const [key, element] of this.elements) {
      if (!seen.has(key)) {
        element.remove();
        this.elements.delete(key);
      }
    }
    this.lines.replaceChildren(...marks);
  }

  /** A label's element: dragging it moves it, its corner resizes it, a double-click puts it back. */
  private makeElement(): HTMLElement {
    const grip = el("span", { class: "label-grip", title: "Drag to resize" });
    const element = el("div", { class: "view-label", title: "Drag to move; double-click to put it back" }, el("span", {}), grip);
    const drag = (e: PointerEvent, resize: boolean) => {
      e.preventDefault();
      e.stopPropagation();
      const label = this.labels.find((l) => l.id === element.dataset.label);
      if (label === undefined) return;
      const start = [e.clientX, e.clientY];
      const offsetKey = element.dataset.kind === "2d" ? "offset2d" : "offset3d";
      const from = label[offsetKey];
      const size = label.size;
      const move = (m: PointerEvent) => {
        const dx = m.clientX - start[0];
        const dy = m.clientY - start[1];
        this.labels = this.labels.map((l) =>
          l.id !== label.id ? l : resize ? { ...l, size: Math.max(8, Math.min(96, size + dx / 4)) } : { ...l, [offsetKey]: [from[0] + dx, from[1] + dy] },
        );
        this.place();
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        this.write(this.labels);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    };
    element.addEventListener("pointerdown", (e) => drag(e, false));
    grip.addEventListener("pointerdown", (e) => drag(e, true));
    element.addEventListener("dblclick", () => {
      const id = element.dataset.label;
      if (id) this.update(id, element.dataset.kind === "2d" ? { offset2d: [0, 0] } : { offset3d: [0, 0] });
    });
    return element;
  }

  /** The labels, painted into a screenshot of the viewer's canvas (in its pixels). */
  private paint(context: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    const canvasRect = canvas.getBoundingClientRect();
    const scale = canvas.width / Math.max(1, canvasRect.width);
    const base = this.overlay.element.getBoundingClientRect();
    const toCanvas = (p: [number, number]): [number, number] => [(p[0] + base.left - canvasRect.left) * scale, (p[1] + base.top - canvasRect.top) * scale];
    for (const { label, text, pin, at, fx, fy } of this.layout()) {
      const size = label.size * scale;
      context.font = `500 ${size}px "Source Sans 3", system-ui, sans-serif`;
      const pad = 3 * scale;
      const boxW = context.measureText(text).width + 2 * pad;
      const boxH = size * 1.2 + 2 * pad;
      const [px, py] = toCanvas(pin);
      const [x0, y0] = toCanvas(at);
      const left = x0 + fx * boxW;
      const top = y0 + fy * boxH;
      const end = lineEnd([px, py], [x0, y0], fx, fy, boxW, boxH);
      context.strokeStyle = label.colour;
      context.fillStyle = label.colour;
      context.lineWidth = Math.max(1, scale);
      if (Math.hypot(end[0] - px, end[1] - py) > 4 * scale) {
        context.beginPath();
        context.moveTo(px, py);
        context.lineTo(end[0], end[1]);
        context.stroke();
      }
      context.beginPath();
      context.arc(px, py, 3 * scale, 0, 2 * Math.PI);
      context.fill();
      context.fillStyle = "rgba(0, 0, 0, 0.5)";
      context.fillRect(left, top, boxW, boxH);
      context.fillStyle = label.colour;
      context.textBaseline = "top";
      context.fillText(text, left + pad, top + pad + size * 0.1);
    }
  }

  // ----------------------------------------------------- for the panel

  /** How many track groups there are to label. */
  trackGroups(): number {
    return this.groups?.list().length ?? 0;
  }

  /** A label for each track group without one. */
  labelGroups(): void {
    const have = new Set(this.labels.flatMap((l) => (l.anchor.kind === "group" ? [l.anchor.group] : [])));
    for (const g of this.groups?.list() ?? []) if (!have.has(g.id)) this.add({ kind: "group", group: g.id }, g.name, g.colour);
  }

  /** A label for each named annotation without one, following its name. */
  labelNamed(): void {
    const layers = stateLayers(this.ctx) as unknown as { name: string; annotations?: { id: string; description?: string }[] }[];
    for (const layer of layers) {
      for (const a of layer.annotations ?? []) if (a.description && this.of(layer.name, a.id) === undefined) this.add({ kind: "annotation", layer: layer.name, annotation: a.id }, "");
    }
  }

  /** A label's controls: shown or not, its text and colour, where and in which views, its size, near its section. */
  controls(label: Label): HTMLElement {
    const visible = checkbox("Shown", label.visible, (on) => this.update(label.id, { visible: on }));
    const own = label.anchor.kind === "annotation";
    const text = el("input", { class: "text-input", type: "text", value: label.text, placeholder: own ? "Its name, or its size" : "", "aria-label": "Label text" }) as HTMLInputElement;
    text.addEventListener("change", () => this.update(label.id, { text: text.value }));
    const colour = el("input", { type: "color", class: "colour-input", value: label.colour, "aria-label": "Colour" }) as HTMLInputElement;
    colour.addEventListener("change", () => this.update(label.id, { colour: colour.value }));
    const placement = select(PLACEMENTS, label.placement, (v) => this.update(label.id, { placement: v as Placement, offset2d: [0, 0], offset3d: [0, 0] }), "Where");
    const views = select(
      [
        ["both", "2-D and 3-D"],
        ["2d", "2-D only"],
        ["3d", "3-D only"],
      ],
      label.views,
      (v) => this.update(label.id, { views: v as Label["views"] }),
      "Views",
    );
    const size = slider(label.size, { min: 4, max: 64, step: 0.5, unit: "px", label: "Text size", onchange: (v) => this.update(label.id, { size: v }) });
    const near = checkbox("2-D: only near its section", label.nearSection, (on) => this.update(label.id, { nearSection: on }));
    return el("div", { class: "stack label-controls" }, el("div", { class: "label-head" }, text, colour), el("div", { class: "grid-2" }, placement, views), el("div", { class: "row" }, visible, near), field("Text size", size));
  }
}

/** Where a leader line from the pin meets a label box: the middle of the box's side nearer the pin. */
export function lineEnd(pin: [number, number], at: [number, number], fx: number, fy: number, width: number, height: number): [number, number] {
  const left = at[0] + fx * width;
  const top = at[1] + fy * height;
  const cx = left + width / 2;
  const cy = top + height / 2;
  const dx = pin[0] - cx;
  const dy = pin[1] - cy;
  if (Math.abs(dx) * height > Math.abs(dy) * width) return [dx < 0 ? left : left + width, cy];
  return [cx, dy < 0 ? top : top + height];
}

export const STYLE = `
.labels-lines { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.labels-lines line { stroke-width: 1; opacity: 0.85; }
.view-label {
  position: absolute; pointer-events: auto; cursor: move; white-space: nowrap; user-select: none;
  padding: 2px 4px; background: var(--scrim); text-shadow: 0 0 2px var(--ink-0);
}
.label-grip { position: absolute; right: -3px; bottom: -3px; width: 8px; height: 8px; cursor: nwse-resize; border-right: 2px solid currentColor; border-bottom: 2px solid currentColor; opacity: 0; }
.view-label:hover .label-grip { opacity: 0.8; }
.label-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-3); align-items: center; }
`;
