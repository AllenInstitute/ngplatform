/**
 * What a bundle of streamlines is like: brought to equal points, sorted into
 * clusters (QuickBundles), its centre line, those far from the rest, a
 * measure along it, and how near another bundle is.  Pure; streamlines in
 * millimetres.
 *
 * The rules are those of DIPY 1.12 (set_number_of_points, QuickBundles,
 * qbx_and_merge, afq_profile), pyAFQ 3.4 (gaussian_weights, clean_bundle)
 * and scilpy (bundle comparison), down to where they round to 32 bits, so
 * that the same streamlines give the same answers.
 */
export interface Lines {
  offsets: Uint32Array;
  positions: Float32Array;
}

const f = Math.fround;

/** Every streamline at `n` points equally far apart along it, one after the other. */
export function resampled({ offsets, positions: p }: Lines, n: number): Float32Array {
  const lines = offsets.length - 1;
  const out = new Float32Array(lines * n * 3);
  let along = new Float64Array(1024);
  for (let t = 0; t < lines; ++t) {
    const a = offsets[t];
    const m = offsets[t + 1] - a;
    if (m === 0) {
      out.fill(NaN, 3 * n * t, 3 * n * (t + 1));
      continue;
    }
    if (along.length < m) along = new Float64Array(2 * m);
    along[0] = 0;
    for (let i = 1; i < m; ++i) {
      const [x, y, z] = [p[3 * (a + i)] - p[3 * (a + i) - 3], p[3 * (a + i) + 1] - p[3 * (a + i) - 2], p[3 * (a + i) + 2] - p[3 * (a + i) - 1]];
      along[i] = along[i - 1] + Math.sqrt(x * x + y * y + z * z);
    }
    const end = along[m - 1];
    const step = end / (n - 1);
    let next = 0;
    let k = 0;
    let i = 0;
    while (next < end && i < n) {
      if (next === along[k]) {
        for (let d = 0; d < 3; ++d) out[3 * (n * t + i) + d] = p[3 * (a + k) + d];
        next += step;
        ++i;
        ++k;
      } else if (next < along[k]) {
        const ratio = 1 - (along[k] - next) / (along[k] - along[k - 1]);
        for (let d = 0; d < 3; ++d) {
          const from = p[3 * (a + k - 1) + d];
          out[3 * (n * t + i) + d] = from + ratio * (p[3 * (a + k) + d] - from);
        }
        next += step;
        ++i;
      } else ++k;
    }
    // One of no length is all at its place.
    if (end === 0) for (let j = 0; j < n; ++j) out.set(p.subarray(3 * a, 3 * a + 3), 3 * (n * t + j));
    for (let d = 0; d < 3; ++d) out[3 * (n * t + n - 1) + d] = p[3 * (a + m - 1) + d];
  }
  return out;
}

/** The mean distance between two rows of `n` points; `flip`: the second taken from its end. */
function apart(a: Float32Array, i: number, b: Float32Array, j: number, n: number, flip: boolean): number {
  let sum = 0;
  for (let k = 0; k < n; ++k) {
    const p = 3 * (n * i + k);
    const q = 3 * (n * j + (flip ? n - 1 - k : k));
    const x = f(a[p] - b[q]);
    const y = f(a[p + 1] - b[q + 1]);
    const z = f(a[p + 2] - b[q + 2]);
    sum += Math.sqrt(x * x + y * y + z * z);
  }
  return sum / n;
}
/** The distance between two streamlines whichever way each runs (MDF). */
export const mdf = (a: Float32Array, i: number, b: Float32Array, j: number, n: number) => Math.min(apart(a, i, b, j, n, false), apart(a, i, b, j, n, true));

export interface Clusters {
  /** Each streamline's cluster. */
  of: Int32Array;
  /** 1 where it was turned round to run as its cluster does. */
  turned: Uint8Array;
  sizes: number[];
  /** The clusters' centre lines, `n` points each. */
  centres: Float32Array;
}

