/**
 * Placements in words and in numbers a person sets: how far an image is
 * moved, turned, scaled and mirrored by a 4 × 4 on x, y, z (mm), as
 * Registration says it (the distance its middle goes, the angle of the turn,
 * its size), and back to the matrix; and how the boxes of two images lie
 * (inside, overlapping, apart).  Pure functions, tested in ./tests.
 */
import type { LayerTransform } from "@ngplatform/sdk";
import { apply4, invert4 } from "@ngplatform/sdk/mat4";
import { eulerOf, rotationOf } from "../registration/manual.js";
import type { Mat4 } from "./collection.js";

export type Vec3 = [number, number, number];

/** A placement as set by hand, about the image's middle: scaled along its own axes, turned about x, then y, then z, then moved. */
export interface Numbers {
  /** How far the middle goes, mm along x, y, z. */
  moved: Vec3;
  /** Degrees about x, y and z. */
  turned: Vec3;
  /** Size along the image's own x, y and z (1: unchanged; negative: mirrored along it). */
  size: Vec3;
}

export interface Move {
  /** How far the middle goes, mm. */
  distance: number;
  /** The angle of the turn, degrees. */
  angle: number;
  /** The least and the most it enlarges in any direction. */
  scale: [number, number];
  /** Mirrored, and the axis of the image that says it with the least turning. */
  mirrored?: "x" | "y" | "z";
  /** The same as numbers to set; none when it is sheared, which only the matrix says. */
  numbers?: Numbers;
}

