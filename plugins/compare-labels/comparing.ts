/** The main thread's side of Compare labels: which layers can be, on which grid, and the results as layers and files. */
import type { PlatformContext } from "@ngplatform/sdk";
import { downloadBlob, safeFileName } from "@ngplatform/sdk/dom";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import { askUnit } from "@ngplatform/sdk/units";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { asXyz, multiply, voxelEdges, voxelVolume } from "../annotations/geometry.js";
import { imagePlacement, space } from "../annotations/scene.js";
import { type ImageLevel, layerStore, readableImages, Voxels } from "../annotations/voxels.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import { dice, jaccard, type Score } from "./scores.js";

/** The most voxels held at once, of all the images together. */
export const MOST_VOXELS = 2 ** 29;

export type Method = "staple" | "votes";

export interface ScoreAsk {
  kind: "score";
  /** The reference, and the one scored. */
  a: string;
  b: string;
  level?: number;
  /** How far apart two surfaces may be and still count as one, in the results' unit. */
  tolerance: number;
}

export interface CombineAsk {
  kind: "combine";
  layers: string[];
  level?: number;
  method: Method;
}

interface Grid {
  level: number;
  size: [number, number, number];
  /** A voxel's sides, and what they count. */
  spacing: number[];
  unit: string;
  voxel: number;
}

export interface Scored {
  ask: ScoreAsk;
  grid: Grid;
  labels: bigint[];
  scores: Score[];
  /** Voxels only the reference has a label at, only the other, and where they have not the same. */
  differ: number[];
  map: Uint8Array;
  unread: number;
}

export interface Combination {
  ask: CombineAsk;
  grid: Grid;
  labels: bigint[];
  map: Uint8Array;
  voxels: Float64Array;
  raters: { sensitivity: Float64Array; precision: Float64Array }[];
  pairs: number[][];
  rounds: number;
  tied: number;
  unread: number;
}

/** The finest level so many images can be read at; undefined when none is small enough. */
export function levelFor(levels: readonly { size: readonly number[] }[], images: number, most = MOST_VOXELS): number | undefined {
  const at = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] * images <= most);
  return at < 0 ? undefined : at;
}

/** The mean of the numbers that are any; undefined of none. */
export function mean(values: ArrayLike<number | undefined>): number | undefined {
  const some = Array.from(values).filter((v): v is number => v !== undefined && Number.isFinite(v));
  return some.length === 0 ? undefined : some.reduce((a, b) => a + b, 0) / some.length;
}

