/**
 * A structure grown from a click to its edge (pure).  Three steps:
 *
 * 1. A flood from the click, the most alike brightness first, up to where
 *    its outline crosses the steepest steps of brightness on average.
 * 2. An outline that moves (an active contour, after Lankton and
 *    Tannenbaum's local regions): a voxel at it belongs inside when it is
 *    nearer the inside's brightness than that of the shell just outside,
 *    there.  It goes where enough of its neighbours already are, so it does
 *    not run out through thin gaps.
 * 3. Where something is not wanted, a random walk (Grady 2006) from the
 *    clicks: a voxel goes with the click a walk from it, which seldom
 *    crosses a step in brightness, comes to first.
 */
import type { Vec3 } from "./label_volume.js";
import { Queue } from "./split.js";

/** The shell just outside: 2 to this many steps out; and how far round a voxel it is looked for, a voxel more. */
const REACH = 3;
/** Of the 27 voxels at and round one, this many inside for it to join; with this many it stays. */
const JOIN = 9;
const STAY = 18;
/** The most moves of the outline. */
const MOST = 400;

const strides = (n: Vec3): Vec3 => [1, n[0], n[0] * n[1]];

/** Neighbours through faces, as steps in the array, of an inner voxel; the axes a volume is one voxel thick along left out. */
const faces = (n: Vec3): number[] => strides(n).flatMap((s, k) => (n[k] > 1 ? [-s, s] : []));

/** Values blurred by a Gaussian (σ in voxels, cut at 4 σ, mirrored at the edges), as SciPy's `gaussian_filter`. */
export function blur(values: Float32Array, n: Vec3, sigma: number): Float32Array {
  const r = Math.floor(4 * sigma + 0.5);
  const kernel = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma ** 2)));
  const sum = kernel.reduce((a, b) => a + b);
  let now = values;
  strides(n).forEach((step, k) => {
    const size = n[k];
    if (size === 1) return;
    const out = new Float32Array(now.length);
    // Where each place of a line, and those past its ends, is read.
    const from = Int32Array.from({ length: size + 2 * r }, (_, i) => {
      const m = (((i - r) % (2 * size)) + 2 * size) % (2 * size);
      return step * (m < size ? m : 2 * size - 1 - m);
    });
    for (let i = 0; i < now.length; ++i) {
      const c = Math.floor(i / step) % size;
      const line = i - c * step;
      let v = 0;
      for (let j = 0; j <= 2 * r; ++j) v += kernel[j] * now[line + from[c + j]];
      out[i] = v / sum;
    }
    now = out;
  });
  return now;
}

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];

/** Whether each voxel is on the block's border (not along an axis it is one voxel thick on): the outline stops there. */
function borderOf(n: Vec3): Uint8Array {
  const out = new Uint8Array(n[0] * n[1] * n[2]);
  let i = 0;
  for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x, ++i) if ([x, y, z].some((c, k) => n[k] > 1 && (c === 0 || c === n[k] - 1))) out[i] = 1;
  return out;
}

/** Step 1: the flood's region from voxel `seed`. */
function flood(v: Float32Array, wall: Uint8Array, n: Vec3, seed: number, value: number): Uint8Array {
  const near = faces(n);
  const most = Math.ceil(v.length / 3);
  const queue = new Queue(v.length);
  /** 1: waiting, 2: in. */
  const state = new Uint8Array(v.length);
  const order = new Int32Array(most);
  const level = new Float32Array(most);
  const score = new Float32Array(most);
  let [count, steep, sides, now, age] = [0, 0, 0, 0, 0];
  /** How large it was when it came to the block's border. */
  let closed = most;
  queue.push(Math.abs(v[seed] - value), age++, seed);
  state[seed] = 1;
  while (queue.size > 0 && count < most) {
    const [i, d] = queue.pop();
    now = Math.max(now, d);
    state[i] = 2;
    order[count] = i;
    level[count] = now;
    // (A voxel on the border has no neighbours looked at: the flood does not go on from there.)
    if (wall[i]) closed = Math.min(closed, count);
    else {
      for (const s of near) {
        const j = i + s;
        const step = Math.abs(v[j] - v[i]);
        if (state[j] === 2) {
          steep -= step;
          --sides;
          continue;
        }
        steep += step;
        ++sides;
        if (state[j] === 0) {
          state[j] = 1;
          queue.push(Math.abs(v[j] - value), age++, j);
        }
      }
    }
    score[count++] = steep / Math.max(1, sides);
  }
  // Its size at 128 levels up to nearly the block's whole range.
  const sample: number[] = [];
  for (let i = 0, by = Math.max(1, Math.floor(v.length / 2e5)); i < v.length; i += by) sample.push(Math.abs(v[i] - value));
  const top = sample.sort((a, b) => a - b)[Math.floor(0.99 * (sample.length - 1))];
  const sizes: number[] = [];
  for (let k = 1, at = 0; k <= 128; ++k) {
    while (at < count && level[at] <= (top * k) / 128) ++at;
    sizes.push(Math.max(1, at));
  }
  // The steepest outline; one that has come to the block's border (the outside of the head, say) only if it is twice as steep.
  let best = sizes[0];
  let steepest = -1;
  for (const size of sizes) {
    const steepness = size < 30 ? 0 : score[size - 1] / (size > closed ? 2 : 1);
    if (steepness <= steepest) continue;
    best = size;
    steepest = steepness;
  }
  const region = new Uint8Array(v.length);
  for (let i = 0; i < best; ++i) region[order[i]] = 1;
  return region;
}

