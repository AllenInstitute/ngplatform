/** The main thread's side of measuring: which layers can be, at which level, and the result as a table. */
import type { PlatformContext } from "@ngplatform/sdk";
import { type NumberColumn, ObjectTable, type TableColumn } from "@ngplatform/sdk/table";
import { askUnit } from "@ngplatform/sdk/units";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { invertOr, multiply } from "../annotations/geometry.js";
import { imagePlacement, space } from "../annotations/scene.js";
import { type ImageLevel, layerStore, readableImages } from "../annotations/voxels.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";

/** The most voxels measured here: two to three minutes.  More is for a job. */
export const MOST_VOXELS = 2 ** 29;

export interface Ask {
  layer: string;
  /** The image whose values are taken; undefined: shape alone. */
  image?: string;
  /** The segmentation's level, the finest 0; undefined: the finest that can be measured here. */
  level?: number;
  thickness: number;
}

export interface Result {
  table: ObjectTable;
  level: number;
  /** The image's level read. */
  imageLevel?: number;
  /** Pieces the server refused, read as empty. */
  unread: number;
}

/** What each column is, for its title's tip. */
const SAYS: Record<string, string> = {
  voxels: "How many voxels it has",
  size: "Its volume (its area in a 2-D image)",
  surface: "Its surface, the voxels' steps smoothed: balls read about 1 % large, a 40-voxel box 2 % small",
  outline: "The length of its outline",
  roundness: "The surface of a ball of its size over its own: 1 is a ball, 0.81 a cube",
  axis: "The axes of the ellipsoid that spreads as it does",
  long: "The direction of its longest axis",
  thickness: "The largest ball that fits in it, to one or two voxels; none where it is deeper than was followed",
  at_edge: "1: it reaches the image's edge, and may go on beyond it",
  value: "Of the image's values inside it",
};
const tipOf = (name: string) => SAYS[name] ?? SAYS[name.split("_")[0]] ?? { x: "Its centre, in voxels", y: "Its centre, in voxels", z: "Its centre, in voxels" }[name];
const titleOf = (name: string) => name.replace(/_um([23]?)$/, (_m, p: string) => ` (µm${{ 2: "²", 3: "³" }[p] ?? ""})`).replaceAll("_", " ");

/** The finest level with no more voxels than are measured here; undefined when none has so few. */
export function levelFor(levels: readonly { size: readonly number[] }[], most = MOST_VOXELS): number | undefined {
  const at = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= most);
  return at < 0 ? undefined : at;
}

/** The measurements as a table of the layer's objects, centres in the finest level's voxels. */
export function measuredTable(name: string, ids: BigUint64Array, columns: [string, Float64Array][], toFinest?: ArrayLike<number>): ObjectTable {
  const all = new Map(columns);
  if (toFinest !== undefined) {
    const [x, y, z] = ["x", "y", "z"].map((a) => all.get(a));
    const moved = [0, 1, 2].map((r) => Float64Array.from({ length: ids.length }, (_v, i) => toFinest[4 * r] * x![i] + toFinest[4 * r + 1] * y![i] + toFinest[4 * r + 2] * (z?.[i] ?? 0) + toFinest[4 * r + 3]));
    all.set("x", moved[0]).set("y", moved[1]);
    if (z !== undefined) all.set("z", moved[2]);
  }
  // Where it is cut off, in voxels of the level read, says little in a table.
  const kept = [...all].filter(([n]) => !/^[xyz]_(min|max)$/.test(n));
  // Structures of a cubic millimetre and more are told in millimetres.
  const large = (all.get("size_um3") ?? all.get("size_um2"))?.some((v) => v >= (all.has("size_um3") ? 1e9 : 1e6)) === true;
  const told = (n: string, values: Float64Array): [string, Float64Array] => {
    const power = large ? /_um([23]?)$/.exec(n) : null;
    return power === null ? [titleOf(n), values] : [titleOf(n).replace("µm", "mm"), values.map((v) => v / 1000 ** Number(power[1] || 1))];
  };
  const table: TableColumn[] = [
    { key: "id", title: "Id", kind: "id", values: ids },
    ...kept.map(([n, own]): NumberColumn => (([title, values]) => ({ key: `measured:${n}`, title, kind: "number" as const, values, ...(tipOf(n) ? { description: tipOf(n) } : {}) }))(told(n, own))),
  ];
  return new ObjectTable(name, ids.length, table, "id", { x: "measured:x", y: "measured:y", ...(all.has("z") ? { z: "measured:z" } : {}), unit: "voxel" });
}

