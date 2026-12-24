/**
 * Decoded image chunks shared by every tool that reads images with the
 * volume view's reader (Measure, Segmentation, Registration, the atlas,
 * splats and rendering on this computer), within one byte budget.
 *
 * Each tool reads in a worker of its own.  The page starts one more, the
 * image chunk worker (./image_chunk_worker.ts), and gives each tool's worker a
 * port to it ({@link withSharedChunks}): the tools' workers then ask it for
 * chunks, it reads and decodes each once and keeps them in one
 * {@link ChunkCache}, and the tools keep none of their own.  Where there is
 * no such worker (tests, a worker started without the port, or after the
 * chunk worker stopped), the readers of one worker share one cache of the
 * same budget there.
 */
import type { LevelRef } from "./volume_reader.js";
// In every worker that reads images: the reads that need a sign-in.
import "./signed_reads.js";

/** The bytes of decoded chunks kept for all the tools together. */
export const SHARED_CHUNK_BYTES = 384 * 2 ** 20;

/** What an entry costs besides its bytes (a missing chunk is kept too, as "none"). */
const ENTRY_BYTES = 64;

/**
 * Stands for a chunk the server refused (403), among chunks kept and handed
 * between workers: one of no bytes, which no stored chunk is.
 */
export const REFUSED = new Uint8Array(0);
/** One whose file is damaged: as a refused one to all but the error for an image of which nothing could be read. Told apart by its kind of array, which a message to another worker keeps. */
export const DAMAGED = new Uint8ClampedArray(0) as unknown as Uint8Array<ArrayBuffer>;
export const isDamage = (data: ArrayBufferView | undefined): boolean => data instanceof Uint8ClampedArray && data.length === 0;
export const isRefused = (data: Uint8Array | undefined): boolean => data?.byteLength === 0;

/**
 * Chunks by key, least recently used out first once past `maxBytes`.  A
 * chunk being read is read once for everyone who asks for it while it is.
 */
export class ChunkCache {
  private readonly kept = new Map<string, Uint8Array | undefined>();
  private readonly sizes = new Map<string, number>();
  private readonly pending = new Map<string, { promise: Promise<Uint8Array | undefined>; keep: boolean }>();
  private held = 0;

  constructor(readonly maxBytes = SHARED_CHUNK_BYTES) {}

  /** The bytes kept now. */
  get bytes(): number {
    return this.held;
  }

  /** How many chunks are kept now. */
  get size(): number {
    return this.kept.size;
  }

  /**
   * The chunk at `key`: kept, being read, or read now by `load`.  With
   * `keep` false it is not kept afterwards unless someone else asked for
   * it to be: a pass over every chunk of a level would otherwise push out
   * everything the other tools use.  A failed read is not kept.
   */
  get(key: string, load: () => Promise<Uint8Array | undefined>, keep = true): Promise<Uint8Array | undefined> {
    if (this.kept.has(key)) {
      const data = this.kept.get(key);
      // Used again: the newest.
      this.kept.delete(key);
      this.kept.set(key, data);
      return Promise.resolve(data);
    }
    const under = this.pending.get(key);
    if (under !== undefined) {
      under.keep ||= keep;
      return under.promise;
    }
    const entry = { promise: load(), keep };
    this.pending.set(key, entry);
    entry.promise.then(
      (data) => {
        if (this.pending.get(key) !== entry) return; // forgotten while it was read
        this.pending.delete(key);
        if (entry.keep) this.put(key, data);
      },
      () => this.pending.get(key) === entry && this.pending.delete(key),
    );
    return entry.promise;
  }

  private put(key: string, data: Uint8Array | undefined): void {
    const bytes = (data?.byteLength ?? 0) + ENTRY_BYTES;
    if (bytes > this.maxBytes) return;
    this.kept.set(key, data);
    this.sizes.set(key, bytes);
    this.held += bytes;
    for (const old of this.kept.keys()) {
      if (this.held <= this.maxBytes) break;
      this.held -= this.sizes.get(old) ?? 0;
      this.sizes.delete(old);
      this.kept.delete(old);
    }
  }

  /** Drops what is known of refused chunks, so that they are asked for again. */
  forgetRefused(): void {
    for (const [key, data] of [...this.kept]) if (isRefused(data)) this.forget(key);
  }

