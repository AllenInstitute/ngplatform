/**
 * Editing a bundle's streamlines: some taken out by hand, one cut in two,
 * all trimmed to a region, smoothed, set to an even step, the odd ones out
 * dropped.  Pure functions over the arrays the region worker reads.
 *
 * An edit is kept as a step to do again, never as changed data: a bundle is
 * its regions, then its edits in order, so each can be undone or taken out
 * later, and the file on disk is not touched.  A streamline is named by its
 * id in the file; the pieces it is cut into add `.1`, `.2` to its name.
 */
import { belonging, centreLine, quickBundles, resampled, turnedRows } from "./bundles.js";
import { type MaskSource, type MaskVolume, type Roi, type RoiGeometry, roiBounds } from "./roi.js";

export type Edit =
  /** These gone. */
  | { op: "remove"; lines: string[] }
  /** One cut in two, `at` this share (0 to 1) of its length. */
  | { op: "cut"; line: string; at: number }
  /** Only what is inside a region kept, or only what is outside. */
  | { op: "trim"; region: Roi; keep: "inside" | "outside" }
  /** Each point moved to the mean of the points near it along the streamline, Gaussian, `mm` its standard deviation; the ends stay. */
  | { op: "smooth"; mm: number }
  /** A point about every `mm`, the ends kept. */
  | { op: "step"; mm: number }
  /** Those far from the middle of the bundle, or much longer than the mean, gone (as pyAFQ cleans a bundle). */
  | { op: "clean"; spreads: number; longer: number }
  /** Those shorter or longer gone. */
  | { op: "length"; min?: number; max?: number }
  /** Only these clusters kept, of those QuickBundles makes at `mm` apart, the largest being 0. */
  | { op: "cluster"; mm: number; keep: number[] };

/** An edit as the worker does it: a region in the store's own coordinates. */
export type EditStep = Exclude<Edit, { op: "trim" }> | { op: "trim"; region: RoiGeometry; keep: "inside" | "outside" };

export interface NamedLines {
  names: string[];
  offsets: Uint32Array;
  positions: Float32Array;
}

export interface Edited extends NamedLines {
  /** Of each edit: how many streamlines it changed, or took away. */
  changed: number[];
}

/** The points clusters are made with, as DIPY's QuickBundles. */
export const CLUSTER_POINTS = 12;

type Scale = readonly [number, number, number];

interface Line {
  name: string;
  /** Store coordinates. */
  p: Float32Array;
}

const inMm = (p: Float32Array, scale: Scale): Float32Array => p.map((v, i) => v * scale[i % 3]);

/** The streamlines as one pair of arrays, in millimetres when `scale` is given. */
function joined(lines: Line[], scale?: Scale): { offsets: Uint32Array; positions: Float32Array } {
  const offsets = new Uint32Array(lines.length + 1);
  lines.forEach((l, i) => (offsets[i + 1] = offsets[i] + l.p.length / 3));
  const positions = new Float32Array(3 * offsets[lines.length]);
  lines.forEach((l, i) => positions.set(l.p, 3 * offsets[i]));
  if (scale !== undefined) for (let i = 0; i < positions.length; ++i) positions[i] *= scale[i % 3];
  return { offsets, positions };
}

/** How far along each point is, in mm. */
export function along(p: Float32Array, scale: Scale): Float64Array {
  const out = new Float64Array(p.length / 3);
  for (let i = 1; i < out.length; ++i) {
    out[i] = out[i - 1] + Math.hypot((p[3 * i] - p[3 * i - 3]) * scale[0], (p[3 * i + 1] - p[3 * i - 2]) * scale[1], (p[3 * i + 2] - p[3 * i - 1]) * scale[2]);
  }
  return out;
}

