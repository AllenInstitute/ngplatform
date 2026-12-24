/**
 * The previews' arithmetic: a small patch of an image filtered as the
 * applied layer filters it.  Each filter here follows the Python the layer
 * runs (SciPy's gaussian_filter and median_filter, chunkmirage's threshold,
 * the plugin's own code in pipeline.ts) on the same voxels of the same
 * level, so the numbers agree to rounding; tests/preview.test.ts holds them
 * to SciPy's.  Only the patch is computed, not the block round it.
 *
 * And where a patch is: the voxels at the views' centre, in the plane and
 * the way up the first section shows them.
 */
import { bounded, type Step } from "./pipeline.js";

export type Three = [number, number, number];

/** A box of voxels as numbers, its axes in the array's order, the last fastest. */
export interface Block {
  data: Float32Array;
  shape: Three;
}

/** Part of a block: [lo, hi) along each axis, in the block's own voxels. */
export interface Box {
  lo: Three;
  hi: Three;
}

/** The voxels a step reads on each side of what it computes; undefined: not computed here (its own Python, or one that depends on whole chunks). */
export function marginOf(step: Step): number | undefined {
  const s = bounded(step);
  switch (s.kind) {
    case "gaussian":
    case "sharpen":
    case "flatten":
      return Math.ceil(3 * s.sigma);
    case "edges":
      return Math.ceil(3 * s.sigma) + 1;
    case "median":
      return s.radius;
    case "threshold":
      return 0;
    default:
      return undefined;
  }
}

/** SciPy's Gaussian kernel, one side with its middle first (truncated at 3 sigma). */
function kernel(sigma: number): Float64Array {
  const radius = Math.floor(3 * sigma + 0.5);
  const w = Float64Array.from({ length: radius + 1 }, (_, i) => Math.exp((-0.5 / (sigma * sigma)) * i * i));
  let sum = w[0];
  for (let i = 1; i <= radius; i++) sum += 2 * w[i];
  return w.map((v) => v / sum);
}

/** `block` blurred over `box`, an axis at a time as SciPy does it (each pass rounded to float32); the block must reach the kernel's radius beyond the box. */
export function blur(block: Block, box: Box, sigma: number): Block {
  const w = kernel(sigma);
  const r = w.length - 1;
  let { data, shape } = block;
  for (let axis = 0; axis < 3; axis++) {
    // The axes done are cut to the box, the others still whole.
    const n: Three = [...shape];
    n[axis] = box.hi[axis] - box.lo[axis];
    const out = new Float32Array(n[0] * n[1] * n[2]);
    const stride = axis === 0 ? shape[1] * shape[2] : axis === 1 ? shape[2] : 1;
    let at = 0;
    for (let i = 0; i < n[0]; i++)
      for (let j = 0; j < n[1]; j++) {
        const row = ((axis === 0 ? i + box.lo[0] : i) * shape[1] + (axis === 1 ? j + box.lo[1] : j)) * shape[2] + (axis === 2 ? box.lo[2] : 0);
        for (let k = 0; k < n[2]; k++) {
          const p = row + k;
          let sum = data[p] * w[0];
          for (let d = r; d > 0; d--) sum += (data[p - d * stride] + data[p + d * stride]) * w[d];
          out[at++] = sum;
        }
      }
    data = out;
    shape = n;
  }
  return { data, shape };
}

/** The voxels of `box`. */
export function crop({ data, shape }: Block, { lo, hi }: Box): Float32Array {
  const out = new Float32Array((hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]));
  let at = 0;
  for (let i = lo[0]; i < hi[0]; i++)
    for (let j = lo[1]; j < hi[1]; j++) {
      const row = (i * shape[1] + j) * shape[2];
      out.set(data.subarray(row + lo[2], row + hi[2]), at);
      at += hi[2] - lo[2];
    }
  return out;
}

