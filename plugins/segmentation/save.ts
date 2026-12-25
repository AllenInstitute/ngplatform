/**
 * Saving a label volume: NIfTI-1 (.nii.gz, intent "label") or an OME-Zarr
 * folder.  The OME-Zarr is written from the chunks there are, so a mask on a
 * large grid writes only what is painted (the rest is the fill value, 0);
 * NIfTI holds every voxel, so for a large grid save only the painted box
 * (`crop`), which moves the origin to the box's corner.
 */
import { gunzip } from "@ngplatform/sdk/precomputed";
import { cleanAddress, recordAttributes, type ResultRecord } from "@ngplatform/sdk/record";
import { gzip, niftiFile, niftiHeader, omeZarrMetadata } from "../registration/volume_io.js";
import { multiply4 } from "../registration/fit.js";
import type { CowVolume, Original } from "./cow_volume.js";
import { type Box, CHUNK, isEmpty, LABEL_ARRAYS, type LabelArray, type LabelType, LabelVolume, type Vec3 } from "./label_volume.js";

/** The volume cut to a box (a new volume, placed where the box is). */
export function cropped(volume: LabelVolume, box: Box): LabelVolume {
  const size = [0, 1, 2].map((k) => box.hi[k] - box.lo[k]) as [number, number, number];
  const shift = Float64Array.from([1, 0, 0, box.lo[0], 0, 1, 0, box.lo[1], 0, 0, 1, box.lo[2], 0, 0, 0, 1]);
  const out = new LabelVolume(size, volume.type, multiply4(volume.voxelToRas, shift), volume.name);
  out.load(volume.dense(box));
  return out;
}

/** Bytes a NIfTI of the whole volume would take, before compression. */
export function niftiBytes(volume: LabelVolume): number {
  return volume.size[0] * volume.size[1] * volume.size[2] * (volume.type === "uint8" ? 1 : volume.type === "uint16" ? 2 : 4) + 352;
}

export async function niftiGz(volume: LabelVolume, description = ""): Promise<Uint8Array> {
  const nii = niftiFile({ data: volume.dense(), size: volume.size, type: volume.type, voxelToRas: volume.voxelToRas }, { label: true, description: description.slice(0, 79) });
  return gzip(nii);
}

/** The most bytes of voxels `niftiParts` makes at once. */
export const SLAB_BYTES = 32 * 2 ** 20;

/**
 * A NIfTI of the volume as parts, in order: its header, then slabs of
 * whole sections (z), each at most about `slabBytes`, so a 2 GB volume is
 * never whole in memory.  `write` takes each part (to compress it and write
 * it on, see `gzipWriter`) and is waited for before the next is made.
 */
export async function niftiParts(volume: LabelVolume, description: string, write: (part: Uint8Array) => Promise<void>, progress?: (done: number, total: number) => void, slabBytes = SLAB_BYTES): Promise<void> {
  const [nx, ny, nz] = volume.size;
  await write(niftiHeader({ size: volume.size, type: volume.type, voxelToRas: volume.voxelToRas }, { label: true, description: description.slice(0, 79) }));
  const plane = nx * ny * LABEL_ARRAYS[volume.type].BYTES_PER_ELEMENT;
  const depth = Math.max(1, Math.floor(slabBytes / plane));
  for (let z = 0; z < nz; z += depth) {
    const data = volume.dense({ lo: [0, 0, z], hi: [nx, ny, Math.min(nz, z + depth)] });
    await write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    progress?.(Math.min(nz, z + depth), nz);
  }
}

/**
 * A gzipped file written as its parts come: through the browser's
 * compression into `target` (a file being written), or, with none, into a
 * Blob that `close` gives (for a download).  `abort` drops what was written.
 */
export function gzipWriter(target?: WritableStream<Uint8Array>): { write(part: Uint8Array): Promise<void>; close(): Promise<Blob | undefined>; abort(): Promise<void> } {
  const compress = new CompressionStream("gzip");
  const writer = compress.writable.getWriter();
  const parts: Uint8Array[] = [];
  const out = target
    ? compress.readable.pipeTo(target)
    : (async () => {
        const reader = compress.readable.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          parts.push(value);
        }
      })();
  // A failure is said by the next write or the close.
  out.catch(() => {});
  return {
    async write(part) {
      await writer.ready;
      await writer.write(part as Uint8Array<ArrayBuffer>);
    },
    async close() {
      await writer.close();
      await out;
      return target ? undefined : new Blob(parts as BlobPart[]);
    },
    async abort() {
      await writer.abort().catch(() => {});
      await out.catch(() => {});
    },
  };
}

