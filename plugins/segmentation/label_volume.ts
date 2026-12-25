/**
 * A label volume held in the page: voxels in chunks of 64³, made only where
 * something is painted, so a mask on a whole-brain grid costs what is drawn
 * on it.  It answers as an OME-Zarr store (Zarr v3, raw little-endian
 * chunks), with a pyramid whose coarser levels are made from the level
 * below when asked for (a coarse voxel takes the first label among the
 * eight it covers, so thin strokes still show zoomed out) and kept until a
 * stroke changes them.
 *
 * Voxels are x fastest, in a chunk and in a block; chunk (cx, cy, cz) is
 * key cx + gx·(cy + gy·cz) at level 0.
 */
import { type LevelGrid, omeZarrMetadata, pyramidGrids } from "../registration/volume_io.js";
import type { Mat4 } from "../annotations/geometry.js";

export type LabelType = "uint8" | "uint16" | "uint32";
export type LabelArray = Uint8Array | Uint16Array | Uint32Array;

export const LABEL_ARRAYS = { uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array } as const;
export const LABEL_MAX: Record<LabelType, number> = { uint8: 255, uint16: 65535, uint32: 4294967295 };

export const CHUNK = 64;
const C3 = CHUNK * CHUNK * CHUNK;

export type Vec3 = [number, number, number];

/** Whether every voxel of a chunk is 0. */
export function isEmpty(c: ArrayLike<number>): boolean {
  for (let i = 0; i < c.length; ++i) if (c[i] !== 0) return false;
  return true;
}

export interface Box {
  lo: [number, number, number];
  /** Exclusive. */
  hi: [number, number, number];
}

export class LabelVolume {
  readonly grid: [number, number, number];
  protected readonly chunks = new Map<number, LabelArray>();
  /** Each chunk's labels and their voxels, counted when asked for and kept until it changes. */
  protected readonly chunkCounts = new Map<number, Map<number, number>>();
  /** Coarser levels' chunks, made when asked for (null: nothing there). */
  protected readonly coarse: Map<string, LabelArray | null>[];
  readonly levels: LevelGrid[];
  protected metadata: Map<string, Uint8Array> | undefined;
  /** Counts each change, for whoever caches what it read. */
  version = 0;
  /** Segments no tool may change: not a voxel taken from them, nor given to them (`Stroke.set`). */
  readonly locked = new Set<number>();
  /** The server refused pieces of what it was made from (labels copied, or an image a tool read), taken as empty: its volumes may be wrong. */
  unread = false;

  constructor(
    readonly size: [number, number, number],
    readonly type: LabelType,
    readonly voxelToRas: Mat4,
    readonly name = "labels",
    levels?: LevelGrid[],
  ) {
    this.grid = size.map((n) => Math.ceil(n / CHUNK)) as [number, number, number];
    // A coarse voxel sums up the 2 × 2 × 2 below it, so it is placed at
    // their centre (as a mean would be): placed at its first voxel instead,
    // a stroke one section thick would show half a coarse voxel off, often
    // in the next section, when zoomed out.  (A volume edited in place
    // takes its original's levels instead.)
    this.levels = levels ?? pyramidGrids({ size, voxelToRas }, false, CHUNK);
    this.coarse = this.levels.map(() => new Map());
  }

  get chunkCount(): number {
    return this.chunks.size;
  }

  /** Bytes held in chunks at level 0. */
  get bytes(): number {
    return this.chunks.size * C3 * LABEL_ARRAYS[this.type].BYTES_PER_ELEMENT;
  }

  key(cx: number, cy: number, cz: number): number {
    return cx + this.grid[0] * (cy + this.grid[1] * cz);
  }

  coords(key: number): [number, number, number] {
    const [gx, gy] = this.grid;
    return [key % gx, Math.floor(key / gx) % gy, Math.floor(key / (gx * gy))];
  }

  inside(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < this.size[0] && y < this.size[1] && z < this.size[2];
  }

  get(x: number, y: number, z: number): number {
    if (!this.inside(x, y, z)) return 0;
    const c = this.chunks.get(this.key(x >> 6, y >> 6, z >> 6));
    return c === undefined ? 0 : c[(x & 63) + CHUNK * ((y & 63) + CHUNK * (z & 63))];
  }

  /** A chunk by key, made (zeros) when `create`. */
  chunk(key: number, create = false): LabelArray | undefined {
    let c = this.chunks.get(key);
    if (c === undefined && create) {
      c = new LABEL_ARRAYS[this.type](C3);
      this.chunks.set(key, c);
    }
    return c;
  }

