/**
 * Mask the organ: one 3-D mask of a whole organ from a 2-D promptable model
 * (MobileSAM), with nothing drawn in the usual case.  Everything here is
 * pure (it runs in ./organ_worker.ts); the model runs in ./sam_worker.ts and
 * ./organ_model.ts takes the two through a run.
 *
 * The model's encoder reads a section (slow) and its decoder turns a prompt
 * into a mask (fast), so each section is encoded once and prompted again
 * and again:
 *
 * 1. **Contrast**: black at the medium's median value, white at the
 *    tissue's 95th percentile.
 * 2. **Rough start** (no model): voxels brighter than about a third of the
 *    way from medium to tissue, the largest pieces, inside 0.93 of the
 *    scan's half width.  It only says where to look.
 * 3. **Sections**: `SECTIONS` in each of the three directions, within the
 *    rough start's bounds, encoded once.
 * 4. **A pass**: every section cuts the current 3-D mask, and is prompted
 *    with the box round the cut, a click at its deepest point and (from the
 *    second pass) the cut's own scores.  The scores go back into the volume,
 *    linear between sections, one volume a direction; their mean, lightly
 *    smoothed, is the next 3-D mask.  A section that goes wrong is outvoted
 *    by the other two directions and prompted correctly in the next pass.
 * 5. **Keep tissue**: cutting tissue is worse than keeping some background,
 *    so the last mask is loosened: a lower score cut, bright tissue joined to
 *    it or close by added, and a margin.  Where the image is exactly 0 all
 *    round the organ (its background was taken away before, as in a
 *    skull-stripped brain), every value close by is tissue, however dim.
 *
 * A **mark** corrects it: the object the user points at in one section is
 * outlined there, followed in 3-D by the same means in sections of its own,
 * and added to the mask or taken from it.  Nothing else changes.
 *
 * Volumes are x fastest.  The scan's axis is taken to be z (a jar scanned
 * upright, as stored).
 */
import type { Vec3 } from "./kernels.js";
import { distance2 } from "./morphology.js";
import type { Mask } from "./quick_select.js";
import { LOW_RES, MODEL_SIZE } from "./sam.js";

/** Sections encoded in each direction. */
export const SECTIONS = 24;
/** Scores are held within ± this. */
const LIMIT = 8;
/** Below this agreement of the three directions after the first pass, the start was probably wrong: boxes are asked for. */
export const AGREEMENT = 0.9;
/** Passes from the rough start, and from the user's boxes. */
export const PASSES = { auto: 2, boxes: 4 };

/** How the last mask is loosened: not at all, with a margin of 1 mm (or a voxel), or of 3 mm. */
export type Keep = "tight" | "tissue" | "extra";

/** A box drawn in a section (voxels of the working grid, `hi` exclusive), u and w the axes other than `axis` in order. */
export interface SectionBox {
  axis: number;
  index: number;
  lo: [number, number];
  hi: [number, number];
}

/** What the user points at in a section, by a click or a box round it: to add to the mask, or to take from it. */
export interface Mark {
  axis: number;
  index: number;
  wanted: boolean;
  point?: { u: number; w: number };
  box?: { lo: [number, number]; hi: [number, number] };
}

/** What a mark needs next of the model: sections to encode (new ones), then answers to these prompts, in order. */
export interface Ask {
  encode: number[];
  ask: { section: number; prompt: SectionPrompt }[];
}

/** What a mark did: voxels added or taken away; or why nothing was. */
export interface MarkResult {
  voxels: number;
  refused?: string;
}

/** The decoder's inputs for one section. */
export interface SectionPrompt {
  coords: Float32Array;
  labels: Float32Array;
  prior?: Float32Array;
}

/** A prompt in the section's own voxels, kept until its scores come back. */
interface Asked {
  box?: [number, number, number, number];
  points: { u: number; w: number; positive: boolean }[];
  prior: boolean;
}

export interface PassReport {
  /** Mean Dice of the three directions with each other (0 when only one was used). */
  agreement: number;
  used: number;
  refused: number;
  /** Voxels in the mask. */
  voxels: number;
}

const others = (axis: number): [number, number] => [0, 1, 2].filter((k) => k !== axis) as [number, number];

// ------------------------------------------------------------- volumes

/** A volume blurred by a Gaussian of `sigma` voxels, edges extended. */
export function gaussian(f: Float32Array, n: Vec3, sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(3.5 * sigma));
  const w = new Float64Array(r + 1);
  let sum = 0;
  for (let t = 0; t <= r; ++t) sum += (w[t] = Math.exp(-(t * t) / (2 * sigma * sigma))) * (t === 0 ? 1 : 2);
  for (let t = 0; t <= r; ++t) w[t] /= sum;
  const strides = [1, n[0], n[0] * n[1]];
  let from = f;
  for (let axis = 0; axis < 3; ++axis) {
    const len = n[axis];
    if (len < 2) continue;
    const out = new Float32Array(from.length);
    const s = strides[axis];
    const [a, b] = others(axis);
    const line = new Float64Array(len + 2 * r);
    for (let j = 0; j < n[b]; ++j)
      for (let i = 0; i < n[a]; ++i) {
        const base = i * strides[a] + j * strides[b];
        for (let q = 0; q < len; ++q) line[q + r] = from[base + q * s];
        for (let q = 0; q < r; ++q) {
          line[q] = line[r];
          line[len + r + q] = line[len + r - 1];
        }
        for (let q = 0; q < len; ++q) {
          const c = q + r;
          let v = w[0] * line[c];
          for (let t = 1; t <= r; ++t) v += w[t] * (line[c - t] + line[c + t]);
          out[base + q * s] = v;
        }
      }
    from = out;
  }
  return from === f ? f.slice() : from;
}

/** One step of erosion or dilation with the 6 neighbours (4 in a section: a size of 1 along an axis is left alone); outside counts as empty. */
function step(m: Uint8Array, n: Vec3, grow: boolean): Uint8Array {
  const out = m.slice();
  const strides = [1, n[0], n[0] * n[1]];
  const hit = grow ? 1 : 0;
  for (let axis = 0; axis < 3; ++axis) {
    const len = n[axis];
    if (len < 2) continue;
    const s = strides[axis];
    const [a, b] = others(axis);
    for (let j = 0; j < n[b]; ++j)
      for (let i = 0; i < n[a]; ++i) {
        const base = i * strides[a] + j * strides[b];
        if (!grow) out[base] = out[base + (len - 1) * s] = 0;
        for (let q = 0, at = base; q < len; ++q, at += s) {
          if ((q > 0 && m[at - s] === hit) || (q < len - 1 && m[at + s] === hit)) out[at] = hit;
        }
      }
  }
  return out;
}

/** Opening: what is thinner than about 2 × `times` voxels removed. */
export function opened(m: Uint8Array, n: Vec3, times = 1): Uint8Array {
  let f = m;
  for (let t = 0; t < times; ++t) f = step(f, n, false);
  for (let t = 0; t < times; ++t) f = step(f, n, true);
  return f;
}

