/**
 * HDF5 files, read piece by piece: the groups, attributes and arrays asked
 * for, and no more of the file than they take (a 50 GB file opens as quickly
 * as a small one).  Written from the published format (HDF5 File Format
 * Specification, version 3).
 *
 * Read: superblocks 0 to 3 (with a user block), old and new groups (symbol
 * tables, links, links in a heap), attributes (in a heap too), numbers of
 * either byte order, enumerations (h5py's booleans), fixed and
 * variable-length strings, compound rows (by field); arrays kept compact, in
 * one piece, or in chunks indexed by a B-tree, a fixed array, one chunk or
 * none; the filters gzip, shuffle, Fletcher 32, LZF, LZ4, Zstandard and
 * Blosc; links into other files, where those are at hand.  An array too large
 * to read whole is read by the box (`slices`): only the chunks the box
 * touches are looked up and unpacked.
 * What is not read says so by name.
 */
import type { DType } from "./images/nifti.js";
import { type ByteSource, Lru } from "./images/store.js";

export type Values = Float64Array | Float32Array | BigInt64Array | BigUint64Array | Int32Array | Uint32Array | Int16Array | Uint16Array | Int8Array | Uint8Array | string[];

export interface HdfArray {
  /** [] for a single value. */
  shape: number[];
  /** Row by row (the last axis fastest). */
  values: Values;
  /** A compound array's fields, each an array of its own (`values` is then empty). */
  fields?: Map<string, Values>;
}

/** An array of numbers, read by the box. */
export interface HdfSlices {
  path: string;
  shape: number[];
  type: DType;
  /** Elements along each axis of the pieces it is stored in; none where it lies in one piece. */
  chunk?: number[];
  /**
   * The elements from `lo` up to `hi`, row by row (the last axis fastest),
   * lowest byte first; what lies past the array's edge is its fill value.
   */
  box(lo: number[], hi: number[]): Promise<Uint8Array>;
}

/** A link's object (its header's address), the path a soft link gives, or a place in another file. */
type Link = number | string | { file: string; path: string };

interface Type {
  cls: number;
  size: number;
  /** Bytes the description takes. */
  length: number;
  little: boolean;
  signed: boolean;
  /** Fixed strings: 0 ends at a nul, 1 padded with nuls, 2 with blanks. */
  pad: number;
  /** A variable-length string, rather than a sequence. */
  text: boolean;
  base?: Type;
  members?: { name: string; offset: number; type: Type }[];
  dims?: number[];
}

type Layout =
  | { kind: "compact"; bytes: Uint8Array }
  | { kind: "contiguous"; address: number; size: number }
  | { kind: "chunked"; chunk: number[]; index: { kind: "btree" | "single" | "implicit" | "fixed"; address: number; size?: number; mask?: number } };

interface Filter {
  id: number;
  name: string;
  values: number[];
}

interface Message {
  type: number;
  flags: number;
  bytes: Uint8Array;
}

/** Where a chunk is: its first element, address, stored size, and which filters it went without. */
interface StoredChunk {
  at: number[];
  address: number;
  size: number;
  mask: number;
}

/** A node of a chunk index: at level 0 the chunks, above it other nodes, each by its first chunk. */
interface ChunkNode {
  level: number;
  children: StoredChunk[];
}

/** Bytes read in order. */
class Reader {
  readonly view: DataView;
  constructor(
    readonly bytes: Uint8Array,
    private readonly file: { O: number; L: number },
    public at = 0,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u8() {
    return this.view.getUint8(this.at++);
  }
  u16() {
    return this.view.getUint16((this.at += 2) - 2, true);
  }
  u32() {
    return this.view.getUint32((this.at += 4) - 4, true);
  }
  /** An unsigned whole number of `n` bytes; all bits set (an address not there): -1. */
  uint(n: number): number {
    let v = 0;
    let all = true;
    for (let i = n - 1; i >= 0; --i) {
      const b = this.bytes[this.at + i];
      if (b !== 255) all = false;
      v = v * 256 + b;
    }
    this.at += n;
    return all && n > 1 ? -1 : v;
  }
  address() {
    return this.uint(this.file.O);
  }
  size() {
    return this.uint(this.file.L);
  }
  mark(n: number): string {
    return String.fromCharCode(...this.bytes.subarray(this.at, (this.at += n)));
  }
  take(n: number): Uint8Array {
    return this.bytes.subarray(this.at, (this.at += n));
  }
  /** Text up to a nul; `padded`: its length, nul counted, made up to a multiple of 8. */
  text(padded: boolean): string {
    const from = this.at;
    while (this.bytes[this.at] !== 0) ++this.at;
    const s = new TextDecoder().decode(this.bytes.subarray(from, this.at));
    this.at = padded ? from + 8 * Math.ceil((this.at - from + 1) / 8) : this.at + 1;
    return s;
  }
}

const SIGNATURE = "\x89HDF\r\n\x1a\n";
const PAGE = 1 << 16;
const PAGES = 512;
/** Bytes needed for whole numbers up to `n`. */
const bytesFor = (n: number) => Math.floor(Math.floor(Math.log2(n)) / 8) + 1;

export class Hdf5 {
  /** Bytes an address and a length take in this file. */
  readonly O: number = 8;
  readonly L: number = 8;
  private base = 0;
  private root = 0;
  private readonly pages = new Map<number, Promise<Uint8Array>>();
  private readonly headers = new Map<number, Promise<Message[]>>();
  private readonly links = new Map<number, Promise<Map<string, Link>>>();
  private readonly nodes = new Lru<ChunkNode>(16 << 20);
  private readonly tables = new Map<number, Promise<Map<string, StoredChunk>>>();
  /** Unpacked chunks of the arrays read by the box. */
  private readonly unpacked = new Lru<Uint8Array>(256 << 20);
  private readonly heaps = new Map<number, Promise<Map<number, Uint8Array>>>();

  private constructor(
    private readonly source: ByteSource,
    /** Another file, by the name a link gives. */
    private readonly beside: (name: string) => Promise<Hdf5 | undefined>,
  ) {}

