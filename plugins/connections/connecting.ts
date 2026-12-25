/** The main thread's side of Connections: which layers can be read, reading them in parts, and what is made of them. */
import type { PlatformContext } from "@ngplatform/sdk";
import type { Unread } from "@ngplatform/sdk/pieces";
import { incomplete } from "@ngplatform/sdk/pieces";
import { askUnit } from "@ngplatform/sdk/units";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import { type Placement, toVoxel, voxelVolume } from "../annotations/geometry.js";
import { imagePlacement } from "../annotations/scene.js";
import { layerStore, readableImages, Voxels } from "../annotations/voxels.js";
import { SeriesClient } from "../time-series/client.js";
import { isMapSource } from "../time-series/map.js";
import type { SeriesInfo } from "../time-series/reader.js";
import { inputsOf, timeAxis, voxelAt } from "../time-series/series.js";
import { LayerMap, placeOf } from "../time-series/space.js";
import { type Dimensions, RoiEngine } from "../track-filtering/roi_client.js";
import { lineValues } from "../track-filtering/bundles.js";
import { storeToVoxel } from "../track-filtering/tract_space.js";
import { levelFor, sample } from "../track-filtering/tracts.js";
import { trkSpace } from "../track-filtering/trk.js";
import { omeZarrUrl } from "../volume-view/sources.js";
import { type Between, over, perVolume } from "./assign.js";
import type { Cleaning } from "./correlate.js";
import type { Kept, Measures } from "./measures.js";
import { matchRows, type Matrix, type Network, type Region } from "./network.js";

/** Matrices of more regions than this are not made: the ways between them would take minutes. */
export const MOST_REGIONS = 2000;
/** The region image is read at its finest level of at most this many voxels. */
const MOST_VOXELS = 2 ** 27;
/** Points of streamlines read at once. */
const BATCH_POINTS = 4_000_000;
const BLOCK = 128;

export type Progress = (what: string, done: number, total: number) => void;

/** The sums a worker or (a test) this thread does: see ./connect_worker.ts. */
export interface Work {
  ask<T>(message: object, options?: { signal?: AbortSignal; transfer?: Transferable[] }): Promise<T>;
  dispose(): void;
}

function inWorker(): Work {
  const rpc = new WorkerRpc(() => new Worker(new URL("./connect_worker.ts", import.meta.url), { type: "module", name: "connections" }), {
    stopped: (why) => `The work stopped (${why}): try fewer regions, or a coarser level.`,
    restart: true,
  });
  return { ask: async <T>(message: object, options = {}) => (await rpc.request<{ answer: T }>(message, options)).answer, dispose: () => rpc.dispose() };
}

/** Which region each voxel is in, from the labels' values; `keep` says which labels are regions. */
export class RegionNumbers {
  readonly labels: bigint[] = [];
  private readonly known = new Map<number, number>([[0, 0]]);
  constructor(private readonly keep: (label: bigint) => boolean) {}

  of(value: number): number {
    let n = this.known.get(value);
    if (n !== undefined) return n;
    n = 0;
    if (value > 0) {
      const label = BigInt(Math.round(value));
      if (this.keep(label)) n = this.labels.push(label);
      if (n > MOST_REGIONS) throw new Error(`there are more than ${MOST_REGIONS.toLocaleString("en-GB")} regions: choose the ones to connect in the region layer, or use a map with fewer`);
    }
    this.known.set(value, n);
    return n;
  }
}

export interface SeriesAsk {
  regions: string;
  image: string;
  /** Seconds between time points. */
  step: number;
  line: boolean;
  slower: number;
  others?: { name: string; courses: Float64Array[]; columns: string[] };
  partial: boolean;
  shrink: boolean;
}

export interface TracksAsk {
  regions: string;
  tracks: string;
  /** How far from an end its region may be, in mm. */
  radius: number;
  /** An image whose mean along the streamlines is wanted too. */
  image?: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

export class Connecting {
  private readonly voxels = new Voxels();
  private series: SeriesClient | undefined;
  private engine: { url: string; engine: RoiEngine } | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly work: Work = inWorker(),
  ) {}

  dispose(): void {
    this.voxels.dispose();
    this.series?.dispose();
    this.engine?.engine.dispose();
    this.work.dispose();
  }

  // ------------------------------------------------------------- layers

  /** Label images. */
  regionLayers(): string[] {
    return readableImages(this.ctx, ["segmentation"]);
  }

