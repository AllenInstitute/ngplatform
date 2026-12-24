/**
 * Feather (Arrow IPC file, version 2) tables of points, as pandas and
 * pyarrow write them: every record batch's columns of numbers (integers,
 * floats, booleans) and text (strings, and pandas' categories, which are
 * kept as indices into a dictionary), their buffers uncompressed, LZ4
 * (frame) or ZSTD compressed.  Nested columns are skipped (their buffers
 * counted, so the columns after them are read right).  The Arrow metadata
 * is FlatBuffers, read here directly: the few tables this needs.
 */
import { decompress as zstd } from "fzstd";
import { NameColumn, pointsOf, type RawColumn } from "./columns.js";
import type { PointTable } from "./point_files.js";

/** A FlatBuffers table: its position and its vtable's. */
class Table {
  constructor(
    private readonly view: DataView,
    readonly at: number,
  ) {}

  static root(view: DataView, at = 0): Table {
    return new Table(view, at + view.getUint32(at, true));
  }

  /** Where field `i` is, or 0 when absent. */
  private field(i: number): number {
    const vtable = this.at - this.view.getInt32(this.at, true);
    const size = this.view.getUint16(vtable, true);
    if (4 + 2 * i >= size) return 0;
    const offset = this.view.getUint16(vtable + 4 + 2 * i, true);
    return offset === 0 ? 0 : this.at + offset;
  }

  int(i: number, bytes: 1 | 2 | 4 | 8, fallback = 0): number {
    const at = this.field(i);
    if (at === 0) return fallback;
    return bytes === 1 ? this.view.getUint8(at) : bytes === 2 ? this.view.getInt16(at, true) : bytes === 4 ? this.view.getInt32(at, true) : Number(this.view.getBigInt64(at, true));
  }

  table(i: number): Table | undefined {
    const at = this.field(i);
    return at === 0 ? undefined : new Table(this.view, at + this.view.getUint32(at, true));
  }

  string(i: number): string {
    const at = this.field(i);
    if (at === 0) return "";
    const start = at + this.view.getUint32(at, true);
    const length = this.view.getUint32(start, true);
    return new TextDecoder().decode(new Uint8Array(this.view.buffer, this.view.byteOffset + start + 4, length));
  }

  /** A vector of tables. */
  tables(i: number): Table[] {
    const at = this.field(i);
    if (at === 0) return [];
    const start = at + this.view.getUint32(at, true);
    const n = this.view.getUint32(start, true);
    return Array.from({ length: n }, (_, k) => {
      const element = start + 4 + 4 * k;
      return new Table(this.view, element + this.view.getUint32(element, true));
    });
  }

  /** A vector of structs `size` bytes each: where each starts. */
  structs(i: number, size: number): number[] {
    const at = this.field(i);
    if (at === 0) return [];
    const start = at + this.view.getUint32(at, true);
    return Array.from({ length: this.view.getUint32(start, true) }, (_, k) => start + 4 + size * k);
  }
}

/** Arrow's type ids (Schema.fbs `Type` union). */
const TYPE = { Null: 1, Int: 2, FloatingPoint: 3, Binary: 4, Utf8: 5, Bool: 6, Decimal: 7, Date: 8, Time: 9, Timestamp: 10, Interval: 11, List: 12, Struct: 13, Union: 14, FixedSizeBinary: 15, FixedSizeList: 16, Map: 17, Duration: 18, LargeBinary: 19, LargeUtf8: 20, LargeList: 21 };

type Fixed = { int: number; signed: boolean } | { float: 2 | 4 | 8 } | { bool: true };

interface Column {
  name: string;
  /** How its values are read: an integer of so many bytes (signed or not), a float, a bit, text with offsets of so many bytes; else skipped. */
  kind: Fixed | { text: 4 | 8 } | undefined;
  /** Its values are indices into the dictionary with this id, whose own values are of the kind `of`. */
  dictionary?: { id: number; of: Column["kind"] };
  /** How many buffers it (and its children) take. */
  buffers: number;
}