  static async open(source: ByteSource, beside: (name: string) => Promise<Hdf5 | undefined> = () => Promise.resolve(undefined)): Promise<Hdf5> {
    const file = new Hdf5(source, beside);
    for (let at = 0; at + 8 <= source.size; at = at === 0 ? 512 : at * 2) {
      const r = new Reader(await file.raw(at, Math.min(128, source.size - at)), file);
      if (r.mark(8) !== SIGNATURE) continue;
      const version = r.u8();
      const self = file as { O: number; L: number };
      if (version <= 1) {
        r.at = 13;
        self.O = r.u8();
        self.L = r.u8();
        r.at = version === 0 ? 24 : 28;
        file.base = r.address();
        r.at += 3 * file.O;
        r.at += file.O;
        file.root = r.address();
      } else if (version <= 3) {
        self.O = r.u8();
        self.L = r.u8();
        r.u8();
        file.base = r.address();
        r.at += 2 * file.O;
        file.root = r.address();
      } else throw new Error(`an HDF5 file of a later kind (superblock ${version}) than is read (0 to 3)`);
      return file;
    }
    throw new Error("not an HDF5 file");
  }

  // ---------------------------------------------------------------- what is asked for

  /** The names in a group; undefined when there is no such group. */
  async children(path: string): Promise<string[] | undefined> {
    const at = await this.find(path);
    if (at === undefined) return (await this.outside(path))?.((file, p) => file.children(p));
    return [...(await this.linksOf(at)).keys()];
  }

  /** An object's attributes; undefined when there is no such object.  One of a kind not read is left out. */
  async attributes(path: string): Promise<Record<string, unknown> | undefined> {
    const at = await this.find(path);
    if (at === undefined) return (await this.outside(path))?.((file, p) => file.attributes(p));
    const messages = await this.header(at);
    const found = messages.filter((m) => m.type === 0x0c).map((m) => m.bytes);
    const info = messages.find((m) => m.type === 0x15);
    if (info !== undefined) {
      const r = this.reader(info.bytes, 1);
      if (r.u8() & 1) r.at += 2;
      const [heap, tree] = [r.address(), r.address()];
      if (heap !== -1) for (const id of await this.heapIds(tree, (record) => record.subarray(0, 8))) found.push(await this.heapObject(heap, id));
    }
    const out: Record<string, unknown> = {};
    for (const bytes of found) {
      const r = this.reader(bytes);
      const version = r.u8();
      const flags = r.u8();
      const sizes = [r.u16(), r.u16(), r.u16()];
      if (version === 3) r.u8();
      const [name, type, space] = sizes.map((n) => {
        const part = r.take(n);
        if (version === 1) r.at += (8 - (n % 8)) % 8;
        return part;
      });
      const title = new TextDecoder().decode(name).replace(/\0.*$/s, "");
      try {
        const t = await this.typeOf({ type: 3, flags: flags & 1 ? 2 : 0, bytes: type });
        const shape = this.shapeOf(space);
        const value = shape === undefined ? undefined : await this.decode(t, bytes.subarray(r.at), shape.reduce((a, b) => a * b, 1));
        if (value !== undefined && !(value instanceof Map)) out[title] = shape!.length === 0 ? value[0] : value;
      } catch {
        // References and the like.
      }
    }
    return out;
  }

  /** An array's shape; undefined when there is no array of this name. */
  async shape(path: string): Promise<number[] | undefined> {
    const at = await this.find(path);
    if (at === undefined) return undefined;
    const space = (await this.header(at)).find((m) => m.type === 1);
    return space && this.shapeOf(space.bytes);
  }

  /** An array, whole; undefined when there is none of this name. */
  async read(path: string): Promise<HdfArray | undefined> {
    const at = await this.find(path);
    if (at === undefined) return undefined;
    const messages = await this.header(at);
    const get = (type: number) => messages.find((m) => m.type === type);
    const [space, typed, laid] = [get(1), get(3), get(8)];
    if (space === undefined || typed === undefined || laid === undefined) return undefined;
    const shape = this.shapeOf(space.bytes);
    if (shape === undefined) return { shape: [0], values: [] };
    const type = await this.typeOf(typed);
    const count = shape.reduce((a, b) => a * b, 1);
    const layout = this.layoutOf(laid.bytes);
    const filters = get(0x0b);
    const bytes = await this.rawArray(path, shape, type.size, layout, filters === undefined ? [] : this.filtersOf(filters.bytes), this.fillOf(get(5), type.size));
    const values = await this.decode(type, bytes, count);
    return values instanceof Map ? { shape, values: [], fields: values } : { shape, values };
  }

  /** An array of numbers, to be read by the box; undefined when there is none of this name, or not of numbers. */
  async slices(path: string): Promise<HdfSlices | undefined> {
    const at = await this.find(path);
    if (at === undefined) return (await this.outside(path))?.((file, p) => file.slices(p));
    const messages = await this.header(at);
    const get = (type: number) => messages.find((m) => m.type === type);
    const [space, typed, laid] = [get(1), get(3), get(8)];
    if (space === undefined || typed === undefined || laid === undefined) return undefined;
    const shape = this.shapeOf(space.bytes);
    if (shape === undefined) return undefined;
    let stored = await this.typeOf(typed);
    if (stored.cls === 8) stored = stored.base!;
    const half = stored.cls === 1 && stored.size === 2;
    const type = ({ 1: { 2: "float32", 4: "float32", 8: "float64" }, 0: Object.fromEntries([1, 2, 4, 8].map((n) => [n, `${stored.signed ? "" : "u"}int${8 * n}`])) } as Record<number, Record<number, string>>)[stored.cls]?.[stored.size] as DType | undefined;
    if (type === undefined) return undefined;
    const { size } = stored;
    const layout = this.layoutOf(laid.bytes);
    const filters = get(0x0b) === undefined ? [] : this.filtersOf(get(0x0b)!.bytes);
    const fill = this.fillOf(get(5), size);
    const box = async (lo: number[], hi: number[]): Promise<Uint8Array> => {
      const want = hi.map((h, d) => h - lo[d]);
      const out = new Uint8Array(want.reduce((a, b) => a * b, 1) * size);
      if (fill !== undefined) for (let i = 0; i < out.length; i += size) out.set(fill, i);
      const end = hi.map((h, d) => Math.min(h, shape[d]));
      if (out.length > 0 && end.every((e, d) => e > lo[d])) {
        if (layout.kind === "chunked") await this.boxOfChunks(shape, layout, filters, size, lo, end, out, want);
        else await this.boxOfRows(shape, layout, size, lo, end, out, want);
      }
      if (!stored.little && size > 1) for (let i = 0; i < out.length; i += size) out.subarray(i, i + size).reverse();
      return half ? new Uint8Array(Float32Array.from(new Uint16Array(out.buffer), halfFloat).buffer) : out;
    };
    return { path, shape, type, chunk: layout.kind === "chunked" ? layout.chunk : undefined, box };
  }

