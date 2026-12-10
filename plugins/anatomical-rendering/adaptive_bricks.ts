/**
 * Multiscale bricks (plans/adaptive-multiscale.md), shared by this browser's two renderers (the WebGL one, live.ts,
 * and the WebGPU one, local/local.ts): each image's regions and the level each is chosen and drawn at, the bricks
 * read for them (by the image's own reader, so their values are the base's) and the pool's slots they are in, and
 * the table the shaders look regions and bricks up in. The bricks come here first (on the CPU), each in its slot;
 * each renderer copies the slots written since it last looked into its own pool, and a brick's bytes are let go once
 * every renderer's pool has them (`taken`). A renderer making a pool while some bricks are only in another's (the
 * view switched to WebGPU's picture, say) has every brick read again.
 * - The renderers make the pool's layers in use (`layersWanted`: those holding bricks, and what the last plans chose),
 *   up to Max GPU usage (`poolLayers`); a brick only an earlier plan wanted is let go before the pool grows.
 *
 * - Levels are chosen where the camera rests (`plan`), again once it has moved a fifth of its distance.
 * - From what the camera sees (visibility.ts): rays cast at low resolution from the camera through the base, with the
 *   look, crop and cuts, in the background, again whenever the view, crop or cuts change. A region is refined no
 *   further than what the rays saw in it calls for, and of its bricks at a level only those within a voxel of it are
 *   read and counted against the pool; the rest are left to the base (MS_NONE in the table).
 * - Within two budgets: the pool's slots, and the bytes of the store's chunks a plan reads (`downloadBudget`; chunks
 *   already chosen, or read lately and so likely in the shared chunk cache, cost nothing). Bricks are read a chunk at
 *   a time (all the bricks wanted of a chunk together, the chunks nearest first), so each is downloaded once.
 * - A region steps up a level at a time toward the one chosen (straight to it when its bricks are all held already,
 *   or in Complete mode, `complete`); switched as soon as that level's bricks are all held; coarser levels first,
 *   eight bricks at a time.
 * - A slot is reused for a new brick when no region draws its brick, none waits for it and no renderer draws with
 *   it (the least recently wanted first, from a heap of such slots, each checked again when taken).
 * - A read not done in READ_TIMEOUT_MS, or failed, is tried again (RETRIES times).
 */
import { APRON, BRICK_SIDE, chooseLevels, finerLevels, levelShares, MAX_LEVELS, type MsLevel, REGION, regionBricks, regionGrid, SLOT } from "./adaptive.js";
import { brickGrid, type BrickMarks, type MapCost, mapCost, type MapInput, mapKey } from "./surface_map.js";
import { castSight } from "./visibility.js";
import { type Level8, readerUrl } from "./local/local.js";
import { VolumeClient } from "../volume-view/volume_client.js";

/**
 * The pool: SLOT³ voxels a slot, POOL_X × POOL_Y slots a layer (about 94 MB at a byte a voxel), up to `poolLayers`
 * layers (1 by default, POOL_Z; at most MAX_POOL_LAYERS, as many as a 3-D texture's 2048-voxel side holds: the size
 * WebGL 2 and WebGPU devices give by default). The renderers make the layers in use (`layersWanted`).
 */
export const POOL_X = Math.floor(2048 / SLOT);
export const POOL_Y = 40;
export const POOL_Z = 1;
/** A layer's slots. */
export const LAYER_SLOTS = POOL_X * POOL_Y;
export const POOL_SLOTS = LAYER_SLOTS * POOL_Z;
export const MAX_POOL_LAYERS = Math.floor(2048 / SLOT);
/** A pool layer's bytes on the GPU. */
export const POOL_LAYER_BYTES = LAYER_SLOTS * SLOT ** 3;

/** The pool's layers within `bytes` of GPU memory (whole layers, at least one, at most MAX_POOL_LAYERS). */
export function poolLayersFor(bytes: number): number {
  return Math.max(1, Math.min(MAX_POOL_LAYERS, Math.floor(bytes / POOL_LAYER_BYTES + 1e-9)));
}
/** The bytes of the store's chunks a plan may read, by default. */
export const DOWNLOAD_BUDGET = 1e9;
/** Chunks counted as still in the shared chunk cache (volume-view/shared_chunks.ts keeps 384 MiB for every tool). */
const RECENT_BYTES = 256 * 2 ** 20;
/** How far (in clip space, across the view: 2) the image's corners move before the camera's rays are cast again. */
const RECAST = 0.1;
/** A chunk's key: its level's index among the image's finer levels, and its index in that level's chunk grid. */
const CHUNK_LEVEL = 1e10;
/** Bytes a voxel takes, by the reader's type. */
const TYPE_BYTES: Record<string, number> = { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, float32: 4, float64: 8 };
/** The table's width (entries of four 32-bit numbers: a texture's row, or as a buffer, its length is all that counts). */
export const MS_TABLE_W = 4096;
/** A region's brick the surface map leaves to the base, in the table (its slot). */
export const MS_NONE = 0xffffffff;
/** Bricks read at once. */
const READS = 8;
/** A brick's read given up after this long, and tried again RETRIES times (after RETRY_MS, then 4 times as long). */
const READ_TIMEOUT_MS = 120_000;
const RETRIES = 2;
const RETRY_MS = 2000;

type V3 = [number, number, number];

/** What a plan needs of the view: the camera (column-major), the view's height (pixels) and the image's place. */
export interface PlanView {
  invViewProjection: ArrayLike<number>;
  viewProjection: ArrayLike<number>;
  height: number;
  /** The view's width in pixels (its height when not given). */
  width?: number;
  /** Base voxel to world (column-major). */
  worldFromVox: ArrayLike<number>;
  cropLo: ArrayLike<number>;
  cropHi: ArrayLike<number>;
  /** What else the choice depends on (the cuts, the table): a change chooses again. */
  key: string;
}

/** The table and what the shaders take with it. */
export interface MsTable {
  /** Entries of four 32-bit numbers: each image's regions (in the order asked for), then each region's bricks' slots. */
  data: Uint32Array;
  rows: number;
  /** Per image: whether it is multiscale, its first region's entry, its regions along x, y, z, and its levels' scale and offset. */
  ms: Int32Array;
  base: Int32Array;
  grid: Float32Array;
  scale: Float32Array;
  off: Float32Array;
  /** The slots it points at (pinned by a renderer drawing with it: not reused until it lets them go). */
  slots: Set<number>;
}

interface Held {
  slot: number;
  /** Regions drawn with it. */
  refs: number;
  /** The plan that last wanted it. */
  last: number;
  /** Its least and greatest values (0…1). */
  lo: number;
  hi: number;
}

/** What the camera's rays saw of an image (visibility.ts), as the levels are chosen under it. */
interface ImageMap {
  /** The look, crop and cuts it was cast with (surface_map.ts `mapKey`), and where the image's corners were in the view. */
  key: string;
  view: number[];
  /** Each region's finest level (undefined: the map could not be made; the camera alone chooses). */
  cap?: Uint8Array;
  /** Per finer level (1 the coarsest finer, at 0): the bricks the map needs; undefined: all of them. */
  bricks?: BrickMarks;
  /** Each finer level's bricks along x, y, z. */
  nb: V3[];
  /** What drawing everything seen at the level it calls for would hold. */
  cost?: MapCost;
  /** Why it could not be cast (the camera alone then chooses). */
  failed?: string;
  rays?: number;
}

/** A finer level's chunks in the store: along x, y and z, how many along each, and a chunk's bytes. */
interface ChunkInfo {
  chunk: V3;
  grid: V3;
  bytes: number;
}

/** A brick to read: its key, level (and its number, 1 the coarsest finer), place, plan, rank and first chunk. */
interface Job {
  image: Image;
  key: string;
  level: MsLevel;
  lvl: number;
  brick: V3;
  plan: number;
  rank: number;
  chunk: number;
  /** Reads of it tried before. */
  tries: number;
}

