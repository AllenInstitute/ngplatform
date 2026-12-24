/**
 * A label volume used as a mask on an image, as Freeview's Mask: the image's layer goes on as it was (its name,
 * colours and render settings), but reads a store this page makes, the image with everything outside the mask hidden.
 * So whatever reads the layer has the mask: the sections, and the renders made in this browser. The image itself is
 * not changed, and taking the mask away puts the layer's own source back.
 *
 * - The store (`MaskedStore`) is an OME-Zarr on the image's own grid, all its levels, its chunks made by a worker of
 *   its own (./mask_worker.ts) as they are asked for. A chunk wholly outside the mask is not read.
 * - The mask follows the label volume: a moment after an edit the layer reads the store at a new address (`v2/`,
 *   `v3/`…, the same keys), which every reader takes for a new image.
 * - Which layers are masked, by what, and their own sources are in the plugin's workspace state (undone with it).
 *   A page's stores end with the page: after a reload each layer gets its own source back at once, and its mask as
 *   soon as the label volume is open again from this browser.
 */
import type { Json, PlatformContext } from "@ngplatform/sdk";
import { type PageServer, servePageStore } from "@ngplatform/sdk/page_store";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import type { VirtualStore } from "@ngplatform/sdk/virtual";
import { type LevelGrid, omeZarrMetadata, type VoxelType } from "@ngplatform/sdk/volume_out";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { between, type Mat4, type Placement, placement } from "../annotations/geometry.js";
import { space } from "../annotations/scene.js";
import { axisOrder } from "../registration/manual.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import { type MaskedInfo, registerMasked } from "../volume-view/masked.js";
import { storeOf, withoutStep } from "../volume-view/sources.js";
import { CowVolume } from "./cow_volume.js";
import type { Vec3 } from "./kernels.js";
import { layerWindow } from "./sam.js";
import { MASK_CHUNK, maskChunkOf, type MaskChunk } from "./mask_grid.js";
import type { SegmentationSaved } from "./segment_groups.js";
import type { Session } from "./session.js";

/** A masked layer, as the workspace keeps it (by its store's address). */
export interface MaskSaved {
  /** The layer's own source. */
  source: Json;
  /** The label volume's id. */
  labels: string;
  /** The segment that is the mask; 0: every segment. */
  value: number;
}

/** A masked image, for the panel. */
export interface Masked {
  layer: string;
  /** The label volume's layer (undefined: closed since, the mask as it was). */
  labels: string | undefined;
  value: number;
}

interface OpenedLevel {
  size: Vec3;
  voxelToRas: Mat4;
  type: VoxelType;
}

/** How long after the last edit of the label volume a masked image is made again. */
const SETTLE_MS = 800;
/** How long a layer may take to load before a mask is given up. */
const LOAD_MS = 60_000;
/** Mask chunks sent to the worker at a time. */
const BATCH = 64;

const LITTLE = [{ name: "bytes", configuration: { endian: "little" } }];

/** The masked image as an OME-Zarr: metadata made at once, each chunk asked of `chunk`. Keys may start with a version (`v3/`). */
export class MaskedStore implements VirtualStore {
  private readonly meta: Map<string, Uint8Array>;