/** Adds a row to a centre line, the mean of `size` so far. */
function add(centre: Float32Array, c: number, size: number, rows: Float32Array, i: number, n: number, flip: boolean): void {
  for (let k = 0; k < n; ++k) {
    const p = 3 * (n * c + k);
    const q = 3 * (n * i + (flip ? n - 1 - k : k));
    for (let d = 0; d < 3; ++d) centre[p + d] = f(f(f(centre[p + d] * size) + rows[q + d]) / (size + 1));
  }
}

/** The box round one row of points. */
function boxOf(rows: Float32Array, i: number, n: number, box: Float32Array, at: number): void {
  for (let d = 0; d < 3; ++d) {
    let [lo, hi] = [Infinity, -Infinity];
    for (let k = 0; k < n; ++k) {
      const v = rows[3 * (n * i + k) + d];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    box[6 * at + d] = lo;
    box[6 * at + 3 + d] = hi;
  }
}

/**
 * QuickBundles: each streamline in turn joins the cluster whose centre line
 * is nearest, if that is nearer than `threshold` mm, and else begins one.
 * `rows`: streamlines of `n` points each (DIPY takes 12).
 */
export function quickBundles(rows: Float32Array, n: number, threshold: number, most = Infinity): Clusters {
  const lines = rows.length / (3 * n);
  const of = new Int32Array(lines);
  const turned = new Uint8Array(lines);
  const sizes: number[] = [];
  let centres = new Float32Array(3 * n * 64);
  let boxes = new Float32Array(6 * 64);
  const own = new Float32Array(6);
  for (let i = 0; i < lines; ++i) {
    boxOf(rows, i, n, own, 0);
    const nearest = (flip: boolean): [number, number] => {
      let [best, at] = [Infinity, -1];
      for (let c = 0; c < sizes.length; ++c) {
        // Boxes further apart than that: so are the lines.
        if (sizes.length < most && (own[0] - boxes[6 * c + 3] > threshold || boxes[6 * c] - own[3] > threshold || own[1] - boxes[6 * c + 4] > threshold || boxes[6 * c + 1] - own[4] > threshold || own[2] - boxes[6 * c + 5] > threshold || boxes[6 * c + 2] - own[5] > threshold)) continue;
        const d = apart(centres, c, rows, i, n, flip);
        if (d < best) [best, at] = [d, c];
      }
      return [best, at];
    };
    const [straight, a] = nearest(false);
    const [back, b] = nearest(true);
    const flip = back < straight;
    let c = flip ? b : a;
    if (!(Math.min(straight, back) < threshold || sizes.length >= most)) {
      c = sizes.length;
      sizes.push(0);
      if (centres.length < 3 * n * sizes.length) {
        const more = new Float32Array(2 * centres.length);
        more.set(centres);
        centres = more;
        const wider = new Float32Array(2 * boxes.length);
        wider.set(boxes);
        boxes = wider;
      }
    }
    add(centres, c, sizes[c]++, rows, i, n, flip);
    boxOf(centres, c, n, boxes, c);
    of[i] = c;
    turned[i] = flip ? 1 : 0;
  }
  return { of, turned, sizes, centres: centres.slice(0, 3 * n * sizes.length) };
}

/**
 * QuickBundlesX: clusters within clusters, each level's nearer than the one
 * above.  Gives the last level's centre lines.  `order`: the order they come in.
 */
export function quickBundlesX(rows: Float32Array, n: number, thresholds: number[], order: ArrayLike<number>): Float32Array {
  interface Node {
    centre: Float32Array;
    size: number;
    children: Node[];
  }
  const node = (): Node => ({ centre: new Float32Array(3 * n), size: 0, children: [] });
  const root = node();
  for (let o = 0; o < order.length; ++o) {
    const i = order[o];
    let at = root;
    let flip = false;
    for (let level = 0; ; ++level) {
      add(at.centre, 0, at.size++, rows, i, n, flip);
      if (level === thresholds.length) break;
      let best = Infinity;
      let next: Node | undefined;
      let turn = false;
      for (const c of at.children) {
        const d = f(apart(c.centre, 0, rows, i, n, false));
        if (d < best) [best, next, turn] = [d, c, false];
        const e = f(apart(c.centre, 0, rows, i, n, true));
        if (e < best) [best, next, turn] = [e, c, true];
      }
      if (next === undefined || best > thresholds[level]) at.children.push((next = node()));
      flip = best === Infinity ? false : turn;
      at = next;
    }
  }
  let level = [root];
  for (let k = 0; k < thresholds.length; ++k) level = level.flatMap((c) => c.children);
  const out = new Float32Array(3 * n * level.length);
  level.forEach((c, i) => out.set(c.centre, 3 * n * i));
  return out;
}

/** The streamline in the middle of a bundle: the mean of all, each turned to run as the ones before it. */
export function centreLine(rows: Float32Array, n: number): { centre: Float32Array; turned: Uint8Array } {
  const { centres, turned } = quickBundles(rows, n, Infinity, 1);
  return { centre: centres, turned };
}

/** Rows with those marked turned end to start. */
export function turnedRows(rows: Float32Array, n: number, turned: Uint8Array): Float32Array {
  const out = rows.slice();
  for (let i = 0; i < turned.length; ++i) {
    if (turned[i] === 0) continue;
    for (let k = 0; k < n; ++k) for (let d = 0; d < 3; ++d) out[3 * (n * i + k) + d] = rows[3 * (n * i + n - 1 - k) + d];
  }
  return out;
}

/** The inverse of a 3 × 3 spread (its six different parts), what has none left out; undefined when it is all 0. */
function inverse(c: number[]): number[] | undefined {
  const a = [[c[0], c[1], c[2]], [c[1], c[3], c[4]], [c[2], c[4], c[5]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  // Jacobi's turns: each makes one part off the diagonal 0.
  for (let round = 0; round < 50 && Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]) > 0; ++round) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (a[p][q] === 0) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta < 0 ? -1 : 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const cos = 1 / Math.sqrt(t * t + 1);
      const sin = t * cos;
      for (let k = 0; k < 3; ++k) [a[k][p], a[k][q]] = [cos * a[k][p] - sin * a[k][q], sin * a[k][p] + cos * a[k][q]];
      for (let k = 0; k < 3; ++k) [a[p][k], a[q][k]] = [cos * a[p][k] - sin * a[q][k], sin * a[p][k] + cos * a[q][k]];
      for (let k = 0; k < 3; ++k) [v[k][p], v[k][q]] = [cos * v[k][p] - sin * v[k][q], sin * v[k][p] + cos * v[k][q]];
    }
  }
  const e = [a[0][0], a[1][1], a[2][2]].map((x) => Math.max(0, x));
  const top = Math.max(...e);
  if (top <= 0) return undefined;
  // As far as 32-bit places tell a direction from none.
  const least = 2 ** -23 * Math.max(top, 1e-6) * 3;
  const w = e.map((x) => (x > least ? 1 / x : 0));
  const part = (i: number, j: number) => w[0] * v[i][0] * v[j][0] + w[1] * v[i][1] * v[j][1] + w[2] * v[i][2] * v[j][2];
  return [part(0, 0), part(0, 1), part(0, 2), part(1, 1), part(1, 2), part(2, 2)];
}

