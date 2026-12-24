/**
 * Reading orientation images: an OME-Zarr pyramid whose arrays have one
 * axis of components per voxel (a `channel` axis, as OME-Zarr writes it, or
 * a NIfTI's fourth axis, which the app reads as `t`) beside z, y and x.
 * Other axes are read at index 0 when they are size 1, as the volume
 * view's reader reads them (bioformats2raw's tczyx with one time point);
 * and when the channel axis is size 1 and one other axis is not, the
 * components are along that one (a time axis holding them).
 * Each level is read as it is; the plugin does not coarsen anything, so a
 * store's coarse levels give the coarse glyphs (and a NIfTI read in place,
 * whose coarse levels are means of the finer voxels, gives the mean of
 * each box's coefficients, which for spherical harmonics is the mean ODF).
 *
 * `voxels` reads the voxels of a box that lie in some slabs (the sections
 * the views show) with all their components, as float32.  Chunks are kept
 * in a byte-bounded cache, so panning a little reads nothing again.  The
 * worker runs this; it is plain code, tested without one.
 */
import { withChoices } from "@ngplatform/sdk/choices";
import { BadData } from "@ngplatform/sdk/data_problems";
import { noteProblem } from "@ngplatform/sdk/pieces";
import { chunkFaults, isDamaged, openExamined, readingAs } from "@ngplatform/sdk/examined";
import { httpAccess, openZarrArray, ShardIndexCache, ZarrArrayReader } from "neuroglancer-zarr-vectors/reader";
import { mergeLevels, parseOmeLevels, type VolumeLevel, withStep } from "../volume-view/ome.js";
import { withoutStep } from "../volume-view/sources.js";
import { stepsOf, storedOrder } from "../volume-view/volume_reader.js";
import { type CheckResult, checkReading } from "./check.js";
import type { GlyphOptions } from "./glyphs.js";
import { spatialGroup } from "./ome4.js";
import { lmaxOf } from "./sh.js";
import { strengthOf } from "./shader.js";
import { applyAffine, invert4 } from "./view.js";
import { type Sides, sidesOf } from "./words.js";
import { withZarr2 } from "../volume-view/zarr2.js";

export interface OrientationLevel extends VolumeLevel {
  /** Voxels along x, y and z. */
  size: [number, number, number];
  /** Components per voxel. */
  components: number;
  /** The array's element type. */
  type: string;
  /** The read chunk's shape, in the array's axis order. */
  chunk: number[];
  /** Components in one chunk (all of them, or one for a 4-D NIfTI read in place). */
  componentChunk: number;
}

/** What a store says about its orientations (attributes.orientations), when it says it. */
export interface OrientationMetadata {
  type?: "sh" | "tensor" | "vector" | "peaks";
  basis?: string;
  legacy?: boolean;
  /** "voxel": directions along the array's axes (DIPY, FSL); "world": along x, y, z (MRtrix). */
  frame?: "voxel" | "world";
  /** Tensor component order: "fsl", "dipy" or "mrtrix". */
  order?: string;
}

export interface Opened {
  levels: OrientationLevel[];
  name: string;
  /** The component axis's name in the array ("c" or "t"). */
  componentAxis: string;
  metadata: OrientationMetadata | undefined;
  /** What the image's x, y and z axes point to, when its metadata names them. */
  sides?: Sides;
  /**
   * A NIfTI read in place by the app (whose coarser levels the app makes):
   * its intent code, and the tensor order its coarser levels are
   * log-Euclidean means in, when they are.
   */
  nifti?: { intent: number; tensorOrder?: string };
}

/** Voxels of a box to read: lo up to (not including) hi, in a level's x, y, z indices, kept when inside any slab. */
export interface VoxelRequest {
  lo: [number, number, number];
  hi: [number, number, number];
  /** A voxel (index v) is in a slab when -h <= n·v - d < h (and it is one of `every` so many along each axis); none: every voxel of the box. */
  slabs?: { n: [number, number, number]; d: number; h: number; every?: [number, number, number] }[];
}

export interface Voxels {
  /** x, y, z index per voxel. */
  indices: Int32Array;
  /** Every component of each voxel, in turn. */
  values: Float32Array;
  count: number;
}

interface OpenLevel {
  info: OrientationLevel;
  reader: ZarrArrayReader;
  /** For x, y, z, and the components: the array dimension. */
  dimOf: [number, number, number];
  componentDim: number;
  /** The array's number of dimensions: 4, or more with size-1 axes (read at index 0). */
  rank: number;
  grid: number[];
  fill: number;
}