function column(field: Table): Column {
  const encoding = field.table(4);
  const own = plainColumn(field);
  if (encoding === undefined) return own;
  const index = encoding.table(1);
  return { name: own.name, kind: { int: (index?.int(0, 4) ?? 32) / 8, signed: index === undefined || index.int(1, 1) === 1 }, dictionary: { id: encoding.int(0, 8), of: own.kind }, buffers: 2 };
}

function plainColumn(field: Table): Column {
  const name = field.string(0);
  const type = field.int(2, 1);
  const spec = field.table(3);
  const children = field.tables(5).map(column);
  const below = children.reduce((n, c) => n + c.buffers, 0);
  switch (type) {
    case TYPE.Int:
      return { name, kind: { int: (spec?.int(0, 4) ?? 32) / 8, signed: spec?.int(1, 1) === 1 }, buffers: 2 };
    case TYPE.FloatingPoint:
      return { name, kind: { float: ([2, 4, 8] as const)[spec?.int(0, 2) ?? 1] }, buffers: 2 };
    case TYPE.Bool:
      return { name, kind: { bool: true }, buffers: 2 };
    case TYPE.Null:
      return { name, kind: undefined, buffers: 0 };
    case TYPE.Utf8: case TYPE.LargeUtf8:
      return { name, kind: { text: type === TYPE.Utf8 ? 4 : 8 }, buffers: 3 };
    case TYPE.Binary: case TYPE.LargeBinary:
      return { name, kind: undefined, buffers: 3 };
    case TYPE.List: case TYPE.LargeList: case TYPE.Map:
      return { name, kind: undefined, buffers: 2 + below };
    case TYPE.Struct: case TYPE.FixedSizeList:
      return { name, kind: undefined, buffers: 1 + below };
    case TYPE.Union:
      return { name, kind: undefined, buffers: (spec?.int(0, 2) === 1 ? 2 : 1) + below };
    default:
      // Fixed-width others (decimals, dates, times, timestamps, durations, intervals, fixed-size binary).
      return { name, kind: undefined, buffers: 2 };
  }
}

/**
 * An LZ4 frame, decompressed (linked or independent blocks: each block's
 * matches may reach back into the ones before, so all are decoded into one
 * output).
 */
export function lz4Frame(input: Uint8Array, size: number): Uint8Array {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (view.getUint32(0, true) !== 0x184d2204) throw new Error("not an LZ4 frame");
  const flags = input[4];
  let at = 6 + (flags & 0x08 ? 8 : 0) + (flags & 0x01 ? 4 : 0) + 1;
  const blockChecksum = (flags & 0x10) !== 0;
  const out = new Uint8Array(size);
  let o = 0;
  for (;;) {
    const word = view.getUint32(at, true);
    at += 4;
    if (word === 0) break;
    const length = word & 0x7fffffff;
    if (word & 0x80000000) {
      out.set(input.subarray(at, at + length), o);
      o += length;
    } else {
      o = lz4Block(input, at, at + length, out, o);
    }
    at += length + (blockChecksum ? 4 : 0);
  }
  if (o !== size) throw new Error(`an LZ4 frame of ${o} bytes, not the ${size} its buffer says`);
  return out;
}

/** One LZ4 block from input[at, end) into out at `o`; returns where it ends. */
function lz4Block(input: Uint8Array, at: number, end: number, out: Uint8Array, o: number): number {
  while (at < end) {
    const token = input[at++];
    let literals = token >> 4;
    if (literals === 15) for (let b = 255; b === 255; literals += b) b = input[at++];
    out.set(input.subarray(at, at + literals), o);
    at += literals;
    o += literals;
    if (at >= end) break;
    const offset = input[at] | (input[at + 1] << 8);
    at += 2;
    let match = token & 15;
    if (match === 15) for (let b = 255; b === 255; match += b) b = input[at++];
    match += 4;
    // Byte by byte: a match may overlap what it copies.
    for (let from = o - offset; match > 0; --match) out[o++] = out[from++];
  }
  return o;
}

