/**
 * Whether an image's directions are read the right way, from the data
 * alone. Files mostly do not say in which order a tensor's components come,
 * which spherical-harmonic basis was used, or whether an axis is mirrored
 * (a common gradient-table mistake), and a wrong guess still draws glyphs.
 * Two facts tell:
 *
 * - A tensor's axes and a fibre ODF's values cannot be negative. Read in the
 *   wrong order or basis, many are.
 * - Fibres run on: stepping from a voxel along its own direction, the next
 *   voxel's direction is much the same. With an axis mirrored the step
 *   leaves the bundle. (The idea of MRtrix's dwigradcheck and of the fibre
 *   coherence index, Schilling et al. 2019.)
 *
 * A block of voxels is enough. Where no reading stands out (one straight
 * bundle, a field symmetric about an axis), it says so. Plain code: the
 * worker runs it.
 */
import { basisAtSphere, type GlyphOptions } from "./glyphs.js";
import { evaluate, lmaxOf, quadraticForms, SH_BASES, type ShBasis } from "./sh.js";
import { strengthOf } from "./shader.js";
import { icosphere } from "./sphere.js";
import { eigenSymmetric, TENSOR_ORDERS, type TensorOrder, tensorMatrix } from "./tensor.js";

/** A whole box of voxels, x fastest. */
export interface Block {
  size: [number, number, number];
  values: ArrayLike<number>;
  components: number;
  /** Voxel to RAS, row-major 4 × 4 (its linear part is used). */
  voxelToRas: ArrayLike<number>;
}

export type Flips = [boolean, boolean, boolean];

export interface CheckResult {
  /**
   * How much is negative (0 to 1) in each tensor order or basis: of the
   * tensors, those with a negative axis; of the ODFs, the share of their
   * surface's size that is below zero. Empty for vectors.
   */
  negative: { reading: TensorOrder | ShBasis; share: number }[];
  /** The order or basis read now, and the one that fits better, if one clearly does. */
  reading?: TensorOrder | ShBasis;
  better?: TensorOrder | ShBasis;
  /** How well directions run on from voxel to voxel (0 to 1) with no axis mirrored, and with x, y or z (on top of the flips set now), in the better reading. */
  runsOn: { none: number; x: number; y: number; z: number };
  /** The axis to mirror, if doing so clearly makes the directions run on better. */
  mirror?: "x" | "y" | "z";
  /** Voxels with directions that were looked at. */
  voxels: number;
}

/** A reading is only called better by this much: less is chance. */
const NEGATIVE_LESS = 0.6;
const RUNS_ON_MORE = 1.04;

const anything = (b: Block, i: number) => {
  for (let c = 0; c < b.components; ++c) {
    const v = b.values[i * b.components + c];
    if (v !== v) return false;
    if (v !== 0) return true;
  }
  return false;
};

/** The voxels most directional, at most `most`, spread over the block. */
function strongest(b: Block, options: GlyphOptions, most: number): number[] {
  const n = b.size[0] * b.size[1] * b.size[2];
  const found: { i: number; s: number }[] = [];
  for (let i = 0; i < n; ++i) if (anything(b, i)) found.push({ i, s: strengthOf(b.values, i * b.components, b.components, options) });
  found.sort((x, y) => y.s - x.s);
  const top = found.slice(0, Math.ceil(found.length / 2));
  const step = Math.max(1, top.length / most);
  return Array.from({ length: Math.min(most, top.length) }, (_, k) => top[Math.floor(k * step)].i);
}

