/**
 * The composited image (plans/adaptive-multiscale.md, step 3): an image's levels from its finest down to the level
 * drawn whole (the base) as one OME-Zarr made as it is read, each part at the detail what the camera saw there calls
 * for. A chunk of a finer level (32³, a brick) is the store's own where the camera's rays marked that brick
 * (visibility.ts), read through the image's reader; anywhere else it is the next coarser level of the composite
 * scaled up (trilinear, as the renderers sample), down to the base, which is held in memory, so nothing is read for
 * it. Any viewer sees an ordinary OME-Zarr whose detail is real only where it is seen.
 *
 * - Paths: `0` the finest level … `L − 1` the coarsest finer one, `L` the base; values 0…255 (the renderer's,
 *   through the image's window). Placed by the levels' own voxel to RAS (millimetres), as the app's other images.
 * - `held/`: an image of one voxel per brick of the finest level, its value the composite's path whose own data is
 *   there (0: the finest … L: only the base): which level each part truly holds.
 * - The marks are taken when the store is made: the store does not change under the viewer's cache. A new view makes
 *   a new store.
 */
import { BRICK_SIDE, type MsLevel } from "./adaptive.js";
import { brickGrid } from "./surface_map.js";
import { jsonBytes, Lru, type VirtualStore } from "@ngplatform/sdk/virtual";
import { omeZarrMetadata } from "@ngplatform/sdk/volume_out";

type V3 = [number, number, number];

/** Chunks of the composite kept, in bytes (each 32 KiB). */
export const COMPOSITE_CACHE_BYTES = 256 * 2 ** 20;
/** The `held/` image's chunks, voxels a side. */
const HELD_CHUNK = 64;

/** What the composite is made from. */
export interface CompositeSource {
  name: string;
  /** The base: the level read whole (values 0…255, x fastest), its path, and its voxel to RAS (row-major, mm). */
  base: { data: Uint8Array; size: V3; voxelToRas: ArrayLike<number>; path: string };
  /** The finer levels, coarsest first (adaptive.ts `finerLevels`), each with its voxel to RAS (row-major, mm). */
  levels: (MsLevel & { voxelToRas: ArrayLike<number> })[];
  /** Whether brick `brick` of finer level `level` (1: the coarsest finer) holds the store's own data. */
  needed(level: number, brick: V3): boolean;
  /** The values (0…255, x fastest) of finer level `level`'s box lo … hi (exclusive), through the image's window. */
  read(level: number, lo: V3, hi: V3): Promise<Uint8Array>;
  /** The data values 0 and 255 stand for, for the metadata. */
  window?: [number, number];
}

/** A Mat4 (Float64Array) from row-major numbers. */
const mat = (m: ArrayLike<number>) => Float64Array.from(Array.from(m).slice(0, 16));

export class CompositeStore implements VirtualStore {
  /** Finer levels (L of them). */
  readonly L: number;
  private readonly meta = new Map<string, Uint8Array>();
  /** Chunks made (once, shared by every caller), the least recently used let go past COMPOSITE_CACHE_BYTES. */
  private readonly cache = new Lru<Uint8Array>(COMPOSITE_CACHE_BYTES);
  private held: Uint8Array | undefined;
  /** Chunks read from the store (not scaled up), for the panel. */
  read = 0;

  constructor(readonly src: CompositeSource) {
    this.L = src.levels.length;
    // Finest first, then the base.
    const grids = [...[...src.levels].reverse().map((l) => ({ size: l.size, voxelToRas: mat(l.voxelToRas) })), { size: src.base.size, voxelToRas: mat(src.base.voxelToRas) }];
    const files = omeZarrMetadata(grids, "uint8", src.name, { chunk: BRICK_SIDE, codecs: [{ name: "bytes" }], window: src.window, description: `${src.name}: each part at the detail what the camera saw there calls for (ngplatform)` });
    // The root group says what the composite is.
    const root = JSON.parse(new TextDecoder().decode(files.get("zarr.json")!));
    root.attributes.ngplatform = {
      composite: {
        levels: [...[...src.levels].reverse().map((l) => l.path), src.base.path],
        held: "held/",
        about: "A chunk of a finer level is the store's own where the camera saw it, else the next coarser level scaled up; held/ says which level each brick of the finest truly holds.",
      },
    };
    files.set("zarr.json", jsonBytes(root));
    for (const [k, v] of files) this.meta.set(k, v);
    // held/: a voxel per brick of the finest level (its centre at that brick's centre).
    if (this.L > 0) {
      const finest = src.levels[this.L - 1];
      const nb = brickGrid(finest);
      const m = Array.from(finest.voxelToRas);
      const hv = m.slice();
      const c = (BRICK_SIDE - 1) / 2;
      for (let r = 0; r < 3; ++r) {
        for (let k = 0; k < 3; ++k) hv[4 * r + k] = BRICK_SIDE * m[4 * r + k];
        hv[4 * r + 3] = m[4 * r + 3] + c * (m[4 * r] + m[4 * r + 1] + m[4 * r + 2]);
      }
      const held = omeZarrMetadata([{ size: nb, voxelToRas: mat(hv) }], "uint8", `${src.name}: level held`, { chunk: HELD_CHUNK, codecs: [{ name: "bytes" }], label: true, description: `The composite's path whose own data each brick of the finest level holds (0: the finest … ${this.L}: the base only)` });
      for (const [k, v] of held) this.meta.set(`held/${k}`, v);
    }
  }

