/**
 * The images in an HDF5 file.  Known: BigDataViewer's (`.h5` with its
 * `.xml` beside it) and Imaris's (`.ims`), both with their own coarser
 * levels; NWB's recordings (`.nwb`); and, in any other file, each array of
 * two to four axes that is large enough to be a picture (ilastik's exports,
 * h5py's).  Nothing but their descriptions is read to list them.
 *
 * A file with one image is that image.  Each of several is a file of its
 * own by name, `<file's name>~<path, with + for />.hdfimage`, holding the
 * same bytes, as a filtered view of an image is (open.ts).
 */
import { type HdfSlices, Hdf5 } from "../hdf5.js";
import { type BlockLevel, BlockStore } from "./blocks.js";
import { HDF_FILE, HDF_PART, partName } from "./hdf_names.js";
import type { DType } from "./nifti.js";
import { type Raster, rasterStore, type Row } from "./raster.js";
import { blobSource, type ByteSource, LABEL_NAME, type VirtualStore } from "./store.js";

export interface HdfPicture {
  /** Its place in the file ("" for the whole of it). */
  path: string;
  name: string;
  format: string;
  label?: boolean;
  /** Several channels, a layer for each. */
  channels?: number;
  open(file: Blob): Promise<VirtualStore & { name: string }>;
}

const WIDTH: Record<DType, number> = { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, uint64: 8, int64: 8, float32: 4, float64: 8 };

/** An array read by the box, as if its elements lay in one piece, row by row. */
export function flatSource(array: HdfSlices, type: DType = array.type): ByteSource {
  const { shape } = array;
  const width = WIDTH[type];
  const strides = shape.map((_, d) => shape.slice(d + 1).reduce((a, b) => a * b, 1));
  const total = shape.reduce((a, b) => a * b, 1);
  /** Boxes that make up elements [a, b): at most one part row before and after the whole ones, at each axis. */
  const boxes = (a: number, b: number, d: number, at: number[]): { lo: number[]; hi: number[]; from: number }[] => {
    const rest = shape.slice(d + 1);
    const box = (first: number, last: number, from: number) => ({ lo: [...at, first, ...rest.map(() => 0)], hi: [...at.map((v) => v + 1), last, ...rest], from });
    if (d === shape.length - 1) return [box(a, b, 0)];
    const n = strides[d];
    const [first, last] = [Math.ceil(a / n), Math.floor(b / n)];
    const within = (i: number, from: number, to: number, offset: number) => boxes(from, to, d + 1, [...at, i]).map((x) => ({ ...x, from: x.from + offset }));
    if (first > last) return within(last, a - last * n, b - last * n, 0);
    return [
      ...(first * n > a ? within(first - 1, a - (first - 1) * n, n, 0) : []),
      ...(last > first ? [box(first, last, first * n - a)] : []),
      ...(b > last * n ? within(last, 0, b - last * n, last * n - a) : []),
    ];
  };
  return {
    size: total * width,
    async read(start, end) {
      const a = Math.floor(start / width);
      const b = Math.min(total, Math.ceil(end / width));
      if (b <= a) return new Uint8Array(0);
      const parts = await Promise.all(boxes(a, b, 0, []).map(async ({ lo, hi, from }) => ({ from, bytes: await array.box(lo, hi) })));
      const out = parts.length === 1 ? parts[0].bytes : new Uint8Array((b - a) * width);
      if (parts.length > 1) for (const { from, bytes } of parts) out.set(bytes, from * width);
      return out.subarray(start - a * width, Math.min(out.length, end - a * width));
    },
  };
}

const IDENTITY: [Row, Row, Row] = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
const placed = (step: number[], origin = [0, 0, 0]): [Row, Row, Row] => IDENTITY.map((row, r) => [...row.slice(0, 3).map((v) => v * step[r]), origin[r]]) as [Row, Row, Row];

/** Text or numbers of an attribute; Imaris keeps text as single letters. */
const textOf = (v: unknown): string => (Array.isArray(v) ? v.join("") : v === undefined ? "" : String(v)).replace(/\0/g, "").trim();
const listOf = (v: unknown): number[] => (v !== undefined && typeof v !== "string" ? Array.from(typeof v === "object" ? (v as ArrayLike<number>) : [v as number], Number) : []);
const nameOf = (file: string) => file.replace(HDF_FILE, "").replace(/\.mnc$/i, "");

