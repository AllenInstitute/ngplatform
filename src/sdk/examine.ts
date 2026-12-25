/**
 * An image's description compared with its files, before anything reads it.
 *
 * What it says of its axes, number type, compression, file names and voxel
 * sizes is checked against the arrays and a few of their files.  Where the
 * files show plainly what is right, the description is corrected (the files
 * themselves are never changed) and the readers, Neuroglancer's among them,
 * are given the corrected one, so that all of them read the image the same
 * way.  Where two readings are possible, it is left as described and the
 * other is offered.
 *
 * One damaged file never changes how the rest is read: a correction needs
 * every file looked at to show the same.
 *
 * runner/ngplatform_render/examine.py does the same for the render computer;
 * runner/tests/data/bad_data.json.gz holds images for both to be tried on.
 */
import type { Choices } from "./choices.js";
import { type Problem, problemOf } from "./data_problems.js";
import { drawnAs, halfToNumber, isLabels } from "./drawn.js";
import { isWebPage, lenientJson, type Packing, packingOf, unpack, UNPACKED, withoutChecksum } from "./piece_bytes.js";
import { knownUnitMm, OME_LENGTHS, UNIT_MM } from "./units.js";

/** Reads a file of the store: whole, or its first `head` bytes, with its whole size; undefined when it is not there. */
export type Files = (path: string, options: { head?: number; signal?: AbortSignal }) => Promise<{ bytes: Uint8Array; size: number } | undefined>;

export type StoreKind = "zarr" | "n5" | "precomputed";

/** How an image is read, to be shown and changed. */
export interface HowRead {
  /** Its arrays' dimensions, in their order. */
  axes: { name: string; size: number }[];
  type: string;
  bytes: "little" | "big";
  packing: string;
  levels: number;
}

export interface Examined {
  kind: StoreKind;
  /** What was found, in the order it was. */
  problems: Problem[];
  /** Its levels' folders, those that are not there among them. */
  levels: string[];
  /** A Zarr Vectors store (points, lines or surfaces): there is no image to look at, and nothing wrong. */
  vectors?: boolean;
  /** The descriptions given to the readers in place of the store's, by path; null for one they are not to see. */
  files: Map<string, unknown>;
  /** The image's own description, corrected; undefined when it cannot be read. */
  group?: any;
  how?: HowRead;
  /** Made by this app from its own work or a file on this computer: there is no other way to read it. */
  made?: boolean;
  /** Some of its files, spread over every level, at most `many` a level, and how each is checked. */
  pieces?(many: number): Piece[];
}

/** One file of an image, to be checked. */
export interface Piece {
  path: string;
  /** Read whole, or its first bytes when it is large. */
  head?: number;
  look(bytes: Uint8Array, size: number): Promise<Seen>;
}

/** An array's description, whichever version of Zarr it is in. */
interface Facts {
  path: string;
  meta: any;
  v2: boolean;
  shape: number[];
  chunk: number[];
  type: string;
  width: number;
  big: boolean;
  /** Compressions, in the order they were applied. */
  packings: string[];
  sharded: boolean;
  /** The chunk's dimensions as its bytes run, the last fastest. */
  order: number[];
  prefix: string;
  separator: string;
  filters: string[];
  /** Whether it says how numbers become bytes. */
  half: boolean;
}

const WIDTH: Record<string, number> = { bool: 1, uint8: 1, int8: 1, uint16: 2, int16: 2, float16: 2, uint32: 4, int32: 4, float32: 4, uint64: 8, int64: 8, float64: 8 };
const V2_TYPES: Record<string, string> = { b1: "bool", u1: "uint8", i1: "int8", u2: "uint16", i2: "int16", f2: "float16", u4: "uint32", i4: "int32", f4: "float32", u8: "uint64", i8: "int64", f8: "float64" };
const V2_CODES = Object.fromEntries(Object.entries(V2_TYPES).map(([code, type]) => [type, code]));

/** Whole files are read up to this size; of a larger one its beginning. */
const WHOLE_BYTES = 8 * 1024 * 1024;
/** Files looked at before a description is doubted. */
const LOOKS = 4;

const product = (list: readonly number[]) => list.reduce((a, b) => a * b, 1);
const quoted = (names: readonly string[]) => names.join(", ");

// ------------------------------------------------------------ descriptions of arrays

const plainName = (name: unknown) => String(name ?? "").replace(/^(numcodecs\.|https:\/\/codec\.zarrs\.dev\/\w+\/)/, "");

function factsOf(path: string, meta: any, v2: boolean): Facts | undefined {
  const list = (v: unknown): number[] | undefined => (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0) ? v : undefined);
  const shape = list(meta?.shape);
  if (shape === undefined) return undefined;
  if (v2) {
    const chunk = list(meta.chunks);
    if (chunk === undefined || chunk.length !== shape.length) return undefined;
    const code = String(typeof meta.dtype === "string" ? meta.dtype : JSON.stringify(meta.dtype));
    const type = V2_TYPES[code.slice(1)] ?? code;
    const dims = shape.map((_, d) => d);
    return {
      path, meta, v2, shape, chunk, type,
      width: WIDTH[type] ?? 0,
      big: code[0] === ">",
      packings: meta.compressor ? [plainName(meta.compressor.id)] : [],
      sharded: false,
      order: meta.order === "F" ? dims.reverse() : dims,
      prefix: "",
      separator: meta.dimension_separator ?? ".",
      filters: Array.isArray(meta.filters) ? meta.filters.map((f: any) => plainName(f?.id)) : [],
      half: false,
    };
  }
  const chunk = list(meta.chunk_grid?.configuration?.chunk_shape);
  if (chunk === undefined || chunk.length !== shape.length) return undefined;
  const codecs = (Array.isArray(meta.codecs) ? meta.codecs : []).map((c: any) => (typeof c === "string" ? { name: c } : c));
  const at = codecs.findIndex((c: any) => ["bytes", "sharding_indexed"].includes(c?.name));
  const type = typeof meta.data_type === "string" ? meta.data_type : String(meta.data_type?.name ?? JSON.stringify(meta.data_type));
  const key = meta.chunk_key_encoding;
  const separator = key?.configuration?.separator ?? (key?.name === "v2" ? "." : "/");
  const before = codecs.slice(0, Math.max(at, 0));
  const transpose = before.find((c: any) => c.name === "transpose")?.configuration?.order;
  const order = shape.map((_, d) => d);
  return {
    path, meta, v2, shape, chunk, type,
    width: WIDTH[type] ?? 0,
    big: codecs[at]?.configuration?.endian === "big",
    packings: codecs.slice(at + 1).map((c: any) => plainName(c?.name)),
    sharded: codecs[at]?.name === "sharding_indexed",
    order: Array.isArray(transpose) ? transpose.map(Number) : transpose === "F" ? order.reverse() : order,
    prefix: key?.name === "v2" ? "" : `c${separator}`,
    separator,
    filters: before.filter((c: any) => c.name !== "transpose").map((c: any) => plainName(c.name)),
    half: at === -1,
  };
}

/** An array's description with some of what it says replaced. */
function rewritten(facts: Facts, change: { type?: string; big?: boolean; packing?: string; prefix?: string; separator?: string; names?: string[] }): Facts {
  const meta = structuredClone(facts.meta);
  const type = change.type ?? facts.type;
  const big = change.big ?? facts.big;
  const integer = /int|bool/.test(type);
  if (integer && !(typeof meta.fill_value === "boolean" || /^-?\d+$/.test(String(meta.fill_value)))) meta.fill_value = 0;
  if (facts.v2) {
    if (V2_CODES[type] !== undefined) meta.dtype = `${WIDTH[type] === 1 ? "|" : big ? ">" : "<"}${V2_CODES[type]}`;
    if (change.packing !== undefined) meta.compressor = change.packing === "none" ? null : change.packing === "blosc" ? { id: "blosc", cname: "lz4", clevel: 5, shuffle: 1, blocksize: 0 } : { id: change.packing, level: 1 };
    if (change.separator !== undefined) meta.dimension_separator = change.separator;
  } else {
    meta.data_type = type;
    const codecs = (Array.isArray(meta.codecs) ? meta.codecs : []).map((c: any) => (typeof c === "string" ? { name: c } : c));
    if (!facts.sharded) {
      const at = facts.half ? codecs.filter((c: any) => c.name === "transpose").length : codecs.findIndex((c: any) => c.name === "bytes");
      const config = { typesize: WIDTH[type], cname: "lz4", clevel: 5, shuffle: "shuffle", blocksize: 0 };
      const packs =
        change.packing === undefined
          ? codecs.slice(facts.half ? at : at + 1)
          : change.packing === "none"
            ? []
            : [{ name: change.packing, configuration: change.packing === "blosc" ? config : change.packing === "zstd" ? { level: 1, checksum: false } : { level: 1 } }];
      meta.codecs = [...codecs.slice(0, at), WIDTH[type] === 1 ? { name: "bytes" } : { name: "bytes", configuration: { endian: big ? "big" : "little" } }, ...packs];
    }
    if (change.separator !== undefined || change.prefix !== undefined) {
      meta.chunk_key_encoding = { name: (change.prefix ?? facts.prefix) === "" ? "v2" : "default", configuration: { separator: change.separator ?? facts.separator } };
    }
    if (change.names !== undefined) meta.dimension_names = change.names;
  }
  return factsOf(facts.path, meta, facts.v2) ?? facts;
}