/** Fewer than this many streamlines do not say how a bundle spreads. */
export const LEAST_SPREAD = 15;

/** How many spreads each point is from the bundle's middle there (Mahalanobis); undefined for too few, or no spread. */
export function distances(rows: Float32Array, n: number, use?: ArrayLike<number>): Float64Array | undefined {
  const lines = use?.length ?? rows.length / (3 * n);
  if (lines < LEAST_SPREAD) return undefined;
  const at = (s: number) => 3 * n * (use === undefined ? s : use[s]);
  const out = new Float64Array(lines * n);
  for (let k = 0; k < n; ++k) {
    const mean = [0, 0, 0];
    for (let s = 0; s < lines; ++s) for (let d = 0; d < 3; ++d) mean[d] += rows[at(s) + 3 * k + d];
    for (let d = 0; d < 3; ++d) mean[d] /= lines;
    const c = [0, 0, 0, 0, 0, 0];
    for (let s = 0; s < lines; ++s) {
      const [x, y, z] = [rows[at(s) + 3 * k] - mean[0], rows[at(s) + 3 * k + 1] - mean[1], rows[at(s) + 3 * k + 2] - mean[2]];
      c[0] += x * x;
      c[1] += x * y;
      c[2] += x * z;
      c[3] += y * y;
      c[4] += y * z;
      c[5] += z * z;
    }
    const i = inverse(c.map((v) => v / lines));
    if (i === undefined) return undefined;
    for (let s = 0; s < lines; ++s) {
      const [x, y, z] = [rows[at(s) + 3 * k] - mean[0], rows[at(s) + 3 * k + 1] - mean[1], rows[at(s) + 3 * k + 2] - mean[2]];
      out[s * n + k] = Math.sqrt(Math.max(0, x * x * i[0] + y * y * i[3] + z * z * i[5] + 2 * (x * y * i[1] + x * z * i[2] + y * z * i[4])));
    }
  }
  return out;
}

