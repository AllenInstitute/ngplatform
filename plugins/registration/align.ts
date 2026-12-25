/**
 * Aligning one image to another by their brightness: the placement at which
 * knowing one image's brightness says most about the other's (normalised
 * mutual information; Studholme et al. 1999), so images of different
 * contrast can be aligned, where a difference or a correlation could not.
 *
 * Plain code over two volumes in memory, run by ./save_worker.ts.  Points are
 * taken at random places (the same ones each run) in the smaller image and
 * looked up in the other.  At voxels about a 24th of the image it tries a
 * grid of turns, each slid to where it fits best; the best few are then
 * refined together at finer and finer voxels, every parameter in turn
 * (Powell's method; no gradients).  Coordinates are RAS mm, the images where
 * they are now placed, so the answer is a move to add to that placement.
 *
 * A placement found is not taken on trust: it is refused when the images hardly overlap there, when a second search from
 * elsewhere ends at another, or when a placement elsewhere matches nearly as well (`AlignFailure`).
 *
 * Where size or shear may change, the search is also finished without: images that show different parts (a brain and
 * its white matter) can match better stretched to one outline, and wrongly.  When the two placements lie clearly apart
 * both are given (`AlignResult.other`).
 */
import { apply4, identity4, invert4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";

export type AlignModel = "rigid" | "similarity" | "affine";

export const ALIGN_MODELS: AlignModel[] = ["rigid", "similarity", "affine"];

export interface AlignVolume {
  /** x fastest. */
  data: ArrayLike<number>;
  size: [number, number, number];
  /** Voxel indices to RAS mm, where the image is placed now. */
  placed: Mat4;
}

export interface AlignOptions {
  model: AlignModel;
  /** Search only near the present placement (turns of about 15°, shifts of about a tenth of the image), not every way round. */
  near?: boolean;
  /** 0 to 1. */
  progress?: (done: number) => void;
  /** Awaited every few tens of milliseconds: lets a cancel in (throw to stop). */
  pause?: () => Promise<void>;
}

/** Why a placement was not accepted. */
export type AlignFailure =
  /** One of the images is one value throughout. */
  | "blank"
  /** The placement found, elsewhere, is no better than the one it began at. */
  | "no-better"
  /** The images hardly overlap at the best placement. */
  | "little-overlap"
  /** The brightness of one says next to nothing about the other's, even at the best placement. */
  | "unrelated"
  /** A second search, from elsewhere, ended at another placement. */
  | "unsteady"
  /** Two placements far apart match about as well. */
  | "ambiguous";

/** A placement found. */
export interface Placement {
  /** RAS mm to RAS mm, applied after the moving image's present placement. */
  move: Mat4;
  /** How much one image's brightness says of the other's there, 0 (nothing) to 1 (everything). */
  after: number;
  /** The share of the points that fall in both images. */
  overlap: number;
  /** How far apart (mm, root mean square over the moving image) the two last searches ended (with a third and fourth, the farther of those). */
  repeat: number;
  /** What the move does: how far it takes the image's middle (mm), how much it turns it (degrees), and its size after as a multiple. */
  shifted: number;
  turned: number;
  scale: number;
  /** Whether its size (or shear) was let change. */
  resized: boolean;
}

/** The placement found to apply first, and the search's findings. */
export interface AlignResult extends Placement {
  ok: boolean;
  failure?: AlignFailure;
  /** The match (as `after`) at the start. */
  before: number;
  /** The best placement elsewhere's match, as a share of this one's (0: none was found). */
  rival: number;
  /** The voxels (mm) the last searches were made at. */
  spacing: number;
  /** Where size may change and that puts the image clearly elsewhere: the other placement (with its size changed, or without). */
  other?: Placement;
  /** How far apart (mm, root mean square over the box the moving image fills) the two are. */
  apart?: number;
  /** The match of each away from the images' outlines (`inside`); absent when too little of the images is. */
  within?: { applied: number; other: number };
}

const BINS = 32;

/** A volume's values as positions in the histogram (0 to BINS - 1), its darkest and brightest half per cent cut off. */
interface Binned {
  data: Float32Array;
  size: [number, number, number];
  placed: Mat4;
}

/** The values below which `low` and `high` of a volume's (finite) values lie, from at most about 200,000 of them. */
function percentiles(data: ArrayLike<number>, low: number, high: number): [number, number] {
  const step = Math.max(1, Math.floor(data.length / 200_000));
  const some: number[] = [];
  for (let i = 0; i < data.length; i += step) if (Number.isFinite(data[i])) some.push(data[i]);
  if (some.length === 0) return [0, 0];
  const sorted = Float64Array.from(some).sort();
  const at = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
  // A volume mostly of one value (a small sample in an empty field): the range of the rest.
  const lo = at(low);
  const hi = at(high);
  return hi > lo ? [lo, hi] : [sorted[0], sorted[sorted.length - 1]];
}

function binned(v: AlignVolume): Binned | undefined {
  const [lo, hi] = percentiles(v.data, 0.005, 0.995);
  if (!(hi > lo)) return undefined;
  const data = new Float32Array(v.data.length);
  const scale = (BINS - 1) / (hi - lo);
  for (let i = 0; i < data.length; ++i) {
    const b = (v.data[i] - lo) * scale;
    data[i] = b > 0 ? (b < BINS - 1 ? b : BINS - 1) : 0;
  }
  return { data, size: v.size, placed: v.placed };
}

/** The length (mm) of a step of one voxel along each axis. */
function spacings(m: Mat4): Vec3 {
  return [0, 1, 2].map((c) => Math.hypot(m[c], m[4 + c], m[8 + c])) as Vec3;
}

/** The means of boxes of voxels, as near `spacing` across as whole voxels come. */
function coarsened(v: Binned, spacing: number): Binned {
  const f = spacings(v.placed).map((s, k) => Math.max(1, Math.min(v.size[k], Math.round(spacing / s))));
  return f.every((x) => x === 1) ? v : boxed(v, f);
}

/** The means of boxes of `f` voxels along x, y and z. */
function boxed(v: AlignVolume, f: number[]): Binned {
  const size = v.size.map((n, k) => Math.ceil(n / f[k])) as [number, number, number];
  const sum = new Float32Array(size[0] * size[1] * size[2]);
  const count = new Uint32Array(sum.length);
  const [nx, ny, nz] = v.size;
  const column = Uint32Array.from({ length: nx }, (_, x) => Math.floor(x / f[0]));
  for (let z = 0, i = 0; z < nz; ++z) {
    const oz = Math.floor(z / f[2]) * size[0] * size[1];
    for (let y = 0; y < ny; ++y) {
      const row = oz + Math.floor(y / f[1]) * size[0];
      for (let x = 0; x < nx; ++x, ++i) {
        const o = row + column[x];
        sum[o] += v.data[i];
        ++count[o];
      }
    }
  }
  for (let i = 0; i < sum.length; ++i) sum[i] /= count[i];
  // The first box's centre is (f - 1) / 2 voxels in.
  const grid = Float64Array.from([f[0], 0, 0, (f[0] - 1) / 2, 0, f[1], 0, (f[1] - 1) / 2, 0, 0, f[2], (f[2] - 1) / 2, 0, 0, 0, 1]);
  return { data: sum, size, placed: multiply4(v.placed, grid) };
}

/** Of an image's levels (finest first), the finest of at most `most` voxels; else the coarsest. */
export function pickLevel(levels: { size: number[] }[], most: number): number {
  const i = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= most);
  return i === -1 ? levels.length - 1 : i;
}

