/**
 * One row of measurements per object of a numbered label image: size, shape
 * and an image's brightness in it.  The same rules, and so the same numbers,
 * as the block runner's `describe_objects` (src/blockrunner/measure.py says
 * how each is worked out); there for images of any size, here for what the
 * page can read.  Everything is added up in whole numbers block by block, so
 * the way the image is cut changes nothing.  Plain code, run in
 * ./measure_worker.ts, tested without one.
 */

/** The window a surface's direction is taken from, in voxels: its radius, and how fast voxels count less. */
const REACH = 3.5;
const FADE = 1.25;
/** A cosine of 1, in whole numbers. */
const ONE = 2 ** 20;
/** How deep, in voxels, an object is followed for its thickness. */
export const THICKNESS = 16;
/** Voxels around a block that measuring reads. */
export const marginOf = (thickness: number) => Math.max(4, thickness > 0 ? thickness + 1 : 0);

/** The axes from slowest to fastest, as the job names them. */
const AXES = ["z", "y", "x"] as const;

/** Voxels around the face of a voxel towards `axis`, `sign`: steps from that voxel, and from the face's middle times their weight; and what a plane's slope is divided by.  `flat`: a 2-D image. */
function windowOf(axis: number, sign: number, flat: boolean) {
  const r = Math.ceil(REACH + 0.5);
  const steps: number[][] = [];
  const weighted: number[][] = [];
  const spread = [0, 0, 0];
  for (let z = flat ? 0 : -r; z <= (flat ? 0 : r); ++z) {
    for (let y = -r; y <= r; ++y) {
      for (let x = -r; x <= r; ++x) {
        const o = [z, y, x];
        o[axis] -= 0.5 * sign;
        const q = o[0] * o[0] + o[1] * o[1] + o[2] * o[2];
        if (q > REACH * REACH) continue;
        const w = Math.exp(-q / (2 * FADE * FADE));
        steps.push([z, y, x]);
        weighted.push(o.map((v) => v * w));
        o.forEach((v, d) => (spread[d] += v * w * v));
      }
    }
  }
  return { steps, weighted, spread };
}

/** An object's totals so far. */
class Total {
  voxels = 0;
  /** Its first voxel seen: positions are added up from here, so that their squares stay exact. */
  readonly from: number[];
  readonly min: number[];
  readonly max: number[];
  readonly sum = [0, 0, 0];
  /** zz, zy, zx, yy, yx, xx. */
  readonly square = [0, 0, 0, 0, 0, 0];
  readonly faces = [0, 0, 0];
  depth = 0;
  edge = 0;
  valued = 0;
  valueSum = 0n;
  valueSquare = 0n;
  valueMin = Infinity;
  valueMax = -Infinity;
  constructor(at: number[]) {
    this.from = at;
    this.min = [...at];
    this.max = [...at];
  }
}

export interface Options {
  /** The label image's size in voxels, x first. */
  size: readonly number[];
  /** A voxel's sides in µm, x first; undefined when no unit is known: lengths are then in voxels. */
  voxel?: readonly number[];
  thickness: number;
  /** The image holds whole numbers, added up as they are; else decimal ones, in steps of `step`. */
  whole?: boolean;
  step?: number;
}

/** The image has values too large to add up exactly in steps this fine. */
export class LargerStep extends Error {}

export const FINE_STEP = 2 ** -16;

export class Measurer {
  private readonly totals = new Map<number, Total>();
  private readonly flat: boolean;
  private readonly sides: number[];
  private readonly windows: { axis: number; sign: number; steps: number[][]; weighted: Float64Array; spread: number[] }[] = [];
  private valued = false;

  constructor(private readonly options: Options) {
    this.flat = options.size[2] === 1;
    const v = options.voxel ?? [1, 1, 1];
    const least = this.flat ? Math.min(v[0], v[1]) : Math.min(...v);
    // Slowest axis first; proportions alone.
    this.sides = [v[2] / least, v[1] / least, v[0] / least];
    for (let axis = this.flat ? 1 : 0; axis < 3; ++axis) {
      for (const sign of [1, -1]) {
        const { steps, weighted, spread } = windowOf(axis, sign, this.flat);
        this.windows.push({ axis, sign, steps, weighted: Float64Array.from(weighted.flat()), spread });
      }
    }
  }

  get objects(): number {
    return this.totals.size;
  }

