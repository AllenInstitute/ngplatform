/**
 * The surface map (plans/adaptive-multiscale.md, "levels from a surface map"), the pure part: where in an image detail
 * is needed, from the tissue's surface rather than from chunks or the camera.
 *
 * - Each region (REGION³ voxels of the base, as adaptive.ts) gets its **extinction**: the mean over its voxels of
 *   `density × opacity` (the transfer function's alpha, as the shaders' `sigma`), with the voxels the crop or a cut
 *   removes counted as clear.
 * - Its **depth** is the optical depth of its near side below the surface: the least, over paths from outside the
 *   image through the 26 neighbours, of the extinction × world length of the regions crossed before it. A region the
 *   outside reaches through clear space is at 0, whatever its own extinction (a thin plate in clear space is surface);
 *   a cavity reached only through tissue takes the depth of its walls; a cut face is at 0.
 * - Its **level** (0: the base; i: the i-th finer level, coarsest first, as `chooseLevels`): the finest within the
 *   first `shell` of depth, a level coarser each time the depth doubles; a region clear at the base stays at the base.
 * - **The fine map**: in the regions near the surface (the band), the same depth again voxel by voxel of the base, from
 *   the regions' depths round the band. A voxel with extinction that is shallow enough for a finer level marks every
 *   finer level's bricks within a voxel of it as **needed**; the rest of a region's bricks are left to the base, so
 *   only the bricks the shell passes through are read. Each region's level is then the finest any of its voxels (or
 *   its neighbours' within a voxel) wants.
 * - What the map costs to read: the distinct needed bricks each finer level has under it, against that level whole.
 */
import { BRICK_SIDE, type MsLevel, REGION, regionBricks, regionGrid, SLOT } from "./adaptive.js";

type V3 = [number, number, number];

/** Optical depth of the finest level's shell (1: about 37 % of the light still left at its back). */
export const SHELL = 1;
/** The most voxels the fine map finds the depth of (past it, the map stays at regions and every brick is read). */
export const FINE_VOXELS = 16e6;

/** What the map is made from: the base level the renderer holds, and the view's material, crop and cuts. */
export interface MapInput {
  /** The base level's values (0..255, x fastest), as the renderer holds them. */
  data: Uint8Array;
  size: V3;
  /** The transfer function: RGBA at n values over 0..255 (alpha used). */
  table: Float32Array;
  /** Extinction per world unit at opacity 1 (the view's `density`). */
  density: number;
  /** World from base voxel, 4 × 4 column-major (as `LiveParams.worldFromVox`). */
  worldFromVox: ArrayLike<number>;
  /** The crop, in base voxels: a voxel is kept when its centre is within lo … hi on each axis. */
  cropLo?: ArrayLike<number>;
  cropHi?: ArrayLike<number>;
  /** Cuts: world planes (a, b, c, d), four numbers each; a point w is removed where a·w + d < 0. */
  clips?: ArrayLike<number>;
  nclip?: number;
}

/** What makes a map different (a new one is made when this changes): the material, crop, cuts and voxel lengths. */
export function mapKey(input: MapInput): string {
  // The opacities, summed with weights (a change anywhere in the table changes it).
  let a = 0, b = 0;
  for (let i = 3; i < input.table.length; i += 4) {
    a += input.table[i];
    b += input.table[i] * (i + 1);
  }
  const W = Array.from(input.worldFromVox).slice(0, 12).map((x) => +x.toPrecision(6));
  const clips = Array.from(input.clips ?? []).slice(0, 4 * (input.nclip ?? 0)).map((x) => +x.toPrecision(6));
  return JSON.stringify([input.size, +a.toPrecision(8), +b.toPrecision(8), input.density, Array.from(input.cropLo ?? []), Array.from(input.cropHi ?? []), clips, W]);
}

export interface RegionExtinction {
  grid: V3;
  /** Each region's mean extinction per world unit. */
  sigma: Float32Array;
  /** 1 where a kept voxel of the region has any opacity. */
  occupied: Uint8Array;
}

/** The world length of a step of (dx, dy, dz) voxels times `scale` (REGION for regions). */
function stepLength(worldFromVox: ArrayLike<number>, d: V3, scale = REGION): number {
  const w = [0, 1, 2].map((r) => scale * (worldFromVox[r] * d[0] + worldFromVox[4 + r] * d[1] + worldFromVox[8 + r] * d[2]));
  return Math.hypot(w[0], w[1], w[2]);
}