/** The parts of the segment from `a` to `b` inside a region, as shares of it: from, to, from, to… */
function inside(p: Float32Array, a: number, region: RoiGeometry, mask: MaskVolume | undefined): number[] {
  const q = [p[3 * a], p[3 * a + 1], p[3 * a + 2]];
  const d = [p[3 * a + 3] - q[0], p[3 * a + 4] - q[1], p[3 * a + 5] - q[2]];
  if (mask !== undefined) {
    const m = mask.storeToVoxel;
    const from = [0, 1, 2].map((r) => m[4 * r] * q[0] + m[4 * r + 1] * q[1] + m[4 * r + 2] * q[2] + m[4 * r + 3]);
    const go = [0, 1, 2].map((r) => m[4 * r] * d[0] + m[4 * r + 1] * d[1] + m[4 * r + 2] * d[2]);
    // Where it passes from voxel to voxel; between two of those it is in one.
    const stops = [0, 1];
    for (let k = 0; k < 3; ++k) {
      if (go[k] === 0) continue;
      const [lo, hi] = [Math.min(from[k], from[k] + go[k]), Math.max(from[k], from[k] + go[k])];
      for (let wall = Math.ceil(lo - 0.5) + 0.5; wall < hi; ++wall) stops.push(Math.min(1, Math.max(0, (wall - from[k]) / go[k])));
    }
    stops.sort((x, y) => x - y);
    const out: number[] = [];
    for (let i = 1; i < stops.length; ++i) {
      if (stops[i] === stops[i - 1]) continue;
      const t = (stops[i] + stops[i - 1]) / 2;
      const [x, y, z] = from.map((v, k) => Math.round(v + t * go[k]));
      if (x < 0 || y < 0 || z < 0 || x >= mask.size[0] || y >= mask.size[1] || z >= mask.size[2] || mask.bits[x + mask.size[0] * (y + mask.size[1] * z)] === 0) continue;
      if (out[out.length - 1] === stops[i - 1]) out[out.length - 1] = stops[i];
      else out.push(stops[i - 1], stops[i]);
    }
    return out;
  }
  let [from, to] = [0, 1];
  if (region.shape === "sphere") {
    const e = q.map((v, k) => v - region.center[k]);
    const A = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
    const B = e[0] * d[0] + e[1] * d[1] + e[2] * d[2];
    const C = e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - region.radius ** 2;
    if (A === 0) return C <= 0 ? [0, 1] : [];
    const D = B * B - A * C;
    if (D <= 0) return [];
    [from, to] = [Math.max(0, (-B - Math.sqrt(D)) / A), Math.min(1, (-B + Math.sqrt(D)) / A)];
  } else {
    const { lo, hi } = roiBounds(region);
    for (let k = 0; k < 3; ++k) {
      if (d[k] === 0) {
        if (q[k] < lo[k] || q[k] > hi[k]) return [];
        continue;
      }
      const [t, u] = [(lo[k] - q[k]) / d[k], (hi[k] - q[k]) / d[k]];
      from = Math.max(from, Math.min(t, u));
      to = Math.min(to, Math.max(t, u));
    }
  }
  return from < to ? [from, to] : [];
}

/** A streamline's pieces inside a region (or outside it), with a point exactly on each border it crosses. */
export function trimmed(p: Float32Array, region: RoiGeometry, keep: "inside" | "outside", mask?: MaskVolume): Float32Array[] {
  const pieces: Float32Array[] = [];
  let open: number[] = [];
  const close = () => {
    if (open.length >= 6) pieces.push(Float32Array.from(open));
    open = [];
  };
  const point = (a: number, t: number) => {
    for (let k = 0; k < 3; ++k) open.push(t === 0 ? p[3 * a + k] : t === 1 ? p[3 * a + 3 + k] : p[3 * a + k] + t * (p[3 * a + 3 + k] - p[3 * a + k]));
  };
  for (let a = 0; a + 1 < p.length / 3; ++a) {
    let spans = inside(p, a, region, mask);
    if (keep === "outside") {
      const others = [0, ...spans, 1];
      spans = [];
      for (let i = 0; i < others.length; i += 2) if (others[i] < others[i + 1]) spans.push(others[i], others[i + 1]);
    }
    if (spans[0] !== 0) close();
    for (let i = 0; i < spans.length; i += 2) {
      if (open.length === 0) point(a, spans[i]);
      point(a, spans[i + 1]);
      if (spans[i + 1] !== 1) close();
    }
  }
  close();
  return pieces;
}

/** A streamline cut in two at a share of its length, with a point there in both; undefined at (or past) an end. */
export function cutAt(p: Float32Array, share: number, scale: Scale): [Float32Array, Float32Array] | undefined {
  const s = along(p, scale);
  const at = share * s[s.length - 1];
  if (!(at > 0 && at < s[s.length - 1])) return undefined;
  let i = 1;
  while (s[i] < at) ++i;
  if (s[i] === at) return i === s.length - 1 ? undefined : [p.slice(0, 3 * i + 3), p.slice(3 * i)];
  const t = (at - s[i - 1]) / (s[i] - s[i - 1]);
  const mid = [0, 1, 2].map((k) => p[3 * i - 3 + k] + t * (p[3 * i + k] - p[3 * i - 3 + k]));
  return [Float32Array.from([...p.subarray(0, 3 * i), ...mid]), Float32Array.from([...mid, ...p.subarray(3 * i)])];
}