/** Of a type's own kind (whole or not, with a sign or without), the one of `width` bytes. */
function typeOfWidth(said: string, width: number): string {
  if (/^float/.test(said) && width > 1) return `float${8 * width}`;
  return `${/^int/.test(said) ? "int" : "uint"}${8 * width}`;
}

// ------------------------------------------------------------ files of an array

export type Seen =
  | { state: "good"; raw?: Uint8Array }
  | { state: "gone" }
  | { state: "bad"; problem: Problem }
  /** The files may be otherwise than described. */
  | { state: "other"; packing: Packing; width: number; raw?: Uint8Array; problem: Problem };

const KNOWN_PACKINGS = new Set<string>(["none", "gzip", "zlib", "zstd", "blosc", "lz4", "bz2", "lzma"]);

/** One of an array's files, and only if something is wrong with it, more of them. */
async function lookAround<T>(places: number[][], look: (index: number[]) => Promise<T>, good: (seen: T) => boolean): Promise<T[]> {
  const first = await look(places[0]);
  return good(first) ? [first] : [first, ...(await Promise.all(places.slice(1).map(look)))];
}

/** One file of an array against its description. `elements`: how many numbers it holds; `where`: its path, to tell of it. */
export async function lookAt(bytes: Uint8Array, size: number, said: { packings: readonly string[]; width: number }, elements: number, where: string): Promise<Seen> {
  const bad = (code: string, more: Partial<Problem> = {}): Seen => ({ state: "bad", problem: { code, where, ...more } });
  if (size === 0) return bad("piece-empty");
  if (isWebPage(bytes)) return bad("piece-web-page");
  const whole = bytes.length === size;
  const expected = elements * said.width;
  const lengths = { said: expected.toLocaleString("en-GB"), found: size.toLocaleString("en-GB") };
  const widthOf = (length: number) => [1, 2, 4, 8].find((w) => w * elements === length);
  const wrongSize = (length: number): Problem => ({ code: length < expected ? "piece-short" : "piece-size", where, said: lengths.said, found: length.toLocaleString("en-GB") });
  const packings = said.packings.filter((p) => p !== "crc32c");
  const sum = said.packings.length - packings.length;
  if (sum > 0 && said.packings.at(-1) === "crc32c") {
    if (!whole) return { state: "good" };
    const body = withoutChecksum(bytes);
    if (body === undefined) return size < expected + 4 && packings.length === 0 ? { state: "bad", problem: wrongSize(size) } : bad("piece-checksum");
    return lookAt(body, body.length, { packings, width: said.width }, elements, where);
  }
  const want = (packings.at(-1) ?? "none") as Packing;
  const found = packingOf(bytes, size);
  /** What the file holds once unpacked as `packing`. */
  const opened = async (packing: Packing): Promise<Seen | undefined> => {
    if (!whole) return packing === want ? { state: "good" } : { state: "other", packing, width: said.width, problem: { code: "piece-broken", where } };
    let raw: Uint8Array;
    try {
      raw = await unpack(bytes, packing);
    } catch {
      return undefined;
    }
    if (raw.length === expected && packing === want) return { state: "good", raw };
    const width = raw.length === expected ? said.width : widthOf(raw.length);
    if (width === undefined) return { state: "bad", problem: wrongSize(raw.length) };
    return { state: "other", packing, width, raw, problem: wrongSize(raw.length) };
  };
  // (Two compressions, one after the other: only told whether they are what is said.)
  if (packings.length > 1) return found === undefined || found === want ? { state: "good" } : bad("piece-broken");
  if (want === "none") {
    // (A packed file may be just as long as its numbers: gzip and zstd tell of themselves for certain.)
    const packed = found === "gzip" || found === "zstd" ? await opened(found) : undefined;
    if (size === expected && packed?.state !== "other") return { state: "good", ...(whole ? { raw: bytes } : {}) };
    if (found !== undefined) {
      const seen = UNPACKED.includes(found) ? await opened(found) : { state: "other" as const, packing: found, width: said.width, problem: { code: "piece-size", where, ...lengths } };
      if (seen !== undefined && seen.state !== "bad") return seen;
    }
  } else if (found === want || (found !== undefined && UNPACKED.includes(found))) {
    return (await opened(found)) ?? bad("piece-broken");
  } else if (found !== undefined) {
    return { state: "other", packing: found, width: said.width, problem: { code: "piece-broken", where } };
  }
  // A compression no one here knows may keep the length and change the bytes.
  if (!KNOWN_PACKINGS.has(want)) return { state: "good" };
  const width = size === expected ? said.width : widthOf(size);
  if (width !== undefined) return { state: "other", packing: "none", width, ...(whole ? { raw: bytes } : {}), problem: want === "none" ? wrongSize(size) : { code: "piece-broken", where } };
  return want === "none" ? { state: "bad", problem: wrongSize(size) } : bad("piece-broken");
}

const keyOf = (f: Pick<Facts, "path" | "prefix" | "separator">, index: readonly number[]) => `${f.path === "" || f.path === "." ? "" : `${f.path}/`}${f.prefix}${index.join(f.separator)}`;

/** Which files of an array to look at: from its middle, its corners, and between. */
export function placesToLook(shape: readonly number[], chunk: readonly number[], many = LOOKS): number[][] {
  const grid = shape.map((n, d) => Math.max(1, Math.ceil(n / Math.max(1, chunk[d]))));
  const out: number[][] = [];
  const seen = new Set<string>();
  const add = (at: (n: number, d: number) => number) => {
    const index = grid.map((n, d) => Math.min(n - 1, Math.max(0, Math.floor(at(n, d)))));
    if (out.length < many && !seen.has(index.join())) out.push(index);
    seen.add(index.join());
  };
  for (const f of [0.5, 0, 0.75, 0.25]) add((n) => n * f);
  // Then spread out, the same every time.
  for (let k = 1; out.length < many && k < 4 * many; ++k) add((n, d) => n * ((k * [0.618, 0.414, 0.732, 0.236, 0.646][d % 5]) % 1));
  return out;
}

/** Numbers as they are stored. */
export function numbersOf(raw: Uint8Array, type: string, big: boolean): Float64Array {
  const width = WIDTH[type];
  const n = Math.floor(raw.length / width);
  const view = new DataView(raw.buffer, raw.byteOffset, n * width);
  const out = new Float64Array(n);
  const get: Record<string, (at: number) => number> = {
    bool: (i) => view.getUint8(i),
    uint8: (i) => view.getUint8(i),
    int8: (i) => view.getInt8(i),
    uint16: (i) => view.getUint16(i, !big),
    int16: (i) => view.getInt16(i, !big),
    float16: (i) => halfToNumber(view.getUint16(i, !big)),
    uint32: (i) => view.getUint32(i, !big),
    int32: (i) => view.getInt32(i, !big),
    float32: (i) => view.getFloat32(i, !big),
    uint64: (i) => Number(view.getBigUint64(i, !big)),
    int64: (i) => Number(view.getBigInt64(i, !big)),
    float64: (i) => view.getFloat64(i, !big),
  };
  const at = get[type];
  for (let i = 0; i < n; ++i) out[i] = at(i * width);
  return out;
}

/** The mean step between neighbours along dimension `d` of a block (the last dimension fastest); undefined when it is 1 long there. */
function stepAlong(values: Float64Array, shape: readonly number[], d: number): number | undefined {
  if (shape[d] < 2) return undefined;
  const stride = product(shape.slice(d + 1));
  let sum = 0;
  let n = 0;
  for (let i = 0; i + stride < values.length; ++i) {
    if (Math.floor(i / stride) % shape[d] === shape[d] - 1) continue;
    const step = Math.abs(values[i + stride] - values[i]);
    if (!Number.isFinite(step)) continue;
    sum += step;
    ++n;
  }
  return n === 0 ? undefined : sum / n;
}