  /** A box of an array that lies in one piece: its rows, those that touch as one. */
  private async boxOfRows(shape: number[], layout: Exclude<Layout, { kind: "chunked" }>, size: number, lo: number[], end: number[], out: Uint8Array, want: number[]): Promise<void> {
    if (layout.kind === "contiguous" && layout.address === -1) return;
    const rank = shape.length;
    // From the axis `d` on, whole rows of the array are whole rows of the box.
    let d = rank;
    while (d > 0 && (d === rank || (lo[d] === 0 && end[d] === shape[d] && want[d] === shape[d]))) --d;
    const inner = shape.slice(d + 1).reduce((a, b) => a * b, 1) * size;
    const strides = shape.map((_, k) => shape.slice(k + 1).reduce((a, b) => a * b, 1) * size);
    const outStrides = want.map((_, k) => want.slice(k + 1).reduce((a, b) => a * b, 1) * size);
    const length = (rank === 0 ? 1 : end[d] - lo[d]) * inner;
    const jobs: (() => Promise<void>)[] = [];
    const walk = (k: number, from: number, to: number) => {
      if (k >= d) {
        const start = from + (rank === 0 ? 0 : lo[d] * strides[d]);
        jobs.push(async () => out.set(layout.kind === "compact" ? layout.bytes.subarray(start, start + length) : await this.data(layout.address + start, length), to));
        return;
      }
      for (let i = lo[k]; i < end[k]; ++i) walk(k + 1, from + i * strides[k], to + (i - lo[k]) * outStrides[k]);
    };
    walk(0, 0, 0);
    await inTurn(jobs);
  }

  private async boxOfChunks(shape: number[], layout: Layout & { kind: "chunked" }, filters: Filter[], size: number, lo: number[], end: number[], out: Uint8Array, want: number[]): Promise<void> {
    if (layout.index.address === -1) return;
    const { chunk } = layout;
    const chunkBytes = chunk.reduce((a, b) => a * b, 1) * size;
    const jobs: (() => Promise<void>)[] = [];
    const at = lo.map((l, d) => Math.floor(l / chunk[d]) * chunk[d]);
    const first = [...at];
    for (;;) {
      const here = [...at];
      jobs.push(async () => {
        const c = await this.chunkAt(shape, layout, chunkBytes, here);
        if (c === undefined || c.address === -1) return;
        const bytes = await this.unpacked.get(String(c.address), async () => undo(await this.data(c.address, c.size), filters, c.mask, chunkBytes, size), (b) => b.byteLength);
        const from = here.map((h, d) => Math.max(h, lo[d]));
        const n = from.map((f, d) => Math.min(here[d] + chunk[d], end[d]) - f);
        copyBox(bytes, chunk, from.map((f, d) => f - here[d]), out, want, from.map((f, d) => f - lo[d]), n, size);
      });
      let d = at.length - 1;
      while (d >= 0 && (at[d] += chunk[d]) >= end[d]) {
        at[d] = first[d];
        --d;
      }
      if (d < 0) break;
    }
    await inTurn(jobs);
  }

  /** The chunk whose first element is `at`; undefined where nothing was written. */
  private async chunkAt(shape: number[], layout: Layout & { kind: "chunked" }, chunkBytes: number, at: number[]): Promise<StoredChunk | undefined> {
    const { index } = layout;
    if (index.kind !== "btree") {
      let table = this.tables.get(index.address);
      if (table === undefined) {
        table = (async () => {
          const out = new Map<string, StoredChunk>();
          for await (const c of this.chunks(shape, layout, chunkBytes)) out.set(c.at.join(), c);
          return out;
        })();
        this.tables.set(index.address, table);
      }
      return (await table).get(at.join());
    }
    // Down the tree, to the last chunk that does not come after it.
    let address = index.address;
    for (;;) {
      const node = await this.nodes.get(String(address), () => this.chunkNode(address, shape.length), (n) => 64 * n.children.length + 64);
      let [low, high] = [0, node.children.length];
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (inOrder(node.children[middle].at, at) <= 0) low = middle;
        else high = middle;
      }
      const c = node.children[low];
      if (c === undefined || inOrder(c.at, at) > 0) return undefined;
      if (node.level === 0) return inOrder(c.at, at) === 0 ? c : undefined;
      address = c.address;
    }
  }

  /** What is found at a path past a link into another file. */
  private async outside(path: string): Promise<(<T>(ask: (file: Hdf5, path: string) => Promise<T | undefined>) => Promise<T | undefined>) | undefined> {
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    for (let i = 0; i < parts.length; ++i) {
      const group = await this.find(parts.slice(0, i).join("/"));
      if (group === undefined) return undefined;
      const link = (await this.linksOf(group)).get(parts[i]);
      if (typeof link !== "object") continue;
      const file = await this.beside(link.file);
      return file === undefined ? undefined : (ask) => ask(file, [link.path, ...parts.slice(i + 1)].join("/"));
    }
    return undefined;
  }

  /** Bytes of an array's own, not kept as metadata's are. */
  private data(address: number, length: number): Promise<Uint8Array> {
    const at = address + this.base;
    if (at < 0 || at + length > this.source.size) throw new Error("the HDF5 file is cut short, or damaged");
    return this.source.read(at, at + length);
  }

  // ---------------------------------------------------------------- the file

