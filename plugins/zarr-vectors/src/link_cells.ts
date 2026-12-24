/**
 * @file Packed links cells (format 0.11).
 *
 * Format 0.9 and 0.10 store the links of a level as one array per neighbour
 * offset (`links/0/0.0.0`, `links/0/0.0.+1`, ...). Format 0.11 stores one
 * array, `links/0`, whose cell holds every offset its chunk has links to,
 * each offset's bytes (a "segment") exactly as the older array's cell held
 * them:
 *
 *     payload[0] payload[1] ... payload[n-1]
 *     offsets   int8 | int16 | int32   [n, (linkWidth - 1) * rank]
 *     lengths   uint32 | uint64        [n]
 *     trailer   8 bytes: n (uint32), linkWidth - 1, rank, widths, version (uint8 each)
 *
 * all little-endian. `widths` holds the bytes per offset in bits 0-2, a flag
 * for an extra column (octree chunks) in bit 3 and the bytes per length in
 * bits 4-7. The links inside the chunk come first, so their rows start at
 * byte 0 of the cell.
 *
 * {@link PackedLinkArray.segment} gives one offset of a packed array as the
 * array it used to be, so `LevelCells` can hand it out under the old path
 * and nothing else needs to know which layout a store has.
 */

import { formatOffsets } from "./links.js";
import { AsyncLru, DECODED_BUDGET } from "./util.js";
import type { ShardIndexCache, ZarrArray, ZarrArrayRead } from "./zarr_array.js";
import { ZarrArrayReader } from "./zarr_array.js";

/** `encoding` of an array whose cells are packed this way. */
export const LINK_CELL_ENCODING = "link_segments_v1";

const VERSION = 1;
const TRAILER_BYTES = 8;
const HAS_DEPTHS = 8;

/** Byte span `[start, end)` of each segment's payload within its cell. */
export type LinkCellSpans = Map<string, readonly [number, number]>;

/** The size of a cell's directory (trailer included), from the cell's last bytes. */
function directoryBytes(tail: Uint8Array): number {
  if (tail.length < TRAILER_BYTES) {
    throw new Error(`links cell of ${tail.length} bytes is too short to hold its directory`);
  }
  const at = tail.length - TRAILER_BYTES;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const count = view.getUint32(at, true);
  const others = tail[at + 4];
  const rank = tail[at + 5];
  const widths = tail[at + 6];
  const version = tail[at + 7];
  if (version !== VERSION) {
    throw new Error(`links cell version ${version} is not supported (this viewer reads ${VERSION})`);
  }
  const offsetBytes = widths & 7;
  const lengthBytes = widths >> 4;
  if (![1, 2, 4].includes(offsetBytes) || ![4, 8].includes(lengthBytes)) {
    throw new Error(`links cell has invalid field widths 0x${widths.toString(16)}`);
  }
  const columns = others * rank + (widths & HAS_DEPTHS ? 1 : 0);
  return TRAILER_BYTES + count * (columns * offsetBytes + lengthBytes);
}

/**
 * The segments of a packed cell and where each one's payload lies.
 * `tail` is the cell, or its last bytes when they hold the whole directory;
 * `size` is the cell's length.
 */
export function linkCellSpans(tail: Uint8Array, size = tail.length): LinkCellSpans {
  const spans: LinkCellSpans = new Map();
  if (size === 0) return spans;
  const directory = directoryBytes(tail);
  if (directory > tail.length) {
    throw new Error(`links cell of ${size} bytes cannot hold its directory of ${directory}`);
  }
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const trailer = tail.length - TRAILER_BYTES;
  const count = view.getUint32(trailer, true);
  const others = tail[trailer + 4];
  const rank = tail[trailer + 5];
  const widths = tail[trailer + 6];
  const offsetBytes = widths & 7;
  const lengthBytes = widths >> 4;
  const columns = others * rank + (widths & HAS_DEPTHS ? 1 : 0);
  const offsetsAt = tail.length - directory;
  const lengthsAt = trailer - count * lengthBytes;
  const offsetAt = (i: number) => {
    const at = offsetsAt + i * offsetBytes;
    return offsetBytes === 1
      ? view.getInt8(at)
      : offsetBytes === 2
        ? view.getInt16(at, true)
        : view.getInt32(at, true);
  };
  let start = 0;
  for (let s = 0; s < count; ++s) {
    const offsets = Array.from({ length: others }, (_, k) =>
      Array.from({ length: rank }, (_, d) => offsetAt(s * columns + k * rank + d)),
    );
    const depth = widths & HAS_DEPTHS ? offsetAt((s + 1) * columns - 1) : 0;
    const name = formatOffsets(offsets) + (depth === 0 ? "" : `^${depth}`);
    const at = lengthsAt + s * lengthBytes;
    const length =
      lengthBytes === 4 ? view.getUint32(at, true) : Number(view.getBigUint64(at, true));
    if (spans.has(name)) throw new Error(`links cell names segment ${name} twice`);
    spans.set(name, [start, start + length]);
    start += length;
  }
  if (start !== size - directory) {
    throw new Error(
      `links cell payloads end at byte ${start}, its directory starts at ${size - directory}`,
    );
  }
  return spans;
}

/** A cell up to this long is read whole, in one request. */
const WHOLE_CELL_BYTES = 256 * 1024;
/** The end of a longer cell read for its directory. */
const TAIL_BYTES = 16 * 1024;

/** A cell's directory and the part of the cell kept with it: all of it, or all but the links inside the chunk. */
interface OpenCell {
  spans: LinkCellSpans;
  bytes: Uint8Array;
  /** Where in the cell `bytes` starts. */
  from: number;
}