/** Slots that may be reused: their bricks, least recently wanted first (a binary heap; each checked when taken). */
class Spare {
  private items: { key: string; held: Held; last: number }[] = [];

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
  }

  peek(): { key: string; held: Held; last: number } | undefined {
    return this.items[0];
  }

  push(e: { key: string; held: Held; last: number }): void {
    const a = this.items;
    let i = a.length;
    a.push(e);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].last <= e.last) break;
      a[i] = a[p];
      i = p;
    }
    a[i] = e;
  }

  pop(): void {
    const a = this.items;
    const end = a.pop();
    if (end === undefined || a.length === 0) return;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= a.length) break;
      const c = l + 1 < a.length && a[l + 1].last < a[l].last ? l + 1 : l;
      if (a[c].last >= end.last) break;
      a[i] = a[c];
      i = c;
    }
    a[i] = end;
  }
}

interface Image {
  url: string;
  client: VolumeClient | undefined;
  opened: Promise<void>;
  basePath: string;
  levels: MsLevel[];
  grid: V3;
  size: V3;
  chosen: Uint8Array;
  active: Uint8Array;
  activeKeys: Map<number, string[]>;
  want: Map<number, { level: number; keys: string[] }>;
  rank: Map<number, number>;
  planEye?: number[];
  planKey?: string;
  /** What the camera saw (the levels are chosen under it); the cast under way; the one last planned with. */
  map?: ImageMap;
  mapping?: { key: string; view: number[] };
  plannedMap?: ImageMap;
  /** Each finer level's chunks in the store, once the reader has opened the image. */
  chunks?: ChunkInfo[];
  /** What the last plan chose: bricks it holds, and bytes of chunks it reads. */
  planned?: { bricks: number; bytes: number };
  /** The latest plan asked for, made again once what it waits for (the store's chunks, the rays) has come. */
  replan?: () => void;
}

/** Where the image's corners are in the view (clip space x, y; clamped), and the view's size: when to cast again. */
function viewSignature(view: PlanView, size: V3): number[] {
  const vp = view.viewProjection;
  const wfv = view.worldFromVox;
  const out = [view.width ?? view.height, view.height];
  for (let c = 0; c < 8; ++c) {
    const v = [0, 1, 2].map((k) => ((c >> k) & 1 ? size[k] - 0.5 : -0.5));
    const w = [0, 1, 2].map((r) => wfv[r] * v[0] + wfv[4 + r] * v[1] + wfv[8 + r] * v[2] + wfv[12 + r]);
    const clip = [0, 1, 3].map((r) => vp[r] * w[0] + vp[4 + r] * w[1] + vp[8 + r] * w[2] + vp[12 + r]);
    if (clip[2] <= 1e-9) out.push(9, 9);
    else out.push(Math.max(-4, Math.min(4, clip[0] / clip[2])), Math.max(-4, Math.min(4, clip[1] / clip[2])));
  }
  return out;
}

/** Whether a view has moved from another enough to cast again. */
function viewMoved(a: number[], b: number[]): boolean {
  if (a.length !== b.length || a[0] !== b[0] || a[1] !== b[1]) return true;
  for (let i = 2; i < a.length; ++i) if (Math.abs(a[i] - b[i]) > RECAST) return true;
  return false;
}

/** The reader's levels' chunks, for an image's finer levels (by path); a brick a chunk where the reader says nothing. */
function chunkInfos(levels: MsLevel[], read: { path: string; axes?: string[]; chunk?: number[]; size?: number[]; type?: string }[]): ChunkInfo[] {
  return levels.map((l) => {
    const info = read.find((r) => r.path === l.path);
    let chunk: V3 = [BRICK_SIDE, BRICK_SIDE, BRICK_SIDE];
    if (info?.chunk !== undefined && info.axes !== undefined) {
      const c = [0, 1, 2].map((k) => info.chunk![info.axes!.indexOf("xyz"[k])]);
      if (c.every((x) => x > 0)) chunk = c as V3;
    }
    const bytes = chunk[0] * chunk[1] * chunk[2] * (TYPE_BYTES[info?.type ?? "uint8"] ?? 1);
    return { chunk, grid: l.size.map((s, k) => Math.ceil(s / chunk[k])) as V3, bytes };
  });
}

/** The pool's slot at x, y, z (in slots). */
export function slotAt(slot: number): V3 {
  return [slot % POOL_X, Math.floor(slot / POOL_X) % POOL_Y, Math.floor(slot / (POOL_X * POOL_Y))];
}

export class Multiscale {
  /** Called as bricks come and regions switch (now and then): the panel and the views drawn again. */
  private readonly listeners = new Set<() => void>();
  /** Counts each change to the table (the light held and the path tracer start again once they take it). */
  version = 0;
  /** When levels were last chosen. */
  plannedAt = 0;
  private readonly images = new Map<string, Image>();
  private readonly bricks = new Map<string, Held>();
  private readonly pins = new Map<object, Set<number>>();
  /** Each slot's bytes (until every renderer's pool has them), the stamp it was written at, and its brick's key. */
  private slotData: (Uint8Array | undefined)[];
  private slotStamp: Uint32Array;
  private slotKey: (string | undefined)[];
  /** How many renderers draw with each slot (their tables' pins). */
  private pinCount: Uint16Array;
  private slotCount: number;
  private stamp = 0;
  /** The first slot never handed out since the bricks were last all let go: the layers in use reach it. */
  private nextSlot = 0;
  /** The bricks regions wait for (keys), and how many regions wait for each. */
  private readonly waits = new Map<string, number>();
  /** Slots that may be reused. */
  private readonly spare = new Spare();
  /** The renderers' pools, and the stamp of the slots each has taken. */
  private readonly pools = new Map<object, number>();
  /** Slots written whose bytes are kept here, with the stamps they were written at (oldest first), from `unsentAt`. */
  private unsent: [number, number][] = [];
  private unsentAt = 0;
  /** Changes each time every brick is let go (the renderers then take the table at once). */
  epoch = 0;
  /** Reads waiting to be tried again. */
  private retrying = 0;
  private queue: Job[] = [];
  /** The queue wants sorting (by chunk) before the next read. */
  private queueDirty = false;
  private readonly reading = new Set<string>();
  private planNo = 0;
  private read = 0;
  private told = 0;
  /** A `tell` held back by its 500 ms limit, sent when the limit ends (so the last change is never lost). */
  private tellLater: ReturnType<typeof setTimeout> | undefined;
  private tableCache: { key: string; table: MsTable } | undefined;

  private readonly redraws = new Set<() => void>();
  /** Whether levels are chosen from what the camera's rays see (visibility.ts), else by size on screen alone. */
  surface = true;
  /** Complete mode: each region straight to its level (no stepping through coarser ones); the renderers wait for all. */
  complete = false;
  /** The most bytes of the store's chunks a plan reads (beyond those read lately). */
  downloadBudget = DOWNLOAD_BUDGET;
  /** The pool's layers (POOL_X × POOL_Y slots each). */
  poolLayers = POOL_Z;
  /** The most layers this GPU has made (lowered by `poolRefused`), else MAX_POOL_LAYERS. */
  layerLimit = MAX_POOL_LAYERS;
  /** Chunks read lately (likely still in the shared chunk cache), with their bytes, the oldest first. */
  private readonly recent = new Map<number, number>();
  private recentBytes = 0;
  /** Bytes of chunks read since the last plan. */
  private readBytes = 0;

  /** `poolSlots`: the pool's slots (fewer in tests, so slots are reused). */
  constructor(poolSlots = POOL_SLOTS) {
    this.slotCount = poolSlots;
    this.slotData = new Array(poolSlots);
    this.slotStamp = new Uint32Array(poolSlots);
    this.slotKey = new Array(poolSlots);
    this.pinCount = new Uint16Array(poolSlots);
  }

