/**
 * Values of an image along bundles, bundles sorted into clusters, and two
 * bundles compared: reads and works out, for the panel (./tracts_panel.ts).
 * The streamlines are the bundles' own after their edits; the image is read
 * through the annotations' voxel reader, linearly between voxels.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { downloadBlob } from "@ngplatform/sdk/dom";
import { csv } from "@ngplatform/sdk/format";
import type { Unread } from "@ngplatform/sdk/pieces";
import { type ImageUse, type ResultRecord, saveRecord } from "@ngplatform/sdk/record";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { type ImageLevel, layerStore, readableImages, Voxels } from "../annotations/voxels.js";
import { profileCsv, type PersonProfile } from "./profiles.js";
import type { EditedLines } from "./roi_client.js";
import type { along, Clustered, clustered, Compared, compared, Measured, measured } from "./tract_maths.js";
import { fileName, type TrkSpace, writeTrk } from "./trk.js";

/** A bundle as the panel lists it. */
export interface Bundle {
  id: string;
  name: string;
  colour: string;
  /** Changes when its streamlines do. */
  version: number;
  /** Why its streamlines cannot be read now. */
  why?: string;
}

/** What the panel needs of the plugin. */
export interface TractHost {
  ctx: PlatformContext;
  bundles(): Bundle[];
  onChanged(callback: () => void): () => void;
  lines(id: string): Promise<EditedLines>;
  /** Places in the tractogram's own coordinates as millimetres, and back. */
  toMm(positions: Float32Array): Float32Array;
  fromMm(positions: Float32Array): Float32Array;
  /** The rows of the matrix from the tractogram's coordinates to a layer's voxels. */
  toVoxel(layer: string, voxelToRas: ArrayLike<number>): number[];
  space(): TrkSpace;
  keepClusters(id: string, mm: number, keep: number[]): void;
  /** A bundle of each cluster. */
  split(id: string, mm: number, clusters: number[]): void;
  /** What a file is saved with: how these bundles were made, and what was done. */
  record(made: string, ids: string[], settings: Record<string, unknown>, images: ImageUse[]): Promise<ResultRecord>;
}

/** The maths, in a worker or (a test) here. */
export interface TractWork {
  along(...a: Parameters<typeof along>): Promise<ReturnType<typeof along>>;
  measured(...a: Parameters<typeof measured>): Promise<Measured>;
  compared(...a: Parameters<typeof compared>): Promise<Compared>;
  clustered(...a: Parameters<typeof clustered>): Promise<Clustered>;
  dispose(): void;
}

export function inWorker(): TractWork {
  const rpc = new WorkerRpc(() => new Worker(new URL("./tract_worker.ts", import.meta.url), { type: "module", name: "track-filtering tracts" }), {
    stopped: (why) => `the work stopped (${why}): try fewer streamlines`,
    restart: true,
  });
  const ask = (type: string) => async (...args: unknown[]) => (await rpc.request<{ answer: any }>({ type, args })).answer;
  return { along: ask("along"), measured: ask("measured"), compared: ask("compared"), clustered: ask("clustered"), dispose: () => rpc.dispose() };
}

export type PointReader = Pick<Voxels, "levels" | "points" | "dispose">;

/** One bundle's values of one image. */
export interface TractValues extends Measured {
  bundle: Bundle;
  names: string[];
  lengths: Float32Array;
  /** At each point of each streamline. */
  values: Float64Array;
  /** The share of the points where the image has a value. */
  reached: number;
}

export interface ValuesResult {
  image: string;
  level: number;
  voxelSize: number;
  unread: number;
  turned: string[];
  tracts: TractValues[];
}

/** Points asked for at once. */
const BATCH = 2 ** 18;
/** An image is read at its finest level of at most this many voxels, unless another is chosen. */
const MOST_VOXELS = 2 ** 28;

export const levelFor = (levels: { size: ArrayLike<number> }[]): number => {
  const i = levels.findIndex(({ size }) => size[0] * size[1] * size[2] <= MOST_VOXELS);
  return i < 0 ? levels.length - 1 : i;
};