/** A streamline smoothed along itself.  Past each end it is taken to go on as its own mirror image there, which keeps the ends. */
export function smoothed(p: Float32Array, mm: number, scale: Scale): Float32Array {
  const n = p.length / 3;
  if (n < 3 || !(mm > 0)) return p;
  const s = along(p, scale);
  const L = s[n - 1];
  // Each point stands for the stretch half way to the next either side.
  const own = Float64Array.from(s, (_, i) => (s[Math.min(n - 1, i + 1)] - s[Math.max(0, i - 1)]) / 2);
  const out = p.slice();
  const reach = 4 * mm;
  for (let i = 1; i < n - 1; ++i) {
    let [w, x, y, z] = [0, 0, 0, 0];
    const add = (j: number, away: number, end: number) => {
      const g = own[j] * Math.exp(-(away * away) / (2 * mm * mm));
      w += g;
      // Mirrored through an end: twice the end, less the point.
      const [f, e] = end < 0 ? [1, 0] : [-1, 3 * end];
      const twice = end < 0 ? 0 : 2;
      x += g * (twice * p[e] + f * p[3 * j]);
      y += g * (twice * p[e + 1] + f * p[3 * j + 1]);
      z += g * (twice * p[e + 2] + f * p[3 * j + 2]);
    };
    for (let j = i; j >= 0 && s[i] - s[j] <= reach; --j) add(j, s[i] - s[j], -1);
    for (let j = i + 1; j < n && s[j] - s[i] <= reach; ++j) add(j, s[j] - s[i], -1);
    for (let j = 0; j < n && s[i] + s[j] <= reach; ++j) add(j, s[i] + s[j], 0);
    for (let j = n - 1; j >= 0 && 2 * L - s[i] - s[j] <= reach; --j) add(j, 2 * L - s[i] - s[j], n - 1);
    if (w > 0) [out[3 * i], out[3 * i + 1], out[3 * i + 2]] = [x / w, y / w, z / w];
  }
  return out;
}

/** A streamline with a point about every `mm`: a whole number of equal steps, the ends kept. */
export function evenStep(p: Float32Array, mm: number, scale: Scale): Float32Array {
  const s = along(p, scale);
  const steps = Math.max(1, Math.round(s[s.length - 1] / mm));
  const q = resampled({ offsets: Uint32Array.of(0, p.length / 3), positions: inMm(p, scale) }, steps + 1);
  for (let i = 0; i < q.length; ++i) q[i] /= scale[i % 3];
  // The ends themselves, not their rounding.
  q.set(p.subarray(0, 3), 0);
  q.set(p.subarray(p.length - 3), q.length - 3);
  return q;
}

/** Each streamline's cluster at `mm` apart, 0 the largest (of two as large, the one begun first). */
export function clustersOf(lines: { offsets: Uint32Array; positions: Float32Array }, mm: number): { of: Int32Array; sizes: number[]; centres: Float32Array } {
  const c = quickBundles(resampled(lines, CLUSTER_POINTS), CLUSTER_POINTS, mm);
  const order = c.sizes.map((_, i) => i).sort((a, b) => c.sizes[b] - c.sizes[a] || a - b);
  const rank = new Int32Array(order.length);
  const centres = new Float32Array(c.centres.length);
  const row = 3 * CLUSTER_POINTS;
  order.forEach((old, now) => {
    rank[old] = now;
    centres.set(c.centres.subarray(row * old, row * (old + 1)), row * now);
  });
  return { of: c.of.map((k) => rank[k]), sizes: order.map((k) => c.sizes[k]), centres };
}