const NUMERIC = {
  uint8: Uint8Array,
  int8: Int8Array,
  uint16: Uint16Array,
  int16: Int16Array,
  uint32: Uint32Array,
  int32: Int32Array,
  float32: Float32Array,
  float64: Float64Array,
} as const;

const CONCURRENCY = 8;

/** The most a block read to measure how directional an image is may decode. */
const STRENGTH_BYTES = 64 * 1024 * 1024;

/** A chunk's bytes (little-endian unless said) as float32. */
function toFloat(bytes: Uint8Array, type: keyof typeof NUMERIC, bigEndian: boolean): Float32Array {
  const Type = NUMERIC[type];
  const size = Type.BYTES_PER_ELEMENT;
  const copy = bytes.slice(0, bytes.byteLength - (bytes.byteLength % size));
  if (bigEndian && size > 1) {
    for (let i = 0; i < copy.length; i += size) copy.subarray(i, i + size).reverse();
  }
  const typed = new Type(copy.buffer);
  return typed instanceof Float32Array ? typed : Float32Array.from(typed as ArrayLike<number>);
}

/**
 * The array dimension holding the components: the one named for them,
 * unless it is size 1 and exactly one other non-spatial dimension is not
 * (components along t, beside a size-1 c).
 */
export function componentDimOf(axes: string[], shape: number[], named: number): number {
  if (named !== -1 && shape[named] !== 1) return named;
  const others = axes.flatMap((a, d) => (!["x", "y", "z"].includes(a) && d !== named && shape[d] !== 1 ? [d] : []));
  if (others.length === 1) return others[0];
  if (named === -1) throw new Error(`axes ${axes.join(", ")} have no axis of components`);
  return named;
}

export class OrientationReader {
  private levels: OpenLevel[] = [];
  private cache = new Map<string, Promise<Float32Array | undefined>>();
  private sizes = new Map<string, number>();
  private cached = 0;

  constructor(private readonly cacheBytes = 384 * 1024 * 1024) {}

  async open(address: string, signal?: AbortSignal): Promise<Opened> {
    const { store: url, step, choices } = withoutStep(address);
    const base = url.endsWith("/") ? url : `${url}/`;
    const seen = await openExamined(withChoices(base, choices), "zarr", signal);
    const { group } = seen;
    const { group: spatial, component, name } = spatialGroup(group);
    const pyramid = parseOmeLevels(base, spatial);
    const levels = mergeLevels([{ ...pyramid, levels: pyramid.levels.map((level) => withStep(level, step)) }]);
    // Zarr v2 arrays (OME-Zarr 0.4) read as v3.
    const plainRead = withZarr2(readingAs(seen, httpAccess(base).read));
    const shardIndexes = new ShardIndexCache();
    const axesWithComponent = (axes: string[]) => {
      const out = [...axes];
      out.splice(component, 0, name);
      return out;
    };
    this.levels = await Promise.all(
      levels.map(async (level): Promise<OpenLevel> => {
        let axes = axesWithComponent(level.axes);
        // Chunks stored transposed (a NIfTI read in place) are read in their stored order.
        const stored = await storedOrder(plainRead, level.path, axes, signal);
        const read = stored?.read ?? plainRead;
        if (stored !== undefined) axes = stored.axes;
        const where = `${base}${level.path}`;
        const array = await openZarrArray(read, level.path, signal);
        if (array === undefined) throw new Error(`${where}: no array`);
        if (!(array.elementType in NUMERIC)) throw new Error(`${where}: ${array.elementType} values are not read`);
        const rank = array.shape.length;
        if (rank !== axes.length) throw new Error(`${where}: a ${rank}-D array, but the image names ${axes.length} axes (${axes.join(", ")})`);
        const dimOf = [0, 1, 2].map((k) => axes.indexOf("xyz"[k])) as [number, number, number];
        if (dimOf.includes(-1)) throw new Error(`${where}: axes ${axes.join(", ")} are not x, y, z and ${name}`);
        const componentDim = componentDimOf(axes, array.shape, axes.indexOf(name));
        // Any other axis is read at index 0: only when it is size 1.
        const other = axes.findIndex((_, d) => !dimOf.includes(d) && d !== componentDim && array.shape[d] !== 1);
        if (other !== -1) throw new Error(`${where} has ${stepsOf(axes[other], array.shape[other])} beside its components; one is needed`);
        const each = array.shape[componentDim];
        if (each % 3 !== 0 && lmaxOf(each) === undefined) throw new BadData({ code: "components-count", found: String(each) });
        const chunk = array.readChunkShape;
        const fill = Number(array.fillValue ?? 0);
        return {
          info: {
            ...level,
            axes,
            size: [array.shape[dimOf[0]], array.shape[dimOf[1]], array.shape[dimOf[2]]],
            components: array.shape[componentDim],
            type: array.elementType,
            chunk,
            componentChunk: chunk[componentDim],
          },
          reader: new ZarrArrayReader(array, read, shardIndexes, chunkFaults(base, stored?.keyOf)),
          dimOf,
          componentDim,
          rank,
          grid: array.shape.map((s, d) => Math.ceil(s / chunk[d])),
          fill: Number.isFinite(fill) ? fill : 0,
        };
      }),
    );
    this.cache.clear();
    this.sizes.clear();
    this.cached = 0;
    this.packed = undefined;
    await this.lookAtDirections(base);
    const attributes = group.attributes ?? group;
    const metadata = attributes?.orientations as OrientationMetadata | undefined;
    const nifti = attributes?.nifti as { intent_code?: unknown; tensor_order?: unknown } | undefined;
    const first = this.levels[0];
    const multiscale = (attributes?.ome ?? attributes)?.multiscales?.[0];
    const sides = sidesOf(multiscale?.axes ?? multiscale?.coordinateSystems?.at(-1)?.axes ?? []);
    return {
      levels: this.levels.map((l) => l.info),
      name: pyramid.name,
      componentAxis: first === undefined ? name : first.info.axes[first.componentDim],
      metadata: typeof metadata === "object" && metadata !== null ? metadata : undefined,
      ...(sides === undefined ? {} : { sides }),
      ...(typeof nifti === "object" && nifti !== null
        ? { nifti: { intent: Number(nifti.intent_code ?? 0), ...(typeof nifti.tensor_order === "string" ? { tensorOrder: nifti.tensor_order } : {}) } }
        : {}),
    };
  }