/** A volume of more than `most` voxels, its voxels averaged in cubes of whole ones until it has no more (an image without coarser levels). */
export function atMost(v: AlignVolume, most: number): AlignVolume {
  let f = 1;
  const voxels = () => v.size.reduce((n, s) => n * Math.ceil(s / f), 1);
  while (voxels() > most) ++f;
  return f === 1 ? v : boxed(v, v.size.map((n) => Math.min(n, f)));
}

/** The background's value: what most of the image's outermost voxels are. */
function background(v: Binned): number {
  const [nx, ny, nz] = v.size;
  const edge: number[] = [];
  for (let z = 0; z < nz; ++z)
    for (let y = 0; y < ny; ++y)
      for (let x = 0; x < nx; ++x) {
        if (x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === nz - 1) edge.push(v.data[x + nx * (y + ny * z)]);
      }
  edge.sort((a, b) => a - b);
  return edge[edge.length >> 1];
}

/** How far from the background's value (in bins) a voxel is of the image itself. */
const APART_FROM_BACKGROUND = 0.1 * BINS;

/** The box of voxels (lower, upper, in voxel indices) that are not background: brighter or darker than the edge of the image is. */
function occupied(v: Binned): { lo: Vec3; hi: Vec3 } {
  const [nx, ny, nz] = v.size;
  const empty = background(v);
  const lo: Vec3 = [nx, ny, nz];
  const hi: Vec3 = [-1, -1, -1];
  for (let z = 0, i = 0; z < nz; ++z)
    for (let y = 0; y < ny; ++y)
      for (let x = 0; x < nx; ++x, ++i) {
        if (Math.abs(v.data[i] - empty) < APART_FROM_BACKGROUND) continue;
        lo[0] = Math.min(lo[0], x);
        lo[1] = Math.min(lo[1], y);
        lo[2] = Math.min(lo[2], z);
        hi[0] = Math.max(hi[0], x);
        hi[1] = Math.max(hi[1], y);
        hi[2] = Math.max(hi[2], z);
      }
  if (hi[0] < 0) return { lo: [0, 0, 0], hi: [nx - 1, ny - 1, nz - 1] };
  // And a margin, so its outline counts.
  return {
    lo: lo.map((x, k) => Math.max(0, x - 1 - 0.08 * (hi[k] - x))) as Vec3,
    hi: hi.map((x, k) => Math.min(v.size[k] - 1, x + 1 + 0.08 * (x - lo[k]))) as Vec3,
  };
}