/** A record batch's buffers, by their place in the schema's order, decompressed. */
type Buffers = (i: number) => Uint8Array;

const isValid = (validity: Uint8Array, i: number) => validity.length === 0 || ((validity[i >> 3] >> (i & 7)) & 1) === 1;

/** `length` numbers of a fixed width into `out` from `at`: NaN where there is none. */
function numbers(k: Fixed, validity: Uint8Array, data: Uint8Array, length: number, out: Float64Array, at: number): void {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < length; ++i) {
    let v: number;
    if (!isValid(validity, i)) v = NaN;
    else if ("bool" in k) v = (data[i >> 3] >> (i & 7)) & 1;
    else if ("float" in k) v = k.float === 8 ? dv.getFloat64(8 * i, true) : k.float === 4 ? dv.getFloat32(4 * i, true) : halfFloat(dv.getUint16(2 * i, true));
    else if (k.int === 8) v = Number(k.signed ? dv.getBigInt64(8 * i, true) : dv.getBigUint64(8 * i, true));
    else if (k.int === 4) v = k.signed ? dv.getInt32(4 * i, true) : dv.getUint32(4 * i, true);
    else if (k.int === 2) v = k.signed ? dv.getInt16(2 * i, true) : dv.getUint16(2 * i, true);
    else v = k.signed ? dv.getInt8(i) : dv.getUint8(i);
    out[at + i] = v;
  }
}

/** Each of `length` texts: undefined where there is none. */
function texts(width: 4 | 8, validity: Uint8Array, offsets: Uint8Array, data: Uint8Array, length: number, take: (i: number, text: string | undefined) => void): void {
  const dv = new DataView(offsets.buffer, offsets.byteOffset, offsets.byteLength);
  const offset = (i: number) => (offsets.length === 0 ? 0 : width === 4 ? dv.getInt32(4 * i, true) : Number(dv.getBigInt64(8 * i, true)));
  const decoder = new TextDecoder();
  for (let i = 0, from = length > 0 ? offset(0) : 0; i < length; ++i) {
    const to = offset(i + 1);
    take(i, isValid(validity, i) ? decoder.decode(data.subarray(from, to)) : undefined);
    from = to;
  }
}