  /** Bytes at an address, read in pages that are kept: metadata lies in small pieces close together. */
  private async raw(address: number, length: number): Promise<Uint8Array> {
    const at = address + this.base;
    if (at < 0 || at + length > this.source.size) throw new Error("the HDF5 file is cut short, or damaged");
    if (length > 4 * PAGE) return this.source.read(at, at + length);
    const [first, last] = [Math.floor(at / PAGE), Math.floor((at + Math.max(1, length) - 1) / PAGE)];
    const pages: Uint8Array[] = [];
    for (let p = first; p <= last; ++p) {
      let page = this.pages.get(p);
      if (page !== undefined) this.pages.delete(p);
      else page = this.source.read(p * PAGE, Math.min(this.source.size, (p + 1) * PAGE));
      this.pages.set(p, page);
      if (this.pages.size > PAGES) this.pages.delete(this.pages.keys().next().value!);
      pages.push(await page);
    }
    if (first === last) return pages[0].subarray(at - first * PAGE, at - first * PAGE + length);
    const out = new Uint8Array(length);
    pages.forEach((page, i) => {
      const start = (first + i) * PAGE - at;
      out.set(page.subarray(Math.max(0, -start), Math.min(page.length, length - start)), Math.max(0, start));
    });
    return out;
  }

  private reader(bytes: Uint8Array, at = 0): Reader {
    return new Reader(bytes, this, at);
  }

  /** The object at a path: its header's address. */
  private async find(path: string, depth = 0): Promise<number | undefined> {
    if (depth > 16) return undefined;
    let at = this.root;
    const parts = path.split("/").filter((p) => p !== "" && p !== ".");
    for (let i = 0; i < parts.length; ++i) {
      const link = (await this.linksOf(at)).get(parts[i]);
      if (link === undefined) return undefined;
      if (typeof link === "number") at = link;
      else if (typeof link === "object") return undefined;
      else {
        // A soft link: a path, from here or from the top.
        const to = await this.find(link.startsWith("/") ? link : [...parts.slice(0, i), link].join("/"), depth + 1);
        if (to === undefined) return undefined;
        at = to;
      }
    }
    return at;
  }

  private header(address: number): Promise<Message[]> {
    let found = this.headers.get(address);
    if (found === undefined) this.headers.set(address, (found = this.readHeader(address)));
    return found;
  }

  private async readHeader(address: number): Promise<Message[]> {
    const start = this.reader(await this.raw(address, 32).catch(() => this.raw(address, 16)));
    const out: Message[] = [];
    const blocks: { at: number; size: number }[] = [];
    if (start.mark(4) === "OHDR") {
      start.u8();
      const flags = start.u8();
      if (flags & 0x20) start.at += 16;
      if (flags & 0x10) start.at += 4;
      const size = start.uint(1 << (flags & 3));
      blocks.push({ at: address + start.at, size });
      for (let b = 0; b < blocks.length; ++b) {
        const r = this.reader(await this.raw(blocks[b].at, blocks[b].size));
        const head = flags & 4 ? 6 : 4;
        while (r.at + head <= r.bytes.length) {
          const type = r.u8();
          const length = r.u16();
          const messageFlags = r.u8();
          if (flags & 4) r.at += 2;
          const bytes = r.take(length);
          // A continuation holds its own mark before and checksum after.
          if (type === 0x10) {
            const c = this.reader(bytes);
            blocks.push({ at: c.address() + 4, size: c.size() - 8 });
          } else out.push({ type, flags: messageFlags, bytes });
        }
      }
      return out;
    }
    start.at = 0;
    if (start.u8() !== 1) throw new Error("the HDF5 file has an object whose header is not known");
    start.u8();
    const count = start.u16();
    start.u32();
    blocks.push({ at: address + 16, size: start.u32() });
    let seen = 0;
    for (let b = 0; b < blocks.length; ++b) {
      const r = this.reader(await this.raw(blocks[b].at, blocks[b].size));
      while (r.at + 8 <= r.bytes.length && seen < count) {
        const type = r.u16();
        const length = r.u16();
        const flags = r.u8();
        r.at += 3;
        const bytes = r.take(length);
        ++seen;
        if (type === 0x10) {
          const c = this.reader(bytes);
          blocks.push({ at: c.address(), size: c.size() });
        } else out.push({ type, flags, bytes });
      }
    }
    return out;
  }

  /** A group's links, by name. */
  private linksOf(address: number): Promise<Map<string, Link>> {
    let found = this.links.get(address);
    if (found === undefined) this.links.set(address, (found = this.readLinks(address)));
    return found;
  }

  private async readLinks(address: number): Promise<Map<string, Link>> {
    const out = new Map<string, Link>();
    const add = (bytes: Uint8Array) => {
      const r = this.reader(bytes, 1);
      const flags = r.u8();
      const type = flags & 8 ? r.u8() : 0;
      if (flags & 4) r.at += 8;
      if (flags & 16) r.at += 1;
      const name = new TextDecoder().decode(r.take(r.uint(1 << (flags & 3))));
      if (type === 0) out.set(name, r.address());
      else if (type === 1) out.set(name, new TextDecoder().decode(r.take(r.u16())));
      else if (type === 64) {
        r.at += 3;
        out.set(name, { file: r.text(false), path: r.text(false) });
      }
    };
    for (const m of await this.header(address)) {
      if (m.type === 6) add(m.bytes);
      else if (m.type === 2) {
        const r = this.reader(m.bytes, 1);
        if (r.u8() & 1) r.at += 8;
        const [heap, tree] = [r.address(), r.address()];
        if (heap !== -1) for (const id of await this.heapIds(tree, (record) => record.subarray(4, 11))) add(await this.heapObject(heap, id));
      } else if (m.type === 0x11) {
        const r = this.reader(m.bytes);
        const tree = r.address();
        const heap = this.reader(await this.raw(r.address(), 8 + 2 * this.L + this.O), 8);
        const size = heap.size();
        heap.size();
        const names = this.reader(await this.raw(heap.address(), size));
        for await (const node of this.groupNodes(tree)) {
          const s = this.reader(await this.raw(node, 8), 6);
          const count = s.u16();
          const entries = this.reader(await this.raw(node + 8, count * (2 * this.O + 24)));
          for (let i = 0; i < count; ++i) {
            entries.at = i * (2 * this.O + 24);
            names.at = entries.address();
            const name = names.text(false);
            const object = entries.address();
            // Cached as a soft link: the path it gives is in the heap too.
            if (entries.u32() === 2) {
              entries.u32();
              names.at = entries.u32();
              out.set(name, names.text(false));
            } else out.set(name, object);
          }
        }
      }
    }
    return out;
  }

