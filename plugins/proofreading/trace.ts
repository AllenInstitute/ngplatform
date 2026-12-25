/**
 * The path between two places along a branch, and how wide the branch is,
 * from the image alone.
 *
 * The image is held in bricks, so that only what lies near a path need be
 * read.  A place counts by how much brighter it is than what surrounds it
 * (darker, for dark branches), up to the brightness at the two ends: a
 * brighter branch passing by is no better a way than the one clicked.  The
 * path is the cheapest way, where a step costs its length and more the less
 * branch there is.  All in voxels of the level read; `step` is a voxel's
 * size in nm.
 */

export type Vec3 = [number, number, number];

/** Voxels along a brick's edge, and those read around it for what surrounds a place. */
export const BRICK = 32;
export const PAD = 8;
const CUBE = BRICK ** 3;

/** What a step through no branch at all costs, against 1 along a branch. */
const NOTHING = 30;

/** Some bricks side by side, as they are read: their values with `PAD` voxels more on every side. */
export interface Run {
  /** The first brick, and how many there are each way. */
  lo: Vec3;
  count: Vec3;
  block: Float32Array;
}

/** The voxels of a run: the first, and how many each way. */
export const runBox = (lo: Vec3, count: Vec3): { lo: Vec3; size: Vec3 } => ({ lo: lo.map((v) => v * BRICK - PAD) as Vec3, size: count.map((v) => v * BRICK + 2 * PAD) as Vec3 });

/**
 * How much each voxel of a block stands out from what surrounds it.  `calm`
 * takes the mean with its neighbours first, against noise; a coarse level's
 * voxels are means already, and a branch thinner than one would be lost.
 */
function contrast(block: Float32Array, size: Vec3, dark: boolean, calm: boolean): Float32Array {
  const near = calm ? blur(block, size, 1) : block;
  const out = blur(block, size, PAD - 2);
  const sign = dark ? -1 : 1;
  for (let i = 0; i < out.length; ++i) out[i] = sign * (near[i] - out[i]);
  return out;
}

/** The mean over a box reaching `r` voxels each way (cut off at the block's edge), an axis at a time. */
function blur(data: Float32Array, size: Vec3, r: number): Float32Array {
  const [nx, ny, nz] = size;
  let from = data;
  // Along x, a row at a time.
  let to = new Float32Array(data.length);
  for (let row = 0; row < data.length; row += nx) {
    let sum = 0;
    for (let i = 0; i < Math.min(r, nx); ++i) sum += from[row + i];
    for (let i = 0; i < nx; ++i) {
      if (i + r < nx) sum += from[row + i + r];
      to[row + i] = sum / (Math.min(nx - 1, i + r) - Math.max(0, i - r) + 1);
      if (i >= r) sum -= from[row + i - r];
    }
  }
  from = to;
  // Along y and z, whole rows (or sheets) together: neighbours in memory.
  for (const [n, stride, blocks] of [[ny, nx, nz], [nz, nx * ny, 1]]) {
    to = new Float32Array(data.length);
    const sum = new Float32Array(stride);
    for (let b = 0; b < blocks; ++b) {
      const start = b * n * stride;
      sum.fill(0);
      for (let i = 0; i < Math.min(r, n); ++i) for (let u = 0, k = start + i * stride; u < stride; ++u, ++k) sum[u] += from[k];
      for (let i = 0; i < n; ++i) {
        const over = 1 / (Math.min(n - 1, i + r) - Math.max(0, i - r) + 1);
        const out = start + i * stride;
        const next = i + r < n ? out + r * stride : -1;
        const last = i >= r ? out - r * stride : -1;
        if (next !== -1) for (let u = 0; u < stride; ++u) sum[u] += from[next + u];
        for (let u = 0; u < stride; ++u) to[out + u] = sum[u] * over;
        if (last !== -1) for (let u = 0; u < stride; ++u) sum[u] -= from[last + u];
      }
    }
    from = to;
  }
  return from;
}

/** Bricks of one level, by where they are. */
export class Bricks {
  private readonly at = new Map<number, number>();
  private readonly held: Float32Array[] = [];
  private lastKey = -1;
  private last: number | undefined;
  readonly grid: Vec3;