export class Measuring {
  private readonly known = new Map<string, Promise<ImageLevel[]>>();
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./measure_worker.ts", import.meta.url), { type: "module", name: "object measures" })), {
    stopped: (why) => `Measuring stopped (${why}): try a coarser level.`,
    restart: true,
    onStopped: () => this.known.clear(),
  });

  constructor(private readonly ctx: PlatformContext) {}

  /** Segmentations whose voxels can be read, and images. */
  layers(): string[] {
    return readableImages(this.ctx, ["segmentation"]);
  }
  images(): string[] {
    return readableImages(this.ctx);
  }

  levels(layer: string): Promise<ImageLevel[]> {
    const store = layerStore(this.ctx, layer);
    if (store === undefined) return Promise.reject(new Error(`${layer}'s voxels cannot be read`));
    let p = this.known.get(store);
    if (p === undefined) {
      p = this.rpc.request<{ levels: (Omit<ImageLevel, "voxelToRas"> & { voxelToRas: number[] })[] }>({ type: "open", store }).then((r) => r.levels.map((l) => ({ ...l, voxelToRas: Float64Array.from(l.voxelToRas) })));
      this.known.set(store, p);
      p.catch(() => this.known.delete(store));
    }
    return p;
  }

  async measure(ask: Ask, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<Result> {
    const { ctx } = this;
    const { layer, image } = ask;
    const asked = askUnit(ctx.viewer, [layer]);
    if (asked) await asked;
    const levels = await this.levels(layer);
    const level = ask.level ?? levelFor(levels);
    if (level === undefined || levels[level] === undefined) throw new Error(`${layer} is too large to measure here, even at its coarsest level`);
    const placed = imagePlacement(ctx, layer, levels[level]);
    if (placed === undefined) throw new Error(`${layer} is not placed in three dimensions here`);
    // A voxel's sides, as the layer is shown.
    const mm = placed.voxelToMm;
    const voxel = space(ctx).noUnit ? undefined : [0, 1, 2].map((c) => Math.hypot(mm[c], mm[4 + c], mm[8 + c]) * 1000);
    let of: { store: string; level: number; affine: number[] } | undefined;
    if (image !== undefined) {
      const own = await this.levels(image);
      const side = levels[level].voxelSize;
      // The image's level nearest to the labels' in size.
      const at = own.reduce((best, l, i) => (Math.abs(Math.log(l.voxelSize / side)) < Math.abs(Math.log(own[best].voxelSize / side)) - 1e-6 ? i : best), 0);
      const there = imagePlacement(ctx, image, own[at]);
      if (there === undefined || there.dims.some((d, i) => d !== placed.dims[i])) throw new Error(`${layer} and ${image} are not in the same three dimensions`);
      of = { store: layerStore(ctx, image)!, level: at, affine: Array.from(multiply(there.globalToVoxel, placed.voxelToGlobal)) };
    }
    if (signal.aborted) throw new DOMException("cancelled", "AbortError");
    const answer = await this.rpc.request<{ ids: BigUint64Array; columns: [string, Float64Array][]; unread: number }>(
      { type: "measure", labels: { store: layerStore(ctx, layer)!, level }, image: of, voxel, thickness: ask.thickness },
      { progress: (m: { done: number; total: number }) => progress(m.done, m.total), signal },
    );
    const back = invertOr(levels[0].voxelToRas);
    const toFinest = level === 0 || back === undefined ? undefined : multiply(back, levels[level].voxelToRas);
    return { table: measuredTable(`${layer} measured`, answer.ids, answer.columns, toFinest), level, ...(of ? { imageLevel: of.level } : {}), unread: answer.unread };
  }

  dispose(): void {
    this.rpc.dispose();
  }
}