  /** The symbol table nodes under a group's B-tree. */
  private async *groupNodes(address: number): AsyncGenerator<number> {
    const head = this.reader(await this.raw(address, 8 + 2 * this.O));
    if (head.mark(4) !== "TREE") throw new Error("the HDF5 file has a group whose index is damaged");
    head.u8();
    const level = head.u8();
    const count = head.u16();
    const r = this.reader(await this.raw(address + 8 + 2 * this.O, count * (this.L + this.O) + this.L));
    for (let i = 0; i < count; ++i) {
      r.at += this.L;
      const child = r.address();
      if (level > 0) yield* this.groupNodes(child);
      else yield child;
    }
  }

  // ---------------------------------------------------------------- heaps

  /** The heap ids in a version 2 B-tree's records (many links or attributes). */
  private async heapIds(address: number, idOf: (record: Uint8Array) => Uint8Array): Promise<Uint8Array[]> {
    const { O, L } = this;
    const h = this.reader(await this.raw(address, 22 + O + L), 6);
    const nodeSize = h.u32();
    const recordSize = h.u16();
    const depth = h.u16();
    h.at += 2;
    const root = h.address();
    const rootCount = h.u16();
    // What a pointer to a node at each depth takes: the counts are as wide as the most there can be.
    const most = [Math.floor((nodeSize - 10) / recordSize)];
    const total = [most[0]];
    const width = [0];
    for (let d = 1; d <= depth; ++d) {
      width[d] = O + bytesFor(most[d - 1]) + (d > 1 ? bytesFor(total[d - 1]) : 0);
      most[d] = Math.floor((nodeSize - 10 - width[d]) / (recordSize + width[d]));
      total[d] = (most[d] + 1) * total[d - 1] + most[d];
    }
    const out: Uint8Array[] = [];
    const walk = async (at: number, count: number, d: number): Promise<void> => {
      const r = this.reader(await this.raw(at, nodeSize), 6);
      for (let i = 0; i < count; ++i) out.push(idOf(r.take(recordSize)));
      if (d === 0) return;
      for (let i = 0; i <= count; ++i) {
        const child = r.address();
        const n = r.uint(bytesFor(most[d - 1]));
        if (d > 1) r.at += bytesFor(total[d - 1]);
        await walk(child, n, d - 1);
      }
    };
    if (root !== -1) await walk(root, rootCount, depth);
    return out;
  }

  /** An object in a fractal heap. */
  private async heapObject(address: number, id: Uint8Array): Promise<Uint8Array> {
    const { O, L } = this;
    const kind = (id[0] >> 4) & 3;
    if (kind === 2) return id.subarray(1, 2 + (id[0] & 15));
    const h = this.reader(await this.raw(address, 22 + 12 * L + 3 * O), 7);
    const filtered = h.u16();
    h.u8();
    const mostManaged = h.u32();
    h.at += L + O + L + O + 8 * L;
    const tableWidth = h.u16();
    const first = h.size();
    const mostDirect = h.size();
    const bits = h.u16();
    h.u16();
    const root = h.address();
    const rows = h.u16();
    if (kind !== 0 || filtered !== 0) throw new Error("the HDF5 file keeps names in a way that is not read (a filtered heap)");
    const offsetBytes = Math.ceil(bits / 8);
    const r = this.reader(id, 1);
    const offset = r.uint(offsetBytes);
    const length = r.uint(Math.min(bytesFor(mostDirect), bytesFor(mostManaged)));
    const sizeOf = (row: number) => (row < 2 ? first : first * 2 ** (row - 1));
    const directRows = Math.log2(mostDirect) - Math.log2(first) + 2;
    // Down through the indirect blocks to the block that holds the offset.
    let block = root;
    let start = 0;
    let n = rows;
    while (n > 0) {
      let row = 0;
      let at = start;
      while (row < n && offset >= at + tableWidth * sizeOf(row)) at += tableWidth * sizeOf(row++);
      if (row >= n) throw new Error("the HDF5 file has a damaged heap");
      const column = Math.floor((offset - at) / sizeOf(row));
      const pointer = this.reader(await this.raw(block + 5 + O + offsetBytes + (row * tableWidth + column) * O, O));
      block = pointer.address();
      start = at + column * sizeOf(row);
      n = row < directRows ? 0 : Math.log2(sizeOf(row)) - Math.log2(first * tableWidth) + 1;
    }
    return this.raw(block + offset - start, length);
  }

  /** The objects of a global heap collection (variable-length values), by index. */
  private collection(address: number): Promise<Map<number, Uint8Array>> {
    let found = this.heaps.get(address);
    if (found === undefined) {
      found = (async () => {
        const size = this.reader(await this.raw(address, 8 + this.L), 8).size();
        const r = this.reader(await this.raw(address, size), 8 + this.L);
        const out = new Map<number, Uint8Array>();
        while (r.at + 8 + this.L <= size) {
          const index = r.u16();
          r.at += 6;
          const length = r.size();
          if (index === 0) break;
          out.set(index, r.bytes.subarray(r.at, r.at + length));
          r.at += 8 * Math.ceil(length / 8);
        }
        return out;
      })();
      this.heaps.set(address, found);
      if (this.heaps.size > 256) this.heaps.delete(this.heaps.keys().next().value!);
    }
    return found;
  }

  // ---------------------------------------------------------------- descriptions

  /** A dataspace's shape: [] for one value, undefined for none. */
  private shapeOf(bytes: Uint8Array): number[] | undefined {
    const r = this.reader(bytes);
    const version = r.u8();
    const rank = r.u8();
    r.u8();
    if (version === 1) r.at += 5;
    else if (r.u8() === 2) return undefined;
    return Array.from({ length: rank }, () => r.size());
  }

  private async typeOf(message: Message): Promise<Type> {
    if ((message.flags & 2) === 0) return this.parseType(message.bytes);
    // A type kept as an object of its own (committed), named by where it is.
    const r = this.reader(message.bytes);
    const version = r.u8();
    const kind = r.u8();
    if (version === 3 && kind === 1) throw new Error("the HDF5 file keeps a type in a way that is not read (a shared message)");
    if (version === 1) r.at += 6;
    const own = (await this.header(r.address())).find((m) => m.type === 3);
    if (own === undefined) throw new Error("the HDF5 file names a type that is not there");
    return this.typeOf(own);
  }