/** The 26 neighbours' offsets and their world lengths, for steps of `scale` voxels. */
function neighbourSteps(worldFromVox: ArrayLike<number>, scale: number): { d: V3; len: number }[] {
  const out: { d: V3; len: number }[] = [];
  for (let dz = -1; dz <= 1; ++dz)
    for (let dy = -1; dy <= 1; ++dy)
      for (let dx = -1; dx <= 1; ++dx) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const d: V3 = [dx, dy, dz];
        out.push({ d, len: stepLength(worldFromVox, d, scale) });
      }
  return out;
}

/** The cuts in base voxel coordinates: value = p · (x, y, z) + q, removed where negative. */
function cutPlanes(input: MapInput): number[][] {
  const W = input.worldFromVox;
  const planes: number[][] = [];
  for (let i = 0; i < (input.nclip ?? 0); ++i) {
    const c = [0, 1, 2, 3].map((k) => input.clips![4 * i + k]);
    const p = [0, 1, 2].map((col) => c[0] * W[4 * col] + c[1] * W[4 * col + 1] + c[2] * W[4 * col + 2]);
    planes.push([...p, c[0] * W[12] + c[1] * W[13] + c[2] * W[14] + c[3]]);
  }
  return planes;
}

/** Opacity of each byte value, as the shaders' tf(t) (the nearest of the table's entries). */
function opacities(table: Float32Array): Float32Array {
  const entries = table.length / 4;
  const alpha = new Float32Array(256);
  for (let b = 0; b < 256; ++b) alpha[b] = Math.max(0, table[4 * Math.round((b / 255) * (entries - 1)) + 3]);
  return alpha;
}

/** The extinction (per world unit) of base voxel (x, y, z): 0 where it has no opacity or the crop or a cut removes it. */
export function medium(input: MapInput): (x: number, y: number, z: number) => number {
  const { data, size, density } = input;
  const alpha = opacities(input.table);
  const lo = input.cropLo ?? [-Infinity, -Infinity, -Infinity];
  const hi = input.cropHi ?? [Infinity, Infinity, Infinity];
  const planes = cutPlanes(input);
  return (x, y, z) => {
    const a = alpha[data[x + size[0] * (y + size[1] * z)]];
    if (a <= 0 || x < lo[0] || x > hi[0] || y < lo[1] || y > hi[1] || z < lo[2] || z > hi[2]) return 0;
    for (const p of planes) if (p[0] * x + p[1] * y + p[2] * z + p[3] < 0) return 0;
    return density * a;
  };
}

/**
 * Each region's extinction and whether it holds anything (pass `stop` to give up early, `pause` to let the page
 * breathe between slabs of the volume).
 */
export async function regionExtinction(input: MapInput, options: { stop?: () => boolean; pause?: () => Promise<void> } = {}): Promise<RegionExtinction | undefined> {
  const { data, size, density } = input;
  const [nx, ny, nz] = size;
  const grid = regionGrid(size);
  const n = grid[0] * grid[1] * grid[2];
  const alpha = opacities(input.table);
  const lo = input.cropLo ?? [-Infinity, -Infinity, -Infinity];
  const hi = input.cropHi ?? [Infinity, Infinity, Infinity];
  const x0 = Math.max(0, Math.ceil(lo[0])), x1 = Math.min(nx - 1, Math.floor(hi[0]));
  const planes = cutPlanes(input);
  const sum = new Float64Array(n);
  const count = new Float64Array(n);
  const occupied = new Uint8Array(n);
  const rx = Int32Array.from({ length: nx }, (_, x) => Math.floor(x / REGION));
  const slab = Math.max(1, Math.floor(4e6 / Math.max(1, nx * ny)));
  for (let z0 = 0; z0 < nz; z0 += slab) {
    if (z0 > 0) await options.pause?.();
    if (options.stop?.()) return undefined;
    for (let z = z0; z < Math.min(nz, z0 + slab); ++z) {
      const zin = z >= lo[2] && z <= hi[2];
      const rz = Math.floor(z / REGION) * grid[1];
      for (let y = 0; y < ny; ++y) {
        const row = (rz + Math.floor(y / REGION)) * grid[0];
        const base = (z * ny + y) * nx;
        // Every voxel counts toward its region's size; only kept ones toward its extinction.
        for (let x = 0; x < nx; ++x) count[row + rx[x]] += 1;
        if (!zin || y < lo[1] || y > hi[1]) continue;
        for (let x = x0; x <= x1; ++x) {
          const a = alpha[data[base + x]];
          if (a <= 0) continue;
          let cut = false;
          for (const p of planes) {
            if (p[0] * x + p[1] * y + p[2] * z + p[3] < 0) {
              cut = true;
              break;
            }
          }
          if (cut) continue;
          const r = row + rx[x];
          sum[r] += a;
          occupied[r] = 1;
        }
      }
    }
  }
  const sigma = new Float32Array(n);
  for (let r = 0; r < n; ++r) sigma[r] = count[r] > 0 ? (density * sum[r]) / count[r] : 0;
  return { grid, sigma, occupied };
}