/** The connected pieces (6 neighbours): each voxel's piece (0 none, 1 …) and the pieces' sizes (index 0 unused). */
export function pieces(m: Uint8Array, n: Vec3): { labels: Int32Array; sizes: number[] } {
  const labels = new Int32Array(m.length);
  const sizes = [0];
  const queue = new Int32Array(m.length);
  const [nx, ny, nz] = n;
  const sz = nx * ny;
  for (let start = 0; start < m.length; ++start) {
    if (!m[start] || labels[start]) continue;
    const id = sizes.length;
    labels[start] = id;
    queue[0] = start;
    let end = 1;
    for (let at = 0; at < end; ++at) {
      const i = queue[at];
      const x = i % nx;
      const y = ((i / nx) | 0) % ny;
      const z = (i / sz) | 0;
      const go = (k: number) => {
        if (m[k] && !labels[k]) {
          labels[k] = id;
          queue[end++] = k;
        }
      };
      if (x > 0) go(i - 1);
      if (x < nx - 1) go(i + 1);
      if (y > 0) go(i - nx);
      if (y < ny - 1) go(i + nx);
      if (z > 0) go(i - sz);
      if (z < nz - 1) go(i + sz);
    }
    sizes.push(end);
  }
  return { labels, sizes };
}

/** The pieces at least `share` of the largest. */
export function largest(m: Uint8Array, n: Vec3, share: number): Uint8Array {
  const { labels, sizes } = pieces(m, n);
  let most = 0;
  for (let i = 1; i < sizes.length; ++i) most = Math.max(most, sizes[i]);
  const out = new Uint8Array(m.length);
  for (let i = 0; i < m.length; ++i) if (labels[i] && sizes[labels[i]] > share * most) out[i] = 1;
  return out;
}

/** The voxels reached from `seeds` through `allowed` (6 neighbours); seeds outside `allowed` are kept but not grown from. */
function reached(seeds: Uint8Array, allowed: Uint8Array, n: Vec3): Uint8Array {
  const out = seeds.slice();
  const queue = new Int32Array(out.length);
  let end = 0;
  for (let i = 0; i < out.length; ++i) if (out[i] && allowed[i]) queue[end++] = i;
  const [nx, ny, nz] = n;
  const sz = nx * ny;
  for (let at = 0; at < end; ++at) {
    const i = queue[at];
    const x = i % nx;
    const y = ((i / nx) | 0) % ny;
    const z = (i / sz) | 0;
    const go = (k: number) => {
      if (allowed[k] && !out[k]) {
        out[k] = 1;
        queue[end++] = k;
      }
    };
    if (x > 0) go(i - 1);
    if (x < nx - 1) go(i + 1);
    if (y > 0) go(i - nx);
    if (y < ny - 1) go(i + nx);
    if (z > 0) go(i - sz);
    if (z < nz - 1) go(i + sz);
  }
  return out;
}

/** Holes filled: what the outside does not reach. */
export function filled(m: Uint8Array, n: Vec3): Uint8Array {
  const empty = m.map((v) => (v ? 0 : 1));
  const rim = new Uint8Array(m.length);
  const [nx, ny, nz] = n;
  for (let z = 0, i = 0; z < nz; ++z)
    for (let y = 0; y < ny; ++y)
      for (let x = 0; x < nx; ++x, ++i) if (empty[i] && (x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === nz - 1)) rim[i] = 1;
  const outside = reached(rim, empty, n);
  return outside.map((v) => (v ? 0 : 1));
}

/** The mask of scores above 0: pieces over 2 % of the largest, holes filled. */
export function solid(scores: Float32Array, n: Vec3): Uint8Array {
  const m = new Uint8Array(scores.length);
  for (let i = 0; i < m.length; ++i) if (scores[i] > 0) m[i] = 1;
  return filled(largest(m, n, 0.02), n);
}

export function count(m: Uint8Array): number {
  let c = 0;
  for (let i = 0; i < m.length; ++i) if (m[i]) ++c;
  return c;
}

function quantile(values: Float32Array, q: number): number {
  if (values.length === 0) return NaN;
  const s = values.slice().sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
}

/** Every `every`th value of `data` where `use` says so. */
function sample(data: Float32Array, use: (i: number) => boolean, every: number): Float32Array {
  const out: number[] = [];
  let k = 0;
  for (let i = 0; i < data.length; ++i) if (use(i) && k++ % every === 0) out.push(data[i]);
  return Float32Array.from(out);
}

/** Otsu's threshold of a sample (over its middle 99 %). */
function otsuOf(values: Float32Array): number {
  const lo = quantile(values, 0.005);
  const hi = quantile(values, 0.995);
  if (!(hi > lo)) return lo;
  const bins = new Float64Array(256);
  for (const v of values) ++bins[Math.min(255, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * 256)))];
  let total = 0;
  let all = 0;
  bins.forEach((b, i) => {
    total += b;
    all += b * i;
  });
  let below = 0;
  let sum = 0;
  let best = -1;
  let at = 0;
  for (let i = 0; i < 255; ++i) {
    below += bins[i];
    sum += bins[i] * i;
    if (below === 0 || below === total) continue;
    const d = (all * below) / total - sum;
    const between = (d * d) / (below * (total - below));
    if (between > best) {
      best = between;
      at = i;
    }
  }
  return lo + ((at + 0.5) / 256) * (hi - lo);
}

/** An image averaged 2 × 2 × 2 (an odd last voxel left out); a voxel with no value (NaN, or 0: outside the scan) counts as 0. */
export function halved(data: Float32Array, n: Vec3): { data: Float32Array; size: Vec3 } {
  const size = n.map((v) => Math.max(1, v >> 1)) as Vec3;
  const out = new Float32Array(size[0] * size[1] * size[2]);
  const two = n.map((v) => (v > 1 ? 2 : 1));
  for (let z = 0, o = 0; z < size[2]; ++z)
    for (let y = 0; y < size[1]; ++y)
      for (let x = 0; x < size[0]; ++x, ++o) {
        let sum = 0;
        for (let c = 0; c < two[2]; ++c)
          for (let b = 0; b < two[1]; ++b)
            for (let a = 0; a < two[0]; ++a) {
              const v = data[2 * x + a + n[0] * (2 * y + b + n[1] * (2 * z + c))];
              if (v === v) sum += v;
            }
        out[o] = sum / (two[0] * two[1] * two[2]);
      }
  return { data: out, size };
}

// ------------------------------------------------------------ sections

/**
 * One line of a resampling: `to` pixels of `scale` source pixels each, from
 * `from` source pixels; linear, averaging when it makes fewer pixels (as
 * Pillow's bilinear).  A pixel centred past the source's end has no weights.
 */
function weights(from: number, to: number, scale: number): { first: Int32Array; w: Float32Array[] } {
  const reach = Math.max(1, scale);
  const first = new Int32Array(to).fill(-1);
  const w: Float32Array[] = [];
  for (let p = 0; p < to; ++p) {
    const c = (p + 0.5) * scale;
    if (c > from) {
      w.push(new Float32Array(0));
      continue;
    }
    const a = Math.max(0, Math.floor(c - reach + 0.5));
    const b = Math.min(from, Math.max(a + 1, Math.floor(c + reach + 0.5)));
    const line = new Float32Array(b - a);
    let sum = 0;
    for (let i = a; i < b; ++i) sum += line[i - a] = Math.max(0, 1 - Math.abs(i + 0.5 - c) / reach);
    if (sum === 0) {
      line[0] = 1;
      sum = 1;
    }
    for (let i = 0; i < line.length; ++i) line[i] /= sum;
    first[p] = a;
    w.push(line);
  }
  return { first, w };
}

