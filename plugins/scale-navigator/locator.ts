/**
 * Pure: the map in the corner of a section.  How a section lies in the
 * global space (from where points of it show on screen, so it holds for any
 * orientation), where boxes fall on it, the slice of a small copy of the
 * image drawn in the map, and the zoom scale's stops.  No DOM.
 *
 * Offsets are in metres along the displayed dimensions, from the position.
 */
import { fileAxes } from "@ngplatform/sdk/sources";
import { framing, voxelOf, type Volume } from "./hierarchy.js";

/** A section on screen: where the position shows (px), and how far a metre along each displayed dimension moves it. */
export interface Section {
  at: [number, number];
  /** Screen px across (`u`) and down (`v`) per metre along each displayed dimension. */
  u: number[];
  v: number[];
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The space the map works in: the global position, the displayed dimensions (indices) and every dimension's scale (metres). */
export interface Space {
  position: number[];
  display: number[];
  scales: number[];
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

/** The section a panel shows, from `project` (global position to px); undefined when it cannot be told. */
export function sectionOf(project: (p: number[]) => { x: number; y: number } | undefined, space: Space, step: number): Section | undefined {
  const { position, display, scales } = space;
  const at = project(position);
  if (at === undefined || !(step > 0)) return undefined;
  const u: number[] = [];
  const v: number[] = [];
  for (const d of display) {
    const p = position.slice();
    p[d] += step / scales[d];
    const q = project(p);
    if (q === undefined) return undefined;
    u.push((q.x - at.x) / step);
    v.push((q.y - at.y) / step);
  }
  const size = Math.hypot(...u);
  // Both of a section's directions have one length; a 3-D view's have not.
  if (!(size > 0) || Math.abs(Math.hypot(...v) / size - 1) > 0.02 || Math.abs(dot(u, v)) > 0.02 * size * size) return undefined;
  return { at: [at.x, at.y], u, v };
}

/** Where a box falls on the section (px), and whether the section cuts it. */
export function boxOn(section: Section, box: Pick<Volume, "lower" | "upper">, { position, display, scales }: Space): (Rect & { cut: boolean }) | undefined {
  const lo = display.map((d) => (box.lower[d] - position[d]) * scales[d]);
  const hi = display.map((d) => (box.upper[d] - position[d]) * scales[d]);
  if (![...lo, ...hi].every(Number.isFinite)) return undefined;
  const range = (w: number[]) => [w.reduce((s, x, i) => s + Math.min(x * lo[i], x * hi[i]), 0), w.reduce((s, x, i) => s + Math.max(x * lo[i], x * hi[i]), 0)];
  const [x0, x1] = range(section.u);
  const [y0, y1] = range(section.v);
  let cut = true;
  if (display.length === 3) {
    const [a, b] = [section.u, section.v];
    const [n0, n1] = range([a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]);
    cut = n0 <= 0 && n1 >= 0;
  }
  return { x0: section.at[0] + x0, x1: section.at[0] + x1, y0: section.at[1] + y0, y1: section.at[1] + y1, cut };
}

/** The global position in the section's plane shown at a place on screen (px). */
export function positionAt(section: Section, x: number, y: number, { position, display, scales }: Space): number[] {
  const size = dot(section.u, section.u);
  const [dx, dy] = [x - section.at[0], y - section.at[1]];
  const out = position.slice();
  display.forEach((d, i) => (out[d] += (section.u[i] * dx + section.v[i] * dy) / size / scales[d]));
  return out;
}

/** Whether the view shows so little of the whole that the map helps: less than three quarters of it, one way. */
export function zoomedIn(whole: Rect, width: number, height: number): boolean {
  return width < 0.75 * (whole.x1 - whole.x0) || height < 0.75 * (whole.y1 - whole.y0);
}

// ------------------------------------------------------------------ picture

/** A small copy of an image, 8 bits a voxel, x fastest. */
export interface Copy {
  data: Uint8Array;
  size: [number, number, number];
}

/** The parts of a layer's transform the map needs (the SDK's LayerTransform). */
export interface Placed {
  rank: number;
  input: { names: string[]; scales: number[]; units: string[]; bounds?: { lower: number[]; upper: number[] }; stored?: string[] };
  output: { names: string[]; scales: number[]; units: string[] };
  matrix: ArrayLike<number>;
}

const METRES: Record<string, number> = { m: 1, mm: 1e-3, µm: 1e-6, um: 1e-6, nm: 1e-9 };

/**
 * From a global position to a voxel of a copy that fills the layer's box
 * (its x, y and z are the axes the file calls so).  Undefined when
 * the layer is not three-dimensional in the displayed dimensions.
 */
export function voxelAt(t: Placed, size: readonly number[], names: string[], { position, display, scales }: Space): ((global: number[]) => number[]) | undefined {
  const bounds = t.input.bounds;
  const own = fileAxes(t);
  const inputs = ["x", "y", "z"].map((n) => own.indexOf(n));
  const outputs = display.map((d) => t.output.names.indexOf(names[d]));
  if (bounds === undefined || display.length !== 3 || inputs.includes(-1) || outputs.includes(-1)) return undefined;
  const metres = (space: Placed["input"], k: number) => space.scales[k] * (METRES[space.units[k]] ?? NaN);
  // Metres along the displayed dimensions from the copy's box, and back.
  const n = t.rank + 1;
  const a = outputs.map((o) => inputs.map((i) => t.matrix[i * n + o] * metres(t.input, i)));
  const move = outputs.map((o) => t.matrix[t.rank * n + o] * metres(t.output, o));
  const inverse = invert3(a);
  if (inverse === undefined || !position.every(Number.isFinite)) return undefined;
  return (global) => {
    const from = display.map((d, r) => global[d] * scales[d] - move[r]);
    return inputs.map((i, k) => {
      const at = dot(inverse[k], from);
      return ((at - bounds.lower[i]) / (bounds.upper[i] - bounds.lower[i])) * size[k] - 0.5;
    });
  };
}

function invert3(m: number[][]): number[][] | undefined {
  const c = (r: number, s: number) => m[(r + 1) % 3][(s + 1) % 3] * m[(r + 2) % 3][(s + 2) % 3] - m[(r + 1) % 3][(s + 2) % 3] * m[(r + 2) % 3][(s + 1) % 3];
  const det = m[0][0] * c(0, 0) + m[0][1] * c(0, 1) + m[0][2] * c(0, 2);
  if (!Number.isFinite(det) || det === 0) return undefined;
  return [0, 1, 2].map((r) => [0, 1, 2].map((s) => c(s, r) / det));
}

/**
 * The copy's slice as grey pixels with alpha (none outside the image):
 * `voxel` gives the voxel at a pixel, and changes evenly over the picture.
 */
export function slicePicture(copy: Copy, voxel: (x: number, y: number) => number[], width: number, height: number, out = new Uint8ClampedArray(4 * width * height)): Uint8ClampedArray {
  const { data, size } = copy;
  const from = voxel(0.5, 0.5);
  const across = voxel(1.5, 0.5).map((x, k) => x - from[k]);
  const down = voxel(0.5, 1.5).map((x, k) => x - from[k]);
  const [nx, ny, nz] = size;
  const [sx, sy, sz] = [nx > 1 ? 1 : 0, ny > 1 ? nx : 0, nz > 1 ? nx * ny : 0];
  const [mx, my, mz] = [Math.max(nx - 2, 0), Math.max(ny - 2, 0), Math.max(nz - 2, 0)];
  // Written out by hand: it runs for every pixel as the views are scrolled through.
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const o = 4 * (y * width + x);
      const px = from[0] + x * across[0] + y * down[0];
      const py = from[1] + x * across[1] + y * down[1];
      const pz = from[2] + x * across[2] + y * down[2];
      out[o + 3] = 0;
      if (!(px >= -0.5 && px <= nx - 0.5 && py >= -0.5 && py <= ny - 0.5 && pz >= -0.5 && pz <= nz - 0.5)) continue;
      const ix = Math.min(Math.max(Math.floor(px), 0), mx);
      const iy = Math.min(Math.max(Math.floor(py), 0), my);
      const iz = Math.min(Math.max(Math.floor(pz), 0), mz);
      const fx = Math.min(Math.max(px - ix, 0), 1);
      const fy = Math.min(Math.max(py - iy, 0), 1);
      const fz = Math.min(Math.max(pz - iz, 0), 1);
      const i = ix + nx * (iy + ny * iz);
      const j = i + sz;
      const near = (data[i] * (1 - fx) + data[i + sx] * fx) * (1 - fy) + (data[i + sy] * (1 - fx) + data[i + sy + sx] * fx) * fy;
      const far = (data[j] * (1 - fx) + data[j + sx] * fx) * (1 - fy) + (data[j + sy] * (1 - fx) + data[j + sy + sx] * fx) * fy;
      out[o] = out[o + 1] = out[o + 2] = near * (1 - fz) + far * fz;
      out[o + 3] = 255;
    }
  }
  return out;
}

