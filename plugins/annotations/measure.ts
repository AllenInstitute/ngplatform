/**
 * Measurements of Neuroglancer's annotations, in millimetres: the length of
 * a line or polyline, the volume of a box or an ellipsoid (an area when it
 * is flat), and the points along a line where a profile samples an image.
 * Annotations are as the state's JSON writes them, in their layer's
 * coordinates; `toGlobal` places those in the global space.
 */
import { distanceMm, type GlobalSpace, spatialMm } from "./geometry.js";

export interface AnnotationJson {
  type: string;
  id: string;
  description?: string;
  point?: number[];
  pointA?: number[];
  pointB?: number[];
  center?: number[];
  radii?: number[];
  points?: number[][];
  /** Values of the layer's annotation properties, in their order. */
  props?: (number | string)[];
}

export type Quantity = "length" | "area" | "volume";

export interface Measurement {
  layer: string;
  id: string;
  type: string;
  description: string;
  quantity: Quantity;
  /** mm, mm² or mm³; NaN in a space whose unit nobody has given. */
  value: number;
  /** For boxes, each side; for ellipsoids, each radius (mm). */
  sides?: number[];
  /** For three points: the angle at the middle one, in degrees (0 to 180). */
  angle?: number;
}

const POWER: Record<Quantity, 1 | 2 | 3> = { length: 1, area: 2, volume: 3 };
export const powerOf = (q: Quantity) => POWER[q];

/** Lengths of a polyline's segments, in mm, between global positions. */
export function pathLength(points: number[][], space: GlobalSpace): number {
  let s = 0;
  for (let i = 1; i < points.length; ++i) s += distanceMm(points[i - 1], points[i], space);
  return s;
}

function cross(a: number[], b: number[]): number[] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

const norm = (a: number[]) => Math.hypot(...a);

/**
 * The angle between two directions given in mm, in degrees: 0 to 180.  From
 * the sine and the cosine together, so that it is as exact near 0 and 180
 * as anywhere.  Undefined when either has no length.
 */