const linear = (m: ArrayLike<number>): number[] => [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
const det3 = (l: number[]) => l[0] * (l[4] * l[8] - l[5] * l[7]) - l[1] * (l[3] * l[8] - l[5] * l[6]) + l[2] * (l[3] * l[7] - l[4] * l[6]);
/** The angle of a rotation, degrees (from its sine and cosine, so small turns keep their digits). */
const angleOf = (r: number[]) => (Math.atan2(Math.hypot(r[7] - r[5], r[2] - r[6], r[3] - r[1]) / 2, (r[0] + r[4] + r[8] - 1) / 2) * 180) / Math.PI;
/** `l` with its column `k` the other way. */
const flipped = (l: number[], k: number) => l.map((v, i) => (i % 3 === k ? -v : v));

/** The rotation nearest `l` (Newton's iteration for the polar decomposition), `l` of positive determinant. */
function nearestRotation(l: number[]): number[] {
  const s = Math.cbrt(det3(l));
  let q = l.map((v) => v / s);
  for (let i = 0; i < 50; ++i) {
    const inverse = invert4(Float64Array.from([q[0], q[1], q[2], 0, q[3], q[4], q[5], 0, q[6], q[7], q[8], 0, 0, 0, 0, 1]));
    const next = q.map((v, k) => (v + inverse[4 * (k % 3) + Math.floor(k / 3)]) / 2);
    const still = next.every((v, k) => Math.abs(v - q[k]) < 1e-15);
    q = next;
    if (still) break;
  }
  return q;
}

/** The least and greatest enlargement of `l`: the ends of its singular values (from the eigenvalues of its square). */
function stretch(l: number[]): [number, number] {
  const a = [0, 1, 2].map((i) => [0, 1, 2].map((j) => l[i] * l[j] + l[3 + i] * l[3 + j] + l[6 + i] * l[6 + j]));
  const mean = (a[0][0] + a[1][1] + a[2][2]) / 3;
  const p = Math.sqrt((a.reduce((s, row, i) => s + (row[i] - mean) ** 2, 0) + 2 * (a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2)) / 6);
  if (!(p > mean * 1e-14)) return [Math.sqrt(mean), Math.sqrt(mean)];
  const b = a.flatMap((row, i) => row.map((v, j) => (v - (i === j ? mean : 0)) / p));
  const phi = Math.acos(Math.max(-1, Math.min(1, det3(b) / 2))) / 3;
  return [Math.sqrt(Math.max(0, mean + 2 * p * Math.cos(phi + (2 * Math.PI) / 3))), Math.sqrt(mean + 2 * p * Math.cos(phi))];
}

/** What `m` (mm) does to an image whose middle is at `centre`; undefined when it flattens it. */
export function moveOf(m: Mat4, centre: Vec3 = [0, 0, 0]): Move | undefined {
  const l = linear(m);
  const determinant = det3(l);
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return undefined;
  const to = apply4(Float64Array.from(m), centre);
  const moved = to.map((v, i) => v - centre[i]) as Vec3;
  // Mirrored: along the axis that leaves the least turn.
  const ways = determinant > 0 ? [undefined] : [0, 1, 2];
  const [k, r] = ways.map((w): [number | undefined, number[]] => [w, nearestRotation(w === undefined ? l : flipped(l, w))]).sort((a, b) => angleOf(a[1]) - angleOf(b[1]))[0];
  const columns = [0, 1, 2].map((c) => [l[c], l[3 + c], l[6 + c]]);
  const lengths = columns.map((c) => Math.hypot(...c));
  const square = [[0, 1], [0, 2], [1, 2]].every(([a, b]) => Math.abs(columns[a].reduce((s, v, i) => s + v * columns[b][i], 0)) < 1e-6 * lengths[a] * lengths[b]);
  return {
    distance: Math.hypot(...moved),
    angle: angleOf(r),
    scale: stretch(l),
    ...(k === undefined ? {} : { mirrored: "xyz"[k] as "x" | "y" | "z" }),
    ...(square ? { numbers: { moved, turned: eulerOf(r), size: lengths.map((v, c) => (c === k ? -v : v)) as Vec3 } } : {}),
  };
}

/** The matrix (mm) of numbers set about an image's middle. */
export function matrixOf(n: Numbers, centre: Vec3 = [0, 0, 0]): Mat4 {
  const l = rotationOf(n.turned).map((v, i) => v * n.size[i % 3]);
  const t = [0, 1, 2].map((r) => centre[r] + n.moved[r] - (l[3 * r] * centre[0] + l[3 * r + 1] * centre[1] + l[3 * r + 2] * centre[2]));
  return [l[0], l[1], l[2], t[0], l[3], l[4], l[5], t[1], l[6], l[7], l[8], t[2], 0, 0, 0, 1];
}

/** `v` to at most `digits` significant figures, with no trailing zeros. */
export const figures = (v: number, digits = 3): string => (Math.abs(v) >= 10 ** digits ? v.toFixed(0) : String(Number(v.toPrecision(digits))));

/** A length: "12.1 mm", "250 µm", "62.5 µm". */
export const lengthText = (mm: number): string => (Math.abs(mm) >= 1 ? `${figures(mm)} mm` : `${figures(mm * 1000)} µm`);

/** Three lengths, once when they are alike ("1 mm"), in one unit when they are not ("182 × 218 × 182 mm"). */
export function sizeText(mm: readonly number[], alike = false): string {
  if (alike && mm.every((v) => Math.abs(v - mm[0]) < 1e-3 * Math.abs(mm[0]))) return lengthText(mm[0]);
  const small = Math.max(...mm) < 1;
  return `${mm.map((v) => figures(small ? v * 1000 : v)).join(" × ")} ${small ? "µm" : "mm"}`;
}

/** A turn below this many degrees, and a change of size below this part, are not said. */
const TURN = 0.05;
const SIZE = 5e-4;

/**
 * What a placement does, in a few words each: "moved 12.1 mm", "turned
 * 12.0°", "scaled 0.95", "mirrored along x"; none when it leaves the image
 * where it is (within a hundredth of a micrometre, 0.05° and 0.05 %).
 */
export function moveWords(m: Mat4, centre?: Vec3): string[] {
  const move = moveOf(m, centre);
  if (move === undefined) return ["flattened (it cannot be shown)"];
  const { distance, angle, scale, mirrored, numbers } = move;
  const words: string[] = [];
  if (distance >= 1e-5) words.push(`moved ${lengthText(distance)}`);
  if (angle >= TURN) words.push(`turned ${angle.toFixed(1)}°`);
  const [lo, hi] = scale;
  if (hi / lo - 1 < SIZE) {
    if (Math.abs(hi - 1) >= SIZE) words.push(`scaled ${figures(Math.sqrt(lo * hi))}`);
  } else if (numbers) words.push(`scaled ${numbers.size.map((v) => figures(Math.abs(v))).join(" × ")}`);
  else words.push(`stretched ${figures(lo)} to ${figures(hi)}`);
  if (mirrored) words.push(`mirrored along ${mirrored}`);
  return words;
}

// ------------------------------------------------------------------ boxes

/** An image's box: from its voxels (0 to `size` along each) to millimetres. */
export interface Box {
  m: Mat4;
  size: Vec3;
}

/** A layer's box as it is placed (`matrix`) or as its file places it, its x, y and z; undefined until its bounds are known. */
export function boxOf(t: LayerTransform | undefined, matrix = t?.matrix): Box | undefined {
  if (t === undefined || matrix === undefined || t.input.bounds === undefined) return undefined;
  const mm = (scale: number, unit: string) => (unit === "m" ? scale * 1000 : undefined);
  const out = ["x", "y", "z"].map((n) => t.output.names.indexOf(n));
  const n = t.rank + 1;
  // The inputs that move x, y or z (all three, and no more).
  const inputs = Array.from({ length: t.rank }, (_, i) => i).filter((i) => out.some((o) => o !== -1 && matrix[n * i + o] !== 0));
  if (out.includes(-1) || inputs.length !== 3) return undefined;
  // In the order of the axes each mostly runs along.
  const order: number[] = [];
  for (const o of out) {
    const rest = inputs.filter((i) => !order.includes(i));
    order.push(rest.reduce((a, b) => (Math.abs(matrix[n * b + o]) > Math.abs(matrix[n * a + o]) ? b : a)));
  }
  const m = new Array<number>(16).fill(0);
  m[15] = 1;
  const size: number[] = [];
  for (let c = 0; c < 3; ++c) {
    const i = order[c];
    const s = mm(t.input.scales[i], t.input.units[i]);
    if (s === undefined) return undefined;
    const lower = t.input.bounds.lower[i];
    size.push(t.input.bounds.upper[i] - lower);
    for (let r = 0; r < 3; ++r) {
      m[4 * r + c] = matrix[n * i + out[r]] * s;
      m[4 * r + 3] += m[4 * r + c] * lower;
    }
  }
  for (let r = 0; r < 3; ++r) m[4 * r + 3] += matrix[n * t.rank + out[r]] * (mm(t.output.scales[out[r]], t.output.units[out[r]]) ?? NaN);
  return m.every(Number.isFinite) && size.every((v) => v > 0) ? { m, size: size as Vec3 } : undefined;
}

const at = (b: Box, u: number, v: number, w: number): Vec3 => apply4(Float64Array.from(b.m), [u * b.size[0], v * b.size[1], w * b.size[2]]);
/** A box's middle, mm. */
export const middleOf = (b: Box): Vec3 => at(b, 0.5, 0.5, 0.5);
/** A voxel's edges, mm. */
export const voxelOf = (b: Box): Vec3 => [0, 1, 2].map((c) => Math.hypot(b.m[c], b.m[4 + c], b.m[8 + c])) as Vec3;
/** A box's edges, mm. */
export const extentOf = (b: Box): Vec3 => voxelOf(b).map((v, c) => v * b.size[c]) as Vec3;
export const cornersOf = (b: Box): Vec3[] => Array.from({ length: 8 }, (_, i) => at(b, i & 1, (i >> 1) & 1, (i >> 2) & 1));

/** Points along each edge of a box looked at to say how much of it lies in another. */
const POINTS = 16;

/** How far a place is outside a box, mm (0: in it; to its nearest face as measured along its own axes). */
function outside(b: Box): (p: Vec3) => number {
  const back = invert4(Float64Array.from(b.m));
  const there = Float64Array.from(b.m);
  return (p) => {
    const q = apply4(back, p);
    const near = q.map((v, k) => Math.min(b.size[k], Math.max(0, v)));
    // A box flush with the other's edge is inside it: a hundredth of a voxel is let go.
    if (q.every((v, k) => Math.abs(v - near[k]) <= 0.01)) return 0;
    const n = apply4(there, near);
    return Math.hypot(n[0] - p[0], n[1] - p[1], n[2] - p[2]);
  };
}

/** Whether all of box `a` is in box `b`: its corners are. */
export function holds(b: Box, a: Box): boolean {
  const far = outside(b);
  return cornersOf(a).every((p) => far(p) === 0);
}

/** The part of box `a` in box `b` (0 to 1, from points spread evenly through it), and how far apart they are when none is (mm). */
export function within(a: Box, b: Box): { part: number; apart: number } {
  const far = outside(b);
  let inside = 0;
  let apart = Math.min(...cornersOf(a).map(far));
  for (let i = 0; i < POINTS; ++i)
    for (let j = 0; j < POINTS; ++j)
      for (let k = 0; k < POINTS; ++k) {
        const d = far(at(a, (i + 0.5) / POINTS, (j + 0.5) / POINTS, (k + 0.5) / POINTS));
        if (d === 0) ++inside;
        apart = Math.min(apart, d);
      }
  return { part: inside / POINTS ** 3, apart };
}

/**
 * Where each image's box lies among the others', in words: "inside
 * zoom_0.25mm" (the smallest box that holds all of it), "83 % of it inside
 * t1", "12 mm from t1", "the largest here"; "" alone, or when not known.
 */
export function relations(images: { name: string; box: Box | undefined }[]): string[] {
  const known = images.filter((i): i is { name: string; box: Box } => i.box !== undefined).map((i) => {
    const corners = cornersOf(i.box);
    const ends = [0, 1, 2].map((k) => [Math.min(...corners.map((c) => c[k])), Math.max(...corners.map((c) => c[k]))]);
    return { ...i, ends, volume: extentOf(i.box).reduce((a, b) => a * b, 1) };
  });
  // Quickly told: along x, y and z its ends are within the other's (to a hundredth of its size).
  const fits = (a: number[][], b: number[][]) => a.every(([lo, hi], k) => lo >= b[k][0] - (hi - lo) / 100 && hi <= b[k][1] + (hi - lo) / 100);
  if (known.length < 2) return images.map(() => "");
  const largest = known.reduce((a, b) => (b.volume > a.volume * (1 + 1e-6) ? b : a));
  return images.map((image) => {
    const me = known.find((k) => k.name === image.name);
    if (me === undefined) return "";
    if (me === largest) return "the largest here";
    // Only a box as large could hold it: the smallest of those that do.
    const others = known.filter((k) => k !== me && k.volume >= me.volume * (1 - 1e-6)).sort((a, b) => a.volume - b.volume);
    const holder = others.find((o) => fits(me.ends, o.ends) && holds(o.box, me.box));
    if (holder) return `${holds(me.box, holder.box) ? "the same box as" : "inside"} ${holder.name}`;
    const { part, apart } = within(me.box, largest.box);
    if (part > 0) return `${Math.max(1, Math.min(99, Math.round(part * 100)))} % of its box inside ${largest.name}`;
    // A small box may lie wholly between the points looked at in this one.
    return apart === 0 || within(largest.box, me.box).part > 0 ? `overlaps ${largest.name}` : `about ${lengthText(apart)} from ${largest.name}`;
  });
}
