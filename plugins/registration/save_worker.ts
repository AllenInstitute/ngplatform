/**
 * Registration's worker: reads an image layer's store (OME-Zarr, a NIfTI
 * read as virtual Zarr, or a precomputed image) and writes it moved, or
 * aligns two of them by their brightness (./align.ts), off the main thread.
 *
 * In:  { type: "geometry", id, store }
 *      { type: "save", id, store, grid?, move, header, method, format, name, label, maker, record?, maxBytes }
 *      { type: "align", id, fixed: { store, move }, moving: { store, move }, model, near }
 *      { type: "cancel", id }
 * Out: { type: "geometry", id, size, voxelToRas, voxelSize, levels } (`size` and `voxelToRas` along the axes as the file has them)
 *      { type: "saved", id, files: [path, bytes][], level, voxelSize, size, written, unread }
 *      { type: "aligned", id, result, levels: { fixed, moving }, unread }
 *        (`unread`: the server refused some of the pieces read, taken as empty)
 *      { type: "progress", id, what, done, total }
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import type { Unread } from "@ngplatform/sdk/pieces";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { asStored, VolumeReader } from "../volume-view/volume_reader.js";
import { align, type AlignModel, type AlignResult, type AlignVolume, atMost, pickLevel } from "./align.js";
import { saveInBlocks, saveInSlabs } from "./blocks.js";
import { identity4, multiply4 } from "./fit.js";
import { bytesText } from "@ngplatform/sdk/format";
import { atLevel, recordAttributes, type ResultRecord } from "@ngplatform/sdk/record";
import { ARRAYS, displayWindow, ENLARGE, enlargedGrid, finestThatFits, gzip, type Method, mghFile, niftiFile, omeZarrFiles, resample, saveBytes, typed, type Volume, type VoxelType } from "./volume_io.js";

// zstd and the other codecs decode in the platform's async-computation worker.
setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

export interface SaveRequest {
  store: string;
  /**
   * Resample onto this image's grid (its finest level that fits) rather than
   * the layer's own; "enlarge": the layer's own voxels, the grid grown to
   * hold the whole moved image (Freeview's Save Volume As without "crop to
   * original volume size").
   */
  grid?: string;
  /** The layer's own RAS to where it is shown (RAS mm), row-major. */
  move: number[];
  /** Keep the voxels and write the new placement in the header, rather than resample. */
  header: boolean;
  method: Method;
  format: "nii" | "nii.gz" | "mgz" | "mgh" | "zarr";
  name: string;
  label: boolean;
  /** A NIfTI's description (the version and the tool), and an OME-Zarr's record of what it was made from, but for the level read. */
  maker: string;
  record?: ResultRecord;
  /**
   * A save in memory takes the finest level whose work (source, output,
   * file, and cubic's coefficients: `saveBytes`) needs at most this many
   * bytes; one that needs more than LIMIT times it is refused.
   */
  maxBytes: number;
  /**
   * OME-Zarr: the folder to write it into (as `name`), here, as it is
   * made; then the full resolution is saved in blocks however large it is.
   */
  folder?: FileSystemDirectoryHandle;
  folderName?: string;
  /** NIfTI and MGH: the file to write, here, slab by slab; then the full resolution is saved however large. */
  file?: FileSystemFileHandle;
}

/** An image to align: its store, and its move from where its file puts it to where it is shown (RAS mm, row-major). */
export interface AlignImage {
  store: string;
  move: number[];
}

export interface AlignRequest {
  /** The image that stays, and the one to be moved. */
  fixed: AlignImage;
  moving: AlignImage;
  model: AlignModel;
  near: boolean;
}

/** The level of an image that was compared: which (0 the finest), of how many, and its voxel's size (mm). */
export interface AlignLevel {
  level: number;
  of: number;
  voxelSize: number;
}

export interface AlignAnswer {
  result: AlignResult;
  levels: { fixed: AlignLevel; moving: AlignLevel };
  /** The server refused some of the pieces compared, taken as empty. */
  unread?: boolean;
}