  constructor(readonly size: Vec3) {
    this.grid = size.map((s) => Math.ceil(s / BRICK)) as Vec3;
  }

  get count(): number {
    return this.held.length;
  }

  private key = (x: number, y: number, z: number) => (z * this.grid[1] + y) * this.grid[0] + x;

  /** Takes the bricks of a run. */
  add({ lo, count, block }: Run, dark: boolean, calm = true): void {
    const { size } = runBox(lo, count);
    const values = contrast(block, size, dark, calm);
    this.lastKey = -1;
    for (let bz = 0; bz < count[2]; ++bz)
      for (let by = 0; by < count[1]; ++by)
        for (let bx = 0; bx < count[0]; ++bx) {
          const out = new Float32Array(CUBE);
          for (let z = 0; z < BRICK; ++z)
            for (let y = 0; y < BRICK; ++y) {
              const i = ((bz * BRICK + PAD + z) * size[1] + by * BRICK + PAD + y) * size[0] + bx * BRICK + PAD;
              out.set(values.subarray(i, i + BRICK), (z * BRICK + y) * BRICK);
            }
          this.at.set(this.key(lo[0] + bx, lo[1] + by, lo[2] + bz), this.held.length);
          this.held.push(out);
        }
  }

  /** A voxel's place in arrays of `count` bricks; -1 where nothing was read. */
  index(x: number, y: number, z: number): number {
    if (x < 0 || y < 0 || z < 0 || x >= this.size[0] || y >= this.size[1] || z >= this.size[2]) return -1;
    const key = this.key(x >> 5, y >> 5, z >> 5);
    // A search asks for neighbours, mostly of one brick.
    if (key !== this.lastKey) [this.lastKey, this.last] = [key, this.at.get(key)];
    const b = this.last;
    return b === undefined ? -1 : b * CUBE + ((((z & 31) << 5) | (y & 31)) << 5) + (x & 31);
  }

  /** Turned about, so that what is darker stands out. */
  flip(): void {
    for (const values of this.held) for (let i = 0; i < CUBE; ++i) values[i] = -values[i];
  }

  value(index: number): number {
    return this.held[Math.floor(index / CUBE)][index % CUBE];
  }

  /** The place standing out most within `reach` voxels of another, and by how much. */
  brightest(at: Vec3, reach: number): { at: Vec3; value: number } {
    const c = at.map(Math.round) as Vec3;
    let best = { at: c, value: -Infinity };
    for (let z = c[2] - reach; z <= c[2] + reach; ++z)
      for (let y = c[1] - reach; y <= c[1] + reach; ++y)
        for (let x = c[0] - reach; x <= c[0] + reach; ++x) {
          const i = this.index(x, y, z);
          if (i !== -1 && this.value(i) > best.value) best = { at: [x, y, z], value: this.value(i) };
        }
    return best;
  }

  /** How much values spread here: what an end must stand out from. */
  spread(): number {
    let sum = 0;
    let n = 0;
    for (const values of this.held) for (let i = 0; i < CUBE; i += 7, ++n) sum += values[i] * values[i];
    return n === 0 ? 0 : Math.sqrt(sum / n);
  }
}

/** The bricks that hold any voxel within `reach` of these places, each once. */
export function bricksNear(places: Iterable<ArrayLike<number>>, reach: number, size: Vec3): Vec3[] {
  const out = new Map<string, Vec3>();
  for (const p of places) {
    const lo = [0, 1, 2].map((k) => Math.max(0, Math.floor(p[k] - reach)) >> 5);
    const hi = [0, 1, 2].map((k) => Math.min(size[k] - 1, Math.ceil(p[k] + reach)) >> 5);
    for (let z = lo[2]; z <= hi[2]; ++z) for (let y = lo[1]; y <= hi[1]; ++y) for (let x = lo[0]; x <= hi[0]; ++x) out.set(`${x},${y},${z}`, [x, y, z]);
  }
  return [...out.values()];
}

