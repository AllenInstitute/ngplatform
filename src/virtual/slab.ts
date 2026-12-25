/**
 * The brightest, darkest or mean value through a thick slab, computed as it
 * is viewed: each voxel of the output is taken over the voxels in front of
 * and behind it along one of the image's own axes, so a section across that
 * axis shows the slab round it.  The output keeps the image's grid and
 * levels.  The thickness is an odd number of the finest level's voxels; a
 * coarser level takes as many of its own as come nearest that, so it is a
 * preview (its voxels are averages already).  Served by chunkmirage's
 * engine as a view the page computes (`Engine.serve`, in ./computed.ts).
 */

export interface SlabSpec {
  /** The image's axis the slab is through. */
  axis: "x" | "y" | "z";
  /** Its thickness: voxels of the finest level, odd. */
  voxels: number;
  how: SlabValue;
}

export type SlabValue = "max" | "min" | "mean";

/** A whole chunk of numbers of the image's type (the mean's are float32). */
export type Numbers = { length: number; [i: number]: number };

/** Voxels of a level taken on each side: `factor` is how many of the finest level's one of its own is along the axis. */
export function slabReach(voxels: number, factor: number): number {
  return Math.max(0, Math.round((voxels - 1) / 2 / Math.max(1, factor)));
}

/**
 * `values` (n of them, `step` apart from `at`) taken over `reach` on each
 * side of the places from `from` to `to`, into `out` (from `into`, `step2`
 * apart).  At the image's ends the slab is what there is of it; a value that
 * is not a number is left out, and a slab of nothing else is not a number.
 */
function along(values: ArrayLike<number>, at: number, step: number, n: number, from: number, to: number, reach: number, how: SlabValue, out: Numbers, into: number, step2: number, queue: Int32Array): void {
  if (how === "mean") {
    let sum = 0;
    let count = 0;
    let bad = 0;
    const add = (i: number, sign: 1 | -1) => {
      const v = values[at + i * step];
      // An infinity in the sum could never be taken out again.
      if (Number.isNaN(v)) return;
      if (!Number.isFinite(v)) bad += sign;
      else sum += sign * v;
      count += sign;
    };
    for (let i = Math.max(0, from - reach); i < Math.min(n, from + reach); ++i) add(i, 1);
    for (let p = from; p < to; ++p) {
      if (p + reach < n) add(p + reach, 1);
      if (p - reach - 1 >= Math.max(0, from - reach)) add(p - reach - 1, -1);
      if (bad > 0) {
        let s = 0;
        for (let i = Math.max(0, p - reach); i <= Math.min(n - 1, p + reach); ++i) if (!Number.isNaN(values[at + i * step])) s += values[at + i * step];
        out[into + (p - from) * step2] = s / count;
      } else out[into + (p - from) * step2] = sum / count;
    }
    return;
  }
  // The places that can still be the greatest, their values falling: each is put in and taken out once, however thick the slab.
  let head = 0;
  let tail = 0;
  const sign = how === "max" ? 1 : -1;
  let next = Math.max(0, from - reach);
  for (let p = from; p < to; ++p) {
    for (; next <= Math.min(n - 1, p + reach); ++next) {
      const v = values[at + next * step];
      if (Number.isNaN(v)) continue;
      while (tail > head && sign * values[at + queue[tail - 1] * step] <= sign * v) --tail;
      queue[tail++] = next;
    }
    while (head < tail && queue[head] < p - reach) ++head;
    out[into + (p - from) * step2] = head < tail ? values[at + queue[head] * step] : Number.NaN;
  }
}

/**
 * Chunk `index` (of `chunk` voxels a side) of a level of `shape`, into
 * `out` (a whole chunk, 0 past the image's end): `read` gives the level's
 * values in a box [lo, hi), in C order.
 */
export async function slabChunk<T extends Numbers>(
  shape: number[],
  chunk: number[],
  index: number[],
  slab: { axis: number; reach: number; how: SlabValue },
  read: (lo: number[], hi: number[]) => Promise<ArrayLike<number>>,
  out: T,
): Promise<T> {
  const R = shape.length;
  const lo = index.map((i, k) => i * chunk[k]);
  const hi = lo.map((v, k) => Math.min(v + chunk[k], shape[k]));
  if (hi.some((v, k) => v <= lo[k])) return out;
  const { axis, reach, how } = slab;
  const from = lo.slice();
  const to = hi.slice();
  from[axis] = Math.max(0, lo[axis] - reach);
  to[axis] = Math.min(shape[axis], hi[axis] + reach);
  const values = await read(from, to);
  const strides = (size: number[]) => size.map((_, d) => size.slice(d + 1).reduce((n, s) => n * s, 1));
  const size = to.map((v, d) => v - from[d]);
  const s = strides(size);
  const cs = strides(chunk);
  const others = shape.map((_, d) => d).filter((d) => d !== axis);
  const lines = others.reduce((n, d) => n * size[d], 1);
  const queue = new Int32Array(size[axis]);
  for (let line = 0; line < lines; ++line) {
    let rest = line;
    let at = 0;
    let into = 0;
    for (let k = R - 2; k >= 0; --k) {
      const d = others[k];
      const c = rest % size[d];
      rest = (rest - c) / size[d];
      at += c * s[d];
      into += c * cs[d];
    }
    along(values, at, s[axis], size[axis], lo[axis] - from[axis], hi[axis] - from[axis], reach, how, out, into, cs[axis], queue);
  }
  return out;
}