/** A section resampled: `to` pixels of `scale` source pixels along each axis, from its corner; `fill` past its ends. */
export function resampled(src: Float32Array, from: [number, number], to: [number, number], scale: [number, number], fill: number): Float32Array {
  const h = weights(from[0], to[0], scale[0]);
  const v = weights(from[1], to[1], scale[1]);
  const rows = new Float32Array(to[0] * from[1]);
  for (let j = 0; j < from[1]; ++j)
    for (let p = 0; p < to[0]; ++p) {
      const line = h.w[p];
      let sum = 0;
      for (let i = 0; i < line.length; ++i) sum += line[i] * src[h.first[p] + i + from[0] * j];
      rows[p + to[0] * j] = sum;
    }
  const out = new Float32Array(to[0] * to[1]).fill(fill);
  for (let q = 0; q < to[1]; ++q) {
    const line = v.w[q];
    if (line.length === 0) continue;
    for (let p = 0; p < to[0]; ++p) {
      if (h.w[p].length === 0) continue;
      let sum = 0;
      for (let i = 0; i < line.length; ++i) sum += line[i] * rows[p + to[0] * (v.first[q] + i)];
      out[p + to[0] * q] = sum;
    }
  }
  return out;
}

/** The section across `axis` at `index` of a volume (u fastest). */
function cut<T extends Float32Array | Uint8Array>(f: T, n: Vec3, axis: number, index: number): T {
  const [u, w] = others(axis);
  const strides = [1, n[0], n[0] * n[1]];
  const out = new (f.constructor as new (n: number) => T)(n[u] * n[w]);
  let o = 0;
  for (let j = 0; j < n[w]; ++j) {
    let i = index * strides[axis] + j * strides[w];
    for (let k = 0; k < n[u]; ++k, i += strides[u]) out[o++] = f[i];
  }
  return out;
}

/** The voxel of a section's mask farthest from its edge. */
function deepest(m: Uint8Array, nu: number, nw: number, spacing: [number, number]): { u: number; w: number; depth: number } {
  // A ring of empty voxels round it: the section's sides are edges too.
  const W = nu + 2;
  const H = nw + 2;
  const empty = new Uint8Array(W * H).fill(1);
  for (let j = 0; j < nw; ++j) for (let i = 0; i < nu; ++i) if (m[i + nu * j]) empty[i + 1 + W * (j + 1)] = 0;
  const d = distance2(empty, [W, H, 1], [spacing[0], spacing[1], 1]);
  let best = 0;
  for (let i = 1; i < d.length; ++i) if (d[i] > d[best]) best = i;
  return { u: (best % W) - 1, w: Math.floor(best / W) - 1, depth: Math.sqrt(d[best]) };
}

function dice(a: Uint8Array, b: Uint8Array): number {
  let both = 0;
  let sum = 0;
  for (let i = 0; i < a.length; ++i) {
    both += a[i] & b[i];
    sum += a[i] + b[i];
  }
  return sum === 0 ? 0 : (2 * both) / sum;
}

// ----------------------------------------------------------------- run

/** One organ's run on its working grid. */
export class OrganMask {
  /** The sections to encode, in order; marks add more. */
  readonly sections: { axis: number; index: number }[] = [];
  /** The medium's value and the tissue's, which the model sees as black and white. */
  window: [number, number] = [0, 1];
  /** The scan's edge is in view (a jar's wall, or where the scan ends): the mask keeps clear of it. */
  readonly edge: boolean;
  /** Passes done. */
  passes = 0;
  /** The rough start found too little to look at. */
  readonly empty: boolean;
  private readonly n: Vec3;
  private readonly total: number;
  /** Distance from the scan's axis over its half width, squared, for a section across z. */
  private readonly radius2: Float32Array;
  /** The image from medium (0) to tissue (1). */
  private readonly image: Float32Array;
  /** The scores (above 0: organ), undefined before a pass that starts from boxes. */
  private scores: Float32Array | undefined;
  private mask: Uint8Array | undefined;
  private asked: (Asked | undefined)[] = [];
  /** What the user said is not wanted: never put back by Keep tissue. */
  private banned: Uint8Array;

  constructor(
    private readonly data: Float32Array,
    readonly size: Vec3,
    /** The voxel's sides (mm). */
    readonly spacing: Vec3,
    private readonly boxes: SectionBox[] = [],
    sections = SECTIONS,
  ) {
    const n = (this.n = size);
    this.total = n[0] * n[1] * n[2];
    // No value (outside the image) is as outside the scan: 0.
    for (let i = 0; i < data.length; ++i) if (!Number.isFinite(data[i])) data[i] = 0;
    this.banned = new Uint8Array(this.total);
    this.radius2 = new Float32Array(n[0] * n[1]);
    for (let y = 0; y < n[1]; ++y)
      for (let x = 0; x < n[0]; ++x) {
        const a = (x - (n[0] - 1) / 2) / (n[0] / 2);
        const b = (y - (n[1] - 1) / 2) / (n[1] / 2);
        this.radius2[x + n[0] * y] = a * a + b * b;
      }
    // The contrast from the values alone, then again from where the organ is.
    const q = sample(data, (i) => data[i] !== 0 && this.within(i, 0.93), 5);
    const t = otsuOf(q);
    const dark = quantile(q.filter((v) => v < t), 0.5);
    const bright = quantile(q.filter((v) => v >= t), 0.75);
    this.window = [dark, bright > dark ? bright : dark + 1];
    this.image = new Float32Array(this.total);
    this.normalise();
    let bounds = boxes.length ? this.boxBounds() : undefined;
    let start: Uint8Array | undefined;
    for (let round = 0; round < 2; ++round) {
      if (boxes.length === 0) {
        start = this.rough();
        bounds = boundsOf(start, n);
        if (bounds === undefined) break;
      }
      const inside = this.inBox(bounds!);
      const outside = sample(data, (i) => data[i] !== 0 && !inside(i) && this.within(i, 0.88), 3);
      const medium = outside.length * 3 > 0.03 * this.total ? quantile(outside, 0.5) : dark;
      const tissue = quantile(sample(data, inside, 5), 0.95);
      this.window = [medium, tissue > medium ? tissue : medium + 1];
      this.normalise();
    }
    if (boxes.length === 0) {
      start = this.rough();
      bounds = boundsOf(start, n);
    }
    this.edge = this.hasEdge();
    this.empty = bounds === undefined || (start !== undefined && count(start) < 200);
    if (bounds === undefined || this.empty) return;
    if (start !== undefined) {
      this.mask = start;
      this.scores = Float32Array.from(start, (v) => (v ? 4 : -4));
    }
    for (let axis = 0; axis < 3; ++axis) {
      // A little past the rough start, which may stop short of the organ's ends.
      const pad = Math.max(1, Math.round(0.02 * (bounds.hi[axis] - bounds.lo[axis])));
      const a = Math.max(0, bounds.lo[axis] - pad);
      const b = Math.min(n[axis], bounds.hi[axis] + pad) - 1;
      const at = new Set<number>();
      for (let k = 0; k < sections; ++k) at.add(Math.round(a + ((b - a) * k) / Math.max(1, sections - 1)));
      for (const index of at) this.sections.push({ axis, index });
    }
  }