/** The most voxels of an image that are compared: 256 x 256 x 256. */
const ALIGN_VOXELS = 2 ** 24;

/** An image without a coarser level is read whole and averaged down only up to this size. */
const ALIGN_BYTES = 512 * 2 ** 20;

/** An OME-Zarr's description, and its record with the level read. */
const about = (msg: SaveRequest, level: number, voxelSize: number, unread = 0) => ({
  description: `${msg.name}, moved by ngplatform registration${unread > 0 ? ", INCOMPLETE: pieces refused (403)" : ""}`,
  attributes: msg.record && recordAttributes(atLevel(msg.record, level, voxelSize)),
});

const controllers = new Map<number, AbortController>();

/** A save in memory needing more than this many times `maxBytes`, even from the coarsest level, is refused rather than run out of memory. */
const LIMIT = 4;

const levelBytes = (l: { size: number[]; type?: string }) => l.size[0] * l.size[1] * l.size[2] * (ARRAYS[(l.type ?? "uint8") as VoxelType]?.BYTES_PER_ELEMENT ?? 8);

/** The finest level (they are finest first) of at most `max` bytes, or the coarsest. */
function levelFor(levels: { size: number[]; type?: string }[], max: number): number {
  const i = levels.findIndex((l) => levelBytes(l) <= max);
  return i === -1 ? levels.length - 1 : i;
}

/** Writes files into `root`, making the folders on their paths. */
function folderWriter(root: FileSystemDirectoryHandle): (files: [string, Uint8Array][]) => Promise<void> {
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>([["", Promise.resolve(root)]]);
  const dir = (path: string): Promise<FileSystemDirectoryHandle> => {
    let d = dirs.get(path);
    if (d === undefined) {
      const at = path.lastIndexOf("/");
      d = dir(path.slice(0, Math.max(0, at))).then((parent) => parent.getDirectoryHandle(path.slice(at + 1), { create: true }));
      dirs.set(path, d);
    }
    return d;
  };
  return async (files) => {
    await Promise.all(
      files.map(async ([path, bytes]) => {
        const at = path.lastIndexOf("/");
        const writable = await (await (await dir(path.slice(0, Math.max(0, at)))).getFileHandle(path.slice(at + 1), { create: true })).createWritable();
        await writable.write(bytes as unknown as BufferSource);
        await writable.close();
      }),
    );
  };
}

/**
 * The full resolution, however large, into the folder, block by block (see
 * blocks.ts): for OME-Zarr when the full resolution is more than fits.
 */
async function saveLarge(msg: SaveRequest & { id: number }, reader: VolumeReader, levels: Awaited<ReturnType<VolumeReader["open"]>>["levels"], signal: AbortSignal): Promise<void> {
  const level = levels[0];
  const type = (level.type ?? "uint8") as VoxelType;
  if (ARRAYS[type] === undefined) throw new Error(`${type} images cannot be saved in blocks`);
  const own = { size: level.size, voxelToRas: level.voxelToRas };
  const move = Float64Array.from(msg.move);
  let grid = own;
  if (!msg.header && msg.grid === ENLARGE) grid = enlargedGrid(own, move);
  else if (!msg.header && msg.grid !== undefined) {
    const g = (await new VolumeReader().open([msg.grid], undefined, signal)).levels[0];
    grid = { size: g.size, voxelToRas: g.voxelToRas };
  }
  const unread: Unread = { count: 0 };
  // A store of that name already there (an earlier save) is not removed if this one stops.
  const fresh = !(await msg.folder!.getDirectoryHandle(msg.folderName!).then(() => true, () => false));
  const root = await msg.folder!.getDirectoryHandle(msg.folderName!, { create: true });
  try {
    await saveInBlocks(
      { size: level.size, voxelToRas: level.voxelToRas, type, read: (lo, hi) => readExact(reader, type, lo, hi, signal, unread) },
      grid,
      // Voxels kept: the image onto its own grid unmoved, the new placement written.
      msg.header ? identity4() : move,
      { method: msg.method, label: msg.label, name: msg.name, ...about(msg, 0, level.voxelSize), placement: msg.header ? multiply4(move, level.voxelToRas) : undefined },
      folderWriter(root),
      (done, total) => postMessage({ type: "progress", id: msg.id, what: "Saving in blocks", done, total }),
      signal,
    );
  } catch (e) {
    // Cancelled or failed: the partial store goes.
    if (fresh) await msg.folder!.removeEntry(msg.folderName!, { recursive: true }).catch(() => {});
    throw e;
  }
  postMessage({ type: "saved", id: msg.id, files: [], level: 0, voxelSize: level.voxelSize, size: grid.size, written: true, unread: unread.count > 0 });
}