export class Tracts {
  constructor(
    readonly host: TractHost,
    private readonly work: TractWork = inWorker(),
    private readonly voxels: PointReader = new Voxels(),
  ) {}

  images(): string[] {
    return readableImages(this.host.ctx);
  }

  levels(image: string): Promise<ImageLevel[]> {
    const store = layerStore(this.host.ctx, image);
    return store === undefined ? Promise.reject(new Error(`${image} cannot be read`)) : this.voxels.levels(store);
  }

  /** The image's values at places in the tractogram's coordinates: linear between voxel centres, NaN outside the image. */
  private async sample(positions: Float32Array, store: string, level: number, size: number[], m: number[], step: (points: number) => void, signal: AbortSignal, unread: Unread): Promise<Float64Array> {
    const n = positions.length / 3;
    const out = new Float64Array(n);
    for (let from = 0; from < n; from += BATCH) {
      signal.throwIfAborted();
      const count = Math.min(BATCH, n - from);
      const at = new Float64Array(3 * count);
      const outside: number[] = [];
      for (let i = 0; i < count; ++i) {
        const p = 3 * (from + i);
        let inside = true;
        for (let r = 0; r < 3; ++r) {
          const v = m[4 * r] * positions[p] + m[4 * r + 1] * positions[p + 1] + m[4 * r + 2] * positions[p + 2] + m[4 * r + 3];
          at[3 * i + r] = v;
          if (!(v >= -0.5 && v <= size[r] - 0.5)) inside = false;
        }
        if (inside) continue;
        outside.push(i);
        at.fill(0, 3 * i, 3 * i + 3);
      }
      out.set(await this.voxels.points(store, level, at, "linear", signal, unread), from);
      for (const i of outside) out[from + i] = NaN;
      step(count);
    }
    return out;
  }

  async values(ask: { bundles: string[]; image: string; level?: number; turned: string[] }, progress: (share: number) => void, signal: AbortSignal): Promise<ValuesResult> {
    const { host, work } = this;
    const store = layerStore(host.ctx, ask.image);
    if (store === undefined) throw new Error(`${ask.image} cannot be read`);
    const levels = await this.voxels.levels(store);
    const level = ask.level ?? levelFor(levels);
    const { size, voxelToRas, voxelSize } = levels[level];
    const m = host.toVoxel(ask.image, voxelToRas);
    const unread: Unread = { count: 0 };
    const tracts: TractValues[] = [];
    for (const [k, id] of ask.bundles.entries()) {
      const bundle = host.bundles().find((b) => b.id === id);
      if (bundle === undefined) continue;
      const lines = await host.lines(id);
      signal.throwIfAborted();
      const mm = { offsets: lines.offsets, positions: host.toMm(lines.positions) };
      const rows = await work.along(mm, ask.turned.includes(id));
      const total = (lines.positions.length + rows.length) / 3;
      let done = 0;
      const step = (n: number) => progress((k + (done += n) / total) / ask.bundles.length);
      const values = await this.sample(lines.positions, store, level, size, m, step, signal, unread);
      const rowValues = await this.sample(host.fromMm(rows), store, level, size, m, step, signal, unread);
      const reached = values.reduce((s, v) => s + (Number.isNaN(v) ? 0 : 1), 0) / Math.max(1, values.length);
      if (reached === 0) throw new Error(`${bundle.name} lies outside ${ask.image}: check that both are in the same space`);
      tracts.push({ ...(await work.measured(mm, values, rows, rowValues)), bundle, names: lines.names, lengths: lines.lengths, values, reached });
    }
    signal.throwIfAborted();
    return { image: ask.image, level, voxelSize, unread: unread.count, turned: ask.turned.filter((id) => ask.bundles.includes(id)), tracts };
  }

  private async mmLines(id: string) {
    const lines = await this.host.lines(id);
    return { offsets: lines.offsets, positions: this.host.toMm(lines.positions) };
  }

  async clusters(id: string, mm: number): Promise<Clustered> {
    return this.work.clustered(await this.mmLines(id), mm);
  }

