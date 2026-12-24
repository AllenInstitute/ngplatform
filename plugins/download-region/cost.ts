/**
 * What saving a box costs, before anything is read: which of the image's
 * stored pieces (chunks) it meets, the size of the file, and how much will
 * be downloaded, from what the pieces take as they are stored.
 */
import type { ChunkLayout } from "../volume-view/volume_reader.js";
import type { SaveGrid } from "./box.js";

/** The most one save downloads: every download from a store costs its owner. The one place to change it. */
export const MAX_DOWNLOAD = 2 * 2 ** 30;
/** The largest file: what a TIFF of its ordinary kind can hold. */
export const MAX_FILE = 4 * 2 ** 30 - 1;
/** The largest file in a browser that builds it in memory (Firefox, Safari). */
export const MAX_IN_MEMORY = 2 ** 30;
/** The most of the image held in memory while a file is made. */
export const MAX_HELD = 1.5 * 2 ** 30;
/** The most slices, rows or columns: what a NIfTI's header can count. */
export const MAX_SIDE = 32767;

/** Voxels around a point that its value is made from: for one between voxels, those less than 1 away. */
export const reachOf = (nearest: boolean) => (nearest ? 0.5 : 1);

/**
 * The chunks (their places along x, y and z) with a voxel that the grid's
 * voxels are made from, as they are stored: those inside a shard follow one
 * another.  Undefined when there are more than `most`.
 *
 * A chunk is left out when some direction separates it from the box of the
 * grid's voxels: of the image's axes, the box's faces and the 9 products of
 * their edges, one always does when the two are apart.  Blocks of chunks
 * are tried first, so a thin slice through a huge image is quick.
 */