/** These bricks as runs along x, at most `most` bricks each. */
export function runsOf(bricks: Vec3[], most = 8): { lo: Vec3; count: Vec3 }[] {
  const out: { lo: Vec3; count: Vec3 }[] = [];
  for (const b of [...bricks].sort((p, q) => p[2] - q[2] || p[1] - q[1] || p[0] - q[0])) {
    const last = out.at(-1);
    if (last !== undefined && last.lo[2] === b[2] && last.lo[1] === b[1] && last.lo[0] + last.count[0] === b[0] && last.count[0] < most) ++last.count[0];
    else out.push({ lo: b, count: [1, 1, 1] });
  }
  return out;
}

/** Smallest first, by a value held apart. */
class Heap {
  private readonly items: number[] = [];
  private readonly by: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: number, by: number): void {
    const { items } = this;
    let i = items.length;
    items.push(item);
    this.by.push(by);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (this.by[up] <= by) break;
      items[i] = items[up];
      this.by[i] = this.by[up];
      i = up;
    }
    items[i] = item;
    this.by[i] = by;
  }

  pop(): number {
    const { items } = this;
    const out = items[0];
    const item = items.pop()!;
    const by = this.by.pop()!;
    const n = items.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && this.by[c + 1] < this.by[c]) ++c;
        if (this.by[c] >= by) break;
        items[i] = items[c];
        this.by[i] = this.by[c];
        i = c;
      }
      items[i] = item;
      this.by[i] = by;
    }
    return out;
  }
}

/**
 * The cheapest way from `a` to `b` (voxels) through the bricks held, both
 * ends included; undefined when no way is held.  `step` is a voxel's size.
 * `near`: only within so many voxels of a line, whose places are no further
 * apart than that.
 */
export function cheapestWay(bricks: Bricks, a: Vec3, b: Vec3, step: Vec3, near?: { line: Vec3[]; reach: number }): Vec3[] | undefined {
  const start = a.map(Math.round) as Vec3;
  const end = b.map(Math.round) as Vec3;
  const from = bricks.index(...start);
  const to = bricks.index(...end);
  if (from === -1 || to === -1) return undefined;
  // What counts as all branch: what the fainter end is, or without either, what stands out here.
  const ends = [start, end].map((p) => bricks.brightest(p, 1).value);
  const full = Math.max(Math.min(...ends), bricks.spread(), Number.MIN_VALUE);
  // Much brighter than both ends is another branch, more likely than not: soon dear, so that the way keeps to its own.
  // Still cheaper than no branch at all, for a branch that is itself brighter in places.
  const bright = 1.25 * Math.max(...ends, full);
  const n = bricks.count * CUBE;
  const cost = new Float64Array(n).fill(Infinity);
  const came = new Int8Array(n).fill(-1);
  const done = new Uint8Array(n);
  if (near !== undefined) {
    done.fill(1);
    const r = near.reach;
    for (const p of [...near.line, start, end]) {
      const [x, y, z] = p.map(Math.round);
      for (let dz = -r; dz <= r; ++dz)
        for (let dy = -r; dy <= r; ++dy) {
          const w = Math.floor(Math.sqrt(r * r - dz * dz - dy * dy));
          for (let dx = -w; dx <= w; ++dx) {
            const i = bricks.index(x + dx, y + dy, z + dz);
            if (i !== -1) done[i] = 0;
          }
        }
    }
  }
  const price = (i: number) => {
    const value = bricks.value(i);
    if (value > bright) return Math.min(NOTHING / 1.5, 1 + 40 * (value / bright - 1));
    const u = Math.min(1, Math.max(0, value / full));
    return 1 / (1 / NOTHING + (1 - 1 / NOTHING) * u * u);
  };
  const moves: { d: Vec3; length: number }[] = [];
  for (let z = -1; z <= 1; ++z) for (let y = -1; y <= 1; ++y) for (let x = -1; x <= 1; ++x) if (x || y || z) moves.push({ d: [x, y, z], length: Math.hypot(x * step[0], y * step[1], z * step[2]) });
  const left = (x: number, y: number, z: number) => Math.hypot((x - end[0]) * step[0], (y - end[1]) * step[1], (z - end[2]) * step[2]);
  // Voxels wait in the heap as one number, unpacked by the level's size.
  const [sx, sy] = bricks.size;
  const heap = new Heap();
  cost[from] = 0;
  heap.push((start[2] * sy + start[1]) * sx + start[0], left(...start));
  while (heap.size > 0) {
    const at = heap.pop();
    const x = at % sx;
    const y = Math.floor(at / sx) % sy;
    const z = Math.floor(at / (sx * sy));
    const i = bricks.index(x, y, z);
    if (done[i]) continue;
    done[i] = 1;
    if (i === to) {
      const way: Vec3[] = [end];
      let p: Vec3 = end;
      for (let k = i; k !== from; k = bricks.index(...p)) {
        const { d } = moves[came[k]];
        p = [p[0] - d[0], p[1] - d[1], p[2] - d[2]];
        way.push(p);
      }
      return way.reverse();
    }
    const here = price(i);
    for (let m = 0; m < 26; ++m) {
      const { d, length } = moves[m];
      const j = bricks.index(x + d[0], y + d[1], z + d[2]);
      if (j === -1 || done[j]) continue;
      const c = cost[i] + (length * (here + price(j))) / 2;
      if (c >= cost[j]) continue;
      cost[j] = c;
      came[j] = m;
      heap.push(at + (d[2] * sy + d[1]) * sx + d[0], c + left(x + d[0], y + d[1], z + d[2]));
    }
  }
  return undefined;
}