/** A time axis's whole steps, or its median one. */
function stepOf(times: number[]): number | undefined {
  const steps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  return steps.length > 0 && steps[steps.length >> 1] > 0 ? steps[steps.length >> 1] : undefined;
}

// ---------------------------------------------------------------- Imaris

async function imaris(h5: Hdf5, file: string): Promise<HdfPicture[] | undefined> {
  const names = await h5.children("DataSet");
  const levels = names?.filter((n) => /^ResolutionLevel \d+$/.test(n)).length ?? 0;
  if (levels === 0) return undefined;
  const count = async (path: string, word: string) => (await h5.children(path))?.filter((n) => n.startsWith(`${word} `)).length ?? 0;
  const times = await count("DataSet/ResolutionLevel 0", "TimePoint");
  const channels = await count("DataSet/ResolutionLevel 0/TimePoint 0", "Channel");
  if (times === 0 || channels === 0) return undefined;
  const name = nameOf(file);
  const at = (r: number, t: number, c: number) => `DataSet/ResolutionLevel ${r}/TimePoint ${t}/Channel ${c}`;
  const open = async () => {
    const image = (await h5.attributes("DataSetInfo/Image")) ?? {};
    const number = (key: string) => Number(textOf(image[key]) || NaN);
    const read = new Map<string, Promise<HdfSlices | undefined>>();
    const array = (path: string) => read.get(path) ?? read.set(path, h5.slices(path)).get(path)!;
    const made: BlockLevel[] = [];
    let full: number[] = [];
    let type: DType | undefined;
    for (let r = 0; r < levels; ++r) {
      const data = await array(`${at(r, 0, 0)}/Data`);
      if (data === undefined) break;
      // Its arrays are filled up to whole chunks; the image's own size is said beside them.
      const said = (await h5.attributes(at(r, 0, 0))) ?? {};
      const size = ["X", "Y", "Z"].map((a, i) => Number(textOf(said[`ImageSize${a}`])) || data.shape[2 - i]) as [number, number, number];
      if (r === 0) [full, type] = [size, data.type];
      made.push({
        size,
        factor: size.map((n, a) => nominal(full[a] / n)) as [number, number, number],
        chunk: [...(data.chunk ?? data.shape)].reverse() as [number, number, number],
        box: async (t, c, lo, hi) => (await array(`${at(r, t, c)}/Data`))?.box([...lo].reverse(), [...hi].reverse()),
      });
    }
    if (type === undefined) throw new Error("the Imaris file's image is not there");
    const low = [0, 1, 2].map((a) => number(`ExtMin${a}`));
    const high = [0, 1, 2].map((a) => number(`ExtMax${a}`));
    const step = [0, 1, 2].map((a) => (high[a] - low[a]) / full[a]);
    const known = step.every((s) => Number.isFinite(s) && s > 0);
    const about = await Promise.all(
      Array.from({ length: channels }, async (_, c) => {
        const said = (await h5.attributes(`DataSetInfo/Channel ${c}`)) ?? {};
        const colour = textOf(said.Color).split(/\s+/).map(Number);
        const range = textOf(said.ColorRange).split(/\s+/).map(Number);
        return {
          label: textOf(said.Name) || `Channel ${c + 1}`,
          ...(colour.length === 3 && colour.every((v) => v >= 0 && v <= 1) ? { color: colour.map((v) => Math.round(255 * v).toString(16).padStart(2, "0")).join("").toUpperCase() } : {}),
          ...(range.length === 2 && range[1] > range[0] ? { window: range as [number, number] } : {}),
        };
      }),
    );
    const info = times > 1 ? ((await h5.attributes("DataSetInfo/TimeInfo")) ?? {}) : {};
    const moments = Array.from({ length: Math.min(times, 50) }, (_, t) => Date.parse(`${textOf(info[`TimePoint${t + 1}`]).replace(" ", "T")}Z`) / 1000).filter(Number.isFinite);
    const unit = textOf(image.Unit).toLowerCase();
    return new BlockStore(
      {
        about: "Imaris image",
        type,
        levels: made,
        times,
        step: stepOf(moments),
        channels: about,
        // (The extent runs to the voxels' outer edges.)
        toWorld: known ? placed(step, low.map((l, a) => l + step[a] / 2)) : IDENTITY,
        unit: known ? (unit === "nm" ? "nanometer" : unit === "mm" ? "millimeter" : unit === "m" ? "meter" : "micrometer") : undefined,
      },
      name,
    );
  };
  return [{ path: "", name, format: "Imaris image", channels, open }];
}

