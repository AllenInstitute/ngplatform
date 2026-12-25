/**
 * The time course plot: series against time, 2 px lines, recessive axes
 * with a few round ticks, the current time marked, and a crosshair reading
 * out every series at the time under the pointer.  A click picks that time,
 * and dragging goes through the times.  Blocks of time (a stimulus on) are
 * shaded behind the lines.
 * Plain SVG, sized to its container.
 */
import { svgEl } from "@ngplatform/sdk/dom";
import { ticks } from "@ngplatform/sdk/format";

/** The chart's styles and its key's, for whoever shows one. */
export const PLOT_STYLE = `.ts-legend { display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-5); align-items: center; flex: 1; min-width: 0; min-height: 24px; }
.ts-key { display: inline-flex; align-items: center; gap: var(--sp-3); color: var(--muted); white-space: nowrap; }
.ts-swatch { display: inline-block; width: 12px; height: 2px; vertical-align: middle; color: var(--text); flex: none; }
.ts-plot-wrap { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.ts-plot { flex: 1; min-height: 0; width: 100%; display: block; color: var(--text); cursor: crosshair; touch-action: none; user-select: none; }
.ts-plot .ts-grid { stroke: var(--line); stroke-width: 1; }
.ts-plot .ts-axis { stroke: var(--line-strong); stroke-width: 1; }
.ts-plot .ts-tick { fill: var(--faint); font: var(--fs-caption) var(--mono); }
.ts-plot .ts-line { fill: none; stroke-width: 2; stroke-linejoin: round; }
.ts-plot .ts-passing { stroke-width: 1; opacity: 0.55; }
.ts-plot .ts-block { fill: var(--text); opacity: 0.1; }
.ts-plot .ts-note { fill: var(--muted); font: var(--fs-body) var(--ui); }
.ts-plot .ts-band { stroke: none; opacity: 0.18; }
.ts-plot .ts-coarse { stroke-dasharray: 5 3; }
.ts-plot .ts-coarse-note { fill: var(--warn); }
.ts-plot .ts-now { stroke: var(--warn); stroke-width: 1.5; }
.ts-plot .ts-cross { stroke: var(--muted); stroke-width: 1; stroke-dasharray: 2 2; }
.ts-plot .ts-dot { stroke: var(--ink-2); stroke-width: 2; }
.ts-readout { flex: none; color: var(--muted); font: var(--fs-caption)/1.5 var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;

/** The range of the series' finite values, with a little room; [0, 1] when there are none. */
export function valueRange(series: ArrayLike<number>[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series) {
    for (let i = 0; i < s.length; ++i) {
      const v = s[i];
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (hi === lo) return [lo - 1, hi + 1];
  const pad = 0.05 * (hi - lo);
  return [lo - pad, hi + pad];
}

/**
 * An SVG path through the points, broken where a value is missing; with
 * `bridge`, joined across them (a series read at some time points only).
 */
export function linePath(xs: ArrayLike<number>, ys: ArrayLike<number>, sx: (x: number) => number, sy: (y: number) => number, bridge = false): string {
  let d = "";
  let pen = false;
  for (let i = 0; i < xs.length; ++i) {
    if (!Number.isFinite(ys[i])) {
      if (!bridge) pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${sx(xs[i]).toFixed(1)},${sy(ys[i]).toFixed(1)}`;
    pen = true;
  }
  return d;
}

/**
 * An SVG path around a band, mean ± sd at each point: one closed shape for
 * each run of time points where both are numbers.
 */
export function bandPath(xs: ArrayLike<number>, mean: ArrayLike<number>, sd: ArrayLike<number>, sx: (x: number) => number, sy: (y: number) => number): string {
  let d = "";
  let run: number[] = [];
  const close = () => {
    if (run.length > 0) {
      const top = run.map((i) => `${sx(xs[i]).toFixed(1)},${sy(mean[i] + sd[i]).toFixed(1)}`);
      const bottom = run.map((i) => `${sx(xs[i]).toFixed(1)},${sy(mean[i] - sd[i]).toFixed(1)}`).reverse();
      d += `M${[...top, ...bottom].join("L")}Z`;
    }
    run = [];
  };
  for (let i = 0; i < xs.length; ++i) {
    if (Number.isFinite(mean[i]) && Number.isFinite(sd[i])) run.push(i);
    else close();
  }
  close();
  return d;
}