/** A segment's name, colour and group, as saved. */
export interface SavedLabel {
  value: number;
  name?: string;
  colour?: string;
  group?: string;
}

/**
 * The OME-Zarr metadata of a volume's levels, with its segments' names and
 * colours as OME-NGFF's label images carry them ("image-label"; a segment's
 * group as a property too), and anything else for the group's attributes.
 */
function labelMetadata(volume: LabelVolume, description: string | undefined, labels: SavedLabel[], attributes: Record<string, unknown> = {}): Map<string, Uint8Array> {
  const files = omeZarrMetadata(volume.levels, volume.type, volume.name, { label: true, chunk: CHUNK, description });
  if (labels.length || Object.keys(attributes).length) {
    const group = JSON.parse(new TextDecoder().decode(files.get("zarr.json")));
    const rgba = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).concat(255);
    if (labels.length) {
      // (With no colour and no property, an empty image-label still says the store is a label image.)
      group.attributes.ome["image-label"] = {
        colors: labels.filter((l) => l.colour).map((l) => ({ "label-value": l.value, rgba: rgba(l.colour!) })),
        // Only the segments with something to say: a bare id is no property.
        properties: labels.filter((l) => l.name || l.group).map((l) => ({ "label-value": l.value, ...(l.name ? { name: l.name } : {}), ...(l.group ? { group: l.group } : {}) })),
      };
    }
    Object.assign(group.attributes, attributes);
    files.set("zarr.json", new TextEncoder().encode(JSON.stringify(group, null, 1)));
  }
  return files;
}

const bytesOf = (c: LabelArray) => new Uint8Array(c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength));

/**
 * An OME-Zarr (Zarr v3, gzipped chunks) of the volume's pyramid, as files
 * by path; chunks not painted are left out.  With `out.write`, each file
 * is handed to it as it is made (into a folder: the store is never whole in
 * memory), and the map returned is empty; `out.gzip` compresses (in a
 * worker); `out.attributes` go beside the group's others (its record).
 */
export async function omeZarr(
  volume: LabelVolume,
  description?: string,
  progress?: (done: number, total: number) => void,
  labels: SavedLabel[] = [],
  out?: { write?(path: string, bytes: Uint8Array): Promise<void>; gzip?(bytes: Uint8Array): Promise<Uint8Array>; attributes?: Record<string, unknown> },
): Promise<Map<string, Uint8Array>> {
  const files = labelMetadata(volume, description, labels, out?.attributes);
  const compress = out?.gzip ?? gzip;
  const write = out?.write;
  if (write !== undefined) {
    for (const [path, bytes] of files) await write(path, bytes);
    files.clear();
  }
  const todo: [number, number, number, number][] = [];
  for (let level = 0; level < volume.levels.length; ++level) {
    const seen = new Set<string>();
    for (const key of volume.keys()) {
      const [cx, cy, cz] = volume.coords(key).map((v) => v >> level);
      const id = `${cx}/${cy}/${cz}`;
      if (seen.has(id)) continue;
      seen.add(id);
      todo.push([level, cx, cy, cz]);
    }
  }
  let done = 0;
  for (const [level, cx, cy, cz] of todo) {
    const c = volume.levelChunk(level, cx, cy, cz);
    if (c !== undefined) {
      const path = `${level}/c/${cz}/${cy}/${cx}`;
      const bytes = await compress(bytesOf(c));
      if (write !== undefined) await write(path, bytes);
      else files.set(path, bytes);
    }
    progress?.(++done, todo.length);
  }
  return files;
}

// ------------------------------------------------------------ edited in place

/** What an OME-Zarr of edits records of its original: the group's attribute `ngplatform`. */
export interface EditsNote {
  edits: {
    /** Where the original is. */
    original: Original;
    size: Vec3;
    type: LabelType;
    /** Level-0 chunks edited. */
    chunks: number;
    note: string;
  };
}

/**
 * An OME-Zarr of a volume edited in place holding only its edits, as files
 * by path: the original's levels and placement, each edited chunk of level
 * 0 and each coarser chunk over edits (written even where all 0, since the
 * original may not be), and a note of where the original is.  The chunks
 * not written are the original's.
 */