  /**
   * Adds the voxels from `lo` to `hi` (x first).  `labels` is that block with
   * `margin` voxels more on every side, x fastest; what is outside the
   * image is not a number there.  `values`: the image's, of the block alone.
   */
  add(lo: readonly number[], hi: readonly number[], labels: ArrayLike<number>, margin: number, values?: ArrayLike<number>): void {
    const [nx, ny, nz] = [0, 1, 2].map((k) => hi[k] - lo[k] + 2 * margin);
    // An empty rim, so that no walk leaves the array.
    const [wx, wy, wz] = [nx + 2, ny + 2, nz + 2];
    const lab = new Int32Array(wx * wy * wz);
    const known = new Map<number, number>();
    const ids: number[] = [];
    let last = 0;
    let lastLocal = 0;
    let i = 0;
    for (let z = 0; z < nz; ++z) {
      for (let y = 0; y < ny; ++y) {
        let at = 1 + wx * (y + 1 + wy * (z + 1));
        for (let x = 0; x < nx; ++x, ++i, ++at) {
          const id = labels[i];
          if (!(id > 0)) continue;
          if (id !== last) {
            last = id;
            let local = known.get(id);
            if (local === undefined) {
              local = ids.push(id);
              known.set(id, local);
            }
            lastLocal = local;
          }
          lab[at] = lastLocal;
        }
      }
    }
    if (ids.length === 0) return;
    const step = [wx * wy, wx, 1];
    const { thickness } = this.options;
    const depth = thickness > 0 ? this.depths(lab, step, thickness) : undefined;
    const reach = thickness > 0 ? (thickness * Math.min(...(this.flat ? this.sides.slice(1) : this.sides))) ** 2 : 0;
    const windows = this.windows.map((w) => ({ ...w, next: w.sign * step[w.axis], jumps: Int32Array.from(w.steps, (s) => s[0] * step[0] + s[1] * step[1] + s[2] * step[2]) }));
    const { sides, options } = this;
    const { size } = options;
    // This block's sums, by object, from the block's first voxel: small enough to be exact.
    const K = ids.length + 1;
    const n = new Float64Array(K);
    const sums = new Float64Array(9 * K);
    const faces = new Float64Array(3 * K);
    const low = new Int32Array(3 * K).fill(0x7fffffff);
    const high = new Int32Array(3 * K).fill(-1);
    const deep = new Float64Array(K);
    const edge = new Uint8Array(K);
    const [vn, vs, hh, hl, ll] = Array.from({ length: 5 }, () => new Float64Array(K));
    const vmin = new Float64Array(K).fill(Infinity);
    const vmax = new Float64Array(K).fill(-Infinity);
    const { whole } = options;
    const per = whole ? 1 : 1 / (options.step ?? FINE_STEP);
    const [cx, cy, cz] = [0, 1, 2].map((k) => hi[k] - lo[k]);
    let c = 0;
    for (let z = 0; z < cz; ++z) {
      for (let y = 0; y < cy; ++y) {
        let at = 1 + margin + wx * (y + 1 + margin + wy * (z + 1 + margin));
        for (let x = 0; x < cx; ++x, ++at, ++c) {
          const o = lab[at];
          if (o === 0) continue;
          ++n[o];
          const p = [z, y, x];
          const s = 9 * o;
          sums[s] += z;
          sums[s + 1] += y;
          sums[s + 2] += x;
          sums[s + 3] += z * z;
          sums[s + 4] += z * y;
          sums[s + 5] += z * x;
          sums[s + 6] += y * y;
          sums[s + 7] += y * x;
          sums[s + 8] += x * x;
          for (let d = 0; d < 3; ++d) {
            if (p[d] < low[3 * o + d]) low[3 * o + d] = p[d];
            if (p[d] > high[3 * o + d]) high[3 * o + d] = p[d];
          }
          const [X, Y, Z] = [lo[0] + x, lo[1] + y, lo[2] + z];
          if (X === 0 || Y === 0 || X === size[0] - 1 || Y === size[1] - 1 || (!this.flat && (Z === 0 || Z === size[2] - 1))) edge[o] = 1;
          for (const w of windows) {
            if (lab[at + w.next] === o) continue;
            let [a, b, e] = [0, 0, 0];
            const { jumps, weighted, spread, axis } = w;
            for (let g = 0; g < jumps.length; ++g) {
              if (lab[at + jumps[g]] !== o) continue;
              a += weighted[3 * g];
              b += weighted[3 * g + 1];
              e += weighted[3 * g + 2];
            }
            a = this.flat ? 0 : a / spread[0] / sides[0];
            b = b / spread[1] / sides[1];
            e = e / spread[2] / sides[2];
            const total = a * a + b * b + e * e;
            const cos = total > 0 ? Math.abs(axis === 0 ? a : axis === 1 ? b : e) / Math.sqrt(total) : 1;
            faces[3 * o + axis] += Math.floor(cos * ONE + 0.5);
          }
          if (depth !== undefined) {
            const d = depth[at] <= reach ? depth[at] : Infinity;
            if (d > deep[o]) deep[o] = d;
          }
          if (values !== undefined) {
            const v = values[c];
            // Outside the image, or no number: not counted.
            if (!Number.isFinite(v)) continue;
            const q = whole ? v : Math.floor(v * per + 0.5);
            if (Math.abs(q) >= 2 ** 31) throw new LargerStep("the image has values too large to add up exactly in steps this fine");
            ++vn[o];
            vs[o] += q;
            const h = Math.floor(q / 65536);
            const l = q - h * 65536;
            hh[o] += h * h;
            hl[o] += 2 * h * l;
            ll[o] += l * l;
            if (v < vmin[o]) vmin[o] = v;
            if (v > vmax[o]) vmax[o] = v;
          }
        }
      }
    }
    if (values !== undefined) this.valued = true;
    const start = [lo[2], lo[1], lo[0]];
    ids.forEach((id, k) => {
      const o = k + 1;
      if (n[o] === 0) return;
      let t = this.totals.get(id);
      const first = [0, 1, 2].map((d) => start[d] + low[3 * o + d]);
      if (t === undefined) this.totals.set(id, (t = new Total(first)));
      // From the block's first voxel to the object's.
      const by = start.map((v, d) => v - t.from[d]);
      const s = Array.from(sums.subarray(9 * o, 9 * o + 9));
      let at = 0;
      for (let p = 0; p < 3; ++p) {
        for (let q = p; q < 3; ++q, ++at) t.square[at] += s[3 + at] + by[p] * s[q] + by[q] * s[p] + n[o] * by[p] * by[q];
      }
      for (let d = 0; d < 3; ++d) {
        t.sum[d] += s[d] + n[o] * by[d];
        t.min[d] = Math.min(t.min[d], first[d]);
        t.max[d] = Math.max(t.max[d], start[d] + high[3 * o + d]);
        t.faces[d] += faces[3 * o + d];
      }
      t.voxels += n[o];
      t.depth = Math.max(t.depth, deep[o]);
      t.edge |= edge[o];
      if (vn[o] === 0) return;
      t.valued += vn[o];
      t.valueSum += BigInt(vs[o]);
      t.valueSquare += (BigInt(hh[o]) << 32n) + (BigInt(hl[o]) << 16n) + BigInt(ll[o]);
      t.valueMin = Math.min(t.valueMin, vmin[o]);
      t.valueMax = Math.max(t.valueMax, vmax[o]);
    });
  }