  private tracksUrl(layer: string): string | undefined {
    const source = this.ctx.viewer.layers().find((l) => l.name === layer)?.sources?.[0];
    return source === undefined ? undefined : storeUrlOfSource(source);
  }

  /** Zarr Vectors layers (whether of streamlines is known once one is opened). */
  trackLayers(): string[] {
    return this.ctx.viewer.layers().filter((l) => this.tracksUrl(l.name) !== undefined).map((l) => l.name);
  }

  images(): string[] {
    return readableImages(this.ctx);
  }

  /** Images with a time axis. */
  seriesLayers(): string[] {
    const { viewer } = this.ctx;
    return viewer
      .layers()
      .filter((l) => l.type === "image" && !l.sources?.some(isMapSource) && omeZarrUrl(l.sources?.[0]) !== undefined)
      .map((l) => l.name)
      .filter((name) => {
        const t = viewer.layerTransform(name);
        return t?.input.names.some((n, i) => t.input.units[i] === "s" || n.replace(/['^]$/, "") === "t") ?? false;
      });
  }

  /** The layer's regions' names: its own, else those of the lookup table it has. */
  private async names(layer: string): Promise<(label: bigint) => string> {
    const { viewer } = this.ctx;
    const names = new Map<bigint, string>();
    const table = viewer.lookupTables.of(layer);
    if (table !== undefined) {
      const { entries } = await viewer.lookupTables.load(table).catch(() => ({ entries: [] }));
      for (const e of entries) names.set(e.value, e.name);
    }
    const p = viewer.segmentProperties(layer);
    const text = p?.text?.find((t) => /^(label|name)$/i.test(t.id)) ?? p?.text?.[0];
    if (p !== undefined && text !== undefined) p.ids.forEach((id, i) => text.values[i] && names.set(id, text.values[i]));
    return (label) => names.get(label) ?? "";
  }

  private numbers(layer: string): RegionNumbers {
    const shown = this.ctx.viewer.visibleSegments(layer);
    return new RegionNumbers((label) => shown === undefined || shown.all || shown.has(label));
  }

  // ------------------------------------------------------------- regions

  /** A layer's regions, in their labels' order: the label image as their numbers, their voxels and their middles. */
  private async readRegions(layer: string, progress: Progress, signal: AbortSignal, unread: Unread) {
    const { ctx, voxels } = this;
    const store = layerStore(ctx, layer);
    if (store === undefined) throw new Error(`${layer} cannot be read`);
    const levels = await voxels.levels(store);
    const level = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= MOST_VOXELS);
    if (level < 0) throw new Error(`${layer} is too large to read here, even at its coarsest level`);
    const { size } = levels[level];
    const placed = imagePlacement(ctx, layer, levels[level]);
    if (placed === undefined) throw new Error(`${layer} is not placed in three dimensions here`);
    const numbers = this.numbers(layer);
    const data = new Uint16Array(size[0] * size[1] * size[2]);
    const sums: number[][] = [[0, 0, 0, 0]];
    const across = size.map((n) => Math.ceil(n / BLOCK));
    const total = across[0] * across[1] * across[2];
    const blocks = Array.from({ length: total }, (_, i) => [i % across[0], Math.floor(i / across[0]) % across[1], Math.floor(i / across[0] / across[1])]);
    let done = 0;
    const run = async () => {
      for (let b = blocks.shift(); b !== undefined; b = blocks.shift()) {
        const lo = b.map((i) => i * BLOCK);
        const n = lo.map((v, k) => Math.min(BLOCK, size[k] - v));
        const values = await voxels.labels(store, level, lo, n, undefined, signal, unread);
        for (let z = 0, i = 0; z < n[2]; ++z) {
          for (let y = 0; y < n[1]; ++y) {
            let at = lo[0] + size[0] * (lo[1] + y + size[1] * (lo[2] + z));
            for (let x = 0; x < n[0]; ++x, ++i, ++at) {
              const value = values[i];
              if (value === 0) continue;
              const r = numbers.of(value);
              if (r === 0) continue;
              data[at] = r;
              const s = (sums[r] ??= [0, 0, 0, 0]);
              s[0] += 1;
              s[1] += lo[0] + x;
              s[2] += lo[1] + y;
              s[3] += lo[2] + z;
            }
          }
        }
        progress("Reading the regions", ++done, total);
      }
    };
    await Promise.all([run(), run(), run()]);
    signal.throwIfAborted();
    if (numbers.labels.length === 0) throw new Error(`${layer} shows no regions`);
    // In the order of their labels, whichever was met first.
    const order = numbers.labels.map((_, i) => i).sort((a, b) => (numbers.labels[a] < numbers.labels[b] ? -1 : 1));
    const place = new Uint16Array(order.length + 1);
    order.forEach((from, to) => (place[from + 1] = to + 1));
    for (let i = 0; i < data.length; ++i) if (data[i] !== 0) data[i] = place[data[i]];
    const name = await this.names(layer);
    const cubic = voxelVolume(placed.voxelToMm);
    return {
      data,
      size,
      level,
      placed,
      regions: order.map((i): Region => ({ label: numbers.labels[i], name: name(numbers.labels[i]) })),
      volumes: Float64Array.from(order, (i) => sums[i + 1][0] * cubic),
      centres: Float64Array.from(order.flatMap((i) => sums[i + 1].slice(1).map((s) => s / sums[i + 1][0]))),
    };
  }

  // ------------------------------------------------------------- from streamlines

  private opened(layer: string): RoiEngine {
    const url = this.tracksUrl(layer);
    if (url === undefined) throw new Error(`${layer} has no streamlines`);
    if (this.engine?.url === url) return this.engine.engine;
    this.engine?.engine.dispose();
    this.engine = { url, engine: new RoiEngine(url) };
    return this.engine.engine;
  }

  async fromTracks(ask: TracksAsk, progress: Progress, signal: AbortSignal): Promise<Network> {
    const { ctx, work } = this;
    const layers = [ask.regions, ask.tracks, ...(ask.image === undefined ? [] : [ask.image])];
    const unit = askUnit(ctx.viewer, layers);
    if (unit) await unit;
    if (ctx.viewer.hasUnit?.(layers) === false) throw new Error("lengths are not known: say the images' unit first");
    const url = this.tracksUrl(ask.tracks)!;
    const engine = this.opened(ask.tracks);
    const info = await engine.ready;
    if (!/^(streamline|polyline|line)s?$/.test(info.geometry)) throw new Error(`${ask.tracks} has no streamlines`);
    // A tractogram on this computer reads whole streamlines from its file.
    const local = (await ctx.workspace.local.send(url, { capabilities: true }).catch(() => undefined)) as { curves?: boolean } | undefined;
    if (local?.curves) engine.direct = (ids, level) => ctx.workspace.local.send(url, { curves: { level, ids } }) as ReturnType<NonNullable<RoiEngine["direct"]>>;
    const all = ctx.viewer.segmentProperties(ask.tracks)?.ids;
    if (all === undefined) throw new Error(`${ask.tracks} does not list its streamlines`);
    const shown = ctx.viewer.visibleSegments(ask.tracks);
    const ids = shown === undefined || shown.all ? all : all.filter((id) => shown.has(id));
    if (ids.length === 0) throw new Error(`${ask.tracks} shows no streamlines`);

    const unread = { count: 0 };
    const r = await this.readRegions(ask.regions, progress, signal, unread);
    const n = r.regions.length;
    const dims = ctx.viewer.getState().dimensions as Dimensions;
    const toRegions = storeToVoxel(ctx, ask.regions, levelMatrix(await this.voxels.levels(layerStore(ctx, ask.regions)!), r.level), dims, info);
    await work.ask({ type: "regions", volume: { regions: r.data, size: r.size, voxelToMm: Array.from(r.placed.voxelToMm) }, count: n }, { transfer: [r.data.buffer] });
    await work.ask({ type: "between", radius: ask.radius });
    let image: { store: string; level: number; size: number[]; m: number[] } | undefined;
    if (ask.image !== undefined) {
      const store = layerStore(ctx, ask.image);
      if (store === undefined) throw new Error(`${ask.image} cannot be read`);
      const levels = await this.voxels.levels(store);
      const level = levelFor(levels);
      image = { store, level, size: levels[level].size, m: storeToVoxel(ctx, ask.image, levels[level].voxelToRas, dims, info) };
    }
    const { scale } = trkSpace(info);
    const each = Math.max(1, Math.floor(BATCH_POINTS / Math.max(1, (info.levels[0].vertexCount ?? 0) / all.length)));
    for (let from = 0; from < ids.length; from += each) {
      signal.throwIfAborted();
      const part = ids.slice(from, from + each);
      const { offsets, positions } = await engine.curves(part, 0, (done, total) => progress("Reading the streamlines", from + (part.length * done) / Math.max(1, total), ids.length), signal);
      let values: Float64Array | undefined;
      if (image !== undefined) {
        const at = await sample(this.voxels, positions, image.store, image.level, image.size, image.m, () => progress(`Reading ${ask.image}`, from, ids.length), signal, unread);
        // Each point weighs as much as the line about it is long, as in tcksample.
        values = lineValues({ offsets, positions: positions.map((v, i) => v * scale[i % 3]) }, at).mean;
      }
      // Copies: a file's own streamlines may share one buffer.
      const sent = { offsets: offsets.slice(), positions: positions.slice() };
      await work.ask({ type: "add", ...sent, toVoxel: toRegions, toMm: scale, values }, { signal, transfer: [sent.offsets.buffer, sent.positions.buffer] });
      progress("Reading the streamlines", Math.min(ids.length, from + each), ids.length);
    }
    const b = await work.ask<Between>({ type: "counted" });
    if (b.unassigned === b.streamlines) throw new Error(`no streamline has both ends within ${ask.radius} mm of a region: check that the two layers lie over one another`);
    const matrices: Matrix[] = [
      { id: "count", label: "Streamlines", values: b.count },
      { id: "volume", label: "Streamlines for each cm³ of the two regions", values: perVolume(b.count, r.volumes) },
      { id: "inverse", label: "Streamlines over their length", unit: "1/mm", values: b.inverse },
      { id: "length", label: "Mean length", unit: "mm", values: over(b.length, b.count) },
      ...(ask.image === undefined ? [] : [{ id: "image", label: `Mean ${ask.image}`, values: over(b.value, b.valued) }]),
    ];
    const missing = b.streamlines - ids.length;
    return {
      title: `${ask.tracks} between ${ask.regions}`,
      regions: r.regions,
      matrices,
      place: { layer: ask.regions, level: r.level, centres: r.centres },
      notes: [
        `${plural(b.streamlines - b.unassigned, "streamline")} of ${plural(b.streamlines, "streamline").replace(/ .*/, "")} join two regions, or a region with itself; ${b.unassigned.toLocaleString("en-GB")} have an end more than ${ask.radius} mm from any.`,
        ...(missing < 0 ? [`${plural(-missing, "streamline")} could not be read.`] : []),
        ...note(unread),
      ],
      made: { made: "connections from streamlines", regions: ask.regions, streamlines: ask.tracks, shown: ids.length === all.length ? "all" : ids.length, assignment_radius_mm: ask.radius, region_level: r.level, unassigned: b.unassigned, ...(ask.image === undefined ? {} : { image: ask.image }), unread_pieces: unread.count },
      images: layers.map((layer) => ({ layer, ...(layer === ask.regions ? { level: r.level } : {}) })),
    };
  }

  // ------------------------------------------------------------- from time courses

  private async seriesOf(image: string): Promise<{ client: SeriesClient; info: SeriesInfo; map: LayerMap; position: number[]; step: number | undefined }> {
    const { viewer } = this.ctx;
    const url = omeZarrUrl(viewer.layers().find((l) => l.name === image)?.sources?.[0]);
    const t = viewer.layerTransform(image);
    if (url === undefined || t === undefined) throw new Error(`${image} cannot be read`);
    const client = (this.series ??= new SeriesClient());
    const info = await client.open(url);
    const place = placeOf(viewer.getState(), viewer.localPosition(image));
    const map = new LayerMap(t, place.space);
    const axis = timeAxis(map, info, place.position);
    const step = typeof axis === "string" || axis.unit.label === "" || !(axis.step > 0) ? undefined : axis.step * axis.unit.seconds;
    return { client, info, map, position: place.position, step };
  }

  /** Seconds between an image's time points, as it says; undefined when it does not. */
  async stepOf(image: string): Promise<number | undefined> {
    return (await this.seriesOf(image)).step;
  }

  async fromSeries(ask: SeriesAsk, progress: Progress, signal: AbortSignal): Promise<Network> {
    const { ctx, voxels } = this;
    const { client, info, map, position } = await this.seriesOf(ask.image);
    const points = info.shape[info.timeAxis];
    if (ask.others?.courses.some((c) => c.length !== points)) throw new Error(`${ask.others.name} has ${ask.others.courses[0].length} rows, and ${ask.image} ${points} time points`);
    const store = layerStore(ctx, ask.regions);
    if (store === undefined) throw new Error(`${ask.regions} cannot be read`);
    const { spatial, shape } = info;
    if (spatial.length !== 3) throw new Error(`${ask.image} has not three dimensions of space`);
    const inputs = inputsOf(map, info);
    if (spatial.some((a) => inputs[a] === -1)) throw new Error(`${ask.image}'s layer does not show each of its dimensions of space`);
    // The image's grid, x fastest: its last axis in space first.
    const axes = [...spatial].reverse();
    const size = axes.map((a) => shape[a]);
    if (size[0] * size[1] * size[2] > MOST_VOXELS) throw new Error(`${ask.image} has too many voxels to read every one of them here`);
    const levels = await voxels.levels(store);
    const level = Math.max(0, levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= MOST_VOXELS));
    const placed = imagePlacement(ctx, ask.regions, levels[level]);
    if (placed === undefined) throw new Error(`${ask.regions} is not placed in three dimensions here`);
    const base = map.toInput(position);
    if (base === undefined) throw new Error(`${ask.image}'s transform cannot be inverted`);
    /** The region image's voxel at a voxel of the time series' image, and where that is. */
    const global = (at: number[]) => {
      const source = [...base];
      axes.forEach((a, k) => (source[inputs[a]] = map.centreOf(inputs[a], at[k])));
      return map.toGlobal(source, position);
    };
    const there = (at: number[]) => toVoxel(placed, global(at));
    const zero = there([0, 0, 0]);
    const affine = new Float64Array(16);
    affine[15] = 1;
    [0, 1, 2].forEach((k) => there([0, 1, 2].map((j) => (j === k ? 1 : 0))).forEach((v, r) => (affine[4 * r + k] = v - zero[r])));
    zero.forEach((v, r) => (affine[4 * r + 3] = v));

    const unread = { count: 0 };
    const numbers = this.numbers(ask.regions);
    const parcel = new Uint16Array(size[0] * size[1] * size[2]);
    const sums: number[][] = [];
    for (let z = 0; z < size[2]; z += 16) {
      const depth = Math.min(16, size[2] - z);
      const values = await voxels.labels(store, level, [0, 0, z], [size[0], size[1], depth], affine, signal, unread);
      for (let i = 0, at = z * size[0] * size[1]; i < values.length; ++i, ++at) {
        const r = numbers.of(values[i]);
        if (r === 0) continue;
        parcel[at] = r;
        const s = (sums[r - 1] ??= [0, 0, 0, 0]);
        s[0] += 1;
        s[1] += at % size[0];
        s[2] += Math.floor(at / size[0]) % size[1];
        s[3] += Math.floor(at / size[0] / size[1]);
      }
      progress("Reading the regions", z + depth, size[2]);
    }
    const count = numbers.labels.length;
    if (count < 2) throw new Error(count === 0 ? `no region of ${ask.regions} is in ${ask.image}: check that the two layers lie over one another` : "there is only one region");
    const order = numbers.labels.map((_, i) => i).sort((a, b) => (numbers.labels[a] < numbers.labels[b] ? -1 : 1));
    const to = new Uint16Array(count + 1);
    order.forEach((from, k) => (to[from + 1] = k + 1));
    for (let i = 0; i < parcel.length; ++i) parcel[i] = to[parcel[i]];
    const at = voxelAt(map, info, position) ?? info.shape.map(() => 0);
    const courses = await client.parcels(omeZarrUrl(ctx.viewer.layers().find((l) => l.name === ask.image)?.sources?.[0])!, { parcel, count, at }, { signal, unread, progress: (done, total) => progress(`Reading ${ask.image}`, done, total) });
    const cleaning: Cleaning = { line: ask.line, slower: ask.slower, step: ask.step, others: ask.others?.courses };
    progress("Comparing the time courses", 1, 1);
    const r = await this.work.ask<{ matrix: Float64Array; shrunk: number; left: number }>({ type: "alike", courses, points, cleaning, partial: ask.partial, shrink: ask.shrink }, { signal, transfer: [courses.buffer] });
    const name = await this.names(ask.regions);
    const flat = order.filter((_, i) => Number.isNaN(r.matrix[i * (count + 1)])).length;
    const what = ask.partial ? "Partial correlation" : "Correlation";
    return {
      title: `${ask.image} between ${ask.regions}`,
      regions: order.map((i) => ({ label: numbers.labels[i], name: name(numbers.labels[i]) })),
      matrices: [
        { id: "r", label: what, values: r.matrix, signed: true },
        { id: "z", label: `${what}, Fisher's z`, values: r.matrix.map((v, i) => (i % (count + 1) === 0 ? 0 : Math.atanh(v))), signed: true },
      ],
      // The middles were summed on the time series' grid: into the region layer's voxels.
      place: { layer: ask.regions, level, centres: Float64Array.from(order.flatMap((i) => there(sums[i].slice(1).map((s) => s / sums[i][0])))) },
      notes: [
        `${points} time points, ${ask.step} s apart; ${r.left} left free once the rest is taken off.${ask.shrink ? ` Shrunk by ${(100 * r.shrunk).toFixed(1)} %.` : ""}`,
        ...(flat > 0 ? [`${plural(flat, "region")} without a time course that changes: left out.`] : []),
        ...note(unread),
      ],
      made: { made: "connections from time courses", regions: ask.regions, time_series: ask.image, measure: what.toLowerCase(), shrunk: ask.shrink ? r.shrunk : "no", seconds_between_time_points: ask.step, line_taken_off: ask.line, drifts_slower_than_s: ask.slower || "kept", ...(ask.others === undefined ? {} : { courses_taken_off: ask.others.columns, from_file: ask.others.name }), time_points: points, unread_pieces: unread.count },
      images: [{ layer: ask.regions, level }, { layer: ask.image }],
    };
  }

  // ------------------------------------------------------------- from a file

  /** A file's matrix, its rows found among a layer's regions, if one is given. */
  async fromFile(name: string, file: { values: Float64Array; names?: string[] }, layer: string | undefined, progress: Progress, signal: AbortSignal): Promise<Network> {
    const n = Math.sqrt(file.values.length);
    if (n > MOST_REGIONS) throw new Error(`it has ${n.toLocaleString("en-GB")} regions, and at most ${MOST_REGIONS.toLocaleString("en-GB")} can be shown`);
    const signed = file.values.some((v) => v < 0);
    const network: Network = {
      title: name,
      regions: Array.from({ length: n }, (_, i) => ({ name: file.names?.[i] ?? String(i + 1) })),
      matrices: [{ id: "file", label: name.replace(/\.\w+$/, ""), values: file.values, signed }],
      notes: [],
      made: { made: "connections from a file", file: name, regions: layer },
      images: layer === undefined ? [] : [{ layer }],
    };
    if (layer === undefined) return network;
    const unread = { count: 0 };
    const r = await this.readRegions(layer, progress, signal, unread);
    const at = matchRows(n, file.names, r.regions);
    const found = at.filter((i) => i >= 0).length;
    if (found === 0) return { ...network, notes: [`None of its rows is a region of ${layer}: neither their names nor their number match.`] };
    network.place = { layer, level: r.level, centres: Float64Array.from(Array.from(at).flatMap((i) => (i < 0 ? [NaN, NaN, NaN] : Array.from(r.centres.subarray(3 * i, 3 * i + 3))))) };
    network.regions = network.regions.map((own, i) => (at[i] < 0 ? own : { label: r.regions[at[i]].label, name: r.regions[at[i]].name || (file.names === undefined ? "" : own.name) }));
    network.notes = [...(found < n ? [`${plural(n - found, "row")} of the file in no region of ${layer}.`] : []), ...note(unread)];
    return network;
  }

  measured(matrix: Float64Array, n: number, kept: Kept): Promise<{ links: Float64Array; measures: Measures }> {
    return this.work.ask({ type: "measured", matrix, n, kept });
  }

  /** Each region's middle in the viewer's coordinates, where its layer is now: undefined for one that is nowhere. */
  async middles({ layer, level, centres }: NonNullable<Network["place"]>): Promise<{ placed: Placement; at: (number[] | undefined)[] } | undefined> {
    const store = layerStore(this.ctx, layer);
    if (store === undefined) return undefined;
    const placed = imagePlacement(this.ctx, layer, (await this.voxels.levels(store))[level]);
    if (placed === undefined) return undefined;
    const m = placed.voxelToGlobal;
    return {
      placed,
      at: Array.from({ length: centres.length / 3 }, (_, i) => {
        const [x, y, z] = centres.subarray(3 * i, 3 * i + 3);
        return Number.isNaN(x) ? undefined : [0, 1, 2].map((r) => m[4 * r] * x + m[4 * r + 1] * y + m[4 * r + 2] * z + m[4 * r + 3]);
      }),
    };
  }
}

const levelMatrix = (levels: { voxelToRas: ArrayLike<number> }[], level: number) => levels[level].voxelToRas;
const note = (unread: Unread): string[] => (unread.count > 0 ? [incomplete(unread.count)] : []);
