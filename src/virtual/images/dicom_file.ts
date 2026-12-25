/**
 * DICOM files (PS3.5, PS3.10) read by tag: explicit and implicit VR, either
 * byte order, deflated; sequences to any depth.  Only what comes before the
 * pixels is read, from the start of the file; the pixels' place is noted.
 */
export type Tag = number;

export interface DicomElement {
  vr: string;
  bytes: Uint8Array;
  /** A sequence's items, when its length was not given (they had to be read to find its end). */
  items?: DicomSet[];
}

/** Where a file's pixels are: `encapsulated`, a sequence of compressed fragments; otherwise the values themselves. */
export interface PixelPlace {
  at: number;
  length: number;
  encapsulated: boolean;
  /** Written as 16-bit words, whatever a value's size. */
  words: boolean;
}

/** More of the file is needed. */
class Short extends Error {}

const PIXELS = new Set([0x7fe00010, 0x7fe00008, 0x7fe00009]);
const LONG = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);
const ITEM = 0xfffee000;
const ITEM_END = 0xfffee00d;
const SEQUENCE_END = 0xfffee0dd;
const UNKNOWN = 0xffffffff;

/** The elements of a file or of one item of a sequence. */
export class DicomSet {
  readonly elements = new Map<Tag, DicomElement>();
  constructor(
    readonly explicit: boolean,
    readonly little: boolean,
  ) {}

  has(tag: Tag): boolean {
    return (this.elements.get(tag)?.bytes.length ?? 0) > 0 || (this.elements.get(tag)?.items?.length ?? 0) > 0;
  }

  /** Text, without its padding; "" when absent. */
  text(tag: Tag): string {
    const b = this.elements.get(tag)?.bytes;
    return b === undefined ? "" : new TextDecoder("latin1").decode(b).replace(/[\0 ]+$/, "").trimStart();
  }

  /** Text in the character set the file names (names and descriptions). */
  words(tag: Tag, set: DicomSet = this): string {
    const b = this.elements.get(tag)?.bytes;
    if (b === undefined) return "";
    const named = set.text(0x00080005).split("\\").pop()!.trim();
    const known: Record<string, string> = { "ISO_IR 192": "utf-8", GB18030: "gb18030", GBK: "gbk", "ISO_IR 144": "iso-8859-5", "ISO_IR 101": "iso-8859-2", "ISO_IR 126": "iso-8859-7", "ISO_IR 138": "iso-8859-8", "ISO_IR 13": "shift_jis", "ISO 2022 IR 87": "iso-2022-jp" };
    return new TextDecoder(known[named] ?? "latin1").decode(b).replace(/[\0 ]+$/, "").trimStart();
  }

  /** The numbers an element holds: written as text (DS, IS) or in binary; `vr` says how when the file does not. */
  numbers(tag: Tag, vr: string): number[] {
    const e = this.elements.get(tag);
    if (e === undefined || e.bytes.length === 0) return [];
    const kind = e.vr === "UN" || e.vr === "" ? vr : e.vr;
    const d = new DataView(e.bytes.buffer, e.bytes.byteOffset, e.bytes.byteLength);
    const all = (size: number, get: (o: number) => number) => Array.from({ length: Math.floor(d.byteLength / size) }, (_v, i) => get(i * size));
    switch (kind) {
      case "US": case "OW": case "AT": return all(2, (o) => d.getUint16(o, this.little));
      case "SS": return all(2, (o) => d.getInt16(o, this.little));
      case "UL": case "OL": return all(4, (o) => d.getUint32(o, this.little));
      case "SL": return all(4, (o) => d.getInt32(o, this.little));
      case "FL": case "OF": return all(4, (o) => d.getFloat32(o, this.little));
      case "FD": case "OD": return all(8, (o) => d.getFloat64(o, this.little));
      default: return this.text(tag).split("\\").map((s) => (s.trim() === "" ? NaN : Number(s))).filter((v) => !Number.isNaN(v));
    }
  }

  number(tag: Tag, vr: string): number | undefined {
    return this.numbers(tag, vr)[0];
  }

  /** The items of a sequence; none when absent. */
  items(tag: Tag): DicomSet[] {
    const e = this.elements.get(tag);
    if (e === undefined) return [];
    e.items ??= readItems(e.bytes, 0, e.bytes.length, this.explicit && e.vr !== "UN", this.little).items;
    return e.items;
  }
}