/** Whether what was read as `type` makes sense only as another type of the same width: float32 and uint32 are told apart by their size. */
function likelyType(raw: Uint8Array, type: string, big: boolean): string | undefined {
  if (type !== "float32" && type !== "uint32" && type !== "int32") return undefined;
  const floats = numbersOf(raw, "float32", big);
  const whole = numbersOf(raw, "uint32", big);
  let some = 0;
  let tiny = 0;
  let sane = 0;
  for (let i = 0; i < whole.length; ++i) {
    if (whole[i] === 0) continue;
    ++some;
    const size = Math.abs(floats[i]);
    // As a fraction, a whole number under 16 million is under 1e-38.
    if (size < 1e-37 && whole[i] < 2 ** 24) ++tiny;
    if (size > 1e-6 && size < 1e6) ++sane;
  }
  if (some < 16) return undefined;
  if (type === "float32") return tiny > 0.95 * some ? "uint32" : undefined;
  return sane > 0.99 * some ? "float32" : undefined;
}

/** Whether the other order of bytes gives a far smoother picture. */
function otherOrder(raw: Uint8Array, type: string, big: boolean, shape: readonly number[]): boolean {
  if (type !== "uint16" && type !== "int16") return false;
  const rough = (order: boolean) => {
    const values = numbersOf(raw, type, order);
    const step = stepAlong(values, shape, shape.length - 1);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const spread = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
    return step === undefined || spread === 0 ? undefined : { rough: step / spread, distinct: new Set(values).size };
  };
  const said = rough(big);
  const other = rough(!big);
  return said !== undefined && other !== undefined && said.distinct > 32 && said.rough > 0.5 && said.rough > 5 * other.rough;
}

// ------------------------------------------------------------ axes

interface Axis {
  name: string;
  type?: string;
  unit?: string;
}

const LONG_NAMES: Record<string, string> = { depth: "z", plane: "z", planes: "z", slice: "z", slices: "z", height: "y", row: "y", rows: "y", width: "x", column: "x", columns: "x", col: "x", channel: "c", channels: "c", time: "t", frame: "t", frames: "t" };

function axisOf(from: unknown): Axis {
  const given = typeof from === "string" ? { name: from } : ((from ?? {}) as Partial<Axis>);
  const written = String(given.name ?? "");
  const lower = written.trim().toLowerCase();
  const name = LONG_NAMES[lower] ?? (/^[xyzct]$/.test(lower) ? lower : written);
  const type = typeof given.type === "string" ? given.type : "xyz".includes(name) && name !== "" ? "space" : name === "c" ? "channel" : name === "t" ? "time" : undefined;
  // (What else it says, its orientation say, is kept, in its own order.)
  const axis: Axis = { ...given, name, ...(type === undefined ? {} : { type }) };
  if (type === undefined) delete axis.type;
  if (typeof given.unit !== "string" || given.unit === "") delete axis.unit;
  return axis;
}

const isSpace = (axis: Axis) => /^[xyz]$/.test(axis.name);
/** Numbers a voxel may hold: a direction, a tensor, colours, a spread of directions. */
const perVoxel = (n: number) => (n >= 2 && n <= 9) || [15, 28, 45, 66, 91].includes(n);

interface Fitted {
  /** For each dimension of the array. */
  axes: Axis[];
  /** Which of the axes named is each dimension's; -1: none. */
  from: number[];
  /** None of them could be told. */
  wrong?: true;
}

/** The axes an image names, fitted to its arrays (their `shapes`, level by level). */
function fitAxes(named: unknown[], shapes: number[][], problems: Problem[], choices: Choices): Fitted {
  const shape = shapes[0];
  const rank = shape.length;
  let axes = named.map(axisOf);
  const written = named.map((a) => String((typeof a === "string" ? a : (a as any)?.name) ?? ""));
  let from = axes.map((_, i) => i);
  if (choices.axes?.length === rank) {
    const chosen = choices.axes.map(axisOf);
    from = chosen.map((a) => axes.findIndex((b) => b.name === a.name));
    return { axes: chosen.map((a, d) => (from[d] === -1 ? a : { ...axes[from[d]], ...a })), from };
  }
  const fail = (): Fitted => {
    problems.push({ code: "axes-wrong", said: quoted(written) || "none", found: `${shape.join(" × ")}` });
    return { axes: shape.map((_, d) => axes[d] ?? { name: `d${d}` }), from: shape.map((_, d) => (d < axes.length ? d : -1)), wrong: true };
  };
  if (axes.length === 0) {
    if (rank < 2 || rank > 5) return fail();
    axes = ["t", "c", "z", "y", "x"].slice(5 - rank).map(axisOf);
    problems.push({ code: "axes-none", found: quoted(axes.map((a) => a.name)) });
    return { axes, from: axes.map(() => -1) };
  }
  if (axes.some((a, i) => a.name !== written[i])) problems.push({ code: "axes-names", said: quoted(written), found: quoted(axes.map((a) => a.name)) });
  const space = axes.filter(isSpace).map((a) => a.name);
  if (new Set(space).size !== space.length) return fail();
  if (axes.length > rank) {
    // Axes the array does not have: time points and channels an image of one of each was said to have.
    const kept = axes.map((a, i) => ({ a, i })).filter(({ a }) => isSpace(a));
    if (kept.length !== rank) return fail();
    problems.push({ code: "axes-count", said: String(axes.length), found: String(rank) });
    axes = kept.map(({ a }) => a);
    from = kept.map(({ i }) => i);
  } else if (axes.length < rank) {
    const missing = rank - axes.length;
    const steady = shape.map((n, d) => shapes.every((s) => s[d] === n));
    const thin = shape.flatMap((n, d) => (n === 1 && steady[d] ? [d] : []));
    const ends = [0, rank - 1].filter((d) => steady[d] && perVoxel(shape[d]) && (shapes.length > 1 || shape[d] <= Math.min(...shape)));
    let places: number[];
    if (thin.length >= missing) places = thin.slice(0, missing);
    else if (missing === 1 && ends.length > 0) places = [ends.at(-1)!];
    else return fail();
    const names = ["c", "t", "v", "w"].filter((n) => !axes.some((a) => a.name === n));
    const added = places.map((_, i) => axisOf(names[i]));
    let next = 0;
    let given = 0;
    const all = shape.map((_, d) => (places.includes(d) ? { axis: added[next++], from: -1 } : { axis: axes[given], from: given++ }));
    problems.push(thin.length >= missing ? { code: "axes-count", said: String(axes.length), found: String(rank) } : { code: "axes-unnamed", found: String(shape[places[0]]) });
    axes = all.map((a) => a.axis);
    from = all.map((a) => a.from);
  }
  if (space.length === 2 && !space.includes("z")) problems.push({ code: "axes-2d", said: quoted(space) });
  else if (space.length !== 3) return fail();
  // An axis of one step is no place in space, whatever it is called.
  axes = axes.map((a, d) => (a.type === "space" && !isSpace(a) && shape[d] === 1 ? { name: a.name } : a));
  return { axes, from };
}

// ------------------------------------------------------------ places and sizes

const goodSize = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const KNOWN_TRANSFORMS = new Set(["scale", "translation", "identity", "affine", "rotation", "mapAxis", "sequence"]);

/** The name OME-Zarr has for a unit written otherwise ("um"); undefined for one that is none. */
function omeUnit(unit: string): string | undefined {
  const lower = unit.toLowerCase();
  if (OME_LENGTHS.includes(lower)) return lower;
  const mm = knownUnitMm(unit);
  return mm === undefined ? undefined : OME_LENGTHS.find((name) => UNIT_MM[name] === mm);
}