  private within(i: number, r: number): boolean {
    return this.radius2[i % this.radius2.length] < r * r;
  }

  private inBox(b: { lo: Vec3; hi: Vec3 }): (i: number) => boolean {
    const [nx, ny] = this.n;
    return (i) => {
      const x = i % nx;
      const y = Math.floor(i / nx) % ny;
      const z = Math.floor(i / (nx * ny));
      return x >= b.lo[0] && x < b.hi[0] && y >= b.lo[1] && y < b.hi[1] && z >= b.lo[2] && z < b.hi[2];
    };
  }

  /** The image from medium to tissue, 0 outside the scan. */
  private normalise(): void {
    const [a, b] = this.window;
    const d = this.data;
    for (let i = 0; i < d.length; ++i) this.image[i] = d[i] === 0 ? 0 : (d[i] - a) / (b - a);
  }

  /**
   * A jump in brightness between neighbouring rings near the scan's edge, in
   * most sections: a jar's wall (bright), or the end of the scan's circle.
   * An image cropped inside the jar changes smoothly there.
   */
  private hasEdge(): boolean {
    const [nx, ny, nz] = this.n;
    const rings = 9;
    const ring = new Int8Array(nx * ny).fill(-1);
    const area = new Float64Array(rings);
    for (let i = 0; i < ring.length; ++i) {
      const k = Math.floor((Math.sqrt(this.radius2[i]) - 0.86) / 0.02 + 1e-6);
      if (k < 0 || k >= rings) continue;
      ring[i] = k;
      ++area[k];
    }
    const means = Array.from({ length: rings }, () => new Float32Array(nz));
    for (let z = 0; z < nz; ++z) {
      const at = z * nx * ny;
      for (let i = 0; i < ring.length; ++i) if (ring[i] >= 0) means[ring[i]][z] += this.image[at + i] / area[ring[i]];
    }
    const profile = means.map((m) => quantile(m, 0.5));
    return profile.some((v, k) => k > 0 && area[k] > 0 && area[k - 1] > 0 && Math.abs(v - profile[k - 1]) > 0.2);
  }

  private rough(): Uint8Array {
    const s = gaussian(this.image.map((v) => Math.min(1, Math.max(0, v))), this.n, 1);
    const m = new Uint8Array(this.total);
    for (let i = 0; i < m.length; ++i) if (s[i] > 0.35 && this.within(i, 0.93)) m[i] = 1;
    return filled(largest(opened(m, this.n, 2), this.n, 0.05), this.n);
  }

  private boxBounds(): { lo: Vec3; hi: Vec3 } {
    const lo = [Infinity, Infinity, Infinity] as Vec3;
    const hi = [-Infinity, -Infinity, -Infinity] as Vec3;
    for (const b of this.boxes) {
      const [u, w] = others(b.axis);
      const put = (k: number, a: number, z: number) => {
        lo[k] = Math.max(0, Math.min(lo[k], a));
        hi[k] = Math.min(this.n[k], Math.max(hi[k], z));
      };
      put(b.axis, b.index, b.index + 1);
      put(u, b.lo[0], b.hi[0]);
      put(w, b.lo[1], b.hi[1]);
    }
    return { lo, hi };
  }

  /** The user's boxes' edges interpolated at a section; undefined beyond the first and last. */
  private boxAt(index: number): [number, number, number, number] | undefined {
    const b = [...this.boxes].sort((p, q) => p.index - q.index);
    if (index < b[0].index || index > b[b.length - 1].index) return undefined;
    const k = Math.max(1, b.findIndex((p) => p.index >= index));
    const p = b[k - 1];
    const q = b[k] ?? p;
    const t = q.index > p.index ? (index - p.index) / (q.index - p.index) : 0;
    const mix = (x: number, y: number) => (1 - t) * x + t * y;
    return [mix(p.lo[0], q.lo[0]), mix(p.lo[1], q.lo[1]), mix(p.hi[0], q.hi[0]), mix(p.hi[1], q.hi[1])];
  }

  private plane(axis: number): { nu: number; nw: number; su: number; sw: number; side: number } {
    const [u, w] = others(axis);
    const [nu, nw] = [this.n[u], this.n[w]];
    const [su, sw] = [this.spacing[u], this.spacing[w]];
    return { nu, nw, su, sw, side: Math.max(nu * su, nw * sw) };
  }

  /** The model's input for a section: its corner at the image's corner, square in millimetres, 0 … 255 in three channels. */
  modelImage(section: number): Float32Array {
    const { axis, index } = this.sections[section];
    const { nu, nw, su, sw, side } = this.plane(axis);
    const src = cut(this.image, this.n, axis, index).map((v) => 255 * Math.min(1, Math.max(0, v)));
    const px = side / MODEL_SIZE;
    const g = resampled(src, [nu, nw], [MODEL_SIZE, MODEL_SIZE], [px / su, px / sw], 0);
    const out = new Float32Array(3 * g.length);
    for (let i = 0, o = 0; i < g.length; ++i) out[o++] = out[o++] = out[o++] = g[i];
    return out;
  }

  private tensors(section: number, a: Asked, scores = this.scores): SectionPrompt {
    const { axis, index } = this.sections[section];
    const { nu, nw, su, sw, side } = this.plane(axis);
    const x = (u: number) => (u * su * MODEL_SIZE) / side;
    const y = (w: number) => (w * sw * MODEL_SIZE) / side;
    const coords: number[] = [];
    const labels: number[] = [];
    for (const p of a.points) {
      coords.push(x(p.u + 0.5), y(p.w + 0.5));
      labels.push(p.positive ? 1 : 0);
    }
    if (a.box) {
      coords.push(x(a.box[0]), y(a.box[1]), x(a.box[2]), y(a.box[3]));
      labels.push(2, 3);
    } else {
      // No box: a point that is none, as SAM's decoder expects.
      coords.push(0, 0);
      labels.push(-1);
    }
    let prior: Float32Array | undefined;
    if (a.prior && scores) {
      const src = cut(scores, this.n, axis, index).map((v) => Math.min(LIMIT, Math.max(-LIMIT, v)));
      const px = side / LOW_RES;
      prior = resampled(src, [nu, nw], [LOW_RES, LOW_RES], [px / su, px / sw], -LIMIT);
    }
    return { coords: Float32Array.from(coords), labels: Float32Array.from(labels), prior };
  }

  /** The current mask's cut at a section and the box round it; undefined where it is nearly nothing. */
  private cutBox(axis: number, index: number, mask = this.mask, least = 30): { m: Uint8Array; box: [number, number, number, number] } | undefined {
    if (mask === undefined) return undefined;
    const { nu, nw } = this.plane(axis);
    const m = opened(cut(mask, this.n, axis, index), [nu, nw, 1]);
    if (count(m) < least) return undefined;
    const b = boundsOf(m, [nu, nw, 1])!;
    return { m, box: [b.lo[0] - 1, b.lo[1] - 1, b.hi[0] + 1, b.hi[1] + 1] };
  }