  /** The pool's slots at most (Max GPU usage). */
  get poolSlots(): number {
    return this.slotCount;
  }

  /**
   * The layers the renderers make (0 … `poolLayers`): those the slots handed out reach, or what the last plans chose
   * when more (so a pool grows once for a plan, not a layer at a time).
   */
  get layersWanted(): number {
    let planned = 0;
    for (const image of this.images.values()) planned += image.planned?.bricks ?? 0;
    const slots = Math.max(this.nextSlot, Math.min(this.slotCount, planned));
    return Math.min(this.poolLayers, Math.ceil(slots / LAYER_SLOTS));
  }

  /**
   * The most layers of POOL_X × POOL_Y slots the pool may have (1 … `layerLimit`). Larger, or smaller but above
   * every slot handed out: the bricks kept. Else every brick is let go (the regions drawn at the base, chosen again).
   */
  setPoolLayers(layers: number): void {
    const n = Math.max(1, Math.min(this.layerLimit, Math.round(layers)));
    if (n === this.poolLayers) return;
    this.poolLayers = n;
    const count = LAYER_SLOTS * n;
    if (this.nextSlot > count) {
      this.slotCount = count;
      this.forget();
      return;
    }
    this.slotCount = count;
    this.slotData.length = count;
    this.slotKey.length = count;
    const stamps = new Uint32Array(count);
    stamps.set(this.slotStamp.subarray(0, Math.min(count, this.slotStamp.length)));
    this.slotStamp = stamps;
    const pinned = new Uint16Array(count);
    pinned.set(this.pinCount.subarray(0, Math.min(count, this.pinCount.length)));
    this.pinCount = pinned;
    this.changed();
  }

  /**
   * A renderer could not make the pool at `layersWanted` layers (out of GPU memory, or past its limits); `had`: the
   * layers it made before. At most those from now on (half as many as asked when it had none, or as many); at one
   * layer, there is nothing smaller to try.
   */
  poolRefused(had = 0): void {
    const asked = Math.max(1, this.layersWanted);
    const limit = had > 0 && had < asked ? had : Math.floor(asked / 2);
    if (limit < 1) return;
    const before = this.poolLayers;
    this.layerLimit = Math.min(this.layerLimit, limit);
    this.setPoolLayers(this.layerLimit);
    // The reads shrink with the pool (they are budgeted for each byte it may hold).
    if (this.poolLayers < before) this.downloadBudget *= this.poolLayers / before;
  }

  /**
   * A renderer's pool made (empty, so it takes every slot written: `written(0)`). Bricks whose bytes another pool
   * alone has are let go, all of them, and read again.
   */
  openPool(owner: object): void {
    if (this.pools.has(owner)) return;
    this.pools.set(owner, 0);
    for (const h of this.bricks.values()) {
      if (this.slotData[h.slot] !== undefined) continue;
      this.forget();
      return;
    }
  }

  /** A renderer's pool has the slots written up to `stamp`: the bytes every pool has are let go here. */
  taken(owner: object, stamp: number): void {
    if (!this.pools.has(owner)) return;
    this.pools.set(owner, stamp);
    this.dropTaken();
  }

  /** A renderer's pool let go (Multiscale off, or the other renderer drawing): bricks no pool has are read again. */
  closePool(owner: object): void {
    if (!this.pools.delete(owner)) return;
    this.pin(owner, undefined);
    if (this.pools.size > 0) {
      this.dropTaken();
      return;
    }
    for (const h of this.bricks.values()) {
      if (this.slotData[h.slot] !== undefined) continue;
      this.forget();
      return;
    }
  }