/** What the region closes in on every side, filled. */
function fill(region: Uint8Array, border: Uint8Array, n: Vec3): void {
  const near = faces(n);
  const outside = new Uint8Array(region.length);
  const stack: number[] = [];
  for (let i = 0; i < region.length; ++i) if (border[i] && !region[i]) (outside[i] = 1), stack.push(i);
  while (stack.length) {
    const i = stack.pop()!;
    // Past the border's faces is outside the block, or another row: only inner voxels look round.
    if (border[i]) {
      for (const s of near) if (i + s >= 0 && i + s < region.length && !border[i + s] && !region[i + s] && !outside[i + s]) (outside[i + s] = 1), stack.push(i + s);
      continue;
    }
    for (const s of near) if (!region[i + s] && !outside[i + s]) (outside[i + s] = 1), stack.push(i + s);
  }
  for (let i = 0; i < region.length; ++i) if (!outside[i]) region[i] = 1;
}

/** Step 2: moves the region's outline to the edge round it; returns the moves made. */
function advance(v: Float32Array, wall: Uint8Array, n: Vec3, region: Uint8Array, inside: number): number {
  const near = faces(n);
  const [, sy, sz] = strides(n);
  const flat = n.filter((s) => s > 1).length < 3 ? 3 : 1;
  const dist = new Uint8Array(v.length).fill(9);
  const offsets = (r: number): Int32Array => {
    const [a, b, c] = n.map((s) => (s > 1 ? r : 0));
    const out: number[] = [];
    for (let z = -c; z <= c; ++z) for (let y = -b; y <= b; ++y) for (let x = -a; x <= a; ++x) out.push(x, y, z);
    return Int32Array.from(out);
  };
  const box = offsets(REACH + 1);
  const round = offsets(1);
  let voxels = 0;
  // Only the box round it, and as far out as is looked, is gone through.
  const lo = [...n];
  const hi = [0, 0, 0];
  for (let z = 0, i = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x, ++i) {
    if (!region[i]) continue;
    ++voxels;
    [x, y, z].forEach((c, k) => ((lo[k] = Math.min(lo[k], c)), (hi[k] = Math.max(hi[k], c))));
  }
  const sizes: number[] = [];
  for (let move = 1; move <= MOST; ++move) {
    // How many steps out of the region each voxel round it is (0 in it, 9 far off).
    const edge: number[] = [];
    const [from, to] = [lo.map((c) => Math.max(0, c - REACH - 2)), hi.map((c, k) => Math.min(n[k] - 1, c + REACH + 2))];
    for (let z = from[2]; z <= to[2]; ++z) for (let y = from[1]; y <= to[1]; ++y) {
      for (let i = from[0] + sy * y + sz * z, end = i + to[0] - from[0]; i <= end; ++i) {
        dist[i] = region[i] ? 0 : 9;
        if (region[i] && !wall[i] && near.some((s) => !region[i + s])) edge.push(i);
      }
    }
    let front = edge;
    let ring: number[] = [];
    for (let d = 1; d <= REACH; ++d) {
      const next: number[] = [];
      for (const i of front) {
        for (const s of near) {
          if (dist[i + s] !== 9 || wall[i + s]) continue;
          dist[i + s] = d;
          next.push(i + s);
        }
      }
      if (d === 1) ring = next;
      front = next;
    }
    const flips: number[] = [];
    for (const [voxelsThere, joined] of [[edge, true], [ring, false]] as const) {
      for (const i of voxelsThere) {
        const [x, y, z] = [i % n[0], Math.floor(i / n[0]) % n[1], Math.floor(i / sz)];
        let filled = 0;
        for (let q = 0; q < round.length; q += 3) filled += region[i + round[q] + sy * round[q + 1] + sz * round[q + 2]];
        if (joined ? filled * flat >= STAY : filled * flat < JOIN) continue;
        let [own, owns, shell, shells] = [0, 0, 0, 0];
        for (let q = 0; q < box.length; q += 3) {
          const [X, Y, Z] = [x + box[q], y + box[q + 1], z + box[q + 2]];
          if (X < 0 || Y < 0 || Z < 0 || X >= n[0] || Y >= n[1] || Z >= n[2]) continue;
          const j = X + sy * Y + sz * Z;
          if (dist[j] === 0) (own += v[j]), ++owns;
          else if (dist[j] >= 2 && dist[j] <= REACH) (shell += v[j]), ++shells;
        }
        if (shells === 0) continue;
        // Half what the click found, half what is there: brightness may drift, but not creep into what is round it.
        const mine = owns > 0 ? (inside + own / owns) / 2 : inside;
        if (Math.abs(v[i] - mine) < Math.abs(v[i] - shell / shells) !== joined) flips.push(i);
      }
    }
    for (const i of flips) {
      region[i] ^= 1;
      voxels += region[i] ? 1 : -1;
      if (region[i]) [i % n[0], Math.floor(i / n[0]) % n[1], Math.floor(i / sz)].forEach((c, k) => ((lo[k] = Math.min(lo[k], c)), (hi[k] = Math.max(hi[k], c))));
    }
    sizes.push(voxels);
    // Still, or only trembling: no larger or smaller than ten moves ago.
    if (flips.length <= 2 || Math.abs(voxels - (sizes.at(-11) ?? Infinity)) < voxels / 1000) return move;
  }
  return MOST;
}