/** For each tensor order, or each basis: how much of the block is negative read so. */
function negatives(b: Block, options: GlyphOptions): CheckResult["negative"] {
  if (options.kind === "tensor") {
    const n = b.size[0] * b.size[1] * b.size[2];
    return TENSOR_ORDERS.map(([order]) => {
      let some = 0;
      let bad = 0;
      for (let i = 0; i < n; ++i) {
        if (!anything(b, i)) continue;
        const e = eigenSymmetric(tensorMatrix(b.values, i * b.components, order)).values;
        some++;
        if (e[2] < -1e-3 * Math.abs(e[0])) bad++;
      }
      return { reading: order, share: some === 0 ? 0 : bad / some };
    });
  }
  const lmax = lmaxOf(b.components);
  if (options.kind !== "sh" || lmax === undefined || lmax < 2) return [];
  const some = strongest(b, options, 2000);
  const sphere = icosphere(2);
  const row = new Float32Array(sphere.count);
  // MRtrix 0.2's basis is MRtrix3's with most terms smaller, so it is always the smoother and looks better whichever it was: not offered.
  return SH_BASES.filter(([basis]) => basis !== "tournier07-legacy" || basis === options.basis).map(([basis]) => {
    const m = basisAtSphere(basis, lmax, 2, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    let sum = 0;
    for (const i of some) {
      evaluate(m, b.components, b.values, i * b.components, row);
      let below = 0;
      let all = 0;
      for (const v of row) {
        all += Math.abs(v);
        if (v < 0) below -= v;
      }
      sum += all > 0 ? below / all : 0;
    }
    return { reading: basis, share: some.length === 0 ? 0 : sum / some.length };
  });
}

/** Each voxel's principal direction in the data's frame, and a weight 0 to 1 (0: none). */
function principals(b: Block, options: GlyphOptions): { d: Float32Array; w: Float32Array } {
  const n = b.size[0] * b.size[1] * b.size[2];
  const d = new Float32Array(3 * n);
  const w = new Float32Array(n);
  const forms = options.kind === "sh" ? quadraticForms(options.basis) : [];
  const m = new Float64Array(9);
  for (let i = 0; i < n; ++i) {
    if (!anything(b, i)) continue;
    const o = i * b.components;
    if (options.kind === "vector" || options.kind === "peaks") {
      const length = Math.hypot(b.values[o], b.values[o + 1], b.values[o + 2]);
      if (!(length > 0)) continue;
      for (let r = 0; r < 3; ++r) d[3 * i + r] = b.values[o + r] / length;
      w[i] = length;
      continue;
    }
    if (options.kind === "tensor") tensorMatrix(b.values, o, options.tensorOrder, m);
    else {
      m.fill(0);
      forms.forEach((q, k) => {
        for (let j = 0; j < 9; ++j) m[j] += b.values[o + 1 + k] * q[j];
      });
    }
    const e = eigenSymmetric(m);
    d.set(e.vectors.subarray(0, 3), 3 * i);
    w[i] = options.kind === "tensor" ? strengthOf(b.values, o, b.components, options) : e.values[0] - e.values[1];
  }
  // Weights up to 1, the strongest few alike.
  const sorted = w.filter((v) => v > 0).sort();
  const high = sorted[Math.floor(0.95 * (sorted.length - 1))] ?? 0;
  if (high > 0) for (let i = 0; i < n; ++i) w[i] = Math.min(1, w[i] / high);
  return { d, w };
}

/** How well directions run on: over neighbours that lie along both voxels' directions, how alike those are. */
function runsOn(b: Block, d: Float32Array, w: Float32Array, toData: number[]): number {
  const [nx, ny, nz] = b.size;
  const n = nx * ny * nz;
  // The directions in RAS.
  const r = new Float32Array(3 * n);
  for (let i = 0; i < n; ++i) for (let c = 0; c < 3; ++c) r[3 * i + c] = toData[c] * d[3 * i] + toData[3 + c] * d[3 * i + 1] + toData[6 + c] * d[3 * i + 2];
  const near = Math.cos((35 * Math.PI) / 180);
  let sum = 0;
  let all = 0;
  for (let i = 0; i < n; ++i) all += w[i] * w[i];
  if (!(all > 0)) return 0;
  const m = b.voxelToRas;
  for (let oz = 0; oz <= 1; ++oz)
    for (let oy = -1; oy <= 1; ++oy)
      for (let ox = -1; ox <= 1; ++ox) {
        // One of each opposite pair of neighbours.
        if (oz * 9 + oy * 3 + ox <= 0) continue;
        const e = [0, 1, 2].map((k) => m[4 * k] * ox + m[4 * k + 1] * oy + m[4 * k + 2] * oz);
        const length = Math.hypot(e[0], e[1], e[2]);
        const [ex, ey, ez] = e.map((v) => v / length);
        const step = ox + nx * (oy + ny * oz);
        for (let z = 0; z < nz - oz; ++z)
          for (let y = Math.max(0, -oy); y < ny - Math.max(0, oy); ++y)
            for (let x = Math.max(0, -ox); x < nx - Math.max(0, ox); ++x) {
              const i = x + nx * (y + ny * z);
              const j = i + step;
              if (w[i] < 0.05 || w[j] < 0.05) continue;
              const a = Math.abs(r[3 * i] * ex + r[3 * i + 1] * ey + r[3 * i + 2] * ez);
              if (a <= near) continue;
              const c = Math.abs(r[3 * j] * ex + r[3 * j + 1] * ey + r[3 * j + 2] * ez);
              if (c <= near) continue;
              const same = r[3 * i] * r[3 * j] + r[3 * i + 1] * r[3 * j + 1] + r[3 * i + 2] * r[3 * j + 2];
              sum += (w[i] * w[j] * (a - near) * (c - near) * same * same) / (1 - near) ** 2;
            }
      }
  return sum / all;
}

/** Looks at a block read as `options` says, and at the other ways it could be read. */
export function checkReading(b: Block, options: GlyphOptions): CheckResult {
  const negative = negatives(b, options);
  const reading = options.kind === "tensor" ? options.tensorOrder : options.kind === "sh" ? options.basis : undefined;
  const now = negative.find((n) => n.reading === reading);
  const best = negative.reduce<CheckResult["negative"][number] | undefined>((a, n) => (a === undefined || n.share < a.share - 1e-6 ? n : a), now);
  const better = now !== undefined && best !== undefined && best.share < NEGATIVE_LESS * now.share && now.share - best.share > 0.02 ? best.reading : undefined;
  const used: GlyphOptions =
    better === undefined ? options : options.kind === "tensor" ? { ...options, tensorOrder: better as TensorOrder } : { ...options, basis: better as ShBasis };
  const { d, w } = principals(b, used);
  // Mirroring one of the data's axes negates that row of RAS -> data.
  const with_ = (k: number) => runsOn(b, d, w, options.toData.map((v, i) => (Math.floor(i / 3) === k ? -v : v)));
  const scores = { none: with_(-1), x: with_(0), y: with_(1), z: with_(2) };
  const top = (["x", "y", "z"] as const).reduce((a, k) => (scores[k] > scores[a] ? k : a), "x");
  return {
    negative,
    ...(reading === undefined ? {} : { reading }),
    ...(better === undefined ? {} : { better }),
    runsOn: scores,
    ...(scores[top] > RUNS_ON_MORE * scores.none ? { mirror: top } : {}),
    voxels: w.reduce((s, v) => s + (v > 0 ? 1 : 0), 0),
  };
}