/** The values a band reaches (mean - sd and mean + sd), for the plot's range. */
export function bandEdges(mean: ArrayLike<number>, sd: ArrayLike<number>): Float32Array[] {
  const lo = Float32Array.from(mean, (m, i) => m - sd[i]);
  const hi = Float32Array.from(mean, (m, i) => m + sd[i]);
  return [lo, hi];
}

/** A number for a tick or readout: a few significant digits. */
export function fmt(v: number, digits = 4): string {
  if (!Number.isFinite(v)) return "–";
  if (v !== 0 && (Math.abs(v) >= 1e6 || Math.abs(v) < 1e-3)) return v.toExponential(2);
  return Number(v.toPrecision(digits)).toString();
}

export interface PlotSeries {
  label: string;
  values: ArrayLike<number>;
  colour: string;
  /**
   * Read coarsely while the mouse moves (what, in words): drawn dashed,
   * joined across the time points not read, and named at the plot's top
   * right until the finest values replace it.
   */
  coarse?: string;
  /** Drawn as a thin, quieter line: the voxel under the mouse, there for a moment. */
  passing?: boolean;
  /** A spread around the values (a parcel's SD across its vertices), drawn as a band. */
  sd?: ArrayLike<number>;
}

export interface PlotData {
  /** Each time point's time, in the unit shown. */
  times: ArrayLike<number>;
  unit: string;
  /** What the x axis is, when it is not time ("point"). */
  axis?: string;
  series: PlotSeries[];
  /** Times something was on (start and end, in the unit shown): shaded. */
  blocks?: [number, number][];
  /** Said in the middle of the plot when there is no series: why. */
  empty?: string;
  /** After each value on the y axis and in the readout ("%"), if anything. */
  valueUnit?: string;
}

/**
 * A series' key: a short line in its colour, drawn as SVG so the colour is
 * an attribute (`currentColor` takes the text colour of the place it is in).
 */
export function swatch(colour: string): SVGSVGElement {
  const s = svgEl("svg", { class: "ts-swatch", viewBox: "0 0 12 2", "aria-hidden": "true" });
  s.append(svgEl("rect", { width: 12, height: 2, fill: colour }));
  return s;
}

/** What the pointer needs of the plot as last drawn. */
interface Drawn {
  cross: SVGLineElement;
  dots: SVGCircleElement[];
  sy: (y: number) => number;
  left: number;
  width: number;
}

export class Plot {
  readonly element = document.createElement("div");
  private readonly root = svgEl("svg", { class: "ts-plot", role: "img" });
  private readonly readout = document.createElement("div");
  private data: PlotData = { times: [], unit: "", series: [] };
  private current = -1;
  private marker: SVGLineElement | undefined;
  private drawn: Drawn | undefined;
  /** The time point under the pointer. */
  private hovered: number | undefined;
  private dragging = false;
  private width = 0;
  private height = 0;
  private sx: (x: number) => number = () => 0;
  private readonly resize = new ResizeObserver(() => this.layout());

  /** `pick`: a time point clicked in the plot, or dragged to. */
  constructor(private readonly pick: (index: number) => void) {
    this.element.className = "ts-plot-wrap";
    this.readout.className = "ts-readout";
    this.readout.textContent = "\u00a0";
    this.element.append(this.root, this.readout);
    this.resize.observe(this.element);
    const root = this.root;
    root.addEventListener("pointermove", (e) => {
      const i = this.indexAt(e);
      if (this.dragging && i !== undefined && i !== this.current) this.pick(i);
      this.hover(i);
    });
    root.addEventListener("pointerleave", () => this.dragging || this.hover(undefined));
    root.addEventListener("pointerdown", (e) => {
      const i = this.indexAt(e);
      if (e.button !== 0 || i === undefined) return;
      this.dragging = true;
      root.setPointerCapture(e.pointerId);
      this.pick(i);
    });
    const letGo = () => void (this.dragging = false);
    root.addEventListener("pointerup", letGo);
    root.addEventListener("pointercancel", letGo);
  }