  private parseType(bytes: Uint8Array): Type {
    const r = this.reader(bytes);
    const head = r.u8();
    const [cls, version] = [head & 15, head >> 4];
    const bits = r.u8() | (r.u8() << 8) | (r.u8() << 16);
    const size = r.u32();
    const type: Type = { cls, size, length: 8, little: (bits & 1) === 0, signed: (bits & 8) !== 0, pad: bits & 15, text: false };
    const below = () => {
      const t = this.parseType(bytes.subarray(r.at));
      r.at += t.length;
      return t;
    };
    switch (cls) {
      case 0:
      case 4:
        r.at += 4;
        break;
      case 1:
        r.at += 12;
        break;
      case 2:
        r.at += 2;
        break;
      case 5:
        r.at += bits & 255;
        break;
      case 6:
        type.members = Array.from({ length: bits & 0xffff }, () => {
          const name = r.text(version < 3);
          const offset = version < 3 ? r.u32() : r.uint(bytesFor(Math.max(1, size)));
          let dims: number[] = [];
          if (version === 1) {
            const rank = r.u8();
            r.at += 11;
            dims = Array.from({ length: 4 }, () => r.u32()).slice(0, rank);
          }
          const own = below();
          return { name, offset, type: dims.length === 0 ? own : { ...own, cls: 10, size: own.size * dims.reduce((a, b) => a * b, 1), base: own, dims } };
        });
        break;
      case 8:
        type.base = below();
        for (let i = 0; i < (bits & 0xffff); ++i) r.text(version < 3);
        r.at += (bits & 0xffff) * type.base.size;
        break;
      case 9:
        type.text = (bits & 15) === 1;
        type.base = below();
        break;
      case 10: {
        const rank = r.u8();
        if (version < 3) r.at += 3;
        type.dims = Array.from({ length: rank }, () => r.u32());
        if (version < 3) r.at += 4 * rank;
        type.base = below();
        break;
      }
    }
    type.length = r.at;
    return type;
  }

  private layoutOf(bytes: Uint8Array): Layout {
    const r = this.reader(bytes);
    const version = r.u8();
    if (version < 3) {
      const rank = r.u8();
      const cls = r.u8();
      r.at += 5;
      const address = cls === 0 ? -1 : r.address();
      const dims = Array.from({ length: rank }, () => r.u32());
      if (cls === 2) return { kind: "chunked", chunk: dims.slice(0, -1), index: { kind: "btree", address } };
      if (cls === 1) return { kind: "contiguous", address, size: -1 };
      return { kind: "compact", bytes: r.take(r.u32()) };
    }
    const cls = r.u8();
    if (cls === 0) return { kind: "compact", bytes: r.take(r.u16()) };
    if (cls === 1) return { kind: "contiguous", address: r.address(), size: r.size() };
    if (cls !== 2) throw new Error("the HDF5 file keeps an array in other files (a virtual dataset), which is not read");
    if (version === 3) {
      const rank = r.u8();
      const address = r.address();
      return { kind: "chunked", chunk: Array.from({ length: rank }, () => r.u32()).slice(0, -1), index: { kind: "btree", address } };
    }
    const flags = r.u8();
    const rank = r.u8();
    const width = r.u8();
    const chunk = Array.from({ length: rank }, () => r.uint(width)).slice(0, -1);
    const index = r.u8();
    if (index === 1) {
      const [size, mask] = flags & 2 ? [r.size(), r.u32()] : [undefined, 0];
      return { kind: "chunked", chunk, index: { kind: "single", address: r.address(), size, mask } };
    }
    if (index === 2) return { kind: "chunked", chunk, index: { kind: "implicit", address: r.address() } };
    if (index === 3) {
      r.u8();
      return { kind: "chunked", chunk, index: { kind: "fixed", address: r.address() } };
    }
    throw new Error("the HDF5 file has an array that can grow, indexed in the newest way, which is not read yet (save it with h5py's usual settings)");
  }

  private filtersOf(bytes: Uint8Array): Filter[] {
    const r = this.reader(bytes);
    const version = r.u8();
    const count = r.u8();
    if (version === 1) r.at += 6;
    return Array.from({ length: count }, () => {
      const id = r.u16();
      const named = version === 1 || id >= 256 ? r.u16() : 0;
      r.u16();
      const n = r.u16();
      const name = new TextDecoder().decode(r.take(named)).replace(/\0.*$/s, "");
      const values = Array.from({ length: n }, () => r.u32());
      if (version === 1 && n % 2 === 1) r.at += 4;
      return { id, name, values };
    });
  }

  /** One element's bytes where nothing was written; undefined: zeros. */
  private fillOf(message: Message | undefined, size: number): Uint8Array | undefined {
    if (message === undefined) return undefined;
    const r = this.reader(message.bytes);
    const version = r.u8();
    if (version === 3) {
      if ((r.u8() & 0x20) === 0) return undefined;
    } else {
      r.at += 2;
      if (r.u8() === 0) return undefined;
    }
    if (r.at + 4 > r.bytes.length) return undefined;
    const n = r.u32();
    const value = r.take(n);
    return n === size && value.some((b) => b !== 0) ? value : undefined;
  }

  // ---------------------------------------------------------------- arrays

  /** An array's bytes, its elements row by row. */
  private async rawArray(path: string, shape: number[], size: number, layout: Layout, filters: Filter[], fill: Uint8Array | undefined): Promise<Uint8Array> {
    const count = shape.reduce((a, b) => a * b, 1);
    if (count * size > 4e9) throw new Error(`${path} is ${(count * size / 1e9).toFixed(1)} GB, more than is read at once`);
    if (layout.kind === "compact") return layout.bytes;
    const blank = () => {
      const out = new Uint8Array(count * size);
      if (fill !== undefined) for (let i = 0; i < count; ++i) out.set(fill, i * size);
      return out;
    };
    if (layout.kind === "contiguous") return layout.address === -1 || count === 0 ? blank() : this.raw(layout.address, count * size);
    const out = blank();
    if (layout.index.address === -1 || count === 0) return out;
    const { chunk } = layout;
    const chunkBytes = chunk.reduce((a, b) => a * b, 1) * size;
    // A few at a time: their bytes are read and undone side by side.
    const waiting = new Set<Promise<void>>();
    for await (const c of this.chunks(shape, layout, chunkBytes)) {
      if (c.address === -1 || c.at.some((a, d) => a >= shape[d])) continue;
      const work: Promise<void> = (async () => {
        const stored = await this.raw(c.address, c.size);
        put(await undo(stored, filters, c.mask, chunkBytes, size), chunk, c.at, out, shape, size);
      })();
      const kept = work.finally(() => waiting.delete(kept));
      waiting.add(kept);
      if (waiting.size >= 16) await Promise.race(waiting);
    }
    await Promise.all(waiting);
    return out;
  }

