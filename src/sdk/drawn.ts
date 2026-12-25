/**
 * Images whose numbers Neuroglancer's views cannot draw (float64, float16,
 * int64, bool): the page gives it a description with a type that it draws
 * (src/platform/described.ts), and its chunk worker converts each piece as it
 * is read (src/engine/workers/converted.ts).  Only for the views: the files
 * stay as they are, and tools and renders read the numbers as stored.
 */
/** The attribute that tells the chunk worker how a Zarr array's numbers are stored. */
export const STORED_AS = "ngplatform_stored_as";

const DRAWN: Readonly<Record<string, string>> = { float64: "float32", float16: "float32", int64: "int32", bool: "uint8" };
const V2: Readonly<Record<string, string>> = { f8: "float64", f2: "float16", i8: "int64", b1: "bool" };
const V2_DRAWN: Readonly<Record<string, string>> = { float32: "f4", int32: "i4", uint64: "u8", uint8: "u1" };

/** Whether an image's own metadata says it is a label image. */
export function isLabels(group: any): boolean {
  const own = group?.attributes ?? group;
  return (own?.ome?.["image-label"] ?? own?.["image-label"] ?? undefined) !== undefined;
}

/** The type the views draw numbers of `type` as; undefined when they draw them as they are. Labels keep all their digits. */
export const drawnAs = (type: string, labels = false): string | undefined => (labels && type === "int64" ? "uint64" : Object.hasOwn(DRAWN, type) ? DRAWN[type] : undefined);

const LARGEST = 3.4028234663852886e38;
const clamp = (v: number, most: number, least = -most) => Math.min(most, Math.max(least, v));

/** An array's value for voxels that were never written, as `drawn` holds it. */
function fillOf(value: unknown, type: string, drawn: string): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return Number(value);
  let v: unknown = value;
  if (typeof value === "string" && /^0x[0-9a-f]+$/i.test(value)) {
    // A number by its bits.
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt(value));
    v = type === "float16" ? halfToNumber(view.getUint16(6)) : view.getFloat64(0);
    if (!Number.isFinite(v as number)) return Number.isNaN(v) ? "NaN" : (v as number) > 0 ? "Infinity" : "-Infinity";
  }
  if (typeof v !== "number") return v;
  return drawn === "float32" ? clamp(v, LARGEST) : drawn === "int32" ? clamp(v, 2 ** 31 - 1, -(2 ** 31)) : drawn === "uint64" ? Math.max(0, v) : v;
}

/** An array's description as the views are to have it; the same one when they draw its numbers as they are. */
export function drawnDescription(meta: any, labels = false): any {
  if (meta?.node_type === "array") {
    const type = String(meta.data_type);
    const drawn = drawnAs(type, labels);
    if (drawn === undefined) return meta;
    return { ...meta, data_type: drawn, fill_value: fillOf(meta.fill_value, type, drawn), attributes: { ...meta.attributes, [STORED_AS]: type } };
  }
  if (typeof meta?.dtype === "string") {
    const type = V2[meta.dtype.slice(1)];
    const drawn = type === undefined ? undefined : drawnAs(type, labels);
    if (drawn === undefined) return meta;
    // (The bytes stay in the order they are in, which a type one byte wide does not say.)
    return { ...meta, dtype: `${drawn === "uint8" ? "|" : meta.dtype[0]}${V2_DRAWN[drawn]}`, fill_value: fillOf(meta.fill_value, type, drawn) };
  }
  if (typeof meta?.dataType === "string" && Array.isArray(meta.dimensions)) {
    const drawn = drawnAs(meta.dataType);
    return drawn === undefined ? meta : { ...meta, dataType: drawn };
  }
  return meta;
}

/** A 16-bit float's value. */
export function halfToNumber(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction === 0 ? sign * Infinity : NaN;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

/** The values of all 16-bit floats, by their bits. */
let halves: Float32Array | undefined;

/** The four bytes of `v` in the other order. */
const turned = (v: number) => (v >>> 24) | ((v >>> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24);

/** A copy that a typed array can be laid over, the first byte of each number (`width` long, 2 or 8) the lowest. */
function straight(raw: Uint8Array, width: number, big: boolean): ArrayBuffer {
  const { buffer } = raw.slice();
  if (big && width === 2) {
    const all = new Uint16Array(buffer);
    for (let i = 0; i < all.length; ++i) all[i] = (all[i] >> 8) | (all[i] << 8);
  } else if (big) {
    const all = new Uint32Array(buffer);
    for (let i = 0; i + 1 < all.length; i += 2) {
      const first = all[i];
      all[i] = turned(all[i + 1]);
      all[i + 1] = turned(first);
    }
  }
  return buffer;
}

export interface Converted {
  data: Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer> | Uint8Array<ArrayBuffer> | BigUint64Array<ArrayBuffer>;
  /** Whether some numbers were beyond what the type drawn holds: the nearest it holds is there instead. */
  clipped: boolean;
}

/** Numbers stored as `type`, as those the views draw. */
export function toDrawn(raw: Uint8Array, type: string, big: boolean, labels = false): Converted {
  let clipped = false;
  if (type === "bool") return { data: Uint8Array.from(raw, (v) => (v === 0 ? 0 : 1)), clipped };
  if (type === "float16") {
    halves ??= Float32Array.from({ length: 65536 }, (_, bits) => halfToNumber(bits));
    const from = new Uint16Array(straight(raw, 2, big));
    const data = new Float32Array(from.length);
    for (let i = 0; i < data.length; ++i) data[i] = halves[from[i]];
    return { data, clipped };
  }
  if (type === "float64") {
    const from = new Float64Array(straight(raw, 8, big));
    const data = new Float32Array(from.length);
    for (let i = 0; i < data.length; ++i) {
      const v = from[i];
      if (Math.abs(v) > LARGEST && Number.isFinite(v)) {
        clipped = true;
        data[i] = v > 0 ? LARGEST : -LARGEST;
      } else data[i] = v;
    }
    return { data, clipped };
  }
  if (type !== "int64") throw new Error(`Numbers stored as ${type} are not converted`);
  const bytes = straight(raw, 8, big);
  if (labels) return { data: new BigUint64Array(bytes), clipped };
  // The low and high halves of each: it fits in 32 bits when the high one only repeats the sign.
  const halfs = new Int32Array(bytes);
  const data = new Int32Array(halfs.length / 2);
  for (let i = 0; i < data.length; ++i) {
    const low = halfs[2 * i];
    const high = halfs[2 * i + 1];
    if (high === low >> 31) data[i] = low;
    else {
      clipped = true;
      data[i] = high < 0 ? -(2 ** 31) : 2 ** 31 - 1;
    }
  }
  return { data, clipped };
}