  dispose(): void {
    this.resize.disconnect();
  }

  set(data: PlotData): void {
    this.data = data;
    this.draw();
  }

  /** Marks time point `index` as the one shown. */
  setCurrent(index: number): void {
    this.current = index;
    this.placeMarker();
  }

  private layout(): void {
    const box = this.root.getBoundingClientRect();
    const width = Math.round(box.width);
    const height = Math.round(box.height);
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.draw();
  }

  private placeMarker(): void {
    const { times } = this.data;
    const m = this.marker;
    if (m === undefined) return;
    const i = this.current;
    if (!(i >= 0 && i < times.length)) {
      m.setAttribute("visibility", "hidden");
      return;
    }
    const x = this.sx(times[i]).toFixed(1);
    m.setAttribute("x1", x);
    m.setAttribute("x2", x);
    m.setAttribute("visibility", "visible");
  }

  /** The time point nearest the pointer; while dragging, the nearest end when it is beside the plot. */
  private indexAt(e: MouseEvent): number | undefined {
    const { times } = this.data;
    const d = this.drawn;
    if (d === undefined || times.length === 0) return undefined;
    const x = e.clientX - this.root.getBoundingClientRect().left;
    if (!this.dragging && (x < d.left - 6 || x > d.left + d.width + 6)) return undefined;
    const x0 = times[0];
    const x1 = times[times.length - 1];
    const t = x0 + ((x - d.left) / d.width) * (x1 - x0);
    let best = 0;
    for (let i = 1; i < times.length; ++i) if (Math.abs(times[i] - t) < Math.abs(times[best] - t)) best = i;
    return best;
  }

  /** Reads every series out at a time point, or nothing. */
  private hover(i: number | undefined): void {
    this.hovered = i;
    const d = this.drawn;
    if (d === undefined) return;
    const { times, unit, axis, series, valueUnit = "" } = this.data;
    if (i === undefined || i >= times.length) {
      d.cross.setAttribute("visibility", "hidden");
      for (const dot of d.dots) dot.setAttribute("visibility", "hidden");
      this.readout.textContent = "\u00a0";
      return;
    }
    const x = this.sx(times[i]);
    d.cross.setAttribute("x1", String(x));
    d.cross.setAttribute("x2", String(x));
    d.cross.setAttribute("visibility", "visible");
    series.forEach((s, k) => {
      const v = s.values[i];
      d.dots[k].setAttribute("visibility", Number.isFinite(v) ? "visible" : "hidden");
      if (Number.isFinite(v)) {
        d.dots[k].setAttribute("cx", String(x));
        d.dots[k].setAttribute("cy", String(d.sy(v)));
      }
    });
    const time = axis === undefined ? `${fmt(times[i])}${unit ? ` ${unit}` : ""} (${i})` : `${axis} ${fmt(times[i])}`;
    this.readout.replaceChildren(
      time,
      ...series.flatMap((s) => {
        const spread = s.sd !== undefined && Number.isFinite(s.sd[i]) ? ` ± ${fmt(s.sd[i])}` : "";
        return ["  ", swatch(s.colour), ` ${s.label} ${fmt(s.values[i])}${spread}${valueUnit}`];
      }),
    );
  }