  constructor(
    levels: LevelGrid[],
    type: VoxelType,
    name: string,
    hidden: number,
    info: MaskedInfo,
    window: [number, number] | undefined,
    private readonly chunk: (level: number, c: Vec3) => Promise<Uint8Array | undefined>,
  ) {
    this.meta = omeZarrMetadata(levels, type, name, { chunk: MASK_CHUNK, codecs: LITTLE, window, description: `${name}, only what is inside a mask (ngplatform)` });
    const edit = (key: string, change: (json: any) => void) => {
      const json = JSON.parse(new TextDecoder().decode(this.meta.get(key)!));
      change(json);
      this.meta.set(key, new TextEncoder().encode(JSON.stringify(json)));
    };
    // A chunk not stored is all hidden.
    levels.forEach((_, i) => edit(`${i}/zarr.json`, (a) => (a.fill_value = hidden)));
    edit("zarr.json", (g) => (g.attributes.ngplatform = { ...g.attributes.ngplatform, masked: info }));
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const k = key.replace(/^v\d+\//, "");
    const meta = this.meta.get(k);
    if (meta !== undefined) return meta;
    const m = /^(\d+)\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(k);
    return m === null ? undefined : this.chunk(Number(m[1]), [Number(m[4]), Number(m[3]), Number(m[2])]);
  }
}

/**
 * Where an image's voxels are, as RAS millimetres (rows x, y, z), from its placement: with any move its layer gave it.
 * Undefined when its layer does not show it along x, y and z.
 */
export function placedRas(names: readonly string[], p: Placement): Mat4 | undefined {
  if (names.length !== 3) return undefined;
  const order = axisOrder([...names]);
  const out = new Float64Array(16);
  out[15] = 1;
  for (let k = 0; k < 3; ++k) for (let c = 0; c < 4; ++c) out[4 * k + c] = p.voxelToMm[4 * order[k] + c];
  return out;
}

/** The label volume's chunks as the mask's, in batches: only `keys`, or all of them. */
export async function* maskChunks(session: Pick<Session, "volume">, value: number, keys?: Iterable<number>): AsyncGenerator<[Vec3, MaskChunk | undefined][]> {
  const v = session.volume;
  // Edited in place, chunks not edited are the original's: every chunk of the grid is asked for.
  const all = keys ?? (v instanceof CowVolume ? Array.from({ length: v.grid[0] * v.grid[1] * v.grid[2] }, (_, i) => i) : v.keys());
  const list = [...all];
  for (let i = 0; i < list.length; i += BATCH) {
    const part = list.slice(i, i + BATCH);
    const release = await v.prepareKeys(part);
    try {
      yield part.map((k) => [v.coords(k), maskChunkOf(v.chunk(k), value)]);
    } finally {
      release();
    }
    // The page answers between batches.
    await new Promise((r) => setTimeout(r, 0));
  }
}

/** One masked image being served. */
interface Live {
  url: string;
  saved: MaskSaved;
  rpc: WorkerRpc;
  version: number;
  /** Chunks edited since the worker was last told. */
  stale: Set<number>;
  timer?: ReturnType<typeof setTimeout>;
  close(): void;
}

export class Masks {
  private readonly live = new Map<string, Live>();
  /** Stores of another visit already looked at. */
  private readonly sought = new Set<string>();
  /** What is under way, for the panel. */
  status: string | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly sessions: () => readonly Session[],
    private readonly changed: () => void,
    private readonly serve: (store: VirtualStore) => PageServer = servePageStore,
    private readonly startWorker: () => Worker = () => withSharedChunks(new Worker(new URL("./mask_worker.ts", import.meta.url), { type: "module", name: "masked image" })),
  ) {}

  private kept(): Record<string, MaskSaved> {
    return this.ctx.state.get<SegmentationSaved>()?.masks ?? {};
  }

  private keep(url: string, saved: MaskSaved | undefined): void {
    const state = this.ctx.state.get<SegmentationSaved>() ?? {};
    const masks = { ...state.masks };
    if (saved === undefined) delete masks[url];
    else masks[url] = saved;
    this.ctx.state.set<SegmentationSaved>({ ...state, masks });
  }

  /** The store a layer reads, when it is a masked image's. */
  private at(layer: string): { url: string; saved: MaskSaved } | undefined {
    const source = layerSourceUrl(this.ctx.viewer.layerSpec(layer));
    if (source === undefined) return undefined;
    for (const l of this.live.values()) if (`${source}/`.includes(l.url)) return { url: l.url, saved: l.saved };
    for (const [url, saved] of Object.entries(this.kept())) if (`${source}/`.includes(url)) return { url, saved };
    return undefined;
  }

  /** The scene's masked images. */
  list(): Masked[] {
    if (this.live.size === 0 && Object.keys(this.kept()).length === 0) return [];
    return this.ctx.viewer.layers().flatMap((l) => {
      const m = l.type === "segmentation" ? undefined : this.at(l.name);
      return m === undefined ? [] : [{ layer: l.name, labels: this.sessions().find((s) => s.id === m.saved.labels)?.layer, value: m.saved.value }];
    });
  }