export async function editsZarr(volume: CowVolume, description?: string, progress?: (done: number, total: number) => void, labels: SavedLabel[] = [], record?: ResultRecord): Promise<Map<string, Uint8Array>> {
  // Without what opens it, if it was opened with a sign-in in its address: this is a file to pass on.
  const { store, layer, source } = volume.original;
  const original: Original = { store: cleanAddress(store), layer, ...(source === undefined ? {} : { source: cleanAddress(source) }) };
  const note: EditsNote = {
    edits: {
      original,
      size: volume.size,
      type: volume.type,
      chunks: volume.chunkCount,
      note: `Only the chunks edited in ngplatform; every chunk not here is ${original.layer}'s (${original.store}). Segmentation's Open saved… edits it over the original again.`,
    },
  };
  const files = labelMetadata(volume, description, labels, record === undefined ? { ngplatform: note } : recordAttributes(record, note));
  const todo: [number, Vec3][] = [];
  for (let level = 0; level < volume.levels.length; ++level) for (const c of volume.editedChunks(level)) todo.push([level, c]);
  const zeros = new LABEL_ARRAYS[volume.type](CHUNK ** 3);
  let done = 0;
  for (const [level, [cx, cy, cz]] of todo) {
    const c = await volume.chunkAt(level, cx, cy, cz);
    files.set(`${level}/c/${cz}/${cy}/${cx}`, await gzip(bytesOf(c ?? zeros)));
    progress?.(++done, todo.length);
  }
  return files;
}

/** The chunks a block of the whole volume is read in (4 × 4 × 1: 256 × 256 × 64 voxels). */
const WHOLE_BLOCK: Vec3 = [4, 4, 1];

/**
 * The whole of a volume edited in place as an OME-Zarr, written file by
 * file (`write`): each level a block of the original at a time (its
 * chunks as they are), the chunks over edits as edited or made again;
 * chunks all 0 are left out.  Resolves the chunks written.
 */
export async function writeWhole(
  volume: CowVolume,
  write: (path: string, bytes: Uint8Array) => Promise<void>,
  options: { description?: string; labels?: SavedLabel[]; attributes?: Record<string, unknown>; progress?: (done: number, total: number) => void; cancelled?: () => boolean; gzip?: (bytes: Uint8Array) => Promise<Uint8Array> } = {},
): Promise<number> {
  const compress = options.gzip ?? gzip;
  for (const [path, bytes] of labelMetadata(volume, options.description, options.labels ?? [], options.attributes)) await write(path, bytes);
  const plan = volume.levels.map((l) => {
    const grid = l.size.map((n) => Math.ceil(n / CHUNK)) as Vec3;
    return { grid, blocks: grid.map((g, k) => Math.ceil(g / WHOLE_BLOCK[k])) as Vec3 };
  });
  const total = plan.reduce((n, p) => n + p.blocks[0] * p.blocks[1] * p.blocks[2], 0);
  let done = 0;
  let written = 0;
  for (let level = 0; level < volume.levels.length; ++level) {
    const { grid, blocks } = plan[level];
    const size = volume.levels[level].size;
    for (let bz = 0; bz < blocks[2]; ++bz) {
      for (let by = 0; by < blocks[1]; ++by) {
        for (let bx = 0; bx < blocks[0]; ++bx) {
          if (options.cancelled?.()) throw new Error("cancelled");
          const first = [bx, by, bz].map((b, k) => b * WHOLE_BLOCK[k]);
          const chunks: Vec3[] = [];
          for (let cz = first[2]; cz < Math.min(grid[2], first[2] + WHOLE_BLOCK[2]); ++cz) {
            for (let cy = first[1]; cy < Math.min(grid[1], first[1] + WHOLE_BLOCK[1]); ++cy) {
              for (let cx = first[0]; cx < Math.min(grid[0], first[0] + WHOLE_BLOCK[0]); ++cx) chunks.push([cx, cy, cz]);
            }
          }
          const lo = first.map((c) => c * CHUNK) as Vec3;
          const extent = lo.map((v, k) => Math.min(WHOLE_BLOCK[k] * CHUNK, size[k] - v)) as Vec3;
          // The original's block, read once, unless every chunk in it is over edits.
          const block = chunks.every((c) => volume.editedUnder(level, ...c)) ? undefined : await volume.readOriginal(level, lo, extent);
          for (const [cx, cy, cz] of chunks) {
            let c: LabelArray | null | undefined;
            if (volume.editedUnder(level, cx, cy, cz)) c = await volume.chunkAt(level, cx, cy, cz);
            else {
              const from = [cx * CHUNK - lo[0], cy * CHUNK - lo[1], cz * CHUNK - lo[2]] as Vec3;
              c = volume.fromBlock(block!, extent, from, from.map((v, k) => Math.min(CHUNK, extent[k] - v)) as Vec3);
            }
            if (c && !isEmpty(c)) {
              await write(`${level}/c/${cz}/${cy}/${cx}`, await compress(bytesOf(c)));
              ++written;
            }
          }
          options.progress?.(++done, total);
        }
      }
    }
  }
  return written;
}

