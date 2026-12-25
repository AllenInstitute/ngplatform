/**
 * The main thread's side of the Atlas worker: a label volume's counts (per
 * label: voxels, centre, bounds) and a region's voxel nearest its centre,
 * as promises, with progress and cancelling.
 */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import type { CellCounts } from "./cells.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";

/** One label's voxels at the level counted. */
export interface LabelStats {
  count: number;
  /** Sums of its voxels' x, y and z. */
  sum: [number, number, number];
  /** Its bounding box, in voxels, `hi` inclusive. */
  lo: [number, number, number];
  hi: [number, number, number];
}

export interface Counted {
  store: string;
  /** The level counted (0 the finest) and its size in voxels. */
  level: number;
  size: [number, number, number];
  /** Every level's size, finest first (the levels a finer count can choose from). */
  sizes?: [number, number, number][];
  /** How long the count took, in seconds. */
  seconds?: number;
  /** Voxel indices (x, y, z) to RAS millimetres, 4 × 4 row-major. */
  voxelToRas: Float64Array;
  /** Cubic millimetres in one voxel. */
  voxelVolume: number;
  labels: Map<bigint, LabelStats>;
  /** Only a box of this size in the middle was read (a look at a very large level): not a count. */
  part?: [number, number, number];
  /** Pieces the server refused, counted as empty: the volumes may be too small. */
  unread?: number;
}

/** Where cells come from: a layer's points, the middles of a segmentation's objects, or points given; `toViews`: their places to the views', RAS mm. */
export interface CellSource {
  kind: "points" | "objects" | "given";
  store?: string;
  points?: Float64Array;
  toViews: number[];
}

/** Cells counted by region, with each one's place (RAS mm in the views), label (NaN outside the image) and whether a border is near. */
export interface CellsFound extends CellCounts {
  /** The label image's voxel, mm, and how near a border was looked for. */
  voxel: [number, number, number];
  distance: number;
  places: Float64Array;
  values: Float64Array;
  isNear: Uint8Array;
  unread: number;
}

/** An image whose coarsest level is so large that it is counted only when asked. */
export class LargeImage extends Error {
  constructor(
    readonly level: number,
    readonly size: [number, number, number],
  ) {
    super(`its smallest level is ${size.join(" × ")} voxels`);
    this.name = "LargeImage";
  }
}

export class LabelClient {
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./label_worker.ts", import.meta.url), { type: "module", name: "atlas" })), {
    stopped: (why) => `the label counter stopped: ${why}`,
    // A failed worker is replaced by the next request.
    restart: true,
  });

  private request<T>(message: object, options: { progress?: (done: number, total: number) => void; signal?: AbortSignal } = {}): Promise<T> {
    const { progress, signal } = options;
    return this.rpc.request<T>(message, { signal, progress: progress && ((msg) => progress(msg.done, msg.total)) });
  }

  /**
   * Every label's voxels in a store, at `level`, by default its finest level
   * of at most 64 M voxels; rejects with LargeImage when it has none and its
   * smallest is too large to read unasked.
   */
  count(store: string, progress?: (done: number, total: number) => void, signal?: AbortSignal, level?: number): Promise<Counted> {
    return this.read({ type: "count", store, level }, store, progress, signal);
  }

  /** Which values an image has: every label's voxels at a small level (see `Counted.part` for a level still large). */
  look(store: string, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Counted> {
    return this.read({ type: "look", store }, store, progress, signal);
  }

  /** What a Zarr Vectors store holds ("point_cloud", "streamline", …). */
  async kind(store: string): Promise<{ kind: string; points?: number }> {
    return this.request({ type: "kind", store });
  }

  /** The region of a label image each cell lies in; `toFile`: the views' places to the label image's own, RAS mm; `distance`: how near a border counts, mm (default: one voxel). */
  async cells(store: string, toFile: number[], cells: CellSource, distance: number | undefined, progress?: (what: string, done: number, total: number) => void, signal?: AbortSignal): Promise<CellsFound> {
    const { near: isNear, nearCounts: near, ...rest } = await this.rpc.request<Omit<CellsFound, "isNear" | "near"> & { near: Uint8Array; nearCounts: Float64Array }>(
      { type: "cells", store, toFile, cells, distance },
      { signal, progress: progress && ((msg) => progress(msg.what as string, msg.done as number, msg.total as number)) },
    );
    return { ...rest, isNear, near };
  }

  private async read(message: object, store: string, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Counted> {
    const started = performance.now();
    const r = await this.request<{ type: string; part?: [number, number, number]; level: number; size: [number, number, number]; sizes: [number, number, number][]; voxelToRas: number[]; labels: Float64Array; counts: Float64Array; sums: Float64Array; bounds: Int32Array; unread: number }>(
      message,
      { progress, signal },
    );
    if (r.type === "large") throw new LargeImage(r.level, r.size);
    const seconds = (performance.now() - started) / 1000;
    const labels = new Map<bigint, LabelStats>();
    r.labels.forEach((label, i) => {
      if (!Number.isInteger(label)) return;
      const b = r.bounds;
      labels.set(BigInt(label), {
        count: r.counts[i],
        sum: [r.sums[3 * i], r.sums[3 * i + 1], r.sums[3 * i + 2]],
        lo: [b[6 * i], b[6 * i + 1], b[6 * i + 2]],
        hi: [b[6 * i + 3], b[6 * i + 4], b[6 * i + 5]],
      });
    });
    const m = Float64Array.from(r.voxelToRas);
    const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
    return { store, level: r.level, size: r.size, sizes: r.sizes, seconds, voxelToRas: m, voxelVolume: Math.abs(det), labels, unread: r.unread, ...(r.part ? { part: r.part } : {}) };
  }

  /**
   * A voxel of `values` (a region's labels) nearest their centre: inside
   * the region, where the centre may not be (a region on both sides).
   */
  async centre(counted: Counted, values: bigint[], signal?: AbortSignal, progress?: (done: number, total: number) => void): Promise<[number, number, number] | undefined> {
    let n = 0;
    const sum = [0, 0, 0];
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const present: number[] = [];
    for (const v of values) {
      const s = counted.labels.get(v);
      if (s === undefined) continue;
      present.push(Number(v));
      n += s.count;
      for (let k = 0; k < 3; ++k) {
        sum[k] += s.sum[k];
        lo[k] = Math.min(lo[k], s.lo[k]);
        hi[k] = Math.max(hi[k], s.hi[k] + 1);
      }
    }
    if (n === 0) return undefined;
    const point = sum.map((s) => s / n);
    const r = await this.request<{ voxel: [number, number, number] | null }>({ type: "nearest", store: counted.store, level: counted.level, labels: present, point, lo, hi }, { signal, progress });
    return r.voxel ?? undefined;
  }

  dispose(): void {
    this.rpc.dispose();
  }
}