/**
 * Step 3: a random walk between marks (1 and 2; 0 is to be found, below 0
 * not part of it): each voxel's chance of coming to a 1 first.  Solved by
 * conjugate gradients, as scikit-image's `random_walker` does (the same,
 * for values whose standard deviation is 1); voxels no mark reaches give 0.
 */
export function randomWalk(v: Float32Array, n: Vec3, marks: Int8Array, beta = 130, tolerance = 1e-12): Float32Array {
  const nodes: number[] = [];
  const at = new Int32Array(v.length).fill(-1);
  let [sum, squares] = [0, 0];
  for (let i = 0; i < v.length; ++i) {
    sum += v[i];
    squares += v[i] * v[i];
    if (marks[i] === 0) at[i] = nodes.push(i) - 1;
  }
  const variance = squares / v.length - (sum / v.length) ** 2 || 1;
  // Each voxel's way to its six neighbours: how easy, and to which (none: a mark, or nothing).
  const to = new Int32Array(6 * nodes.length).fill(-1);
  const ease = new Float64Array(6 * nodes.length);
  const whole = new Float64Array(nodes.length);
  const b = new Float64Array(nodes.length);
  const steps = strides(n);
  nodes.forEach((i, a) => {
    for (let k = 0; k < 3; ++k) {
      const c = Math.floor(i / steps[k]) % n[k];
      for (const [q, ok, j] of [[2 * k, c > 0, i - steps[k]], [2 * k + 1, c < n[k] - 1, i + steps[k]]] as const) {
        if (!ok || marks[j] < 0) continue;
        const w = Math.exp((-beta / 10) * ((v[j] - v[i]) ** 2 / variance)) + 1e-10;
        whole[a] += w;
        if (marks[j] === 0) {
          to[6 * a + q] = at[j];
          ease[6 * a + q] = w;
        } else if (marks[j] === 1) b[a] += w;
      }
    }
  });
  // Conjugate gradients, each voxel scaled by its own.
  const x = new Float64Array(nodes.length);
  const r = b.slice();
  const z = new Float64Array(nodes.length);
  const p = new Float64Array(nodes.length);
  const Ap = new Float64Array(nodes.length);
  const dot = (s: Float64Array, t: Float64Array) => {
    let d = 0;
    for (let i = 0; i < s.length; ++i) d += s[i] * t[i];
    return d;
  };
  const stop = tolerance * Math.sqrt(dot(b, b));
  let rz = 0;
  for (let k = 0; k < 2000 && Math.sqrt(dot(r, r)) > stop; ++k) {
    for (let i = 0; i < z.length; ++i) z[i] = whole[i] > 0 ? r[i] / whole[i] : 0;
    const next = dot(r, z);
    const beside = k === 0 ? 0 : next / rz;
    rz = next;
    for (let i = 0; i < p.length; ++i) p[i] = z[i] + beside * p[i];
    for (let i = 0; i < p.length; ++i) {
      let s = whole[i] * p[i];
      for (let q = 6 * i; q < 6 * i + 6; ++q) if (to[q] >= 0) s -= ease[q] * p[to[q]];
      Ap[i] = s;
    }
    const step = rz / dot(p, Ap);
    for (let i = 0; i < x.length; ++i) {
      x[i] += step * p[i];
      r[i] -= step * Ap[i];
    }
  }
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; ++i) if (marks[i] === 1) out[i] = 1;
  nodes.forEach((i, a) => (out[i] = x[a]));
  return out;
}