/** The levels' sizes and places by the arrays' dimensions, with what they say wrongly put right. */
function fitTransforms(datasets: any[], fitted: Fitted, named: number, shapes: number[][], problems: Problem[]): any[][] {
  const { axes, from } = fitted;
  const lists = datasets.map((d) => (Array.isArray(d.coordinateTransformations) ? d.coordinateTransformations : []) as any[]);
  const unread = lists.flat().find((t) => !KNOWN_TRANSFORMS.has(t?.type));
  if (unread !== undefined) problems.push({ code: "transform-unread", said: String(unread?.type ?? "unnamed") });
  const moved = from.some((f, d) => f !== d) || from.length !== named;
  let short: { said: string; found: string } | undefined;
  /** A list of one number an axis named, by the arrays' dimensions. */
  const byDimension = (list: unknown, none: number): unknown[] => {
    const given = Array.isArray(list) ? list : [];
    let full = given;
    if (given.length !== named && given.length !== from.length) {
      short ??= { said: String(given.length), found: String(named) };
      full = [...Array(Math.max(0, named - given.length)).fill(none), ...given].slice(-named);
    } else if (given.length === from.length && given.length !== named) return given;
    return from.map((f) => (f === -1 ? none : full[f]));
  };
  const read = lists.map((list) => list.filter((t) => KNOWN_TRANSFORMS.has(t?.type)).map((t) => (t.type === "scale" ? { ...t, scale: byDimension(t.scale, 1) } : t.type === "translation" ? { ...t, translation: byDimension(t.translation, 0).map((v) => (Number.isFinite(v) ? v : 0)) } : t)));
  if (short !== undefined) problems.push({ code: "scale-short", ...short });
  // The rest are checked only where each level has at most one size, as nearly all have.
  const scaleOf = read.map((list) => list.filter((t) => t.type === "scale"));
  const plain = scaleOf.every((s) => s.length <= 1) && !read.flat().some((t) => ["affine", "rotation", "mapAxis", "sequence"].includes(t.type));
  if (!plain || axes.length !== shapes[0].length) return moved ? read.map((list) => list.filter((t) => ["scale", "translation", "identity"].includes(t.type))) : read;
  const scales = scaleOf.map(([s]) => (s === undefined ? undefined : (s.scale as unknown[])));
  const space = axes.flatMap((a, d) => (isSpace(a) ? [d] : []));
  const mirrored = space.filter((d) => scales.some((s) => typeof s?.[d] === "number" && (s[d] as number) < 0));
  if (mirrored.length > 0) {
    problems.push({ code: "scale-negative", said: quoted(mirrored.map((d) => axes[d].name)) });
    for (const s of scales) for (const d of mirrored) if (s !== undefined && typeof s[d] === "number") s[d] = Math.abs(s[d] as number);
  }
  const ratio = (from: number, to: number, d: number) => {
    const exact = shapes[from][d] / shapes[to][d];
    return Math.abs(exact - Math.round(exact)) < 0.35 / Math.max(1, shapes[to][d] / 8) || shapes[to][d] < 16 ? Math.max(1, Math.round(exact)) : exact;
  };
  let lost = false;
  const show = (v: unknown) => (typeof v === "number" ? String(v) : v === null || v === undefined ? "not a number" : String(v));
  for (const d of axes.keys()) {
    const wrong = scales.flatMap((s, k) => (s !== undefined && !goodSize(s[d]) ? [k] : []));
    if (wrong.length === 0) continue;
    const good = scales.findIndex((s) => s !== undefined && goodSize(s[d]));
    for (const k of wrong) {
      const said = show(scales[k]![d]);
      if (good !== -1) {
        const finer = shapes[k][d] >= shapes[good][d];
        scales[k]![d] = finer ? (scales[good]![d] as number) / ratio(k, good, d) : (scales[good]![d] as number) * ratio(good, k, d);
        problems.push({ code: "scale-other", where: String(datasets[k].path), said });
      } else {
        scales[k]![d] = k === 0 || !space.includes(d) ? 1 : ratio(0, k, d);
        if (space.includes(d) && !lost) problems.push({ code: "scale-bad", said });
        if (space.includes(d)) lost = true;
      }
    }
  }
  if (lost) {
    // One step is then no known length along any axis: the unit goes, and the user is asked when it is needed.
    for (const d of space) delete axes[d].unit;
    if (axes.some((a) => a.type === "space")) for (const [k, s] of scales.entries()) if (s !== undefined && k > 0) for (const d of space) s[d] = (scales[0]?.[d] as number) * ratio(0, k, d);
  }
  const finest = shapes.reduce((best, s, k) => (product(s) > product(shapes[best]) ? k : best), 0);
  const same = scales.length > 1 && scales.every((s) => s !== undefined && space.every((d) => s[d] === scales[0]![d]));
  if (same && shapes.some((s) => space.some((d) => shapes[finest][d] / s[d] > 1.5))) {
    problems.push({ code: "scales-same" });
    for (const [k, s] of scales.entries()) if (k !== finest) for (const d of space) s![d] = (s![d] as number) * ratio(finest, k, d);
  }
  const mm = space.map((d) => ((scales[finest]?.[d] as number | undefined) ?? 1) * (knownUnitMm(axes[d].unit ?? "") ?? 1));
  const far = Math.max(...mm) / Math.min(...mm);
  if (far >= 1000) problems.push({ code: "scale-far", found: Math.round(far).toLocaleString("en-GB") });
  return read.map((list, k) => list.map((t) => (t.type === "scale" ? { ...t, scale: scales[k] } : t)));
}

// ------------------------------------------------------------ one image