  /** Drops the chunks whose keys start with `prefix` (a level opened again may have been written again). */
  forget(prefix: string): void {
    for (const key of [...this.kept.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.held -= this.sizes.get(key) ?? 0;
      this.sizes.delete(key);
      this.kept.delete(key);
    }
    for (const key of [...this.pending.keys()]) if (key.startsWith(prefix)) this.pending.delete(key);
  }
}

/** A level's key: its store and array (or scale), and a hash of its metadata. */
export function levelKey(ref: LevelRef): string {
  return `${ref.kind === "precomputed" ? `${ref.url}${ref.scale.key}` : `${ref.level.url}${ref.level.path}`}|${hash(ref.stamp)}|`;
}

/** A short hash of text (FNV-1a, 32 bits), as hex. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; ++i) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

/**
 * A box inside a chunk, per array dimension, from `lo` up to (not including) `hi`; `shape`: the chunk's, and
 * `width`: the bytes of a value.
 */
export interface ChunkPart {
  lo: number[];
  hi: number[];
  shape: number[];
  width: number;
}

/** The `part` of a decoded chunk, in the array's order (the last dimension fastest), of shape `hi` − `lo` (of a refused one, itself). */
export function chunkPart(data: Uint8Array, part: ChunkPart): Uint8Array {
  if (isRefused(data)) return data;
  const { lo, hi, shape, width } = part;
  const n = hi.map((h, d) => h - lo[d]);
  const out = new Uint8Array(n.reduce((a, b) => a * b, 1) * width);
  const run = n[n.length - 1] * width;
  // Rows along the last dimension, in order.
  const rows = n.slice(0, -1).reduce((a, b) => a * b, 1);
  const at = new Array<number>(n.length - 1).fill(0);
  for (let r = 0; r < rows; ++r) {
    let src = 0;
    for (let d = 0; d < shape.length; ++d) src = src * shape[d] + lo[d] + (d < at.length ? at[d] : 0);
    out.set(data.subarray(src * width, src * width + run), r * run);
    for (let d = at.length - 1; d >= 0; --d) {
      if (++at[d] < n[d]) break;
      at[d] = 0;
    }
  }
  return out;
}

/** Where the readers of a worker get chunks from. */
export interface ChunkSource {
  /**
   * A stored chunk of a level, decoded (`raw` reads it here when this worker reads its own); with `part`, only
   * that box of it (the whole chunk is still kept).
   */
  chunk(ref: LevelRef, index: number[], keep: boolean, raw: (index: number[]) => Promise<Uint8Array | undefined>, part?: ChunkPart): Promise<Uint8Array | undefined>;
  /** Forgets a level's chunks: it is being opened again. */
  forget(ref: LevelRef): void;
}

/** Chunks read here and kept in this worker's one cache. */
export class LocalChunks implements ChunkSource {
  constructor(readonly cache = new ChunkCache()) {}

  async chunk(ref: LevelRef, index: number[], keep: boolean, raw: (index: number[]) => Promise<Uint8Array | undefined>, part?: ChunkPart) {
    const data = await this.cache.get(levelKey(ref) + index.join("."), () => raw(index), keep);
    return data === undefined || part === undefined ? data : chunkPart(data, part);
  }

  forget(ref: LevelRef): void {
    this.cache.forget(levelKey(ref));
  }
}

/** The message a tool's worker is given its port to the chunk worker by (`port` undefined: it stopped). */
export const CHUNK_PORT = "ngp-image-chunks";

/** Chunks asked of the image chunk worker over a port. */
export class RemoteChunks implements ChunkSource {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (data: Uint8Array | undefined) => void; reject: (error: Error) => void }>();

  constructor(private readonly port: MessagePort) {
    port.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      const w = this.waiting.get(msg?.id);
      if (w === undefined) return;
      this.waiting.delete(msg.id);
      if (msg.error !== undefined) w.reject(Object.assign(new Error(msg.error), { tried: msg.tried }));
      else w.resolve(msg.data ?? undefined);
    };
  }

  chunk(ref: LevelRef, index: number[], keep: boolean, _raw?: unknown, part?: ChunkPart): Promise<Uint8Array | undefined> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.port.postMessage({ type: "chunk", id, ref, index, keep, part });
    });
  }

  forget(ref: LevelRef): void {
    this.port.postMessage({ type: "forget", ref });
  }

  /** The chunk worker stopped: every read waiting on it fails (and is read here next time). */
  stop(): void {
    for (const w of this.waiting.values()) w.reject(new Error("the image chunk reader stopped"));
    this.waiting.clear();
    this.port.close();
  }
}

let local: LocalChunks | undefined;
let remote: RemoteChunks | undefined;

/** Where this worker's readers get chunks: the chunk worker when this worker was given a port to it, else here. */
export function chunkSource(): ChunkSource {
  return remote ?? (local ??= new LocalChunks());
}

/** Uses `port` to the chunk worker from now on (undefined: back to reading here). */
export function useChunkPort(port: MessagePort | undefined): void {
  remote?.stop();
  remote = port === undefined ? undefined : new RemoteChunks(port);
}

// In a tool's worker: the port comes as the first message, before the tool's own (which never see it).
if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined" && typeof addEventListener === "function") {
  addEventListener("message", (event: Event) => {
    const msg = (event as MessageEvent).data;
    if (msg?.type !== CHUNK_PORT) return;
    event.stopImmediatePropagation();
    useChunkPort(msg.port ?? undefined);
  });
}
