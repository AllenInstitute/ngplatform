/**
 * N5 images (as Neuroglancer and the Human Organ Atlas serve them, `n5://gs://…`): a pyramid of arrays `s0`, `s1`,
 * … under a group whose attributes.json gives `downsamplingFactors` (or `scales`), `resolution` (or
 * `pixelResolution`) and `units`, each array's attributes.json its `dimensions`, `blockSize`, `dataType` and
 * `compression`. As runner/ngplatform_render/volumes.py reads them, here for the browser's readers.
 *
 * A block is stored at `<array>/<x>/<y>/<z>`: a header (mode and the number of dimensions, as big-endian 16-bit
 * numbers; each dimension's size, 32-bit), then the values, compressed (raw, gzip, zlib, blosc or zstd),
 * big-endian, the store's first axis fastest. A block at the array's far edge is stored at its own (smaller) size:
 * it is padded here to the full block, as Zarr's chunks are.
 *
 * The store's `axes` name its axes in its own order (x, y, z, t, c when it does not say, as Neuroglancer takes it).
 * One that is not x, y or z must be of length 1.
 */
import { httpJson } from "@ngplatform/sdk/precomputed";
import { unitMm } from "@ngplatform/sdk/units";
import type { Mat4, VolumeLevel } from "./ome.js";

/** What an N5 array's attributes say, as the reader needs them: its three spatial axes, in the store's order. */
export interface N5Array {
  dimensions: [number, number, number];
  blockSize: [number, number, number];
  dataType: string;
  compression: { type?: string; useZlib?: boolean; [key: string]: unknown };
  /** Where the three are among the store's axes, when it has others (each of length 1). */
  among?: { kept: [number, number, number]; rank: number };
}

const DEFAULT_AXES = ["x", "y", "z", "t", "c"];

/** The pyramid's levels (finest first) and each one's array attributes, read from the store at `url` (ending "/") by `json`. */
export async function readN5Levels(url: string, signal?: AbortSignal, json: (path: string) => Promise<unknown> = (path) => httpJson(url + path, signal)): Promise<{ levels: VolumeLevel[]; arrays: N5Array[]; name: string }> {
  const top = (await json("attributes.json")) as Record<string, unknown> | undefined;
  if (top === undefined) throw new Error(`${url}: no attributes.json (not an N5 store)`);
  const pixel = top.pixelResolution as { dimensions?: number[]; unit?: string } | undefined;
  // (n5-viewer's attributes, `pixelResolution` and `scales`, before the others, as Neuroglancer has them.)
  const res = pixel?.dimensions ?? (top.resolution as number[] | undefined);
  const units = (top.units as string[] | undefined)?.length ? (top.units as string[]) : undefined;
  const factors = (top.scales as number[][] | undefined) ?? (top.downsamplingFactors as number[][] | undefined) ?? [undefined];
  const levels: VolumeLevel[] = [];
  const arrays: N5Array[] = [];
  for (let k = 0; k < factors.length; ++k) {
    const path = `s${k}`;
    const a = (await json(`${path}/attributes.json`)) as (Partial<N5Array> & { compressionType?: string }) | undefined;
    if (a === undefined || a.dimensions === undefined || a.blockSize === undefined) break;
    const rank = a.dimensions.length;
    const axes = (top.axes as string[] | undefined) ?? DEFAULT_AXES.slice(0, rank);
    const where = [0, 1, 2].map((d) => axes.indexOf("xyz"[d]));
    if (axes.length !== rank || where.includes(-1)) throw new Error(`${url}${path}: ${rank} axes, named ${axes.join(", ")}; a 3-D image (x, y and z) is needed`);
    const series = axes.findIndex((_, d) => !where.includes(d) && a.dimensions![d] !== 1);
    if (series !== -1) throw new Error(`${url}${path} is ${a.dimensions[series]} long along ${axes[series]}; a single 3-D image (one time point, one channel) is needed`);
    for (const [what, list] of Object.entries({ resolution: res, units, downsamplingFactors: factors[k] })) {
      if (list !== undefined && list.length !== rank) throw new Error(`${url}: ${what} has ${list.length} entries for ${rank} axes`);
    }
    // The unit of each of x, y and z.  None named: micrometres, and an empty name: millimetres; assumed, not known.
    const unit = where.map((d) => (units ? units[d] : pixel?.unit) || undefined);
    const assumed = units !== undefined || pixel?.unit === "" ? "millimeter" : "micrometer";
    const mm = unit.map((u, d) => unitMm(u ?? assumed, `${url}: the ${"xyz"[d]} axis`));
    // Voxel i of a level spans [i, i + 1) of its own voxels from the store's origin, its centre at i + 0.5 (as
    // Neuroglancer places an N5 level).
    const edge = where.map((w, d) => Number(res?.[w] ?? 1) * Number(factors[k]?.[w] ?? 1) * mm[d]);
    const m = new Float64Array(16) as Mat4;
    for (let d = 0; d < 3; ++d) {
      m[5 * d] = edge[d];
      m[4 * d + 3] = 0.5 * edge[d];
    }
    m[15] = 1;
    // The three spatial axes in the store's order; as an array (the last varying fastest) they are the other way round.
    const kept = [...where].sort((p, q) => p - q) as [number, number, number];
    levels.push({ url, path, voxelToRas: m, voxelSize: (edge[0] + edge[1] + edge[2]) / 3, axes: kept.map((d) => axes[d]).reverse(), ...(unit.includes(undefined) ? { unitAssumed: assumed } : {}) });
    arrays.push({
      dimensions: kept.map((d) => Number(a.dimensions![d])) as [number, number, number],
      blockSize: kept.map((d) => Number(a.blockSize![d])) as [number, number, number],
      dataType: String(a.dataType),
      // (`compressionType` as the first N5 stores have it.)
      compression: a.compression ?? { type: a.compressionType ?? "raw" },
      ...(rank > 3 ? { among: { kept, rank } } : {}),
    });
  }
  if (levels.length === 0) throw new Error(`${url}: no levels (s0, s1, …) with attributes.json`);
  // Finest first.
  const order = levels.map((_, i) => i).sort((i, j) => levels[i].voxelSize - levels[j].voxelSize);
  return { levels: order.map((i) => levels[i]), arrays: order.map((i) => arrays[i]), name: url.replace(/\/$/, "").split("/").pop() ?? "" };
}