export interface Cleaning {
  /** Left out: one with a point this many spreads or more from the middle of the bundle… */
  spreads: number;
  /** …or this many standard deviations longer than the mean. */
  longer: number;
  /** How often it is done again, with those left out gone. */
  rounds?: number;
  /** Never fewer left than this. */
  least?: number;
}

/** The streamlines that belong together, as pyAFQ cleans a bundle: judged at the middle three fifths of 100 points. */
export function belonging(rows: Float32Array, n: number, lengths: ArrayLike<number>, { spreads, longer, rounds = 5, least = 20 }: Cleaning): Uint32Array {
  let kept = Uint32Array.from({ length: lengths.length }, (_, i) => i);
  if (kept.length < least) return kept;
  const [from, to] = [Math.floor(n * 0.2), Math.floor(n * 0.8)];
  const m = to - from;
  const core = new Float32Array(3 * m * kept.length);
  for (let i = 0; i < kept.length; ++i) core.set(rows.subarray(3 * (n * i + from), 3 * (n * i + to)), 3 * m * i);
  for (let round = 0; round < rounds; ++round) {
    const far = distances(core, m, kept);
    if (far === undefined) break;
    let [sum, square] = [0, 0];
    for (const i of kept) sum += lengths[i];
    const mean = sum / kept.length;
    for (const i of kept) square += (lengths[i] - mean) ** 2;
    const sd = Math.sqrt(square / kept.length);
    const stays = kept.filter((i, s) => {
      if (sd > 0 && (lengths[i] - mean) / sd >= longer) return false;
      for (let k = 0; k < m; ++k) if (far[s * m + k] >= spreads) return false;
      return true;
    });
    if (stays.length === kept.length) break;
    if (stays.length < least) {
      const total = Array.from(kept, (_i, s) => far.subarray(s * m, (s + 1) * m).reduce((a, b) => a + b, 0));
      const order = Array.from(kept.keys()).sort((a, b) => total[a] - total[b]).slice(0, least).sort((a, b) => a - b);
      return Uint32Array.from(order, (s) => kept[s]);
    }
    kept = stays;
  }
  return kept;
}

export interface Profile {
  /** The mean at each point along the bundle, those near its middle counting for more. */
  mean: Float64Array;
  /** The spread of the streamlines there, weighed the same. */
  sd: Float64Array;
}

/** A measure along a bundle: `values` at the `n` points of each streamline, all turned one way, `rows` their places. */
export function profile(rows: Float32Array, values: Float64Array, n: number): Profile {
  const lines = values.length / n;
  const far = distances(rows, n);
  const mean = new Float64Array(n);
  const sd = new Float64Array(n);
  for (let k = 0; k < n; ++k) {
    let [weights, sum, square] = [0, 0, 0];
    for (const spread of [false, true]) {
      for (let s = 0; s < lines; ++s) {
        const v = values[s * n + k];
        // Where the image does not reach, a streamline has no say.
        if (v !== v) continue;
        const w = far === undefined ? 1 : far[s * n + k] > 0 ? 1 / far[s * n + k] : 0;
        if (spread) square += w * (v - mean[k]) ** 2;
        else {
          weights += w;
          sum += w * v;
        }
      }
      if (!spread) mean[k] = weights > 0 ? sum / weights : NaN;
    }
    sd[k] = weights > 0 ? Math.sqrt(square / weights) : NaN;
  }
  return { mean, sd };
}