  /** Calls `f` as bricks come and regions switch (now and then); returns what stops it. */
  listen(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** Calls `f` as each brick comes (the views drawn again, taking it); returns what stops it. */
  listenRedraw(f: () => void): () => void {
    this.redraws.add(f);
    return () => this.redraws.delete(f);
  }

  /**
   * An image to draw multiscale: its level read whole (with every level's place). Its bricks are read by a reader of
   * its own, opened as `readLevel` opens one (so their values are the base's). False: no finer level lies over it.
   */
  attach(url: string, level: Level8): boolean {
    const had = this.images.get(url);
    if (had !== undefined && had.basePath === level.path) return had.levels.length > 0;
    if (had !== undefined) this.detach(url);
    const base = level.levels?.find((l) => l.path === level.path);
    if (base === undefined || level.levels === undefined) return false;
    const levels = finerLevels(
      { voxelToRas: level.voxelToRas, voxelMm: base.voxelMm },
      level.levels.flatMap((l, index) => (l.voxelToRas ? [{ index, path: l.path, size: l.size, voxelMm: l.voxelMm, voxelToRas: l.voxelToRas }] : [])),
    );
    const size = [...level.size] as V3;
    const grid = regionGrid(size);
    const n = grid[0] * grid[1] * grid[2];
    let reader: string | undefined;
    try {
      reader = readerUrl(url);
    } catch {
      // Not a store this browser reads: drawn at its base.
    }
    let client: VolumeClient | undefined;
    if (levels.length > 0 && reader !== undefined) {
      const c = new VolumeClient();
      client = c;
      const image: Image = { url, client, opened: Promise.resolve(), basePath: level.path, levels, grid, size, chosen: new Uint8Array(n), active: new Uint8Array(n), activeKeys: new Map(), want: new Map(), rank: new Map() };
      // The store's chunks, once opened (until then the levels wait).
      image.opened = c.open([reader], undefined, { full: true }).then(
        (info) => {
          image.chunks = chunkInfos(levels, info.levels ?? []);
          image.replan?.();
          this.poke();
        },
        () => {
          image.chunks = chunkInfos(levels, []);
          image.replan?.();
        },
      );
      this.images.set(url, image);
    } else this.images.set(url, { url, client: undefined, opened: Promise.resolve(), basePath: level.path, levels: [], grid, size, chosen: new Uint8Array(n), active: new Uint8Array(n), activeKeys: new Map(), want: new Map(), rank: new Map() });
    return client !== undefined;
  }

  /** An image let go: its regions' bricks no longer drawn (kept until their slots are wanted). */
  detach(url: string): void {
    const image = this.images.get(url);
    if (image === undefined) return;
    this.clearWants(image);
    for (const keys of image.activeKeys.values()) this.release(keys);
    this.images.delete(url);
    image.client?.dispose();
    this.queue = this.queue.filter((q) => q.image !== image);
    this.changed();
  }

  /** Regions of an image drawn coarser than chosen (bricks still coming, or no room for them). */
  unreached(url: string): number {
    const image = this.images.get(url);
    let n = 0;
    if (image) for (let r = 0; r < image.chosen.length; ++r) if (image.active[r] < image.chosen[r]) ++n;
    return n;
  }

  /** Every image let go (Multiscale switched off). */
  clear(): void {
    for (const url of [...this.images.keys()]) this.detach(url);
  }

  has(url: string): boolean {
    return (this.images.get(url)?.levels.length ?? 0) > 0;
  }

  /** The levels an image is drawn at and their shares of it; undefined when it is not multiscale. */
  shares(url: string, basePath: string): { path: string; share: number }[] | undefined {
    const image = this.images.get(url);
    if (image === undefined || image.levels.length === 0) return undefined;
    // A region drawn finer with some bricks left to the base: its share of them at the base.
    const part = (r: number) => {
      const keys = image.activeKeys.get(r);
      return keys === undefined || keys.length === 0 ? 1 : keys.filter((k) => k !== "").length / keys.length;
    };
    const s = levelShares(image.active, image.grid, image.size, image.levels.length, part);
    return [basePath, ...image.levels.map((l) => l.path)].map((path, i) => ({ path, share: s[i] }));
  }

  /** Whether regions wait for bricks that are coming. */
  busy(): boolean {
    // Casting the camera's rays, or a plan waiting for the store's chunks.
    if ([...this.images.values()].some((i) => i.mapping !== undefined || (i.chunks === undefined && i.replan !== undefined))) return true;
    const waiting = [...this.images.values()].some((i) => i.want.size > 0);
    if (!waiting) return false;
    if (this.queue.length > 0 || this.reading.size > 0 || this.retrying > 0) return true;
    // Nothing more coming (the pool full): what could not be held stays where it is.
    for (const i of this.images.values()) this.clearWants(i);
    return false;
  }

  /** What the bricks are doing, in a few words ("" when nothing). */
  get text(): string {
    if ([...this.images.values()].some((i) => i.mapping !== undefined)) return "Multiscale: casting rays to find what the camera sees";
    const toGo = this.queue.length + this.reading.size + this.retrying;
    if (toGo === 0) return "";
    const planned = [...this.images.values()].reduce((a, i) => a + (i.planned?.bytes ?? 0), 0);
    const mb = (b: number) => `${Math.round(b / 1e6).toLocaleString()} MB`;
    const again = this.retrying > 0 ? `, ${this.retrying} to try again` : "";
    return `Multiscale: reading finer levels, ${this.read} bricks read, ${toGo} to go${again} (${mb(this.readBytes)}${planned > 0 ? ` of about ${mb(planned)}` : ""})`;
  }

  /**
   * The slots written since `since` (a stamp this gave), and the stamp now. Their bytes are here: a renderer's pool
   * takes them before they are let go (`taken`).
   */
  written(since: number): { slots: number[]; stamp: number } {
    const slots: number[] = [];
    for (let i = this.unsent.length - 1; i >= this.unsentAt; --i) {
      const [slot, stamp] = this.unsent[i];
      if (stamp <= since) break;
      if (this.slotStamp[slot] === stamp && this.slotData[slot] !== undefined) slots.push(slot);
    }
    slots.reverse();
    return { slots, stamp: this.stamp };
  }

  /** A slot's brick: SLOT³ bytes, x fastest (undefined once every renderer's pool has it). */
  slotBytes(slot: number): Uint8Array | undefined {
    return this.slotData[slot];
  }

  /**
   * The least and greatest values (0…1) of each of a base's cells (`cell` voxels a side, `cells` along x, y, z) where
   * a region of it is drawn finer: from that level's bricks (what tracking must bound there). Undefined where not.
   */
  cellBounds(url: string, cell: number, cells: V3): Map<number, [number, number]> | undefined {
    const image = this.images.get(url);
    if (image === undefined) return undefined;
    const out = new Map<number, [number, number]>();
    for (const [r, keys] of image.activeKeys) {
      let lo = 1;
      let hi = 0;
      for (const k of keys) {
        const h = this.bricks.get(k);
        if (h === undefined) continue;
        lo = Math.min(lo, h.lo);
        hi = Math.max(hi, h.hi);
      }
      const g = [r % image.grid[0], Math.floor(r / image.grid[0]) % image.grid[1], Math.floor(r / (image.grid[0] * image.grid[1]))];
      const a = g.map((x) => Math.floor((x * REGION) / cell));
      const b = g.map((x, k) => Math.min(cells[k], Math.ceil(Math.min((x + 1) * REGION, image.size[k]) / cell)));
      for (let z = a[2]; z < b[2]; ++z) for (let y = a[1]; y < b[1]; ++y) for (let x = a[0]; x < b[0]; ++x) out.set(x + cells[0] * (y + cells[1] * z), [lo, hi]);
    }
    return out;
  }

  /**
   * Chooses each region of an image's level for the view at rest (adaptive.ts chooseLevels): a region's error is its
   * level's voxel over the size of a pixel there; off screen, cropped away or `clear` at the base, it stays there.
   * Again only once the camera has moved a fifth of its distance, or the view's key changed. `slots`: its share of
   * the pool. `input` (the base and the look as drawn): the camera's rays are cast through it (in the background, the
   * levels waiting for them; again when the view, crop or cuts change), and the levels chosen under what they saw.
   */
  plan(url: string, view: PlanView, slots: number, clear?: (region: number) => boolean, input?: MapInput): void {
    const image = this.images.get(url);
    if (image === undefined || image.levels.length === 0) return;
    image.replan = () => this.plan(url, view, slots, clear, input);
    // The store's chunks first (the budget counts them).
    if (image.chunks === undefined) return;
    let mapNow = "";
    if (input !== undefined && this.surface) {
      mapNow = mapKey(input);
      const sig = viewSignature(view, image.size);
      if (image.map === undefined || image.map.key !== mapNow || viewMoved(image.map.view, sig)) {
        const under = image.mapping;
        if (under === undefined || under.key !== mapNow || viewMoved(under.view, sig)) void this.cast(image, input, view, mapNow, sig);
        return;
      }
    } else if (image.map !== undefined || image.mapping !== undefined) {
      // The camera alone now.
      image.map = undefined;
      image.mapping = undefined;
    }
    const map = mapNow === "" ? undefined : image.map;
    const viewKey = `${view.key}|${mapNow}`;
    const inv = view.invViewProjection;
    const un = (x: number, y: number, z: number) => {
      const w = [0, 1, 2, 3].map((r) => inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r]);
      return [w[0] / w[3], w[1] / w[3], w[2] / w[3]];
    };
    const eye = un(0, 0, -1);
    const far = un(0, 0, 1);
    const dir = far.map((x, k) => x - eye[k]);
    const len = Math.hypot(...dir);
    const wfv = view.worldFromVox;
    const { grid, size, levels } = image;
    if (image.planEye !== undefined && image.planKey === viewKey && image.plannedMap === map) {
      const moved = Math.hypot(...eye.map((x, k) => x - image.planEye![k]));
      const centre = [0, 1, 2].map((r) => wfv[r] * (size[0] / 2) + wfv[4 + r] * (size[1] / 2) + wfv[8 + r] * (size[2] / 2) + wfv[12 + r]);
      const at = Math.hypot(...eye.map((x, k) => x - centre[k]));
      if (moved < 0.2 * at) return;
    }
    image.planEye = eye;
    image.planKey = viewKey;
    // A pixel's angle at the view's centre (radians).
    const n2 = un(2 / Math.max(1, view.height), 0, 1);
    const n1 = un(2 / Math.max(1, view.height), 0, -1);
    const d2 = n2.map((x, k) => x - n1[k]);
    const cos = (dir[0] * d2[0] + dir[1] * d2[1] + dir[2] * d2[2]) / (len * Math.hypot(...d2));
    const pixelAngle = Math.acos(Math.min(1, Math.max(-1, cos)));
    const vp = view.viewProjection;
    const regions = grid[0] * grid[1] * grid[2];
    const pixel = new Float32Array(regions);
    for (let gz = 0, r = 0; gz < grid[2]; ++gz)
      for (let gy = 0; gy < grid[1]; ++gy)
        for (let gx = 0; gx < grid[0]; ++gx, ++r) {
          const c = [gx, gy, gz].map((g, k) => (g * REGION + Math.min((g + 1) * REGION, size[k])) / 2 - 0.5);
          if (c.some((x, k) => x < view.cropLo[k] - REGION || x > view.cropHi[k] + REGION)) {
            pixel[r] = Infinity;
            continue;
          }
          const w = [0, 1, 2].map((row) => wfv[row] * c[0] + wfv[4 + row] * c[1] + wfv[8 + row] * c[2] + wfv[12 + row]);
          const clip = [0, 1, 2, 3].map((row) => vp[row] * w[0] + vp[4 + row] * w[1] + vp[8 + row] * w[2] + vp[12 + row]);
          if (clip[3] <= 0 || Math.abs(clip[0] / clip[3]) > 1.3 || Math.abs(clip[1] / clip[3]) > 1.3) {
            pixel[r] = Infinity;
            continue;
          }
          pixel[r] = Math.hypot(w[0] - eye[0], w[1] - eye[1], w[2] - eye[2]) * pixelAngle;
        }
    // The base voxel's size in the world: the longest of its edges.
    const baseVoxel = Math.max(...[0, 1, 2].map((c) => Math.hypot(wfv[4 * c], wfv[4 * c + 1], wfv[4 * c + 2])));
    const voxelWorld = [baseVoxel, ...levels.map((l) => baseVoxel / Math.max(...l.scale))];
    // A region's cost at a level: the bricks the rays need of it there.
    const costs = new Map<number, number>();
    const cost = (r: number, l: number) => {
      const k = r * (MAX_LEVELS + 1) + l;
      let c = costs.get(k);
      if (c === undefined) costs.set(k, (c = this.regionBrickCount(image, r, l)));
      return c;
    };
    // The bytes it reads: the chunks of the bricks it lacks, at the levels it steps through (only its own in Complete
    // mode). A chunk another region has taken, or read lately, costs nothing.
    const reads = new Map<number, number[]>();
    const chunksOf = (r: number, l: number) => {
      const k = r * (MAX_LEVELS + 1) + l;
      let c = reads.get(k);
      if (c === undefined) {
        const set = new Set<number>();
        for (let m = this.complete ? l : image.active[r] + 1; m <= l; ++m) for (const b of this.regionBricks(image, r, m)) if (b.key !== "" && !this.bricks.has(b.key)) for (const ch of this.brickChunks(image, m, b.brick)) set.add(ch);
        reads.set(k, (c = [...set]));
      }
      return c;
    };
    const taken = new Map<number, number>();
    const counted = new Map<number, number[]>();
    let netBytes = 0;
    const bytesOf = (ch: number) => (this.recent.has(ch) ? 0 : image.chunks![Math.floor(ch / CHUNK_LEVEL)].bytes);
    const net = {
      fits: (r: number, l: number) => {
        const had = new Set(counted.get(r) ?? []);
        let add = 0;
        for (const ch of chunksOf(r, l)) if (!had.has(ch) && !taken.has(ch)) add += bytesOf(ch);
        return netBytes + add <= this.downloadBudget;
      },
      take: (r: number, l: number) => {
        for (const ch of counted.get(r) ?? []) {
          const n = (taken.get(ch) ?? 0) - 1;
          if (n > 0) taken.set(ch, n);
          else {
            taken.delete(ch);
            netBytes -= bytesOf(ch);
          }
        }
        const now = l === 0 ? [] : chunksOf(r, l);
        for (const ch of now) {
          const n = (taken.get(ch) ?? 0) + 1;
          taken.set(ch, n);
          if (n === 1) netBytes += bytesOf(ch);
        }
        counted.set(r, now);
      },
    };
    const cap = map?.cap;
    const skip = (r: number) => clear?.(r) === true || (cap !== undefined && cap[r] === 0);
    image.chosen = chooseLevels({ regions, levels: levels.length, voxelWorld, pixel, slots, cost, skip, current: image.active, grid, cap, net });
    let held = 0;
    for (let r = 0; r < regions; ++r) if (image.chosen[r] > 0) held += cost(r, image.chosen[r]);
    image.planned = { bricks: held, bytes: netBytes };
    // A new map may want other bricks of a region at the level it is drawn at.
    const mapChanged = image.plannedMap !== map;
    image.plannedMap = map;
    const plan = ++this.planNo;
    this.read = 0;
    this.readBytes = 0;
    this.plannedAt = performance.now();
    this.clearWants(image);
    const order: { r: number; px: number }[] = [];
    let changed = false;
    const refresh = new Set<number>();
    for (let r = 0; r < regions; ++r) {
      const want = image.chosen[r];
      if (want === image.active[r]) {
        const keys = image.activeKeys.get(r) ?? [];
        if (mapChanged && want > 0) {
          const now = this.regionBricks(image, r, want).map((b) => b.key);
          if (now.length !== keys.length || now.some((k, i) => k !== keys[i])) {
            refresh.add(r);
            order.push({ r, px: pixel[r] });
            continue;
          }
        }
        for (const k of keys) if (k !== "") this.bricks.get(k)!.last = plan;
        continue;
      }
      if (want < image.active[r]) {
        // Coarser: drawn at the base at once, its bricks let go.
        this.release(image.activeKeys.get(r) ?? []);
        image.activeKeys.delete(r);
        image.active[r] = 0;
        changed = true;
      }
      if (want > 0) order.push({ r, px: pixel[r] });
    }
    order.sort((a, b) => a.px - b.px);
    this.queue = this.queue.filter((q) => q.image !== image);
    image.rank = new Map(order.map((o, i) => [o.r, i]));
    for (const { r } of order) this.request(image, r, plan, refresh.has(r));
    this.poke();
    if (changed) this.changed();
    this.pump();
  }