const cell = (v: string | number | bigint | undefined) => {
  const text = v === undefined || Number.isNaN(v) ? "" : String(v);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
export const csvOf = (rows: (string | number | bigint | undefined)[][]): string => rows.map((r) => `${r.map(cell).join(",")}\n`).join("");

export function scoresCsv({ labels, scores, grid }: Scored, nameOf: (label: bigint) => string): string {
  const { unit, voxel } = grid;
  const cubed = unit === "voxel" ? "voxels" : `${unit}3`;
  return csvOf([
    ["label", "name", "dice", "jaccard", "sensitivity", "precision", `mean_distance_${unit}`, `hausdorff95_${unit}`, `hausdorff_${unit}`, "surface_dice", `reference_${cubed}`, `scored_${cubed}`],
    ...scores.map((s) => [labels[s.label], nameOf(labels[s.label]), dice(s), jaccard(s), s.both / s.a, s.both / s.b, s.mean, s.hausdorff95, s.hausdorff, s.surfaceDice, s.a * voxel, s.b * voxel]),
  ]);
}

export function agreementCsv({ labels, raters, ask }: Combination, nameOf: (label: bigint) => string): string {
  return csvOf([
    ["layer", "label", "name", "sensitivity", "precision"],
    ...ask.layers.flatMap((layer, r) => labels.flatMap((l, k) => (k === 0 ? [] : [[layer, l, nameOf(l), raters[r].sensitivity[k], raters[r].precision[k]]]))),
  ]);
}

export class Comparing {
  private readonly voxels = new Voxels();
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./compare_worker.ts", import.meta.url), { type: "module", name: "compare labels" })), {
    stopped: (why) => `Comparing stopped (${why}): try a coarser level.`,
    restart: true,
  });

  constructor(private readonly ctx: PlatformContext) {}

  layers(): string[] {
    return readableImages(this.ctx, ["segmentation"]);
  }

  levels(layer: string): Promise<ImageLevel[]> {
    const store = layerStore(this.ctx, layer);
    return store === undefined ? Promise.reject(new Error(`${layer}'s voxels cannot be read`)) : this.voxels.levels(store);
  }

  /** The first layer's grid, and every layer's own level and place on it. */
  private async placed(layers: string[], level: number | undefined) {
    const { ctx } = this;
    const asked = askUnit(ctx.viewer, layers);
    if (asked) await asked;
    const [first] = layers;
    const levels = await this.levels(first);
    const at = level ?? levelFor(levels, layers.length);
    if (at === undefined || levels[at] === undefined) throw new Error(`${first} is too large to compare here, even at its coarsest level`);
    const grid = imagePlacement(ctx, first, levels[at]);
    const names = ctx.viewer.layerTransform(first)?.output.names;
    if (grid === undefined || names === undefined) throw new Error(`${first} is not placed in three dimensions here`);
    const images = await Promise.all(
      layers.map(async (layer) => {
        const own = await this.levels(layer);
        // Its level nearest to the first's in size.
        const near = own.reduce((best, l, i) => (Math.abs(Math.log(l.voxelSize / levels[at].voxelSize)) < Math.abs(Math.log(own[best].voxelSize / levels[at].voxelSize)) - 1e-6 ? i : best), 0);
        const there = imagePlacement(ctx, layer, own[near]);
        if (there === undefined || there.dims.some((d, i) => d !== grid.dims[i])) throw new Error(`${first} and ${layer} are not in the same three dimensions`);
        return { store: layerStore(ctx, layer)!, level: near, affine: Array.from(multiply(there.globalToVoxel, grid.voxelToGlobal)) };
      }),
    );
    // Lengths in millimetres, or micrometres for an image of voxels finer than 50 of them.
    const { noUnit } = space(ctx);
    const mm = voxelEdges(grid.voxelToMm);
    const fine = Math.max(...mm) < 0.05;
    const k = fine ? 1000 : 1;
    const spacing = noUnit ? [1, 1, 1] : mm.map((v) => v * k);
    const told: Grid = { level: at, size: levels[at].size, spacing, unit: noUnit ? "voxel" : fine ? "um" : "mm", voxel: noUnit ? 1 : voxelVolume(grid.voxelToMm) * k ** 3 };
    return { images, grid: told, voxelToRas: Array.from(asXyz(grid.voxelToMm, names)) };
  }

  async score(ask: ScoreAsk, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<Scored> {
    const { images, grid, voxelToRas } = await this.placed([ask.a, ask.b], ask.level);
    signal.throwIfAborted();
    const r = await this.rpc.request<Omit<Scored, "ask" | "grid">>({ type: "score", size: grid.size, images, spacing: grid.spacing, tolerance: ask.tolerance, voxelToRas }, { progress: (m: { done: number; total: number }) => progress(m.done, m.total), signal });
    return { ...r, ask, grid };
  }

  async combine(ask: CombineAsk, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<Combination> {
    const { images, grid, voxelToRas } = await this.placed(ask.layers, ask.level);
    signal.throwIfAborted();
    const r = await this.rpc.request<Omit<Combination, "ask" | "grid">>({ type: "combine", size: grid.size, images, method: ask.method, voxelToRas }, { progress: (m: { done: number; total: number }) => progress(m.done, m.total), signal });
    return { ...r, ask, grid };
  }

  /** How likely a label is at each voxel, of the images combined last: a NIfTI file. */
  async chance(label: number): Promise<Uint8Array> {
    return (await this.rpc.request<{ map: Uint8Array }>({ type: "chance", label })).map;
  }

  /** A map made here as a layer of its own beside `beside`; returns its name. */
  async show(map: Uint8Array, name: string, beside: string, layer: { type: "segmentation" | "image" } & Record<string, unknown>): Promise<string> {
    const { workspace, viewer } = this.ctx;
    const [found] = await workspace.local.open(new File([map as BlobPart], `${safeFileName(name, "labels")}.nii`), { derived: true });
    const dataset = viewer.layers().find((l) => l.name === beside)?.dataset;
    if (found === undefined || dataset === undefined) throw new Error(`${name} could not be added to the scene`);
    return workspace.addLayer(dataset, { name, source: found.source, ...layer });
  }

  /** A label's name, as the first layer that has one says. */
  names(layers: string[]): (label: bigint) => string {
    const names = new Map<bigint, string>();
    for (const layer of layers) {
      const p = this.ctx.viewer.segmentProperties(layer);
      const text = p?.text?.find((t) => /^(label|name)$/i.test(t.id)) ?? p?.text?.[0];
      if (p === undefined || text === undefined) continue;
      p.ids.forEach((id, i) => {
        if (text.values[i] && !names.has(id)) names.set(id, text.values[i]);
      });
    }
    return (label) => names.get(label) ?? "";
  }

  /** Saves a table, with the record of how it was made. */
  save(text: string, name: string, result: Scored | Combination): void {
    const { ask, grid } = result;
    downloadBlob(new Blob([text], { type: "text/csv" }), name);
    const layers = ask.kind === "score" ? [ask.a, ask.b] : ask.layers;
    const settings = ask.kind === "score" ? { made: "scores", reference: ask.a, scored: ask.b, surface_dice_tolerance: `${ask.tolerance} ${grid.unit}` } : { made: "combined labels", method: ask.method, rounds: "rounds" in result ? result.rounds : undefined };
    void saveRecord(this.ctx, makeRecord(this.ctx, { tool: "Compare labels", settings: { ...settings, unread_pieces: result.unread }, images: layers.map((layer, i) => ({ layer, ...(i === 0 ? { level: grid.level, voxelSize: grid.spacing } : {}) })) }), name);
  }

  dispose(): void {
    this.voxels.dispose();
    this.rpc.dispose();
  }
}