export function angleBetween(u: number[], v: number[]): number | undefined {
  const lengths = norm(u) * norm(v);
  if (!(lengths > 0)) return undefined;
  const a = [...u, 0, 0].slice(0, 3);
  const b = [...v, 0, 0].slice(0, 3);
  return (Math.atan2(norm(cross(a, b)), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * 180) / Math.PI;
}

/** The way from one global position to another, in mm along each length. */
export function direction(from: number[], to: number[], space: GlobalSpace): number[] {
  const a = spatialMm(from, space);
  return spatialMm(to, space).map((v, i) => (Number.isFinite(v - a[i]) ? v - a[i] : 0));
}

/** The angle between two lines, each by its ends (global positions), in degrees: lines have no direction, so 0 to 90. */
export function linesAngle(a: [number[], number[]], b: [number[], number[]], space: GlobalSpace): number | undefined {
  const angle = angleBetween(direction(a[0], a[1], space), direction(b[0], b[1], space));
  return angle === undefined ? undefined : Math.min(angle, 180 - angle);
}

/**
 * The size spanned by edge vectors (mm), those of zero length left out:
 * three span a volume (|det|), two an area, one a length.
 */
export function spanned(edges: number[][]): { quantity: Quantity; value: number } {
  const e = edges.map((v) => [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0]).filter((v) => norm(v) > 1e-12);
  if (e.length >= 3) {
    const c = cross(e[1], e[2]);
    return { quantity: "volume", value: Math.abs(e[0][0] * c[0] + e[0][1] * c[1] + e[0][2] * c[2]) };
  }
  if (e.length === 2) return { quantity: "area", value: norm(cross(e[0], e[1])) };
  return { quantity: "length", value: e.length === 1 ? norm(e[0]) : 0 };
}

/**
 * The axis along which a box was drawn in one section, or -1.  Neuroglancer
 * gives a box drawn in a 2-D view one coordinate of depth (its corners
 * would otherwise be on one plane): a box exactly one coordinate deep along
 * one axis, and not along the others, is that rectangle, so its area is
 * measured.
 */
export function sectionAxis(a: number[], b: number[]): number {
  // Coordinates are 32-bit floats in the state.
  const one = a.map((v, k) => Math.abs(Math.abs(b[k] - v) - 1) <= 1e-5 * Math.max(1, Math.abs(v)));
  return one.filter(Boolean).length === 1 && a.length >= 3 ? one.indexOf(true) : -1;
}

/**
 * An annotation's measurement, or undefined for a point.  `toGlobal`
 * places the layer's coordinates in the global space.
 */
export function measure(a: AnnotationJson, layer: string, toGlobal: (p: ArrayLike<number>) => number[], space: GlobalSpace): Measurement | undefined {
  const m = measured(a, layer, toGlobal, space);
  if (m === undefined || space.noUnit !== true) return m;
  // An angle too: how a step along one axis compares with one along another is not known.
  const { sides: _sides, angle: _angle, ...rest } = m;
  return { ...rest, value: NaN };
}

function measured(a: AnnotationJson, layer: string, toGlobal: (p: ArrayLike<number>) => number[], space: GlobalSpace): Measurement | undefined {
  const base = { layer, id: a.id, type: a.type, description: a.description ?? "" };
  const mm = (p: ArrayLike<number>) => spatialMm(toGlobal(p), space);
  switch (a.type) {
    case "line": {
      if (!a.pointA || !a.pointB) return undefined;
      return { ...base, quantity: "length", value: pathLength([toGlobal(a.pointA), toGlobal(a.pointB)], space) };
    }
    case "polyline": {
      if (!a.points || a.points.length < 2) return undefined;
      const places = a.points.map(toGlobal);
      const angle = places.length === 3 ? angleBetween(direction(places[1], places[0], space), direction(places[1], places[2], space)) : undefined;
      return { ...base, quantity: "length", value: pathLength(places, space), ...(angle === undefined ? {} : { angle }) };
    }
    case "axis_aligned_bounding_box": {
      if (!a.pointA || !a.pointB) return undefined;
      // Edges along each of the layer's own axes, placed in the global space (a turned layer turns its boxes).
      const origin = mm(a.pointA);
      const section = sectionAxis(a.pointA, a.pointB);
      const edges = a.pointA.map((_, k) => {
        if (k === section) return a.pointA!.map(() => 0);
        const q = a.pointA!.slice();
        q[k] = a.pointB![k];
        return mm(q).map((v, i) => v - origin[i]);
      });
      const { quantity, value } = spanned(edges);
      return { ...base, quantity, value, sides: edges.map(norm).filter((v) => v > 1e-12) };
    }
    case "ellipsoid": {
      if (!a.center || !a.radii) return undefined;
      const c = mm(a.center);
      const axes = a.center.map((_, k) => {
        const q = a.center!.slice();
        q[k] += a.radii![k];
        return mm(q).map((v, i) => v - c[i]);
      });
      const { quantity, value } = spanned(axes);
      // An ellipsoid fills π/6 of its box's volume (4/3 π abc), an ellipse π/4 of its rectangle's (π ab).
      const factor = quantity === "volume" ? (4 / 3) * Math.PI : quantity === "area" ? Math.PI : 2;
      return { ...base, quantity, value: value * factor, sides: axes.map(norm).filter((v) => v > 1e-12) };
    }
    default:
      return undefined;
  }
}

/** Every measurable annotation of the layers in a state. */
export function measureAll(
  layers: { name: string; type?: string; annotations?: AnnotationJson[] }[],
  toGlobalOf: (layer: string, rank: number) => (p: ArrayLike<number>) => number[],
  space: GlobalSpace,
): Measurement[] {
  const out: Measurement[] = [];
  for (const layer of layers) {
    const annotations = layer.annotations ?? [];
    if (annotations.length === 0) continue;
    const first = annotations[0];
    const rank = (first.point ?? first.pointA ?? first.center ?? first.points?.[0] ?? []).length;
    const toGlobal = toGlobalOf(layer.name, rank);
    for (const a of annotations) {
      const m = measure(a, layer.name, toGlobal, space);
      if (m !== undefined) out.push(m);
    }
  }
  return out;
}

/**
 * Where a profile samples a line from `a` to `b` (global positions): `n`
 * points evenly from end to end, with their distance from `a` in mm.
 */
export function samplePoints(a: number[], b: number[], n: number, space: GlobalSpace): { positions: number[][]; distances: number[] } {
  const count = Math.max(2, Math.floor(n));
  const length = distanceMm(a, b, space);
  const positions: number[][] = [];
  const distances: number[] = [];
  for (let i = 0; i < count; ++i) {
    const t = i / (count - 1);
    positions.push(a.map((v, k) => (Number.isFinite(v) && Number.isFinite(b[k]) ? v + t * (b[k] - v) : v)));
    distances.push(t * length);
  }
  return { positions, distances };
}

/**
 * Where a profile samples a path through global positions (a polyline):
 * `n` points evenly along its length, with their distance along it in mm.
 */
export function samplePath(points: number[][], n: number, space: GlobalSpace): { positions: number[][]; distances: number[] } {
  if (points.length === 2) return samplePoints(points[0], points[1], n, space);
  const cumulative = [0];
  for (let i = 1; i < points.length; ++i) cumulative.push(cumulative[i - 1] + distanceMm(points[i - 1], points[i], space));
  const total = cumulative[cumulative.length - 1];
  const count = Math.max(2, Math.floor(n));
  const positions: number[][] = [];
  const distances: number[] = [];
  let segment = 1;
  for (let i = 0; i < count; ++i) {
    const d = (i / (count - 1)) * total;
    while (segment < points.length - 1 && cumulative[segment] < d) ++segment;
    const a = points[segment - 1];
    const b = points[segment];
    const length = cumulative[segment] - cumulative[segment - 1];
    const t = length > 0 ? Math.min(1, Math.max(0, (d - cumulative[segment - 1]) / length)) : 0;
    positions.push(a.map((v, k) => (Number.isFinite(v) && Number.isFinite(b[k]) ? v + t * (b[k] - v) : v)));
    distances.push(d);
  }
  return { positions, distances };
}

/** How many samples a profile takes: about one a voxel along the line, between 2 and `max`. */
export function sampleCount(lengthMm: number, voxelMm: number, max = 4096): number {
  if (!(voxelMm > 0) || !Number.isFinite(lengthMm)) return 2;
  return Math.max(2, Math.min(max, Math.round(lengthMm / voxelMm) + 1));
}
