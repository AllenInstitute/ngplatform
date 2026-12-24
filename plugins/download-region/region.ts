/**
 * Making the file's voxels: in bands of rows or of slices, each from only
 * the chunks it meets.  A chunk is read once and kept until the last band
 * that needs it, so nothing is downloaded twice and the memory used goes by
 * a cross-section of the box, not by its volume.
 *
 * The voxels are handed over with their place in the file, not in order
 * (a file being written takes them anywhere).
 */
import type { Unread } from "@ngplatform/sdk/pieces";
import { ARRAYS, type TypedArray } from "@ngplatform/sdk/volume_out";
import { identity4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";
import { sourceBox } from "../registration/blocks.js";
import { resample } from "../registration/volume_io.js";
import type { ChunkLayout } from "../volume-view/volume_reader.js";
import type { SaveGrid } from "./box.js";
import { chunksMet, reachOf } from "./cost.js";

/** Voxels of the file along a piece made at once. */
const TILE = 128;
/** The most bytes of the file held before they are written. */
const BUFFER = 64 * 2 ** 20;

/** A level to take the box from. */
export interface Source {
  size: Vec3;
  layout: ChunkLayout;
  /** Reads chunks, each handed to `visit` as it comes (undefined: none stored). */
  read(chunks: number[][], signal: AbortSignal, visit: (at: number[], values: ArrayLike<number> | undefined) => void, unread: Unread): Promise<void>;
}

export interface Band {
  /** The file's voxels it makes, `hi` not included. */
  lo: Vec3;
  hi: Vec3;
  /** The chunks to read for it, and those no later band needs. */
  read: number[][];
  done: string[];
}

export interface Plan {
  bands: Band[];
  /** Chunks read in all. */
  chunks: number;
  /** The most bytes of chunks held at once. */
  held: number;
}

const translate = (t: number[]): Mat4 => Float64Array.from([1, 0, 0, t[0], 0, 1, 0, t[1], 0, 0, 1, t[2], 0, 0, 0, 1]);

/** The bands a grid is made in: across the longer of its rows and slices, so that the least is held. */
export function planBands(grid: SaveGrid, source: Pick<Source, "size" | "layout">, nearest: boolean): Plan {
  const [nx, ny, nz] = grid.size;
  const { layout } = source;
  // (Slices follow one another in the file: a band of them is one write, one of rows a write a slice.)
  const axis = 2 * nz >= ny ? 2 : 1;
  const plane = nx * (axis === 2 ? ny : nz) * ARRAYS[layout.type].BYTES_PER_ELEMENT;
  const depth = Math.max(1, Math.min(TILE, Math.floor(BUFFER / plane)));
  const bands: Band[] = [];
  const last = new Map<string, number>();
  for (let from = 0; from < grid.size[axis]; from += depth) {
    const lo: Vec3 = [0, 0, 0];
    const hi: Vec3 = [nx, ny, nz];
    lo[axis] = from;
    hi[axis] = Math.min(grid.size[axis], from + depth);
    const part = { ...grid, size: hi.map((h, k) => h - lo[k]) as Vec3, toVoxel: multiply4(grid.toVoxel, translate(lo)) };
    const met = chunksMet(part, layout, source.size, reachOf(nearest), Infinity)!;
    bands.push({ lo, hi, read: met.filter((at) => !last.has(at.join())), done: [] });
    for (const at of met) last.set(at.join(), bands.length - 1);
  }
  for (const [key, band] of last) bands[band].done.push(key);
  let held = 0;
  let most = 0;
  for (const band of bands) {
    held += band.read.length;
    most = Math.max(most, held);
    held -= band.done.length;
  }
  return { bands, chunks: last.size, held: most * layout.chunkBytes };
}

/** The voxels of a box of the level, x fastest, from the chunks held. */
function gather(lo: number[], hi: number[], { layout }: Source, held: Map<string, ArrayLike<number> | undefined>): TypedArray {
  const n = hi.map((h, k) => h - lo[k]);
  const out = new ARRAYS[layout.type](n[0] * n[1] * n[2]);
  const { chunk, stride, fill } = layout;
  const first = lo.map((v, k) => Math.floor(v / chunk[k]));
  const end = hi.map((v, k) => Math.ceil(v / chunk[k]));
  for (let cz = first[2]; cz < end[2]; ++cz) {
    for (let cy = first[1]; cy < end[1]; ++cy) {
      for (let cx = first[0]; cx < end[0]; ++cx) {
        const c = [cx, cy, cz];
        const key = c.join();
        // One the box does not meet: none of its voxels are used.
        if (!held.has(key)) continue;
        const values = held.get(key);
        if (values === undefined && fill === 0) continue;
        const from = c.map((v, k) => Math.max(lo[k], v * chunk[k]));
        const to = c.map((v, k) => Math.min(hi[k], (v + 1) * chunk[k]));
        for (let z = from[2]; z < to[2]; ++z) {
          for (let y = from[1]; y < to[1]; ++y) {
            let o = from[0] - lo[0] + n[0] * (y - lo[1] + n[1] * (z - lo[2]));
            let i = (from[0] - cx * chunk[0]) * stride[0] + (y - cy * chunk[1]) * stride[1] + (z - cz * chunk[2]) * stride[2];
            if (values === undefined) out.fill(fill, o, o + to[0] - from[0]);
            else for (let x = from[0]; x < to[0]; ++x, ++o, i += stride[0]) out[o] = values[i];
          }
        }
      }
    }
  }
  return out;
}

/**
 * Makes the grid's voxels and hands them to `write`, each run with its place
 * (in bytes) among them, x fastest, little-endian.  Outside the image is 0.
 * Pieces the server refused are counted in `unread`; all of them refused is
 * an error.
 */
export async function makeRegion(
  source: Source,
  grid: SaveGrid,
  nearest: boolean,
  write: (position: number, bytes: Uint8Array) => Promise<void>,
  progress: (done: number, total: number) => void,
  signal: AbortSignal,
  unread: Unread = { count: 0 },
): Promise<{ chunks: number }> {
  const { layout } = source;
  const { bands, chunks } = planBands(grid, source, nearest);
  const [nx, ny] = grid.size;
  const width = ARRAYS[layout.type].BYTES_PER_ELEMENT;
  const held = new Map<string, ArrayLike<number> | undefined>();
  const before = unread.count;
  let done = 0;
  for (const band of bands) {
    await source.read(
      band.read,
      signal,
      (at, values) => {
        held.set(at.join(), values);
        progress(++done, chunks);
      },
      unread,
    );
    const n = band.hi.map((h, k) => h - band.lo[k]) as Vec3;
    const out = new ARRAYS[layout.type](n[0] * n[1] * n[2]);
    for (let z = 0; z < n[2]; z += TILE) {
      for (let y = 0; y < n[1]; y += TILE) {
        for (let x = 0; x < n[0]; x += TILE) {
          // (A cancel is a message: this lets it in.)
          await new Promise((resolve) => setTimeout(resolve, 0));
          signal.throwIfAborted();
          const at = [x, y, z].map((v, k) => v + band.lo[k]);
          const size = [x, y, z].map((v, k) => Math.min(TILE, n[k] - v)) as Vec3;
          const box = sourceBox(grid.toVoxel, at, at.map((v, k) => v + size[k]), 1, source.size);
          if (box === undefined) continue;
          const from = { data: gather(box.lo, box.hi, source, held), size: box.hi.map((h, k) => h - box.lo[k]) as Vec3, type: layout.type, voxelToRas: translate(box.lo) };
          const tile = resample(from, { size, voxelToRas: multiply4(grid.toVoxel, translate(at)) }, identity4(), nearest ? "nearest" : "linear");
          for (let k = 0; k < size[2]; ++k) {
            for (let j = 0; j < size[1]; ++j) {
              const row = size[0] * (j + size[1] * k);
              out.set(tile.subarray(row, row + size[0]) as never, x + n[0] * (y + j + n[1] * (z + k)));
            }
          }
        }
      }
    }
    for (const key of band.done) held.delete(key);
    const bytes = new Uint8Array(out.buffer);
    const whole = n[1] === ny;
    const run = n[0] * n[1] * (whole ? n[2] : 1) * width;
    for (let k = 0; k * run < bytes.length; ++k) await write((band.lo[1] * nx + (band.lo[2] + k) * nx * ny) * width, bytes.subarray(k * run, (k + 1) * run));
  }
  if (chunks > 0 && unread.count - before === chunks) throw new Error("the server refused access to every piece of the image asked for (403)");
  return { chunks };
}