  /** The squared distance from each voxel to the nearest of another number, followed at most `reach` voxels along each axis; farther: infinite. */
  private depths(lab: Int32Array, step: number[], reach: number): Float64Array {
    let far = new Float64Array(lab.length).fill(Infinity);
    for (let axis = this.flat ? 1 : 0; axis < 3; ++axis) {
      const old = far;
      far = old.slice();
      const side = this.sides[axis];
      for (const by of [step[axis], -step[axis]]) {
        for (let i = 0; i < lab.length; ++i) {
          const o = lab[i];
          if (o === 0) continue;
          let best = far[i];
          for (let j = 1, to = i + by; j <= reach; ++j, to += by) {
            const d = (j * side) ** 2;
            // Farther ones only add to it.
            if (d >= best) break;
            const same = lab[to] === o;
            const v = same ? old[to] + d : d;
            if (v < best) best = v;
            if (!same) break;
          }
          far[i] = best;
        }
      }
    }
    return far;
  }

  /** The table: objects by number (`labels`: what the numbers read stand for); its columns as the job names them. */
  finish(labels?: readonly bigint[]): Measured {
    const { voxel, thickness, step, whole } = this.options;
    const real = (n: number) => labels?.[n] ?? BigInt(n);
    const known = [...this.totals].map(([n, total]) => ({ id: real(n), total })).sort((a, b) => (a.id < b.id ? -1 : 1));
    const all = known.map((o) => o.total);
    const k = this.flat ? 2 : 3;
    const used = this.flat ? [1, 2] : [0, 1, 2];
    const v = voxel ?? [1, 1, 1];
    const sides = [v[2], v[1], v[0]];
    const product = used.reduce((p, d) => p * sides[d], 1);
    const u = voxel === undefined ? "" : "_um";
    const columns = new Map<string, Float64Array>();
    const put = (name: string, of: (t: Total, i: number) => number) => columns.set(name, Float64Array.from(all, of));
    put("voxels", (t) => t.voxels);
    for (const d of used) put(AXES[d], (t) => t.from[d] + t.sum[d] / t.voxels);
    if (voxel !== undefined) put(`size_um${k}`, (t) => t.voxels * product);
    for (const d of used) {
      put(`${AXES[d]}_min`, (t) => t.min[d]);
      put(`${AXES[d]}_max`, (t) => t.max[d]);
    }
    put("at_edge", (t) => t.edge);
    const area = all.map((t) => used.reduce((s, d) => s + (t.faces[d] / ONE) * (product / sides[d]), 0));
    put(this.flat ? `outline${u}` : `surface${u}${u === "" ? "" : "2"}`, (_t, i) => area[i]);
    put("roundness", (t, i) => (this.flat ? 2 * Math.sqrt(Math.PI * t.voxels * product) : Math.PI ** (1 / 3) * (6 * t.voxels * product) ** (2 / 3)) / area[i]);
    const axes = all.map((t) => principal(t, sides, used));
    (this.flat ? ["long", "short"] : ["long", "mid", "short"]).forEach((name, i) => put(`axis_${name}${u}`, (_t, o) => 2 * Math.sqrt((k + 2) * axes[o].lengths[i])));
    used.forEach((d, i) => put(`long_${AXES[d]}`, (_t, o) => axes[o].long[i]));
    const least = Math.min(...used.map((d) => sides[d]));
    if (thickness > 0) put(`thickness${u}`, (t) => (Number.isFinite(t.depth) ? 2 * Math.sqrt(t.depth) * least : NaN));
    if (this.valued) {
      const s = whole ? 1 : (step ?? FINE_STEP);
      put("value_mean", (t) => (t.valued === 0 ? NaN : (Number(t.valueSum) / t.valued) * s));
      put("value_sd", (t) => (t.valued === 0 ? NaN : Math.sqrt(Number(BigInt(t.valued) * t.valueSquare - t.valueSum * t.valueSum) / (t.valued * Math.max(t.valued - 1, 1))) * s));
      put("value_min", (t) => (t.valued === 0 ? NaN : t.valueMin));
      put("value_max", (t) => (t.valued === 0 ? NaN : t.valueMax));
      put("value_range", (t) => (t.valued === 0 ? NaN : t.valueMax - t.valueMin));
      put("value_sum", (t) => (t.valued === 0 ? NaN : Number(t.valueSum) * s));
      if (all.some((t) => t.valued < t.voxels)) put("value_voxels", (t) => t.valued);
    }
    return { ids: BigUint64Array.from(known, (o) => o.id), columns };
  }
}

