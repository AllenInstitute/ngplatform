/**
 * MINC 1 images (`.mnc`, `.mnc.gz`), the Montreal Neurological Institute's:
 * a NetCDF classic file whose variable `image` holds the voxels, each slice
 * with its own scale (`image-min`, `image-max`), and whose variables
 * `xspace`, `yspace` and `zspace` say where they are.  Its world is RAS.
 * https://en.wikibooks.org/wiki/MINC/Reference/MINC1_File_Format_Reference
 * (MINC 2 files, which are HDF5, are not read here.)
 */
import { numbersOf } from "../../sdk/examine.js";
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

export async function mincRaster(file: Blob & { name: string }): Promise<Raster> {
  const packed = isGzip(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
  const source = await unpacked(file, 0, packed ? "gzip" : "raw")();
  const cdf = await header(source);
  const image = cdf.variables.get("image");
  if (image === undefined) throw new Error("this NetCDF file holds no MINC image");
  const read = async (v: Variable) => numbersOf(await joinedSource(pieces(cdf, v).map((p) => ({ source, ...p }))).read(0, Infinity), NAMES[v.type], true);

  const text = (v: Variable | undefined, key: string) => (typeof v?.attributes.get(key) === "string" ? (v.attributes.get(key) as string).trim() : undefined);
  const list = (v: Variable | undefined, key: string) => (Array.isArray(v?.attributes.get(key)) ? (v!.attributes.get(key) as number[]) : undefined);
  const signed = text(image, "signtype")?.startsWith("signed") ?? image.type !== 2;
  const type = ({ 1: signed ? "int8" : "uint8", 2: signed ? "int8" : "uint8", 3: signed ? "int16" : "uint16", 4: signed ? "int32" : "uint32", 5: "float32", 6: "float64" } as Record<number, DType>)[image.type];
  if (type === undefined) throw new Error(`MINC voxels of NetCDF type ${image.type} are not read`);

  // Fastest first, as the rest of the platform counts.
  const axes = image.dims.map((d) => ({ ...cdf.dims[d], length: cdf.dims[d].length || cdf.records })).reverse();
  const world = ["xspace", "yspace", "zspace"];
  const space = axes.filter((a) => world.includes(a.name));
  const others = axes.filter((a) => !world.includes(a.name) && a.length > 1);
  if (space.length === 0) throw new Error("this MINC image has no axis of space");
  if (others.length > 1) throw new Error(`a MINC image with axes ${axes.map((a) => a.name).reverse().join(", ")} is not read: ${others.length} of them are not space, and one is read`);
  const [other] = others;
  const placed = [...space, ...world.filter((n) => !space.some((a) => a.name === n)).map((name) => ({ name, length: 1 }))];
  const columns = placed.map(({ name }) => {
    const v = cdf.variables.get(name);
    const w = world.indexOf(name);
    const cosines = list(v, "direction_cosines") ?? [0, 1, 2].map((r) => (r === w ? 1 : 0));
    return { cosines, step: list(v, "step")?.[0] || 1, start: list(v, "start")?.[0] ?? 0 };
  });
  const voxelToRas = [0, 1, 2].map((r) => [...columns.map((c) => c.cosines[r] * c.step), columns.reduce((s, c) => s + c.cosines[r] * c.start, 0)]) as [Row, Row, Row];

  let scale: Raster["scale"];
  const low = cdf.variables.get("image-min");
  const high = cdf.variables.get("image-max");
  if (low !== undefined && high !== undefined && !type.startsWith("float")) {
    const bits = Number(/\d+/.exec(type)![0]);
    const whole = signed ? [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] : [0, 2 ** bits - 1];
    const range = list(image, "valid_range") ?? [list(image, "valid_min")?.[0] ?? whole[0], list(image, "valid_max")?.[0] ?? whole[1]];
    const [from, to] = [Math.min(...range), Math.max(...range)];
    if (low.dims.some((d, i) => d !== image.dims[i])) throw new Error("this MINC image's slices are scaled along an axis that is not read");
    const [mins, maxs] = await Promise.all([read(low), read(high)]);
    const slope = Array.from(mins, (m, i) => (maxs[i] - m) / (to - from));
    scale = { slope, inter: Array.from(mins, (m, i) => m - slope[i] * from) };
  }
  const own = pieces(cdf, image);
  const step = other?.name === "time" ? list(cdf.variables.get("time"), "step")?.[0] : undefined;
  return {
    format: "MINC image",
    size: placed.map((a) => a.length) as [number, number, number],
    voxelToRas,
    unit: "mm",
    space: [...cdf.variables.values()].some((v) => text(v, "spacetype")?.startsWith("talairach")) ? 3 : 1,
    extra: other === undefined ? undefined : { name: other.name === "time" ? "t" : "c", size: other.length, at: axes.slice(0, axes.indexOf(other)).filter((a) => world.includes(a.name)).length as 0 | 1 | 2 | 3, ...(step !== undefined && step > 0 ? { step } : {}) },
    type,
    littleEndian: false,
    scale,
    data: () => Promise.resolve(own.length === 1 ? source : joinedSource(own.map((p) => ({ source, ...p })))),
    offset: own.length === 1 ? own[0].start : 0,
  };
}