/** A min-heap of (key, value), stale entries left in and skipped by the caller. */
class MinHeap {
  private keys = new Float64Array(1024);
  private vals = new Int32Array(1024);
  size = 0;

  push(k: number, v: number): void {
    if (this.size === this.keys.length) {
      const k2 = new Float64Array(2 * this.size), v2 = new Int32Array(2 * this.size);
      k2.set(this.keys);
      v2.set(this.vals);
      this.keys = k2;
      this.vals = v2;
    }
    const { keys, vals } = this;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= k) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = k;
    vals[i] = v;
  }

  pop(): number {
    const { keys, vals } = this;
    const top = vals[0];
    const k = keys[--this.size], v = vals[this.size];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= this.size) break;
      const c = l + 1 < this.size && keys[l + 1] < keys[l] ? l + 1 : l;
      if (keys[c] >= k) break;
      keys[i] = keys[c];
      vals[i] = vals[c];
      i = c;
    }
    keys[i] = k;
    vals[i] = v;
    return top;
  }
}

/**
 * Each region's optical depth below the surface (its near side): Dijkstra from outside the image over the 26
 * neighbours, a step from region a costing a's extinction × the step's world length.
 */
export function opticalDepth(sigma: Float32Array, grid: V3, worldFromVox: ArrayLike<number>): Float32Array {
  const [gx, gy, gz] = grid;
  const n = gx * gy * gz;
  const depth = new Float32Array(n).fill(Infinity);
  const steps = neighbourSteps(worldFromVox, REGION).map((s) => ({ ...s, off: s.d[0] + gx * (s.d[1] + gy * s.d[2]) }));
  const heap = new MinHeap();
  // The outside reaches every region on the image's faces.
  for (let z = 0, r = 0; z < gz; ++z)
    for (let y = 0; y < gy; ++y)
      for (let x = 0; x < gx; ++x, ++r)
        if (x === 0 || y === 0 || z === 0 || x === gx - 1 || y === gy - 1 || z === gz - 1) {
          depth[r] = 0;
          heap.push(0, r);
        }
  const done = new Uint8Array(n);
  while (heap.size > 0) {
    const r = heap.pop();
    if (done[r]) continue;
    done[r] = 1;
    const x = r % gx, y = Math.floor(r / gx) % gy, z = Math.floor(r / (gx * gy));
    const s = sigma[r];
    for (const { d, len, off } of steps) {
      const X = x + d[0], Y = y + d[1], Z = z + d[2];
      if (X < 0 || Y < 0 || Z < 0 || X >= gx || Y >= gy || Z >= gz) continue;
      const m = r + off;
      if (done[m]) continue;
      const t = depth[r] + s * len;
      if (t < depth[m]) {
        depth[m] = t;
        heap.push(t, m);
      }
    }
  }
  return depth;
}

/** The level a depth calls for (0: the base; `levels`: the finest). */
export function levelOfDepth(d: number, levels: number, shell = SHELL): number {
  if (levels === 0) return 0;
  const k = d < shell ? 0 : Number.isFinite(d) ? Math.floor(Math.log2(d / shell)) + 1 : levels;
  return Math.max(0, levels - k);
}

/**
 * Each region's level (0: the base; i: the i-th of `levels` finer ones, coarsest first, as `chooseLevels`): the
 * finest within `shell` of depth, one coarser each time the depth doubles; regions not `occupied` at the base.
 */
export function levelsFromDepth(depth: Float32Array, occupied: Uint8Array, levels: number, shell = SHELL): Uint8Array {
  const out = new Uint8Array(depth.length);
  for (let r = 0; r < depth.length; ++r) if (occupied[r]) out[r] = levelOfDepth(depth[r], levels, shell);
  return out;
}