/** A way without its steps from voxel to voxel: each place the mean of its neighbours', the ends kept. */
export function smooth(way: Vec3[], reach = 2): Vec3[] {
  return way.map((p, i) => {
    const r = Math.min(reach, i, way.length - 1 - i);
    if (r === 0) return p;
    const sum: Vec3 = [0, 0, 0];
    for (let j = i - r; j <= i + r; ++j) for (let k = 0; k < 3; ++k) sum[k] += way[j][k] / (2 * r + 1);
    return sum;
  });
}

/** Which places of a line to keep so that it stays within `off` of all of them, and no link is longer than `most` (nm; `step` a voxel's size). */
export function thin(line: Vec3[], step: Vec3, off: number, most: number): number[] {
  const at = line.map((p) => p.map((v, k) => v * step[k]) as Vec3);
  const kept = new Set([0, line.length - 1]);
  const split = (a: number, b: number) => {
    if (b - a < 2) return;
    const d = [0, 1, 2].map((k) => at[b][k] - at[a][k]);
    const size = Math.hypot(...d);
    let [far, which] = [off, -1];
    for (let i = a + 1; i < b; ++i) {
      const e = [0, 1, 2].map((k) => at[i][k] - at[a][k]);
      const t = size === 0 ? 0 : Math.min(1, Math.max(0, (e[0] * d[0] + e[1] * d[1] + e[2] * d[2]) / size ** 2));
      const away = Math.hypot(e[0] - t * d[0], e[1] - t * d[1], e[2] - t * d[2]);
      if (away > far) [far, which] = [away, i];
    }
    if (which === -1 && size > most) which = (a + b) >> 1;
    if (which === -1) return;
    kept.add(which);
    split(a, which);
    split(which, b);
  };
  split(0, line.length - 1);
  return [...kept].sort((x, y) => x - y);
}

/** A cube of voxels about a place. */
export interface Block {
  data: Float32Array;
  size: Vec3;
  /** The first voxel's place in the level. */
  lo: Vec3;
}

function sample({ data, size, lo }: Block, x: number, y: number, z: number): number {
  const p = [x - lo[0], y - lo[1], z - lo[2]].map((v, k) => Math.min(size[k] - 1, Math.max(0, v)));
  const i = p.map((v, k) => Math.min(Math.max(0, size[k] - 2), Math.floor(v)));
  const f = p.map((v, k) => v - i[k]);
  let sum = 0;
  for (let c = 0; c < 8; ++c) {
    const o = [c & 1, (c >> 1) & 1, c >> 2];
    const w = (o[0] ? f[0] : 1 - f[0]) * (o[1] ? f[1] : 1 - f[1]) * (o[2] ? f[2] : 1 - f[2]);
    if (w > 0) sum += w * data[((i[2] + o[2]) * size[1] + i[1] + o[1]) * size[0] + i[0] + o[0]];
  }
  return sum;
}

const RAYS = 24;
const middle = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];