/** Numbers in 0 to 1, the same ones for the same seed (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A volume's value between voxels (trilinear), at a place inside it. */
function between(v: Binned, x: number, y: number, z: number): number {
  const [nx, ny, nz] = v.size;
  const i = Math.min(Math.max(0, nx - 2), Math.floor(x));
  const j = Math.min(Math.max(0, ny - 2), Math.floor(y));
  const k = Math.min(Math.max(0, nz - 2), Math.floor(z));
  const at = (a: number, b: number, c: number) => v.data[Math.min(nx - 1, i + a) + nx * (Math.min(ny - 1, j + b) + ny * Math.min(nz - 1, k + c))];
  const u = x - i;
  const w = y - j;
  const t = z - k;
  const plane = (c: number) => (1 - w) * ((1 - u) * at(0, 0, c) + u * at(1, 0, c)) + w * ((1 - u) * at(0, 1, c) + u * at(1, 1, c));
  return (1 - t) * plane(0) + t * plane(1);
}

/** Points in the image sampled, and the image they are looked up in, at one voxel size. */
interface Stage {
  spacing: number;
  /** The points, RAS mm, and their value's lower bin and how far it is on to the next. */
  points: Float64Array;
  bin: Uint8Array;
  part: Float32Array;
  /** The image they were taken in, at this voxel size. */
  own: Binned;
  other: Binned;
  toOther: Mat4;
  joint: Float64Array;
}

function makeStage(sampled: Binned, other: Binned, spacing: number, count: number, seed: number): Stage {
  const s = coarsened(sampled, spacing);
  const o = coarsened(other, spacing);
  const { lo, hi } = occupied(s);
  // One point at random in each cell of a grid over the box: spread evenly, and never on a grid of voxels
  // (whose spacing would favour placements that line the two images' voxels up).
  const edge = [0, 1, 2].map((k) => Math.max(1e-6, hi[k] - lo[k]));
  const each = Math.cbrt(count / (edge[0] * edge[1] * edge[2]));
  const n = edge.map((e) => Math.max(1, Math.round(e * each)));
  const total = n[0] * n[1] * n[2];
  const points = new Float64Array(3 * total);
  const bin = new Uint8Array(total);
  const part = new Float32Array(total);
  const next = random(seed);
  let i = 0;
  for (let z = 0; z < n[2]; ++z)
    for (let y = 0; y < n[1]; ++y)
      for (let x = 0; x < n[0]; ++x, ++i) {
        const p: Vec3 = [lo[0] + ((x + next()) / n[0]) * edge[0], lo[1] + ((y + next()) / n[1]) * edge[1], lo[2] + ((z + next()) / n[2]) * edge[2]];
        points.set(apply4(s.placed, p), 3 * i);
        const v = between(s, ...p);
        bin[i] = Math.min(BINS - 2, Math.floor(v));
        part[i] = v - bin[i];
      }
  return { spacing, points, bin, part, own: s, other: o, toOther: invert4(o.placed), joint: new Float64Array(BINS * BINS) };
}

/** Below this share of the points in both images a placement counts for less, to nothing at none. */
const ENOUGH = 0.3;

/**
 * How well a placement matches: the share of the two images' information
 * (entropy) that they have in common, 0 to 1, over the points in both.
 */
function match(stage: Stage, toOther: Mat4): { score: number; overlap: number } {
  const { points, bin, part, joint, other } = stage;
  const { data } = other;
  const [nx, ny, nz] = other.size;
  const nxy = nx * ny;
  const a = multiply4(stage.toOther, toOther);
  const [a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11] = a;
  joint.fill(0);
  const n = bin.length;
  let inside = 0;
  for (let i = 0, p = 0; i < n; ++i, p += 3) {
    const px = points[p];
    const py = points[p + 1];
    const pz = points[p + 2];
    const x = a0 * px + a1 * py + a2 * pz + a3;
    const y = a4 * px + a5 * py + a6 * pz + a7;
    const z = a8 * px + a9 * py + a10 * pz + a11;
    // Half a voxel beyond the outermost centres is still the image.
    if (!(x > -0.5 && y > -0.5 && z > -0.5 && x < nx - 0.5 && y < ny - 0.5 && z < nz - 0.5)) continue;
    const cx = x < 0 ? 0 : x > nx - 1 ? nx - 1 : x;
    const cy = y < 0 ? 0 : y > ny - 1 ? ny - 1 : y;
    const cz = z < 0 ? 0 : z > nz - 1 ? nz - 1 : z;
    const ix = cx | 0;
    const iy = cy | 0;
    const iz = cz | 0;
    const fx = cx - ix;
    const fy = cy - iy;
    const fz = cz - iz;
    const o = ix + nx * iy + nxy * iz;
    const sx = fx > 0 ? 1 : 0;
    const sy = fy > 0 ? nx : 0;
    const sz = fz > 0 ? nxy : 0;
    const v00 = data[o] + fx * (data[o + sx] - data[o]);
    const v10 = data[o + sy] + fx * (data[o + sy + sx] - data[o + sy]);
    const v01 = data[o + sz] + fx * (data[o + sz + sx] - data[o + sz]);
    const v11 = data[o + sz + sy] + fx * (data[o + sz + sy + sx] - data[o + sz + sy]);
    const v0 = v00 + fy * (v10 - v00);
    const v = v0 + fz * (v01 + fy * (v11 - v01) - v0);
    const b = v >= BINS - 1 ? BINS - 2 : v | 0;
    const t = v - b;
    const s = part[i];
    const j = bin[i] * BINS + b;
    joint[j] += (1 - s) * (1 - t);
    joint[j + 1] += (1 - s) * t;
    joint[j + BINS] += s * (1 - t);
    joint[j + BINS + 1] += s * t;
    ++inside;
  }
  if (inside === 0) return { score: 0, overlap: 0 };
  let hab = 0;
  let ha = 0;
  let hb = 0;
  const log = (c: number) => (c > 0 ? c * Math.log(c) : 0);
  const columns = new Float64Array(BINS);
  for (let r = 0; r < BINS; ++r) {
    let row = 0;
    for (let c = 0; c < BINS; ++c) {
      const v = joint[r * BINS + c];
      if (v === 0) continue;
      row += v;
      columns[c] += v;
      hab -= log(v);
    }
    ha -= log(row);
  }
  for (let c = 0; c < BINS; ++c) hb -= log(columns[c]);
  // Entropies of counts: H = log n + (sum of -c log c) / n.
  const ln = Math.log(inside);
  hab = ln + hab / inside;
  ha = ln + ha / inside;
  hb = ln + hb / inside;
  const overlap = inside / n;
  return { score: ha + hb > 1e-9 ? Math.max(0, (2 * (ha + hb - hab)) / (ha + hb)) : 0, overlap };
}