/**
 * The structure at the clicks `wanted` (voxels, x fastest) of a block of
 * values (NaN: nothing there), without what is at those not wanted; 1 in
 * it.  `limited`: it reaches the block's border, and may go on.
 */
export function growToEdge(values: Float32Array, n: Vec3, wanted: readonly number[], unwanted: readonly number[] = []): { mask: Uint8Array; limited: boolean } {
  const border = borderOf(n);
  const wall = border.slice();
  let [sum, known] = [0, 0];
  for (const v of values) if (v === v) (sum += v), ++known;
  let filled = values;
  if (known < values.length) {
    filled = values.slice();
    for (let i = 0; i < values.length; ++i) if (values[i] !== values[i]) (filled[i] = sum / known), (wall[i] = 1);
  }
  const v = blur(filled, n, 0.7);
  const region = new Uint8Array(v.length);
  const steps = strides(n);
  const round = (i: number, r: number, f: (j: number) => void) => {
    const c = steps.map((s, k) => Math.floor(i / s) % n[k]);
    const [lo, hi] = [c.map((a) => Math.max(0, a - r)), c.map((a, k) => Math.min(n[k] - 1, a + r))];
    for (let z = lo[2]; z <= hi[2]; ++z) for (let y = lo[1]; y <= hi[1]; ++y) for (let x = lo[0]; x <= hi[0]; ++x) f(x + steps[1] * y + steps[2] * z);
  };
  for (const seed of wanted) {
    if (values[seed] !== values[seed] || region[seed]) continue;
    const there: number[] = [];
    round(seed, 1, (j) => values[j] === values[j] && there.push(values[j]));
    const one = flood(v, wall, n, seed, median(there));
    fill(one, border, n);
    const own: number[] = [];
    for (let i = 0; i < one.length; ++i) if (one[i]) own.push(v[i]);
    advance(v, wall, n, one, median(own));
    fill(one, border, n);
    for (let i = 0; i < one.length; ++i) region[i] |= one[i];
  }
  const not = unwanted.filter((i) => region[i]);
  if (not.length > 0) {
    // Within what was grown only: the cut comes where it is narrow, or its brightness steps.
    const marks = new Int8Array(v.length).fill(-1);
    for (let i = 0; i < v.length; ++i) if (region[i]) marks[i] = 0;
    for (const [clicks, mark] of [[wanted, 1], [not, 2]] as const) for (const i of clicks) round(i, 1, (j) => marks[j] >= 0 && (marks[j] = mark));
    const chance = randomWalk(v, n, marks);
    for (let i = 0; i < v.length; ++i) if (region[i]) region[i] = chance[i] >= 0.5 ? 1 : 0;
  }
  let limited = false;
  for (let i = 0; i < region.length && !limited; ++i) {
    if (!region[i] || wall[i]) continue;
    limited = faces(n).some((s) => border[i + s] === 1);
  }
  return { mask: region, limited };
}