/** A level's bricks along x, y and z. */
export function brickGrid(level: Pick<MsLevel, "size">): V3 {
  return level.size.map((s) => Math.ceil(s / BRICK_SIDE)) as V3;
}

/**
 * What a voxel seen at a level needs: every finer level's bricks reaching its neighbours' centres (as far as sampling
 * between it and them reaches), and the regions within a voxel of it at least that level. Shared by the fine map and
 * the camera's rays (visibility.ts).
 *
 * The bricks are not listed for every finer level: a voxel seen needs the bricks within a voxel of it at each of them,
 * and at a level 128 times finer that is some 2,000 bricks a voxel (tens of millions for a view of MICrONS EM). So the
 * voxels seen are kept (a byte a base voxel), and a fine level's brick is needed when a voxel seen lies within a voxel
 * of it, worked out when asked. Levels at most COARSE_MARKS times finer along every axis list their bricks as before
 * (a voxel marks at most 8 of theirs, and one of their bricks spans too many voxels to look through when asked).
 */
export class Needs {
  readonly regionLevel: Uint8Array;
  /** Per finer level: whether a brick (its index over `brickGrid`) is needed. */
  readonly bricks: BrickMarks;
  private readonly nb: V3[];
  /** The base voxels seen (1), x fastest. */
  private readonly seen: Uint8Array;
  /** Per finer level, its bricks listed (`COARSE_MARKS`); undefined where they are worked out when asked. */
  private readonly listed: (Set<number> | undefined)[];

  constructor(readonly grid: V3, readonly levels: MsLevel[], readonly size: V3) {
    this.regionLevel = new Uint8Array(grid[0] * grid[1] * grid[2]);
    this.nb = levels.map(brickGrid);
    this.seen = new Uint8Array(levels.length === 0 ? 0 : size[0] * size[1] * size[2]);
    this.listed = levels.map((l) => (l.scale.every((s) => s <= COARSE_MARKS) ? new Set<number>() : undefined));
    this.bricks = levels.map((_, j) => this.listed[j] ?? { has: (b: number) => this.near(j, b) });
  }

  /** Base voxel `v` (integer x, y, z) seen, wanting level `lvl` (1: the coarsest finer). */
  mark(x: number, y: number, z: number, lvl: number): void {
    const [gx, gy] = this.grid;
    const v = [x, y, z];
    const r0 = v.map((c) => Math.max(0, Math.floor((c - 1) / REGION)));
    const r1 = v.map((c, k) => Math.min(this.grid[k] - 1, Math.floor((c + 1) / REGION)));
    for (let rz = r0[2]; rz <= r1[2]; ++rz)
      for (let ry = r0[1]; ry <= r1[1]; ++ry)
        for (let rx = r0[0]; rx <= r1[0]; ++rx) {
          const r = rx + gx * (ry + gy * rz);
          if (this.regionLevel[r] < lvl) this.regionLevel[r] = lvl;
        }
    const at = x + this.size[0] * (y + this.size[1] * z);
    if (this.seen[at] === 1) return;
    this.seen[at] = 1;
    for (let j = 0; j < this.levels.length; ++j) {
      const marks = this.listed[j];
      if (marks === undefined) continue;
      const lv = this.levels[j], g = this.nb[j];
      const b0 = [0, 0, 0], b1 = [0, 0, 0];
      for (let k = 0; k < 3; ++k) {
        const ulo = (v[k] - 1) * lv.scale[k] + lv.offset[k];
        const uhi = (v[k] + 1) * lv.scale[k] + lv.offset[k];
        b0[k] = Math.max(0, Math.floor((ulo + 0.5) / BRICK_SIDE));
        b1[k] = Math.min(g[k] - 1, Math.floor((uhi + 0.5) / BRICK_SIDE));
      }
      for (let bz = b0[2]; bz <= b1[2]; ++bz) for (let by = b0[1]; by <= b1[1]; ++by) for (let bx = b0[0]; bx <= b1[0]; ++bx) marks.add(bx + g[0] * (by + g[1] * bz));
    }
  }