  /**
   * What the levels of an image are chosen under: whether the camera's rays are being cast, what drawing all they saw
   * would hold, what the last plan chose (bricks, and bytes it reads), and why the rays could not be cast.
   */
  mapState(url: string): { making: boolean; cost?: MapCost; planned?: { bricks: number; bytes: number }; failed?: string; rays?: number } | undefined {
    const image = this.images.get(url);
    if (image === undefined || image.levels.length === 0) return undefined;
    if (image.map === undefined && image.mapping === undefined) return image.planned ? { making: false, planned: image.planned } : undefined;
    return { making: image.mapping !== undefined, cost: image.map?.cost, planned: image.planned, failed: image.map?.failed, rays: image.map?.rays };
  }

  /**
   * What the camera's rays saw of an image, kept as it is now (a copy: later casts do not change it), for the
   * composited image (composite.ts): its finer levels (coarsest first), and whether a brick of finer level `level`
   * (1: the coarsest finer) was marked. Undefined until rays have been cast for it.
   */
  sight(url: string): { levels: MsLevel[]; needed: (level: number, brick: V3) => boolean } | undefined {
    const image = this.images.get(url);
    const map = image?.map;
    if (image === undefined || map?.bricks === undefined) return undefined;
    // (A later cast makes new marks: these do not change.)
    const bricks = map.bricks;
    const nb = map.nb.map((g) => [...g] as V3);
    return { levels: image.levels, needed: (level, b) => bricks[level - 1].has(b[0] + nb[level - 1][0] * (b[1] + nb[level - 1][1] * b[2])) };
  }

  /** The values (0…255, x fastest, through the image's window) of finer level `level`'s box lo … hi (exclusive). */
  async readBox(url: string, level: number, lo: V3, hi: V3): Promise<Uint8Array> {
    const image = this.images.get(url);
    if (image?.client === undefined) throw new Error("the image is no longer drawn multiscale");
    await image.opened;
    const { data, size: got } = await image.client.volume(image.levels[level - 1].index, undefined, undefined, { lo, hi });
    const n = hi.map((x, k) => x - lo[k]);
    if (got.every((x, k) => x === n[k])) return data;
    // (A box the reader cut otherwise: what it gave, in place; the rest 0.)
    const out = new Uint8Array(n[0] * n[1] * n[2]);
    const m = n.map((x, k) => Math.min(x, got[k]));
    for (let z = 0; z < m[2]; ++z) for (let y = 0; y < m[1]; ++y) out.set(data.subarray(got[0] * (y + got[1] * z), got[0] * (y + got[1] * z) + m[0]), n[0] * (y + n[1] * z));
    return out;
  }