/** The streamlines after every edit in turn.  `mask`: a trim's mask, read. */
export async function edited(source: NamedLines, edits: EditStep[], scale: Scale, mask: (from: MaskSource) => Promise<MaskVolume> = () => Promise.reject(new Error("no mask here"))): Promise<Edited> {
  let lines: Line[] = source.names.map((name, i) => ({ name, p: source.positions.subarray(3 * source.offsets[i], 3 * source.offsets[i + 1]) }));
  const changed: number[] = [];
  for (const edit of edits) {
    let n = 0;
    const keepOnly = (keep: (l: Line, i: number) => boolean) => {
      const kept = lines.filter(keep);
      n = lines.length - kept.length;
      lines = kept;
    };
    const each = (change: (p: Float32Array) => Float32Array) => {
      n = lines.length;
      lines = lines.map((l) => ({ name: l.name, p: change(l.p) }));
    };
    switch (edit.op) {
      case "remove": {
        const gone = new Set(edit.lines);
        keepOnly((l) => !gone.has(l.name));
        break;
      }
      case "cut": {
        const at = lines.findIndex((l) => l.name === edit.line);
        const two = at < 0 ? undefined : cutAt(lines[at].p, edit.at, scale);
        if (two === undefined) break;
        n = 1;
        lines = [...lines.slice(0, at), ...two.map((p, i) => ({ name: `${edit.line}.${i + 1}`, p })), ...lines.slice(at + 1)];
        break;
      }
      case "trim": {
        const volume = edit.region.maskSource === undefined ? undefined : await mask(edit.region.maskSource);
        lines = lines.flatMap((l) => {
          const pieces = trimmed(l.p, edit.region, edit.keep, volume);
          if (pieces.length === 1 && pieces[0].length === l.p.length && pieces[0].every((v, i) => v === l.p[i])) return [l];
          ++n;
          return pieces.map((p, i) => ({ name: pieces.length === 1 ? l.name : `${l.name}.${i + 1}`, p }));
        });
        break;
      }
      case "smooth":
        each((p) => smoothed(p, edit.mm, scale));
        break;
      case "step":
        each((p) => evenStep(p, edit.mm, scale));
        break;
      case "length": {
        const lengths = lines.map((l) => along(l.p, scale).at(-1) ?? 0);
        keepOnly((_, i) => lengths[i] >= (edit.min ?? 0) && lengths[i] <= (edit.max ?? Infinity));
        break;
      }
      case "clean": {
        const lengths = lines.map((l) => along(l.p, scale).at(-1) ?? 0);
        const rows = resampled(joined(lines, scale), 100);
        // All running one way first, or the two ends' places would be mixed.
        const same = turnedRows(rows, 100, centreLine(rows, 100).turned);
        const kept = new Set(belonging(same, 100, lengths, edit));
        keepOnly((_, i) => kept.has(i));
        break;
      }
      case "cluster": {
        const { of } = clustersOf(joined(lines, scale), edit.mm);
        const kept = new Set(edit.keep);
        keepOnly((_, i) => kept.has(of[i]));
        break;
      }
    }
    changed.push(n);
  }
  return { names: lines.map((l) => l.name), ...joined(lines), changed };
}

export interface Nearest {
  /** Which streamline. */
  index: number;
  /** How far along it, as a share of its length. */
  share: number;
  /** How far from the place, in mm. */
  mm: number;
}

/** The streamline nearest a place (store coordinates). */
export function nearestLine({ offsets, positions: p }: { offsets: Uint32Array; positions: Float32Array }, at: readonly number[], scale: Scale): Nearest | undefined {
  let [best, line, segment, share] = [Infinity, -1, 0, 0];
  for (let l = 0; l + 1 < offsets.length; ++l) {
    for (let i = offsets[l]; i + 1 < offsets[l + 1]; ++i) {
      const [ex, ey, ez] = [(at[0] - p[3 * i]) * scale[0], (at[1] - p[3 * i + 1]) * scale[1], (at[2] - p[3 * i + 2]) * scale[2]];
      const [dx, dy, dz] = [(p[3 * i + 3] - p[3 * i]) * scale[0], (p[3 * i + 4] - p[3 * i + 1]) * scale[1], (p[3 * i + 5] - p[3 * i + 2]) * scale[2]];
      const d2 = dx * dx + dy * dy + dz * dz;
      const t = d2 > 0 ? Math.min(1, Math.max(0, (ex * dx + ey * dy + ez * dz) / d2)) : 0;
      const far = (ex - t * dx) ** 2 + (ey - t * dy) ** 2 + (ez - t * dz) ** 2;
      if (far < best) [best, line, segment, share] = [far, l, i - offsets[l], t];
    }
  }
  if (line < 0) return undefined;
  const s = along(p.subarray(3 * offsets[line], 3 * offsets[line + 1]), scale);
  const total = s[s.length - 1];
  return { index: line, share: total > 0 ? (s[segment] + share * (s[segment + 1] - s[segment])) / total : 0, mm: Math.sqrt(best) };
}

const number = (v: unknown, least: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= least;

/** Edits as a scene or a link gives them: those that make no sense left out. */
export function readEdits(raw: unknown): Edit[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is Edit => {
    if (e === null || typeof e !== "object") return false;
    switch (e.op) {
      case "remove":
        return Array.isArray(e.lines) && e.lines.every((l: unknown) => typeof l === "string");
      case "cut":
        return typeof e.line === "string" && number(e.at, 0);
      case "trim":
        return (e.keep === "inside" || e.keep === "outside") && ["sphere", "box", "mask"].includes(e.region?.shape) && [e.region.center, e.region.size].every((v) => Array.isArray(v) && v.length === 3) && number(e.region.radius, 0);
      case "smooth":
      case "step":
        return number(e.mm, 1e-9);
      case "clean":
        return number(e.spreads, 0) && number(e.longer, 0);
      case "length":
        return (e.min === undefined || number(e.min, 0)) && (e.max === undefined || number(e.max, 0));
      case "cluster":
        return number(e.mm, 1e-9) && Array.isArray(e.keep) && e.keep.every((k: unknown) => number(k, 0));
      default:
        return false;
    }
  });
}