/** The share of the voxels within `reach` mm (each way, along the axes) of each voxel that are not background. */
function surrounded(v: Binned, reach: number): Float32Array {
  const empty = background(v);
  let from = Float32Array.from(v.data, (x) => (Math.abs(x - empty) < APART_FROM_BACKGROUND ? 0 : 1));
  const s = spacings(v.placed);
  let stride = 1;
  for (let k = 0; k < 3; ++k) {
    const n = v.size[k];
    const h = Math.max(1, Math.round(reach / s[k]));
    const to = new Float32Array(from.length);
    for (let i = 0; i < from.length; ++i) {
      if (Math.floor(i / stride) % n !== 0) continue;
      let sum = 0;
      for (let t = 0; t < Math.min(h, n); ++t) sum += from[i + t * stride];
      for (let t = 0; t < n; ++t) {
        if (t + h < n) sum += from[i + (t + h) * stride];
        if (t > h) sum -= from[i + (t - h - 1) * stride];
        to[i + t * stride] = sum / (2 * h + 1);
      }
    }
    from = to;
    stride *= n;
  }
  return from;
}

/** Fewer points than this inside both images say nothing. */
const FEWEST = 500;

/**
 * How well each placement (sampled to other, RAS mm) matches away from the images' outlines: over the same points for
 * all, those that lie at least about `reach` mm inside both images at every one.  An outline is a strong match
 * whether or not the two images end at the same tissue; what lies inside tells a size that is right from one that
 * only makes the outlines meet.  Undefined with too few such points.
 */
function inside(stage: Stage, moves: Mat4[], reach: number): number[] | undefined {
  const at = (share: Float32Array, [nx, ny, nz]: number[], p: Vec3) => {
    const [x, y, z] = p.map(Math.round);
    return x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz ? 0 : share[x + nx * (y + ny * z)];
  };
  const { own, other, points } = stage;
  const ownShare = surrounded(own, reach);
  const otherShare = surrounded(other, reach);
  const toOwn = invert4(own.placed);
  const toOther = moves.map((m) => multiply4(stage.toOther, m));
  const keep: number[] = [];
  for (let i = 0; i < stage.bin.length; ++i) {
    const p: Vec3 = [points[3 * i], points[3 * i + 1], points[3 * i + 2]];
    // (Not all: a dark hollow in a bright image reads as background.)
    if (at(ownShare, own.size, apply4(toOwn, p)) >= 0.8 && toOther.every((m) => at(otherShare, other.size, apply4(m, p)) >= 0.8)) keep.push(i);
  }
  if (keep.length < FEWEST) return undefined;
  const some: Stage = {
    ...stage,
    points: Float64Array.from({ length: 3 * keep.length }, (_, j) => points[3 * keep[Math.floor(j / 3)] + (j % 3)]),
    bin: Uint8Array.from(keep, (i) => stage.bin[i]),
    part: Float32Array.from(keep, (i) => stage.part[i]),
  };
  return moves.map((m) => match(some, m).score);
}

// ------------------------------------------------------------- parameters

/** What each model may change: how many of [tx ty tz, rx ry rz, one scale | sx sy sz, shears xy xz yz] are free. */
const FREE: Record<AlignModel, number> = { rigid: 6, similarity: 7, affine: 12 };

/** All parameters are lengths (mm): a turn or a scale by how far it moves a point `radius` from the centre, so a step of one is alike. */
interface Frame {
  centre: Vec3;
  radius: number;
  model: AlignModel;
}