/** A level's scale: the whole number it is within a few per cent of (sizes are rounded), else the ratio itself. */
function nominal(ratio: number): number {
  const whole = Math.round(ratio);
  return Math.abs(ratio - whole) / whole < 0.05 ? whole : ratio;
}

// ---------------------------------------------------------------- BigDataViewer

const times4 = (a: Row[], b: Row[]): Row[] => a.map((row) => [0, 1, 2, 3].map((c) => row[0] * b[0][c] + row[1] * b[1][c] + row[2] * b[2][c] + (c === 3 ? row[3] : 0)) as Row);

interface Setup {
  name?: string;
  size?: number[];
  voxel?: number[];
  unit?: string;
  channel?: string;
  tile?: string;
  angle?: string;
  /** To the world, by time. */
  places: Map<number, Row[]>;
}

/** What a BigDataViewer `.xml` says of each setup (a view: a tile, an angle, a channel). */
export function parseBdvXml(text: string): Map<string, Setup> {
  const out = new Map<string, Setup>();
  const inside = (s: string, tag: string) => new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(s)?.[1].trim();
  const numbers = (s: string | undefined) => s?.split(/[\s,]+/).filter(Boolean).map(Number);
  for (const [, body] of text.matchAll(/<ViewSetup>([\s\S]*?)<\/ViewSetup>/g)) {
    const voxel = inside(body, "voxelSize");
    const ids = inside(body, "attributes") ?? "";
    out.set(inside(body, "id") ?? "", { name: inside(body, "name"), size: numbers(inside(body.replace(/<voxelSize>[\s\S]*<\/voxelSize>/, ""), "size")), voxel: voxel === undefined ? undefined : numbers(inside(voxel, "size")), unit: voxel === undefined ? undefined : inside(voxel, "unit"), channel: inside(ids, "channel"), tile: inside(ids, "tile"), angle: inside(ids, "angle"), places: new Map() });
  }
  for (const [, tag, body] of text.matchAll(/<ViewRegistration\s([^>]*)>([\s\S]*?)<\/ViewRegistration>/g)) {
    const setup = out.get(/setup="(\d+)"/.exec(tag)?.[1] ?? "");
    if (setup === undefined) continue;
    let place: Row[] = IDENTITY;
    let steps = [1, 1, 1];
    // The first in the list is the last applied.
    for (const [, affine] of body.matchAll(/<affine>([\s\S]*?)<\/affine>/g)) {
      const v = numbers(affine)!;
      if (v.length !== 12) continue;
      place = times4(place, [v.slice(0, 4), v.slice(4, 8), v.slice(8, 12)] as Row[]);
      steps = [v[0], v[5], v[10]];
    }
    // The last, the first applied, gives a voxel its size.  Some programs (BigStitcher, npy2bdv) count there in
    // voxels, the smallest side 1 or every side 1, and give the size apart: that size is then put in.
    const { voxel } = setup;
    if (voxel?.length === 3 && voxel.every((s) => s > 0) && steps.every((s) => s > 0)) {
      const ratio = voxel.map((s, a) => s / steps[a]);
      const same = ratio.every((r) => Math.abs(r / ratio[0] - 1) < 0.01);
      if (same || steps.every((s) => s === 1)) place = place.map((row, r) => row.map((v) => v * ratio[same ? 0 : r]) as Row);
    }
    setup.places.set(Number(/timepoint="(\d+)"/.exec(tag)?.[1] ?? 0), place);
  }
  return out;
}