  private setSource(layer: string, source: Json, options: { quiet?: boolean; hide?: string } = {}): void {
    this.ctx.viewer.patchState(
      (ng) => {
        const layers = (ng.layers as Record<string, unknown>[] | undefined) ?? [];
        const l = layers.find((x) => x.name === layer);
        if (l) l.source = structuredClone(source);
        const h = options.hide === undefined ? undefined : layers.find((x) => x.name === options.hide);
        if (h) h.visible = false;
      },
      { quiet: options.quiet },
    );
  }

  /** Waits until a layer's place is known. */
  private async placed(layer: string): Promise<void> {
    const until = Date.now() + LOAD_MS;
    const loaded = () => this.ctx.viewer.layers().find((l) => l.name === layer)?.ready === true && this.ctx.viewer.layerTransform(layer) !== undefined;
    while (!loaded()) {
      if (Date.now() > until || !this.ctx.viewer.layers().some((l) => l.name === layer)) throw new Error(`${layer} has not loaded`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Shows an image only inside a label volume's segment (0: any segment). An error says why it cannot be. */
  async apply(layer: string, session: Session, value: number, options: { quiet?: boolean } = {}): Promise<void> {
    // Masked already: from its own source again.
    if (this.at(layer) !== undefined) {
      this.remove(layer, { quiet: options.quiet });
      await new Promise((r) => setTimeout(r, 0));
      options = { ...options, quiet: true };
    }
    const spec = this.ctx.viewer.layerSpec(layer) as { source?: unknown } | undefined;
    const source = spec?.source as Json | undefined;
    const address = layerSourceUrl(spec);
    const store = storeOf(address);
    if (source === undefined || address === undefined || store === undefined || Array.isArray(source)) throw new Error(`${layer} is not an image this browser can mask (one OME-Zarr, N5, precomputed or NIfTI image)`);
    await Promise.all([this.placed(layer), this.placed(session.layer)]);
    this.say(`Reading ${layer}…`);
    const rpc = new WorkerRpc(this.startWorker, { stopped: (why) => `the masked image stopped: ${why}. Apply the mask again` });
    let done = false;
    try {
      const { levels, range } = await rpc.request<{ levels: OpenedLevel[]; range: [number, number] }>({ type: "open", store });
      const transform = this.ctx.viewer.layerTransform(layer)!;
      const labels = session.placement();
      const where = levels.map((l) => placement(transform, l.voxelToRas, space(this.ctx)));
      const ras = where.map((p) => p && placedRas(transform.output.names, p));
      const toMask = where.map((p) => p && labels && between(p, labels));
      if (labels === undefined || ras.some((r) => r === undefined) || toMask.some((m) => m === undefined)) throw new Error(`${layer} and ${session.layer} are not in the same x, y and z`);
      this.say("Reading the mask…");
      let first = true;
      let any = false;
      for await (const chunks of maskChunks(session, value)) {
        any ||= chunks.some(([, c]) => c !== undefined);
        await rpc.request({ type: "mask", size: first ? session.volume.size : undefined, chunks });
        first = false;
      }
      if (!any) throw new Error(value === 0 ? "nothing is painted yet" : `segment ${value} has nothing painted yet`);
      const { hidden } = await rpc.request<{ hidden: number }>({ type: "side", affines: toMask });
      const moved = ras.some((r, i) => r!.some((v, k) => Math.abs(v - levels[i].voxelToRas[k]) > 1e-6 * (1 + Math.abs(v))));
      const made = new MaskedStore(levels.map((l, i) => ({ size: l.size, voxelToRas: ras[i]! })), levels[0].type, layer, hidden, { of: withoutStep(store).store, range }, layerWindow(spec), async (level, c) => {
        const { data } = await rpc.request<{ data?: ArrayBuffer }>({ type: "chunk", level, chunk: c });
        return data === undefined ? undefined : new Uint8Array(data);
      });
      const served = this.serve(made);
      const forget = registerMasked(served.url, address, moved);
      const saved: MaskSaved = { source: structuredClone(source), labels: session.id, value };
      const live: Live = {
        url: served.url,
        saved,
        rpc,
        version: 1,
        stale: new Set(),
        close: () => {
          clearTimeout(live.timer);
          forget();
          served.close();
          rpc.dispose();
        },
      };
      this.live.set(served.url, live);
      done = true;
      this.setSource(layer, this.pointed(live), { quiet: options.quiet, hide: options.quiet ? undefined : session.layer });
      this.keep(served.url, saved);
    } finally {
      if (!done) rpc.dispose();
      this.say(undefined);
    }
  }

  /** The layer's source as masked: its own, at the store's address (its place is in the store's metadata). */
  private pointed(live: Live): Json {
    const url = `zarr3://${live.url}v${live.version}/`;
    const own = live.saved.source;
    if (typeof own !== "object" || own === null) return url as unknown as Json;
    const { transform: _t, ...rest } = own as Record<string, unknown>;
    return { ...rest, url } as Json;
  }

  /** Takes the mask off an image: its own source again. */
  remove(layer: string, options: { quiet?: boolean } = {}): void {
    const m = this.at(layer);
    if (m === undefined) return;
    this.setSource(layer, m.saved.source, options);
    this.keep(m.url, undefined);
    // Still served: undo brings the mask back.
    this.changed();
  }

  /** The label volume changed: its masked images are made again once the edits stop. */
  edited(session: Session, keys: Iterable<number>): void {
    const list = [...keys];
    if (list.length === 0) return;
    for (const l of this.live.values()) {
      if (l.saved.labels !== session.id) continue;
      for (const k of list) l.stale.add(k);
      clearTimeout(l.timer);
      l.timer = setTimeout(() => void this.renew(l, session), SETTLE_MS);
    }
  }

  private async renew(l: Live, session: Session): Promise<void> {
    const keys = [...l.stale];
    l.stale.clear();
    try {
      for await (const chunks of maskChunks(session, l.saved.value, keys)) await l.rpc.request({ type: "mask", chunks });
    } catch (e) {
      this.ctx.log.error(`The mask could not follow “${session.layer}”: ${(e as Error).message}`);
      return;
    }
    ++l.version;
    for (const layer of this.ctx.viewer.layers()) if (this.at(layer.name)?.url === l.url) this.setSource(layer.name, this.pointed(l), { quiet: true });
    this.changed();
  }

  /** The label volume is closed for good: its images are shown whole again. */
  closed(session: Session): void {
    for (const m of this.list()) if (this.at(m.layer)?.saved.labels === session.id) this.remove(m.layer);
    for (const [url, l] of this.live) {
      if (l.saved.labels !== session.id) continue;
      l.close();
      this.live.delete(url);
    }
  }

  /** Layers masked in a page since closed: their own sources again, and `ready` (the label volumes brought back) their masks. */
  async restore(ready: Promise<unknown>): Promise<void> {
    const lost: { layer: string; url: string; saved: MaskSaved }[] = [];
    for (const l of this.ctx.viewer.layers()) {
      const m = this.at(l.name);
      if (m === undefined || this.live.has(m.url) || this.sought.has(m.url)) continue;
      this.sought.add(m.url);
      lost.push({ layer: l.name, ...m });
    }
    for (const { layer, url, saved } of lost) {
      this.setSource(layer, saved.source, { quiet: true });
      this.keep(url, undefined);
    }
    if (lost.length === 0) return;
    await ready.catch(() => undefined);
    for (const { layer, saved } of lost) {
      const found = () => this.sessions().find((s) => s.id === saved.labels);
      // Its layer is there, and still being brought back.
      const until = Date.now() + LOAD_MS;
      while (found() === undefined && Date.now() < until && this.ctx.viewer.layers().some((l) => l.sources.some((s) => s.includes(`${saved.labels}.ngplabels`)))) await new Promise((r) => setTimeout(r, 200));
      const session = found();
      if (session === undefined) {
        this.ctx.log.info(`“${layer}” was masked by a label volume that is not in this browser: it is shown whole.`);
        continue;
      }
      try {
        await this.apply(layer, session, saved.value, { quiet: true });
      } catch (e) {
        this.ctx.log.error(`“${layer}” is shown whole, as its mask could not be put back: ${(e as Error).message}`);
      }
    }
    this.changed();
  }

  private say(text: string | undefined): void {
    this.status = text;
    this.changed();
  }

  /** The plugin is switched off: the images whole again, as their stores end with it. */
  dispose(): void {
    for (const m of this.list()) this.remove(m.layer, { quiet: true });
    for (const l of this.live.values()) l.close();
    this.live.clear();
  }
}