/** The move for parameters `p`, on top of a `turn` (3 × 3, row-major) about the frame's centre. */
function moveOf(p: ArrayLike<number>, turn: number[], f: Frame): Mat4 {
  const r = f.radius;
  const v: Vec3 = [p[3] / r, p[4] / r, p[5] / r];
  const angle = Math.hypot(...v);
  const c = Math.cos(angle);
  const s = angle > 1e-12 ? Math.sin(angle) / angle : 1;
  const k = angle > 1e-12 ? (1 - c) / (angle * angle) : 0.5;
  const [x, y, z] = v;
  const rot = [c + x * x * k, x * y * k - z * s, x * z * k + y * s, y * x * k + z * s, c + y * y * k, y * z * k - x * s, z * x * k - y * s, z * y * k + x * s, c + z * z * k];
  const e = (i: number) => Math.exp((p[i] ?? 0) / r);
  const [sx, sy, sz] = f.model === "affine" ? [e(6), e(7), e(8)] : f.model === "similarity" ? [e(6), e(6), e(6)] : [1, 1, 1];
  const [a, b, d] = f.model === "affine" ? [(p[9] ?? 0) / r, (p[10] ?? 0) / r, (p[11] ?? 0) / r] : [0, 0, 0];
  const shape = [sx, a * sx, b * sx, 0, sy, d * sy, 0, 0, sz];
  const linear = mul(mul(rot, turn), shape);
  const out = identity4();
  for (let i = 0; i < 3; ++i) {
    for (let j = 0; j < 3; ++j) out[4 * i + j] = linear[3 * i + j];
    out[4 * i + 3] = f.centre[i] + p[i] - (linear[3 * i] * f.centre[0] + linear[3 * i + 1] * f.centre[1] + linear[3 * i + 2] * f.centre[2]);
  }
  return out;
}

function mul(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; ++r) for (let c = 0; c < 3; ++c) for (let k = 0; k < 3; ++k) out[3 * r + c] += a[3 * r + k] * b[3 * k + c];
  return out;
}