async function bigDataViewer(h5: Hdf5, file: string, related: Record<string, File>): Promise<HdfPicture[] | undefined> {
  const top = (await h5.children("")) ?? [];
  const times = top.filter((n) => /^t\d{5}$/.test(n)).sort();
  const setups = top.filter((n) => /^s\d{2,}$/.test(n)).sort();
  if (times.length === 0 || setups.length === 0) return undefined;
  const xmls = await Promise.all(Object.values(related).filter((f) => /\.xml$/i.test(f.name)).map((f) => f.text()));
  const said = parseBdvXml(xmls.find((t) => t.includes(`>${file}<`)) ?? xmls.find((t) => t.includes("<SpimData")) ?? "");
  const name = nameOf(file);
  return setups.map((s) => {
    const about = said.get(String(Number(s.slice(1))));
    const own = about?.name && !/^\d+$/.test(about.name) ? about.name : `setup ${Number(s.slice(1))}`;
    const open = async () => {
      const resolutions = await h5.read(`${s}/resolutions`);
      if (resolutions === undefined) throw new Error(`BigDataViewer's ${s} has no table of its levels`);
      const factors = Array.from({ length: resolutions.shape[0] }, (_, l) => Array.from(resolutions.values as Float64Array).slice(3 * l, 3 * l + 3).map(Number));
      // A view need not be there at every time.
      const present: string[] = [];
      for (const t of times) if (((await h5.children(`${t}/${s}`)) ?? []).includes("0")) present.push(t);
      if (present.length === 0) throw new Error(`BigDataViewer's ${s} has no image in this file${times.length > 0 ? ": where its data are in files of their own, open the folder that holds them all" : ""}`);
      const read = new Map<string, Promise<HdfSlices | undefined>>();
      const array = (path: string) => read.get(path) ?? read.set(path, h5.slices(path)).get(path)!;
      const levels: BlockLevel[] = [];
      let type: DType = "uint16";
      for (let l = 0; l < factors.length; ++l) {
        const data = await array(`${present[0]}/${s}/${l}/cells`);
        if (data === undefined) break;
        // (Its 16-bit numbers are without a sign, though older files say otherwise.)
        if (l === 0) type = data.type === "int16" ? "uint16" : data.type === "int8" ? "uint8" : data.type;
        levels.push({
          size: [...data.shape].reverse() as [number, number, number],
          factor: factors[l].map((f, a) => f / factors[0][a]) as [number, number, number],
          chunk: [...(data.chunk ?? data.shape)].reverse() as [number, number, number],
          box: async (t, _c, lo, hi) => (await array(`${present[t]}/${s}/${l}/cells`))?.box([...lo].reverse(), [...hi].reverse()),
        });
      }
      const place = about?.places.get(Number(present[0].slice(1))) ?? about?.places.values().next().value;
      const unit = about?.unit?.toLowerCase();
      const known = ({ um: "micrometer", "µm": "micrometer", "μm": "micrometer", micron: "micrometer", microns: "micrometer", micrometer: "micrometer", mm: "millimeter", millimeter: "millimeter", nm: "nanometer", nanometer: "nanometer" } as Record<string, string>)[unit ?? ""];
      return new BlockStore({ about: "BigDataViewer image", type, levels, times: present.length, channels: [{ label: own }], toWorld: (place ?? (about?.voxel ? placed(about.voxel) : IDENTITY)) as [Row, Row, Row], unit: known }, setups.length === 1 ? name : `${name} ${own}`);
    };
    return { path: setups.length === 1 ? "" : s, name: setups.length === 1 ? name : `${name} ${own}`, format: "BigDataViewer image", open };
  });
}

// ---------------------------------------------------------------- arrays that are pictures

type AxisName = "x" | "y" | "z" | "t" | "c";

/** An array as an image, its axes named slowest first. */
function picture(array: HdfSlices, axes: AxisName[], about: { format: string; spacing?: Partial<Record<AxisName, number>>; origin?: number[]; unit?: Raster["unit"]; step?: number; label?: boolean; note?: string; scale?: { slope: number; inter: number } }): Raster {
  const fast = axes.map((name, d) => ({ name, size: array.shape[d] })).reverse().filter((a) => a.size > 1 || "xyz".includes(a.name));
  const space = fast.filter((a) => "xyz".includes(a.name));
  const others = fast.filter((a) => !"xyz".includes(a.name));
  if (others.length > 1) throw new Error(`${array.path} has both times and channels, which are read only from files that hold their own levels`);
  const [other] = others;
  const present = space.map((a) => a.name);
  for (const name of ["x", "y", "z"] as const) if (!present.includes(name)) space.push({ name, size: 1 });
  const step = space.map((a) => about.spacing?.[a.name] ?? 1);
  return {
    format: about.format,
    size: space.map((a) => a.size) as [number, number, number],
    voxelToRas: (["x", "y", "z"] as const).map((r, i) => [...space.map((a, c) => (a.name === r ? step[c] : 0)), about.origin?.[i] ?? 0]) as [Row, Row, Row],
    unit: about.unit ?? "um",
    space: 2,
    extra: other === undefined ? undefined : { name: other.name as "t" | "c", size: other.size, at: fast.slice(0, fast.indexOf(other)).filter((a) => "xyz".includes(a.name)).length as 0 | 1 | 2 | 3, step: other.name === "t" ? about.step : undefined },
    type: array.type,
    littleEndian: true,
    scale: about.scale && (about.scale.slope !== 1 || about.scale.inter !== 0) ? { slope: [about.scale.slope], inter: [about.scale.inter] } : undefined,
    colour: other?.name === "c" && array.type === "uint8",
    label: about.label,
    data: () => Promise.resolve(flatSource(array)),
    offset: 0,
    note: about.note,
  };
}