/** Saved edits read back: their note, their segments, and their level-0 chunks by [x, y, z]. */
export interface ReadEdits {
  note: EditsNote["edits"];
  labels: SavedLabel[];
  chunks: { at: Vec3; data: LabelArray }[];
}

/**
 * Reads an OME-Zarr of edits (`editsZarr`) from its files by path within
 * it (`zarr.json`, `0/c/z/y/x`, …); only level 0's chunks are read, the
 * coarser ones are made again.  An error if it is not one.
 */
export async function readEdits(files: Map<string, Blob | Uint8Array>): Promise<ReadEdits> {
  const head = files.get("zarr.json");
  if (head === undefined) throw new Error("no zarr.json: not an OME-Zarr folder");
  const group = await readJson(head);
  const note = (group?.attributes?.ngplatform as EditsNote | undefined)?.edits;
  if (note?.original?.store === undefined) throw new Error("it holds no edits of a segmentation (Save → Edits only writes them)");
  return { note, labels: readLabels(group), chunks: await readChunks(files, note.type) };
}

const bytesIn = async (b: Blob | Uint8Array) => (b instanceof Uint8Array ? b : new Uint8Array(await b.arrayBuffer()));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readJson = async (b: Blob | Uint8Array): Promise<any> => JSON.parse(new TextDecoder().decode(await bytesIn(b)));

/** The segments' names, colours and groups a label image's metadata gives. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readLabels(group: any): SavedLabel[] {
  const label = group.attributes.ome?.["image-label"] ?? {};
  const hex = (rgba: number[]) => `#${rgba.slice(0, 3).map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  const colours = new Map<number, string>(((label.colors ?? []) as { "label-value": number; rgba: number[] }[]).map((c) => [c["label-value"], hex(c.rgba)]));
  const said = new Map(((label.properties ?? []) as { "label-value": number; name?: string; group?: string }[]).map((p) => [p["label-value"], p]));
  // (A segment with a colour and no name has no property.)
  return [...new Set([...said.keys(), ...colours.keys()])].map((value) => ({ value, name: said.get(value)?.name, colour: colours.get(value), group: said.get(value)?.group }));
}

/** Level 0's chunks among a store's files. */
async function readChunks(files: Map<string, Blob | Uint8Array>, type: LabelType): Promise<ReadEdits["chunks"]> {
  const Type = LABEL_ARRAYS[type];
  const chunks: ReadEdits["chunks"] = [];
  for (const [path, blob] of files) {
    const m = /^0\/c\/(\d+)\/(\d+)\/(\d+)$/.exec(path);
    if (m === null) continue;
    const raw = await gunzip(await bytesIn(blob));
    if (raw.byteLength !== CHUNK ** 3 * Type.BYTES_PER_ELEMENT) throw new Error(`chunk ${path} is not a ${type} chunk of 64³`);
    chunks.push({ at: [Number(m[3]), Number(m[2]), Number(m[1])], data: new Type(raw.slice().buffer as ArrayBuffer) });
  }
  return chunks;
}

// ------------------------------------------------------------ volumes over each other

/** What the `labels` group of volumes saved together says of each (its attribute `ngplatform`), to open them to edit again. */
interface OverlapNote {
  overlapping: { path: string; name: string; size: Vec3; type: LabelType; voxelToRas: number[] }[];
}

/**
 * Label volumes that overlap as one OME-Zarr, each file handed to `write`:
 * a group with OME-NGFF's `labels` group in it, and in that each volume, a
 * label image of its own.
 */