  /** The table for the images in `urls` (the order the shaders index them in), made again only when it changed. */
  table(urls: string[]): MsTable {
    const key = `${this.version}|${urls.join("\n")}`;
    if (this.tableCache?.key === key) return this.tableCache.table;
    const n = urls.length;
    const t: MsTable = { slots: new Set(), data: new Uint32Array(0), rows: 1, ms: new Int32Array(n), base: new Int32Array(n), grid: new Float32Array(3 * n).fill(1), scale: new Float32Array(3 * MAX_LEVELS * n).fill(1), off: new Float32Array(3 * MAX_LEVELS * n) };
    const images = urls.map((u) => this.images.get(u)).map((i) => (i !== undefined && i.levels.length > 0 ? i : undefined));
    let regions = 0;
    let bricks = 0;
    for (const i of images) {
      if (i === undefined) continue;
      regions += i.active.length;
      for (const keys of i.activeKeys.values()) bricks += keys.length;
    }
    t.rows = Math.max(1, Math.ceil((regions + bricks) / MS_TABLE_W));
    const data = new Uint32Array(4 * MS_TABLE_W * t.rows);
    let next = regions;
    let at = 0;
    images.forEach((i, k) => {
      if (i === undefined) return;
      t.ms[k] = 1;
      t.base[k] = at;
      t.grid.set(i.grid, 3 * k);
      i.levels.forEach((l, j) => {
        t.scale.set(l.scale, 3 * (k * MAX_LEVELS + j));
        t.off.set(l.offset, 3 * (k * MAX_LEVELS + j));
      });
      for (let r = 0; r < i.active.length; ++r, ++at) {
        const level = i.active[r];
        if (level === 0) continue;
        const keys = i.activeKeys.get(r)!;
        const g = [r % i.grid[0], Math.floor(r / i.grid[0]) % i.grid[1], Math.floor(r / (i.grid[0] * i.grid[1]))] as V3;
        const { b0, n: cnt } = regionBricks(g, i.levels[level - 1], i.size);
        data[4 * at] = level | (cnt[0] << 8) | (cnt[1] << 16) | (cnt[2] << 24);
        data[4 * at + 1] = next;
        data[4 * at + 2] = b0[0] | (b0[1] << 16);
        data[4 * at + 3] = b0[2];
        for (const kk of keys) {
          if (kk === "") {
            data[4 * next++] = MS_NONE;
            continue;
          }
          const slot = this.bricks.get(kk)!.slot;
          t.slots.add(slot);
          data[4 * next++] = slot;
        }
      }
    });
    t.data = data;
    this.tableCache = { key, table: t };
    return t;
  }

  /**
   * The slots a renderer draws with now (its table's; undefined: none): not reused for other bricks while it does, so
   * what it draws between taking tables never changes under it.
   */
  pin(owner: object, slots: Set<number> | undefined): void {
    const had = this.pins.get(owner);
    if (slots !== undefined) for (const s of slots) if (s < this.slotCount) ++this.pinCount[s];
    if (slots === undefined) this.pins.delete(owner);
    else this.pins.set(owner, slots);
    if (had !== undefined) for (const s of had) if (s < this.slotCount && this.pinCount[s] > 0 && --this.pinCount[s] === 0) this.offerSlot(s);
  }

  // -------------------------------------------------------------- inside

  private changed(): void {
    ++this.version;
    queueMicrotask(() => {
      for (const f of this.redraws) f();
      this.tell(true);
    });
  }

  /**
   * The views drawn again and the panel told, the table unchanged (levels to choose again, say). A task, not a
   * microtask: two planners asking for different maps would otherwise keep the page from ever getting on.
   */
  private poke(): void {
    setTimeout(() => {
      for (const f of this.redraws) f();
      this.tell(true);
    }, 0);
  }

  /** Casts the camera's rays for an image (in the background); then the views choose their levels again under them. */
  private async cast(image: Image, input: MapInput, view: PlanView, key: string, sig: number[]): Promise<void> {
    const token = { key, view: sig };
    image.mapping = token;
    this.plannedAt = performance.now();
    this.poke();
    const alive = () => this.images.get(image.url) === image && image.mapping === token;
    let made: ImageMap;
    try {
      const sight = await castSight(input, image.levels, { invViewProjection: view.invViewProjection, width: view.width ?? view.height, height: view.height }, { pause: () => new Promise((r) => setTimeout(r, 0)), stop: () => !alive() });
      if (sight === undefined || !alive()) return;
      const nb = image.levels.map(brickGrid);
      const needed = (l: number, b: number) => sight.bricks[l - 1].has(b);
      made = { key, view: sig, cap: sight.regionLevel, bricks: sight.bricks, nb, cost: mapCost(sight.regionLevel, image.grid, image.levels, image.size, needed), rays: sight.rays };
    } catch (e) {
      if (!alive()) return;
      // Not cast: the camera alone chooses.
      made = { key, view: sig, nb: [], failed: e instanceof Error ? e.message : String(e) };
    }
    image.map = made;
    image.mapping = undefined;
    image.replan?.();
    this.poke();
  }

  /** The store's chunks (keys) a brick of finer level `lvl` (1: the coarsest finer) reads, its apron with it. */
  private brickChunks(image: Image, lvl: number, brick: V3): number[] {
    const info = image.chunks?.[lvl - 1];
    const size = image.levels[lvl - 1].size;
    const c = info?.chunk ?? [BRICK_SIDE, BRICK_SIDE, BRICK_SIDE];
    const g = info?.grid ?? (size.map((s, k) => Math.ceil(s / c[k])) as V3);
    const lo = brick.map((b, k) => Math.floor(Math.max(0, b * BRICK_SIDE - APRON) / c[k]));
    const hi = brick.map((b, k) => Math.floor(Math.min(size[k] - 1, b * BRICK_SIDE + BRICK_SIDE + APRON - 1) / c[k]));
    const out: number[] = [];
    for (let z = lo[2]; z <= hi[2]; ++z) for (let y = lo[1]; y <= hi[1]; ++y) for (let x = lo[0]; x <= hi[0]; ++x) out.push((lvl - 1) * CHUNK_LEVEL + x + g[0] * (y + g[1] * z));
    return out;
  }

  /** A chunk read: counted as read lately (the oldest forgotten past RECENT_BYTES), and in the bytes read. */
  private readChunk(image: Image, ch: number): void {
    const had = this.recent.get(ch);
    if (had !== undefined) {
      this.recent.delete(ch);
      this.recent.set(ch, had);
      return;
    }
    const bytes = image.chunks?.[Math.floor(ch / CHUNK_LEVEL)]?.bytes ?? SLOT ** 3;
    this.recent.set(ch, bytes);
    this.recentBytes += bytes;
    this.readBytes += bytes;
    for (const [k, b] of this.recent) {
      if (this.recentBytes <= RECENT_BYTES) break;
      this.recent.delete(k);
      this.recentBytes -= b;
    }
  }

  /**
   * The listeners told of a change: at most every 500 ms (unless `now`), a change held back told when that ends, so
   * the last one (the last brick read) always is.
   */
  private tell(now = false): void {
    const t = performance.now();
    if (!now && t - this.told < 500) {
      this.tellLater ??= setTimeout(() => {
        this.tellLater = undefined;
        this.tell(true);
      }, 500 - (t - this.told));
      return;
    }
    clearTimeout(this.tellLater);
    this.tellLater = undefined;
    this.told = t;
    for (const f of this.listeners) f();
  }

  /**
   * Bricks no longer drawn by a region; `passed`: a level it has passed through on the way to a finer one (as if an
   * earlier plan wanted them, so they are reused before the pool grows: the budget counts each region's final level).
   */
  private release(keys: string[], passed = false): void {
    for (const k of keys) {
      const h = this.bricks.get(k);
      if (h === undefined) continue;
      h.refs = Math.max(0, h.refs - 1);
      if (passed) h.last = Math.min(h.last, this.planNo - 1);
      if (h.refs === 0) this.offer(k);
    }
  }

