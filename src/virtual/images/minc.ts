/**
 * MINC images (`.mnc`, `.mnc.gz`), the Montreal Neurological Institute's.
 * MINC 1 is a NetCDF classic file whose variable `image` holds the voxels, each slice
 * with its own scale (`image-min`, `image-max`), and whose variables
 * `xspace`, `yspace` and `zspace` say where they are.  Its world is RAS.
 * https://en.wikibooks.org/wiki/MINC/Reference/MINC1_File_Format_Reference
 * MINC 2 says the same in an HDF5 file, its voxels in chunks.
 */
import { numbersOf } from "../../sdk/numbers.js";
import { Hdf5 } from "../hdf5.js";
import { flatSource } from "./hdf_images.js";
import type { DType } from "./nifti.js";
import { joinedSource, type Raster, type Row, unpacked } from "./raster.js";
import { type ByteSource, isGzip } from "./store.js";

export const MINC_FILE = /\.mnc(\.gz)?$/i;

type Value = number[] | string;
interface Variable {
  name: string;
  /** Its dimensions' numbers, slowest first. */
  dims: number[];
  attributes: Map<string, Value>;
  type: number;
  size: number;
  begin: number;
}
export interface NetCdf {
  records: number;
  /** The unlimited dimension's length is 0. */
  dims: { name: string; length: number }[];
  variables: Map<string, Variable>;
}

const WIDTH = [0, 1, 1, 2, 4, 4, 8, 1, 2, 4, 8, 8];
const NAMES = ["", "int8", "uint8", "int16", "int32", "float32", "float64", "uint8", "uint16", "uint32", "int64", "uint64"];

class Short extends Error {}

/** A NetCDF classic header (versions 1, 2 and 5). */
export function parseNetCdf(bytes: Uint8Array): NetCdf {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[3];
  if (bytes[0] !== 0x43 || bytes[1] !== 0x44 || bytes[2] !== 0x46 || ![1, 2, 5].includes(version)) throw new Error("not a NetCDF file");
  let at = 4;
  const need = (n: number) => {
    if (at + n > bytes.byteLength) throw new Short();
    at += n;
    return at - n;
  };
  const int = () => view.getUint32(need(4));
  const count = version === 5 ? () => Number(view.getBigUint64(need(8))) : int;
  const offset = version === 1 ? int : () => Number(view.getBigUint64(need(8)));
  const padded = (n: number) => {
    const from = need(n);
    return bytes.subarray(from, from + n);
  };
  const pad = (n: number) => need((4 - (n % 4)) % 4);
  const name = () => {
    const n = count();
    const text = new TextDecoder().decode(padded(n));
    pad(n);
    return text;
  };
  const list = <T>(read: () => T): T[] => {
    int(); // Which list it is; 0 for none.
    return Array.from({ length: count() }, read);
  };
  const attributes = () =>
    new Map(
      list((): [string, Value] => {
        const key = name();
        const type = int();
        const n = count();
        const raw = padded(n * WIDTH[type]);
        pad(n * WIDTH[type]);
        return [key, type === 2 ? new TextDecoder("latin1").decode(raw).replace(/\0+$/, "") : [...numbersOf(raw, NAMES[type], true)]];
      }),
    );
  const records = count();
  const dims = list(() => ({ name: name(), length: count() }));
  attributes();
  const variables = list((): Variable => ({ name: name(), dims: Array.from({ length: count() }, count), attributes: attributes(), type: int(), size: count(), begin: offset() }));
  return { records: records === 0xffffffff ? 0 : records, dims, variables: new Map(variables.map((v) => [v.name, v])) };
}

async function header(source: ByteSource): Promise<NetCdf> {
  for (let length = 2 ** 16; ; length *= 8) {
    try {
      return parseNetCdf(await source.read(0, Math.min(length, source.size)));
    } catch (e) {
      if (!(e instanceof Short)) throw e;
      if (length >= source.size) throw new Error("the file ends within its header: it was not copied whole");
    }
  }
}

