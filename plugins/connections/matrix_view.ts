/** A matrix as a picture: a square an entry, the one under the mouse told, a click choosing it. */
import { colormapSamples } from "@ngplatform/sdk/colour_by";
import { el } from "@ngplatform/sdk/dom";
import type { Matrix } from "./network.js";

/** The value the colours end at; for a signed matrix they run from below 0 to above it. */
export function rangeOf({ values, signed }: Matrix, n: number): number {
  let top = 0;
  for (let i = 0; i < values.length; ++i) {
    // A region with itself is always 1 in a correlation.
    if (signed && i % (n + 1) === 0) continue;
    const v = Math.abs(values[i]);
    if (v > top && v < Infinity) top = v;
  }
  return top || 1;
}

/** The value logarithmic colours begin at: the least there is, but no less than a ten-thousandth of the largest. */
export function leastOf({ values }: Pick<Matrix, "values">, top: number): number {
  let least = top;
  for (const v of values) if (v > 0 && v < least) least = v;
  return Math.max(least, top / 1e4);
}

/** Where a value lies along the colours, 0 to 1, logarithmic from `least` when it is given; undefined for none (nothing there, or not known). */
export function along(v: number, top: number, matrix: Pick<Matrix, "signed">, least?: number): number | undefined {
  if (Number.isNaN(v)) return undefined;
  if (matrix.signed) return Math.min(1, Math.max(0, 0.5 + v / (2 * top)));
  if (v <= 0) return undefined;
  if (least === undefined) return Math.min(1, v / top);
  return least >= top ? 1 : Math.min(1, Math.max(0, Math.log(v / least) / Math.log(top / least)));
}

const STEPS = 256;
const steps = (signed: boolean | undefined) => {
  const c = colormapSamples(signed ? "redblue" : "viridis", STEPS)!;
  // Red for above 0, blue for below it.
  const flip = signed === true && c[0][0] > c[0][2];
  return (flip ? [...c].reverse() : c).map((rgb) => rgb.map((v) => Math.round(255 * v)));
};

export class MatrixView {
  readonly element: HTMLElement;
  private readonly canvas = el("canvas", { class: "cn-canvas", tabindex: "0" });
  private matrix: Matrix | undefined;
  private order: number[] = [];
  private picture: HTMLCanvasElement | undefined;
  private chosen: number[] = [];
  private readonly watch: ResizeObserver;

  constructor(private readonly options: { onHover(row: number | undefined, column?: number): void; onChoose(row: number, column: number): void }) {
    this.element = el("div", { class: "cn-matrix" }, this.canvas);
    this.canvas.addEventListener("pointermove", (e) => {
      const at = this.entryAt(e);
      if (at === undefined) options.onHover(undefined);
      else options.onHover(...at);
    });
    this.canvas.addEventListener("pointerleave", () => options.onHover(undefined));
    this.canvas.addEventListener("click", (e) => {
      const at = this.entryAt(e);
      if (at !== undefined) options.onChoose(...at);
    });
    this.watch = new ResizeObserver(() => this.draw());
    this.watch.observe(this.element);
  }

  private entryAt(e: MouseEvent): [number, number] | undefined {
    const n = this.order.length;
    const box = this.canvas.getBoundingClientRect();
    const [c, r] = [e.clientX - box.left, e.clientY - box.top].map((v, k) => Math.floor((v / (k === 0 ? box.width : box.height)) * n));
    return n > 0 && r >= 0 && c >= 0 && r < n && c < n ? [this.order[r], this.order[c]] : undefined;
  }

  /** Shows a matrix, its regions in an order; `log` spreads the small values out. */
  show(matrix: Matrix | undefined, order: number[], log: boolean): void {
    this.matrix = matrix;
    this.order = order;
    this.picture = undefined;
    const n = order.length;
    if (matrix !== undefined && n > 0) {
      const top = rangeOf(matrix, n);
      const least = log ? leastOf(matrix, top) : undefined;
      const colours = steps(matrix.signed);
      const picture = el("canvas", { width: n, height: n });
      const context = picture.getContext("2d");
      if (context !== null) {
        const image = context.createImageData(n, n);
        order.forEach((i, r) => order.forEach((j, c) => {
          const t = along(matrix.values[i * n + j], top, matrix, least);
          if (t === undefined || (matrix.signed && i === j)) return;
          const [red, green, blue] = colours[Math.round(t * (STEPS - 1))];
          image.data.set([red, green, blue, 255], 4 * (r * n + c));
        }));
        context.putImageData(image, 0, 0);
        this.picture = picture;
      }
    }
    this.draw();
  }

  mark(chosen: number[]): void {
    this.chosen = chosen;
    this.draw();
  }

  private draw(): void {
    const { canvas, picture, order } = this;
    const side = Math.floor(Math.min(this.element.clientWidth, this.element.clientHeight));
    if (side <= 0) return;
    const ratio = globalThis.devicePixelRatio || 1;
    canvas.width = canvas.height = Math.round(side * ratio);
    canvas.style.width = canvas.style.height = `${side}px`;
    const context = canvas.getContext("2d");
    if (context === null || picture === undefined) return;
    const n = order.length;
    context.imageSmoothingEnabled = n > canvas.width;
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    if (this.chosen.length === 0) return;
    // A region's row and column, or an entry's: a line at each side of it.
    const cell = canvas.width / n;
    context.strokeStyle = getComputedStyle(canvas).color;
    context.lineWidth = ratio;
    const [row, column] = [order.indexOf(this.chosen[0]), order.indexOf(this.chosen[this.chosen.length - 1])];
    context.strokeRect(-ratio, row * cell - ratio / 2, canvas.width + 2 * ratio, cell + ratio);
    context.strokeRect(column * cell - ratio / 2, -ratio, cell + ratio, canvas.width + 2 * ratio);
  }

  dispose(): void {
    this.watch.disconnect();
  }
}

/** The colours, with the values at their ends. */
export function colourBar(matrix: Matrix, n: number, log: boolean, text: (v: number) => string): HTMLElement {
  const top = rangeOf(matrix, n);
  const c = steps(matrix.signed);
  const stops = Array.from({ length: 17 }, (_, i) => `rgb(${c[Math.round((i / 16) * (STEPS - 1))].join(" ")})`).join(", ");
  const unit = matrix.unit === undefined ? "" : ` ${matrix.unit}`;
  return el("div", { class: "cn-bar" }, el("span", {}, matrix.signed ? text(-top) : log ? text(leastOf(matrix, top)) : "0"), el("span", { class: "cn-colours", style: `background: linear-gradient(to right, ${stops})` }), el("span", {}, `${text(top)}${unit}`));
}