/** A store examined. `choices`: how someone said it is to be read. Never throws for what is wrong with the data. */
export async function examine(files: Files, kind: StoreKind, choices: Choices = {}, signal?: AbortSignal): Promise<Examined> {
  const out: Examined = { kind, problems: [], levels: [], files: new Map() };
  const stop = (problem: Problem): Examined => {
    out.problems.push(problem);
    return out;
  };
  /** A description: undefined when it is not there, or a problem. */
  const json = async (path: string): Promise<{ value?: any; problem?: Problem }> => {
    let file;
    try {
      file = await files(path, { signal });
    } catch (error) {
      // (A file on this computer that this store is made from: what is wrong with it.)
      const problem = problemOf(error);
      if (problem === undefined) throw error;
      return { problem };
    }
    if (file === undefined) return {};
    if (isWebPage(file.bytes)) return { problem: { code: "web-page", where: path } };
    try {
      return { value: lenientJson(new TextDecoder().decode(file.bytes)) };
    } catch {
      return { problem: { code: "description-broken", where: path } };
    }
  };
  if (kind === "n5") return examineN5(files, json, out, stop, choices, signal);
  if (kind === "precomputed") return examinePrecomputed(files, json, out, stop, choices, signal);

  const [v3, v2, v2Array] = await Promise.all(["zarr.json", ".zattrs", ".zarray"].map(json));
  const attributesOf = (value: any) => value?.attributes ?? {};
  let version2 = v3.value === undefined && v3.problem === undefined;
  if (version2 && v2.value === undefined && v2Array.value === undefined) return stop(v2.problem ?? v2Array.problem ?? { code: "description-missing", where: "zarr.json" });
  if (v3.problem !== undefined) {
    if (v2.value === undefined) return stop(v3.problem);
    version2 = true;
    out.files.set("zarr.json", null);
  } else if (v3.value !== undefined && (v2.value !== undefined || v2Array.value !== undefined)) {
    // Neuroglancer opens neither when both are there.
    out.problems.push({ code: "two-descriptions" });
    for (const f of [".zattrs", ".zarray"]) out.files.set(f, null);
  }
  const top = version2 ? (v2.value ?? {}) : v3.value;
  const holder = version2 ? top : attributesOf(top);
  const ome = holder.ome ?? holder;
  const multiscale = Array.isArray(ome?.multiscales) ? ome.multiscales[0] : undefined;
  if (holder.zarr_vectors !== undefined || multiscale?.metadata?.format === "zarr_vectors") return { ...out, vectors: true };
  const facts = async (path: string): Promise<{ facts?: Facts; problem?: Problem }> => {
    const at = path === "" || path === "." ? "" : `${path}/`;
    const [a3, a2] = await Promise.all([json(`${at}zarr.json`), json(`${at}.zarray`)]);
    if (a3.value !== undefined && a2.value !== undefined) for (const f of [".zarray", ".zattrs"]) out.files.set(`${at}${f}`, null);
    const meta = a3.value?.node_type === "array" ? a3.value : a2.value;
    const problem = a3.problem ?? a2.problem;
    if (meta === undefined) return problem === undefined ? {} : { problem };
    const f = factsOf(path, meta, meta === a2.value);
    return f === undefined ? { problem: { code: "description-broken", where: `${at}${meta === a2.value ? ".zarray" : "zarr.json"}` } } : { facts: f };
  };

  let datasets: any[];
  let named: unknown[];
  let alone: string | undefined;
  if (multiscale === undefined) {
    // An array by itself: at this address, or the first level of an image that lost its description.
    const isArray = version2 ? v2Array.value !== undefined : top?.node_type === "array";
    const own = isArray ? "." : (await facts("0")).facts !== undefined ? "0" : undefined;
    if (own === undefined) return stop({ code: "no-image" });
    alone = own;
    datasets = [{ path: own }];
    named = [];
  } else {
    datasets = (Array.isArray(multiscale.datasets) ? multiscale.datasets : []).filter((d: any) => typeof d?.path === "string");
    if (datasets.length === 0) return stop({ code: "no-levels" });
    const systems = Array.isArray(multiscale.coordinateSystems) ? multiscale.coordinateSystems : [];
    const nameOf = (v: any) => (typeof v === "string" ? v : v?.name);
    const inner = systems.find((s: any) => s.name === nameOf(datasets[0].coordinateTransformations?.[0]?.output)) ?? systems[0];
    named = inner?.axes ?? (Array.isArray(multiscale.axes) ? multiscale.axes : []);
  }
  out.levels = datasets.map((d) => String(d.path).replace(/^\.\/|\/$/g, ""));
  const read = await Promise.all(datasets.map((d) => facts(d.path)));
  const there = read.flatMap((r, k) => (r.facts === undefined ? [] : [k]));
  if (there.length === 0) return stop(read.find((r) => r.problem !== undefined)?.problem ?? { code: "levels-gone", where: quoted(datasets.map((d) => d.path)) });
  let arrays = there.map((k) => read[k].facts!);
  for (const [k, r] of read.entries()) if (r.facts === undefined) out.problems.push(r.problem ?? { code: "level-missing", where: String(datasets[k].path) });
  const dropped = there.length < datasets.length;
  datasets = there.map((k) => datasets[k]);
  if (choices.asDescribed) {
    out.group = top;
    out.how = howOf(arrays, named.map(axisOf));
    out.pieces = piecesOf(arrays);
    tellConverted(arrays[0].type, out.problems, isLabels(top));
    return out;
  }

  // ---- numbers and files
  const checked = await checkFiles(files, arrays, out.problems, choices, signal);
  if (checked === undefined) return out;
  arrays = checked.arrays;

  // ---- axes
  if (alone !== undefined && !arrays[0].v2 && Array.isArray(arrays[0].meta.dimension_names) && arrays[0].meta.dimension_names.every((n: unknown) => typeof n === "string")) named = arrays[0].meta.dimension_names;
  const shapes = arrays.map((a) => a.shape);
  if (shapes.some((s) => s.length !== shapes[0].length)) return stop({ code: "axes-wrong", said: quoted(named.map((a) => axisOf(a).name)), found: shapes.map((s) => s.join(" × ")).join("; ") });
  const before = out.problems.length;
  let fitted = fitAxes(named, shapes, out.problems, choices);
  if (alone !== undefined && named.length === 0 && fitted.wrong === undefined) out.problems.splice(before, out.problems.length - before, { code: "array-alone", found: quoted(fitted.axes.map((a) => a.name)) });
  if (fitted.wrong !== true && choices.axes === undefined) fitted = await componentsWhereTheyAre(fitted, shapes, checked, out.problems);
  const axesChanged = out.problems.length > before || fitted.from.some((f, d) => f !== d) || fitted.axes.length !== named.length || fitted.axes.some((a, d) => JSON.stringify(a) !== JSON.stringify(named[d]));

  // ---- units and sizes
  const units = new Set<string>();
  for (const a of fitted.axes) {
    if (a.unit === undefined || !isSpace(a)) continue;
    const known = omeUnit(a.unit);
    if (known === undefined) units.add(a.unit);
    if (known === undefined) delete a.unit;
    else a.unit = known;
  }
  for (const s of Array.isArray(multiscale?.coordinateSystems) ? multiscale.coordinateSystems : []) {
    for (const a of (Array.isArray(s?.axes) ? s.axes : []).map(axisOf) as Axis[]) if (isSpace(a) && a.unit !== undefined && omeUnit(a.unit) === undefined) units.add(a.unit);
  }
  if (units.size > 0) {
    out.problems.push({ code: "unit-unknown", said: [...units].join("\", \"") });
    for (const a of fitted.axes) if (isSpace(a)) delete a.unit;
  }
  const sizesBefore = out.problems.length;
  const unitsBefore = JSON.stringify(fitted.axes);
  const transforms = fitTransforms(datasets, fitted, named.length === 0 ? fitted.axes.length : named.length, shapes, out.problems);
  const sizesChanged = out.problems.slice(sizesBefore).some((p) => p.code !== "scale-far") || JSON.stringify(fitted.axes) !== unitsBefore;
  tellConverted(arrays[0].type, out.problems, isLabels(top));

  // ---- what the readers are given
  for (const [k, a] of arrays.entries()) {
    const was = there.length > k ? read[there[k]].facts! : a;
    const names = fitted.axes.map((x) => x.name);
    const said = a.meta.dimension_names;
    const rename = !a.v2 && (alone === "." || (Array.isArray(said) && said.some((n: unknown) => n !== null) && axesChanged)) && JSON.stringify(said) !== JSON.stringify(names);
    const final = rename ? rewritten(a, { names }) : a;
    if (final !== was) out.files.set(`${a.path === "." || a.path === "" ? "" : `${a.path}/`}${a.v2 ? ".zarray" : "zarr.json"}`, final.meta);
    if (alone === "." && a.v2 && !Array.isArray(top._ARRAY_DIMENSIONS)) out.files.set(".zattrs", { ...top, _ARRAY_DIMENSIONS: names });
  }
  const problemsFound = dropped || axesChanged || units.size > 0 || sizesChanged || alone !== undefined;
  const oldVersion = /^0\.[1-3]$/.test(String(multiscale?.version ?? ome?.version ?? ""));
  if (!problemsFound && !oldVersion) out.group = top;
  else if (multiscale?.coordinateSystems !== undefined) {
    // OME-Zarr 0.6: its axes and transforms are by name, and only the axes are put right.
    const group = structuredClone(top);
    const m = ((version2 ? group : group.attributes).ome ?? (version2 ? group : group.attributes)).multiscales[0];
    m.datasets = m.datasets.filter((d: any) => datasets.some((k) => k.path === d.path));
    // (Each system has units of its own: the array's has none, as a rule.)
    const noUnits = units.size > 0 || out.problems.some((p) => p.code === "scale-bad");
    for (const s of m.coordinateSystems) {
      if (!Array.isArray(s.axes)) continue;
      s.axes = s.axes.map((a: unknown) => {
        const axis = axisOf(a);
        if (!isSpace(axis) || axis.unit === undefined) return axis;
        const known = noUnits ? undefined : omeUnit(axis.unit);
        if (known === undefined) delete axis.unit;
        else axis.unit = known;
        return axis;
      });
    }
    out.group = group;
    out.files.set(version2 ? ".zattrs" : "zarr.json", group);
  } else {
    const image = {
      ...(multiscale ?? {}),
      ...(version2 ? { version: "0.4" } : {}),
      name: multiscale?.name ?? "",
      axes: fitted.axes,
      datasets: datasets.map((d, k) => ({ path: d.path, coordinateTransformations: transforms[k].length > 0 ? transforms[k] : [{ type: "scale", scale: fitted.axes.map(() => 1) }] })),
    };
    const shared = Array.isArray(multiscale?.coordinateTransformations) ? multiscale.coordinateTransformations : undefined;
    if (shared !== undefined && (axesChanged || shared.some((t: any) => !KNOWN_TRANSFORMS.has(t?.type) || (t.scale ?? []).some((v: unknown) => !goodSize(v))))) delete image.coordinateTransformations;
    const group = version2 ? { ...(alone === "." ? {} : top), multiscales: [image] } : { zarr_format: 3, node_type: "group", attributes: { ...(alone === "." ? {} : attributesOf(top)), ome: { ...(ome === holder ? {} : ome), version: oldVersion ? "0.5" : (ome?.version ?? "0.5"), multiscales: [image] } } };
    if (!version2 && ome === holder) delete (group as any).attributes.multiscales;
    out.group = group;
    if (alone !== ".") out.files.set(version2 ? ".zattrs" : "zarr.json", group);
  }
  out.how = howOf(arrays, fitted.axes);
  out.pieces = piecesOf(arrays);
  return out;
}

/** The files of some arrays, each as it is to be checked. */
const piecesOf = (arrays: Facts[]) => (many: number): Piece[] =>
  arrays.flatMap((f) => {
    const elements = product(f.chunk);
    return placesToLook(f.shape, f.chunk, many).map((index): Piece => {
      const path = keyOf(f, index);
      if (!f.sharded) return { path, ...(elements * f.width > WHOLE_BYTES ? { head: 64 } : {}), look: (bytes, size) => lookAt(bytes, size, f, elements, path) };
      return { path, head: 64, look: async (bytes, size) => (size === 0 ? { state: "bad", problem: { code: "piece-empty", where: path } } : isWebPage(bytes) ? { state: "bad", problem: { code: "piece-web-page", where: path } } : { state: "good" }) };
    });
  });

/** What a check of many files found. */
export interface Surveyed {
  looked: number;
  /** Not there: empty, by the rules of these formats. */
  gone: number;
  unread: number;
  damaged: Problem[];
}