/** Numbers 0 to n - 1 in an order that looks random and is always the same. */
export function shuffled(n: number): Uint32Array {
  const out = Uint32Array.from({ length: n }, (_, i) => i);
  let s = 0x9e3779b9;
  for (let i = n - 1; i > 0; --i) {
    s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d);
    s = (s + 0x6d2b79f5) | 0;
    const j = ((s ^ (s >>> 14)) >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The centre lines two bundles are compared by: 20 points each, clusters of 6 mm.  `orders`: for streamlines, then for clusters. */
export function comparingLines(lines: Lines, orders: (n: number) => ArrayLike<number> = shuffled): Float32Array {
  const rows = resampled(lines, 20);
  const fine = quickBundlesX(rows, 20, [32, 24, 12, 6], orders(rows.length / 60));
  return quickBundlesX(fine, 20, [6], orders(fine.length / 60));
}

/** How far apart two bundles are, in mm: each one's centre lines to the nearest of the other's, both ways. */
export function bundleDistance(a: Float32Array, b: Float32Array, n = 20): number {
  const [A, B] = [a.length / (3 * n), b.length / (3 * n)];
  const toB = new Float64Array(A).fill(Infinity);
  const toA = new Float64Array(B).fill(Infinity);
  for (let i = 0; i < A; ++i) {
    for (let j = 0; j < B; ++j) {
      const d = mdf(a, i, b, j, n);
      if (d < toB[i]) toB[i] = d;
      if (d < toA[j]) toA[j] = d;
    }
  }
  const mean = (v: Float64Array) => v.reduce((x, y) => x + y, 0) / v.length;
  return (mean(toB) + mean(toA)) / 2;
}

export interface Shared {
  /** Of the voxels both pass through and either does: 1 is the same voxels (Dice). */
  overlap: number;
  /** The same, each voxel counted by the streamlines through it. */
  weighted: number;
  /** How alike the numbers of streamlines a voxel are, over the voxels either passes through. */
  alike: number;
  voxels: [number, number, number];
}

/** How far two maps of streamlines a voxel are the same. */
export function sharedVoxels(a: Float32Array, b: Float32Array): Shared {
  let [na, nb, both, sa, sb, inBoth, n] = [0, 0, 0, 0, 0, 0, 0];
  let same = true;
  for (let i = 0; i < a.length; ++i) {
    const [x, y] = [a[i], b[i]];
    if (x === 0 && y === 0) continue;
    ++n;
    if (x > 0) ++na;
    if (y > 0) ++nb;
    sa += x;
    sb += y;
    if (x !== y) same = false;
    if (x > 0 && y > 0) {
      ++both;
      inBoth += x + y;
    }
  }
  let [xx, yy, xy] = [0, 0, 0];
  for (let i = 0; i < a.length; ++i) {
    if (a[i] === 0 && b[i] === 0) continue;
    const [x, y] = [a[i] - sa / n, b[i] - sb / n];
    xx += x * x;
    yy += y * y;
    xy += x * y;
  }
  return { overlap: (2 * both) / (na + nb), weighted: inBoth / (sa + sb), alike: same ? 1 : both === 0 ? 0 : Math.max(0, xy / Math.sqrt(xx * yy)), voxels: [na, nb, both] };
}

/**
 * How many streamlines pass through each voxel of a grid: every voxel a
 * segment crosses, each streamline once a voxel.  `toVoxel`: the rows of the
 * matrix from the streamlines' coordinates to voxel indices (centres at whole
 * numbers).
 */
export function crossed({ offsets, positions: p }: Lines, toVoxel: ArrayLike<number>, dims: ArrayLike<number>): Float32Array {
  const [nx, ny, nz] = [dims[0], dims[1], dims[2]];
  const counts = new Float32Array(nx * ny * nz);
  const stamp = new Uint32Array(counts.length);
  // Voxel k is from k to k + 1 here.
  const q = new Float64Array(3);
  const place = (i: number, out: Float64Array) => {
    for (let r = 0; r < 3; ++r) out[r] = toVoxel[4 * r] * p[3 * i] + toVoxel[4 * r + 1] * p[3 * i + 1] + toVoxel[4 * r + 2] * p[3 * i + 2] + toVoxel[4 * r + 3] + 0.5;
  };
  const from = new Float64Array(3);
  const at = [0, 0, 0];
  const step = [0, 0, 0];
  const next = [0, 0, 0];
  const every = [0, 0, 0];
  for (let t = 0; t + 1 < offsets.length; ++t) {
    const mark = () => {
      if (at[0] < 0 || at[1] < 0 || at[2] < 0 || at[0] >= nx || at[1] >= ny || at[2] >= nz) return;
      const v = at[0] + nx * (at[1] + ny * at[2]);
      if (stamp[v] === t + 1) return;
      stamp[v] = t + 1;
      ++counts[v];
    };
    if (offsets[t + 1] > offsets[t]) {
      place(offsets[t], q);
      for (let k = 0; k < 3; ++k) at[k] = Math.floor(q[k]);
      mark();
    }
    for (let i = offsets[t] + 1; i < offsets[t + 1]; ++i) {
      from.set(q);
      place(i, q);
      let walls = 0;
      for (let k = 0; k < 3; ++k) {
        const d = q[k] - from[k];
        at[k] = Math.floor(from[k]);
        step[k] = Math.sign(d);
        walls += Math.abs(Math.floor(q[k]) - at[k]);
        every[k] = d === 0 ? Infinity : 1 / Math.abs(d);
        next[k] = d === 0 ? Infinity : ((d > 0 ? at[k] + 1 : at[k]) - from[k]) / d;
      }
      for (; walls > 0; --walls) {
        const k = next[0] <= next[1] && next[0] <= next[2] ? 0 : next[1] <= next[2] ? 1 : 2;
        at[k] += step[k];
        next[k] += every[k];
        mark();
      }
      for (let k = 0; k < 3; ++k) at[k] = Math.floor(q[k]);
      mark();
    }
  }
  return counts;
}

export interface LineValues {
  /** By the length each point stands for, as MRtrix3's tcksample. */
  mean: Float64Array;
  median: Float64Array;
  min: Float64Array;
  max: Float64Array;
}

/** Each streamline's mean, median, least and greatest value; points without a value are left out. */
export function lineValues({ offsets, positions: p }: Lines, values: ArrayLike<number>): LineValues {
  const n = offsets.length - 1;
  const out: LineValues = { mean: new Float64Array(n), median: new Float64Array(n), min: new Float64Array(n), max: new Float64Array(n) };
  const step = (i: number) => Math.hypot(p[3 * i] - p[3 * i - 3], p[3 * i + 1] - p[3 * i - 2], p[3 * i + 2] - p[3 * i - 1]);
  for (let t = 0; t < n; ++t) {
    const [a, b] = [offsets[t], offsets[t + 1]];
    const known: number[] = [];
    let [sum, length] = [0, 0];
    for (let i = a; i < b; ++i) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      known.push(v);
      const own = ((i > a ? step(i) : 0) + (i + 1 < b ? step(i + 1) : 0)) / 2;
      sum += own * v;
      length += own;
    }
    known.sort((x, y) => x - y);
    const m = known.length;
    out.mean[t] = length > 0 ? sum / length : NaN;
    out.median[t] = m === 0 ? NaN : m % 2 === 1 ? known[(m - 1) / 2] : (known[m / 2 - 1] + known[m / 2]) / 2;
    out.min[t] = m === 0 ? NaN : known[0];
    out.max[t] = m === 0 ? NaN : known[m - 1];
  }
  return out;
}