  /** A composite path's level: its size, and its map from base voxels (scale, offset); the base for path L. */
  private level(p: number): { size: V3; scale: V3; offset: V3 } {
    if (p === this.L) return { size: this.src.base.size, scale: [1, 1, 1], offset: [0, 0, 0] };
    const l = this.src.levels[this.L - 1 - p];
    return { size: l.size, scale: l.scale, offset: l.offset };
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const meta = this.meta.get(key);
    if (meta !== undefined) return meta;
    const held = /^held\/0\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(key);
    if (held !== null && this.L > 0) return this.heldChunk([Number(held[3]), Number(held[2]), Number(held[1])]);
    const m = /^(\d+)\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(key);
    if (m === null) return undefined;
    const p = Number(m[1]);
    const c: V3 = [Number(m[4]), Number(m[3]), Number(m[2])];
    if (p > this.L) return undefined;
    const { size } = this.level(p);
    if (c.some((x, k) => x < 0 || x * BRICK_SIDE >= size[k])) return undefined;
    return this.chunk(p, c);
  }

  /** Whether chunk `c` of composite path `p` is the store's own data (always, for the base). */
  isOwn(p: number, c: V3): boolean {
    return p === this.L || this.src.needed(this.L - p, c);
  }

  /** Chunk `c` (x, y, z) of composite path `p`: 32³ values, x fastest, past the level's edge 0. */
  chunk(p: number, c: V3): Promise<Uint8Array> {
    return this.cache.get(`${p}/${c.join(",")}`, () => this.make(p, c), (b) => b.byteLength);
  }

