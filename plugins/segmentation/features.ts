/**
 * What a voxel looks like, for a classifier (./forest.ts): the image's value
 * there, and at each of several sizes its smoothed value, how much it stands
 * out (Laplacian of Gaussian, difference of Gaussians), how steep the image
 * is, and the eigenvalues of its structure tensor and of its Hessian: the
 * families of features ilastik uses, by its proportions.  All are the same
 * whichever way the object lies along the axes.  Pure; run in
 * ./classify_worker.ts.  The block runner's `classify_voxels` works them
 * out by the same rules.
 */

/** How voxels are looked at. */
export interface Eye {
  /** Sizes, as the σ of a Gaussian, in sides of the voxel's shortest side. */
  sizes: readonly number[];
  /** Each section (z) by itself. */
  flat: boolean;
  /** A voxel's sides over its shortest, x first. */
  sides: readonly [number, number, number];
}

/** The second smoothing, of the structure tensor, over the first; the smaller Gaussian of a difference over the larger. */
const OUTER = 0.5;
const SMALLER = 0.66;

export interface Kernel {
  /** From the middle outwards: `weights[t]` for the voxels t steps away on either side (of opposite sign for a first derivative). */
  weights: Float64Array;
  odd: boolean;
  /** Voxels between two that are looked at. */
  step: number;
}

/** A Gaussian of width `sigma` voxels, or its first or second derivative: exact for flat, sloping and bowl-shaped images however narrow it is. */
export function gaussian(sigma: number, order: 0 | 1 | 2 = 0, step = 1): Kernel {
  if (sigma === 0 && order === 0) return { weights: Float64Array.of(1), odd: false, step };
  const s = Math.max(0.05, sigma);
  const reach = Math.max(order === 0 ? 0 : 1, Math.floor(((3 + 0.5 * order) * s) / step + 0.5));
  const w = Float64Array.from({ length: reach + 1 }, (_, t) => {
    const x = t * step;
    const g = Math.exp(-(x * x) / (2 * s * s));
    return order === 0 ? g : order === 1 ? x * g : ((x * x) / (s * s) - 1) * g;
  });
  const total = (f: (t: number) => number) => w.reduce((sum, v, t) => sum + (t === 0 ? 1 : 2) * v * f(t), 0);
  if (order === 2) {
    const mean = total(() => 1) / (2 * reach + 1);
    for (let t = 0; t <= reach; ++t) w[t] -= mean;
  }
  const size = order === 0 ? total(() => 1) : order === 1 ? total((t) => t * step) : total((t) => (t * step) ** 2 / 2);
  for (let t = 0; t <= reach; ++t) w[t] /= size;
  return { weights: w, odd: order === 1, step };
}

const reachOf = (k: Kernel) => (k.weights.length - 1) * k.step;

/** The kernels of one size along one axis. */
function along(size: number, side: number, still: boolean) {
  const s = still ? 0 : size / side;
  // What is smoothed again is smooth already: a voxel in every so many is enough.
  const step = Math.max(1, Math.floor(s / 1.5));
  const outer = gaussian(s * OUTER, 0, step);
  /** Per side of the shortest, not per voxel. */
  const per = (k: Kernel, order: number): Kernel => ({ ...k, weights: k.weights.map((w) => w / side ** order) });
  const of = [gaussian(s), still ? undefined : per(gaussian(s, 1), 1), still ? undefined : per(gaussian(s, 2), 2)] as const;
  return { of, outer, less: gaussian(s * SMALLER), margin: Math.max(reachOf(of[2] ?? of[0]), reachOf(of[1] ?? of[0]) + reachOf(outer)) };
}

/** Voxels around a box that its features need, along x, y and z. */
export function marginsOf(eye: Eye): [number, number, number] {
  return [0, 1, 2].map((k) => Math.max(0, ...eye.sizes.map((s) => along(s, eye.sides[k], eye.flat && k === 2).margin))) as [number, number, number];
}

const PER_SIZE = ["smooth", "blob", "steep", "ring"];

/** The features' names, in the order they come. */
export function featureNames(eye: Pick<Eye, "sizes" | "flat">): string[] {
  const n = eye.flat ? 2 : 3;
  const eigen = (what: string) => Array.from({ length: n }, (_, i) => `${what}${i + 1}`);
  return ["value", ...eye.sizes.flatMap((s) => [...PER_SIZE, ...eigen("texture"), ...eigen("shape")].map((f) => `${f}@${s}`))];
}