  /** The keys of the chunks there are. */
  keys(): number[] {
    return [...this.chunks.keys()];
  }

  /**
   * The volume's own copy of a chunk (what undo keeps): here every chunk
   * there is; a volume edited in place has its own only where edited.
   */
  own(key: number): LabelArray | undefined {
    return this.chunks.get(key);
  }

  /** Whether the volume has its own chunk there (in memory or, edited in place, set aside in the browser). */
  edited(key: number): boolean {
    return this.chunks.has(key);
  }

  /** After a stroke: a chunk that now says nothing of its own is dropped (here, one all 0). */
  settle(key: number): void {
    const c = this.chunks.get(key);
    if (c !== undefined && isEmpty(c)) this.putChunk(key, undefined);
  }

  /**
   * Has the chunks in a box (voxels, `hi` exclusive) ready to read and
   * write at once, until the returned function is called.  Here they
   * always are; a volume edited in place reads its original's first.
   */
  async prepare(_lo: Vec3, _hi: Vec3, _signal?: AbortSignal): Promise<() => void> {
    return () => {};
  }

  /** As `prepare`, for chunks by key. */
  async prepareKeys(_keys: Iterable<number>): Promise<() => void> {
    return () => {};
  }

  /** How many chunks a box (voxels, `hi` exclusive) touches. */
  chunksIn(lo: Vec3, hi: Vec3): number {
    let n = 1;
    for (let k = 0; k < 3; ++k) {
      const a = Math.max(0, Math.floor(lo[k] / CHUNK));
      const b = Math.min(this.grid[k], Math.ceil(hi[k] / CHUNK));
      n *= Math.max(0, b - a);
    }
    return n;
  }

  /** A change counter of a chunk, for whoever keeps it elsewhere (`keptAt`). */
  versionOf(_key: number): number {
    return 0;
  }

  /** Chunks written to the browser's storage as they were at these versions (a volume edited in place may then let them go from memory). */
  keptAt(_keys: number[], _versions: number[]): void {}

  /** Puts a chunk in (or, undefined, takes it out): undo and redo do. */
  putChunk(key: number, data: LabelArray | undefined): void {
    if (data === undefined) this.chunks.delete(key);
    else this.chunks.set(key, data);
    this.changed(key);
  }

  /** Marks a chunk changed: the coarser chunks over it are made again when next asked for. */
  changed(key: number): void {
    this.chunkCounts.delete(key);
    const [cx, cy, cz] = this.coords(key);
    for (let level = 1; level < this.levels.length; ++level) this.coarse[level].delete(`${cx >> level}/${cy >> level}/${cz >> level}`);
    ++this.version;
  }

  /** Index of a voxel inside its chunk. */
  static offset(x: number, y: number, z: number): number {
    return (x & 63) + CHUNK * ((y & 63) + CHUNK * (z & 63));
  }

  // ---------------------------------------------------------- reading out