  /** Directions stored as whole numbers: what a number is taken off and multiplied by, to lie between -1 and 1. */
  private packed: { less: number; times: number } | undefined;

  /**
   * One file from the middle of the coarsest level, which the views ask for
   * first: whether there is anything in it, and whether directions stored as
   * whole numbers are of length 1 once brought back to between -1 and 1
   * (others, a colour image say, are left as they are).
   */
  private async lookAtDirections(base: string): Promise<void> {
    const level = this.levels.at(-1);
    if (level === undefined || level.grid[level.componentDim] !== 1) return;
    const values = await this.chunk(level, level.grid.map((n) => Math.floor(n / 2))).catch(() => undefined);
    if (values === undefined) return;
    if (values.every((v) => v === 0 || Number.isNaN(v))) {
      noteProblem(base, { code: "values-zero" });
      return;
    }
    const { type, components, chunk } = level.info;
    const by = ({ uint8: { less: 127.5, times: 1 / 127.5 }, int8: { less: 0, times: 1 / 127 }, uint16: { less: 32767.5, times: 1 / 32767.5 }, int16: { less: 0, times: 1 / 32767 } } as Record<string, { less: number; times: number }>)[type];
    if (by === undefined || components !== 3) return;
    const stride = chunk.slice(level.componentDim + 1).reduce((n, s) => n * s, 1);
    let some = 0;
    let unit = 0;
    for (let i = 0; i < values.length; ++i) {
      if (Math.floor(i / stride) % 3 !== 0) continue;
      const v = [values[i], values[i + stride], values[i + 2 * stride]];
      if (v.every((c) => c === 0)) continue;
      ++some;
      if (Math.abs(Math.hypot(...v.map((c) => (c - by.less) * by.times)) - 1) < 0.1) ++unit;
    }
    if (some === 0 || unit < 0.8 * some) return;
    this.packed = by;
    this.cache.clear();
    this.sizes.clear();
    this.cached = 0;
    noteProblem(base, { code: "components-packed", said: type, found: "directions" });
  }