  /** Where each chunk is: its first element, address, stored size, and which filters it went without. */
  private async *chunks(shape: number[], layout: Layout & { kind: "chunked" }, chunkBytes: number): AsyncGenerator<StoredChunk> {
    const { chunk, index } = layout;
    const rank = shape.length;
    if (index.kind === "btree") {
      yield* this.chunkNodes(index.address, rank);
      return;
    }
    const grid = shape.map((n, d) => Math.ceil(n / chunk[d]));
    const at = (i: number) => {
      const out = new Array<number>(rank);
      for (let d = rank - 1; d >= 0; --d) {
        out[d] = (i % grid[d]) * chunk[d];
        i = Math.floor(i / grid[d]);
      }
      return out;
    };
    const count = grid.reduce((a, b) => a * b, 1);
    if (index.kind === "single") {
      yield { at: at(0), address: index.address, size: index.size ?? chunkBytes, mask: index.mask ?? 0 };
      return;
    }
    if (index.kind === "implicit") {
      for (let i = 0; i < count; ++i) yield { at: at(i), address: index.address + i * chunkBytes, size: chunkBytes, mask: 0 };
      return;
    }
    // A fixed array: the chunks' addresses in order, in pages past a number of them.
    const { O, L } = this;
    const h = this.reader(await this.raw(index.address, 8 + L + O), 5);
    const filtered = h.u8() === 1;
    const width = h.u8();
    const perPage = 2 ** h.u8();
    const entries = h.size();
    const block = h.address();
    if (block === -1) return;
    const paged = entries > perPage;
    let from = block + 6 + O;
    if (paged) from += Math.ceil(Math.ceil(entries / perPage) / 8) + 4;
    for (let first = 0; first < count; first += perPage) {
      const n = Math.min(perPage, entries - first);
      const r = this.reader(await this.raw(from + (paged ? (first / perPage) * (perPage * width + 4) : 0), n * width));
      for (let i = 0; i < n && first + i < count; ++i) {
        const address = r.address();
        const size = filtered ? r.uint(width - O - 4) : chunkBytes;
        yield { at: at(first + i), address, size, mask: filtered ? r.u32() : 0 };
      }
    }
  }

  private async *chunkNodes(address: number, rank: number): AsyncGenerator<StoredChunk> {
    const node = await this.chunkNode(address, rank);
    for (const c of node.children) {
      if (node.level > 0) yield* this.chunkNodes(c.address, rank);
      else yield c;
    }
  }

  private async chunkNode(address: number, rank: number): Promise<ChunkNode> {
    const head = this.reader(await this.raw(address, 8));
    if (head.mark(4) !== "TREE") throw new Error("the HDF5 file has an array whose index is damaged");
    head.u8();
    const level = head.u8();
    const count = head.u16();
    const r = this.reader(await this.raw(address + 8 + 2 * this.O, count * (16 + 8 * rank + this.O)));
    const children = Array.from({ length: count }, () => {
      const size = r.u32();
      const mask = r.u32();
      const at = Array.from({ length: rank }, () => r.uint(8));
      r.at += 8;
      return { at, address: r.address(), size, mask };
    });
    return { level, children };
  }

  /** Values from their bytes. */
  private async decode(type: Type, bytes: Uint8Array, count: number): Promise<Values | Map<string, Values>> {
    if (type.cls === 6) {
      const out = new Map<string, Values>();
      for (const m of type.members!) {
        const own = new Uint8Array(count * m.type.size);
        for (let i = 0; i < count; ++i) own.set(bytes.subarray(i * type.size + m.offset, i * type.size + m.offset + m.type.size), i * m.type.size);
        // A field of a kind not read is left out; the others are.
        const values = await this.decode(m.type, own, count).catch(() => undefined);
        if (values !== undefined && !(values instanceof Map)) out.set(m.name, values);
      }
      return out;
    }
    if (type.cls === 8) return this.decode(type.base!, bytes, count);
    if (type.cls === 10) return this.decode(type.base!, bytes, count * type.dims!.reduce((a, b) => a * b, 1));
    if (type.cls === 3) {
      const decoder = new TextDecoder();
      const out = new Array<string>(count);
      for (let i = 0; i < count; ++i) {
        const text = decoder.decode(bytes.subarray(i * type.size, (i + 1) * type.size));
        out[i] = type.pad === 2 ? text.replace(/ +$/, "") : text.replace(/\0[^]*$/, "");
      }
      return out;
    }
    if (type.cls === 9 && type.text) {
      const decoder = new TextDecoder();
      const r = this.reader(bytes);
      const out = new Array<string>(count);
      for (let i = 0; i < count; ++i) {
        const length = r.u32();
        const address = r.address();
        const index = r.u32();
        out[i] = length === 0 || address <= 0 ? "" : decoder.decode((await this.collection(address)).get(index)?.subarray(0, length)).replace(/\0[^]*$/, "");
      }
      return out;
    }
    if (type.cls !== 0 && type.cls !== 1) throw new Error(`the HDF5 file has values of a kind that is not read (${["", "", "times", "", "bit fields", "raw bytes", "", "references", "", "lists"][type.cls] || `class ${type.cls}`})`);
    const own = bytes.slice(0, count * type.size);
    if (!type.little) for (let i = 0; i < own.length; i += type.size) own.subarray(i, i + type.size).reverse();
    if (type.cls === 1) {
      if (type.size === 8) return new Float64Array(own.buffer);
      if (type.size === 4) return new Float32Array(own.buffer);
      if (type.size === 2) return Float32Array.from(new Uint16Array(own.buffer), halfFloat);
    } else {
      if (type.size === 1) return type.signed ? new Int8Array(own.buffer) : own;
      if (type.size === 2) return type.signed ? new Int16Array(own.buffer) : new Uint16Array(own.buffer);
      if (type.size === 4) return type.signed ? new Int32Array(own.buffer) : new Uint32Array(own.buffer);
      if (type.size === 8) return type.signed ? new BigInt64Array(own.buffer) : new BigUint64Array(own.buffer);
    }
    throw new Error(`the HDF5 file has numbers of ${type.size} bytes, which are not read`);
  }
}