/** Checks some of an image's files, `many` a level at most, several at once. */
export async function survey(files: Files, seen: Examined, many: number, signal: AbortSignal, progress?: (done: number, all: number) => void): Promise<Surveyed> {
  const pieces = seen.pieces?.(many) ?? [];
  const out: Surveyed = { looked: 0, gone: 0, unread: 0, damaged: [] };
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < pieces.length) {
        const { path, head, look } = pieces[next++];
        signal.throwIfAborted();
        const file = await files(path, { ...(head === undefined ? {} : { head }), signal }).catch(() => {
          signal.throwIfAborted();
          return "unread" as const;
        });
        if (file === "unread") ++out.unread;
        else if (file === undefined) ++out.gone;
        else {
          const found = await look(file.bytes, file.size);
          if (found.state === "bad" || found.state === "other") out.damaged.push(found.problem);
        }
        ++out.looked;
        progress?.(out.looked, pieces.length);
      }
    }),
  );
  return out;
}

function howOf(arrays: Facts[], axes: Axis[]): HowRead {
  const finest = arrays.reduce((a, b) => (product(b.shape) > product(a.shape) ? b : a));
  return {
    axes: finest.shape.map((size, d) => ({ name: axes[d]?.name ?? "", size })),
    type: finest.type,
    bytes: finest.big ? "big" : "little",
    packing: quoted(finest.packings.filter((p) => p !== "crc32c")) || "none",
    levels: arrays.length,
  };
}

interface Checked {
  arrays: Facts[];
  /** The level looked at, and what one of its files held. */
  looked: number;
  raw?: Uint8Array;
}

/** The arrays' files against their descriptions: names, compression and number type. Undefined when none can be read. */
async function checkFiles(files: Files, given: Facts[], problems: Problem[], choices: Choices, signal: AbortSignal | undefined): Promise<Checked | undefined> {
  let arrays = given;
  // The coarsest level's files, the first the views ask for.
  const looked = arrays.reduce((best, a, k) => (product(a.shape) < product(arrays[best].shape) ? k : best), 0);
  const all = (change: Parameters<typeof rewritten>[1]) => (arrays = arrays.map((a) => rewritten(a, change)));
  if (choices.type !== undefined || choices.bytes !== undefined) all({ ...(choices.type === undefined ? {} : { type: choices.type }), ...(choices.bytes === undefined ? {} : { big: choices.bytes === "big" }) });
  let f = arrays[looked];
  if (f.width === 0) return problems.push({ code: "type-unread", said: f.type }), undefined;
  if (f.filters.length > 0) return problems.push({ code: "packing-unread", said: `the filter ${quoted(f.filters)}` }), undefined;
  if (f.half) {
    problems.push({ code: "packing-half" });
    all({});
    f = arrays[looked];
  }
  if (!f.v2 && f.meta.codecs.some((c: any) => UNPACKED.includes(plainName(c?.name) as Packing) && plainName(c.name) !== c.name)) {
    // zarr-python's names for the same codecs ("numcodecs.zlib"), which Neuroglancer does not know.
    arrays = arrays.map((a) => (a.v2 ? a : { ...a, meta: { ...a.meta, codecs: a.meta.codecs.map((c: any) => (UNPACKED.includes(plainName(c?.name) as Packing) ? { ...c, name: plainName(c.name) } : c)) } }));
    f = arrays[looked];
  }
  const elements = product(f.chunk);
  const head = f.sharded || elements * f.width > WHOLE_BYTES ? 64 : undefined;
  const at = placesToLook(f.shape, f.chunk);
  const get = async (key: string) => files(key, { ...(head === undefined ? {} : { head }), signal }).catch((error: unknown) => (signal?.aborted ? Promise.reject(error) : ("unread" as const)));
  const look = async (index: number[]): Promise<Seen | "unread"> => {
    const key = keyOf(f, index);
    const file = await get(key);
    if (file === "unread") return file;
    if (file === undefined) return { state: "gone" };
    if (f.sharded) return file.size === 0 ? { state: "bad", problem: { code: "piece-empty", where: key } } : isWebPage(file.bytes) ? { state: "bad", problem: { code: "piece-web-page", where: key } } : { state: "good" };
    return lookAt(file.bytes, file.size, f, elements, key);
  };
  const good = (s: Seen | "unread") => s === "unread" || s.state === "good";
  const gone = (list: (Seen | "unread")[]) => list.every((s) => s !== "unread" && s.state === "gone");
  let seen = await lookAround(at, look, good);
  if (gone(seen)) {
    // Under another name?
    const names = [["c/", "/"], ["c.", "."], ["", "."], ["", "/"]].filter(([prefix, separator]) => prefix !== f.prefix || separator !== f.separator);
    for (const index of at.slice(0, 2)) {
      const tried = await Promise.all(names.map(([prefix, separator]) => get(keyOf({ path: f.path, prefix, separator }, index))));
      const found = names.findIndex((_, i) => tried[i] !== undefined && tried[i] !== "unread");
      if (found === -1) continue;
      const [prefix, separator] = names[found];
      const zero = f.shape.map(() => 0);
      problems.push({ code: "names-other", said: keyOf({ ...f, path: "" }, zero), found: keyOf({ path: "", prefix, separator }, zero) });
      all({ prefix, separator });
      f = arrays[looked];
      seen = await lookAround(at, look, good);
      break;
    }
    if (gone(seen)) problems.push({ code: "files-none", found: String(at.length) });
  }
  const present = seen.filter((s): s is Exclude<Seen, { state: "gone" }> => s !== "unread" && s.state !== "gone");
  const first = present[0];
  if (first === undefined) return { arrays, looked };
  let raw = first.state === "bad" ? undefined : first.raw;
  if (first.state === "other" && present.every((s) => s.state === "other" && s.packing === first.packing && s.width === first.width)) {
    const said = f.packings.at(-1) ?? "none";
    const named = (p: string) => (p === "none" ? "not compressed" : `compressed with ${p}`);
    if (first.packing !== said) {
      if (!UNPACKED.includes(first.packing)) return problems.push({ code: "packing-unread", said: first.packing }), undefined;
      problems.push({ code: "packing-wrong", said: named(said), found: named(first.packing) });
      all({ packing: first.packing });
    }
    if (first.width !== f.width) {
      let type = typeOfWidth(f.type, first.width);
      if (raw !== undefined && WIDTH[type] !== undefined) type = likelyType(raw, type, f.big) ?? type;
      problems.push({ code: "type-wrong", said: f.type, found: type });
      all({ type });
    }
    f = arrays[looked];
  } else if (first.state !== "good") {
    // Files that differ from one another: these are damaged, the description is not.
    raw = undefined;
    const bad = present.flatMap((s) => (s.state === "good" ? [] : [s.problem]));
    problems.push({ ...bad[0], ...(bad.length > 1 ? { more: bad.length - 1 } : {}) });
  }
  const pack = f.packings.at(-1) ?? "none";
  if (![...UNPACKED, "crc32c"].includes(pack as Packing)) return problems.push({ code: "packing-unread", said: pack }), undefined;
  if (raw !== undefined && raw.length === elements * f.width) {
    const stored = f.order.map((d) => f.chunk[d]);
    if (choices.type === undefined) {
      const likely = likelyType(raw, f.type, f.big);
      if (likely !== undefined) {
        problems.push({ code: "type-doubt", said: f.type, found: likely, offer: { type: f.type } });
        all({ type: likely });
      }
    }
    if (choices.bytes === undefined && otherOrder(raw, f.type, f.big, stored)) problems.push({ code: "byte-order", offer: { bytes: f.big ? "little" : "big" } });
    if (/^float/.test(f.type)) {
      const none = (bytes: Uint8Array) => numbersOf(bytes, f.type, f.big).every((v) => Number.isNaN(v));
      if (none(raw)) {
        const others = await Promise.all(at.slice(1).map(look));
        if (others.every((s) => s === "unread" || s.state !== "good" || s.raw === undefined || none(s.raw))) problems.push({ code: "values-nan" });
      }
    }
  }
  return { arrays, looked, ...(raw === undefined ? {} : { raw }) };
}

/**
 * Whether the numbers held in each voxel are along the axis said to hold
 * them, or along the array's first or last: from the levels, whose number
 * along that axis stays the same, or from one file, whose values jump along
 * it and change little along the others.
 */