  /**
   * Whether a voxel seen lies within a voxel of brick `b` of finer level `j` (0: the coarsest finer): the voxels v
   * whose marks (as `mark` lists them: level voxels (v ± 1) × scale + offset, + 0.5, over BRICK_SIDE) reach it.
   */
  private near(j: number, b: number): boolean {
    const lv = this.levels[j], g = this.nb[j];
    const brick = [b % g[0], Math.floor(b / g[0]) % g[1], Math.floor(b / (g[0] * g[1]))];
    const lo = [0, 0, 0], hi = [0, 0, 0];
    for (let k = 0; k < 3; ++k) {
      const s = lv.scale[k], o = lv.offset[k];
      lo[k] = Math.max(0, Math.ceil((brick[k] * BRICK_SIDE - 0.5 - o) / s - 1));
      hi[k] = Math.min(this.size[k] - 1, Math.ceil(((brick[k] + 1) * BRICK_SIDE - 0.5 - o) / s + 1) - 1);
    }
    const [nx, ny] = this.size;
    for (let z = lo[2]; z <= hi[2]; ++z) for (let y = lo[1]; y <= hi[1]; ++y) for (let x = lo[0]; x <= hi[0]; ++x) if (this.seen[x + nx * (y + ny * z)] === 1) return true;
    return false;
  }
}

/** Levels at most this many times finer than the base along every axis list their bricks marked (`Needs`). */
export const COARSE_MARKS = 8;

/** A finer level's bricks needed: whether brick `b` (its index, x fastest over `brickGrid`) is. */
export interface LevelMarks {
  has(b: number): boolean;
}

/** Per finer level (coarsest first), its bricks needed. */
export type BrickMarks = LevelMarks[];

export interface FineMap {
  /** Each region's level: the finest any voxel within a voxel of it wants (0: the base). */
  regionLevel: Uint8Array;
  /** Per finer level (coarsest first): its bricks (x fastest over `brickGrid`) the shell needs. */
  bricks: BrickMarks;
  /** Voxels whose depth was found (the band's). */
  voxels: number;
  /** With `keepVoxels`: the band's regions, and each of their voxels' level (REGION³ a region, x fastest; 0: the base). */
  band?: { regions: number[]; level: Uint8Array };
}

/**
 * The fine map (see the top): the band is the occupied regions shallower than twice the depth at which the base takes
 * over; their voxels' depths are found by Dijkstra over the 26 neighbours, from the outside and from the regions round
 * the band (at their depth). "too large" when the band has more than `maxVoxels`; undefined when stopped.
 */