/** The items from `at`, up to `end` or (when `end` is not known) the mark that ends them. */
function readItems(bytes: Uint8Array, at: number, end: number | undefined, explicit: boolean, little: boolean): { items: DicomSet[]; at: number } {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const items: DicomSet[] = [];
  while (end === undefined || at + 8 <= end) {
    if (at + 8 > bytes.length) throw new Short();
    const tag = (d.getUint16(at, little) * 0x10000 + d.getUint16(at + 2, little)) >>> 0;
    const length = d.getUint32(at + 4, little);
    at += 8;
    if (tag === SEQUENCE_END) return { items, at };
    if (tag !== ITEM) throw new Error("a DICOM sequence holds something that is not an item");
    if (length !== UNKNOWN && at + length > bytes.length) throw new Short();
    const read = readSet(bytes, at, length === UNKNOWN ? undefined : at + length, explicit, little);
    items.push(read.set);
    at = read.at;
  }
  return { items, at };
}

/** The elements from `at`, up to `end`, the mark that ends an item, or the pixels of the file itself (`top`). */
function readSet(bytes: Uint8Array, at: number, end: number | undefined, explicit: boolean, little: boolean, top = false): { set: DicomSet; at: number; pixels?: PixelPlace & { tag: Tag } } {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const set = new DicomSet(explicit, little);
  for (;;) {
    if (end !== undefined && at + 8 > end) return { set, at: end };
    if (at + 8 > bytes.length) throw new Short();
    const tag = (d.getUint16(at, little) * 0x10000 + d.getUint16(at + 2, little)) >>> 0;
    if (tag === ITEM_END) return { set, at: at + 8 };
    let vr = "";
    let length: number;
    if (explicit) {
      vr = String.fromCharCode(bytes[at + 4], bytes[at + 5]);
      if (!/^[A-Z]{2}$/.test(vr)) throw new Error(`not a DICOM element at byte ${at}`);
      if (LONG.has(vr)) {
        if (at + 12 > bytes.length) throw new Short();
        length = d.getUint32(at + 8, little);
        at += 12;
      } else {
        length = d.getUint16(at + 6, little);
        at += 8;
      }
    } else {
      length = d.getUint32(at + 4, little);
      at += 8;
    }
    if (top && PIXELS.has(tag)) return { set, at, pixels: { tag, at, length, encapsulated: length === UNKNOWN, words: vr === "OW" } };
    if (length === UNKNOWN) {
      // (A sequence of unknown length written as UN is implicit inside, whatever the file is.)
      const read = readItems(bytes, at, undefined, explicit && vr !== "UN", little);
      set.elements.set(tag, { vr: "SQ", bytes: new Uint8Array(0), items: read.items });
      at = read.at;
      continue;
    }
    if (at + length > bytes.length) throw new Short();
    set.elements.set(tag, { vr, bytes: bytes.subarray(at, at + length) });
    at += length;
  }
}

export interface DicomFile {
  set: DicomSet;
  /** The transfer syntax: how the elements, and the pixels, are written. */
  syntax: string;
  pixels: (PixelPlace & { tag: Tag }) | undefined;
  /** The file, or what it holds once inflated. */
  data: Blob;
}

export const IMPLICIT = "1.2.840.10008.1.2";
export const EXPLICIT = "1.2.840.10008.1.2.1";
const DEFLATED = "1.2.840.10008.1.2.1.99";
const BIG_ENDIAN = "1.2.840.10008.1.2.2";

/** Whether a file begins as DICOM does: "DICM" after 128 bytes, or (files without that, old ones) a first element of group 8 that makes sense. */
export async function isDicom(file: Blob): Promise<boolean> {
  const b = new Uint8Array(await file.slice(0, 132).arrayBuffer());
  if (b.length === 132 && String.fromCharCode(...b.subarray(128)) === "DICM") return true;
  return bareStart(b) !== undefined;
}

/** Of a file without its first part: whether its elements say their types; undefined when it is not DICOM. */
function bareStart(b: Uint8Array): boolean | undefined {
  if (b.length < 16 || b[0] !== 8 || b[1] !== 0 || b[3] !== 0) return undefined;
  if (/^(UL|CS|UI|SH|DA)$/.test(String.fromCharCode(b[4], b[5]))) return true;
  const length = b[4] + 256 * b[5] + 65536 * b[6] + 16777216 * b[7];
  return length > 0 && length < 128 && length % 2 === 0 ? false : undefined;
}