  /** The next pass's prompts, one a section (undefined: nothing to ask there). */
  prompts(): (SectionPrompt | undefined)[] {
    const boxed = this.mask === undefined;
    this.asked = this.sections.map(({ axis, index }) => {
      if (boxed) {
        const box = axis === this.boxes[0]?.axis ? this.boxAt(index) : undefined;
        return box && { box, points: [], prior: false };
      }
      const c = this.cutBox(axis, index);
      if (c === undefined) return undefined;
      const { nu, nw, su, sw } = this.plane(axis);
      return { box: c.box, points: [{ ...deepest(c.m, nu, nw, [su, sw]), positive: true }], prior: this.passes > 0 };
    });
    return this.asked.map((a, k) => a && this.tensors(k, a));
  }

  /** The decoder's low-resolution scores in a section's own voxels. */
  private fromModel(section: number, lowRes: Float32Array): Float32Array {
    const { nu, nw, su, sw, side } = this.plane(this.sections[section].axis);
    const px = side / LOW_RES;
    return resampled(lowRes, [LOW_RES, LOW_RES], [nu, nw], [su / px, sw / px], -LIMIT).map((v) => Math.min(LIMIT, Math.max(-LIMIT, v)));
  }

  /** A section's scores from the decoder's low-resolution mask, cleared outside its box; and whether they are to be believed. */
  private settle(section: number, lowRes: Float32Array): { scores: Float32Array; good: boolean } {
    const { axis, index } = this.sections[section];
    const { nu, nw } = this.plane(axis);
    const [x0, y0, x1, y1] = this.asked[section]!.box!;
    const scores = this.fromModel(section, lowRes);
    const pad = 2 + 0.03 * Math.max(x1 - x0, y1 - y0);
    const image = cut(this.image, this.n, axis, index);
    const m = new Uint8Array(nu * nw);
    const inside = new Uint8Array(nu * nw);
    let area = 0;
    for (let j = 0, i = 0; j < nw; ++j)
      for (let u = 0; u < nu; ++u, ++i) {
        if (u >= x0 - pad && u <= x1 + pad && j >= y0 - pad && j <= y1 + pad) {
          inside[i] = 1;
          ++area;
          scores[i] = Math.min(LIMIT, Math.max(-LIMIT, scores[i]));
          if (scores[i] > 0) m[i] = 1;
        } else scores[i] = -LIMIT;
      }
    // The medium taken for the organ: the mask nearly nothing, or darker than the rest of the box.
    const o = opened(m, [nu, nw, 1]);
    let a = 0;
    let na = 0;
    let b = 0;
    let nb = 0;
    for (let i = 0; i < o.length; ++i) {
      const v = Math.min(1, Math.max(0, image[i]));
      if (o[i]) {
        a += v;
        ++na;
      } else if (inside[i]) {
        b += v;
        ++nb;
      }
    }
    const good = na >= 0.08 * area && !(nb > 0.03 * area && a / na <= b / nb);
    return { scores, good };
  }

  /** Adds one direction's sections to a volume of scores: linear between them, surely nothing beyond the first and last. */
  private between(axis: number, got: { index: number; scores: Float32Array }[], into: Float32Array): void {
    const n = this.n;
    const strides = [1, n[0], n[0] * n[1]];
    const [u, w] = others(axis);
    got.sort((a, b) => a.index - b.index);
    let k = 0;
    for (let q = 0; q < n[axis]; ++q) {
      while (k < got.length - 2 && got[k + 1].index < q) ++k;
      const a = got[k];
      const b = got[k + 1];
      const beyond = q < a.index || q > b.index;
      const t = b.index > a.index ? (q - a.index) / (b.index - a.index) : 0;
      for (let j = 0, i = 0; j < n[w]; ++j) {
        let at = q * strides[axis] + j * strides[w];
        for (let c = 0; c < n[u]; ++c, ++i, at += strides[u]) into[at] += beyond ? -LIMIT : (1 - t) * a.scores[i] + t * b.scores[i];
      }
    }
  }

  /** The decoder's low-resolution scores for the prompts asked (in order): the next 3-D mask from them. */
  finish(answers: (Float32Array | undefined)[]): PassReport {
    const n = this.n;
    const boxed = this.mask === undefined;
    const sum = new Float32Array(this.total);
    /** The sum before each direction: what one adds says what it voted. */
    const last = new Float32Array(this.total);
    const signs: Uint8Array[] = [];
    let used = 0;
    let refused = 0;
    let directions = 0;
    for (let axis = 0; axis < 3; ++axis) {
      if (boxed && axis !== this.boxes[0]?.axis) continue;
      ++directions;
      const { nu, nw } = this.plane(axis);
      const got: { index: number; scores: Float32Array }[] = [];
      this.sections.forEach((s, k) => {
        if (s.axis !== axis) return;
        const low = answers[k];
        if (low === undefined || this.asked[k] === undefined) {
          got.push({ index: s.index, scores: new Float32Array(nu * nw).fill(-4) });
          return;
        }
        ++used;
        const r = this.settle(k, low);
        if (r.good) got.push({ index: s.index, scores: r.scores });
        else ++refused;
      });
      const sign = new Uint8Array(this.total);
      signs.push(sign);
      if (got.length < 2) continue;
      this.between(axis, got, sum);
      for (let i = 0; i < sum.length; ++i) if (sum[i] > last[i]) sign[i] = 1;
      last.set(sum);
    }
    for (let i = 0; i < sum.length; ++i) sum[i] /= directions;
    this.scores = gaussian(sum, n, 0.7);
    this.mask = solid(this.scores, n);
    ++this.passes;
    this.tissue = undefined;
    const agreement = signs.length === 3 ? (dice(signs[0], signs[1]) + dice(signs[0], signs[2]) + dice(signs[1], signs[2])) / 3 : 0;
    return { agreement, used, refused, voxels: count(this.mask) };
  }

  // --------------------------------------------------------------- marks

  /** A mark stopped part way: the sections it added are forgotten (they may never have been encoded); the mask is as it was. */
  stopMark(sections: number): void {
    this.sections.length = Math.min(this.sections.length, sections);
  }

  /** The states before the last marks, to go back to. */
  private readonly history: { mask: Uint8Array; scores: Float32Array; banned: Uint8Array }[] = [];

  /** Takes back the last mark; whether there was one. */
  undoMark(): boolean {
    const h = this.history.pop();
    if (h === undefined) return false;
    this.mask = h.mask;
    this.scores = h.scores;
    this.banned = h.banned;
    return true;
  }

  /** The section at `index` across `axis`, or one encoded already within `near` voxels of it; a new one is added to `encode`. */
  private sectionAt(axis: number, index: number, near: number, encode: number[]): number {
    let best = -1;
    this.sections.forEach((s, k) => {
      if (s.axis === axis && Math.abs(s.index - index) <= near && (best < 0 || Math.abs(s.index - index) < Math.abs(this.sections[best].index - index))) best = k;
    });
    if (best >= 0) return best;
    encode.push(this.sections.length);
    return this.sections.push({ axis, index }) - 1;
  }

