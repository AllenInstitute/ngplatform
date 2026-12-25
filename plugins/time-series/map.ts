/**
 * The map: how strongly every voxel's curve follows a chosen one, as an
 * image layer over the image it is made from.  The worker holds every
 * voxel's curve at one level (./reader.ts, `curves`), so each new choice (a
 * crosshair moved) is a new map in a fraction of a second; the map is served
 * by this page (`servePageStore`) as an OME-Zarr of one level on that
 * level's own grid, and read again by Neuroglancer when it changes.
 *
 * A page's store ends with the page: a map layer opened from a link, or
 * after a reload, is found by its address (`MAP_PATH`) and pointed at the
 * map made again here.
 */
import type { Json, LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { type PageServer, servePageStore } from "@ngplatform/sdk/page_store";
import { jsonBytes, type VirtualStore } from "@ngplatform/sdk/virtual";
import { asJob } from "@ngplatform/sdk/work";
import type { SeriesClient } from "./client.js";
import type { LevelCurves } from "./correlate.js";
import type { SeriesInfo } from "./reader.js";
import { inputsOf } from "./series.js";
import { LayerMap } from "./space.js";

/** The part of a map's address that tells it from other stores a page makes. */
const MAP_PATH = "correlation/";
const MAP_SOURCE = /\/virtual\/page\/[^/]+\/correlation\//;

/** Whether a layer's source is a map (this page's or another visit's). */
export const isMapSource = (source: string): boolean => MAP_SOURCE.test(source);

/** Voxels a side of the map's chunks. */
const CHUNK = 64;

/** The cut-off |r| a new map is shown from. */
export const CUTOFF = 0.5;

/** The colours of r at 0 and at 1 (between them, mixed), for r above 0 and below it. */
const WARM = [[0.6, 0.06, 0.04], [1, 0.9, 0.25]];
const COOL = [[0.05, 0.16, 0.62], [0.35, 0.95, 1]];

/** Its bounding box, as the platform draws a layer's; given with the layer, as one drawn once it has loaded would be an undo step more. */
const OUTLINE = "#666666";

const vec = (c: number[]) => `vec3(${c.map((x) => x.toFixed(2)).join(", ")})`;

/** Flat voxels are stored as 0, which the cut-off (never 0) hides. */
export const MAP_SHADER = `#uicontrol float cutoff slider(min=0.05, max=0.95, default=${CUTOFF})
#uicontrol bool negative checkbox(default=true)
void main() {
  float r = float(getDataValue());
  float a = min(abs(r), 1.0);
  if (a < cutoff || (r < 0.0 && !negative)) { emitTransparent(); return; }
  emitRGB(r > 0.0 ? mix(${vec(WARM[0])}, ${vec(WARM[1])}, a) : mix(${vec(COOL[0])}, ${vec(COOL[1])}, a));
}
`;

/** The colour the map gives a value of r, for its colour bar. */
export function mapColour(r: number): string {
  const [from, to] = r >= 0 ? WARM : COOL;
  const a = Math.min(1, Math.abs(r));
  return `rgb(${from.map((x, k) => Math.round(255 * (x + a * (to[k] - x)))).join(" ")})`;
}

/** A map's place: its array's shape, its axes as OME-Zarr names them, and the layer transform that puts it over the image. */
export interface MapGrid {
  shape: number[];
  axes: { name: string; type: "space"; unit?: string }[];
  /** A voxel's size, and where the first one's centre is, in the image's own coordinates (metres where it has them). */
  scale: number[];
  translation: number[];
  transform: Json;
}

/**
 * The grid of an image's level without its time, placed by the image
 * layer's transform (so a layer that was moved has its map where it shows).
 * An error when space cannot be told from the other dimensions.
 */
export function mapGrid(info: SeriesInfo, level: number, t: LayerTransform): MapGrid {
  const { spatial, axes } = info;
  const { shape, factor, offset } = info.levels[level];
  const map = new LayerMap(t, { names: [], scales: [], units: [] });
  const inputs = inputsOf(map, info);
  const columns = spatial.map((a) => inputs[a]);
  const n = t.rank;
  const at = (r: number, c: number) => t.matrix[(n + 1) * c + r];
  const rows = Array.from({ length: n }, (_, r) => r).filter((r) => columns.some((c) => c !== -1 && Math.abs(at(r, c)) > 1e-12));
  if (columns.includes(-1) || rows.length !== columns.length) throw new Error("the image's layer does not show each of its dimensions of space along one of the views'");
  const unit = (u: string) => (u === "m" ? { unit: "meter" } : {});
  return {
    shape: spatial.map((a) => shape[a]),
    axes: spatial.map((a, k) => ({ name: axes[a], type: "space" as const, ...unit(t.input.units[columns[k]]) })),
    scale: spatial.map((a, k) => t.input.scales[columns[k]] * factor[a]),
    // Voxel 0 of a coarser level is centred between voxels of the finest: `offset`, in the finest's.
    translation: spatial.map((a, k) => t.input.scales[columns[k]] * (map.centreOf(columns[k], 0) + offset[a])),
    // In the image's own coordinates, so the image's own transform, without its time.
    transform: {
      matrix: rows.map((r) => [...columns.map((c) => at(r, c)), at(r, n)]),
      outputDimensions: Object.fromEntries(rows.map((r) => [t.output.names[r], [t.output.scales[r], t.output.units[r]]])),
    } as unknown as Json,
  };
}

/** The maps this page serves, each at `correlation/<name>/`. */
export class MapStore implements VirtualStore {
  private readonly maps = new Map<string, { shape: number[]; files: Map<string, Uint8Array>; values: Float32Array }>();

  set(name: string, title: string, grid: MapGrid, values: Float32Array): void {
    const known = this.maps.get(name);
    if (known !== undefined) {
      known.values = values;
      return;
    }
    const placed = [
      { type: "scale", scale: grid.scale },
      { type: "translation", translation: grid.translation },
    ];
    const files = new Map([
      [
        "zarr.json",
        jsonBytes({
          zarr_format: 3,
          node_type: "group",
          attributes: { ome: { version: "0.5", multiscales: [{ name: title, axes: grid.axes, datasets: [{ path: "0", coordinateTransformations: placed }] }] } },
        }),
      ],
      [
        "0/zarr.json",
        jsonBytes({
          zarr_format: 3,
          node_type: "array",
          shape: grid.shape,
          data_type: "float32",
          chunk_grid: { name: "regular", configuration: { chunk_shape: grid.shape.map(() => CHUNK) } },
          chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
          fill_value: 0,
          codecs: [{ name: "bytes", configuration: { endian: "little" } }],
          dimension_names: grid.axes.map((a) => a.name),
          attributes: {},
        }),
      ],
    ]);
    this.maps.set(name, { shape: grid.shape, files, values });
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const m = /^correlation\/([^/]+)\/(.+)$/.exec(key);
    const map = m === null ? undefined : this.maps.get(m[1]);
    if (m === null || map === undefined) return undefined;
    const file = map.files.get(m[2]);
    if (file !== undefined) return file;
    const c = /^0\/c\/([\d/]+)$/.exec(m[2])?.[1].split("/").map(Number);
    const { shape, values } = map;
    if (c === undefined || c.length !== shape.length || c.some((i, k) => i * CHUNK >= shape[k])) return undefined;
    const last = shape.length - 1;
    const out = new Float32Array(CHUNK ** shape.length);
    const size = shape.map((s, k) => Math.min(CHUNK, s - c[k] * CHUNK));
    // Row by row along the last axis.
    const rows = size.slice(0, last).reduce((n, s) => n * s, 1);
    for (let row = 0; row < rows; ++row) {
      let from = 0;
      let to = 0;
      for (let k = last - 1, rest = row, a = shape[last], b = CHUNK; k >= 0; --k) {
        const i = rest % size[k];
        rest = Math.floor(rest / size[k]);
        from += (c[k] * CHUNK + i) * a;
        to += i * b;
        a *= shape[k];
        b *= CHUNK;
      }
      from += c[last] * CHUNK;
      out.set(values.subarray(from, from + size[last]), to);
    }
    return new Uint8Array(out.buffer);
  }
}

/** A map asked for: of which curves, and what they are compared with. */
export interface MapWanted {
  /** The image: its layer, its address and what is known of it. */
  layer: string;
  url: string;
  info: SeriesInfo;
  level: number;
  /** The index along each axis that is neither space nor time (0 for the others). */
  at: number[];
  /** A straight-line drift is taken off every curve. */
  line: boolean;
  /** The layer's transform (a layer moved since has its map moved). */
  place: string;
  /** What every voxel is compared with: a curve, or the curve of a voxel of the level itself (its index in the level's volume). */
  reference: Float32Array | number;
  /** The reference in words. */
  label: string;
}

/** The map shown: what it was made from, and what came out. */
export interface MapMade {
  wanted: MapWanted;
  counts: Omit<LevelCurves, "parts">;
  /** The voxel (of the finest level, along every image axis) whose curve follows the reference most, and its r. */
  strongest?: { voxel: number[]; r: number };
}

/** The curves a map needs in the worker. */
const curvesKey = (w: MapWanted) => JSON.stringify([w.url, w.level, w.at, w.line]);

export type MapSourceClient = Pick<SeriesClient, "curves" | "correlate" | "forget">;

/** Makes the map asked for last, and keeps its layer showing it. */
export class CurveMap {
  made: MapMade | undefined;
  /** How much of the image is read, 0 to 1, while it is. */
  reading: number | undefined;
  error: string | undefined;
  private wanted: MapWanted | undefined;
  private busy = false;
  private held: { key: string; counts: Omit<LevelCurves, "parts"> } | undefined;
  private controller: AbortController | undefined;
  private readonly store = new MapStore();
  private server: PageServer | undefined;
  /** Each grid's name in the store. */
  private readonly names = new Map<string, string>();
  /** Where the map layers were last placed. */
  private placed = "";

  constructor(
    private readonly ctx: PlatformContext,
    private readonly client: MapSourceClient,
    private readonly changed: () => void,
    /** Called just before the map's layer is added, to make the undo step the layer is part of. */
    private readonly adding: () => void,
    /** The reading was stopped from outside the panel (Activity's Stop). */
    private readonly halted: () => void,
    private readonly serve: (store: VirtualStore) => PageServer = servePageStore,
  ) {}

  /** The map layers of the scene. */
  layers(): string[] {
    return this.ctx.viewer
      .layers()
      .filter((l) => l.sources?.some(isMapSource))
      .map((l) => l.name);
  }

  /** Whether the map layers read a store of this page (not one of a visit before). */
  live(): boolean {
    const url = this.server?.url;
    return url !== undefined && this.ctx.viewer.layers().every((l) => !l.sources?.some(isMapSource) || l.sources.some((s) => s.includes(url)));
  }

  /** Makes this map, in place of any being made. */
  async make(wanted: MapWanted): Promise<void> {
    const same = this.wanted;
    if (same?.reference === wanted.reference && same.layer === wanted.layer && same.place === wanted.place && curvesKey(same) === curvesKey(wanted)) return;
    this.wanted = wanted;
    this.error = undefined;
    if (this.busy) {
      // The curves being read are not the ones needed now.
      if (same !== undefined && curvesKey(same) !== curvesKey(wanted)) this.controller?.abort();
      return;
    }
    this.busy = true;
    let done: MapWanted | undefined;
    while (this.wanted !== undefined && this.wanted !== done) {
      const w: MapWanted = this.wanted;
      try {
        const counts = await this.curves(w);
        if (this.wanted === undefined || curvesKey(this.wanted) !== curvesKey(w)) continue;
        const { r, strongest } = await this.client.correlate(w.reference);
        if (this.wanted === undefined) break;
        this.show(w, counts, r, strongest);
      } catch (e) {
        // Stopped, or a newer one is wanted.
        if (this.wanted !== w) continue;
        if (this.controller?.signal.aborted) {
          // Stopped in Activity.
          this.halted();
          break;
        }
        this.error = (e as Error).message;
      }
      done = w;
      this.changed();
    }
    this.busy = false;
    this.changed();
  }

  private async curves(w: MapWanted): Promise<Omit<LevelCurves, "parts">> {
    const key = curvesKey(w);
    if (this.held?.key === key) return this.held.counts;
    this.held = undefined;
    const controller = (this.controller = new AbortController());
    this.reading = 0;
    this.changed();
    try {
      const counts = await asJob(this.ctx, `Correlation map of ${w.layer}`, controller, (tell) =>
        this.client.curves(w.url, { level: w.level, at: w.at, line: w.line }, {
          signal: controller.signal,
          progress: (done, total) => {
            tell(done, total);
            this.reading = done / total;
            this.changed();
          },
        }),
      );
      this.held = { key, counts };
      return counts;
    } finally {
      this.reading = undefined;
    }
  }

  private show(w: MapWanted, counts: Omit<LevelCurves, "parts">, r: Float32Array, strongest: number): void {
    const t = this.ctx.viewer.layerTransform(w.layer);
    if (t === undefined) throw new Error(`${w.layer} is not loaded`);
    const grid = mapGrid(w.info, w.level, t);
    const gridKey = JSON.stringify([w.url, w.level]);
    const name = this.names.get(gridKey) ?? String(this.names.size + 1);
    this.names.set(gridKey, name);
    this.store.set(name, `${w.layer}: r`, grid, r);
    this.server ??= this.serve(this.store);
    const url = `${this.server.url}${MAP_PATH}${name}/`;
    this.made = { wanted: w, counts, ...(strongest === -1 ? {} : { strongest: { voxel: this.fineVoxel(w, strongest), r: r[strongest] } }) };
    const source = { url: `zarr3://${url}`, transform: grid.transform };
    const layers = this.layers();
    const moved = this.placed !== w.place;
    this.placed = w.place;
    if (layers.length === 0) {
      this.add(w, source as unknown as Json);
      return;
    }
    const here = this.ctx.viewer.layers().filter((l) => layers.includes(l.name));
    if (moved || !here.every((l) => l.sources.some((s) => s.includes(url)))) {
      // Another level's, one of a visit before, or the image was moved: the layer is kept as it looks, and reads this one.
      this.ctx.viewer.patchState(
        (ng) => {
          for (const l of (ng.layers as Record<string, Json>[] | undefined) ?? []) if (layers.includes(String(l.name))) l.source = source as unknown as Json;
        },
        { quiet: true },
      );
    }
    this.ctx.viewer.reloadData(url);
  }

  /** The finest level's voxel nearest a level's voxel (an index in its volume). */
  private fineVoxel(w: MapWanted, index: number): number[] {
    const { spatial, shape: fine } = w.info;
    const { shape, factor, offset } = w.info.levels[w.level];
    const out = [...w.at];
    for (let k = spatial.length - 1, rest = index; k >= 0; --k) {
      const a = spatial[k];
      out[a] = Math.max(0, Math.min(fine[a] - 1, Math.round(offset[a] + factor[a] * (rest % shape[a]))));
      rest = Math.floor(rest / shape[a]);
    }
    return out;
  }

  /** The map's layer, over the image's; part of the undo step `adding` makes. */
  private add(w: MapWanted, source: Json): void {
    const dataset = this.ctx.viewer.layers().find((l) => l.name === w.layer)?.dataset;
    if (dataset === undefined) throw new Error(`${w.layer} is not in the scene`);
    // Adding a layer selects it: the image stays the one selected.
    const selected = this.ctx.workspace.selectedLayer();
    this.adding();
    this.ctx.workspace.addLayer(dataset, { type: "image", name: `${w.layer} correlation`, source, shader: MAP_SHADER, opacity: 0.9, annotationColor: OUTLINE }, { quiet: true });
    if (selected !== undefined) this.ctx.workspace.selectLayer(selected);
  }

  /** Lets the map last asked for be asked for again, after it failed. */
  again(): void {
    if (!this.busy) this.wanted = undefined;
    this.error = undefined;
  }

  /** Whether the image could not be read (rather than a curve there is nothing to compare with). */
  get unread(): boolean {
    return this.error !== undefined && this.held === undefined;
  }

  /** Stops making the map and lets go of the curves; its layer is the caller's to remove (its store stays, for undo). */
  stop(): void {
    this.wanted = undefined;
    this.made = undefined;
    this.error = undefined;
    this.controller?.abort();
    if (this.held !== undefined) this.client.forget();
    this.held = undefined;
  }

  dispose(): void {
    this.stop();
    this.server?.close();
  }
}