/**
 * The full resolution, however large, into the chosen NIfTI or MGH file,
 * slab by slab (see blocks.ts), gzipped on the way for .nii.gz and .mgz.
 */
async function saveLargeFile(msg: SaveRequest & { id: number }, reader: VolumeReader, levels: Awaited<ReturnType<VolumeReader["open"]>>["levels"], signal: AbortSignal): Promise<void> {
  const level = levels[0];
  const type = (level.type ?? "uint8") as VoxelType;
  if (ARRAYS[type] === undefined) throw new Error(`${type} images cannot be saved in slabs`);
  const own = { size: level.size, voxelToRas: level.voxelToRas };
  const move = Float64Array.from(msg.move);
  let grid = own;
  if (!msg.header && msg.grid === ENLARGE) grid = enlargedGrid(own, move);
  else if (!msg.header && msg.grid !== undefined) {
    const g = (await new VolumeReader().open([msg.grid], undefined, signal)).levels[0];
    grid = { size: g.size, voxelToRas: g.voxelToRas };
  }
  const unread: Unread = { count: 0 };
  // The header's display window, from the coarsest level (the header is written before the voxels are seen).
  let window: [number, number] | undefined;
  if (!msg.label) {
    const coarse = await reader.rawVolume(levels.length - 1, signal);
    window = displayWindow(typed(coarse.type as VoxelType, coarse.data));
  }
  const writable = await msg.file!.createWritable();
  const gz = msg.format === "nii.gz" || msg.format === "mgz";
  const compress = gz ? new CompressionStream("gzip") : undefined;
  const piped = compress?.readable.pipeTo(writable);
  const writer = compress?.writable.getWriter();
  try {
    await saveInSlabs(
      { size: level.size, voxelToRas: level.voxelToRas, type, read: (lo, hi) => readExact(reader, type, lo, hi, signal, unread) },
      grid,
      msg.header ? identity4() : move,
      { method: msg.method, label: msg.label, format: /^nii/.test(msg.format) ? "nii" : "mgh", description: msg.maker, window, placement: msg.header ? multiply4(move, level.voxelToRas) : undefined },
      async (bytes) => (writer ? writer.write(bytes as unknown as BufferSource) : writable.write(bytes as unknown as BufferSource)),
      (done, total) => postMessage({ type: "progress", id: msg.id, what: "Saving in slabs", done, total }),
      signal,
    );
    if (writer) {
      await writer.close();
      await piped;
    } else await writable.close();
  } catch (e) {
    await (writer ? writer.abort(e) : writable.abort(e)).catch(() => {});
    throw e;
  }
  postMessage({ type: "saved", id: msg.id, files: [], level: 0, voxelSize: level.voxelSize, size: grid.size, written: true, unread: unread.count > 0 });
}