export function chunksMet(grid: SaveGrid, layout: Pick<ChunkLayout, "chunk" | "grid" | "order" | "shards">, size: readonly number[], reach: number, most = 2 ** 20): number[][] | undefined {
  const m = grid.toVoxel;
  const half = [0, 1, 2].map((k) => [m[k], m[4 + k], m[8 + k]].map((v) => (v * (grid.size[k] - 1)) / 2));
  const middle = [0, 1, 2].map((r) => m[4 * r + 3] + half[0][r] + half[1][r] + half[2][r]);
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  // A grid one voxel deep has no half edge there: its direction instead, for the products.
  const edge = [0, 1, 2].map((k) => [m[k], m[4 + k], m[8 + k]]);
  const units = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const directions = [...units, cross(edge[0], edge[1]), cross(edge[1], edge[2]), cross(edge[2], edge[0]), ...units.flatMap((u) => edge.map((e) => cross(u, e)))]
    .map((d) => ({ d, n: Math.hypot(...d) }))
    .filter(({ n }) => n > 1e-9)
    .map(({ d, n }) => d.map((v) => v / n))
    .map((d) => {
      const spread = half.reduce((sum, h) => sum + Math.abs(h[0] * d[0] + h[1] * d[1] + h[2] * d[2]), 0);
      return { d, spread, at: middle[0] * d[0] + middle[1] * d[1] + middle[2] * d[2] };
    });
  const found: number[][] = [];
  const { chunk } = layout;
  const visit = (lo: number[], hi: number[]): boolean => {
    // The voxels' centres, and as far around them as they reach.
    const from = lo.map((c, k) => c * chunk[k] - reach);
    const to = hi.map((c, k) => Math.min(size[k], c * chunk[k]) - 1 + reach);
    for (const { d, spread, at } of directions) {
      let centre = 0;
      let wide = spread;
      for (let k = 0; k < 3; ++k) {
        centre += ((from[k] + to[k]) / 2) * d[k];
        wide += ((to[k] - from[k]) / 2) * Math.abs(d[k]);
      }
      if (Math.abs(centre - at) > wide + 1e-6) return true;
    }
    const n = hi.map((h, k) => h - lo[k]);
    const k = n.indexOf(Math.max(...n));
    if (n[k] === 1) return found.push(lo) <= most;
    const cut = lo[k] + (n[k] >> 1);
    return visit(lo, hi.map((h, i) => (i === k ? cut : h))) && visit(lo.map((l, i) => (i === k ? cut : l)), hi);
  };
  if (!visit([0, 0, 0], [...layout.grid])) return undefined;
  // As stored: shard by shard, each one's chunks in the array's order.
  const { order, shards } = layout;
  const key = (at: number[]) => {
    const place = (of: (k: number) => number, n: (k: number) => number) => order.reduce((sum, k) => sum * n(k) + of(k), 0);
    const plain = place((k) => at[k], (k) => layout.grid[k]);
    if (shards === undefined) return [0, plain];
    return [place((k) => Math.floor(at[k] / shards.chunks[k]), (k) => Math.ceil(layout.grid[k] / shards.chunks[k])), plain];
  };
  return found
    .map((at) => ({ at, key: key(at) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1])
    .map(({ at }) => at);
}

/** Which shard a chunk is in, as text. */
const shardOf = (at: number[], shards: NonNullable<ChunkLayout["shards"]>) => at.map((c, k) => Math.floor(c / shards.chunks[k])).join();

/** `n` of `items`, spread evenly through them (all of them when they are fewer). */
export function spread<T>(items: T[], n: number): T[] {
  return items.length <= n ? items : Array.from({ length: n }, (_, i) => items[Math.floor(((i + 0.5) * items.length) / n)]);
}

/** Chunks of an unsharded image asked the size of (one small request each). */
const ASKED = 96;
/** For a sharded one, the most bytes of shard indexes read to say what a download takes; and the fewest shards. */
const INDEX_BYTES = 4 * 2 ** 20;
const FEWEST_SHARDS = 4;

/**
 * The bytes that reading these chunks (in {@link chunksMet}'s order) downloads: what
 * those asked about take as stored, scaled up to all of them.  A shard's
 * index says it of all its chunks at once, so every chunk of the shards
 * looked at counts, and the indexes are part of the download (the reader is
 * to fetch nothing between the chunks: its `gap` 0).  Undefined when the
 * server does not say.
 */
export async function predictDownload(chunks: number[][], layout: ChunkLayout, stored: (at: number[]) => Promise<number | undefined>): Promise<number | undefined> {
  if (chunks.length === 0) return 0;
  const { shards } = layout;
  let asked = chunks;
  let extra = 0;
  if (shards === undefined) asked = spread(chunks, ASKED);
  else {
    const all = [...new Set(chunks.map((c) => shardOf(c, shards)))];
    const some = new Set(spread(all, Math.max(FEWEST_SHARDS, Math.floor(INDEX_BYTES / shards.indexBytes))));
    asked = spread(chunks.filter((c) => some.has(shardOf(c, shards))), 4096);
    extra = all.length * shards.indexBytes;
  }
  const sizes = new Array<number | undefined>(asked.length);
  let next = 0;
  const run = async () => {
    for (let i = next++; i < asked.length; i = next++) sizes[i] = await stored(asked[i]);
  };
  await Promise.all(Array.from({ length: 32 }, run));
  const known = sizes.filter((s) => s !== undefined);
  if (known.length === 0) return undefined;
  return (known.reduce((a, b) => a + b, 0) / known.length) * chunks.length + extra;
}

/** What saving at one level takes. */
export interface Cost {
  file: number;
  download: number;
  /** The server does not say what its pieces take: `download` is the most it can be. */
  upTo?: boolean;
  /** The most of the image held in memory at once. */
  held: number;
}

/** Why a save is too large, in words; undefined when it is not.  `most`: the largest file this browser saves. */
export function tooLarge(cost: Cost, size: readonly number[], most: number, text: (bytes: number) => string): string | undefined {
  if (size.some((n) => n > MAX_SIDE)) return `more than ${MAX_SIDE.toLocaleString("en-GB")} voxels along one side, the most a file holds`;
  if (cost.file > most) return `a file of ${text(cost.file)}, past the ${text(most)} ${most === MAX_IN_MEMORY ? "this browser can save (Chrome and Edge save more)" : "a file may be"}`;
  if (cost.download > MAX_DOWNLOAD) return `a download of ${text(cost.download)}, past the ${text(MAX_DOWNLOAD)} one save may take`;
  if (cost.held > MAX_HELD) return "more of the image than fits in this browser's memory";
  return undefined;
}

/** A download worth a word: large, and much more than the file made from it. */
export const costly = (cost: Cost): boolean => cost.download > 200 * 2 ** 20 && cost.download > 4 * cost.file;