async function componentsWhereTheyAre(fitted: Fitted, shapes: number[][], { arrays, looked, raw }: Checked, problems: Problem[]): Promise<Fitted> {
  const { axes, from } = fitted;
  const rank = axes.length;
  const shape = shapes[0];
  const extra = axes.flatMap((a, d) => (!isSpace(a) && shape[d] > 1 ? [d] : []));
  if (extra.length !== 1 || rank < 4) return fitted;
  const d = extra[0];
  const ends = [0, rank - 1].filter((e) => e !== d && isSpace(axes[e]) && perVoxel(shape[e]) && shape[e] <= shape[d]);
  if (ends.length === 0) return fitted;
  const move = (e: number): Fitted => {
    const order = axes.map((_, k) => k).filter((k) => k !== d);
    order.splice(e, 0, d);
    return { axes: order.map((k) => axes[k]), from: order.map((k) => from[k]) };
  };
  const place = (k: number) => (k === 0 ? "first" : k === rank - 1 ? "last" : "in between");
  const steady = (k: number) => shapes.every((s) => s[k] === shape[k]);
  const shrinks = shapes.length > 1 && shapes.some((s) => s.some((n, k) => n !== shape[k]));
  if (shrinks) {
    const only = ends.filter(steady);
    if (steady(d) || only.length !== 1) return fitted;
    problems.push({ code: "axes-moved", said: place(d), found: place(only[0]) });
    return move(only[0]);
  }
  const f = arrays[looked];
  const e = ends.at(-1)!;
  // Without a sign in the files, what the description says stands, unless its own number makes no sense: any number of time points does.
  const plausible = axes[d].type === "time" || axes[d].name === "t" || perVoxel(shape[d]);
  const doubt = { code: "axes-moved-doubt", said: place(d), found: place(e), offer: { axes: move(e).axes.map((a) => a.name) } };
  const undecided = (): Fitted => {
    if (!plausible) problems.push(doubt);
    return fitted;
  };
  if (raw === undefined || raw.length !== product(f.chunk) * f.width) return undecided();
  const values = numbersOf(raw, f.type, f.big);
  const stored = f.order.map((k) => f.chunk[k]);
  const along = (k: number) => stepAlong(values, stored, f.order.indexOf(k));
  const [said, other] = [along(d), along(e)];
  // (A file one step thick along an axis cannot tell of it.)
  if (said === undefined || other === undefined || (said === 0 && other === 0)) return undecided();
  if (said >= (plausible ? 1 : 2) * other) return fitted;
  if (other >= 3 * said) {
    problems.push({ code: "axes-moved", said: place(d), found: place(e) });
    return move(e);
  }
  problems.push(doubt);
  return fitted;
}

// ------------------------------------------------------------ N5 and precomputed

type ReadJson = (path: string) => Promise<{ value?: any; problem?: Problem }>;

async function examineN5(files: Files, json: ReadJson, out: Examined, stop: (p: Problem) => Examined, choices: Choices, signal: AbortSignal | undefined): Promise<Examined> {
  const top = await json("attributes.json");
  if (top.value === undefined) return stop(top.problem ?? { code: "description-missing", where: "attributes.json" });
  out.group = top.value;
  if (top.value.dimensions !== undefined) return out;
  const levels: { path: string; meta: any }[] = [];
  out.levels = Array.from({ length: 32 }, (_, k) => `s${k}`);
  const many = (top.value.scales ?? top.value.downsamplingFactors ?? [0]).length;
  for (const r of await Promise.all(Array.from({ length: Math.min(many, 32) }, (_, k) => json(`s${k}/attributes.json`).then((a) => ({ k, ...a }))))) {
    if (r.value?.dimensions !== undefined) levels.push({ path: `s${r.k}`, meta: r.value });
    else if (r.problem !== undefined) out.problems.push(r.problem);
    else out.problems.push({ code: "level-missing", where: `s${r.k}` });
  }
  if (levels.length === 0) {
    out.problems = [out.problems.find((p) => p.code !== "level-missing") ?? { code: "levels-gone", where: "s0" }];
    return out;
  }
  const size = ["resolution"].find((k) => Array.isArray(top.value[k])) ?? "";
  const list = (top.value.pixelResolution?.dimensions ?? top.value[size]) as unknown[] | undefined;
  const names = (top.value.axes as string[] | undefined) ?? ["x", "y", "z", "t", "c"].slice(0, levels[0].meta.dimensions.length);
  const { path, meta } = levels.at(-1)!;
  let type = String(meta.dataType);
  const compression = meta.compression ?? { type: meta.compressionType ?? "raw" };
  const said = compression.type === "raw" ? "none" : compression.type === "gzip" && compression.useZlib ? "zlib" : String(compression.type);
  out.how = { axes: names.map((name, d) => ({ name, size: Number(levels[0].meta.dimensions[d]) })), type, bytes: "big", packing: said, levels: levels.length };
  if (choices.asDescribed) {
    tellConverted(type, out.problems);
    return out;
  }
  const pixelUnit = top.value.pixelResolution?.unit;
  const strange = [...new Set([...(Array.isArray(top.value.units) ? top.value.units : []), pixelUnit])].filter((u) => typeof u === "string" && u !== "" && knownUnitMm(u) === undefined);
  if (strange.length > 0) {
    // As an image that gives none: the user is asked when it is needed.
    out.problems.push({ code: "unit-unknown", said: strange.join("\", \"") });
    out.group = structuredClone(top.value);
    delete out.group.units;
    delete out.group.pixelResolution?.unit;
    out.files.set("attributes.json", out.group);
  }
  const right = rightSizes(list, names, out.problems);
  if (right !== undefined) {
    out.group = structuredClone(out.group);
    if (out.group.pixelResolution?.dimensions !== undefined) out.group.pixelResolution.dimensions = right;
    else out.group[size] = right;
    out.files.set("attributes.json", out.group);
  }
  if (choices.type !== undefined) type = choices.type;
  out.how = { ...out.how, type };
  let packing = said;
  const give = () => {
    for (const l of levels) {
      const { compressionType: _, ...rest } = l.meta;
      out.files.set(`${l.path}/attributes.json`, { ...rest, dataType: type, compression: packing === said ? compression : { type: packing === "none" ? "raw" : packing === "zlib" ? "gzip" : packing, ...(packing === "zlib" ? { useZlib: true } : {}) } });
    }
  };
  if (WIDTH[type] === undefined) return stop({ code: "type-unread", said: type });
  const looks = await lookAround(
    placesToLook(meta.dimensions, meta.blockSize),
    async (index): Promise<Seen | undefined> => {
      const where = `${path}/${index.join("/")}`;
      const file = await files(where, { signal }).catch(() => undefined);
      if (file === undefined) return undefined;
      return lookAtN5(file.bytes, { packings: said === "none" ? [] : [said], width: WIDTH[type] }, where);
    },
    (s) => s?.state === "good",
  );
  const present = looks.filter((s): s is Exclude<Seen, { state: "gone" }> => s !== undefined);
  if (present.length === 0) out.problems.push({ code: "files-none", found: String(looks.length) });
  const first = present[0];
  if (first?.state === "other" && present.every((s) => s.state === "other" && s.packing === first.packing && s.width === first.width)) {
    if (first.packing !== said) {
      if (!UNPACKED.includes(first.packing)) return stop({ code: "packing-unread", said: first.packing });
      const words = (p: string) => (p === "none" ? "not compressed" : `compressed with ${p}`);
      out.problems.push({ code: "packing-wrong", said: words(said), found: words(first.packing) });
      packing = first.packing;
    }
    if (first.width !== WIDTH[type]) {
      const found = typeOfWidth(type, first.width);
      out.problems.push({ code: "type-wrong", said: type, found });
      type = found;
    }
    give();
  } else {
    if (!UNPACKED.includes(said as Packing)) return stop({ code: "packing-unread", said });
    const bad = present.flatMap((s) => (s.state === "good" ? [] : [s.problem]));
    if (bad.length > 0) out.problems.push({ ...bad[0], ...(bad.length > 1 ? { more: bad.length - 1 } : {}) });
  }
  if (choices.type !== undefined) give();
  out.how = { ...out.how, type, packing };
  out.pieces = (n) =>
    levels.flatMap((l) =>
      placesToLook(l.meta.dimensions, l.meta.blockSize, n).map((index) => {
        const where = `${l.path}/${index.join("/")}`;
        return { path: where, look: (bytes) => lookAtN5(bytes, { packings: packing === "none" ? [] : [packing], width: WIDTH[type] }, where) };
      }),
    );
  tellConverted(type, out.problems);
  return out;
}

/** Says so when the views are to convert numbers of this type (./drawn.ts). */
function tellConverted(type: string, problems: Problem[], labels = false): void {
  const found = drawnAs(type, labels);
  if (found !== undefined) problems.push({ code: "type-converted", said: type, found });
}

/** One N5 block: its own header first, with the size it is. */
export async function lookAtN5(bytes: Uint8Array, said: { packings: readonly string[]; width: number }, where: string): Promise<Seen> {
  if (bytes.length === 0) return { state: "bad", problem: { code: "piece-empty", where } };
  if (isWebPage(bytes)) return { state: "bad", problem: { code: "piece-web-page", where } };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rank = bytes.length < 4 ? 0 : view.getUint16(2);
  const from = 4 + 4 * rank + (rank > 0 && view.getUint16(0) === 1 ? 4 : 0);
  if (rank === 0 || rank > 8 || bytes.length < from) return { state: "bad", problem: { code: "piece-broken", where } };
  const elements = product(Array.from({ length: rank }, (_, d) => view.getUint32(4 + 4 * d)));
  return lookAt(bytes.subarray(from), bytes.length - from, said, elements, where);
}

