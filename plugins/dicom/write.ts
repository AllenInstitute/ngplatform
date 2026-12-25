/**
 * DICOM files written (PS3.5, PS3.10): explicit types, little-endian, text
 * in UTF-8.  An element is given by its tag, its type and its value; a
 * sequence's value is a list of sets.
 */
export type Value = string | number | (string | number)[] | Uint8Array | Elements[];
export type Element = [tag: number, vr: string, value: Value | undefined];
export type Elements = Element[];

export const EXPLICIT_LITTLE = "1.2.840.10008.1.2.1";
/** This app's name and version for files (0002,0012): under the UUID root, which anyone may use. */
const IMPLEMENTATION = "2.25.302174411823402846518238817632170871";

const LONG = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "UC", "UN", "UR", "UT"]);
const text = new TextEncoder();

/** A new unique identifier (PS3.5 B.2: a random UUID as a number). */
export function newUid(): string {
  return `2.25.${BigInt(`0x${crypto.randomUUID().replace(/-/g, "")}`)}`;
}

/** A number as DICOM's decimal text: 16 characters at most. */
export function decimal(v: number): string {
  if (!Number.isFinite(v)) throw new Error("a number to be written in a DICOM file is not one");
  let s = String(v);
  for (let digits = 15; s.length > 16; --digits) s = String(Number(v.toPrecision(digits)));
  return s;
}

/** The most characters a value of a type may have. */
const MOST: Record<string, number> = { SH: 16, CS: 16, LO: 64, PN: 64, AE: 16, UI: 64 };

function bytesOf(vr: string, value: Value | undefined): Uint8Array {
  if (value === undefined || value === "") return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  const list = (Array.isArray(value) ? value : [value]) as (string | number)[];
  const binary = (size: number, set: (d: DataView, at: number, v: number) => void) => {
    const d = new DataView(new ArrayBuffer(size * list.length));
    list.forEach((v, i) => set(d, i * size, Number(v)));
    return new Uint8Array(d.buffer);
  };
  switch (vr) {
    case "US": return binary(2, (d, at, v) => d.setUint16(at, v, true));
    case "SS": return binary(2, (d, at, v) => d.setInt16(at, v, true));
    case "UL": return binary(4, (d, at, v) => d.setUint32(at, v, true));
    case "FL": return binary(4, (d, at, v) => d.setFloat32(at, v, true));
    case "FD": return binary(8, (d, at, v) => d.setFloat64(at, v, true));
    case "AT": return binary(4, (d, at, v) => {
      d.setUint16(at, v >>> 16, true);
      d.setUint16(at + 2, v & 0xffff, true);
    });
    default: {
      const most = MOST[vr] ?? Infinity;
      return text.encode(list.map((v) => (typeof v === "number" ? (vr === "DS" ? decimal(v) : String(v)) : [...v].slice(0, most).join(""))).join("\\"));
    }
  }
}

/** Elements as bytes, in the order of their tags; those with an undefined value are left out ("" writes one that is empty). */
export function encode(elements: Elements): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const [tag, vr, value] of [...elements].sort((a, b) => a[0] - b[0])) {
    if (value === undefined) continue;
    let body: Uint8Array[];
    if (vr === "SQ") {
      body = (value as Elements[]).flatMap((item) => {
        const inside = encode(item);
        const head = new DataView(new ArrayBuffer(8));
        head.setUint16(0, 0xfffe, true);
        head.setUint16(2, 0xe000, true);
        head.setUint32(4, inside.reduce((n, b) => n + b.length, 0), true);
        return [new Uint8Array(head.buffer), ...inside];
      });
    } else body = [bytesOf(vr, value)];
    let length = body.reduce((n, b) => n + b.length, 0);
    if (length & 1) {
      body.push(Uint8Array.of(/^(UI|OB|UN)$/.test(vr) ? 0 : 32));
      ++length;
    }
    if (length > 0xfffffffe) throw new Error("too large for one DICOM file");
    if (!LONG.has(vr) && length > 0xffff) throw new Error("a value is too long for its DICOM type");
    const head = new DataView(new ArrayBuffer(LONG.has(vr) ? 12 : 8));
    head.setUint16(0, tag >>> 16, true);
    head.setUint16(2, tag & 0xffff, true);
    head.setUint8(4, vr.charCodeAt(0));
    head.setUint8(5, vr.charCodeAt(1));
    if (LONG.has(vr)) head.setUint32(8, length, true);
    else head.setUint16(6, length, true);
    out.push(new Uint8Array(head.buffer), ...body);
  }
  return out;
}

const valueOf = (elements: Elements, tag: number) => elements.find((e) => e[0] === tag)?.[2] as string;

/** A whole file: its preamble, its own group, and the elements. */
export function dicomFile(elements: Elements): Blob {
  const group = encode([
    [0x00020001, "OB", Uint8Array.of(0, 1)],
    [0x00020002, "UI", valueOf(elements, 0x00080016)],
    [0x00020003, "UI", valueOf(elements, 0x00080018)],
    [0x00020010, "UI", EXPLICIT_LITTLE],
    [0x00020012, "UI", IMPLEMENTATION],
    [0x00020013, "SH", "NGPLATFORM"],
  ]);
  const start = new Uint8Array(132);
  start.set(text.encode("DICM"), 128);
  return new Blob([start, ...encode([[0x00020000, "UL", group.reduce((n, b) => n + b.length, 0)]]), ...group, ...encode([[0x00080005, "CS", "ISO_IR 192"], ...elements])] as BlobPart[], { type: "application/dicom" });
}

/** A date and a time as DICOM writes them. */
export function dateTime(at = new Date()): { date: string; time: string } {
  const two = (n: number) => String(n).padStart(2, "0");
  return { date: `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`, time: `${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}` };
}

/** A code: a word of a published list, by its number there. */
export interface Code {
  value: string;
  scheme: string;
  meaning: string;
}
export const coded = (c: Code): Elements[] => [[[0x00080100, "SH", c.value], [0x00080102, "SH", c.scheme], [0x00080104, "LO", c.meaning]]];