  private async make(p: number, c: V3): Promise<Uint8Array> {
    const S = BRICK_SIDE;
    const out = new Uint8Array(S * S * S);
    const { size } = this.level(p);
    const lo = c.map((x) => x * S) as V3;
    const hi = lo.map((x, k) => Math.min(size[k], x + S)) as V3;
    const n = hi.map((x, k) => x - lo[k]);
    if (p === this.L) {
      // The base, from memory.
      const b = this.src.base;
      for (let z = 0; z < n[2]; ++z)
        for (let y = 0; y < n[1]; ++y) {
          const from = lo[0] + b.size[0] * (lo[1] + y + b.size[1] * (lo[2] + z));
          out.set(b.data.subarray(from, from + n[0]), S * (y + S * z));
        }
      return out;
    }
    if (this.isOwn(p, c)) {
      const data = await this.src.read(this.L - p, lo, hi);
      ++this.read;
      for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) out.set(data.subarray(n[0] * (y + n[1] * z), n[0] * (y + n[1] * z) + n[0]), S * (y + S * z));
      return out;
    }
    // The next coarser level of the composite, scaled up: each voxel's place there (through base voxels), trilinear.
    const fine = this.level(p);
    const coarse = this.level(p + 1);
    const to = (u: number, k: number) => ((u - fine.offset[k]) / fine.scale[k]) * coarse.scale[k] + coarse.offset[k];
    const wlo = [0, 1, 2].map((k) => Math.max(0, Math.floor(to(lo[k], k)))) as V3;
    const whi = [0, 1, 2].map((k) => Math.min(coarse.size[k], Math.floor(to(hi[k] - 1, k)) + 2)) as V3;
    const box = await this.box(p + 1, wlo, whi);
    const bn = whi.map((x, k) => Math.max(1, x - wlo[k]));
    const at = (x: number, y: number, z: number) => box[x + bn[0] * (y + bn[1] * z)];
    // Per axis: the lower coarse voxel (in the box) and the weight of the upper, for each voxel of the chunk.
    const axes = [0, 1, 2].map((k) => {
      const i0 = new Int32Array(n[k]), i1 = new Int32Array(n[k]), w = new Float32Array(n[k]);
      for (let i = 0; i < n[k]; ++i) {
        const x = Math.min(coarse.size[k] - 1, Math.max(0, to(lo[k] + i, k)));
        const f = Math.floor(x);
        i0[i] = Math.min(bn[k] - 1, Math.max(0, f - wlo[k]));
        i1[i] = Math.min(bn[k] - 1, i0[i] + 1);
        w[i] = x - f;
      }
      return { i0, i1, w };
    });
    const [ax, ay, az] = axes;
    for (let z = 0; z < n[2]; ++z) {
      const z0 = az.i0[z], z1 = az.i1[z], wz = az.w[z];
      for (let y = 0; y < n[1]; ++y) {
        const y0 = ay.i0[y], y1 = ay.i1[y], wy = ay.w[y];
        const row = S * (y + S * z);
        for (let x = 0; x < n[0]; ++x) {
          const x0 = ax.i0[x], x1 = ax.i1[x], wx = ax.w[x];
          const c00 = at(x0, y0, z0) * (1 - wx) + at(x1, y0, z0) * wx;
          const c10 = at(x0, y1, z0) * (1 - wx) + at(x1, y1, z0) * wx;
          const c01 = at(x0, y0, z1) * (1 - wx) + at(x1, y0, z1) * wx;
          const c11 = at(x0, y1, z1) * (1 - wx) + at(x1, y1, z1) * wx;
          out[row + x] = Math.round((c00 * (1 - wy) + c10 * wy) * (1 - wz) + (c01 * (1 - wy) + c11 * wy) * wz);
        }
      }
    }
    return out;
  }

  /** Values (x fastest) of composite path `p`'s box lo … hi (exclusive): the base's from memory, else its chunks. */
  private async box(p: number, lo: V3, hi: V3): Promise<Uint8Array> {
    const n = hi.map((x, k) => Math.max(1, x - lo[k]));
    const out = new Uint8Array(n[0] * n[1] * n[2]);
    if (p === this.L) {
      const b = this.src.base;
      for (let z = 0; z < n[2]; ++z)
        for (let y = 0; y < n[1]; ++y) {
          const from = lo[0] + b.size[0] * (lo[1] + y + b.size[1] * (lo[2] + z));
          out.set(b.data.subarray(from, from + n[0]), n[0] * (y + n[1] * z));
        }
      return out;
    }
    const S = BRICK_SIDE;
    const c0 = lo.map((x) => Math.floor(x / S)), c1 = hi.map((x) => Math.floor((x - 1) / S));
    const wanted: Promise<void>[] = [];
    for (let cz = c0[2]; cz <= c1[2]; ++cz)
      for (let cy = c0[1]; cy <= c1[1]; ++cy)
        for (let cx = c0[0]; cx <= c1[0]; ++cx) {
          wanted.push(
            this.chunk(p, [cx, cy, cz]).then((data) => {
              // The part of this chunk in the box.
              const a = [cx * S, cy * S, cz * S].map((x, k) => Math.max(x, lo[k]));
              const e = [cx * S, cy * S, cz * S].map((x, k) => Math.min(x + S, hi[k]));
              for (let z = a[2]; z < e[2]; ++z)
                for (let y = a[1]; y < e[1]; ++y) {
                  const from = a[0] - cx * S + S * (y - cy * S + S * (z - cz * S));
                  out.set(data.subarray(from, from + e[0] - a[0]), a[0] - lo[0] + n[0] * (y - lo[1] + n[1] * (z - lo[2])));
                }
            }),
          );
        }
    await Promise.all(wanted);
    return out;
  }

  /**
   * Which path's own data each brick of the finest level holds: the finest level whose brick there (at the brick's
   * centre) the camera saw, else L (the base).
   */
  heldLevels(): Uint8Array {
    if (this.held !== undefined) return this.held;
    const finest = this.src.levels[this.L - 1];
    const nb = brickGrid(finest);
    const out = new Uint8Array(nb[0] * nb[1] * nb[2]).fill(this.L);
    for (let bz = 0, i = 0; bz < nb[2]; ++bz)
      for (let by = 0; by < nb[1]; ++by)
        for (let bx = 0; bx < nb[0]; ++bx, ++i) {
          const v = [bx, by, bz].map((b, k) => (b * BRICK_SIDE + (BRICK_SIDE - 1) / 2 - finest.offset[k]) / finest.scale[k]);
          for (let lvl = this.L; lvl >= 1; --lvl) {
            const l = this.src.levels[lvl - 1];
            const g = brickGrid(l);
            const brick = v.map((x, k) => Math.min(g[k] - 1, Math.max(0, Math.floor((x * l.scale[k] + l.offset[k] + 0.5) / BRICK_SIDE)))) as V3;
            if (this.src.needed(lvl, brick)) {
              out[i] = this.L - lvl;
              break;
            }
          }
        }
    return (this.held = out);
  }

  /** A chunk of `held/` (HELD_CHUNK³, x fastest, past the edge 0). */
  private heldChunk(c: V3): Uint8Array | undefined {
    const nb = brickGrid(this.src.levels[this.L - 1]);
    if (c.some((x, k) => x < 0 || x * HELD_CHUNK >= nb[k])) return undefined;
    const held = this.heldLevels();
    const H = HELD_CHUNK;
    const out = new Uint8Array(H * H * H);
    const lo = c.map((x) => x * H);
    const n = lo.map((x, k) => Math.min(nb[k], x + H) - x);
    for (let z = 0; z < n[2]; ++z)
      for (let y = 0; y < n[1]; ++y) {
        const from = lo[0] + nb[0] * (lo[1] + y + nb[1] * (lo[2] + z));
        out.set(held.subarray(from, from + n[0]), H * (y + H * z));
      }
    return out;
  }

  /** The keys of a directory, for readers that list. */
  list(prefix: string): string[] | undefined {
    if (prefix === "") return ["zarr.json", ...Array.from({ length: this.L + 1 }, (_, p) => `${p}/`), ...(this.L > 0 ? ["held/"] : [])];
    if (prefix === "held/") return ["zarr.json", "0/"];
    return undefined;
  }
}