/** A variable's pieces: one, or one a record where it grows along the unlimited dimension. */
function pieces(file: NetCdf, v: Variable): { start: number; size: number }[] {
  const recorded = (w: Variable) => w.dims.length > 0 && file.dims[w.dims[0]].length === 0;
  const voxels = v.dims.reduce((n, d) => n * (file.dims[d].length || 1), 1) * WIDTH[v.type];
  if (!recorded(v)) return [{ start: v.begin, size: voxels }];
  const all = [...file.variables.values()].filter(recorded);
  const stride = all.length === 1 ? voxels : all.reduce((n, w) => n + 4 * Math.ceil((w.dims.reduce((m, d) => m * (file.dims[d].length || 1), 1) * WIDTH[w.type]) / 4), 0);
  return Array.from({ length: file.records }, (_, i) => ({ start: v.begin + i * stride, size: voxels }));
}

/** A MINC image as either kind of file has it. */
interface Minc {
  type: DType;
  littleEndian: boolean;
  /** Its axes, slowest first. */
  axes: { name: string; length: number }[];
  /** The least and most a stored number may be; none: all its type holds. */
  range?: number[];
  /** Each slice's least and most value, slices in the file's order; `axes` names the axes they run along. */
  low?: { axes: string[]; values: ArrayLike<number> };
  high?: { axes: string[]; values: ArrayLike<number> };
  /** What is said of an axis. */
  about(name: string): { step?: number; start?: number; cosines?: number[]; space?: string } | undefined;
  source: ByteSource;
  offset: number;
}

async function minc1(source: ByteSource): Promise<Minc> {
  const cdf = await header(source);
  const image = cdf.variables.get("image");
  if (image === undefined) throw new Error("this NetCDF file holds no MINC image");
  const read = async (v: Variable) => numbersOf(await joinedSource(pieces(cdf, v).map((p) => ({ source, ...p }))).read(0, Infinity), NAMES[v.type], true);
  const text = (v: Variable | undefined, key: string) => (typeof v?.attributes.get(key) === "string" ? (v.attributes.get(key) as string).trim() : undefined);
  const list = (v: Variable | undefined, key: string) => (Array.isArray(v?.attributes.get(key)) ? (v!.attributes.get(key) as number[]) : undefined);
  const signed = text(image, "signtype")?.startsWith("signed") ?? image.type !== 2;
  const type = ({ 1: signed ? "int8" : "uint8", 2: signed ? "int8" : "uint8", 3: signed ? "int16" : "uint16", 4: signed ? "int32" : "uint32", 5: "float32", 6: "float64" } as Record<number, DType>)[image.type];
  if (type === undefined) throw new Error(`MINC voxels of NetCDF type ${image.type} are not read`);
  const ends = async (name: string) => {
    const v = cdf.variables.get(name);
    return v && { axes: v.dims.map((d) => cdf.dims[d].name), values: await read(v) };
  };
  const [least, most] = [list(image, "valid_min")?.[0], list(image, "valid_max")?.[0]];
  const own = pieces(cdf, image);
  return {
    type,
    littleEndian: false,
    axes: image.dims.map((d) => ({ name: cdf.dims[d].name, length: cdf.dims[d].length || cdf.records })),
    range: list(image, "valid_range") ?? (least !== undefined && most !== undefined ? [least, most] : undefined),
    low: await ends("image-min"),
    high: await ends("image-max"),
    about: (name) => {
      const v = cdf.variables.get(name);
      return v && { step: list(v, "step")?.[0], start: list(v, "start")?.[0], cosines: list(v, "direction_cosines"), space: text(v, "spacetype") };
    },
    source: own.length === 1 ? source : joinedSource(own.map((p) => ({ source, ...p }))),
    offset: own.length === 1 ? own[0].start : 0,
  };
}

