/**
 * The scene's slabs: a layer for each direction of view an image's slab is
 * shown in, made and changed here.  A slab layer's source says all there is
 * to know of it (its image, axis, thickness and value), so nothing else is
 * kept.  Each is drawn only in the sections looked at along it: across them
 * it would be the image smeared.
 */
import type { ComputedPipeline, Disposer, LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { fileAxes, layerSourceUrl } from "@ngplatform/sdk/sources";
import { statePart } from "../annotations/scene.js";

export type How = "max" | "min" | "mean";
export const HOW: [How, string, string][] = [
  ["max", "Brightest", "brightest"],
  ["mean", "Mean", "mean"],
  ["min", "Darkest", "darkest"],
];
/** Pieces of a slab: thin along it, as only one section of a piece is seen. */
const ACROSS = 128;
const THROUGH = 16;

/** A direction of view: the displayed dimension looked along, and the image's axis nearest it. */
export interface View {
  /** "x–y" for the view along z. */
  title: string;
  /** Which of the three displayed dimensions it is along. */
  dimension: number;
  axis: "x" | "y" | "z";
  /** Millimetres from voxel to voxel along that axis, and how many there are. */
  voxel: number;
  count: number;
  /** Degrees between the view's direction and the axis. */
  tilt: number;
}

/** An image's axes as the views look along them; undefined when it is not a 3-D image with one channel and time. */
export function viewsOf(t: LayerTransform | undefined, shown: readonly string[]): View[] | undefined {
  if (t === undefined) return undefined;
  const { input, output, matrix, rank } = t;
  const extent = (i: number) => (input.bounds === undefined ? NaN : Math.round(input.bounds.upper[i] - input.bounds.lower[i]));
  // (By the file's names: those are what the slab is computed along.)
  const own = fileAxes(t);
  const axes = (["x", "y", "z"] as const).map((n) => own.indexOf(n));
  if (axes.includes(-1) || input.names.some((_, i) => !axes.includes(i) && extent(i) > 1)) return undefined;
  if (axes.some((i) => extent(i) <= 1)) return undefined;
  const rows = shown.map((n) => output.names.indexOf(n));
  if (shown.length !== 3 || rows.includes(-1)) return undefined;
  // Each of the image's axes as a direction in the displayed dimensions (the matrix keeps lengths as ratios).
  const directions = axes.map((c) => rows.map((r) => matrix[c * (rank + 1) + r]));
  const cosine = (a: number, r: number) => Math.abs(directions[a][r]) / Math.hypot(...directions[a]);
  return shown.map((_, r) => {
    const a = [0, 1, 2].reduce((best, k) => (cosine(k, r) > cosine(best, r) ? k : best));
    const i = axes[a];
    return {
      title: shown.filter((_n, k) => k !== r).join("–"),
      dimension: r,
      axis: (["x", "y", "z"] as const)[a],
      voxel: input.scales[i] * (input.units[i] === "m" ? 1000 : 1) * Math.hypot(...directions[a]),
      count: extent(i),
      tilt: (Math.acos(Math.min(1, cosine(a, r))) * 180) / Math.PI,
    };
  });
}

/** The odd number of voxels nearest a thickness, at least one and at most the image's. */
export function voxelsFor(mm: number, voxel: number, count: number): number {
  const odd = 2 * Math.round((mm / voxel - 1) / 2) + 1;
  return Math.max(1, Math.min(2 * count - 1, Number.isFinite(odd) ? odd : 1));
}

export interface SlabLayer {
  name: string;
  url: string;
  visible: boolean;
  source: string;
  slab: NonNullable<ComputedPipeline["slab"]>;
}

/** An address as a layer's source and a computed image's own both have it. */
const plain = (url: string) => url.replace(/\|.*$/, "").replace(/^(zarr[23]?|n5|ome-zarr):\/\//, "").replace(/\/+$/, "");

export class Slabs {
  layers: SlabLayer[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly offs: Disposer[];
  private readonly known = new Map<string, Promise<ComputedPipeline | undefined>>();
  /** Slab layers drawn only along their direction now, and the direction. */
  private readonly aimed = new Map<string, string>();
  private asked = 0;
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: PlatformContext) {
    this.offs = [ctx.viewer.onLayersChanged(() => void this.find())];
    void this.find();
  }

  onChange(callback: () => void): Disposer {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /** The three dimensions the views show. */
  shown(): string[] {
    const said = statePart<string[]>(this.ctx, "displayDimensions");
    return (Array.isArray(said) ? said : Object.keys(statePart<Record<string, unknown>>(this.ctx, "dimensions") ?? {})).slice(0, 3);
  }

  sourceOf(layer: string): string | undefined {
    return layerSourceUrl(this.ctx.viewer.layerSpec(layer));
  }

  /** Images a slab can be taken through; not the slabs themselves. */
  images(): string[] {
    const { viewer } = this.ctx;
    return viewer
      .layers()
      .filter((l) => l.type === "image" && !this.layers.some((s) => s.name === l.name) && this.sourceOf(l.name) !== undefined && viewsOf(viewer.layerTransform(l.name), this.shown()) !== undefined)
      .map((l) => l.name);
  }

  views(image: string): View[] {
    return viewsOf(this.ctx.viewer.layerTransform(image), this.shown()) ?? [];
  }

  /** The slabs of an image, by the image's axis. */
  of(image: string): Map<string, SlabLayer> {
    const source = this.sourceOf(image);
    return new Map(source === undefined ? [] : this.layers.filter((l) => plain(l.source) === plain(source)).map((l) => [l.slab.axis, l]));
  }

  private async find(): Promise<void> {
    const mine = ++this.asked;
    const { viewer, workspace } = this.ctx;
    const found = await Promise.all(
      viewer.layers().map(async ({ name, type, visible }): Promise<SlabLayer | undefined> => {
        const url = type === "image" ? this.sourceOf(name) : undefined;
        if (url === undefined || !url.includes("/virtual/ngp/")) return undefined;
        let asked = this.known.get(url);
        if (asked === undefined) this.known.set(url, (asked = workspace.computed.pipelineOf(url).catch(() => undefined)));
        while (this.known.size > 64) this.known.delete(this.known.keys().next().value!);
        const p = await asked;
        return p?.slab && { name, url, visible, source: p.source, slab: p.slab };
      }),
    );
    if (mine !== this.asked) return;
    this.layers = found.filter((l) => l !== undefined);
    this.aim();
    this.listeners.forEach((l) => l());
  }

  /** Each slab in the sections looked at along it, and in no others. */
  private aim(): void {
    const { viewer } = this.ctx;
    const now = new Map<string, string>();
    for (const l of this.layers) {
      const view = viewsOf(viewer.layerTransform(l.name), this.shown())?.find((v) => v.axis === l.slab.axis);
      if (view !== undefined) now.set(l.name, JSON.stringify([0, 1, 2].map((r) => (r === view.dimension ? 1 : 0))));
    }
    for (const name of this.aimed.keys()) if (!now.has(name)) viewer.showAlong?.(name, undefined);
    for (const [name, along] of now) if (this.aimed.get(name) !== along) viewer.showAlong?.(name, JSON.parse(along));
    this.aimed.clear();
    now.forEach((v, k) => this.aimed.set(k, v));
  }

  /** Shows an image's slab in these directions of view (their axes), `mm` thick, and in no others; one undo step. */
  set(image: string, axes: readonly string[], mm: number, how: How): Promise<void> {
    const work = this.work.then(() => this.put(image, axes, mm, how));
    this.work = work.catch(() => {});
    return work;
  }

  private async put(image: string, axes: readonly string[], mm: number, how: How): Promise<void> {
    await this.find();
    const { viewer, workspace } = this.ctx;
    const source = this.sourceOf(image);
    if (source === undefined) return;
    const there = this.of(image);
    const wanted = await Promise.all(
      this.views(image)
        .filter((v) => axes.includes(v.axis))
        .map(async (v) => {
          const slab = { axis: v.axis, voxels: voxelsFor(mm, v.voxel, v.count), how };
          const chunk = ["z", "y", "x"].map((a) => (a === v.axis ? THROUGH : ACROSS));
          return { slab, url: await workspace.computed.url({ source, slab, chunk }), title: `${image} (${HOW.find(([h]) => h === how)![2]} through ${v.axis})` };
        }),
    );
    const original = viewer.layerSpec(image) as Record<string, unknown> | undefined;
    const moved = viewer.layerTransform(image);
    const names: string[] = [];
    for (const w of wanted) {
      if (there.has(w.slab.axis)) continue;
      const id = workspace.addDataset({ source: w.url, name: w.title, kind: "image" });
      names.push(workspace.sceneDatasets().find((d) => d.id === id)?.layers.at(-1)?.name ?? w.title);
    }
    const gone = [...there].filter(([axis]) => !wanted.some((w) => w.slab.axis === axis)).map(([, l]) => l.name);
    const changed = wanted.filter((w) => there.has(w.slab.axis) && there.get(w.slab.axis)!.url !== w.url);
    if (gone.length + changed.length + names.length > 0)
      viewer.patchState(
        (ng) => {
          const state = ng as { layers?: Record<string, unknown>[]; selectedLayer?: { layer?: string } };
          const layers = (state.layers ?? []).filter((l) => !gone.includes(String(l.name)));
          const taken = (name: string) => layers.some((l) => l.name === name);
          for (const w of changed) {
            const spec = layers.find((l) => l.name === there.get(w.slab.axis)!.name);
            if (spec === undefined) continue;
            const { source: s } = spec;
            spec.source = s !== null && typeof s === "object" && !Array.isArray(s) ? { ...(s as object), url: w.url } : w.url;
            if (!taken(w.title)) {
              if (state.selectedLayer?.layer === spec.name) state.selectedLayer!.layer = w.title;
              spec.name = w.title;
            }
          }
          // New ones: right over their image, shown as it is.
          const fresh = layers.filter((l) => names.includes(String(l.name)));
          for (const spec of fresh) {
            layers.splice(layers.indexOf(spec), 1);
            for (const key of ["shader", "shaderControls", "blend"]) {
              delete spec[key];
              if (original?.[key] !== undefined) spec[key] = structuredClone(original[key]);
            }
            spec.opacity = 1;
            spec.annotationColor ??= "#666666";
          }
          const at = layers.findIndex((l) => l.name === image);
          layers.splice(at === -1 ? layers.length : at + 1, 0, ...fresh);
          state.layers = layers;
        },
        // A layer just added: the same step to undo.
        { quiet: names.length > 0 },
      );
    // An image moved in the scene (aligned to another): its slab with it, once that has loaded.
    if (moved !== undefined && names.length > 0 && moved.matrix.some((v, i) => Math.abs(v - moved.defaultMatrix[i]) > 1e-9)) await this.follow(names, moved);
    await this.find();
  }

  private async follow(names: string[], moved: LayerTransform): Promise<void> {
    const { viewer } = this.ctx;
    const until = performance.now() + 20_000;
    for (const name of names) {
      let t = viewer.layerTransform(name);
      while (t === undefined && performance.now() < until && viewer.layers().some((l) => l.name === name)) {
        await new Promise((done) => setTimeout(done, 100));
        t = viewer.layerTransform(name);
      }
      if (t === undefined || t.matrix.length !== moved.matrix.length || t.defaultMatrix.some((v, i) => Math.abs(v - moved.defaultMatrix[i]) > 1e-6 * Math.max(1, Math.abs(v)))) continue;
      viewer.setLayerTransform(name, moved.matrix.slice() as Float64Array, { quiet: true });
    }
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    for (const name of this.aimed.keys()) this.ctx.viewer.showAlong?.(name, undefined);
  }
}