/** Reads a file's elements up to its pixels. */
export async function readDicom(file: Blob): Promise<DicomFile> {
  let data = file;
  let have = Math.min(file.size, 1 << 16);
  let bytes = new Uint8Array(await file.slice(0, have).arrayBuffer());
  /** Reads with `read`, from more of the file each time it falls short. */
  const reading = async <T>(read: () => T): Promise<T> => {
    for (;;) {
      try {
        return read();
      } catch (e) {
        if (!(e instanceof Short) && !(e instanceof RangeError)) throw e;
        if (have >= data.size) throw new Error("the DICOM file is cut short");
        have = Math.min(data.size, have * 4);
        bytes = new Uint8Array(await data.slice(0, have).arrayBuffer());
      }
    }
  };
  let at = 0;
  let syntax = "";
  if (String.fromCharCode(...bytes.subarray(128, 132)) === "DICM") {
    // The file's own group (2), explicit and little-endian, up to the first element of another.
    at = 132;
    const meta = new DicomSet(true, true);
    await reading(() => {
      at = 132;
      const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      while (d.getUint16(at, true) === 2) {
        const long = LONG.has(String.fromCharCode(bytes[at + 4], bytes[at + 5]));
        const length = long ? d.getUint32(at + 8, true) : d.getUint16(at + 6, true);
        const from = at + (long ? 12 : 8);
        if (from + length + 2 > bytes.length) throw new Short();
        meta.elements.set((0x20000 + d.getUint16(at + 2, true)) >>> 0, { vr: "UI", bytes: bytes.subarray(from, from + length) });
        at = from + length;
      }
    });
    syntax = meta.text(0x00020010);
  } else {
    const explicit = bareStart(bytes);
    if (explicit === undefined) throw new Error("not a DICOM file");
    syntax = explicit ? EXPLICIT : IMPLICIT;
  }
  if (syntax === DEFLATED) {
    data = await new Response(file.slice(at).stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
    at = 0;
    have = Math.min(data.size, 1 << 16);
    bytes = new Uint8Array(await data.slice(0, have).arrayBuffer());
  }
  // What the first element shows goes before what the file says of itself: some say one and are the other.
  const explicit = /^(AE|AS|AT|CS|D[AST]|FL|FD|I[SA]|L[OT]|O[BDFLVW]|PN|S[HLQSTV]|T[MI]|U[CILNRSTV])$/.test(String.fromCharCode(bytes[at + 4], bytes[at + 5]));
  const little = syntax !== BIG_ENDIAN;
  const read = await reading(() => readSet(bytes, at, have >= data.size ? bytes.length : undefined, explicit, little, true));
  return { set: read.set, syntax, pixels: read.pixels, data };
}

/** Where each frame's compressed bytes are in the file: [from, to) of its fragments. */
export async function framesOf(data: Blob, place: PixelPlace, frames: number): Promise<[number, number][][]> {
  // The fragments, each an item; the first is the table of where frames begin (often empty).
  const fragments: [number, number][] = [];
  let at = place.at;
  let starts: number[] = [];
  let window = new DataView(new ArrayBuffer(0));
  let from = 0;
  const need = async (n: number): Promise<number> => {
    if (at < from || at + n > from + window.byteLength) {
      from = at;
      window = new DataView(await data.slice(at, at + Math.max(n, 1 << 16)).arrayBuffer());
    }
    return at - from;
  };
  for (let k = 0; at + 8 <= data.size; ++k) {
    const o = await need(8);
    const tag = (window.getUint16(o, true) * 0x10000 + window.getUint16(o + 2, true)) >>> 0;
    const length = window.getUint32(o + 4, true);
    at += 8;
    if (tag !== ITEM) break;
    if (k === 0) {
      if (length > 0) {
        const t = await need(length);
        starts = Array.from({ length: length / 4 }, (_v, i) => window.getUint32(t + 4 * i, true));
      }
    } else fragments.push([at, at + length]);
    at += length;
  }
  if (fragments.length === frames) return fragments.map((f) => [f]);
  if (frames === 1) return [fragments];
  if (starts.length !== frames) throw new Error(`the file has ${frames} frames in ${fragments.length} pieces and does not say which is whose`);
  const base = fragments[0][0] - 8;
  const out: [number, number][][] = Array.from({ length: frames }, () => []);
  for (const f of fragments) {
    let i = frames - 1;
    while (i > 0 && f[0] - 8 - base < starts[i]) --i;
    out[i].push(f);
  }
  return out;
}