/** A Feather file's columns of numbers and text, in order, and how many rows; `names`, every column's. */
export function readFeather(bytes: Uint8Array): { names: string[]; columns: RawColumn[]; rows: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 6));
  if (magic(0) !== "ARROW1" || magic(bytes.length - 6) !== "ARROW1") {
    throw new Error(bytes[0] === 0x46 && bytes[1] === 0x45 ? "a Feather version 1 file (read only version 2, Arrow IPC)" : "not a Feather (Arrow IPC) file");
  }
  const footerLength = view.getInt32(bytes.length - 10, true);
  const footerView = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 10 - footerLength, footerLength);
  const footer = Table.root(footerView);
  const schema = footer.table(1);
  if (schema === undefined) throw new Error("a Feather file without a schema");
  if (schema.int(0, 2) === 1) throw new Error("a big-endian Feather file");
  const columns = schema.tables(1).map(column);
  // Blocks: offset (int64), metadata length (int32, padded), body length (int64).
  const blocks = (i: number) => footer.structs(i, 24).map((b) => ({ offset: Number(footerView.getBigInt64(b, true)), metadata: footerView.getInt32(b + 8, true) }));
  /** The message at a block: its table, and the buffers of the record batch in it. */
  const messageAt = (block: { offset: number; metadata: number }): { type: number; header: Table | undefined; buffersOf: (record: Table) => Buffers } => {
    // A continuation marker (0xFFFFFFFF) and the length, then the flatbuffer.
    let start = block.offset;
    if (view.getUint32(start, true) === 0xffffffff) start += 4;
    const metaLength = view.getInt32(start, true);
    const messageView = new DataView(bytes.buffer, bytes.byteOffset + start + 4, metaLength);
    const message = Table.root(messageView);
    const buffersOf = (record: Table): Buffers => {
      const buffers = record.structs(2, 16).map((b) => ({ offset: Number(messageView.getBigInt64(b, true)), length: Number(messageView.getBigInt64(b + 8, true)) }));
      const compression = record.table(3);
      const codec = compression === undefined ? undefined : compression.int(0, 1);
      const body = block.offset + block.metadata;
      return (i) => {
        const b = buffers[i];
        const raw = bytes.subarray(body + b.offset, body + b.offset + b.length);
        if (codec === undefined || raw.length === 0) return raw;
        const size = Number(new DataView(raw.buffer, raw.byteOffset).getBigInt64(0, true));
        // -1: stored uncompressed after the length.
        if (size === -1) return raw.subarray(8);
        return codec === 0 ? lz4Frame(raw.subarray(8), size) : zstd(raw.subarray(8));
      };
    };
    return { type: message.int(1, 1), header: message.table(2), buffersOf };
  };

  // Dictionaries (pandas' categories): each one's texts, or its numbers written out.
  const kinds = new Map(columns.flatMap((c) => (c.dictionary === undefined ? [] : [[c.dictionary.id, c.dictionary.of] as const])));
  const dictionaries = new Map<number, (string | undefined)[]>();
  for (const block of blocks(2)) {
    const { type, header, buffersOf } = messageAt(block);
    const record = header?.table(1);
    const id = header?.int(0, 8) ?? -1;
    const kind = kinds.get(id);
    if (type !== 2 || record === undefined || kind === undefined) continue;
    const length = record.int(0, 8);
    const buffer = buffersOf(record);
    // A delta adds to the dictionary before it; anything else takes its place.
    const list = header!.int(2, 1) === 1 ? (dictionaries.get(id) ?? []) : [];
    if ("text" in kind) texts(kind.text, buffer(0), buffer(1), buffer(2), length, (_i, t) => list.push(t));
    else {
      const values = new Float64Array(length);
      numbers(kind, buffer(0), buffer(1), length, values, 0);
      for (const v of values) list.push(v !== v ? undefined : String(v));
    }
    dictionaries.set(id, list);
  }

  const batches = blocks(3).flatMap((block) => {
    const { type, header, buffersOf } = messageAt(block);
    return type === 3 && header !== undefined ? [{ length: header.int(0, 8), buffer: buffersOf(header) }] : [];
  });
  const rows = batches.reduce((n, b) => n + b.length, 0);
  const out: RawColumn[] = [];
  let first = 0;
  for (const c of columns) {
    const at = first;
    first += c.buffers;
    const { kind, dictionary } = c;
    if (kind === undefined || (dictionary !== undefined && dictionary.of === undefined)) continue;
    let row = 0;
    if ("text" in kind) {
      const names = new NameColumn(c.name, rows);
      for (const b of batches) {
        texts(kind.text, b.buffer(at), b.buffer(at + 1), b.buffer(at + 2), b.length, (i, t) => names.set(row + i, t));
        row += b.length;
      }
      out.push(names.done());
      continue;
    }
    const values = new Float64Array(rows);
    for (const b of batches) {
      numbers(kind, b.buffer(at), b.buffer(at + 1), b.length, values, row);
      row += b.length;
    }
    if (dictionary === undefined) out.push({ name: c.name, values });
    else {
      const list = dictionaries.get(dictionary.id) ?? [];
      // Every category is kept, those no row has among them, so that their order is the file's.
      const names = list.map((t) => t ?? "");
      for (let i = 0; i < rows; ++i) if (!(values[i] >= 0) || list[values[i]] === undefined) values[i] = -1;
      out.push({ name: c.name, values, names });
    }
  }
  return { names: columns.map((c) => c.name), columns: out, rows };
}

function halfFloat(h: number): number {
  const e = (h >> 10) & 31;
  const f = h & 1023;
  const s = h & 0x8000 ? -1 : 1;
  return e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
}

/** A Feather file as a point table. */
export function featherPoints(bytes: Uint8Array): PointTable {
  const t = readFeather(bytes);
  return pointsOf(t.columns, t.rows, "Feather");
}
