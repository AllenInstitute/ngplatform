/**
 * Probability maps of segments: an image of how likely each voxel is to be
 * the segment (from Compare labels, a network, or an atlas), kept with it.
 * The map moves when the labels' layer does, and can set the segment's
 * border: the voxels at least so likely.  Which map is whose is in the scene
 * (its link, its undo), by the layers' names.
 */
import type { Disposer, LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { multiply4 } from "@ngplatform/sdk/mat4";
import type { Unread } from "@ngplatform/sdk/pieces";
import { attributesOf } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { omeZarrFiles } from "@ngplatform/sdk/volume_out";
import { invertOr, neuroglancer, physical } from "../annotations/geometry.js";
import { onSceneChanged } from "../annotations/scene.js";
import { layerStore, readableImages, type Voxels } from "../annotations/voxels.js";
import { axisOrder, permute, unpermute } from "../registration/manual.js";
import type { Vec3 } from "./label_volume.js";
import type { SegmentationSaved } from "./segment_groups.js";
import type { Session } from "./session.js";

/** The matrix of a map's layer after its labels' has gone from `before` to `now`; undefined when they are not both three-dimensional. */
export function movedWith(before: LayerTransform, now: LayerTransform, map: LayerTransform): Float64Array | undefined {
  const [a, b, own] = [before, now, map].map((t) => physical(t));
  const back = a && invertOr(a);
  if (back === undefined || b === undefined || own === undefined) return undefined;
  // The labels' move along x, y and z, then along the map's own axes.
  const move = permute(unpermute(multiply4(b, back), axisOrder(now.output.names)), axisOrder(map.output.names));
  return neuroglancer(map, multiply4(move, own));
}

/** A map saved in its labels' store: the segment, the layer's name and the folder. */
export interface SavedMap {
  value: number;
  name: string;
  path: string;
}

/** The maps a store's attributes list, those that are as we write them. */
export function savedMaps(raw: unknown): SavedMap[] {
  return Array.isArray(raw) ? raw.filter((m): m is SavedMap => Number.isInteger(m?.value) && m.value > 0 && typeof m.name === "string" && m.path === `maps/${m.value}`) : [];
}

const TILE = 128;
/** The most voxels a map is written with (whole in memory, twice): 512 MB each time. */
const MOST_SAVED = 2 ** 27;

const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((v, i) => Math.abs(v - b[i]) <= 1e-9 * Math.max(1, Math.abs(v)));

export class ProbabilityMaps {
  /** How likely a voxel has to be, as last set. */
  border = 0.5;
  /** How far a border being set is. */
  status: string | undefined;
  /** Where each layer was when last looked at. */
  private readonly seen = new Map<string, LayerTransform>();
  private readonly off: Disposer;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly voxels: Voxels,
    private readonly sessions: () => readonly Session[],
  ) {
    // After the change it follows, which is an undo step of its own by then: the maps' move joins that one.
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const off = onSceneChanged(ctx, () => {
      waiting ??= setTimeout(() => {
        waiting = undefined;
        this.follow();
      }, 0);
    });
    this.off = () => {
      off();
      clearTimeout(waiting);
    };
  }

  private kept(): Record<string, Record<string, string>> {
    return this.ctx.state.get<SegmentationSaved>()?.maps ?? {};
  }

  /** The layer kept as a segment's map; `gone` when it is not in the scene. */
  of(session: Session, value: number): { layer: string; gone: boolean } | undefined {
    const layer = this.kept()[session.id]?.[value];
    return layer === undefined ? undefined : { layer, gone: !this.ctx.viewer.layers().some((l) => l.name === layer) };
  }

  /** Images that can be a map. */
  images(): string[] {
    return readableImages(this.ctx);
  }

  set(session: Session, value: number, layer: string | undefined): void {
    const state = this.ctx.state.get<SegmentationSaved>() ?? {};
    const maps = { ...state.maps, [session.id]: { ...state.maps?.[session.id] } };
    if (layer === undefined) delete maps[session.id][value];
    else maps[session.id][value] = layer;
    if (Object.keys(maps[session.id]).length === 0) delete maps[session.id];
    this.ctx.state.set<SegmentationSaved>({ ...state, maps });
    this.follow();
  }

  /** Moves the maps of labels that were moved since last looked at; one moved itself in the same step (an undo, a scene opened) is where it should be. */
  follow(): void {
    const all = this.kept();
    if (Object.keys(all).length === 0) return;
    const { viewer } = this.ctx;
    const now = new Map<string, LayerTransform>();
    const at = (layer: string) => {
      const t = now.get(layer) ?? viewer.layerTransform(layer);
      if (t !== undefined) now.set(layer, t);
      return t;
    };
    const moves = new Map<string, Float64Array>();
    for (const session of this.sessions()) {
      const mine = all[session.id];
      const labels = mine && at(session.layer);
      if (labels === undefined) continue;
      const before = this.seen.get(session.layer);
      for (const layer of new Set(Object.values(mine))) {
        const map = at(layer);
        const was = this.seen.get(layer);
        if (map === undefined || before === undefined || was === undefined || same(before.matrix, labels.matrix) || !same(was.matrix, map.matrix)) continue;
        const to = movedWith(before, labels, map);
        if (to !== undefined) moves.set(layer, to);
      }
    }
    for (const [layer, t] of now) this.seen.set(layer, { ...t, matrix: moves.get(layer) ?? t.matrix.slice() });
    for (const [layer, matrix] of moves) viewer.setLayerTransform(layer, matrix, { quiet: true });
  }

  /** Reads a segment's map over boxes of its labels' voxels (NaN outside it), at the level nearest them in size. */
  async reader(session: Session, value: number): Promise<{ block: (lo: Vec3, size: Vec3) => Promise<Float32Array>; unread: Unread } | undefined> {
    const kept = this.of(session, value);
    if (kept === undefined) return undefined;
    const store = kept.gone ? undefined : layerStore(this.ctx, kept.layer);
    if (store === undefined) throw new Error(`“${kept.layer}”, the map of segment ${value}, is not in the scene`);
    const levels = await this.voxels.levels(store);
    const { level, affine } = session.nearestLevel(kept.layer, levels) ?? {};
    if (level === undefined || affine === undefined) throw new Error(`“${kept.layer}” and “${session.layer}” are not in the same three dimensions`);
    const unread: Unread = { count: 0 };
    return { unread, block: (lo, size) => this.voxels.block(store, level, lo, size, affine, undefined, unread) };
  }

  /** A segmentation's maps as they are saved beside it, in the store's folder `maps`; and those left out, too large to write or not in the scene. */
  saving(session: Session, size: readonly number[]): { maps: SavedMap[]; left: string[] } {
    const fits = size[0] * size[1] * size[2] <= MOST_SAVED;
    const all = Object.keys(this.kept()[session.id] ?? {}).map(Number).sort((a, b) => a - b).map((value) => ({ value, ...this.of(session, value)! }));
    return { maps: fits ? all.filter((m) => !m.gone).map(({ value, layer }) => ({ value, name: layer, path: `maps/${value}` })) : [], left: all.filter((m) => m.gone || !fits).map((m) => m.layer) };
  }

  /** Writes a map on the labels' grid (or its box from `lo`), as an OME-Zarr image. */
  async write(session: Session, map: SavedMap, grid: { size: number[]; voxelToRas: ArrayLike<number> }, lo: readonly number[], write: (path: string, bytes: Uint8Array) => Promise<void>): Promise<void> {
    const read = await this.reader(session, map.value);
    if (read === undefined) return;
    const [nx, ny, nz] = grid.size;
    const data = new Float32Array(nx * ny * nz);
    for (let z = 0; z < nz; z += TILE) {
      for (let y = 0; y < ny; y += TILE) {
        for (let x = 0; x < nx; x += TILE) {
          const n = [x, y, z].map((v, k) => Math.min(TILE, grid.size[k] - v)) as Vec3;
          const block = await read.block([lo[0] + x, lo[1] + y, lo[2] + z], n);
          for (let k = 0; k < n[2]; ++k) for (let j = 0; j < n[1]; ++j) data.set(block.subarray(n[0] * (j + n[1] * k), n[0] * (j + 1 + n[1] * k)), x + nx * (y + j + ny * (z + k)));
        }
      }
    }
    // Outside the map: not the segment.
    for (let i = 0; i < data.length; ++i) if (data[i] !== data[i]) data[i] = 0;
    const files = await omeZarrFiles({ data, size: [nx, ny, nz], type: "float32", voxelToRas: Float64Array.from(grid.voxelToRas) }, map.name, { description: `How likely each voxel is to be segment ${map.value} of ${session.layer}` });
    for (const [path, bytes] of files) await write(`${map.path}/${path}`, bytes);
  }

  /** The maps saved with a segmentation, opened (hidden) and kept with the labels made from it. */
  async find(layer: string, session: Session): Promise<void> {
    const { viewer, workspace } = this.ctx;
    const source = layerSourceUrl(viewer.layerSpec(layer));
    const file = source === undefined ? undefined : attributesOf(source);
    if (source === undefined || file === undefined) return;
    const group = (await fetch(file("zarr.json")).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined)) as { attributes?: { ngplatform?: { maps?: unknown } } } | undefined;
    const dataset = viewer.layers().find((l) => l.name === layer)?.dataset;
    if (dataset === undefined) return;
    for (const { value, name, path } of savedMaps(group?.attributes?.ngplatform?.maps)) {
      const [address, ...format] = source.split("|");
      const added = workspace.addLayer(dataset, { name, type: "image", source: [`${address.replace(/\/$/, "")}/${path}/`, ...format].join("|"), visible: false }, { quiet: true });
      this.set(session, value, added);
    }
  }

  dispose(): void {
    this.off();
  }
}