/** The groups and arrays of a file, a level at a time, up to a number of them. */
async function* objects(h5: Hdf5, most = 3000): AsyncGenerator<string> {
  const queue = [""];
  for (let seen = 0; queue.length > 0 && seen < most; ++seen) {
    const path = queue.shift()!;
    if (path !== "") yield path;
    if (path.split("/").length > 8) continue;
    for (const name of (await h5.children(path).catch(() => undefined)) ?? []) queue.push(path === "" ? name : `${path}/${name}`);
  }
}

const RECORDING = /^(TwoPhotonSeries|OnePhotonSeries|ImageSeries|GrayscaleImage|RGBImage|RGBAImage|OpticalSeries|ImageMaskSeries)$/;

/** NWB: its recordings of images, with the time between frames and the size of a pixel where it says them. */
async function neurodata(h5: Hdf5, file: string): Promise<HdfPicture[] | undefined> {
  if ((await h5.attributes(""))?.nwb_version === undefined) return undefined;
  const out: HdfPicture[] = [];
  for await (const path of objects(h5)) {
    if (/^(general|specifications)(\/|$)/.test(path)) continue;
    const kind = textOf((await h5.attributes(path).catch(() => undefined))?.neurodata_type);
    if (!RECORDING.test(kind)) continue;
    const still = /Image$/.test(kind);
    const array = await h5.slices(still ? path : `${path}/data`).catch(() => undefined);
    if (array === undefined || array.shape.length < 2 || Math.max(...array.shape) < 2) continue;
    out.push({
      path,
      name: `${nameOf(file)} ${path.split("/").pop()}`,
      format: "NWB recording",
      async open(blob) {
        // Written as (time, x, y) or (time, x, y, z), so its last axis is y or z.
        const axes = (still ? (["x", "y", "c"] as const).slice(0, array.shape.length) : (["t", "x", "y", "z"] as const).slice(0, array.shape.length)) as AxisName[];
        const plane = await h5.attributes(`${path}/imaging_plane`);
        const grid = (await h5.read(`${path}/imaging_plane/grid_spacing`).catch(() => undefined))?.values;
        const spacing = grid !== undefined ? Array.from(grid as Float64Array, Number) : [];
        const said = plane === undefined ? "" : textOf((await h5.attributes(`${path}/imaging_plane/grid_spacing`))?.unit);
        const toUm = /^(m|meters?|metres?)$/i.test(said) ? 1e6 : /^mm|milli/i.test(said) ? 1e3 : 1;
        const rate = Number((await h5.attributes(`${path}/starting_time`))?.rate);
        const stamps = rate > 0 ? undefined : await h5.slices(`${path}/timestamps`).catch(() => undefined);
        const first = stamps === undefined ? [] : [...new Float64Array((await stamps.box([0], [Math.min(200, stamps.shape[0])])).buffer)];
        const data = (await h5.attributes(still ? path : `${path}/data`)) ?? {};
        return rasterStore(
          picture(array, axes, {
            format: `NWB ${kind}`,
            spacing: spacing.length >= 2 ? { x: spacing[0] * toUm, y: spacing[1] * toUm, ...(spacing[2] > 0 ? { z: spacing[2] * toUm } : {}) } : undefined,
            step: rate > 0 ? 1 / rate : stamps?.type === "float64" ? stepOf(first) : undefined,
            note: textOf(data.description) || undefined,
          }),
          `${nameOf(file)} ${path.split("/").pop()}`,
          blob,
        );
      },
    });
  }
  return out;
}