export interface Measured {
  ids: BigUint64Array;
  columns: Map<string, Float64Array>;
}

/** The variances along an object's own axes, the largest first (each voxel a small box), and the direction of the first. */
function principal(t: Total, sides: number[], used: number[]): { lengths: number[]; long: number[] } {
  const n = t.voxels;
  const at = (p: number, q: number) => [0, 1, 2, 1, 3, 4, 2, 4, 5][3 * p + q];
  const m = used.map((p) =>
    used.map((q) => {
      // Exactly: the difference of two large products.
      const x = Number(BigInt(n) * BigInt(t.square[at(p, q)]) - BigInt(t.sum[p]) * BigInt(t.sum[q]));
      return (x / (n * n) + (p === q ? 1 / 12 : 0)) * sides[p] * sides[q];
    }),
  );
  const { values, vectors } = eigen(m);
  const order = values.map((_v, i) => i).sort((a, b) => values[b] - values[a]);
  const long = vectors.map((row) => row[order[0]]);
  // A direction and its opposite are one.
  const first = long.find((v) => Math.abs(v) > 1e-9) ?? 1;
  return { lengths: order.map((i) => values[i]), long: long.map((v) => v * Math.sign(first)) };
}

/** Eigenvalues and (in columns) eigenvectors of a small symmetric matrix, by Jacobi's rotations. */
export function eigen(given: number[][]): { values: number[]; vectors: number[][] } {
  const n = given.length;
  const m = given.map((r) => [...r]);
  const v = m.map((_, i) => m.map((_r, j) => Number(i === j)));
  const scale = Math.max(...m.map((r, i) => Math.abs(r[i])), Number.MIN_VALUE);
  for (let round = 0; round < 50; ++round) {
    let off = 0;
    for (let p = 0; p < n; ++p) {
      for (let q = p + 1; q < n; ++q) {
        off = Math.max(off, Math.abs(m[p][q]));
        if (Math.abs(m[p][q]) < 1e-300) continue;
        const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; ++k) [m[k][p], m[k][q]] = [c * m[k][p] - s * m[k][q], s * m[k][p] + c * m[k][q]];
        for (let k = 0; k < n; ++k) [m[p][k], m[q][k]] = [c * m[p][k] - s * m[q][k], s * m[p][k] + c * m[q][k]];
        for (let k = 0; k < n; ++k) [v[k][p], v[k][q]] = [c * v[k][p] - s * v[k][q], s * v[k][p] + c * v[k][q]];
      }
    }
    if (off <= 1e-15 * scale) break;
  }
  return { values: m.map((r, i) => r[i]), vectors: v };
}
