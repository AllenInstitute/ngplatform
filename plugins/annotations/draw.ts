/**
 * What the drawing tools make, worked out without the views: a shape from
 * the places clicked, its outline, its sides and changing one, and where a
 * small readout sits beside it.  Shapes are Neuroglancer's annotations, in
 * their layer's coordinates, as its own tools would make them.  Pure.
 */
import { type GlobalSpace, spatialMm } from "./geometry.js";
import { type AnnotationJson, type Measurement, powerOf, sectionAxis } from "./measure.js";
import { type ShapeTool, toolInfo } from "./tools.js";
import { physical } from "./ui.js";

/** Neuroglancer's name for each kind of shape: an angle is a polyline of three points. */
export const TYPE_OF: Record<ShapeTool, string> = { point: "point", line: "line", angle: "polyline", polyline: "polyline", box: "axis_aligned_bounding_box", ellipsoid: "ellipsoid" };
export const ICON_OF: Record<string, string> = Object.fromEntries((Object.keys(TYPE_OF) as ShapeTool[]).map((t) => [TYPE_OF[t], toolInfo(t).icon]));

const same = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9 * Math.max(1, Math.abs(v)));

/** How many clicks finish a shape (a polyline is ended by the person). */
export const clicksOf = (tool: ShapeTool): number => (tool === "point" ? 1 : tool === "polyline" ? Infinity : tool === "angle" ? 3 : 2);

/**
 * The shape through these places (in its layer's coordinates), or undefined
 * while there is none: too few places, or all in one.  A box is one
 * coordinate deep along an axis its corners share, as Neuroglancer's tool
 * makes it.
 */
export function shapeOf(tool: ShapeTool, points: number[][], id: string): AnnotationJson | undefined {
  const base = { type: TYPE_OF[tool], id };
  if (points.length === 0) return undefined;
  if (tool === "point") return { ...base, point: points[0] };
  if (tool === "polyline" || tool === "angle") {
    const path = points.filter((p, i) => i === 0 || !same(p, points[i - 1]));
    return path.length < 2 ? undefined : { ...base, points: path };
  }
  const [a, b] = points;
  if (b === undefined || same(a, b)) return undefined;
  if (tool === "line") return { ...base, pointA: a, pointB: b };
  if (tool === "box") return { ...base, pointA: a, pointB: b.map((v, k) => (Math.abs(v - a[k]) < 1e-9 * Math.max(1, Math.abs(v)) ? a[k] + 1 : v)) };
  return { ...base, center: a, radii: b.map((v, k) => Math.abs(v - a[k])) };
}

/**
 * An annotation as Neuroglancer writes it back: its coordinates the 32-bit
 * numbers it keeps, its parts in its order.  Written any other way, the
 * layer would change once more by itself when it has loaded, which would be
 * an undo step of its own.
 */
export function asKept(a: AnnotationJson): AnnotationJson {
  const { type, id, description, props, ...rest } = a;
  const round = (v: unknown): unknown => (Array.isArray(v) ? v.map(round) : typeof v === "number" ? Math.fround(v) : v);
  const out: Record<string, unknown> = {};
  for (const key of ["point", "pointA", "pointB", "center", "radii", "points"] as const) if (rest[key] !== undefined) out[key] = round(rest[key]);
  Object.assign(out, { type, id }, description ? { description } : {});
  for (const [key, value] of Object.entries(rest)) if (!(key in out)) out[key] = value;
  if (props !== undefined) out.props = props;
  return out as unknown as AnnotationJson;
}

/** A shape's lines, each a path through points in its layer's coordinates; none for a point. */
export function outline(a: AnnotationJson): number[][][] {
  if (a.type === "line") return [[a.pointA!, a.pointB!]];
  if (a.type === "polyline") return [a.points!];
  if (a.type === "axis_aligned_bounding_box") {
    // Along an axis drawn in one section, the section itself (not Neuroglancer's one coordinate of depth).
    const flat = sectionAxis(a.pointA!, a.pointB!);
    const lo = a.pointA!;
    const hi = a.pointB!.map((v, k) => (k === flat ? lo[k] : v));
    const axes = lo.map((_, k) => k).filter((k) => lo[k] !== hi[k]);
    const lines: number[][][] = [];
    // An edge for each axis and each choice of side along the others.
    for (const k of axes) {
      const others = axes.filter((i) => i !== k);
      for (let c = 0; c < 1 << others.length; ++c) {
        const from = lo.slice();
        others.forEach((i, bit) => (from[i] = (c >> bit) & 1 ? hi[i] : lo[i]));
        const to = from.slice();
        to[k] = hi[k];
        lines.push([from, to]);
      }
    }
    return lines;
  }
  if (a.type === "ellipsoid") {
    const axes = a.radii!.map((_, k) => k).filter((k) => a.radii![k] !== 0);
    const lines: number[][][] = [];
    for (let i = 0; i < axes.length; ++i) {
      for (let j = i + 1; j < axes.length; ++j) {
        const ring: number[][] = [];
        for (let n = 0; n <= 48; ++n) {
          const t = (n / 48) * 2 * Math.PI;
          const p = a.center!.slice();
          p[axes[i]] += a.radii![axes[i]] * Math.cos(t);
          p[axes[j]] += a.radii![axes[j]] * Math.sin(t);
          ring.push(p);
        }
        lines.push(ring);
      }
    }
    if (axes.length === 1) lines.push([-1, 1].map((s) => a.center!.map((v, k) => v + s * a.radii![k])));
    return lines;
  }
  return [];
}

