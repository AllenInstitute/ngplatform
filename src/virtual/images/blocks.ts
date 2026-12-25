/**
 * Images that already hold their own coarser levels, each in chunks
 * (BigDataViewer's and Imaris's HDF5 files), as OME-Zarr: a chunk asked for
 * is made from the file's chunks under it and nothing else, so an image of
 * any size opens at once.  An image without such levels is served by the
 * NIfTI store, which makes them.
 */
import { numbersOf } from "../../sdk/numbers.js";
import type { DType } from "./nifti.js";
import type { Row } from "./raster.js";
import { jsonBytes, type VirtualStore } from "./store.js";

export interface BlockLevel {
  /** Voxels along x, y, z. */
  size: [number, number, number];
  /** Level-0 voxels a voxel. */
  factor: [number, number, number];
  /** The file's own chunks, along x, y, z. */
  chunk: [number, number, number];
  /** Voxels from `lo` up to `hi` (x, y, z) of a time and channel, x fastest, lowest byte first. */
  box(time: number, channel: number, lo: number[], hi: number[]): Promise<Uint8Array | undefined>;
}

export interface BlockImage {
  about: string;
  type: DType;
  levels: BlockLevel[];
  times: number;
  /** Seconds from one time to the next, where known. */
  step?: number;
  channels: { label: string; color?: string; window?: [number, number] }[];
  /** Level 0's voxels to the world, in `unit` (none: no unit is known). */
  toWorld: [Row, Row, Row];
  unit?: string;
  label?: boolean;
}

const WIDTH = (type: DType) => Number(/\d+/.exec(type)![0]) / 8;

/** Whole chunks of the file's to a chunk served, up to about this many voxels along an axis. */
const ACROSS = 64;

export class BlockStore implements VirtualStore {
  private readonly chunks: [number, number, number][];
  private group: Promise<Uint8Array> | undefined;

  constructor(readonly image: BlockImage, readonly name: string) {
    this.chunks = image.levels.map((l) => l.chunk.map((c, a) => Math.min(l.size[a], c >= ACROSS ? c : c * Math.floor(ACROSS / c))) as [number, number, number]);
  }

  /** The axes before the spatial ones. */
  private get extra(): { name: "t" | "c"; size: number }[] {
    const { times, channels } = this.image;
    return [...(times > 1 ? [{ name: "t" as const, size: times }] : []), ...(channels.length > 1 ? [{ name: "c" as const, size: channels.length }] : [])];
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (key === "zarr.json") return (this.group ??= this.metadata().then(jsonBytes));
    const meta = /^(\d+)\/zarr\.json$/.exec(key);
    if (meta !== null) return this.image.levels[Number(meta[1])] && jsonBytes(this.array(Number(meta[1])));
    const parts = /^(\d+)\/c\/(\d+(?:\/\d+)*)$/.exec(key);
    const level = parts && this.image.levels[Number(parts[1])];
    if (!level) return undefined;
    const at = parts[2].split("/").map(Number);
    const extra = this.extra;
    if (at.length !== extra.length + 3 || extra.some((e, i) => at[i] >= e.size)) return undefined;
    const chunk = this.chunks[Number(parts[1])];
    const lo = at.slice(-3).map((i, a) => i * chunk[a]);
    if (lo.some((l, a) => l >= level.size[a])) return undefined;
    const of = (name: string) => at[extra.findIndex((e) => e.name === name)] ?? 0;
    return level.box(of("t"), of("c"), lo, lo.map((l, a) => l + chunk[a]));
  }

  message(): never {
    throw new Error("an image that holds its own levels is read piece by piece and needs no overview");
  }

  private array(index: number): unknown {
    const { type, levels } = this.image;
    const extra = this.extra;
    const n = extra.length;
    return {
      zarr_format: 3,
      node_type: "array",
      shape: [...extra.map((e) => e.size), ...levels[index].size],
      data_type: type,
      chunk_grid: { name: "regular", configuration: { chunk_shape: [...extra.map(() => 1), ...this.chunks[index]] } },
      chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
      fill_value: 0,
      // Stored z, y, x: x fastest.
      codecs: [
        { name: "transpose", configuration: { order: [...extra.map((_, i) => i), n + 2, n + 1, n] } },
        WIDTH(type) > 1 ? { name: "bytes", configuration: { endian: "little" } } : { name: "bytes" },
      ],
      dimension_names: [...extra.map((e) => e.name), "x", "y", "z"],
      attributes: {},
    };
  }

  /** Each channel's display range: the file's, else from the middle of its coarsest level. */
  private async windows(): Promise<{ min: number; max: number; start: number; end: number }[]> {
    const { levels, channels, type } = this.image;
    const last = levels[levels.length - 1];
    const lo = last.size.map((n) => Math.max(0, Math.floor(n / 2) - 128));
    const hi = last.size.map((n, a) => Math.min(n, lo[a] + 256));
    lo[2] = Math.floor(last.size[2] / 2);
    hi[2] = lo[2] + 1;
    return Promise.all(
      channels.map(async ({ window }, c) => {
        const bytes = await last.box(0, c, lo, hi).catch(() => undefined);
        const values = bytes === undefined ? [] : [...numbersOf(bytes, type, false)].filter(Number.isFinite).sort((a, b) => a - b);
        const [min, max] = values.length === 0 ? [0, 1] : [values[0], values[values.length - 1]];
        let [start, end] = window ?? [values[Math.round(0.005 * (values.length - 1))] ?? 0, values[Math.round(0.995 * (values.length - 1))] ?? 1];
        if (!(end > start)) [start, end] = max > min ? [min, max] : [min, min + 1];
        return { min: Math.min(min, start), max: Math.max(max, end), start, end };
      }),
    );
  }

  private async metadata(): Promise<unknown> {
    const { levels, toWorld, unit, step, channels, label, about } = this.image;
    const extra = this.extra;
    const n = extra.length;
    const axes = (world: boolean) => [
      ...extra.map(({ name }) => (name === "t" ? { name, type: "time", ...(world && step !== undefined ? { unit: "second" } : {}) } : { name, type: "channel" })),
      ...["x", "y", "z"].map((name) => ({ name, type: "space", ...(world && unit !== undefined ? { unit } : {}) })),
    ];
    const affine = [
      ...extra.map((e, i) => Array.from({ length: n + 4 }, (_, c) => (c === i ? (e.name === "t" ? (step ?? 1) : 1) : 0))),
      ...toWorld.map((row) => [...extra.map(() => 0), ...row]),
    ];
    const windows = label ? undefined : await this.windows();
    return {
      zarr_format: 3,
      node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          multiscales: [
            {
              name: this.name,
              coordinateSystems: [
                { name: "world", axes: axes(true) },
                { name: "array", axes: axes(false) },
              ],
              datasets: levels.map(({ factor }, i) => {
                const [input, output, scale] = [String(i), "array", [...extra.map(() => 1), ...factor]];
                const steps = [{ type: "scale", scale }, { type: "translation", translation: scale.map((f) => (f - 1) / 2) }];
                return { path: input, coordinateTransformations: [i === 0 ? { type: "scale", scale, input, output } : { type: "sequence", input, output, transformations: steps }] };
              }),
              coordinateTransformations: [{ type: "affine", affine, input: "array", output: "world" }],
              type: label ? "nearest" : "mean",
              metadata: { description: about },
            },
          ],
          ...(windows === undefined ? {} : { omero: { channels: channels.map(({ label, color }, c) => ({ label, ...(color ? { color } : {}), active: true, window: windows[c] })) } }),
        },
      },
    };
  }
}