async function save(msg: SaveRequest & { id: number }, signal: AbortSignal): Promise<void> {
  // Progress is where a long step (resampling) stops when cancelled.
  const progress = (what: string) => (done: number, total: number) => {
    signal.throwIfAborted();
    postMessage({ type: "progress", id: msg.id, what, done, total });
  };
  const reader = new VolumeReader();
  const { levels } = await reader.open([msg.store], undefined, signal);
  const move = Float64Array.from(msg.move);
  const method = msg.label ? "nearest" : msg.method;
  // Another image's grid: its finest level that leaves half the memory for the source.
  let onto: { size: number[]; voxelToRas: Float64Array } | undefined;
  if (!msg.header && msg.grid !== undefined && msg.grid !== ENLARGE) {
    const other = await new VolumeReader().open([msg.grid], undefined, signal);
    const g = other.levels[levelFor(other.levels, msg.maxBytes / 2)];
    onto = { size: g.size, voxelToRas: g.voxelToRas };
  }
  const voxels = (s: number[]) => s[0] * s[1] * s[2];
  const output = (l: (typeof levels)[number]) => (msg.header ? l.size : msg.grid === ENLARGE ? enlargedGrid(l, move).size : (onto?.size ?? l.size));
  const needs = levels.map((l) => saveBytes(voxels(l.size), voxels(output(l)), ARRAYS[(l.type ?? "uint8") as VoxelType]?.BYTES_PER_ELEMENT ?? 8, method, msg.header));
  // More than fits, into a file or folder chosen here: the full resolution, in parts.
  if (needs[0] > msg.maxBytes && msg.format === "zarr" && msg.folder !== undefined) return saveLarge(msg, reader, levels, signal);
  if (needs[0] > msg.maxBytes && msg.format !== "zarr" && msg.file !== undefined) return saveLargeFile(msg, reader, levels, signal);
  const index = finestThatFits(needs, msg.maxBytes);
  if (needs[index] > LIMIT * msg.maxBytes) {
    throw new Error(
      `it needs about ${bytesText(needs[index])} of memory, more than the ${bytesText(LIMIT * msg.maxBytes)} a download may use. Save it into a file or folder you choose (Chrome, Edge), which writes it in parts${method === "cubic" ? ", or resample it trilinear, which needs less" : ""}`,
    );
  }
  const level = levels[index];
  const unread: Unread = { count: 0 };
  const raw = await reader.rawVolume(index, signal, progress("Reading"), unread);
  const source: Volume = { data: typed(raw.type as VoxelType, raw.data), size: raw.size, type: raw.type as VoxelType, voxelToRas: level.voxelToRas };
  let out: Volume;
  if (msg.header) {
    out = { ...source, voxelToRas: multiply4(move, source.voxelToRas) };
  } else {
    let grid = { size: source.size, voxelToRas: source.voxelToRas };
    if (msg.grid === ENLARGE) grid = enlargedGrid(source, move);
    else if (onto !== undefined) grid = { size: onto.size as [number, number, number], voxelToRas: onto.voxelToRas };
    signal.throwIfAborted();
    const data = resample(source, grid, move, method, progress("Resampling"));
    out = { data, size: grid.size, type: source.type, voxelToRas: grid.voxelToRas };
  }
  signal.throwIfAborted();
  const window = msg.label ? undefined : displayWindow(out.data);
  // Said first: a NIfTI's description holds 80 characters.
  const maker = unread.count > 0 ? `INCOMPLETE: pieces refused (403). ${msg.maker}` : msg.maker;
  postMessage({ type: "progress", id: msg.id, what: "Writing", done: 0, total: 1 });
  let files: [string, Uint8Array][];
  if (msg.format === "zarr") {
    files = [...(await omeZarrFiles(out, msg.name, { label: msg.label, window, ...about(msg, index, level.voxelSize, unread.count) }))];
  } else if (msg.format === "mgz" || msg.format === "mgh") {
    const mgh = mghFile(out);
    files = [[`image.${msg.format}`, msg.format === "mgz" ? await gzip(mgh) : mgh]];
  } else {
    const nii = niftiFile(out, { label: msg.label, window, description: maker });
    files = [[msg.format === "nii.gz" ? "image.nii.gz" : "image.nii", msg.format === "nii.gz" ? await gzip(nii) : nii]];
  }
  postMessage(
    { type: "saved", id: msg.id, files, level: index, voxelSize: level.voxelSize, size: out.size, unread: unread.count > 0 },
    { transfer: [...new Set(files.map(([, b]) => b.buffer))] as ArrayBuffer[] },
  );
}