type Size = readonly [number, number, number];
interface Block {
  data: Float32Array;
  size: Size;
}

/** `src` run through a kernel along an axis: `size` voxels from `from` (both in src's voxels, but along the axis at the places `at`, when given). */
function filtered(src: Block, axis: number, kernel: Kernel, from: Size, size: Size, at?: readonly number[]): Block {
  const [sx, sy] = src.size;
  const strides = [1, sx, sx * sy];
  const [nx, ny, nz] = size;
  const out = new Float32Array(nx * ny * nz);
  const a = src.data;
  const { weights, odd } = kernel;
  const jump = strides[axis] * kernel.step;
  let o = 0;
  for (let z = 0; z < nz; ++z) {
    for (let y = 0; y < ny; ++y, o += nx) {
      const b = from[0] + sx * (from[1] + y) + sx * sy * (at !== undefined ? at[z] : from[2] + z);
      const w0 = weights[0];
      if (w0 !== 0) for (let i = 0; i < nx; ++i) out[o + i] = w0 * a[b + i];
      let t = 1;
      // Four at a time, which is twice as quick.
      for (; t + 3 < weights.length; t += 4) {
        const [w1, w2, w3, w4] = [weights[t], weights[t + 1], weights[t + 2], weights[t + 3]];
        const [p1, p2, p3, p4] = [b + t * jump, b + (t + 1) * jump, b + (t + 2) * jump, b + (t + 3) * jump];
        const [q1, q2, q3, q4] = [b - t * jump, b - (t + 1) * jump, b - (t + 2) * jump, b - (t + 3) * jump];
        if (odd) for (let i = 0; i < nx; ++i) out[o + i] += w1 * (a[p1 + i] - a[q1 + i]) + w2 * (a[p2 + i] - a[q2 + i]) + w3 * (a[p3 + i] - a[q3 + i]) + w4 * (a[p4 + i] - a[q4 + i]);
        else for (let i = 0; i < nx; ++i) out[o + i] += w1 * (a[p1 + i] + a[q1 + i]) + w2 * (a[p2 + i] + a[q2 + i]) + w3 * (a[p3 + i] + a[q3 + i]) + w4 * (a[p4 + i] + a[q4 + i]);
      }
      for (; t < weights.length; ++t) {
        const w = weights[t];
        const p = b + t * jump;
        const q = b - t * jump;
        if (odd) for (let i = 0; i < nx; ++i) out[o + i] += w * (a[p + i] - a[q + i]);
        else for (let i = 0; i < nx; ++i) out[o + i] += w * (a[p + i] + a[q + i]);
      }
    }
  }
  return { data: out, size };
}

/** The eigenvalues of symmetric 3 × 3 matrices, largest first, written over their first three parts. */
export function eigen3(xx: Float32Array, yy: Float32Array, zz: Float32Array, xy: Float32Array, xz: Float32Array, yz: Float32Array): void {
  for (let i = 0; i < xx.length; ++i) {
    const [a, b, c, d, e, f] = [xx[i], yy[i], zz[i], xy[i], xz[i], yz[i]];
    const mean = (a + b + c) / 3;
    const [A, B, C] = [a - mean, b - mean, c - mean];
    const p = Math.sqrt((A * A + B * B + C * C + 2 * (d * d + e * e + f * f)) / 6);
    if (!(p > 0)) {
      xx[i] = yy[i] = zz[i] = mean;
      continue;
    }
    const half = (A * (B * C - f * f) - d * (d * C - f * e) + e * (d * f - B * e)) / (2 * p * p * p);
    const angle = half >= 1 ? 0 : half <= -1 ? Math.PI / 3 : Math.acos(half) / 3;
    const first = mean + 2 * p * Math.cos(angle);
    const last = mean + 2 * p * Math.cos(angle + (2 * Math.PI) / 3);
    xx[i] = first;
    yy[i] = 3 * mean - first - last;
    zz[i] = last;
  }
}

