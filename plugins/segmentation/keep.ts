/**
 * Label volumes kept in this browser (its origin private file system,
 * OPFS) while they are drawn, so a reload or a closed tab does not lose
 * them: a folder per volume with its description and each painted chunk's
 * raw bytes, written a moment after strokes stop.  This is not saving (the
 * files stay in the browser, which may clear them when short of space);
 * Save is.
 *
 * A segmentation edited in place keeps its edited chunks here the same
 * way, with where its original is; past its memory budget the edited
 * chunks kept here are let go from memory and read back from here
 * (`readKept`) when needed.
 */
import type { ImageUse } from "@ngplatform/sdk/record";
import type { CowVolume, Original } from "./cow_volume.js";
import type { LabelArray, LabelType } from "./label_volume.js";
import { LABEL_ARRAYS, LabelVolume } from "./label_volume.js";

const ROOT = "ngplatform-label-volumes";

/** What is kept of a volume besides its chunks. */
export interface KeptInfo {
  /** Its store's file name without the extension, which its layer's source names. */
  id: string;
  name: string;
  size: [number, number, number];
  type: LabelType;
  voxelToRas: number[];
  labels: [number, { name: string; colour: string }][];
  /** The image whose values limited the tools. */
  reference?: string;
  /** When last written (ms since 1970). */
  time: number;
  chunks: number;
  /** Edited in place: the original its unedited chunks are read from. */
  original?: Original;
  /** The segmentation it began as a copy of, for the record of a save. */
  copyOf?: ImageUse;
  /** Whether its segments are coloured from the palette (see `Session.palette`). */
  palette?: boolean;
  /** Shared by the volumes it overlaps (`Session.overlap`). */
  overlap?: string;
  /** Segments no tool may change (`LabelVolume.locked`). */
  locked?: number[];
  /** Pieces of what it was made from were refused (`LabelVolume.unread`). */
  unread?: boolean;
}

type Dir = FileSystemDirectoryHandle & {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
};

async function root(): Promise<Dir | undefined> {
  try {
    const storage = navigator.storage as unknown as { getDirectory?(): Promise<FileSystemDirectoryHandle> } | undefined;
    const top = await storage?.getDirectory?.();
    return (await top?.getDirectoryHandle(ROOT, { create: true })) as Dir | undefined;
  } catch {
    return undefined;
  }
}

async function write(dir: FileSystemDirectoryHandle, name: string, data: BufferSource | string): Promise<void> {
  const file = await dir.getFileHandle(name, { create: true });
  const w = await (file as unknown as { createWritable(): Promise<{ write(d: unknown): Promise<void>; close(): Promise<void> }> }).createWritable();
  await w.write(data);
  await w.close();
}

/**
 * Writes a volume's changed chunks (and its description) into its folder;
 * resolves false where the browser keeps nothing.  Each chunk is written as
 * it is at its `versionOf` given (`versions`, in the order of `keys`), so
 * the volume knows which writes are still current.
 */
export async function keep(volume: LabelVolume, info: Omit<KeptInfo, "size" | "type" | "voxelToRas" | "time" | "chunks" | "unread" | "locked">, keys: Iterable<number>, versions?: number[]): Promise<boolean> {
  const top = await root();
  if (top === undefined) return false;
  try {
    const dir = (await top.getDirectoryHandle(info.id, { create: true })) as Dir;
    let i = 0;
    for (const key of keys) {
      const at = i++;
      const c = volume.own(key);
      // A chunk let go from memory is here already, as it is.
      if (c === undefined && volume.edited(key)) continue;
      // Changed since: the next keep writes it.
      if (versions !== undefined && volume.versionOf(key) !== versions[at]) continue;
      if (c === undefined) await dir.removeEntry(`c${key}`).catch(() => {});
      else await write(dir, `c${key}`, c.slice().buffer as ArrayBuffer);
    }
    const kept: KeptInfo = { ...info, size: volume.size, type: volume.type, voxelToRas: Array.from(volume.voxelToRas), time: Date.now(), chunks: volume.chunkCount, ...(volume.unread ? { unread: true } : {}), ...(volume.locked.size > 0 ? { locked: [...volume.locked] } : {}) };
    await write(dir, "volume.json", JSON.stringify(kept));
    return true;
  } catch {
    return false;
  }
}