/** Voxel sizes with those no voxel has replaced by the others' mean; undefined when all are good. */
function rightSizes(list: unknown[] | undefined, names: readonly string[], problems: Problem[]): number[] | undefined {
  if (list === undefined || list.every(goodSize)) return undefined;
  const good = list.filter(goodSize) as number[];
  const mean = good.length === 0 ? 1 : good.reduce((a, b) => a + b, 0) / good.length;
  const bad = list.flatMap((v, d) => (goodSize(v) ? [] : [d]));
  problems.push({ code: "scale-axis", where: quoted(bad.map((d) => names[d] ?? String(d))), said: String(list[bad[0]] ?? "not a number") });
  return list.map((v) => (goodSize(v) ? (v as number) : typeof v === "number" && v < 0 && Number.isFinite(v) ? -v : mean));
}

/** A precomputed scale's chunk: its file, named by the voxels it holds, and how many they are. */
function fileOfChunk(scale: any, index: number[]): { where: string; elements: number } {
  const lo = index.map((i, d) => i * scale.chunk_sizes[0][d]);
  const hi = lo.map((v, d) => Math.min(v + scale.chunk_sizes[0][d], scale.size[d]));
  const offset = (scale.voxel_offset ?? [0, 0, 0]) as number[];
  return { where: `${scale.key}/${lo.map((v, d) => `${v + offset[d]}-${hi[d] + offset[d]}`).join("_")}`, elements: product(hi.map((v, d) => v - lo[d])) };
}

/** A precomputed chunk's file against its description; `size` of a raw one, in bytes. */
async function lookAtPrecomputed(bytes: Uint8Array, size: number, encoding: string, needed: number, where: string): Promise<Seen> {
  if (encoding === "raw" && packingOf(bytes, size) === undefined) return lookAt(bytes, size, { packings: [], width: 1 }, needed, where);
  const bad = (code: string): Seen => ({ state: "bad", problem: { code, where } });
  if (size === 0) return bad("piece-empty");
  if (isWebPage(bytes)) return bad("piece-web-page");
  // (A server that keeps its files gzipped sends them unpacked; one kept so on a plain server is read by the views too.)
  const kept = packingOf(bytes, size);
  return ["jpeg", "png"].includes(encoding) && kept !== encoding && kept !== "gzip" ? bad("piece-broken") : { state: "good" };
}

async function examinePrecomputed(files: Files, json: ReadJson, out: Examined, stop: (p: Problem) => Examined, choices: Choices, signal: AbortSignal | undefined): Promise<Examined> {
  const info = await json("info");
  if (info.value === undefined) return stop(info.problem ?? { code: "description-missing", where: "info" });
  out.group = info.value;
  const scales = info.value.scales;
  // (Meshes, skeletons and annotations have an info file of their own kind.)
  if (!Array.isArray(scales)) return out;
  if (scales.length === 0) return stop({ code: "no-levels" });
  let value = structuredClone(info.value);
  const type = String(value.data_type).toLowerCase();
  const channels = Number(value.num_channels ?? 1);
  const s = value.scales.at(-1);
  const how = (t: string, encoding: string, c: number): HowRead => ({ axes: [...s.size.map((_: number, d: number) => ({ name: "xyz"[d], size: value.scales[0].size[d] })), ...(c > 1 ? [{ name: "c", size: c }] : [])], type: t, bytes: "little", packing: encoding === "raw" ? "none" : encoding, levels: value.scales.length });
  out.how = how(type, s.encoding, channels);
  if (choices.asDescribed) return out;
  let changed = false;
  for (const s of value.scales) {
    const right = rightSizes(s.resolution, ["x", "y", "z"], out.problems);
    if (right !== undefined) [s.resolution, changed] = [right, true];
  }
  out.problems.splice(1, Math.max(0, out.problems.filter((p) => p.code === "scale-axis").length - 1));
  if (WIDTH[type] === undefined) return stop({ code: "type-unread", said: type });
  const drawn = drawnAs(type);
  if (drawn !== undefined) out.problems.push({ code: "type-not-drawn", said: type, found: drawn });
  const known = ["raw", "jpeg", "compressed_segmentation", "png", "compresso", "jxl"];
  if (s.sharding === undefined || s.sharding === null) {
    const looks = await lookAround(
      placesToLook(s.size, s.chunk_sizes[0]),
      async (index) => {
        const { where, elements } = fileOfChunk(s, index);
        const file = await files(where, { signal }).catch(() => undefined);
        return file === undefined ? undefined : { ...file, where, elements };
      },
      (f) => f !== undefined && f.size > 0 && (s.encoding === "raw" ? f.size === f.elements * WIDTH[type] * channels : packingOf(f.bytes, f.size) === s.encoding),
    );
    const present = looks.filter((f) => f !== undefined);
    if (present.length === 0) out.problems.push({ code: "files-none", found: String(looks.length) });
    /** What a raw file's size says it holds: numbers of one width, some for each voxel. */
    const rawAs = (f: (typeof present)[number]): string | undefined => {
      if (packingOf(f.bytes, f.size) !== undefined) return undefined;
      const each = f.size / f.elements;
      if (each === WIDTH[type] * channels) return `${type}|${channels}`;
      if (channels > 1 && each === WIDTH[type]) return `${type}|1`;
      return [1, 2, 4, 8].includes(each / channels) ? `${typeOfWidth(type, each / channels)}|${channels}` : undefined;
    };
    const first = present[0];
    if (first !== undefined && ["raw", "jpeg", "png"].includes(s.encoding)) {
      const magic = packingOf(first.bytes, first.size);
      const raw = rawAs(first);
      const wrong = s.encoding === "raw" ? raw !== `${type}|${channels}` : magic !== s.encoding;
      if (wrong && (magic === "jpeg" || magic === "png") && present.every((f) => packingOf(f.bytes, f.size) === magic)) {
        out.problems.push({ code: "packing-wrong", said: s.encoding === "raw" ? "not compressed" : `compressed with ${s.encoding}`, found: `compressed with ${magic}` });
        for (const t of value.scales) t.encoding = magic;
        changed = true;
      } else if (wrong && raw !== undefined && present.every((f) => rawAs(f) === raw)) {
        const [t, c] = raw.split("|");
        if (s.encoding !== "raw") out.problems.push({ code: "packing-wrong", said: `compressed with ${s.encoding}`, found: "not compressed" });
        if (t !== type) out.problems.push({ code: "type-wrong", said: type, found: t });
        if (Number(c) !== channels) out.problems.push({ code: "numbers-count", said: String(channels), found: c });
        value = { ...value, data_type: t, num_channels: Number(c), scales: value.scales.map((x: any) => ({ ...x, encoding: "raw" })) };
        changed = true;
        out.how = how(t, "raw", Number(c));
      } else {
        const bad = present.filter((f) => (s.encoding === "raw" ? rawAs(f) !== `${type}|${channels}` : packingOf(f.bytes, f.size) !== s.encoding));
        if (bad.length > 0) {
          const f = bad[0];
          const code = f.size === 0 ? "piece-empty" : isWebPage(f.bytes) ? "piece-web-page" : s.encoding !== "raw" ? "piece-broken" : f.size < f.elements * WIDTH[type] * channels ? "piece-short" : "piece-size";
          out.problems.push({ code, where: f.where, said: (f.elements * WIDTH[type] * channels).toLocaleString("en-GB"), found: f.size.toLocaleString("en-GB"), ...(bad.length > 1 ? { more: bad.length - 1 } : {}) });
        }
      }
    }
  }
  if (!known.includes(value.scales.at(-1).encoding)) return stop({ code: "packing-unread", said: value.scales.at(-1).encoding });
  if (value.scales.every((x: any) => x.sharding === undefined || x.sharding === null)) {
    const width = WIDTH[String(value.data_type).toLowerCase()];
    out.pieces = (many) =>
      value.scales.flatMap((x: any) =>
        placesToLook(x.size, x.chunk_sizes[0], many).map((index): Piece => {
          const { where, elements } = fileOfChunk(x, index);
          return { path: where, look: (bytes, size) => lookAtPrecomputed(bytes, size, x.encoding, elements * width * Number(value.num_channels ?? 1), where) };
        }),
      );
  }
  if (changed) {
    out.group = value;
    out.files.set("info", value);
  }
  return out;
}