  /** Sections across a stretch of an axis: at least 5, no farther apart than the organ's own. */
  private across(axis: number, lo: number, hi: number, encode: number[]): number[] {
    const longest = Math.max(...this.n.map((v, k) => v * this.spacing[k]));
    const many = Math.min(SECTIONS, Math.max(5, Math.ceil(((hi - lo) * this.spacing[axis] * SECTIONS) / longest)));
    const step = (hi - lo) / many;
    const out = new Set<number>();
    for (let k = 0; k < many; ++k) out.add(this.sectionAt(axis, Math.min(this.n[axis] - 1, Math.floor(lo + (k + 0.5) * step)), Math.floor(step / 2), encode));
    return [...out].filter((k) => this.sections[k].index >= lo && this.sections[k].index < hi);
  }

  /** A point inside the rest of the organ in a section, to tell the model that what is pointed at is not that; none where the point is in its thickest part. */
  private rest(axis: number, index: number, u: number, w: number): { u: number; w: number; positive: boolean }[] {
    const c = this.cutBox(axis, index);
    if (c === undefined) return [];
    const { nu, nw, su, sw } = this.plane(axis);
    const p = deepest(c.m, nu, nw, [su, sw]);
    return Math.hypot((p.u - u) * su, (p.w - w) * sw) > 1.2 * p.depth ? [{ u: p.u, w: p.w, positive: false }] : [];
  }

  /**
   * Follows what the user points at and adds it to the mask, or takes it
   * away: outlined in the section marked; then in sections across that
   * outline both ways, each pointed at where they cross; then in all three
   * directions, twice, from the object found so far.
   */
  *mark(mark: Mark): Generator<Ask, MarkResult, Float32Array[]> {
    const n = this.n;
    const { axis, index, wanted } = mark;
    const [u, w] = others(axis);
    const { nu, nw } = this.plane(axis);
    const strides = [1, n[0], n[0] * n[1]];
    const nothing = (refused: string): MarkResult => ({ voxels: 0, refused });
    // The section marked.
    const encode: number[] = [];
    const first = this.sectionAt(axis, index, 0, encode);
    const at = mark.point ?? { u: clamp((mark.box!.lo[0] + mark.box!.hi[0]) / 2, nu), w: clamp((mark.box!.lo[1] + mark.box!.hi[1]) / 2, nw) };
    const not = (ax: number, ix: number, a: number, b: number) => (wanted ? [] : this.rest(ax, ix, a, b));
    const asked: Asked = mark.box ? { box: [...mark.box.lo, ...mark.box.hi], points: [], prior: false } : { points: [{ ...at, positive: true }, ...not(axis, index, at.u, at.w)], prior: false };
    const [answer] = yield { encode, ask: [{ section: first, prompt: this.tensors(first, asked) }] };
    let outline = this.fromModel(first, answer);
    if (mark.box) outline = outline.map((v, i) => (i % nu >= mark.box!.lo[0] - 1 && i % nu <= mark.box!.hi[0] && Math.floor(i / nu) >= mark.box!.lo[1] - 1 && Math.floor(i / nu) <= mark.box!.hi[1] ? v : -LIMIT));
    const shape = pieceAt(outline, [nu, nw, 1], mark.point && at.u + nu * at.w);
    if (shape === undefined) return nothing("The model found nothing there: drag a box round it, or use the brush.");
    const image = cut(this.image, n, axis, index);
    let bright = 0;
    let dark = 0;
    let inside = 0;
    for (let i = 0; i < shape.length; ++i) {
      const v = Math.min(1, Math.max(0, image[i]));
      if (shape[i]) {
        ++inside;
        bright += v;
      } else dark += v;
    }
    if (wanted && bright / inside <= dark / Math.max(1, shape.length - inside)) return nothing("That looks like the background: click on the tissue itself, or use the brush.");
    // A voxel surely in the object: its deepest point there, or where the user clicked.
    const middle = mark.point ?? deepest(shape, nu, nw, [1, 1]);
    const seed = index * strides[axis] + middle.u * strides[u] + middle.w * strides[w];

    // Sections across the outline, pointed at in the middle of where they cross it.
    const b = boundsOf(shape, [nu, nw, 1])!;
    const crossing: { section: number; seed: number; a: Asked }[] = [];
    const more: number[] = [];
    for (const [k, axisK] of [u, w].entries()) {
      for (const section of this.across(axisK, b.lo[k], b.hi[k], more)) {
        const q = this.sections[section].index;
        const along = longestRun(shape, nu, nw, k, q);
        if (along === undefined) continue;
        // In the crossing section, its axes are the marked one's normal and the other in-plane axis, in order.
        const [cu, cw] = others(axisK);
        const p = { u: cu === axis ? index : along, w: cw === axis ? index : along };
        crossing.push({ section, seed: p.u + n[cu] * p.w, a: { points: [{ ...p, positive: true }, ...not(axisK, q, p.u, p.w)], prior: false } });
      }
    }
    let answers = yield { encode: more, ask: crossing.map((c) => ({ section: c.section, prompt: this.tensors(c.section, c.a) })) };
    /** The object's scores from its sections: each its piece holding the point asked at, nothing past the object's ends. */
    const together = (of: { section: number; seed: number }[], got: Float32Array[], ends: { lo: Vec3; hi: Vec3 }): Float32Array => {
      const sum = new Float32Array(this.total);
      let directions = 0;
      for (let ax = 0; ax < 3; ++ax) {
        const [cu, cw] = others(ax);
        const list: { index: number; scores: Float32Array }[] = [];
        of.forEach((c, i) => {
          if (this.sections[c.section].axis !== ax) return;
          const scores = this.fromModel(c.section, got[i]);
          const piece = pieceAt(scores, [n[cu], n[cw], 1], c.seed);
          list.push({ index: this.sections[c.section].index, scores: piece === undefined ? scores.fill(-LIMIT) : scores.map((v, k) => (piece[k] || v <= 0 ? v : -LIMIT)) });
        });
        if (list.length === 0) continue;
        ++directions;
        const none = new Float32Array(n[cu] * n[cw]).fill(-LIMIT);
        const from = Math.min(ends.lo[ax] - 1, list[0].index - 1);
        const to = Math.max(ends.hi[ax], list[list.length - 1].index + 1);
        this.between(ax, [{ index: from, scores: none }, ...list, { index: to, scores: none }], sum);
      }
      for (let i = 0; i < sum.length; ++i) sum[i] /= Math.max(1, directions);
      return gaussian(sum, n, 0.7);
    };
    const ends = { lo: [0, 0, 0] as Vec3, hi: [...n] as Vec3 };
    [ends.lo[u], ends.hi[u], ends.lo[w], ends.hi[w]] = [b.lo[0], b.hi[0], b.lo[1], b.hi[1]];
    let scores = together(crossing, answers, ends);
    // The section marked has its own say there.
    for (let i = 0; i < shape.length; ++i) if (shape[i]) scores[index * strides[axis] + (i % nu) * strides[u] + Math.floor(i / nu) * strides[w]] = Math.max(1, outline[i]);
    let object = pieceAt(scores, n, seed);
    for (let round = 0; round < 2 && object !== undefined; ++round) {
      const bounds = boundsOf(object, n)!;
      const extra: number[] = [];
      const next: { section: number; seed: number; a: Asked }[] = [];
      for (let ax = 0; ax < 3; ++ax) {
        const [cu, cw] = others(ax);
        for (const section of this.across(ax, bounds.lo[ax], bounds.hi[ax], extra)) {
          const q = this.sections[section].index;
          const c = this.cutBox(ax, q, object, 6);
          if (c === undefined) continue;
          const p = deepest(c.m, n[cu], n[cw], [this.spacing[cu], this.spacing[cw]]);
          next.push({ section, seed: p.u + n[cu] * p.w, a: { box: c.box, points: [{ u: p.u, w: p.w, positive: true }], prior: round > 0 } });
        }
      }
      if (next.length === 0) break;
      answers = yield { encode: extra, ask: next.map((c) => ({ section: c.section, prompt: this.tensors(c.section, c.a, scores) })) };
      const refined = together(next, answers, bounds);
      const found = pieceAt(refined, n, seed);
      if (found === undefined) break;
      scores = refined;
      object = found;
    }
    if (object === undefined) return nothing("The model could not follow that in 3-D: use the brush.");
    return this.take(filled(object, n), scores, wanted);
  }