async function minc2(source: ByteSource): Promise<Minc> {
  const h5 = await Hdf5.open(source);
  const at = "minc-2.0/image/0";
  const array = await h5.slices(`${at}/image`);
  if (array === undefined) throw new Error("this HDF5 file holds no MINC image of plain numbers");
  const said = (await h5.attributes(`${at}/image`)) ?? {};
  const order = (v: unknown) => (typeof v === "string" ? v.split(",").map((n) => n.trim()).filter(Boolean) : []);
  const names = order(said.dimorder);
  if (names.length !== array.shape.length) throw new Error("the MINC image does not name its axes");
  const ends = async (name: string) => {
    const values = (await h5.read(`${at}/${name}`))?.values;
    return values && { axes: order((await h5.attributes(`${at}/${name}`))?.dimorder), values: Array.from(values as Float64Array, Number) };
  };
  const about = new Map<string, Record<string, unknown>>();
  for (const name of new Set([...names, "xspace", "yspace", "zspace"])) {
    const found = await h5.attributes(`minc-2.0/dimensions/${name}`);
    if (found !== undefined) about.set(name, found);
  }
  const number = (v: unknown) => (typeof v === "number" ? v : typeof v === "object" ? Number((v as ArrayLike<number>)[0]) : undefined);
  const range = said.valid_range;
  return {
    type: array.type,
    littleEndian: true,
    axes: names.map((name, d) => ({ name, length: array.shape[d] })),
    range: typeof range === "object" ? Array.from(range as ArrayLike<number>, Number) : undefined,
    low: await ends("image-min"),
    high: await ends("image-max"),
    about: (name) => {
      const v = about.get(name);
      return v && { step: number(v.step), start: number(v.start), cosines: typeof v.direction_cosines === "object" ? Array.from(v.direction_cosines as ArrayLike<number>, Number) : undefined, space: typeof v.spacetype === "string" ? v.spacetype : undefined };
    },
    source: flatSource(array),
    offset: 0,
  };
}

export async function mincRaster(file: Blob & { name: string }): Promise<Raster> {
  const packed = isGzip(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
  const source = await unpacked(file, 0, packed ? "gzip" : "raw")();
  const m = (await source.read(0, 1))[0] === 0x89 ? await minc2(source) : await minc1(source);
  const { type } = m;

  // Fastest first, as the rest of the platform counts.
  const axes = [...m.axes].reverse();
  const world = ["xspace", "yspace", "zspace"];
  const space = axes.filter((a) => world.includes(a.name));
  const others = axes.filter((a) => !world.includes(a.name) && a.length > 1);
  if (space.length === 0) throw new Error("this MINC image has no axis of space");
  if (others.length > 1) throw new Error(`a MINC image with axes ${m.axes.map((a) => a.name).join(", ")} is not read: ${others.length} of them are not space, and one is read`);
  const [other] = others;
  const placed = [...space, ...world.filter((n) => !space.some((a) => a.name === n)).map((name) => ({ name, length: 1 }))];
  const columns = placed.map(({ name }) => {
    const about = m.about(name);
    const w = world.indexOf(name);
    return { cosines: about?.cosines?.length === 3 ? about.cosines : [0, 1, 2].map((r) => (r === w ? 1 : 0)), step: about?.step || 1, start: about?.start ?? 0 };
  });
  const voxelToRas = [0, 1, 2].map((r) => [...columns.map((c) => c.cosines[r] * c.step), columns.reduce((s, c) => s + c.cosines[r] * c.start, 0)]) as [Row, Row, Row];

  let scale: Raster["scale"];
  if (m.low !== undefined && m.high !== undefined && !type.startsWith("float")) {
    const bits = Number(/\d+/.exec(type)![0]);
    const range = m.range ?? (type.startsWith("u") ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1]);
    const [from, to] = [Math.min(...range), Math.max(...range)];
    if (m.low.axes.some((a, i) => a !== m.axes[i].name)) throw new Error("this MINC image's slices are scaled along an axis that is not read");
    const [mins, maxs] = [m.low.values, m.high.values];
    const slope = Array.from(mins, (least, i) => (maxs[i] - least) / (to - from));
    scale = { slope, inter: Array.from(mins, (least, i) => least - slope[i] * from) };
  }
  const step = other?.name === "time" ? m.about("time")?.step : undefined;
  return {
    format: "MINC image",
    size: placed.map((a) => a.length) as [number, number, number],
    voxelToRas,
    unit: "mm",
    space: world.some((n) => m.about(n)?.space?.startsWith("talairach")) ? 3 : 1,
    extra: other === undefined ? undefined : { name: other.name === "time" ? "t" : "c", size: other.length, at: axes.slice(0, axes.indexOf(other)).filter((a) => world.includes(a.name)).length as 0 | 1 | 2 | 3, ...(step !== undefined && step > 0 ? { step } : {}) },
    type,
    littleEndian: m.littleEndian,
    scale,
    data: () => Promise.resolve(m.source),
    offset: m.offset,
  };
}