  async compare(a: string, b: string, voxel: number): Promise<Compared> {
    return this.work.compared(await this.mmLines(a), await this.mmLines(b), voxel);
  }

  /** The clusters' centre lines, as a layer. */
  async showCentres(bundle: Bundle, { centres, sizes }: Clustered): Promise<void> {
    const n = centres.length / 3 / sizes.length;
    const lines = { offsets: Uint32Array.from({ length: sizes.length + 1 }, (_, i) => n * i), positions: this.host.fromMm(centres) };
    // The number of streamlines each stands for, to colour them by.
    await this.add(`${bundle.name} centre lines`, writeTrk(lines, this.host.space(), { name: "streamlines", at: Float32Array.from({ length: n * sizes.length }, (_, i) => sizes[Math.floor(i / n)]) }));
  }

  /** The bundle again, as a layer whose points hold the image's values. */
  async showValues(t: TractValues, image: string): Promise<void> {
    const lines = await this.host.lines(t.bundle.id);
    if (lines.positions.length !== 3 * t.values.length) throw new Error(`${t.bundle.name} has changed since: measure it again`);
    await this.add(`${t.bundle.name} with ${image}`, writeTrk(lines, this.host.space(), { name: image, at: t.values }));
  }

  private async add(name: string, bytes: ArrayBuffer): Promise<void> {
    const { workspace } = this.host.ctx;
    const [found] = await workspace.local.open(new File([bytes], fileName(name, ".trk"), { type: "application/octet-stream" }), { derived: true });
    if (found === undefined) throw new Error("the layer could not be made");
    workspace.addDataset({ source: found.source, name, kind: "segmentation" });
  }

  private save(text: string, name: string, made: string, ids: string[], settings: Record<string, unknown>, r?: ValuesResult): void {
    downloadBlob(new Blob([text], { type: "text/csv" }), name);
    const images = r === undefined ? [] : [{ layer: r.image, level: r.level, voxelSize: r.voxelSize }];
    void saveRecord(this.host.ctx, this.host.record(made, ids, { ...settings, ...(r === undefined ? {} : { unread_pieces: r.unread }) }, images), name);
  }

  /** Profiles as pyAFQ's table: these, and those opened with them. */
  saveProfiles(profiles: PersonProfile[], r?: ValuesResult): void {
    this.save(profileCsv(profiles), "tract profiles.csv", "values along bundles", r?.tracts.map((t) => t.bundle.id) ?? [], { points_along: profiles[0]?.values.length, turned_round: r?.tracts.filter((t) => r.turned.includes(t.bundle.id)).map((t) => t.bundle.name) }, r);
  }

  /** A row for each streamline. */
  saveLines(r: ValuesResult): void {
    const cell = (v: number) => (Number.isFinite(v) ? v : "");
    const rows = r.tracts.flatMap((t) => t.names.map((name, i) => [t.bundle.name, name, t.lengths[i], cell(t.lines.mean[i]), cell(t.lines.median[i]), cell(t.lines.min[i]), cell(t.lines.max[i])]));
    this.save(csv([["bundle", "streamline", "length_mm", "mean", "median", "min", "max"], ...rows]), fileName(`${r.image} by streamline`, ".csv"), "values by streamline", r.tracts.map((t) => t.bundle.id), {}, r);
  }

  saveComparison(a: Bundle, b: Bundle, c: Compared): void {
    const [na, nb, both] = c.voxels;
    this.save(csv([["bundle_1", "bundle_2", "voxel_mm", "voxels_1", "voxels_2", "voxels_both", "dice", "weighted_dice", "density_correlation", "distance_mm"], [a.name, b.name, c.voxel, na, nb, both, c.overlap, c.weighted, c.alike, c.distance]]), fileName(`${a.name} against ${b.name}`, ".csv"), "two bundles compared", [a.id, b.id], { voxel_mm: c.voxel });
  }

  dispose(): void {
    this.work.dispose();
    this.voxels.dispose();
  }
}