export async function fineMap(
  input: MapInput,
  coarse: { grid: V3; depth: Float32Array; occupied: Uint8Array },
  levels: MsLevel[],
  options: { shell?: number; maxVoxels?: number; keepVoxels?: boolean; stop?: () => boolean; pause?: () => Promise<void> } = {},
): Promise<FineMap | "too large" | undefined> {
  const L = levels.length;
  const shell = options.shell ?? SHELL;
  const [gx, gy, gz] = coarse.grid;
  const [nx, ny, nz] = input.size;
  const nr = gx * gy * gz;
  const needs = new Needs(coarse.grid, levels, input.size);
  if (L === 0) return { regionLevel: needs.regionLevel, bricks: needs.bricks, voxels: 0 };
  // From this depth on a voxel is drawn at the base.
  const limit = shell * 2 ** (L - 1);
  const bandOf = new Int32Array(nr).fill(-1);
  const list: number[] = [];
  for (let r = 0; r < nr; ++r) {
    if (coarse.occupied[r] && coarse.depth[r] < 2 * limit) {
      bandOf[r] = list.length;
      list.push(r);
    }
  }
  const R3 = REGION ** 3;
  const N = list.length * R3;
  if (N > (options.maxVoxels ?? FINE_VOXELS)) return "too large";
  if (options.stop?.()) return undefined;
  const sigmaAt = medium(input);
  const regionOf = (x: number, y: number, z: number) => Math.floor(x / REGION) + gx * (Math.floor(y / REGION) + gy * Math.floor(z / REGION));
  // Each band voxel's extinction (-1: past the image's edge, in a region at its edge).
  const sig = new Float32Array(N).fill(-1);
  const origin = (b: number): V3 => {
    const r = list[b];
    return [(r % gx) * REGION, (Math.floor(r / gx) % gy) * REGION, Math.floor(r / (gx * gy)) * REGION];
  };
  for (let b = 0; b < list.length; ++b) {
    if (b > 0 && b % 4096 === 0) {
      await options.pause?.();
      if (options.stop?.()) return undefined;
    }
    const [ox, oy, oz] = origin(b);
    for (let lz = 0; lz < REGION && oz + lz < nz; ++lz)
      for (let ly = 0; ly < REGION && oy + ly < ny; ++ly)
        for (let lx = 0; lx < REGION && ox + lx < nx; ++lx) sig[b * R3 + lx + REGION * (ly + REGION * lz)] = sigmaAt(ox + lx, oy + ly, oz + lz);
  }
  const steps = neighbourSteps(input.worldFromVox, 1);
  const depth = new Float32Array(N).fill(Infinity);
  const heap = new MinHeap();
  const nodeAt = (x: number, y: number, z: number) => {
    const b = bandOf[regionOf(x, y, z)];
    return b < 0 ? -1 : b * R3 + (x % REGION) + REGION * ((y % REGION) + REGION * (z % REGION));
  };
  // Seeds: band voxels beside the outside (depth 0) or beside a voxel of a region outside the band (that region's
  // depth, then across that voxel).
  for (let b = 0; b < list.length; ++b) {
    if (b > 0 && b % 1024 === 0) {
      await options.pause?.();
      if (options.stop?.()) return undefined;
    }
    const r = list[b];
    const rgx = r % gx, rgy = Math.floor(r / gx) % gy, rgz = Math.floor(r / (gx * gy));
    // A region whose 26 neighbours are all in the band and within the image has no seeds.
    let inner = rgx > 0 && rgy > 0 && rgz > 0 && rgx < gx - 1 && rgy < gy - 1 && rgz < gz - 1;
    for (let dz = -1; inner && dz <= 1; ++dz) for (let dy = -1; inner && dy <= 1; ++dy) for (let dx = -1; inner && dx <= 1; ++dx) if (bandOf[r + dx + gx * (dy + gy * dz)] < 0) inner = false;
    if (inner) continue;
    const [ox, oy, oz] = origin(b);
    for (let lz = 0; lz < REGION; ++lz)
      for (let ly = 0; ly < REGION; ++ly)
        for (let lx = 0; lx < REGION; ++lx) {
          const node = b * R3 + lx + REGION * (ly + REGION * lz);
          if (sig[node] < 0) continue;
          // Only a voxel on its region's faces has neighbours elsewhere.
          if (lx > 0 && ly > 0 && lz > 0 && lx < REGION - 1 && ly < REGION - 1 && lz < REGION - 1) continue;
          const x = ox + lx, y = oy + ly, z = oz + lz;
          let best = Infinity;
          for (const { d, len } of steps) {
            const X = x + d[0], Y = y + d[1], Z = z + d[2];
            if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) {
              best = 0;
              break;
            }
            const r2 = regionOf(X, Y, Z);
            if (bandOf[r2] >= 0) continue;
            const t = coarse.depth[r2] + sigmaAt(X, Y, Z) * len;
            if (t < best) best = t;
          }
          if (best < Infinity) {
            depth[node] = best;
            heap.push(best, node);
          }
        }
  }
  const done = new Uint8Array(N);
  let pops = 0;
  while (heap.size > 0) {
    const node = heap.pop();
    if (done[node]) continue;
    done[node] = 1;
    if (++pops % 262144 === 0) {
      await options.pause?.();
      if (options.stop?.()) return undefined;
    }
    const b = Math.floor(node / R3), l = node - b * R3;
    const [ox, oy, oz] = origin(b);
    const x = ox + (l % REGION), y = oy + (Math.floor(l / REGION) % REGION), z = oz + Math.floor(l / (REGION * REGION));
    const s = sig[node];
    const dn = depth[node];
    for (const { d, len } of steps) {
      const X = x + d[0], Y = y + d[1], Z = z + d[2];
      if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
      const m = nodeAt(X, Y, Z);
      if (m < 0 || done[m]) continue;
      const t = dn + s * len;
      if (t < depth[m]) {
        depth[m] = t;
        heap.push(t, m);
      }
    }
  }
  // Each voxel with extinction shallow enough for a finer level: its level, the regions and every finer level's bricks
  // within a voxel of it.
  const keep = options.keepVoxels ? new Uint8Array(N) : undefined;
  for (let node = 0; node < N; ++node) {
    if (node > 0 && node % 2097152 === 0) {
      await options.pause?.();
      if (options.stop?.()) return undefined;
    }
    if (!(sig[node] > 0) || !(depth[node] < limit)) continue;
    const lvl = levelOfDepth(depth[node], L, shell);
    if (lvl === 0) continue;
    if (keep) keep[node] = lvl;
    const b = Math.floor(node / R3), l = node - b * R3;
    const [ox, oy, oz] = origin(b);
    needs.mark(ox + (l % REGION), oy + (Math.floor(l / REGION) % REGION), oz + Math.floor(l / (REGION * REGION)), lvl);
  }
  return { regionLevel: needs.regionLevel, bricks: needs.bricks, voxels: N, ...(keep ? { band: { regions: list, level: keep } } : {}) };
}