  /** The box of the voxels that are not 0; undefined when there are none. */
  paintedBox(value?: number): Box | undefined {
    const lo: [number, number, number] = [Infinity, Infinity, Infinity];
    const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const [key, c] of this.chunks) {
      const [cx, cy, cz] = this.coords(key);
      let i = 0;
      for (let z = 0; z < CHUNK; ++z) {
        for (let y = 0; y < CHUNK; ++y) {
          for (let x = 0; x < CHUNK; ++x, ++i) {
            const v = c[i];
            if (v === 0 || (value !== undefined && v !== value)) continue;
            const X = cx * CHUNK + x;
            const Y = cy * CHUNK + y;
            const Z = cz * CHUNK + z;
            if (X < lo[0]) lo[0] = X;
            if (Y < lo[1]) lo[1] = Y;
            if (Z < lo[2]) lo[2] = Z;
            if (X >= hi[0]) hi[0] = X + 1;
            if (Y >= hi[1]) hi[1] = Y + 1;
            if (Z >= hi[2]) hi[2] = Z + 1;
          }
        }
      }
    }
    return lo[0] === Infinity ? undefined : { lo, hi };
  }

  /** The labels used, with their voxel counts (only chunks changed since last asked are counted again). */
  counts(): Map<number, number> {
    const out = new Map<number, number>();
    for (const [key, c] of this.chunks) {
      let own = this.chunkCounts.get(key);
      if (own === undefined) {
        own = new Map();
        for (let i = 0; i < c.length; ++i) {
          const v = c[i];
          if (v !== 0) own.set(v, (own.get(v) ?? 0) + 1);
        }
        this.chunkCounts.set(key, own);
      }
      for (const [v, n] of own) out.set(v, (out.get(v) ?? 0) + n);
    }
    return out;
  }

  /**
   * The voxel of a label nearest the mean of its voxels (the mean itself
   * may fall outside a curved or hollow shape); undefined when it is not
   * painted.
   */
  centre(value: number): [number, number, number] | undefined {
    const sum = [0, 0, 0];
    let n = 0;
    const visit = (f: (x: number, y: number, z: number) => void) => {
      for (const [key, c] of this.chunks) {
        if (this.chunkCounts.get(key)?.has(value) === false) continue;
        const [cx, cy, cz] = this.coords(key);
        for (let i = 0; i < c.length; ++i) if (c[i] === value) f(cx * CHUNK + (i & 63), cy * CHUNK + ((i >> 6) & 63), cz * CHUNK + (i >> 12));
      }
    };
    visit((x, y, z) => {
      sum[0] += x;
      sum[1] += y;
      sum[2] += z;
      ++n;
    });
    if (n === 0) return undefined;
    const mean = sum.map((s) => s / n);
    let best: [number, number, number] = [0, 0, 0];
    let bestD = Infinity;
    visit((x, y, z) => {
      const d = (x - mean[0]) ** 2 + (y - mean[1]) ** 2 + (z - mean[2]) ** 2;
      if (d < bestD) {
        bestD = d;
        best = [x, y, z];
      }
    });
    return best;
  }

  /** A block of voxels (x fastest), the whole volume unless a box is given. */
  dense(box: Box = { lo: [0, 0, 0], hi: this.size }): LabelArray {
    const [sx, sy, sz] = [0, 1, 2].map((k) => box.hi[k] - box.lo[k]);
    const out = new LABEL_ARRAYS[this.type](sx * sy * sz);
    for (const [key, c] of this.chunks) {
      const origin = this.coords(key).map((v) => v * CHUNK);
      const from = [0, 1, 2].map((k) => Math.max(origin[k], box.lo[k]));
      const to = [0, 1, 2].map((k) => Math.min(origin[k] + CHUNK, box.hi[k]));
      if (from.some((v, k) => v >= to[k])) continue;
      const run = to[0] - from[0];
      for (let z = from[2]; z < to[2]; ++z) {
        for (let y = from[1]; y < to[1]; ++y) {
          const src = from[0] - origin[0] + CHUNK * (y - origin[1] + CHUNK * (z - origin[2]));
          const dst = from[0] - box.lo[0] + sx * (y - box.lo[1] + sy * (z - box.lo[2]));
          out.set(c.subarray(src, src + run), dst);
        }
      }
    }
    return out;
  }

  /** Fills from a block (x fastest) of the whole volume; chunks all 0 are not kept. */
  load(data: ArrayLike<number>): void {
    this.chunks.clear();
    const [nx, ny, nz] = this.size;
    for (let cz = 0; cz < this.grid[2]; ++cz) {
      for (let cy = 0; cy < this.grid[1]; ++cy) {
        for (let cx = 0; cx < this.grid[0]; ++cx) {
          let chunk: LabelArray | undefined;
          for (let z = 0; z < CHUNK && cz * CHUNK + z < nz; ++z) {
            for (let y = 0; y < CHUNK && cy * CHUNK + y < ny; ++y) {
              const row = cx * CHUNK + nx * (cy * CHUNK + y + ny * (cz * CHUNK + z));
              const run = Math.min(CHUNK, nx - cx * CHUNK);
              for (let x = 0; x < run; ++x) {
                const v = data[row + x];
                if (v === 0) continue;
                chunk ??= new LABEL_ARRAYS[this.type](C3);
                chunk[x + CHUNK * (y + CHUNK * z)] = v;
              }
            }
          }
          if (chunk !== undefined) this.chunks.set(this.key(cx, cy, cz), chunk);
        }
      }
    }
    for (const c of this.coarse) c.clear();
    this.chunkCounts.clear();
    ++this.version;
  }

  /**
   * Writes a block of labels (x fastest, `size` voxels from `lo`) into the
   * volume, as when copying a segmentation a block at a time: values are
   * rounded, and 0 (or less) writes nothing, so no empty chunk is made.
   */
  addBlock(lo: [number, number, number], size: [number, number, number], data: ArrayLike<number>): void {
    const touched = new Set<number>();
    let i = 0;
    for (let z = lo[2]; z < lo[2] + size[2]; ++z) {
      for (let y = lo[1]; y < lo[1] + size[1]; ++y) {
        for (let x = lo[0]; x < lo[0] + size[0]; ++x, ++i) {
          const v = data[i];
          if (!(v > 0) || !this.inside(x, y, z)) continue;
          const key = this.key(x >> 6, y >> 6, z >> 6);
          let c = this.chunks.get(key);
          if (c === undefined) {
            c = new LABEL_ARRAYS[this.type](C3);
            this.chunks.set(key, c);
          }
          c[LabelVolume.offset(x, y, z)] = Math.round(v);
          touched.add(key);
        }
      }
    }
    for (const key of touched) this.changed(key);
  }

  // ---------------------------------------------------------- pyramid

  /** A chunk of a level (level 0's own; coarser ones made from the level below), or undefined where nothing is painted. */
  levelChunk(level: number, cx: number, cy: number, cz: number): LabelArray | undefined {
    if (level === 0) {
      if (cx < 0 || cy < 0 || cz < 0 || cx >= this.grid[0] || cy >= this.grid[1] || cz >= this.grid[2]) return undefined;
      return this.chunks.get(this.key(cx, cy, cz));
    }
    // Outside the level nothing is made: under the last chunks of a slide, one voxel thick, there would be millions of places to look.
    const { size } = this.levels[level];
    if (cx < 0 || cy < 0 || cz < 0 || cx * CHUNK >= size[0] || cy * CHUNK >= size[1] || cz * CHUNK >= size[2]) return undefined;
    const key = `${cx}/${cy}/${cz}`;
    const cache = this.coarse[level];
    const known = cache.get(key);
    if (known !== undefined) return known ?? undefined;
    // Each coarse voxel takes the first label among the 2 × 2 × 2 below it; a
    // coarse chunk covers 2 × 2 × 2 chunks of the level below.
    let out: LabelArray | undefined;
    for (let child = 0; child < 8; ++child) {
      const ox = child & 1;
      const oy = (child >> 1) & 1;
      const oz = (child >> 2) & 1;
      const below = this.levelChunk(level - 1, 2 * cx + ox, 2 * cy + oy, 2 * cz + oz);
      if (below === undefined) continue;
      out ??= new LABEL_ARRAYS[this.type](C3);
      const half = CHUNK / 2;
      for (let z = 0; z < half; ++z) {
        for (let y = 0; y < half; ++y) {
          for (let x = 0; x < half; ++x) {
            const at = 2 * x + CHUNK * (2 * y + CHUNK * 2 * z);
            let v = below[at];
            if (v === 0) v = below[at + 1] || below[at + CHUNK] || below[at + CHUNK + 1];
            if (v === 0) {
              const up = at + CHUNK * CHUNK;
              v = below[up] || below[up + 1] || below[up + CHUNK] || below[up + CHUNK + 1];
            }
            out[ox * half + x + CHUNK * (oy * half + y + CHUNK * (oz * half + z))] = v;
          }
        }
      }
    }
    cache.set(key, out ?? null);
    return out;
  }

  // ---------------------------------------------------------- as a store

  /** The store's metadata (Zarr v3, OME), its chunks raw. */
  protected getMetadata(): Map<string, Uint8Array> {
    this.metadata ??= omeZarrMetadata(this.levels, this.type, this.name, { label: true, chunk: CHUNK, codecs: [{ name: "bytes", configuration: { endian: "little" } }] });
    return this.metadata;
  }

  /** The store's key: metadata or a chunk's raw bytes; undefined for chunks not painted (the fill value, 0). */
  getKey(key: string): Uint8Array | undefined {
    const meta = this.getMetadata().get(key);
    if (meta !== undefined) return meta;
    const m = /^(\d+)\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(key);
    if (m === null) return undefined;
    const level = Number(m[1]);
    if (level >= this.levels.length) return undefined;
    const c = this.levelChunk(level, Number(m[4]), Number(m[3]), Number(m[2]));
    return c === undefined ? undefined : new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
  }

  /** A key as served to Neuroglancer: `getKey`'s answer (a volume edited in place answers later). */
  serve(key: string): Uint8Array | undefined | Promise<Uint8Array | undefined> {
    return this.getKey(key);
  }
}
