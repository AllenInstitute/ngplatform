/**
 * Download region's worker: opens an image's store, says what a box of it
 * costs, and makes the file, off the main thread.
 *
 * In:  { type: "open", id, store }
 *      { type: "cost", id, store, level, grid, nearest, bytes, local }
 *      { type: "save", id, store, level, grid, nearest, format, voxel, window, maker, file? }
 *      { type: "cancel", id }
 * Out: { type: "opened", id, levels, window }
 *      { type: "cost", id, cost }
 *      { type: "saved", id, unread, bytes? }  (`bytes`: the file, when no `file` was given to write)
 *      { type: "progress", id, done, total }  (chunks)
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import type { Unread } from "@ngplatform/sdk/pieces";
import { niftiHeader, type VoxelType } from "@ngplatform/sdk/volume_out";
import type { Vec3 } from "@ngplatform/sdk/mat4";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { VolumeReader } from "../volume-view/volume_reader.js";
import { setDecodedCacheBytes } from "../zarr-vectors/src/util.js";
import type { SaveGrid } from "./box.js";
import { chunksMet, type Cost, MAX_DOWNLOAD, MAX_FILE, predictDownload, reachOf } from "./cost.js";
import { tiffStart } from "@ngplatform/sdk/tiff_out";
import { makeRegion, planBands, type Source } from "./region.js";

// zstd and the other codecs decode in the platform's async-computation worker.
setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));
// Each chunk is read once and kept by region.ts while it is needed: little else is.
setDecodedCacheBytes(32 * 2 ** 20);

export type Format = "nii" | "tif" | "ome.tif";

export interface OpenedLevel {
  size: Vec3;
  voxelToRas: Float64Array;
  type: VoxelType;
  /** The unit taken for one the store does not name. */
  unitAssumed?: string;
}

export interface Opened {
  /** Finest first. */
  levels: OpenedLevel[];
  /** The values shown black and white. */
  window: [number, number];
}

export interface CostRequest {
  store: string;
  level: number;
  grid: SaveGrid;
  nearest: boolean;
  /** The file's size. */
  bytes: number;
  /** The image is on this computer: nothing is downloaded. */
  local: boolean;
}

export interface SaveRequest {
  store: string;
  level: number;
  grid: SaveGrid;
  /** Values copied, not made between voxels. */
  nearest: boolean;
  format: Format;
  /** The image's name, which an OME-TIFF holds. */
  name: string;
  /** The file's voxel edges (mm). */
  voxel: Vec3;
  window: [number, number];
  maker: string;
  /** The file to write; without one it is made in memory. */
  file?: FileSystemFileHandle;
}

type Store = { reader: VolumeReader; opened: Opened };
/** The image open: kept, with the shard indexes it has read, from the cost to the save. */
let current: { store: string; open: Promise<Store> } | undefined;

function open(store: string): Promise<Store> {
  if (current?.store === store) return current.open;
  const mine = { store, open: undefined as unknown as Promise<Store> };
  mine.open = (async () => {
    // Only the chunks themselves are downloaded: what the cost was worked out from.
    const reader = new VolumeReader(undefined, undefined, 0);
    const { levels, window } = await reader.open([store], undefined);
    return { reader, opened: { levels: levels.map(({ size, voxelToRas, unitAssumed }, i) => ({ size, voxelToRas, type: reader.layout(i).type, unitAssumed })), window } };
  })();
  // Not kept when it failed: it may open next time.
  mine.open.catch(() => current === mine && (current = undefined));
  current = mine;
  return mine.open;
}

const sourceOf = ({ reader, opened }: Store, level: number): Source => ({
  size: opened.levels[level].size,
  layout: reader.layout(level),
  read: (chunks, signal, visit, unread) => reader.rawChunks(level, chunks, signal, visit, unread),
});