export interface MapCost {
  /** Per finer level (coarsest first): regions drawn at it, distinct bricks it needs, and its bricks whole. */
  levels: { path: string; regions: number; bricks: number; whole: number }[];
  /** Regions at the base, and in all. */
  base: number;
  regions: number;
  /** Bytes the map reads (a byte a voxel, bricks with their apron) and the finest level whole. */
  bytes: number;
  finestBytes: number;
}

/**
 * What reading the map's choice costs: the distinct bricks each finer level needs (a brick two regions share, once;
 * with `needed`, only the bricks it says the shell needs: `level` 1 for the coarsest finer level, `brick` its index).
 */
export function mapCost(chosen: Uint8Array, grid: V3, levels: MsLevel[], baseSize: V3, needed?: (level: number, brick: number) => boolean): MapCost {
  const keys = levels.map(() => new Set<number>());
  const regions = levels.map(() => 0);
  let base = 0;
  for (let z = 0, r = 0; z < grid[2]; ++z)
    for (let y = 0; y < grid[1]; ++y)
      for (let x = 0; x < grid[0]; ++x, ++r) {
        const l = chosen[r];
        if (l === 0) {
          ++base;
          continue;
        }
        const level = levels[l - 1];
        regions[l - 1] += 1;
        const nb = brickGrid(level);
        const { b0, n } = regionBricks([x, y, z], level, baseSize);
        for (let k = 0; k < n[2]; ++k)
          for (let j = 0; j < n[1]; ++j)
            for (let i = 0; i < n[0]; ++i) {
              const key = b0[0] + i + nb[0] * (b0[1] + j + nb[1] * (b0[2] + k));
              if (needed === undefined || needed(l, key)) keys[l - 1].add(key);
            }
      }
  const out = levels.map((level, i) => ({
    path: level.path,
    regions: regions[i],
    bricks: keys[i].size,
    whole: level.size.reduce((a, s) => a * Math.ceil(s / BRICK_SIDE), 1),
  }));
  const finest = levels[levels.length - 1];
  return {
    levels: out,
    base,
    regions: chosen.length,
    bytes: out.reduce((a, l) => a + l.bricks * SLOT ** 3, 0),
    finestBytes: finest ? finest.size[0] * finest.size[1] * finest.size[2] : 0,
  };
}

export interface SurfaceMap extends RegionExtinction {
  /** Each region's depth (its near side). */
  depth: Float32Array;
  /** Each region's level (0: the base): the fine map's, or the regions' own where there is none. */
  chosen: Uint8Array;
  /** The fine map, unless it was not asked for or its band was too large (`fineSkipped` then says so). */
  fine?: FineMap;
  fineSkipped?: string;
  cost: MapCost;
}

/** Whether the map needs brick `brick` (its index over `brickGrid`) of finer level `level` (1: the coarsest finer). */
export function mapNeeds(map: Pick<SurfaceMap, "fine">, level: number, brick: number): boolean {
  return map.fine === undefined || map.fine.bricks[level - 1].has(brick);
}

/** The whole map for an image's base and its finer levels (`finerLevels`): the regions', then the fine one. */
export async function surfaceMap(
  input: MapInput,
  levels: MsLevel[],
  options: { shell?: number; fine?: boolean; maxVoxels?: number; keepVoxels?: boolean; stop?: () => boolean; pause?: () => Promise<void> } = {},
): Promise<SurfaceMap | undefined> {
  const ext = await regionExtinction(input, options);
  if (ext === undefined) return undefined;
  const depth = opticalDepth(ext.sigma, ext.grid, input.worldFromVox);
  let chosen = levelsFromDepth(depth, ext.occupied, levels.length, options.shell ?? SHELL);
  let fine: FineMap | undefined;
  let fineSkipped: string | undefined;
  if (options.fine !== false && levels.length > 0) {
    const f = await fineMap(input, { grid: ext.grid, depth, occupied: ext.occupied }, levels, options);
    if (f === undefined) return undefined;
    if (f === "too large") fineSkipped = `the surface band has more than ${((options.maxVoxels ?? FINE_VOXELS) / 1e6).toFixed(0)} M voxels`;
    else {
      fine = f;
      chosen = f.regionLevel;
    }
  }
  const map = { ...ext, depth, chosen, fine, fineSkipped };
  return { ...map, cost: mapCost(chosen, ext.grid, levels, input.size, fine ? (l, b) => mapNeeds(map, l, b) : undefined) };
}