/** As `eigen3`, 2 × 2. */
function eigen2(xx: Float32Array, yy: Float32Array, xy: Float32Array): void {
  for (let i = 0; i < xx.length; ++i) {
    const mean = (xx[i] + yy[i]) / 2;
    const r = Math.hypot((xx[i] - yy[i]) / 2, xy[i]);
    xx[i] = mean + r;
    yy[i] = mean - r;
  }
}

/** Swaps an axis of a block with its last. */
export function turned<T extends Float32Array | Uint8Array>(data: T, size: Size, axis: number): { data: T; size: Size } {
  if (axis === 2) return { data, size };
  const [nx, ny, nz] = size;
  const to = [...size] as [number, number, number];
  [to[axis], to[2]] = [to[2], to[axis]];
  const out = new (data.constructor as new (n: number) => T)(data.length);
  const stride = [1, to[0], to[0] * to[1]];
  [stride[axis], stride[2]] = [stride[2], stride[axis]];
  let i = 0;
  for (let z = 0; z < nz; ++z) for (let y = 0; y < ny; ++y) for (let x = 0, o = y * stride[1] + z * stride[2]; x < nx; ++x, ++i, o += stride[0]) out[o] = data[i];
  return { data: out, size: to };
}

/**
 * The features of a box: `block` holds it with `marginsOf(eye)` voxels round
 * it.  Feature after feature, each in the box's order (x fastest).
 */