async function cost(msg: CostRequest, signal: AbortSignal): Promise<Cost> {
  const store = await open(msg.store);
  signal.throwIfAborted();
  const source = sourceOf(store, msg.level);
  const chunks = chunksMet(msg.grid, source.layout, source.size, reachOf(msg.nearest));
  // More pieces than are worth listing: far past the limit.
  if (chunks === undefined) return { file: msg.bytes, download: Infinity, held: Infinity };
  const said = msg.local ? 0 : await predictDownload(chunks, source.layout, (at) => store.reader.storedBytes(msg.level, at, signal));
  signal.throwIfAborted();
  const download = said ?? chunks.length * source.layout.chunkBytes;
  const fits = msg.bytes <= MAX_FILE && download <= MAX_DOWNLOAD;
  return { file: msg.bytes, download, ...(said === undefined ? { upTo: true } : {}), held: fits ? planBands(msg.grid, source, msg.nearest).held : 0 };
}

/** What comes before the voxels in the file; `missing`: said first when pieces of the image could not be read. */
function start(msg: SaveRequest, type: VoxelType, missing: boolean): Uint8Array {
  const description = missing ? `INCOMPLETE: pieces refused (403). ${msg.maker}` : msg.maker;
  const { size, voxelToShown } = msg.grid;
  return msg.format === "nii"
    ? niftiHeader({ size, type, voxelToRas: voxelToShown }, { window: msg.window, description })
    : tiffStart({ size, voxel: msg.voxel, type, window: msg.window, description, ...(msg.format === "ome.tif" ? { ome: { name: msg.name } } : {}) });
}

async function save(msg: SaveRequest, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<{ unread: boolean; bytes?: Uint8Array }> {
  const store = await open(msg.store);
  signal.throwIfAborted();
  const source = sourceOf(store, msg.level);
  const { type } = source.layout;
  const unread: Unread = { count: 0 };
  const before = start(msg, type, false).length;
  if (msg.file === undefined) {
    const { size } = msg.grid;
    const bytes = new Uint8Array(before + size[0] * size[1] * size[2] * (Number(/\d+/.exec(type)![0]) / 8));
    await makeRegion(source, msg.grid, msg.nearest, async (at, part) => bytes.set(part, before + at), progress, signal, unread);
    bytes.set(start(msg, type, unread.count > 0));
    return { unread: unread.count > 0, bytes };
  }
  const writable = await msg.file.createWritable();
  try {
    const put = (position: number, data: Uint8Array) => writable.write({ type: "write", position, data: data as unknown as BufferSource });
    await makeRegion(source, msg.grid, msg.nearest, (at, part) => put(before + at, part), progress, signal, unread);
    // Last, once it is known whether anything is missing.
    await put(0, start(msg, type, unread.count > 0));
    await writable.close();
  } catch (e) {
    // Nothing half written: what was written goes, and the empty file the save dialog made.
    await writable.abort(e).catch(() => {});
    const file = msg.file as FileSystemFileHandle & { remove?(): Promise<void> };
    if ((await file.getFile().catch(() => undefined))?.size === 0) await file.remove?.().catch(() => {});
    throw e;
  }
  return { unread: unread.count > 0 };
}

const controllers = new Map<number, AbortController>();

self.onmessage = (event: MessageEvent) => {
  const msg = event.data;
  const { id } = msg;
  if (msg.type === "cancel") {
    controllers.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  controllers.set(id, controller);
  const { signal } = controller;
  const work = async () => {
    if (msg.type === "open") postMessage({ type: "opened", id, ...(await open(msg.store)).opened });
    else if (msg.type === "cost") postMessage({ type: "cost", id, cost: await cost(msg, signal) });
    else if (msg.type === "save") {
      const { unread, bytes } = await save(msg, (done, total) => postMessage({ type: "progress", id, done, total }), signal);
      postMessage({ type: "saved", id, unread, bytes }, { transfer: bytes ? [bytes.buffer] : [] });
    } else throw new Error(`unknown request ${msg.type}`);
  };
  work()
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(id));
};