  private draw(): void {
    const { width, height } = this;
    const root = this.root;
    root.replaceChildren();
    this.marker = undefined;
    this.drawn = undefined;
    if (width < 40 || height < 40) return;
    root.setAttribute("viewBox", `0 0 ${width} ${height}`);
    const { times, unit, axis = "t", series, blocks = [], empty, valueUnit = "" } = this.data;
    const pad = { left: 52, right: 10, top: 8, bottom: 22 };
    const w = width - pad.left - pad.right;
    const h = height - pad.top - pad.bottom;
    const [lo, hi] = valueRange(series.flatMap((s) => (s.sd === undefined ? [s.values] : [s.values, ...bandEdges(s.values, s.sd)])));
    const x0 = times[0] ?? 0;
    const x1 = times.length > 1 ? times[times.length - 1] : x0 + 1;
    const sx = (x: number) => pad.left + ((x - x0) / (x1 - x0 || 1)) * w;
    const sy = (y: number) => pad.top + (1 - (y - lo) / (hi - lo)) * h;
    this.sx = sx;
    root.setAttribute("aria-label", `${series.map((s) => s.label).join(", ") || "Nothing"} against ${axis === "t" ? "time" : axis}`);
    for (const [from, to] of blocks) {
      const a = Math.max(pad.left, sx(from));
      const b = Math.min(pad.left + w, sx(to));
      if (b > a) root.append(svgEl("rect", { x: a, y: pad.top, width: b - a, height: h, class: "ts-block" }));
    }
    // With nothing plotted there are no values to mark.
    for (const t of series.length > 0 ? ticks(lo, hi, Math.max(3, Math.floor(h / 30))) : []) {
      root.append(svgEl("line", { x1: pad.left, x2: pad.left + w, y1: sy(t), y2: sy(t), class: "ts-grid" }));
      const label = svgEl("text", { x: pad.left - 5, y: sy(t) + 3, class: "ts-tick", "text-anchor": "end" });
      label.textContent = `${fmt(t)}${valueUnit}`;
      root.append(label);
    }
    if (times.length > 0) {
      for (const t of ticks(x0, x1, Math.max(2, Math.floor(w / 80)))) {
        const label = svgEl("text", { x: sx(t), y: pad.top + h + 14, class: "ts-tick", "text-anchor": "middle" });
        label.textContent = fmt(t);
        root.append(label);
      }
    }
    root.append(svgEl("line", { x1: pad.left, x2: pad.left + w, y1: pad.top + h, y2: pad.top + h, class: "ts-axis" }));
    // The x axis's unit, under the y axis's ticks, clear of the time ticks.
    const unitLabel = svgEl("text", { x: pad.left - 8, y: pad.top + h + 14, class: "ts-tick", "text-anchor": "end" });
    unitLabel.textContent = unit ? `${axis} (${unit})` : axis;
    root.append(unitLabel);
    this.marker = svgEl("line", { y1: pad.top, y2: pad.top + h, class: "ts-now", visibility: "hidden" });
    root.append(this.marker);
    // Bands under every line.
    for (const s of series) if (s.sd !== undefined) root.append(svgEl("path", { d: bandPath(times, s.values, s.sd, sx, sy), class: "ts-band", fill: s.colour }));
    for (const s of series) {
      root.append(svgEl("path", { d: linePath(times, s.values, sx, sy, s.coarse !== undefined), class: `ts-line${s.coarse !== undefined ? " ts-coarse" : ""}${s.passing ? " ts-passing" : ""}`, stroke: s.colour }));
    }
    const coarse = series.find((s) => s.coarse !== undefined);
    if (coarse !== undefined) {
      const note = svgEl("text", { x: pad.left + w - 4, y: pad.top + 12, class: "ts-tick ts-coarse-note", "text-anchor": "end" });
      note.textContent = `coarse (${coarse.coarse}) until the finest values are read`;
      root.append(note);
    }
    const cross = svgEl("line", { y1: pad.top, y2: pad.top + h, class: "ts-cross", visibility: "hidden" });
    const dots = series.map((s) => svgEl("circle", { r: 3.5, class: "ts-dot", fill: s.colour, visibility: "hidden" }));
    root.append(cross, ...dots);
    if (series.length === 0 && empty) {
      const note = svgEl("text", { x: pad.left + w / 2, y: pad.top + h / 2 + 4, class: "ts-note", "text-anchor": "middle" });
      note.textContent = empty;
      root.append(note);
    }
    this.drawn = { cross, dots, sy, left: pad.left, width: w };
    this.placeMarker();
    // The pointer is where it was: what it reads is of the series now drawn.
    if (this.hovered !== undefined) this.hover(this.hovered);
  }
}