  private chunk(level: OpenLevel, index: number[]): Promise<Float32Array | undefined> {
    const key = `${level.info.url}${level.info.path}|${index.join(".")}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const array = level.reader.array;
    const pending = level.reader.readChunk(index).then((bytes) => {
      const data = bytes === undefined ? undefined : toFloat(bytes, array.elementType as keyof typeof NUMERIC, array.bigEndian);
      if (data !== undefined && this.packed !== undefined) {
        const { less, times } = this.packed;
        const { componentDim, info } = level;
        const stride = info.chunk.slice(componentDim + 1).reduce((n, s) => n * s, 1);
        const three = info.chunk[componentDim] === 3;
        for (let i = 0; i < data.length; ++i) {
          if (three && Math.floor(i / stride) % 3 !== 0) continue;
          const all = three ? [i, i + stride, i + 2 * stride] : [i];
          // (0 in all three is a voxel with nothing stored, not the direction -1, -1, -1.)
          const none = three && all.every((k) => data[k] === 0);
          for (const k of all) data[k] = none ? 0 : (data[k] - less) * times;
        }
      }
      this.remember(key, data?.byteLength ?? 0);
      return data;
    });
    // A damaged file has been told of (src/sdk/examined.ts): nothing is drawn there.
    const shown = pending.catch((error: unknown) => {
      if (isDamaged(error)) return undefined;
      this.cache.delete(key);
      throw error;
    });
    shown.catch(() => undefined);
    this.cache.set(key, shown);
    return shown;
  }

  private remember(key: string, bytes: number): void {
    this.sizes.set(key, bytes);
    this.cached += bytes;
    for (const [old] of this.cache) {
      if (this.cached <= this.cacheBytes) break;
      if (old === key) continue;
      this.cached -= this.sizes.get(old) ?? 0;
      this.sizes.delete(old);
      this.cache.delete(old);
    }
  }

  /** The voxels of a box that lie in its slabs, with every component, in x, y, z order (x fastest). */
  async voxels(index: number, request: VoxelRequest, signal: AbortSignal): Promise<Voxels> {
    const level = this.levels[index];
    if (level === undefined) throw new Error(`no level ${index}`);
    const { dimOf, componentDim, rank, grid } = level;
    const { chunk: cs, size, components } = level.info;
    const lo = [0, 1, 2].map((k) => Math.max(0, Math.floor(request.lo[k])));
    const hi = [0, 1, 2].map((k) => Math.min(size[k], Math.ceil(request.hi[k])));
    const slabs = request.slabs;
    const inSlabs = (x: number, y: number, z: number) => {
      if (slabs === undefined || slabs.length === 0) return true;
      for (const { n, d, h, every } of slabs) {
        if (every !== undefined && (x % every[0] !== 0 || y % every[1] !== 0 || z % every[2] !== 0)) continue;
        const s = n[0] * x + n[1] * y + n[2] * z - d;
        if (s >= -h && s < h) return true;
      }
      return false;
    };
    // The voxels first (cheap), then only the chunks they fall in.
    const picked: number[] = [];
    for (let z = lo[2]; z < hi[2]; ++z) for (let y = lo[1]; y < hi[1]; ++y) for (let x = lo[0]; x < hi[0]; ++x) if (inSlabs(x, y, z)) picked.push(x, y, z);
    const count = picked.length / 3;
    const indices = Int32Array.from(picked);
    const values = new Float32Array(count * components).fill(level.fill);
    // Group the voxels by spatial chunk.
    const byChunk = new Map<string, number[]>();
    const spatialChunk = [0, 0, 0];
    for (let i = 0; i < count; ++i) {
      for (let k = 0; k < 3; ++k) spatialChunk[k] = Math.floor(indices[3 * i + k] / cs[dimOf[k]]);
      const key = spatialChunk.join(",");
      let list = byChunk.get(key);
      if (list === undefined) byChunk.set(key, (list = []));
      list.push(i);
    }
    // Within a chunk (C order); size-1 axes are at index 0, so a chunk thicker along one adds nothing.
    const strides = new Array<number>(rank).fill(0);
    strides[rank - 1] = 1;
    for (let d = rank - 2; d >= 0; --d) strides[d] = strides[d + 1] * cs[d + 1];
    const work: (() => Promise<void>)[] = [];
    for (const [key, list] of byChunk) {
      const sc = key.split(",").map(Number);
      for (let cc = 0; cc < grid[componentDim]; ++cc) {
        const chunkIndex = new Array<number>(rank).fill(0);
        for (let k = 0; k < 3; ++k) chunkIndex[dimOf[k]] = sc[k];
        chunkIndex[componentDim] = cc;
        work.push(async () => {
          const data = await this.chunk(level, chunkIndex);
          if (data === undefined || signal.aborted) return;
          const c0 = cc * cs[componentDim];
          const c1 = Math.min(components, c0 + cs[componentDim]);
          for (const i of list) {
            let base = 0;
            for (let k = 0; k < 3; ++k) base += (indices[3 * i + k] - sc[k] * cs[dimOf[k]]) * strides[dimOf[k]];
            const out = i * components;
            for (let c = c0; c < c1; ++c) values[out + c] = data[base + (c - c0) * strides[componentDim]];
          }
        });
      }
    }
    let next = 0;
    const run = async () => {
      while (next < work.length && !signal.aborted) await work[next++]();
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, work.length) }, run));
    signal.throwIfAborted();
    return { indices, values, count };
  }

  /**
   * Whole voxels of a level for measuring: a box of at most `most` each way
   * about `at` (a voxel index; else the middle), started on a chunk's edge
   * where it can be so that it passes through few chunks. `bytes` is what
   * reading it decodes.
   */
  block(index: number, most: number, at?: [number, number, number]): { lo: [number, number, number]; hi: [number, number, number]; bytes: number } {
    const level = this.levels[index];
    const { dimOf, componentDim } = level;
    const { chunk, size, components, type } = level.info;
    const lo = [0, 0, 0] as [number, number, number];
    const hi = [0, 0, 0] as [number, number, number];
    let chunks = 1;
    for (let k = 0; k < 3; ++k) {
      const n = Math.min(most, size[k]);
      const c = chunk[dimOf[k]];
      let from = Math.max(0, Math.min(size[k] - n, Math.round((at?.[k] ?? size[k] / 2) - n / 2)));
      const edge = Math.round(from / c) * c;
      if (edge + n <= size[k]) from = edge;
      lo[k] = from;
      hi[k] = from + n;
      chunks *= Math.ceil(hi[k] / c) - Math.floor(from / c);
    }
    const each = chunk.reduce((p, v) => p * v, 1) * NUMERIC[type as keyof typeof NUMERIC].BYTES_PER_ELEMENT;
    return { lo, hi, bytes: chunks * Math.ceil(components / chunk[componentDim]) * each };
  }

  /**
   * How directional the image's voxels are: percentiles over a block in the
   * middle of its finest level (whose values are not yet averaged down),
   * else of the first coarser level where that block has enough voxels with
   * anything in them and is small enough to read.
   */
  async strength(options: GlyphOptions, signal: AbortSignal): Promise<{ low: number; high: number }> {
    let sorted = new Float32Array(0);
    for (let index = 0; index < this.levels.length; ++index) {
      const last = index === this.levels.length - 1;
      const block = this.block(index, 32);
      if (block.bytes > STRENGTH_BYTES && !last) continue;
      const { components } = this.levels[index].info;
      const { values, count } = await this.voxels(index, block, signal);
      const found: number[] = [];
      for (let i = 0; i < count; ++i) {
        const s = strengthOf(values, i * components, components, options);
        if (s > 0) found.push(s);
      }
      sorted = Float32Array.from(found).sort();
      if (sorted.length >= 0.1 * count) break;
    }
    const at = (p: number) => sorted[Math.floor(p * (sorted.length - 1))] ?? 0;
    return { low: at(0.05), high: at(0.98) };
  }

  /** Whether the image is read the right way (check.ts), from a block of its finest level about `at` (RAS mm; else its middle). */
  async check(options: GlyphOptions, at: [number, number, number] | undefined, most: number, signal: AbortSignal): Promise<{ result: CheckResult | null; voxelSize: number; bytes: number }> {
    const { info } = this.levels[0];
    const voxel = at === undefined ? undefined : applyAffine(invert4(info.voxelToRas), at);
    const inside = voxel?.every((v, k) => v >= 0 && v <= info.size[k] - 1);
    const block = this.block(0, 48, inside ? voxel : undefined);
    if (block.bytes > most) return { result: null, voxelSize: info.voxelSize, bytes: block.bytes };
    const { values } = await this.voxels(0, block, signal);
    const size = block.hi.map((h, k) => h - block.lo[k]) as [number, number, number];
    return { result: checkReading({ size, values, components: info.components, voxelToRas: info.voxelToRas }, options), voxelSize: info.voxelSize, bytes: block.bytes };
  }
}