/**
 * The map's level at each voxel of the base, as a layer shows it: 0 clear (or cut away), 1 the base, 2 … the finer
 * levels, coarsest first (the fine map's where it was kept, else its region's).
 */
export function voxelLevels(input: MapInput, map: SurfaceMap): Uint8Array {
  const [nx, ny, nz] = input.size;
  const sigmaAt = medium(input);
  const out = new Uint8Array(nx * ny * nz);
  const band = map.fine?.band;
  const [gx, gy] = map.grid;
  const bandOf = new Map<number, number>();
  band?.regions.forEach((r, b) => bandOf.set(r, b));
  for (let z = 0, i = 0; z < nz; ++z)
    for (let y = 0; y < ny; ++y)
      for (let x = 0; x < nx; ++x, ++i) {
        if (sigmaAt(x, y, z) <= 0) continue;
        const r = Math.floor(x / REGION) + gx * (Math.floor(y / REGION) + gy * Math.floor(z / REGION));
        if (band === undefined) {
          out[i] = 1 + map.chosen[r];
          continue;
        }
        const b = bandOf.get(r);
        out[i] = 1 + (b === undefined ? 0 : band.level[b * REGION ** 3 + (x % REGION) + REGION * ((y % REGION) + REGION * (z % REGION))]);
      }
  return out;
}

/**
 * The region grid's voxel to RAS (row-major), from the base's: region (i, j, k) at its centre, base voxel
 * REGION · i + (REGION − 1) / 2.
 */
export function regionToRas(voxelToRas: ArrayLike<number>): number[] {
  const m = Array.from(voxelToRas);
  const c = (REGION - 1) / 2;
  const out = m.slice();
  for (let r = 0; r < 3; ++r) {
    for (let k = 0; k < 3; ++k) out[4 * r + k] = REGION * m[4 * r + k];
    out[4 * r + 3] = m[4 * r + 3] + c * (m[4 * r] + m[4 * r + 1] + m[4 * r + 2]);
  }
  return out;
}

/** The map as a layer shows it: 0 clear (or cut away), 1 the base, 2 … the finer levels, coarsest first. */
export function shownLevels(map: Pick<SurfaceMap, "chosen" | "occupied">): Uint8Array {
  return map.chosen.map((l, r) => (map.occupied[r] ? l + 1 : 0));
}

/**
 * A NIfTI-1 single file of a grid's values (uint8 or float32), placed by `voxelToRas` (row-major) as its sform:
 * opened as data made in the page, the app serves it to the viewer as an OME-Zarr.
 */
export function mapNifti(values: Uint8Array | Float32Array, size: V3, voxelToRas: ArrayLike<number>, description: string): Uint8Array {
  const float = values instanceof Float32Array;
  const out = new Uint8Array(352 + values.byteLength);
  const v = new DataView(out.buffer);
  v.setInt32(0, 348, true);
  [3, ...size, 1, 1, 1, 1].forEach((d, k) => v.setInt16(40 + 2 * k, d, true));
  v.setInt16(70, float ? 16 : 2, true);
  v.setInt16(72, float ? 32 : 8, true);
  const m = voxelToRas;
  const pixdim = [0, 1, 2].map((c) => Math.hypot(m[c], m[4 + c], m[8 + c]));
  [1, ...pixdim, 0, 0, 0, 0].forEach((d, k) => v.setFloat32(76 + 4 * k, d, true));
  v.setFloat32(108, 352, true); // vox_offset
  v.setFloat32(112, 1, true); // scl_slope
  out[123] = 2; // millimetres
  out.set(new TextEncoder().encode(description.slice(0, 79)), 148);
  v.setInt16(254, 2, true); // sform_code: aligned
  for (let r = 0; r < 3; ++r) for (let c = 0; c < 4; ++c) v.setFloat32(280 + 16 * r + 4 * c, m[4 * r + c], true);
  out.set([110, 43, 49, 0], 344); // "n+1"
  out.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), 352);
  return out;
}