/** A block's key in its array, from its index along the array's axes (the last varying fastest): the store names it the other way round. */
export function n5BlockKey({ among }: N5Array, index: number[]): string {
  const at = [...index].reverse();
  if (among === undefined) return at.join("/");
  const full = new Array<number>(among.rank).fill(0);
  among.kept.forEach((d, i) => (full[d] = at[i]));
  return full.join("/");
}

/** Decompresses a block's payload as its array's attributes name. */
async function decompress(bytes: Uint8Array, compression: N5Array["compression"]): Promise<Uint8Array> {
  const type = compression.type ?? "raw";
  switch (type) {
    case "raw":
      return bytes;
    case "gzip": {
      const { default: Codec } = compression.useZlib ? await import("numcodecs/zlib") : await import("numcodecs/gzip");
      return (await Codec.fromConfig({ id: compression.useZlib ? "zlib" : "gzip" } as never).decode(bytes)) as Uint8Array;
    }
    case "blosc": {
      const { default: Blosc } = await import("numcodecs/blosc");
      return (await Blosc.fromConfig({ id: "blosc" } as never).decode(bytes)) as Uint8Array;
    }
    case "zstd": {
      const { default: Zstd } = await import("numcodecs/zstd");
      return (await Zstd.fromConfig({ id: "zstd" } as never).decode(bytes)) as Uint8Array;
    }
    default:
      throw new Error(`N5 ${type} compression is not read here (raw, gzip, blosc and zstd are)`);
  }
}

/**
 * A block's values from its stored bytes: the header read, the payload decompressed, swapped to little-endian, and
 * padded to the full block (the store's first axis fastest), so it reads as a Zarr chunk of the axes reversed does.
 */
export async function decodeN5Block(stored: Uint8Array, array: N5Array, width: number): Promise<Uint8Array> {
  const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
  const mode = view.getUint16(0);
  const nd = view.getUint16(2);
  const dims = Array.from({ length: nd }, (_, i) => view.getUint32(4 + 4 * i));
  // Mode 1 (varlength) has the number of elements after the dimensions.
  const offset = 4 + 4 * nd + (mode === 1 ? 4 : 0);
  const payload = await decompress(stored.subarray(offset), array.compression);
  const [bx, by, bz] = array.blockSize;
  // The block's own size along the three spatial axes (called x, y and z here, in the store's order), and the bytes
  // from one voxel to the next along each: an axis left out may be thicker in the block than in the array.
  const kept = array.among?.kept ?? [0, 1, 2];
  const [dx, dy, dz] = kept.map((d, i) => dims[d] ?? (i === 0 ? bx : 1));
  const [sx, sy, sz] = kept.map((d) => dims.slice(0, d).reduce((n, s) => n * s, width));
  const out = new Uint8Array(bx * by * bz * width);
  for (let z = 0; z < Math.min(dz, bz); ++z)
    for (let y = 0; y < Math.min(dy, by); ++y) {
      let from = z * sz + y * sy;
      let to = (z * by + y) * bx * width;
      for (let x = Math.min(dx, bx); x > 0; --x, from += sx, to += width) for (let b = 0; b < width; ++b) out[to + b] = payload[from + width - 1 - b];
    }
  return out;
}