export function featuresOf(block: Float32Array, size: Size, eye: Eye): Float32Array {
  const margins = marginsOf(eye);
  const inner = size.map((n, k) => n - 2 * margins[k]) as [number, number, number];
  // The box's thinnest side goes first: what lies beside it is then read once, and little of it.
  const thin = [2, 1, 0].reduce((a, b) => (inner[b] < inner[a] ? b : a));
  const swap = <T>(of: readonly T[]): [T, T, T] => {
    const to = [...of] as [T, T, T];
    [to[thin], to[2]] = [to[2], to[thin]];
    return to;
  };
  const src: Block = turned(block, size, thin);
  const M = swap(margins);
  const N = swap(inner);
  const sides = swap(eye.sides);
  const still = swap([false, false, eye.flat]);
  const n = N[0] * N[1] * N[2];
  const live = [0, 1, 2].filter((k) => !still[k]);
  const channels = 1 + eye.sizes.length * (PER_SIZE.length + 2 * live.length);
  const out = new Float32Array(channels * n);
  let next = 0;
  const put = (data: Float32Array) => out.set(data, n * next++);
  put(filtered(src, 2, gaussian(0), M, N).data);

  for (const s of eye.sizes) {
    const k = [0, 1, 2].map((a) => along(s, sides[a], still[a]));
    // The steepness is needed this far round the box, along the thin side only where it is looked at.
    const E = k.map((v) => reachOf(v.outer));
    const { outer } = k[2];
    const wanted = new Set<number>();
    for (let z = 0; z < N[2]; ++z) for (let t = 1 - outer.weights.length; t < outer.weights.length; ++t) wanted.add(z + t * outer.step);
    const planes = [...wanted].sort((a, b) => a - b);
    const planeOf = new Map(planes.map((z, i) => [z, i]));
    const own = Array.from({ length: N[2] }, (_, z) => planeOf.get(z)!);
    const lines = new Map<number, Block>();
    /** Along the thin side: the box's x and y with all the room they need, at the planes wanted. */
    const first = (o: 0 | 1 | 2) => {
      let b = lines.get(o);
      if (b === undefined) lines.set(o, (b = filtered(src, 2, k[2].of[o]!, [M[0] - k[0].margin, M[1] - k[1].margin, 0], [N[0] + 2 * k[0].margin, N[1] + 2 * k[1].margin, planes.length], planes.map((z) => z + M[2]))));
      return b;
    };
    const rows = new Map<string, Block>();
    /** Then along y, with the outer smoothing's room. */
    const second = (oz: 0 | 1 | 2, oy: 0 | 1 | 2) => {
      const key = `${oz}${oy}`;
      let b = rows.get(key);
      if (b === undefined) rows.set(key, (b = filtered(first(oz), 1, k[1].of[oy]!, [0, k[1].margin - E[1], 0], [N[0] + 2 * k[0].margin, N[1] + 2 * E[1], planes.length])));
      return b;
    };
    /** The derivative of these orders (x, y, z) in the box; with `room`, as far round it as the outer smoothing looks. */
    const derived = (o: readonly number[], room = false): Block => {
      const b = second(o[2] as 0, o[1] as 0);
      const kx = k[0].of[o[0]]!;
      if (room) return filtered(b, 0, kx, [k[0].margin - E[0], 0, 0], [N[0] + 2 * E[0], N[1] + 2 * E[1], planes.length]);
      return filtered(b, 0, kx, [k[0].margin, E[1], 0], N, own);
    };
    const one = (a: number, b?: number) => [0, 1, 2].map((i) => (i === a ? 1 : 0) + (i === b ? 1 : 0));
    const smooth = derived([0, 0, 0]).data;
    put(smooth);
    const second2 = live.map((a) => derived(one(a, a)).data);
    const blob = second2[0].slice();
    for (const h of second2.slice(1)) for (let i = 0; i < n; ++i) blob[i] += h[i];
    put(blob);

    const slopes = live.map((a) => derived(one(a), true));
    const pairs = live.flatMap((_, i) => live.slice(i).map((__, j) => [i, i + j] as const));
    /** The outer smoothing of a product of two slopes. */
    const texture = pairs.map(([i, j]) => {
      const [a, b] = [slopes[i].data, slopes[j].data];
      const product: Block = { data: new Float32Array(a.length), size: slopes[i].size };
      for (let v = 0; v < a.length; ++v) product.data[v] = a[v] * b[v];
      const x = filtered(product, 0, k[0].outer, [E[0], 0, 0], [N[0], N[1] + 2 * E[1], planes.length]);
      const y = filtered(x, 1, k[1].outer, [0, E[1], 0], [N[0], N[1], planes.length]).data;
      const area = N[0] * N[1];
      const z = new Float32Array(n);
      for (let p = 0; p < N[2]; ++p) {
        for (let t = 1 - outer.weights.length; t < outer.weights.length; ++t) {
          const w = outer.weights[Math.abs(t)];
          const at = planeOf.get(p + t * outer.step)! * area;
          for (let v = 0, to = p * area; v < area; ++v) z[to + v] += w * y[at + v];
        }
      }
      return z;
    });
    const steep = new Float32Array(n);
    for (const { data, size: wideSize } of slopes) {
      for (let z = 0, i = 0; z < N[2]; ++z) {
        for (let y = 0; y < N[1]; ++y) {
          const at = E[0] + wideSize[0] * (E[1] + y + wideSize[1] * own[z]);
          for (let x = 0; x < N[0]; ++x, ++i) steep[i] += data[at + x] * data[at + x];
        }
      }
    }
    for (let i = 0; i < n; ++i) steep[i] = Math.sqrt(steep[i]);
    put(steep);

    const less = k.map((v) => reachOf(v.less));
    const z = filtered(src, 2, k[2].less, [M[0] - less[0], M[1] - less[1], M[2]], [N[0] + 2 * less[0], N[1] + 2 * less[1], N[2]]);
    const y = filtered(z, 1, k[1].less, [0, less[1], 0], [N[0] + 2 * less[0], N[1], N[2]]);
    const ring = filtered(y, 0, k[0].less, [less[0], 0, 0], N).data;
    for (let i = 0; i < n; ++i) ring[i] = smooth[i] - ring[i];
    put(ring);

    const mixed = pairs.filter(([i, j]) => i !== j).map(([i, j]) => derived(one(live[i], live[j])).data);
    const eigen = (diagonal: Float32Array[], off: Float32Array[]) => {
      if (diagonal.length === 3) eigen3(diagonal[0], diagonal[1], diagonal[2], off[0], off[1], off[2]);
      else eigen2(diagonal[0], diagonal[1], off[0]);
      diagonal.forEach(put);
    };
    eigen(texture.filter((_, p) => pairs[p][0] === pairs[p][1]), texture.filter((_, p) => pairs[p][0] !== pairs[p][1]));
    eigen(second2, mixed);
  }
  if (thin === 2) return out;
  const back = new Float32Array(out.length);
  for (let c = 0; c < channels; ++c) back.set(turned(out.subarray(c * n, (c + 1) * n), N, thin).data, c * n);
  return back;
}