  /** Adds an object to the mask or takes it away. */
  private take(object: Uint8Array, scores: Float32Array, wanted: boolean): MarkResult {
    const n = this.n;
    const before = { mask: this.mask!, scores: this.scores!, banned: this.banned };
    let common = 0;
    let all = 0;
    for (let i = 0; i < object.length; ++i) {
      all += before.mask[i];
      common += before.mask[i] & object[i];
    }
    if (!wanted && common > 0.5 * all) return { voxels: 0, refused: "That is most of the organ: drag a box round the part, or use Erase." };
    const mask = before.mask.slice();
    const next = before.scores.slice();
    const banned = before.banned.slice();
    if (wanted) {
      for (let i = 0; i < object.length; ++i) {
        if (!object[i]) continue;
        mask[i] = 1;
        next[i] = Math.max(next[i], scores[i], 1);
      }
      // Its edge too: Keep tissue may add to it as anywhere.
      const round = step(step(step(object, n, true), n, true), n, true);
      for (let i = 0; i < object.length; ++i) if (round[i]) banned[i] = 0;
    } else {
      // With its edge, which is as bright; and what is left of it in pieces of their own.
      const edge = step(step(object, n, true), n, true);
      const round = step(step(edge, n, true), n, true);
      for (let i = 0; i < object.length; ++i) if (object[i]) mask[i] = 0;
      const { labels, sizes } = pieces(mask, n);
      const near = new Float64Array(sizes.length);
      for (let i = 0; i < labels.length; ++i) if (labels[i] && round[i]) ++near[labels[i]];
      for (let i = 0; i < mask.length; ++i) {
        if (labels[i] && near[labels[i]] === sizes[labels[i]]) mask[i] = 0;
        else if (!edge[i]) continue;
        if (mask[i]) continue;
        banned[i] = 1;
        next[i] = Math.min(next[i], -LIMIT / 2);
      }
    }
    let voxels = 0;
    for (let i = 0; i < mask.length; ++i) if (mask[i] !== before.mask[i] || banned[i] !== before.banned[i]) ++voxels;
    this.history.push(before);
    // About 25 MB a state.
    if (this.history.length > 5) this.history.shift();
    this.mask = mask;
    this.scores = next;
    this.banned = banned;
    return { voxels };
  }

  // ---------------------------------------------------------- keep tissue

  /** What Keep tissue takes for tissue (from medium 0 to tissue 1; -Infinity: any value but 0); worked out once after the passes, so a mark changes nothing elsewhere. */
  private tissue: number | undefined;

  /** Whether the image is exactly 0 all round the mask: its background was taken away before, so there is no medium to be brighter than. */
  private stripped(away: Float64Array, beyond: number): boolean {
    let far = 0;
    let none = 0;
    for (let i = 0; i < away.length; i += 3) {
      if (away[i] <= beyond || !this.within(i, 0.88)) continue;
      ++far;
      if (this.data[i] === 0) ++none;
    }
    return far >= 100 && none > 0.995 * far;
  }

  /** Brighter than the medium: 4 times its own spread above its median, away from the mask. */
  private brighter(s: Float32Array, away: Float64Array, beyond: number): number {
    const far = sample(s, (i) => away[i] > beyond && this.within(i, 0.88) && this.data[i] !== 0, 3);
    if (far.length < 100) return 0.35;
    const middle = quantile(far, 0.5);
    const spread = 1.4826 * quantile(far.map((v) => Math.abs(v - middle)), 0.5);
    return Math.min(0.35, Math.max(0.12, middle + 4 * spread));
  }

  /** The mask as it is to be used: as the passes left it, or loosened so that tissue is not cut. */
  kept(keep: Keep): Uint8Array {
    const G = this.mask!;
    const F = this.scores!;
    if (keep === "tight") return G;
    const n = this.n;
    const [nx, ny, nz] = n;
    const voxel = (this.spacing[0] + this.spacing[1] + this.spacing[2]) / 3;
    // The distances suit a human organ; a small specimen's are smaller with it.
    const small = Math.min(1, Math.max(nx, ny, nz) * voxel / 60);
    const s = gaussian(this.image, n, 0.8);
    for (let i = 0; i < s.length; ++i) if (this.data[i] === 0) s[i] = -1;
    const away = distance2(G, n, this.spacing);
    const within = (mm: number) => (mm * small) ** 2;
    this.tissue ??= this.stripped(away, within(6)) ? -Infinity : this.brighter(s, away, within(6));
    const t = this.tissue;
    const any = t === -Infinity;
    const bright = new Uint8Array(this.total);
    const near = new Uint8Array(this.total);
    for (let i = 0; i < bright.length; ++i) {
      if ((any ? this.data[i] !== 0 : s[i] > t) && !this.banned[i] && (!this.edge || this.within(i, 0.92))) bright[i] = 1;
      if (G[i] || (bright[i] && away[i] <= within(5))) near[i] = 1;
    }
    // Attached: reached from the mask through bright voxels close to it.
    const out = opened(reached(G, near, n), n);
    for (let i = 0; i < out.length; ++i) {
      if (G[i]) out[i] = 1;
      if (out[i]) bright[i] = 0;
    }
    // Separate pieces close by, of some size, not cut off by the image's sides.
    const { labels, sizes } = pieces(opened(bright, n), n);
    const nearest = new Float64Array(sizes.length).fill(Infinity);
    const side = new Uint8Array(sizes.length);
    for (let i = 0; i < labels.length; ++i) {
      const id = labels[i];
      if (id === 0) continue;
      if (away[i] < nearest[id]) nearest[id] = away[i];
      const x = i % nx;
      const y = Math.floor(i / nx) % ny;
      if (x === 0 || y === 0 || x === nx - 1 || y === ny - 1) side[id] = 1;
    }
    const least = 0.002 * count(G);
    for (let i = 0; i < out.length; ++i) {
      const id = labels[i];
      if (F[i] > -2 || (id && sizes[id] > least && nearest[id] < within(15) && !side[id])) out[i] = 1;
      if (this.banned[i]) out[i] = 0;
    }
    const margin = Math.max((keep === "extra" ? 3 : 1) * small, 1.01 * voxel);
    const round = distance2(out, n, this.spacing);
    for (let i = 0; i < out.length; ++i) {
      if (round[i] <= margin * margin && !this.banned[i] && (!this.edge || this.within(i, 0.93))) out[i] = 1;
      else if (!G[i]) out[i] = 0;
    }
    const full = filled(out, n);
    for (let i = 0; i < full.length; ++i) if (this.banned[i]) full[i] = 0;
    return full;
  }