export async function overlapZarr(
  parts: { name: string; volume: LabelVolume; labels: SavedLabel[] }[],
  description: string,
  progress: (done: number, total: number) => void,
  out: { write(path: string, bytes: Uint8Array): Promise<void>; gzip?(bytes: Uint8Array): Promise<Uint8Array>; attributes?: Record<string, unknown> },
): Promise<void> {
  const group = (attributes: unknown) => new TextEncoder().encode(JSON.stringify({ zarr_format: 3, node_type: "group", attributes }, null, 1));
  const paths: string[] = [];
  for (const { name } of parts) {
    let path = name;
    for (let i = 2; paths.includes(path); ++i) path = `${name}_${i}`;
    paths.push(path);
  }
  const note: OverlapNote = { overlapping: parts.map(({ name, volume: v }, i) => ({ path: paths[i], name, size: v.size, type: v.type, voxelToRas: Array.from(v.voxelToRas) })) };
  await out.write("zarr.json", group(out.attributes ?? {}));
  await out.write("labels/zarr.json", group({ ome: { version: "0.5", labels: paths }, ngplatform: note }));
  for (const [i, { volume, labels }] of parts.entries()) {
    await omeZarr(volume, description, (done, total) => progress(i + done / total, parts.length), labels, { gzip: out.gzip, write: (path, bytes) => out.write(`labels/${paths[i]}/${path}`, bytes) });
  }
}

/** Volumes saved by `overlapZarr` read back from their files by path; undefined for any other folder. */
export async function readOverlap(files: Map<string, Blob | Uint8Array>): Promise<{ name: string; volume: LabelVolume; labels: SavedLabel[] }[] | undefined> {
  const head = files.get("labels/zarr.json");
  if (head === undefined) return undefined;
  const { overlapping } = ((await readJson(head)).attributes?.ngplatform ?? {}) as Partial<OverlapNote>;
  if (!Array.isArray(overlapping)) return undefined;
  const out = [];
  for (const { path, name, size, type, voxelToRas } of overlapping) {
    const volume = new LabelVolume(size, type, Float64Array.from(voxelToRas), name);
    const own = new Map([...files].filter(([p]) => p.startsWith(`labels/${path}/`)).map(([p, b]) => [p.slice(path.length + 8), b] as const));
    const image = own.get("zarr.json");
    if (image === undefined) throw new Error(`labels/${path} is missing`);
    for (const c of await readChunks(own, type)) {
      if (c.at.some((v, k) => v * CHUNK >= size[k])) throw new Error(`labels/${path} has a chunk outside its ${size.join(" × ")} voxels`);
      volume.putChunk(volume.key(...c.at), c.data);
    }
    out.push({ name, volume, labels: readLabels(await readJson(image)) });
  }
  return out;
}

// ------------------------------------------------------------ into a folder

/** Writes a file by its path under a folder, making the folders on the way. */
export async function writeFile(root: FileSystemDirectoryHandle, path: string, bytes: Uint8Array): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const w = await (await dir.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
  await w.write(bytes as unknown as BufferSource);
  await w.close();
}

/** A folder's listing (in the File System Access API, not yet in TypeScript's DOM types). */
interface Listed {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
}

/**
 * Removes from a store's folder what an earlier save left there and this
 * one did not write (`written`, paths within the folder).  In Zarr a chunk
 * with no file is the fill value, so a chunk now all 0 is left out of a
 * save, and its old file would bring the erased labels back; a level the
 * new pyramid does not have goes too.  Only the store's levels (folders
 * named by number) are looked in: other files in the folder are kept.
 * Resolves the files and folders removed.
 */
export async function pruneStore(root: FileSystemDirectoryHandle, written: Iterable<string>): Promise<number> {
  const files = new Set(written);
  const folders = new Set<string>();
  for (const path of files) {
    const parts = path.split("/");
    for (let k = 1; k < parts.length; ++k) folders.add(parts.slice(0, k).join("/"));
  }
  let removed = 0;
  const prune = async (dir: FileSystemDirectoryHandle, at: string): Promise<void> => {
    const entries: [string, FileSystemHandle][] = [];
    for await (const entry of (dir as unknown as Listed).entries()) entries.push(entry);
    for (const [name, handle] of entries) {
      const path = at ? `${at}/${name}` : name;
      if (at === "" && !/^\d+$/.test(name)) continue;
      const keep = handle.kind === "directory" ? folders.has(path) : files.has(path);
      if (!keep) {
        await dir.removeEntry(name, { recursive: handle.kind === "directory" });
        ++removed;
      } else if (handle.kind === "directory") await prune(handle as FileSystemDirectoryHandle, path);
    }
  };
  await prune(root, "");
  return removed;
}

/**
 * Writes a store's files by path into its folder, then removes what an
 * earlier save into the same folder left there (`pruneStore`): read back,
 * the folder holds this save and nothing older.
 */
export async function writeStore(root: FileSystemDirectoryHandle, files: Map<string, Uint8Array>): Promise<void> {
  for (const [path, bytes] of files) await writeFile(root, path, bytes);
  await pruneStore(root, files.keys());
}