  /** What region `r` waits for (undefined: nothing), the bricks' waits counted. */
  private setWant(image: Image, r: number, w: { level: number; keys: string[] } | undefined): void {
    const had = image.want.get(r);
    if (w !== undefined) {
      for (const k of w.keys) if (k !== "") this.waits.set(k, (this.waits.get(k) ?? 0) + 1);
      image.want.set(r, w);
    } else image.want.delete(r);
    if (had === undefined) return;
    for (const k of had.keys) {
      if (k === "") continue;
      const n = (this.waits.get(k) ?? 1) - 1;
      if (n > 0) this.waits.set(k, n);
      else {
        this.waits.delete(k);
        this.offer(k);
      }
    }
  }

  private clearWants(image: Image): void {
    for (const r of [...image.want.keys()]) this.setWant(image, r, undefined);
  }

  /** Whether a brick's slot may be reused: no region draws it or waits for it, and no renderer draws with it. */
  private reusable(key: string, h: Held): boolean {
    return h.refs === 0 && !this.waits.has(key) && this.pinCount[h.slot] === 0;
  }

  /** A brick whose slot may now be reused, put with the others. */
  private offer(key: string): void {
    const h = this.bricks.get(key);
    if (h === undefined || !this.reusable(key, h)) return;
    // (Checked when taken, so a brick offered twice is harmless; past a few times the bricks, made again.)
    if (this.spare.size > 2 * this.bricks.size + 1024) {
      this.spare.clear();
      for (const [k, b] of this.bricks) if (this.reusable(k, b)) this.spare.push({ key: k, held: b, last: b.last });
      return;
    }
    this.spare.push({ key, held: h, last: h.last });
  }

  private offerSlot(slot: number): void {
    const key = this.slotKey[slot];
    if (key !== undefined && this.bricks.get(key)?.slot === slot) this.offer(key);
  }

  /** The least recently wanted brick's slot that may be reused (`older`: only one an earlier plan wanted), let go. */
  private reuse(older: boolean): number | undefined {
    for (let e = this.spare.peek(); e !== undefined; e = this.spare.peek()) {
      const h = this.bricks.get(e.key);
      if (h !== e.held || !this.reusable(e.key, h)) {
        this.spare.pop();
        continue;
      }
      if (e.last !== h.last) {
        // Wanted since it was put here: in its place again.
        this.spare.pop();
        this.spare.push({ key: e.key, held: h, last: h.last });
        continue;
      }
      if (older && h.last >= this.planNo) return undefined;
      this.spare.pop();
      this.bricks.delete(e.key);
      this.slotKey[h.slot] = undefined;
      this.slotData[h.slot] = undefined;
      return h.slot;
    }
    return undefined;
  }

  /**
   * Every brick let go (their bytes went with a renderer's pool, or the pool shrank under them): the regions drawn at
   * the base, chosen and read again. (Reads under way still come, and are kept.)
   */
  private forget(): void {
    for (const image of this.images.values()) {
      image.active.fill(0);
      image.activeKeys.clear();
      image.want.clear();
      image.planEye = undefined;
      image.plannedMap = undefined;
    }
    this.queue = [];
    this.bricks.clear();
    this.waits.clear();
    this.spare.clear();
    this.pins.clear();
    this.slotData = new Array(this.slotCount);
    this.slotStamp = new Uint32Array(this.slotCount);
    this.slotKey = new Array(this.slotCount);
    this.pinCount = new Uint16Array(this.slotCount);
    this.nextSlot = 0;
    this.unsent = [];
    this.unsentAt = 0;
    ++this.epoch;
    this.changed();
  }

  /** The bytes of slots every renderer's pool has taken, let go. */
  private dropTaken(): void {
    if (this.pools.size === 0) return;
    const upTo = Math.min(...this.pools.values());
    while (this.unsentAt < this.unsent.length && this.unsent[this.unsentAt][1] <= upTo) {
      const [slot, stamp] = this.unsent[this.unsentAt++];
      if (this.slotStamp[slot] === stamp) this.slotData[slot] = undefined;
    }
    if (this.unsentAt > 1024 && this.unsentAt * 2 > this.unsent.length) {
      this.unsent = this.unsent.slice(this.unsentAt);
      this.unsentAt = 0;
    }
  }

  /**
   * A region's bricks at a level, in the table's order: each one's place in its level and its key, or "" where the
   * surface map leaves it to the base.
   */
  private regionBricks(image: Image, r: number, level: number): { brick: V3; key: string }[] {
    const lv = image.levels[level - 1];
    const g = [r % image.grid[0], Math.floor(r / image.grid[0]) % image.grid[1], Math.floor(r / (image.grid[0] * image.grid[1]))] as V3;
    const { b0, n } = regionBricks(g, lv, image.size);
    const marks = image.map?.bricks?.[level - 1];
    const nb = image.map?.nb[level - 1];
    const out: { brick: V3; key: string }[] = [];
    for (let z = 0; z < n[2]; ++z)
      for (let y = 0; y < n[1]; ++y)
        for (let x = 0; x < n[0]; ++x) {
          const brick = [b0[0] + x, b0[1] + y, b0[2] + z] as V3;
          const needed = marks === undefined || nb === undefined || marks.has(brick[0] + nb[0] * (brick[1] + nb[1] * brick[2]));
          out.push({ brick, key: needed ? `${image.url}|${lv.index}|${brick.join(",")}` : "" });
        }
    return out;
  }