/** The most voxels of an image read for the map (a byte each once here). */
export const MOST_VOXELS = 2.5e6;

/** The level to read for the map: the largest that is small, else the smallest unless it is large too (a terabyte without a pyramid: undefined). */
export function levelForMap(levels: { size: readonly number[] }[]): number | undefined {
  const voxels = levels.map(({ size }) => size[0] * size[1] * size[2]);
  const small = voxels.filter((n) => n <= MOST_VOXELS);
  if (small.length > 0) return voxels.indexOf(Math.max(...small));
  const least = Math.min(...voxels);
  return least <= 16 * MOST_VOXELS ? voxels.indexOf(least) : undefined;
}

// -------------------------------------------------------------------- scale

export interface Stop {
  /** Metres a screen pixel. */
  pixel: number;
  /** The layer that fills the views there; undefined where one voxel of the finest layer is one pixel. */
  layer?: string;
}

export interface Scale {
  /** Its ends, metres a screen pixel: the whole in view, and past the finest voxel. */
  from: number;
  to: number;
  /** The marks on it, coarse to fine. */
  stops: Stop[];
}

/** How far past a voxel a pixel the scale goes: four pixels a voxel. */
const PAST = 4;

/**
 * The zoom scale at a position: from where the coarsest layer of the chain
 * fills the views, marked where each finer one does and where a voxel of
 * the finest is a pixel.  An image of few voxels has more pixels than
 * voxels when all of it is in view: its last mark is left out.
 *
 * @param pixels the views' smaller side
 */
export function scaleOf(chain: Volume[], { scales, display }: Space, pixels: number): Scale | undefined {
  const canonical = Math.min(...display.map((d) => scales[d]).filter((s) => s > 0));
  const stops: Stop[] = [];
  for (const v of chain) {
    const f = framing(v, scales, display, pixels);
    if (f !== undefined) stops.push({ pixel: f.crossSectionScale * canonical, layer: v.name });
  }
  if (stops.length === 0) return undefined;
  const voxel = voxelOf(chain[chain.length - 1]);
  const from = Math.max(...stops.map((s) => s.pixel));
  const to = Math.min(voxel, ...stops.map((s) => s.pixel)) / PAST;
  if (voxel < from) stops.push({ pixel: voxel });
  return from > to && to > 0 ? { from, to, stops: stops.sort((a, b) => b.pixel - a.pixel) } : undefined;
}

/** Where a zoom is on the scale, 0 (the whole) to 1. */
export function placeOnScale({ from, to }: Scale, pixel: number): number {
  return Math.min(1, Math.max(0, Math.log(from / pixel) / Math.log(from / to)));
}

export function zoomAt({ from, to }: Scale, place: number): number {
  return from * (to / from) ** Math.min(1, Math.max(0, place));
}