/** The volumes kept in this browser, the latest first. */
export async function kept(): Promise<KeptInfo[]> {
  const top = await root();
  if (top === undefined) return [];
  const out: KeptInfo[] = [];
  try {
    for await (const [name, handle] of top.entries()) {
      if (handle.kind !== "directory") continue;
      try {
        const file = await (await (handle as FileSystemDirectoryHandle).getFileHandle("volume.json")).getFile();
        out.push(JSON.parse(await file.text()) as KeptInfo);
      } catch {
        // A folder whose description was never written: nothing to restore.
        void name;
      }
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => b.time - a.time);
}

/** A kept volume read back. */
export async function restore(info: KeptInfo): Promise<LabelVolume> {
  const top = await root();
  if (top === undefined) throw new Error("this browser keeps no files");
  const dir = (await top.getDirectoryHandle(info.id)) as Dir;
  const volume = new LabelVolume(info.size, info.type, Float64Array.from(info.voxelToRas), info.name);
  for await (const [name, handle] of dir.entries()) {
    const m = /^c(\d+)$/.exec(name);
    if (m === null || handle.kind !== "file") continue;
    const bytes = await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer();
    const Type = LABEL_ARRAYS[info.type];
    if (bytes.byteLength !== 64 ** 3 * Type.BYTES_PER_ELEMENT) continue;
    volume.putChunk(Number(m[1]), new Type(bytes));
  }
  return volume;
}

/** Reads back a volume's chunk kept here (undefined: not kept). */
export async function readKept(id: string, key: number, type: LabelType): Promise<LabelArray | undefined> {
  const top = await root();
  try {
    const dir = await top?.getDirectoryHandle(id);
    const bytes = await (await dir?.getFileHandle(`c${key}`))?.getFile().then((f) => f.arrayBuffer());
    const Type = LABEL_ARRAYS[type];
    return bytes?.byteLength === 64 ** 3 * Type.BYTES_PER_ELEMENT ? new Type(bytes) : undefined;
  } catch {
    return undefined;
  }
}

/** Puts a kept volume's edited chunks back into a volume edited in place over the same original (kept here already). */
export async function restoreInto(volume: CowVolume, info: KeptInfo): Promise<void> {
  const top = await root();
  if (top === undefined) throw new Error("this browser keeps no files");
  const dir = (await top.getDirectoryHandle(info.id)) as Dir;
  const Type = LABEL_ARRAYS[info.type];
  for await (const [name, handle] of dir.entries()) {
    const m = /^c(\d+)$/.exec(name);
    if (m === null || handle.kind !== "file") continue;
    const bytes = await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer();
    if (bytes.byteLength !== 64 ** 3 * Type.BYTES_PER_ELEMENT) continue;
    volume.restoreChunk(Number(m[1]), new Type(bytes));
  }
}

/** Forgets a kept volume. */
export async function discard(id: string): Promise<void> {
  const top = await root();
  await top?.removeEntry(id, { recursive: true }).catch(() => {});
}

/** The bytes a kept volume takes: its chunks' raw bytes (the description is small beside them). */
export function keptBytes(info: KeptInfo): number {
  return info.chunks * 64 ** 3 * LABEL_ARRAYS[info.type].BYTES_PER_ELEMENT;
}

/** How long ago `time` was, in the largest whole unit: "just now", "5 min ago", "3 h ago", "2 days ago". */
export function age(time: number, now = Date.now()): string {
  const s = Math.max(0, (now - time) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const days = Math.floor(s / 86400);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

type Storage = { persist?(): Promise<boolean>; persisted?(): Promise<boolean>; estimate?(): Promise<{ usage?: number; quota?: number }> };

let asked: Promise<boolean | undefined> | undefined;

/**
 * Asks, once a visit, that this browser keep its copies rather than clear
 * them when short of space.  Resolves true when it will, false when it
 * refused, undefined where it cannot be asked.
 */
export function persist(): Promise<boolean | undefined> {
  asked ??= (async () => {
    const storage = navigator.storage as unknown as Storage | undefined;
    if (storage?.persist === undefined) return undefined;
    try {
      if (await storage.persisted?.()) return true;
      return await storage.persist();
    } catch {
      return undefined;
    }
  })();
  return asked;
}

/** Forgets the answer, so the next `persist()` asks again (for tests). */
export function forgetPersist(): void {
  asked = undefined;
}

/** What this browser's storage for the site holds and allows, and whether it is kept for good (what is not known, left out). */
export async function storageUse(): Promise<{ usage?: number; quota?: number; persisted?: boolean }> {
  const storage = navigator.storage as unknown as Storage | undefined;
  try {
    const [estimate, persisted] = await Promise.all([storage?.estimate?.(), storage?.persisted?.()]);
    return { usage: estimate?.usage, quota: estimate?.quota, persisted };
  } catch {
    return {};
  }
}