/** Millimetres to one coordinate along each of a layer's axes. */
export function mmPerCoordinate(rank: number, toGlobal: (p: ArrayLike<number>) => number[], space: GlobalSpace): number[] {
  const at = (k: number) => spatialMm(toGlobal(Array.from({ length: rank }, (_, i) => (i === k ? 1 : 0))), space);
  const o = at(-1);
  return Array.from({ length: rank }, (_, k) => Math.hypot(...at(k).map((v, i) => (Number.isFinite(v - o[i]) ? v - o[i] : 0))));
}

/** A box's or ellipsoid's whole sides along its layer's axes, in mm: 0 along the one it was drawn in one section of. */
export function sidesOf(a: AnnotationJson, mmPer: number[]): number[] | undefined {
  if (a.type === "ellipsoid" && a.radii) return a.radii.map((r, k) => 2 * Math.abs(r) * mmPer[k]);
  if (a.type !== "axis_aligned_bounding_box" || !a.pointA || !a.pointB) return undefined;
  const flat = sectionAxis(a.pointA, a.pointB);
  return a.pointA.map((v, k) => (k === flat ? 0 : Math.abs(a.pointB![k] - v) * mmPer[k]));
}

/** The shape with its side along axis `k` made `mm` long, about its middle; 0 leaves it in one section. */
export function withSide(a: AnnotationJson, k: number, mm: number, mmPer: number[]): AnnotationJson {
  const length = Math.max(0, mm) / mmPer[k];
  if (a.type === "ellipsoid") return { ...a, radii: a.radii!.map((r, i) => (i === k ? length / 2 : r)) };
  const flat = sectionAxis(a.pointA!, a.pointB!) === k;
  const middle = flat ? a.pointA![k] : (a.pointA![k] + a.pointB![k]) / 2;
  let lo = middle - length / 2;
  let hi = middle + length / 2;
  if (length === 0) [lo, hi] = [middle, middle + 1];
  // Exactly one coordinate deep reads as drawn in one section: a side asked for of that length is a hair longer.
  else if (Math.abs(length - 1) < 1e-4) hi = lo + 1 + 2e-5 * Math.max(1, Math.abs(lo));
  const put = (p: number[], v: number) => p.map((x, i) => (i === k ? v : x));
  return { ...a, pointA: put(a.pointA!, lo), pointB: put(a.pointB!, hi) };
}

/** A measurement in words: an area, a volume or a length; an angle first, where three points make one. */
export function sizeText(m: Pick<Measurement, "quantity" | "value" | "angle"> | undefined): string {
  if (m === undefined) return "";
  const size = physical(m.value, powerOf(m.quantity));
  return m.angle === undefined ? size : `${degrees(m.angle)}, ${size}`;
}

export const degrees = (v: number): string => `${v.toFixed(1)}°`;

/** The inverse of a layer's map to the global space (affine), at `rank` coordinates; undefined where it has none. */
export function toLayerOf(toGlobal: (p: ArrayLike<number>) => number[], rank: number): ((global: ArrayLike<number>) => number[]) | undefined {
  const o = toGlobal(new Array(rank).fill(0));
  const dims = o.map((_, i) => i).filter((i) => Number.isFinite(o[i]));
  if (dims.length !== rank) return undefined;
  const columns = Array.from({ length: rank }, (_, k) => toGlobal(Array.from({ length: rank }, (_u, i) => (i === k ? 1 : 0))));
  // Gauss-Jordan on [A | I].
  const m = dims.map((d, r) => [...columns.map((c) => c[d] - o[d]), ...Array.from({ length: rank }, (_, i) => (i === r ? 1 : 0))]);
  const largest = Math.max(...m.flatMap((row) => row.slice(0, rank).map(Math.abs)));
  for (let c = 0; c < rank; ++c) {
    let p = c;
    for (let r = c + 1; r < rank; ++r) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (!(Math.abs(m[p][c]) > 1e-12 * largest)) return undefined;
    [m[c], m[p]] = [m[p], m[c]];
    const pivot = m[c][c];
    m[c] = m[c].map((v) => v / pivot);
    for (let r = 0; r < rank; ++r) {
      if (r === c) continue;
      const f = m[r][c];
      if (f !== 0) m[r] = m[r].map((v, i) => v - f * m[c][i]);
    }
  }
  return (global) => m.map((row) => dims.reduce((s, d, i) => s + row[rank + i] * (global[d] - o[d]), 0));
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const overlaps = (a: Rect, b: Rect) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/**
 * Where a readout of `size` sits in a view of `width` × `height`: at the
 * first of the places given that is within the view and clear of
 * Neuroglancer's own parts (`keepOut`); else the first, moved into the view.
 */
export function placeReadout(places: [number, number][], size: { width: number; height: number }, width: number, height: number, keepOut: Rect[]): [number, number] {
  const fits = ([left, top]: [number, number]) => left >= 2 && top >= 2 && left + size.width <= width - 2 && top + size.height <= height - 2 && !keepOut.some((k) => overlaps({ left, top, ...size }, k));
  const found = places.find(fits);
  if (found !== undefined) return found;
  const [x, y] = places[0];
  return [Math.max(2, Math.min(width - size.width - 2, x)), Math.max(2, Math.min(height - size.height - 2, y))];
}

/** Neuroglancer's axis letters, buttons and scale bar in a 2-D view, and the 3-D view's cube and buttons. */
export function keepOutOf(kind: "2d" | "3d", width: number, height: number): Rect[] {
  const letters = { left: 0, top: 0, width: 26, height: 64 };
  if (kind === "3d") return [letters, { left: width - 90, top: 0, width: 90, height: 180 }, { left: width - 150, top: height - 30, width: 150, height: 30 }];
  return [letters, { left: width - 56, top: 0, width: 56, height: 28 }, { left: 0, top: height - 38, width: 160, height: 38 }];
}
