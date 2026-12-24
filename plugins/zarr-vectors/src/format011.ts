/**
 * Format 0.11 stores' metadata, read as 0.9's.
 *
 * 0.11.0 keeps 0.10's metadata (see ./format010.ts) and changes two things
 * in it: a long `nonempty_chunks` list is stored compressed, undone here,
 * and `links/0` is an array of its own, read by ./link_cells.ts. It also
 * marks work that was cut short, which {@link unfinishedWork} names.
 */

import { asFormat09 } from "./format010.js";

/** `encoding` of a compressed `nonempty_chunks`. */
const PRESENCE_ENCODING = "ravel_delta_zlib";

const UNSIGNED = {
  uint8: Uint8Array,
  uint16: Uint16Array,
  uint32: Uint32Array,
  uint64: BigUint64Array,
} as const;

/** Inflates `bytes`, which must come to exactly `size` bytes. */
async function inflate(bytes: Uint8Array<ArrayBuffer>, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const out = new Uint8Array(size);
  let at = 0;
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    if (at + part.length > size) throw new Error(`more than ${size} bytes`);
    out.set(part, at);
    at += part.length;
  }
  if (at !== size) throw new Error(`${at} bytes, not ${size}`);
  return out;
}

/**
 * The chunk keys a compressed `nonempty_chunks` holds. `data` is the
 * base64 of a zlib stream of little-endian integers: the chunks' indices in
 * the box at `origin` of `shape` (last axis fastest), sorted, each as the
 * step from the one before.
 */
export async function expandPresence(stored: any): Promise<string[]> {
  if (stored?.encoding !== PRESENCE_ENCODING) {
    throw new Error(`nonempty_chunks encoding ${JSON.stringify(stored?.encoding)} is not supported`);
  }
  try {
    const type = UNSIGNED[stored.dtype as keyof typeof UNSIGNED];
    if (type === undefined) throw new Error(`dtype ${JSON.stringify(stored.dtype)}`);
    const shape: number[] = stored.shape.map(Number);
    const origin: number[] = stored.origin.map(Number);
    const count = Number(stored.count);
    const packed = Uint8Array.from(atob(stored.data), (c) => c.charCodeAt(0));
    const steps = new type((await inflate(packed, count * type.BYTES_PER_ELEMENT)).buffer);
    const keys = new Array<string>(count);
    // Every index is a safe integer: the box is the store's chunk grid.
    let index = 0;
    for (let i = 0; i < count; ++i) {
      index += Number(steps[i]);
      const key = new Array<number>(shape.length);
      let rest = index;
      for (let d = shape.length - 1; d >= 0; --d) {
        key[d] = origin[d] + (rest % shape[d]);
        rest = Math.floor(rest / shape[d]);
      }
      if (rest !== 0) throw new Error(`index ${index} outside ${shape}`);
      keys[i] = key.join(".");
    }
    return keys;
  } catch (e) {
    throw new Error(`nonempty_chunks is damaged: ${e instanceof Error ? e.message : e}`);
  }
}

/** A `zarr.json` of any version this viewer reads, parsed and in 0.9's shape. */
export async function parseStoreJson(
  bytes: Uint8Array,
  parse: (text: string) => any = JSON.parse,
): Promise<any> {
  const json = asFormat09(parse(new TextDecoder().decode(bytes)));
  const stored = json?.attributes?.nonempty_chunks;
  if (stored !== null && typeof stored === "object" && !Array.isArray(stored)) {
    json.attributes.nonempty_chunks = await expandPresence(stored);
  }
  return json;
}

/** Root attributes naming work a writer has begun and not finished, and what each means for a reader. */
const UNFINISHED: Record<string, string> = {
  zarr_vectors_edit_pending:
    "an edit of this store was not finished, or is being written now; parts of what is shown may be older than " +
    "others. Opening the store for writing with zarr-vectors finishes it",
  zarr_vectors_vacuum_pending:
    "a vacuum of this store was not finished; parts of what is shown may be wrong until it is run again",
};

/** What to tell the user about work left unfinished in a store (`attributes` of its root). */
export function unfinishedWork(attributes: any): string[] {
  return Object.entries(UNFINISHED).flatMap(([key, message]) => (attributes?.[key] ? [message] : []));
}