/** The turn by `v` (its length the angle, radians; its direction the axis), 3 × 3. */
function turnBy(v: Vec3): number[] {
  const m = moveOf([0, 0, 0, ...v], [1, 0, 0, 0, 1, 0, 0, 0, 1], { centre: [0, 0, 0], radius: 1, model: "rigid" });
  return [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
}

/** The 24 turns by right angles. */
function rightAngles(): number[][] {
  const out: number[][] = [];
  for (const p of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    for (let s = 0; s < 8; ++s) {
      const m = new Array<number>(9).fill(0);
      p.forEach((c, r) => (m[3 * r + c] = (s >> r) & 1 ? -1 : 1));
      const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
      if (det > 0) out.push(m);
    }
  }
  return out;
}

// -------------------------------------------------------------- searching

type Score = (p: Float64Array) => number;

/** The best of `f` along `d` from `p` (score `at`): brackets it in growing steps, then closes in to `tolerance` mm.  Moves `p`. */
function* along(f: Score, p: Float64Array, d: Float64Array, at: number, step: number, tolerance: number): Generator<void, number> {
  const q = new Float64Array(p.length);
  const value = (t: number) => {
    for (let i = 0; i < p.length; ++i) q[i] = p[i] + t * d[i];
    return f(q);
  };
  let a = 0;
  let b = 0;
  let fb = at;
  let c = step;
  let fc = value(c);
  yield;
  if (fc <= fb) {
    a = c;
    c = -step;
    fc = value(c);
    yield;
  }
  let grow = 1.6;
  while (fc > fb && Math.abs(c) < 60 * step) {
    a = b;
    b = c;
    fb = fc;
    c = b + (b - a) * grow;
    grow = 1.8;
    fc = value(c);
    yield;
  }
  // The best lies between a and c, with b inside: golden sections with parabolas (Brent).
  let lo = Math.min(a, c);
  let hi = Math.max(a, c);
  let x = b;
  let fx = fb;
  let w = x;
  let fw = fx;
  let v = x;
  let fv = fx;
  let e = 0;
  let u = 0;
  let dStep = 0;
  for (let i = 0; i < 40; ++i) {
    const mid = (lo + hi) / 2;
    if (Math.abs(x - mid) <= 2 * tolerance - (hi - lo) / 2) break;
    let golden = true;
    if (Math.abs(e) > tolerance) {
      const r = (x - w) * (fv - fx);
      let s = (x - v) * (fw - fx);
      let t = (x - v) * s - (x - w) * r;
      s = 2 * (s - r);
      if (s > 0) t = -t;
      s = Math.abs(s);
      const last = e;
      e = dStep;
      if (Math.abs(t) < Math.abs(0.5 * s * last) && t > s * (lo - x) && t < s * (hi - x)) {
        dStep = t / s;
        u = x + dStep;
        if (u - lo < 2 * tolerance || hi - u < 2 * tolerance) dStep = mid > x ? tolerance : -tolerance;
        golden = false;
      }
    }
    if (golden) {
      e = x >= mid ? lo - x : hi - x;
      dStep = 0.381966 * e;
    }
    u = x + (Math.abs(dStep) >= tolerance ? dStep : dStep > 0 ? tolerance : -tolerance);
    const fu = value(u);
    yield;
    if (fu >= fx) {
      if (u >= x) lo = x;
      else hi = x;
      [v, fv, w, fw, x, fx] = [w, fw, x, fx, u, fu];
    } else {
      if (u < x) lo = u;
      else hi = u;
      if (fu >= fw || w === x) [v, fv, w, fw] = [w, fw, u, fu];
      else if (fu >= fv || v === x || v === w) [v, fv] = [u, fu];
    }
  }
  for (let i = 0; i < p.length; ++i) p[i] += x * d[i];
  return fx;
}

/** The nearest peak of `f` to `p`, over its first `free` parameters (Powell's method); moves `p`, returns its score. */
function* climb(f: Score, p: Float64Array, free: number, step: number, tolerance: number, rounds: number): Generator<void, number> {
  const directions = Array.from({ length: free }, (_, k) => {
    const d = new Float64Array(p.length);
    d[k] = 1;
    return d;
  });
  let at = f(p);
  for (let round = 0; round < rounds; ++round) {
    const began = p.slice();
    const was = at;
    let largest = 0;
    let which = 0;
    for (let k = 0; k < free; ++k) {
      const before = at;
      at = yield* along(f, p, directions[k], at, step, tolerance);
      if (at - before > largest) {
        largest = at - before;
        which = k;
      }
    }
    const moved = new Float64Array(p.length);
    let length = 0;
    for (let i = 0; i < p.length; ++i) length = Math.hypot(length, (moved[i] = p[i] - began[i]));
    if (length < tolerance * 2 || at - was < 1e-7) break;
    // The way the whole round went, in place of the direction that gave most (Powell; as in Numerical Recipes).
    const beyond = p.map((v, i) => v + moved[i]);
    const fe = f(beyond);
    if (fe > was) {
      for (let i = 0; i < moved.length; ++i) moved[i] /= length;
      at = yield* along(f, p, moved, at, Math.min(step, length), tolerance);
      directions[which] = directions[free - 1];
      directions[free - 1] = moved;
    }
    step = Math.max(tolerance * 4, step / 2);
  }
  return at;
}

/** The root mean square distance (mm) two moves put the points of a box apart. */
export function apart(a: Mat4, b: Mat4, box: Vec3[]): number {
  let sum = 0;
  for (const p of box) {
    const q = apply4(a, p);
    const r = apply4(b, p);
    sum += (q[0] - r[0]) ** 2 + (q[1] - r[1]) ** 2 + (q[2] - r[2]) ** 2;
  }
  return Math.sqrt(sum / box.length);
}

/** A placement being refined: its parameters on top of a turn. */
interface Candidate {
  p: Float64Array;
  turn: number[];
  score: number;
}

/**
 * A placement elsewhere that matches this nearly as well (as a share of the best's score) leaves the choice between
 * them open.  Measured on brains of different contrasts (T1, FA, MD): right answers had rivals up to 0.71, wrong ones
 * from 0.86.
 */
const RIVAL = 0.8;

/**
 * A changed size is applied first only when the images match this many times better with it away from their outlines
 * (`inside`).  Measured on pairs of brains (T1, FA, MD, a T1 with its contrast inverted; whole, or with the outer 8 to
 * 14 mm taken off one) whose true placement was known: at least 1.18 times where the placement with its size changed
 * was the nearer to it, at most 0.9 times where the one without was.
 */
const INSIDE_GAIN = 1.1;

/** How much of the images' information must be shared for a placement to be accepted at all. */
const RELATED = 0.02;

/** The move that best aligns `moving` to `fixed`, and whether to trust it. */
export async function align(fixed: AlignVolume, moving: AlignVolume, options: AlignOptions): Promise<AlignResult> {
  const { model } = options;
  let last = performance.now();
  const rest = async () => {
    if (performance.now() - last < 40) return;
    await options.pause?.();
    last = performance.now();
  };
  /** Runs a search, letting a cancel in now and then. */
  const run = async <T>(steps: Generator<void, T>): Promise<T> => {
    for (;;) {
      for (let i = 0; i < 4; ++i) {
        const s = steps.next();
        if (s.done) return s.value;
      }
      await rest();
    }
  };
  const f = binned(fixed);
  const m = binned(moving);
  const failed = (failure: AlignFailure): AlignResult => ({ ok: false, failure, move: identity4(), before: 0, after: 0, overlap: 0, repeat: 0, rival: 0, spacing: 0, shifted: 0, turned: 0, scale: 1, resized: false });
  if (f === undefined || m === undefined) return failed("blank");

  // The box of each image that is not background (in RAS mm), found on a coarse copy.
  const extent = (v: Binned) => {
    const mean = Math.cbrt(v.size.reduce((s, n, k) => s * n * spacings(v.placed)[k], 1));
    const c = coarsened(v, mean / 48);
    const { lo, hi } = occupied(c);
    const corners: Vec3[] = [];
    for (let i = 0; i < 8; ++i) corners.push(apply4(c.placed, [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]));
    const s = spacings(c.placed);
    const across = Math.cbrt([0, 1, 2].reduce((a, k) => a * Math.max(s[k], (hi[k] - lo[k]) * s[k]), 1));
    // The box's points that stand for all of it: a move's mean square distance over them is that over the whole box.
    const middle = lo.map((x, k) => (x + hi[k]) / 2);
    const spread = [...Array(8).keys()].map((i) => apply4(c.placed, middle.map((x, k) => x + (((i >> k) & 1 ? 1 : -1) * (hi[k] - lo[k])) / (2 * Math.sqrt(3))) as Vec3));
    return { corners, spread, centre: apply4(c.placed, lo.map((x, k) => (x + hi[k]) / 2)), across };
  };
  const ef = extent(f);
  const em = extent(m);
  // Points are taken in the smaller image, so a close-up is matched as a whole within the image it lies in.
  const inMoving = em.across < ef.across;
  const across = Math.min(em.across, ef.across);
  const mean = (v: Binned) => Math.cbrt(spacings(v.placed).reduce((a, b) => a * b, 1));
  const finest = Math.max(mean(f), mean(m), across / 256);
  const spacing: number[] = [];
  for (let s = finest; ; s *= 2) {
    spacing.unshift(s);
    if (s * 1.5 > across / 24) break;
  }
  const stages = spacing.length;
  // (Between two people's heads the right place matches only half a per cent better than places 5 mm from it: with a
  // third of these points it is lost in the noise.)
  const points = (i: number) => (i === 0 ? 2500 : i === 1 ? 12000 : 150000);
  const stageAt = (i: number, seed: number) => makeStage(inMoving ? m : f, inMoving ? f : m, spacing[i], points(i), seed);
  const frame: Frame = { centre: em.centre, radius: Math.max(across / 2, 1e-9), model };
  const placed = (stage: Stage, move: Mat4) => match(stage, inMoving ? move : invert4(move));
  const scorer =
    (stage: Stage, turn: number[]): Score =>
    (p) => {
      const { score, overlap } = placed(stage, moveOf(p, turn, frame));
      return overlap >= ENOUGH ? score : (score * overlap) / ENOUGH;
    };
  const moveFor = (c: Candidate) => moveOf(c.p, c.turn, frame);

  // ---- every turn of a coarse grid, slid to where it fits
  const first = stageAt(0, 1);
  const between0: Vec3 = [0, 1, 2].map((k) => ef.centre[k] - em.centre[k]) as Vec3;
  // Slid from where it is, and from where the two images' middles meet.
  const starts: Vec3[] = !options.near && Math.hypot(...between0) > spacing[0] ? [[0, 0, 0], between0] : [[0, 0, 0]];
  // Where sizes may change and the two images' differ clearly (not a close-up's), also at the other's size.
  const ratio = Math.log(ef.across / em.across);
  const sizes = model !== "rigid" && !options.near && Math.abs(ratio) > 0.1 && Math.abs(ratio) < 0.8 ? [0, ratio * frame.radius] : [0];
  const grid = (angles: number[], most: number) =>
    angles.flatMap((x) => angles.flatMap((y) => angles.map((z) => [x, y, z] as Vec3))).filter((v) => Math.hypot(...v) < most).map(turnBy);
  const turns = options.near ? grid([-0.2, 0, 0.2], 0.3) : rightAngles().flatMap((r) => grid([-0.35, 0, 0.35], 0.55).map((v) => mul(v, r)));
  let found: Candidate[] = [];
  let done = 0;
  for (const turn of turns) {
    const score = scorer(first, turn);
    for (const size of sizes) {
      for (const s of starts) {
        const p = new Float64Array(12);
        p.set(s);
        p.fill(size, 6, 9);
        found.push({ p, turn, score: await run(climb(score, p, 3, 2 * spacing[0], 0.3 * spacing[0], 2)) });
      }
    }
    options.progress?.((0.5 * ++done) / turns.length);
  }
  const here = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  found.sort((a, b) => b.score - a.score);
  const distinct = (list: Candidate[], far: number) => {
    const kept: Candidate[] = [];
    for (const c of list) if (kept.every((k) => apart(moveFor(k), moveFor(c), em.corners) > far)) kept.push(c);
    return kept;
  };
  // The best dozen, and always the placement it has now.
  found = [...distinct(found, 2 * spacing[0]).slice(0, 12), { p: new Float64Array(12), turn: here, score: 0 }];
  for (const [i, c] of found.entries()) {
    c.score = await run(climb(scorer(first, c.turn), c.p, 6, spacing[0], 0.1 * spacing[0], 4));
    options.progress?.(0.5 + (0.1 * (i + 1)) / found.length);
  }
  found.sort((a, b) => b.score - a.score);
  found = distinct(found, 1.5 * spacing[0]);

  // ---- the best few, finer and finer
  /** The score of the best placement elsewhere, as a share of the best's. */
  let rival = 0;
  found = found.slice(0, 6);
  const from = Math.min(1, stages - 1);
  /** The same place, turned and shifted only: refined beside the one whose size may change. */
  let unsized: Candidate | undefined;
  for (let i = from; i < stages; ++i) {
    const stage = stageAt(i, 1 + i);
    const last = i === stages - 1;
    const finer = (c: Candidate, free: number) => run(climb(scorer(stage, c.turn), c.p, free, spacing[i], (last ? 0.02 : 0.1) * spacing[i], last ? 6 : 4));
    const refine = async (free: number) => {
      for (const c of found) c.score = await finer(c, free);
      found.sort((a, b) => b.score - a.score);
    };
    if (i === from) {
      // Turned and shifted only (sizes free, a wrong placement can be stretched to match), and the best compared with the
      // best that lies elsewhere.
      await refine(FREE.rigid);
      const best = moveFor(found[0]);
      const elsewhere = found.find((c) => apart(moveFor(c), best, em.corners) > 0.08 * across);
      if (elsewhere !== undefined && found[0].score > 0) rival = elsewhere.score / found[0].score;
      found = [found[0]];
      if (model !== "rigid") {
        // (A size it started at is not one it may keep.)
        unsized = { ...found[0], p: found[0].p.slice().fill(0, 6) };
        if (found[0].p[6] !== 0) unsized.score = await finer(unsized, FREE.rigid);
      }
    } else if (unsized !== undefined) {
      unsized.score = await finer(unsized, FREE.rigid);
    }
    if (model !== "rigid" || i !== from) await refine(FREE[model]);
    options.progress?.(0.6 + (0.25 * i) / Math.max(1, stages - 1));
  }
  const best = found[0];

  // ---- once more, from elsewhere and with other points
  /** Farther apart than this, two placements are not one found twice. */
  const same = 2 * finest + 0.005 * across;
  const check = stageAt(stages - 1, 1000);
  const settled = async (c: Candidate, free: number): Promise<Placement> => {
    const move = moveFor(c);
    /** How far from it a search begun elsewhere ends. */
    const again = async (seed: number): Promise<number> => {
      const other: Candidate = { p: c.p.slice(), turn: c.turn, score: 0 };
      const away = random(seed);
      for (let k = 0; k < free; ++k) other.p[k] += (away() < 0.5 ? -1 : 1) * (k < 6 ? 0.04 : 0.01) * across;
      for (let i = Math.max(0, stages - 3); i < stages; ++i) {
        // (Its turn and place first, as in the first search.)
        await run(climb(scorer(stageAt(i, seed + 24 + i), other.turn), other.p, i < stages - 2 ? 6 : free, spacing[i], (i === stages - 1 ? 0.02 : 0.1) * spacing[i], 5));
      }
      return apart(move, moveFor(other), em.corners);
    };
    let repeat = await again(77);
    if (repeat > same) {
      // One may have stopped on its way: two more, and both must end at this place.
      const two = Math.max(await again(277), await again(477));
      if (two <= same) repeat = two;
    }
    const { score, overlap } = placed(check, move);
    return { move, ...change(move, em.centre), after: score, overlap, repeat, resized: free > FREE.rigid };
  };
  let applied = await settled(best, FREE[model]);
  options.progress?.(0.92);
  let more: Pick<AlignResult, "other" | "apart" | "within"> = {};
  // (Where two searches with the size free part, the place is not to be trusted with or without it: refused below.)
  if (unsized !== undefined && applied.repeat <= same && apart(moveFor(unsized), applied.move, em.corners) > same) {
    const plain = await settled(unsized, FREE.rigid);
    const at = makeStage(inMoving ? m : f, inMoving ? f : m, spacing[Math.max(0, stages - 2)], 60000, 1001);
    const [without, sized] = inside(at, [plain, applied].map((c) => (inMoving ? c.move : invert4(c.move))), 0.1 * across) ?? [];
    const sizeFirst = without !== undefined && sized > INSIDE_GAIN * without;
    if (!sizeFirst || plain.repeat <= same) {
      more = { other: sizeFirst ? plain : applied, apart: apart(plain.move, applied.move, em.spread) };
      if (without !== undefined) more.within = sizeFirst ? { applied: sized, other: without } : { applied: without, other: sized };
    }
    if (!sizeFirst) applied = plain;
  }
  options.progress?.(1);
  const result: AlignResult = { ok: true, ...applied, ...more, before: placed(check, identity4()).score, rival, spacing: finest };
  const fail = (failure: AlignFailure): AlignResult => ({ ...result, ok: false, failure });
  if (applied.overlap < ENOUGH) return fail("little-overlap");
  if (applied.after < RELATED) return fail("unrelated");
  if (applied.repeat > same) return fail("unsteady");
  if (rival > RIVAL) return fail("ambiguous");
  if (applied.after <= result.before && apart(applied.move, identity4(), em.corners) > finest) return fail("no-better");
  return result;
}

/** A move in words' numbers: how far it takes `centre` (mm), how much it turns (degrees) and how much larger it makes things. */
export function change(move: Mat4, centre: Vec3): { shifted: number; turned: number; scale: number } {
  const to = apply4(move, centre);
  const l = [move[0], move[1], move[2], move[4], move[5], move[6], move[8], move[9], move[10]];
  const det = l[0] * (l[4] * l[8] - l[5] * l[7]) - l[1] * (l[3] * l[8] - l[5] * l[6]) + l[2] * (l[3] * l[7] - l[4] * l[6]);
  const scale = Math.cbrt(det);
  // The turn in it: the rotation nearest its linear part (Newton's iteration for the polar decomposition).
  let q = l.map((v) => v / scale);
  for (let i = 0; i < 30; ++i) {
    const inverse = invert4(Float64Array.from([q[0], q[1], q[2], 0, q[3], q[4], q[5], 0, q[6], q[7], q[8], 0, 0, 0, 0, 1]));
    q = q.map((v, k) => (v + inverse[4 * (k % 3) + Math.floor(k / 3)]) / 2);
  }
  const turned = (Math.acos(Math.max(-1, Math.min(1, (q[0] + q[4] + q[8] - 1) / 2))) * 180) / Math.PI;
  return { shifted: Math.hypot(to[0] - centre[0], to[1] - centre[1], to[2] - centre[2]), turned, scale };
}