  /**
   * The kept mask on the label grid (`labels` voxels over the same box as
   * the working grid), as the box round it: the distance to its edge taken
   * between working voxels, so a finer grid has a smooth edge, not steps.
   */
  onLabels(keep: Keep, labels: Vec3, budget: number): Mask {
    const m = this.kept(keep);
    const n = this.n;
    const b = boundsOf(m, n);
    if (b === undefined) return { lo: [0, 0, 0], size: [0, 0, 0], data: new Uint8Array(0) };
    const f = [0, 1, 2].map((k) => labels[k] / n[k]);
    const lo = b.lo.map((v, k) => Math.max(0, Math.floor((v - 1) * f[k]))) as Vec3;
    const hi = b.hi.map((v, k) => Math.min(labels[k], Math.ceil((v + 1) * f[k]))) as Vec3;
    const size = hi.map((v, k) => v - lo[k]) as Vec3;
    const voxels = size[0] * size[1] * size[2];
    if (voxels > budget) throw new Error(`The mask would have ${(voxels / 1e6).toFixed(0)} M voxels, more than this page holds (${(budget / 1e6).toFixed(0)} M): choose a coarser Mask level.`);
    const data = new Uint8Array(voxels);
    // Signed distance (voxels): above 0 inside.
    const inside = distance2(m, n, [1, 1, 1]);
    const outside = distance2(m.map((v) => (v ? 0 : 1)), n, [1, 1, 1]);
    const signed = new Float32Array(this.total);
    for (let i = 0; i < signed.length; ++i) signed[i] = m[i] ? Math.min(3, Math.sqrt(outside[i])) - 0.5 : 0.5 - Math.min(3, Math.sqrt(inside[i]));
    const line = (k: number) => {
      const i0 = new Int32Array(size[k]);
      const i1 = new Int32Array(size[k]);
      const t = new Float32Array(size[k]);
      for (let q = 0; q < size[k]; ++q) {
        const c = Math.min(n[k] - 1, Math.max(0, (lo[k] + q + 0.5) / f[k] - 0.5));
        i0[q] = Math.floor(c);
        i1[q] = Math.min(n[k] - 1, i0[q] + 1);
        t[q] = c - i0[q];
      }
      return { i0, i1, t };
    };
    const [X, Y, Z] = [line(0), line(1), line(2)];
    const row = new Float32Array(n[0]);
    let o = 0;
    for (let z = 0; z < size[2]; ++z) {
      for (let y = 0; y < size[1]; ++y) {
        const r00 = n[0] * (Y.i0[y] + n[1] * Z.i0[z]);
        const r10 = n[0] * (Y.i1[y] + n[1] * Z.i0[z]);
        const r01 = n[0] * (Y.i0[y] + n[1] * Z.i1[z]);
        const r11 = n[0] * (Y.i1[y] + n[1] * Z.i1[z]);
        const ty = Y.t[y];
        const tz = Z.t[z];
        for (let x = b.lo[0] > 0 ? b.lo[0] - 1 : 0; x < Math.min(n[0], b.hi[0] + 1); ++x) row[x] = (1 - tz) * ((1 - ty) * signed[r00 + x] + ty * signed[r10 + x]) + tz * ((1 - ty) * signed[r01 + x] + ty * signed[r11 + x]);
        for (let x = 0; x < size[0]; ++x, ++o) if ((1 - X.t[x]) * row[X.i0[x]] + X.t[x] * row[X.i1[x]] > 0) data[o] = 1;
      }
    }
    return { lo, size, data };
  }
}

/** The piece of the scores above 0 holding voxel `seed` (or next to it); without a seed, the largest. Undefined when there is none. */
function pieceAt(scores: Float32Array, n: Vec3, seed: number | undefined): Uint8Array | undefined {
  const { labels, sizes } = pieces(Uint8Array.from(scores, (v) => (v > 0 ? 1 : 0)), n);
  let id = 0;
  if (seed === undefined) {
    for (let k = 1; k < sizes.length; ++k) if (id === 0 || sizes[k] > sizes[id]) id = k;
  } else {
    const p = [seed % n[0], Math.floor(seed / n[0]) % n[1], Math.floor(seed / (n[0] * n[1]))];
    let best = Infinity;
    for (let z = -2; z <= 2; ++z)
      for (let y = -2; y <= 2; ++y)
        for (let x = -2; x <= 2; ++x) {
          const q = [p[0] + x, p[1] + y, p[2] + z];
          if (q.some((v, k) => v < 0 || v >= n[k])) continue;
          const l = labels[q[0] + n[0] * (q[1] + n[1] * q[2])];
          const d = x * x + y * y + z * z;
          if (l && d < best) {
            best = d;
            id = l;
          }
        }
  }
  return id === 0 ? undefined : Uint8Array.from(labels, (l) => (l === id ? 1 : 0));
}

/** The middle of the longest stretch of a section's shape on the line where its axis `k` (0: u, 1: w) is `q`; undefined for one voxel or none. */
function longestRun(shape: Uint8Array, nu: number, nw: number, k: number, q: number): number | undefined {
  let best = 0;
  let end = 0;
  const length = k === 0 ? nw : nu;
  for (let i = 0, run = 0; i < length; ++i) {
    run = shape[k === 0 ? q + nu * i : i + nu * q] ? run + 1 : 0;
    if (run > best) {
      best = run;
      end = i;
    }
  }
  return best < 2 ? undefined : end - Math.floor(best / 2);
}

const clamp = (v: number, n: number) => Math.min(n - 1, Math.max(0, Math.round(v)));

/** The box round a mask's voxels (`hi` exclusive); undefined when empty. */
export function boundsOf(m: Uint8Array, n: Vec3): { lo: Vec3; hi: Vec3 } | undefined {
  const lo = [Infinity, Infinity, Infinity] as Vec3;
  const hi = [-1, -1, -1] as Vec3;
  for (let z = 0, i = 0; z < n[2]; ++z)
    for (let y = 0; y < n[1]; ++y)
      for (let x = 0; x < n[0]; ++x, ++i) {
        if (!m[i]) continue;
        if (x < lo[0]) lo[0] = x;
        if (x > hi[0]) hi[0] = x;
        if (y < lo[1]) lo[1] = y;
        if (y > hi[1]) hi[1] = y;
        if (z < lo[2]) lo[2] = z;
        if (z > hi[2]) hi[2] = z;
      }
  return hi[0] < 0 ? undefined : { lo, hi: hi.map((v) => v + 1) as Vec3 };
}