export function halfFloat(h: number): number {
  const e = (h >> 10) & 31;
  const f = h & 1023;
  const s = h & 0x8000 ? -1 : 1;
  return e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
}

/** Runs jobs a few at a time. */
async function inTurn(jobs: (() => Promise<void>)[], atOnce = 16): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, jobs.length) }, async () => {
      while (next < jobs.length) await jobs[next++]();
    }),
  );
}

/** Which of two places comes first, the first axis slowest. */
function inOrder(a: number[], b: number[]): number {
  for (let d = 0; d < a.length; ++d) if (a[d] !== b[d]) return a[d] - b[d];
  return 0;
}

/** Copies a box of `n` elements between two arrays stored row by row. */
function copyBox(from: Uint8Array, fromShape: number[], fromAt: number[], to: Uint8Array, toShape: number[], toAt: number[], n: number[], size: number): void {
  const last = n.length - 1;
  if (last < 0) return to.set(from.subarray(0, size));
  const walk = (d: number, f: number, t: number) => {
    f = f * fromShape[d] + fromAt[d];
    t = t * toShape[d] + toAt[d];
    if (d === last) return to.set(from.subarray(f * size, (f + n[d]) * size), t * size);
    for (let i = 0; i < n[d]; ++i) walk(d + 1, f + i, t + i);
  };
  walk(0, 0, 0);
}

/** Puts a chunk's elements where they belong in the whole array. */
function put(bytes: Uint8Array, chunk: number[], at: number[], out: Uint8Array, shape: number[], size: number): void {
  const rank = shape.length;
  const n = chunk.map((c, d) => Math.min(c, shape[d] - at[d]));
  const step = new Array<number>(rank);
  const outStep = new Array<number>(rank);
  for (let d = rank - 1, a = size, b = size; d >= 0; --d) {
    step[d] = a;
    outStep[d] = b;
    a *= chunk[d];
    b *= shape[d];
  }
  const run = n[rank - 1] * size;
  const i = new Array<number>(rank).fill(0);
  for (;;) {
    let from = 0;
    let to = at[rank - 1] * outStep[rank - 1];
    for (let d = 0; d < rank - 1; ++d) {
      from += i[d] * step[d];
      to += (at[d] + i[d]) * outStep[d];
    }
    out.set(bytes.subarray(from, from + run), to);
    let d = rank - 2;
    while (d >= 0 && ++i[d] === n[d]) i[d--] = 0;
    if (d < 0) return;
  }
}

/** A chunk's bytes as they were before its filters, the last applied undone first. */
async function undo(stored: Uint8Array, filters: Filter[], mask: number, size: number, elementSize: number): Promise<Uint8Array> {
  let bytes = stored;
  for (let i = filters.length - 1; i >= 0; --i) {
    if (mask & (1 << i)) continue;
    const { id, name, values } = filters[i];
    if (id === 1) bytes = new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    else if (id === 2) bytes = unshuffle(bytes, values[0] || elementSize);
    else if (id === 3) bytes = bytes.subarray(0, bytes.length - 4);
    else if (id === 32000) bytes = lzf(bytes, size);
    else if (id === 32004) bytes = lz4(bytes);
    else if (id === 32015) bytes = (await import("fzstd")).decompress(bytes);
    else if (id === 32001) bytes = await (await import("numcodecs/blosc")).default.fromConfig({} as never).decode(bytes);
    else throw new Error(`the HDF5 file's arrays are compressed with ${name || `filter ${id}`}, which is not read (gzip, LZF, LZ4, Zstandard and Blosc are)`);
  }
  return bytes;
}

/** Bytes grouped by their place in each element (all first bytes, all second…), put back. */
function unshuffle(bytes: Uint8Array, size: number): Uint8Array {
  if (size <= 1) return bytes;
  const n = Math.floor(bytes.length / size);
  const out = new Uint8Array(bytes.length);
  for (let b = 0; b < size; ++b) for (let i = 0, from = b * n, to = b; i < n; ++i, to += size) out[to] = bytes[from + i];
  // What does not fill an element is left as it was.
  out.set(bytes.subarray(n * size), n * size);
  return out;
}

/** LZ4 as the HDF5 filter keeps it: the whole size, a block's size, then blocks, each its packed size and its bytes (not packed where that saved nothing). */
function lz4(input: Uint8Array): Uint8Array {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const total = Number(view.getBigUint64(0));
  const block = view.getUint32(8);
  const out = new Uint8Array(total);
  let i = 12;
  for (let o = 0; o < total; ) {
    const packed = view.getUint32(i);
    i += 4;
    const stop = i + packed;
    const size = Math.min(block, total - o);
    if (packed === size) {
      out.set(input.subarray(i, stop), o);
      o += size;
      i = stop;
      continue;
    }
    while (i < stop) {
      const token = input[i++];
      let n = token >> 4;
      if (n === 15) for (let b = 255; b === 255; n += b) b = input[i++];
      out.set(input.subarray(i, i + n), o);
      i += n;
      o += n;
      // (The last run has nothing to copy after it.)
      if (i >= stop) break;
      let from = o - (input[i] | (input[i + 1] << 8));
      i += 2;
      n = token & 15;
      if (n === 15) for (let b = 255; b === 255; n += b) b = input[i++];
      for (let k = n + 4; k > 0; --k) out[o++] = out[from++];
    }
  }
  return out;
}

/** LZF (h5py's quick compression). */
function lzf(input: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i < input.length; ) {
    const c = input[i++];
    if (c < 32) {
      out.set(input.subarray(i, i + c + 1), o);
      i += c + 1;
      o += c + 1;
      continue;
    }
    let length = c >> 5;
    if (length === 7) length += input[i++];
    let from = o - ((c & 31) << 8) - input[i++] - 1;
    // Byte by byte: what is copied may be what is being written.
    for (let k = length + 2; k > 0; --k) out[o++] = out[from++];
  }
  return out;
}