/**
 * How wide a branch is at a place: the radius (nm) of the circle of the
 * same area as its cut across `along`, whose edge is where the image is
 * half way between the branch and what surrounds it; and its middle there.
 * Undefined when it has no edge all round within `reach` (nm).  `clear`:
 * how many times its own unevenness the branch stands out from what
 * surrounds it.
 */
export function widthAt(block: Block, at: Vec3, along: Vec3, step: Vec3, dark: boolean, reach: number): { radius: number; centre: Vec3; clear: number } | undefined {
  // The cut's own axes, in nm.
  const size = Math.hypot(...along) || 1;
  const w = along.map((v) => v / size) as Vec3;
  const least = w.map(Math.abs).indexOf(Math.min(...w.map(Math.abs)));
  const e: Vec3 = [0, 0, 0];
  e[least] = 1;
  const cross = (p: Vec3, q: Vec3): Vec3 => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
  const unit = (p: Vec3) => p.map((v) => v / Math.hypot(...p)) as Vec3;
  const u = unit(cross(w, e));
  const v = cross(w, u);
  const value = (c: Vec3, a: number, b: number) => (dark ? -1 : 1) * sample(block, ...([0, 1, 2].map((k) => (c[k] + a * u[k] + b * v[k]) / step[k]) as Vec3));
  const rays = Array.from({ length: RAYS }, (_, i) => [Math.cos((2 * Math.PI * i) / RAYS), Math.sin((2 * Math.PI * i) / RAYS)]);
  const fine = Math.min(...step) / 4;
  const steps = Math.max(2, Math.floor(reach / fine));
  let centre = at.map((p, k) => p * step[k]) as Vec3;
  let radius: number | undefined;
  let clear = 0;
  for (let pass = 0; pass < 4; ++pass) {
    const profiles = rays.map(([a, b]) => Array.from({ length: steps + 1 }, (_, i) => value(centre, a * i * fine, b * i * fine)));
    // The branch: the mean over the middle, half its radius once that is known.
    const core = Math.max(1, Math.round((radius === undefined ? Math.min(...step) / 2 : radius / 2) / fine));
    let inside = 0;
    for (const p of profiles) for (let i = 0; i <= core; ++i) inside += p[i] / (RAYS * (core + 1));
    // What surrounds it: the darkest quarter of the cut at first, then the ring around it.
    const ring =
      radius === undefined
        ? (() => {
            const all = profiles.flat().sort((a, b) => a - b);
            return all[all.length >> 3];
          })()
        : middle(profiles.flatMap((p) => p.slice(Math.min(steps - 1, Math.round((1.6 * radius!) / fine)), Math.max(2, Math.round((3 * radius!) / fine)) + 1)));
    const half = (inside + ring) / 2;
    if (!(inside > ring)) return undefined;
    let uneven = 0;
    for (const p of profiles) for (let i = 0; i <= core; ++i) uneven += (p[i] - inside) ** 2 / (RAYS * (core + 1));
    clear = (inside - ring) / Math.max(Math.sqrt(uneven), 1e-9 * (inside - ring));
    const edges = profiles.map((p) => {
      for (let i = 1; i <= steps; ++i) if (p[i] < half) return (i - 1 + (p[i - 1] <= half ? 0 : (p[i - 1] - half) / (p[i - 1] - p[i]))) * fine;
      return Infinity;
    });
    const usual = middle(edges);
    if (!(usual > 0) || usual === Infinity) return undefined;
    // Where another branch touches, the edge is taken to be where it usually is.
    const cut = edges.map((r) => Math.min(r, 1.7 * usual));
    const shift = [0, 0];
    rays.forEach(([a, b], i) => {
      shift[0] += (2 * a * cut[i]) / RAYS;
      shift[1] += (2 * b * cut[i]) / RAYS;
    });
    radius = Math.sqrt(cut.reduce((s, r) => s + r * r, 0) / RAYS);
    if (pass < 3) centre = centre.map((c, k) => c + (shift[0] * u[k] + shift[1] * v[k]) / 2) as Vec3;
  }
  return { radius: radius!, centre: centre.map((c, k) => c / step[k]) as Vec3, clear };
}