/** Reads both images, each at its finest level of at most ALIGN_VOXELS, and aligns the moving one. */
async function alignImages(msg: AlignRequest & { id: number }, signal: AbortSignal): Promise<void> {
  const unread: Unread = { count: 0 };
  const read = async (image: AlignImage, what: string): Promise<{ volume: AlignVolume; level: AlignLevel }> => {
    const reader = new VolumeReader();
    const { levels } = await reader.open([image.store], undefined, signal);
    const i = pickLevel(levels, ALIGN_VOXELS);
    const bytes = levelBytes(levels[i]);
    if (bytes > ALIGN_BYTES) throw new Error(`the ${what} has no level small enough to compare: its coarsest is ${bytesText(bytes)}, more than ${bytesText(ALIGN_BYTES)}`);
    const raw = await reader.rawVolume(i, signal, (done, total) => {
      signal.throwIfAborted();
      postMessage({ type: "progress", id: msg.id, what: `Reading the ${what}`, done, total });
    }, unread);
    const volume = atMost({ data: typed(raw.type as VoxelType, raw.data), size: raw.size, placed: multiply4(Float64Array.from(image.move), levels[i].voxelToRas) }, ALIGN_VOXELS);
    return { volume, level: { level: i, of: levels.length, voxelSize: levels[i].voxelSize } };
  };
  const fixed = await read(msg.fixed, "image that stays");
  const moving = await read(msg.moving, "image that moves");
  const result = await align(fixed.volume, moving.volume, {
    model: msg.model,
    near: msg.near,
    progress: (done) => postMessage({ type: "progress", id: msg.id, what: "Searching", done, total: 1 }),
    // A cancel is a message: this lets it in.
    pause: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    },
  });
  signal.throwIfAborted();
  postMessage({ type: "aligned", id: msg.id, result, levels: { fixed: fixed.level, moving: moving.level }, unread: unread.count > 0 });
}

self.onmessage = (event: MessageEvent) => {
  const msg = event.data;
  if (msg.type === "cancel") {
    controllers.get(msg.id)?.abort();
    return;
  }
  const controller = new AbortController();
  controllers.set(msg.id, controller);
  const { signal } = controller;
  let work: Promise<void>;
  if (msg.type === "geometry") {
    work = new VolumeReader().open([msg.store], undefined, signal).then(({ levels }) => {
      const l = levels[0];
      const stored = asStored(l);
      postMessage({ type: "geometry", id: msg.id, size: stored.size, voxelToRas: Array.from(stored.voxelToRas), voxelSize: l.voxelSize, levels: levels.map((x) => ({ size: x.size, voxelSize: x.voxelSize })) });
    });
  } else if (msg.type === "save") {
    work = save(msg, signal);
  } else if (msg.type === "align") {
    work = alignImages(msg, signal);
  } else {
    work = Promise.reject(new Error(`unknown request ${msg.type}`));
  }
  work
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id: msg.id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(msg.id));
};

/**
 * A box of the finest level's values: 64-bit floats for types a 32-bit float
 * would round (labels above 2^24, 64-bit floats), 32-bit floats otherwise.
 */
async function readExact(reader: VolumeReader, type: VoxelType, lo: [number, number, number], hi: [number, number, number], signal: AbortSignal, unread: Unread): Promise<Float32Array | Float64Array> {
  const wide = type === "uint32" || type === "int32" || type === "float64";
  return wide ? (await reader.exactRegion(0, { lo, hi }, signal, undefined, unread)).data : (await reader.rawRegion(0, { lo, hi }, signal, undefined, unread)).data;
}