/** The axes an array says it has (vigra's and ilastik's axistags, HDF5's dimension labels), slowest first; else by their number and sizes. */
function axesOf(shape: number[], attributes: Record<string, unknown>): AxisName[] | undefined {
  const known = (names: string[]) => (names.length === shape.length && names.every((n) => /^[xyztc]$/.test(n)) && new Set(names).size === names.length ? (names as AxisName[]) : undefined);
  try {
    const tags = (JSON.parse(textOf(attributes.axistags)) as { axes: { key: string }[] }).axes.map((a) => a.key.toLowerCase());
    if (known(tags)) return known(tags);
  } catch {
    // It has none.
  }
  const labels = Array.isArray(attributes.DIMENSION_LABELS) ? known(attributes.DIMENSION_LABELS.map((l) => String(l).toLowerCase())) : undefined;
  if (labels !== undefined) return labels;
  const few = shape[shape.length - 1] <= 4;
  if (shape.length === 2) return ["y", "x"];
  if (shape.length === 3) return few && shape[0] > 16 ? ["y", "x", "c"] : ["z", "y", "x"];
  if (shape.length === 4) return few ? ["z", "y", "x", "c"] : [shape[0] <= 8 ? "c" : "t", "z", "y", "x"];
  return shape.length === 5 && shape[0] === 1 && shape[1] === 1 ? ["t", "c", "z", "y", "x"] : undefined;
}

/** A side of a picture is at least this long. */
const PICTURE = 16;

async function arrays(h5: Hdf5, file: string, labels: boolean): Promise<HdfPicture[]> {
  const found: (HdfPicture & { voxels: number })[] = [];
  for await (const path of objects(h5)) {
    const array = await h5.slices(path).catch(() => undefined);
    if (array === undefined || [...array.shape].sort((a, b) => b - a).slice(0, 2).some((n) => n < PICTURE) || array.shape.length < 2) continue;
    const attributes = (await h5.attributes(path)) ?? {};
    const axes = axesOf(array.shape, attributes);
    // (Two axes, one of them short: a table.)
    if (axes === undefined || (array.shape.length === 2 && Math.min(...array.shape) < 32)) continue;
    const own = path.split("/").pop()!;
    const whole = !array.type.startsWith("float");
    const label = labels || (whole && (LABEL_NAME.test(own) || LABEL_NAME.test(file) || /simple segmentation|object identities|watershed/i.test(own)));
    // Voxel sizes slowest first in micrometres, as Fiji's HDF5 plugin and others write them.
    const um = listOf(attributes.element_size_um ?? attributes.spacing ?? attributes.voxel_size ?? attributes.resolution);
    const space = axes.filter((a) => "xyz".includes(a));
    found.push({
      path,
      name: own === "data" || own === "exported_data" ? nameOf(file) : `${nameOf(file)} ${own}`,
      format: "HDF5 array",
      label,
      voxels: array.shape.reduce((a, b) => a * b, 1),
      open: (blob) => Promise.resolve(rasterStore(picture(array, axes, { format: "HDF5 array", label, spacing: um.length === space.length && um.every((v) => v > 0) ? Object.fromEntries(space.map((a, i) => [a, um[i]])) : undefined }), own === "data" || own === "exported_data" ? nameOf(file) : `${nameOf(file)} ${own}`, blob)),
    });
  }
  // The largest first; what is far smaller beside it is a table or a thumbnail.
  found.sort((a, b) => b.voxels - a.voxels);
  return found.filter((f) => f.voxels * 1000 >= found[0].voxels);
}

/** The HDF5 file itself, with those beside it that its links lead into. */
export const openHdf = (file: Blob, related: Record<string, File>): Promise<Hdf5> =>
  Hdf5.open(blobSource(file), async (name) => {
    const own = name.replace(/\\/g, "/").split("/").pop()!;
    const other = related[own];
    return other === undefined ? undefined : Hdf5.open(blobSource(other));
  });

/** The images in a file, each to be opened by `open`. */
export async function hdfPictures(file: Blob, name: string, related: Record<string, File> = {}, labels = false): Promise<HdfPicture[]> {
  const h5 = await openHdf(file, related);
  return (await imaris(h5, name)) ?? (await bigDataViewer(h5, name, related)) ?? (await neurodata(h5, name)) ?? arrays(h5, name, labels);
}

/** An HDF5 file's image (its only or largest one), or the one a `.hdfimage` name says. */
export async function openHdfImage(file: Blob & { name: string }, related: Record<string, File> = {}, labels = false): Promise<VirtualStore & { name: string }> {
  const part = HDF_PART.exec(file.name);
  const pictures = await hdfPictures(file, part?.[1] ?? file.name, related, labels);
  const one = part === null ? pictures[0] : pictures.find((p) => partName(part[1], p.path) === file.name);
  if (one === undefined) throw new Error(part === null ? "the HDF5 file holds no image: no array in it has two sides of 16 or more" : `the HDF5 file has no image ${part[2].replaceAll("+", "/")}`);
  return one.open(file);
}