/** Links inside the chunk: every offset is zero. */
const isIntra = (segment: string) => /^[0._]+$/.test(segment);

/** A packed links array: one stored cell a chunk, read as one array per segment. */
export class PackedLinkArray {
  private readonly packed: ZarrArrayReader;
  /** Cells opened, by chunk: every segment of a chunk is answered from one read. */
  private cells = new AsyncLru<OpenCell | undefined>(
    Infinity,
    64 * 1024 * 1024,
    (c) => 64 + (c?.bytes.byteLength ?? 0),
    DECODED_BUDGET,
  );
  private segments = new Map<string, LinkSegmentReader>();

  constructor(
    array: ZarrArray,
    read: ZarrArrayRead,
    shardIndexes: ShardIndexCache,
    private readonly wholeCellBytes = WHOLE_CELL_BYTES,
    private readonly tailBytes = TAIL_BYTES,
  ) {
    this.packed = new ZarrArrayReader(array, read, shardIndexes);
    const { segments, ...attributes } = array.attributes;
    for (const [name, own] of Object.entries<any>(segments ?? {})) {
      // Its path stays the packed array's: that is where its bytes are.
      const segment = { ...array, attributes: { ...attributes, ...own } };
      this.segments.set(
        name,
        new LinkSegmentReader(segment, read, shardIndexes, name, this.packed, (cell, signal) =>
          this.open(cell, signal),
        ),
      );
    }
  }

  /** The array's own metadata: link width, direction and so on. */
  get attributes(): Record<string, any> {
    return this.packed.array.attributes;
  }

  /** The offsets this level has links to, named as format 0.10 names their arrays. */
  get segmentNames(): string[] {
    return [...this.segments.keys()];
  }

  /** One offset's links, read like the array format 0.10 has for them; `undefined` without any. */
  segment(name: string): ZarrArrayReader | undefined {
    return this.segments.get(name);
  }

  private open(cell: ArrayLike<number>, signal?: AbortSignal): Promise<OpenCell | undefined> {
    const key = Array.prototype.join.call(cell, ".");
    return this.cells.getShared(key, signal, (shared) => this.openCell(cell, shared));
  }

  private async openCell(cell: ArrayLike<number>, signal: AbortSignal): Promise<OpenCell | undefined> {
    const { packed } = this;
    const whole = (bytes: Uint8Array | undefined): OpenCell | undefined =>
      bytes === undefined || bytes.length === 0
        ? undefined
        : { spans: linkCellSpans(bytes), bytes, from: 0 };
    const head = await packed.readCellPrefix(cell, this.wholeCellBytes, signal);
    // Compressed, or in a chunk of several cells: only read whole.
    if (head === null) return whole(await packed.readCell(cell, signal));
    if (head === undefined || head.length < this.wholeCellBytes) return whole(head);
    const size = (await packed.cellPayloadLength(cell, signal)) ?? 0;
    if (size <= head.length) return whole(head);
    // A long cell (a detailed mesh): its directory, then all but the links
    // inside the chunk, which are read by range when asked for.
    const end = async (length: number) => {
      const bytes = await packed.readCellRange(cell, size - length, length, signal);
      if (bytes == null) throw new Error(`${packed.array.path}: a cell went away while it was read`);
      return bytes;
    };
    let tail = await end(Math.min(size, this.tailBytes));
    const directory = directoryBytes(tail);
    if (directory > tail.length && directory <= size) tail = await end(directory);
    const spans = linkCellSpans(tail, size);
    const first = [...spans][0];
    const from = first !== undefined && isIntra(first[0]) ? first[1][1] : 0;
    return {
      spans,
      bytes: size - from <= tail.length ? tail.slice(tail.length - (size - from)) : await end(size - from),
      from,
    };
  }
}

/** One segment of a packed links array, read as an array of its own. */
class LinkSegmentReader extends ZarrArrayReader {
  constructor(
    array: ZarrArray,
    read: ZarrArrayRead,
    shardIndexes: ShardIndexCache,
    private readonly segment: string,
    private readonly packed: ZarrArrayReader,
    private readonly open: (
      cell: ArrayLike<number>,
      signal?: AbortSignal,
    ) => Promise<OpenCell | undefined>,
  ) {
    super(array, read, shardIndexes);
  }

  /** The links inside the chunk start the cell, so their rows can be read by byte range. */
  override get rangeAddressable(): boolean {
    return isIntra(this.segment) && super.rangeAddressable;
  }

  override async readCell(cell: ArrayLike<number>, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    const open = await this.open(cell, signal);
    const span = open?.spans.get(this.segment);
    if (open === undefined || span === undefined) return undefined;
    const [start, end] = span;
    if (start < open.from) {
      return (await this.packed.readCellRange(cell, start, end - start, signal)) ?? undefined;
    }
    // A copy: the cell is kept for its other segments.
    return open.bytes.slice(start - open.from, end - open.from);
  }

  override async cellPayloadLength(cell: ArrayLike<number>, signal?: AbortSignal): Promise<number | null> {
    if (!this.rangeAddressable) return null;
    const span = (await this.open(cell, signal))?.spans.get(this.segment);
    return span === undefined ? 0 : span[1] - span[0];
  }

  /** Not offered: bytes past the segment's end are the next one's. */
  override async readCellPrefix(): Promise<null> {
    return null;
  }
}

/** Whether an array's `zarr.json` (in 0.9's shape) is a packed links array. */
export function isPackedLinks(json: any): boolean {
  return json?.node_type === "array" && json.attributes?.encoding === LINK_CELL_ENCODING;
}