  /** How many of a region's bricks at a level the rays need (all of them without rays): `regionBricks`' keyed ones, counted without keys. */
  private regionBrickCount(image: Image, r: number, level: number): number {
    const lv = image.levels[level - 1];
    const g = [r % image.grid[0], Math.floor(r / image.grid[0]) % image.grid[1], Math.floor(r / (image.grid[0] * image.grid[1]))] as V3;
    const { b0, n } = regionBricks(g, lv, image.size);
    const marks = image.map?.bricks?.[level - 1];
    const nb = image.map?.nb[level - 1];
    if (marks === undefined || nb === undefined) return n[0] * n[1] * n[2];
    let count = 0;
    for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x) if (marks.has(b0[0] + x + nb[0] * (b0[1] + y + nb[1] * (b0[2] + z)))) ++count;
    return count;
  }

  /**
   * Asks for the bricks of a region's next level up toward the one chosen (straight to the one chosen when its bricks
   * are all held already); `same`: its own level's again (the map wants other bricks of it).
   */
  private request(image: Image, r: number, plan: number, same = false): void {
    let level = same ? image.active[r] : Math.min(image.chosen[r], image.active[r] + 1);
    if (!same && level <= image.active[r]) return;
    if (!same && image.chosen[r] > level && (this.complete || this.regionBricks(image, r, image.chosen[r]).every((b) => b.key === "" || this.bricks.has(b.key)))) level = image.chosen[r];
    const lv = image.levels[level - 1];
    const keys: string[] = [];
    const rank = image.rank.get(r) ?? 0;
    for (const { brick, key } of this.regionBricks(image, r, level)) {
      keys.push(key);
      if (key === "") continue;
      const held = this.bricks.get(key);
      if (held !== undefined) held.last = plan;
      else if (!this.reading.has(key)) {
        this.queue.push({ image, key, level: lv, lvl: level, brick, plan, rank, chunk: this.brickChunks(image, level, brick)[0], tries: 0 });
        this.queueDirty = true;
      }
    }
    this.setWant(image, r, { level, keys });
    this.activate(image);
  }

  /** Regions whose bricks are all held: drawn at their level, and the next level up asked for. */
  private activate(image: Image): void {
    let any = false;
    for (const [r, w] of image.want) {
      if (!w.keys.every((k) => k === "" || this.bricks.has(k))) continue;
      for (const k of w.keys) if (k !== "") this.bricks.get(k)!.refs++;
      this.release(image.activeKeys.get(r) ?? [], true);
      image.activeKeys.set(r, w.keys);
      image.active[r] = w.level;
      this.setWant(image, r, undefined);
      any = true;
      if (image.chosen[r] > image.active[r]) this.request(image, r, this.planNo);
    }
    if (any) this.changed();
  }

  /**
   * A slot for a new brick: one whose brick only an earlier plan wanted (the least recently wanted), else one never
   * handed out (the pool growing), else any that may be reused (`reusable`).
   */
  private slot(): number | undefined {
    const older = this.reuse(true);
    if (older !== undefined) return older;
    if (this.nextSlot < this.slotCount) return this.nextSlot++;
    return this.reuse(false);
  }

  /**
   * The queue in reading order: coarser levels first (not in Complete mode, which reads each region's own level only),
   * then a chunk at a time (every brick wanted of a chunk together, so it is downloaded once while the shared cache
   * holds it), the chunks in the order of their nearest region.
   */
  private sortQueue(): void {
    if (!this.queueDirty) return;
    this.queueDirty = false;
    const first = new Map<number, number>();
    for (const q of this.queue) first.set(q.chunk, Math.min(first.get(q.chunk) ?? Infinity, q.rank));
    const lvl = (q: Job) => (this.complete ? 0 : q.lvl);
    this.queue.sort((a, b) => lvl(a) - lvl(b) || first.get(a.chunk)! - first.get(b.chunk)! || a.chunk - b.chunk || a.rank - b.rank);
  }

  private pump(): void {
    this.sortQueue();
    while (this.reading.size < READS && this.queue.length > 0) {
      const job = this.queue.shift()!;
      if (this.bricks.has(job.key) || this.reading.has(job.key)) continue;
      const image = job.image;
      const client = image.client;
      if (this.images.get(image.url) !== image || client === undefined) continue;
      ++this.read;
      this.reading.add(job.key);
      for (const ch of this.brickChunks(image, job.lvl, job.brick)) this.readChunk(image, ch);
      const size = job.level.size;
      const lo = job.brick.map((b) => Math.max(0, b * BRICK_SIDE - APRON)) as V3;
      const hi = job.brick.map((b, k) => Math.min(size[k], b * BRICK_SIDE - APRON + SLOT)) as V3;
      // Given up after READ_TIMEOUT_MS (a download that stalled), and tried again.
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), READ_TIMEOUT_MS);
      void image.opened
        .then(() => client.volume(job.level.index, undefined, stop.signal, { lo, hi }))
        .then(({ data, size: got }) => {
          if (this.images.get(image.url) !== image) return;
          // SLOT³: the box read as it came where it is all inside the level, else edge voxels repeated where the
          // brick's apron passes the level's edge.
          const whole = got[0] === SLOT && got[1] === SLOT && got[2] === SLOT && data.length === SLOT ** 3;
          const out = whole ? data : new Uint8Array(SLOT * SLOT * SLOT);
          if (!whole) {
            const start = job.brick.map((b) => b * BRICK_SIDE - APRON);
            for (let z = 0; z < SLOT; ++z) {
              const sz = Math.min(got[2] - 1, Math.max(0, start[2] + z - lo[2]));
              for (let y = 0; y < SLOT; ++y) {
                const sy = Math.min(got[1] - 1, Math.max(0, start[1] + y - lo[1]));
                const row = (sz * got[1] + sy) * got[0];
                const to = (z * SLOT + y) * SLOT;
                for (let x = 0; x < SLOT; ++x) out[to + x] = data[row + Math.min(got[0] - 1, Math.max(0, start[0] + x - lo[0]))];
              }
            }
          }
          let min = 255;
          let max = 0;
          for (let i = 0; i < out.length; ++i) {
            const v = out[i];
            if (v < min) min = v;
            if (v > max) max = v;
          }
          if (this.bricks.has(job.key)) return;
          const slot = this.slot();
          if (slot === undefined) return;
          const stamp = ++this.stamp;
          this.slotData[slot] = out;
          this.slotStamp[slot] = stamp;
          this.slotKey[slot] = job.key;
          this.unsent.push([slot, stamp]);
          this.bricks.set(job.key, { slot, refs: 0, last: job.plan, lo: min / 255, hi: max / 255 });
          // (No longer waited for: a plan since wants others.)
          this.offer(job.key);
          this.activate(image);
        })
        .catch(() => {
          // Not read (a network error, or it stalled): tried again a little later while a region still waits for it;
          // past RETRIES, the region stays where it is. (The image let go: nothing.)
          if (this.images.get(image.url) !== image || job.tries >= RETRIES) return;
          ++this.retrying;
          setTimeout(() => {
            --this.retrying;
            if (this.images.get(image.url) === image && this.waits.has(job.key) && !this.bricks.has(job.key)) {
              this.queue.push({ ...job, tries: job.tries + 1 });
              this.queueDirty = true;
            }
            this.pump();
            this.tell(true);
          }, RETRY_MS * 4 ** job.tries);
        })
        .finally(() => {
          clearTimeout(timer);
          this.reading.delete(job.key);
          this.pump();
          for (const f of this.redraws) f();
          this.tell();
        });
    }
  }
}

/** The one this page draws with (both renderers: their bricks read once). */
export const multiscale = new Multiscale();

/**
 * A sample of image `k` at base voxel point `v` through table `t` (0…1; undefined where the region, or its brick
 * there, is drawn at the base), as `msSample` in live.ts and pathtrace.wgsl take it: the CPU's copy of the shaders' lookup (the table's
 * encoding and the pool's addressing), trilinear over the slot's bytes, for tests.
 */
export function tableSample(t: MsTable, k: number, v: V3, bytes: (slot: number) => Uint8Array | undefined): number | undefined {
  if (!t.ms[k]) return undefined;
  const g = [0, 1, 2].map((i) => t.grid[3 * k + i]);
  const c = v.map((x, i) => Math.min(g[i] - 1, Math.max(0, Math.floor((x + 0.5) / REGION))));
  const at = t.base[k] + c[0] + g[0] * (c[1] + g[1] * c[2]);
  const a = [0, 1, 2, 3].map((i) => t.data[4 * at + i]);
  const level = a[0] & 255;
  if (level === 0) return undefined;
  const li = 3 * (k * MAX_LEVELS + level - 1);
  const u = v.map((x, i) => x * t.scale[li + i] + t.off[li + i]);
  const n = [(a[0] >>> 8) & 255, (a[0] >>> 16) & 255, a[0] >>> 24];
  const b0 = [a[2] & 65535, a[2] >>> 16, a[3]];
  const b = u.map((x, i) => Math.min(n[i] - 1, Math.max(0, Math.floor((x + 0.5) / BRICK_SIDE) - b0[i])));
  const slot = t.data[4 * (a[1] + b[0] + n[0] * (b[1] + n[1] * b[2]))];
  // Left to the base by the surface map.
  if (slot === MS_NONE) return undefined;
  const data = bytes(slot);
  if (data === undefined) return undefined;
  // Within the slot: its apron, then the point (voxel centres at integers), clamped as the shaders clamp it.
  const p = u.map((x, i) => APRON + Math.min(BRICK_SIDE + APRON - 1.5, Math.max(0.5 - APRON, x - (b[i] + b0[i]) * BRICK_SIDE)));
  const f = p.map(Math.floor);
  const w = p.map((x, i) => x - f[i]);
  const at3 = (x: number, y: number, z: number) => data[(Math.min(SLOT - 1, z) * SLOT + Math.min(SLOT - 1, y)) * SLOT + Math.min(SLOT - 1, x)];
  let s = 0;
  for (let dz = 0; dz < 2; ++dz)
    for (let dy = 0; dy < 2; ++dy)
      for (let dx = 0; dx < 2; ++dx) s += (dx ? w[0] : 1 - w[0]) * (dy ? w[1] : 1 - w[1]) * (dz ? w[2] : 1 - w[2]) * at3(f[0] + dx, f[1] + dy, f[2] + dz);
  return s / 255;
}