/** The middle one of `v`'s first `n` values (n odd), by partition; `v` is rearranged. */
function middle(v: Float32Array, n: number): number {
  const k = (n - 1) >> 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const pivot = v[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (v[i] < pivot) i++;
      while (v[j] > pivot) j--;
      if (i <= j) {
        const t = v[i];
        v[i++] = v[j];
        v[j--] = t;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else break;
  }
  return v[k];
}

/** `step`'s result over `box`; the block must reach `marginOf(step)` beyond it.  Undefined when the step is not computed here. */
export function filterPatch(block: Block, box: Box, step: Step): Float32Array | undefined {
  const s = bounded(step);
  const { lo, hi } = box;
  switch (s.kind) {
    case "gaussian":
      return blur(block, box, s.sigma).data;
    case "sharpen":
    case "flatten": {
      const v = crop(block, box);
      const smooth = blur(block, box, s.sigma).data;
      const amount = Math.fround(s.amount);
      for (let i = 0; i < v.length; i++) v[i] = s.kind === "flatten" ? v[i] - smooth[i] : v[i] + Math.fround(amount * Math.fround(v[i] - smooth[i]));
      return v;
    }
    case "edges": {
      const wide: Box = { lo: [lo[0] - 1, lo[1] - 1, lo[2] - 1], hi: [hi[0] + 1, hi[1] + 1, hi[2] + 1] };
      const { data, shape } = blur(block, wide, s.sigma);
      const [sz, sy] = [shape[1] * shape[2], shape[2]];
      const out = new Float32Array((hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]));
      let at = 0;
      for (let i = 1; i < shape[0] - 1; i++)
        for (let j = 1; j < shape[1] - 1; j++)
          for (let k = 1; k < shape[2] - 1; k++) {
            const p = i * sz + j * sy + k;
            out[at++] = Math.hypot((data[p + sz] - data[p - sz]) / 2, (data[p + sy] - data[p - sy]) / 2, (data[p + 1] - data[p - 1]) / 2);
          }
      return out;
    }
    case "median": {
      const r = s.radius;
      const side = 2 * r + 1;
      const cube = new Float32Array(side ** 3);
      const out = new Float32Array((hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]));
      let at = 0;
      for (let i = lo[0]; i < hi[0]; i++)
        for (let j = lo[1]; j < hi[1]; j++)
          for (let k = lo[2]; k < hi[2]; k++) {
            let n = 0;
            for (let a = i - r; a <= i + r; a++)
              for (let b = j - r; b <= j + r; b++) {
                const row = (a * block.shape[1] + b) * block.shape[2] + k - r;
                for (let c = 0; c < side; c++) cube[n++] = block.data[row + c];
              }
            out[at++] = middle(cube, n);
          }
      return out;
    }
    case "threshold": {
      const v = crop(block, box);
      const below = Number.isFinite(s.high) ? s.high : Number.POSITIVE_INFINITY;
      for (let i = 0; i < v.length; i++) v[i] = v[i] >= s.low && v[i] < below ? 1 : 0;
      return v;
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------- values

/** The values below which `fractions` of `data` lie (NaN and infinities left out). */
export function percentiles(data: Float32Array, fractions: number[]): number[] {
  const v = data.filter((x) => Number.isFinite(x)).sort();
  return fractions.map((f) => (v.length === 0 ? Number.NaN : v[Math.min(v.length - 1, Math.max(0, Math.round(f * (v.length - 1))))]));
}

/** `v` to three significant figures: a value to start a setting from. */
const tidy = (v: number) => Number(v.toPrecision(3));

/** The value that best splits `data` in two (Otsu's: the least spread within the two parts), over 256 bins; NaN for a constant. */
export function splitValue(data: Float32Array): number {
  let [lo, hi] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const v of data)
    if (Number.isFinite(v)) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  if (!(hi > lo)) return Number.NaN;
  const bins = new Float64Array(256);
  const scale = 255.999 / (hi - lo);
  let total = 0;
  let sum = 0;
  for (const v of data)
    if (Number.isFinite(v)) {
      const b = Math.floor((v - lo) * scale);
      bins[b]++;
      total++;
      sum += b;
    }
  let [below, sumBelow, best] = [0, 0, -1];
  let [first, last] = [0, 0];
  for (let b = 0; b < 255; b++) {
    below += bins[b];
    sumBelow += b * bins[b];
    if (below === 0 || below === total) continue;
    const between = below * (total - below) * (sumBelow / below - (sum - sumBelow) / (total - below)) ** 2;
    if (between > best * (1 + 1e-12)) [best, first, last] = [between, b, b];
    // As good all the way across a gap with nothing in it: the middle of the gap.
    else if (between >= best * (1 - 1e-12)) last = b;
  }
  return tidy(lo + ((first + last) / 2 + 1) / scale);
}

/**
 * The range a step's result is shown in, from its values in the patch:
 * undefined when it keeps the image's values (shown as the image is).
 */
export function rangeOf(step: Step, values: Float32Array | undefined): [number, number] | undefined {
  if (step.kind === "frangi") return [0, 0.3];
  if (step.kind === "threshold") return [0, 1];
  if (values === undefined || (step.kind !== "edges" && step.kind !== "flatten")) return undefined;
  const [low, high] = percentiles(values, step.kind === "edges" ? [0, 0.99] : [0.01, 0.99]);
  const from = step.kind === "edges" ? 0 : tidy(low);
  const to = tidy(high);
  return to > from ? [from, to] : undefined;
}

// ----------------------------------------------------------------- place

/** Where a patch lies: a box one voxel thick along the axis the section looks along, and how its rows and columns are drawn. */
export interface Place {
  box: Box;
  /** The array axes drawn across and down. */
  across: number;
  down: number;
  /** Drawn from its far end. */
  flipAcross: boolean;
  flipDown: boolean;
}

/** A patch's width and height, in its finest voxels. */
export const PATCH = 72;

/**
 * The patch round voxel `centre` of a level of `shape` voxels, each
 * `voxel` long: across the plane the section shows best, `screen[a]` being
 * how far (and which way: right, down) a step along array axis `a` goes on
 * screen.  Kept within the level, so all of it is image.
 */
export function placePatch(centre: readonly number[], shape: Three, voxel: readonly number[], screen: readonly (readonly [number, number])[], side = PATCH): Place {
  const reach = screen.map(([x, y]) => Math.hypot(x, y));
  // The section looks along the axis that moves least on screen (of equals, the first: z).
  const along = reach.indexOf(Math.min(...reach));
  const [a, b] = [0, 1, 2].filter((k) => k !== along);
  // Of the two others, the one that goes more sideways than the other is drawn across.
  const sideways = (k: number) => Math.abs(screen[k][0]) / (reach[k] || 1);
  const [across, down] = sideways(a) > sideways(b) ? [a, b] : [b, a];
  const finest = Math.min(voxel[across], voxel[down]);
  const lo: Three = [0, 0, 0];
  const hi: Three = [1, 1, 1];
  for (const k of [0, 1, 2]) {
    const n = k === along ? 1 : Math.min(shape[k], Math.max(1, Math.round((side * finest) / voxel[k])));
    const at = Math.min(shape[k] - 1, Math.max(0, Math.floor(centre[k])));
    lo[k] = Math.min(shape[k] - n, Math.max(0, at - (n >> 1)));
    hi[k] = lo[k] + n;
  }
  return { box: { lo, hi }, across, down, flipAcross: screen[across][0] < 0, flipDown: screen[down][1] < 0 };
}

/** A patch's values as greys (RGBA), `range` from black to white, turned as `place` says. */
export function paint(values: Float32Array, place: Place, range: readonly [number, number]): { pixels: Uint8ClampedArray; width: number; height: number } {
  const { lo, hi } = place.box;
  const n = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const stride = [n[1] * n[2], n[2], 1];
  const [width, height] = [n[place.across], n[place.down]];
  const pixels = new Uint8ClampedArray(4 * width * height);
  const scale = 255 / (range[1] - range[0] || 1);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const from = (place.flipDown ? height - 1 - y : y) * stride[place.down] + (place.flipAcross ? width - 1 - x : x) * stride[place.across];
      const p = 4 * (y * width + x);
      pixels[p] = pixels[p + 1] = pixels[p + 2] = (values[from] - range[0]) * scale;
      pixels[p + 3] = 255;
    }
  return { pixels, width, height };
}
