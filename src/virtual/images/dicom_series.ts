/**
 * DICOM images put together: the files of a folder sorted into series, and
 * each series into volumes on a grid.  Slices are placed by the positions
 * the files give (never by their names or numbers), so gaps, tilted scans
 * and slices given in any order come out where they were scanned.
 *
 * One image a file (CT, MR, PET), many (enhanced CT and MR, dose grids),
 * and Siemens's mosaics, a volume's slices side by side in one image.
 */
import type { DicomLabel } from "./dicom_labels.js";
import { type DicomFile, type DicomSet, framesOf, isDicom, readDicom } from "./dicom_file.js";

export type Vec3 = [number, number, number];
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: readonly number[], b: readonly number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const along = (p: readonly number[], d: readonly number[], t: number): Vec3 => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t];

/** How a file's pixels are written. */
export interface PixelFormat {
  rows: number;
  cols: number;
  samples: number;
  /** Bits each value takes, those it uses, and the highest of these. */
  allocated: number;
  stored: number;
  high: number;
  signed: boolean;
  /** Decimal numbers (parametric maps). */
  float: boolean;
  /** Colours one after the other rather than side by side. */
  planar: boolean;
  photometric: string;
}

export interface DicomImage {
  path: string;
  file: DicomFile;
  format: PixelFormat;
  frames: number;
  palette?: Uint8Array[];
  /** Each frame's compressed bytes, found when first needed. */
  fragments?: Promise<[number, number][][]>;
}

/** One slice: a frame of a file, or a tile of a mosaic. */
export interface Slice {
  image: DicomImage;
  frame: number;
  /** Of a mosaic: the tile's first row and column. */
  tile?: [number, number];
  rows: number;
  cols: number;
  /** The first voxel's middle (mm, DICOM's axes: left, posterior, superior); undefined when the file does not say. */
  position: Vec3 | undefined;
  /** Along a row (from column to column), and along a column. */
  across: Vec3;
  down: Vec3;
  /** Millimetres from row to row, and from column to column. */
  spacing: [number, number];
  /** From slice to slice, where the file says. */
  thick: number | undefined;
  /** How thick the slice itself is, whatever their spacing. */
  measured?: number;
  slope: number;
  intercept: number;
  /** What orders images of one place: time point, acquisition, number. */
  order: number[];
  /** What sets images apart that are no one volume: echo, magnitude or phase. */
  apart: string;
}

export interface DicomVolume {
  /** Stable for the same files, and says nothing of the patient. */
  id: string;
  name: string;
  modality: string;
  /** By time point, then slice; undefined where one is missing. */
  slices: (Slice | undefined)[][];
  size: [number, number, number, number];
  /** Voxel (column, row, slice) to millimetres, left-posterior-superior. */
  origin: Vec3;
  steps: [Vec3, Vec3, Vec3];
  /** Seconds from one time point to the next, for a time series. */
  repetition: number | undefined;
  /** The values from black to white the scanner's software would show it with (CT). */
  window: [number, number] | undefined;
  /** What was missing or put right, in words. */
  notes: string[];
  /** What one of its files says of it. */
  set: DicomSet;
  /** The files it is made from. */
  files: string[];
  /** A segmentation's or outlines' segments; its numbers then come from `plane`, a slice at a time, not from `slices`. */
  labels?: DicomLabel[];
  plane?(k: number): Promise<Uint16Array>;
}

const first = (sets: (DicomSet | undefined)[], tag: number): DicomSet | undefined => sets.find((s) => s?.has(tag));

/** A numbers' vector of a length, from the first of some sets that has it. */
function vector(sets: (DicomSet | undefined)[], tag: number, length: number): number[] | undefined {
  const v = first(sets, tag)?.numbers(tag, "DS");
  return v !== undefined && v.length >= length && v.every(Number.isFinite) ? v.slice(0, length) : undefined;
}

function unit(v: number[]): Vec3 {
  const n = Math.hypot(...v);
  return v.map((x) => x / n) as Vec3;
}

/** The values of a Siemens CSA header (SV10) by name. */
export function readCsa(bytes: Uint8Array): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, n: number) => new TextDecoder("latin1").decode(bytes.subarray(at, at + n)).split("\0")[0].trim();
  if (text(0, 4) !== "SV10") return out;
  const count = d.getUint32(8, true);
  let at = 16;
  for (let t = 0; t < count && at + 84 <= bytes.length; ++t) {
    const name = text(at, 64);
    const items = d.getInt32(at + 76, true);
    at += 84;
    const values: string[] = [];
    for (let i = 0; i < items && at + 16 <= bytes.length; ++i) {
      const length = d.getInt32(at + 4, true);
      at += 16;
      if (length > 0) values.push(text(at, length));
      at += (length + 3) & ~3;
    }
    out.set(name, values.filter((v) => v !== ""));
  }
  return out;
}

/** The tables of a palette, as 8-bit colours. */
function paletteOf(s: DicomSet): Uint8Array[] | undefined {
  const tables = [0, 1, 2].map((k) => {
    const [n, from, bits] = s.numbers(0x00281101 + k, "US");
    const data = s.numbers(0x00281201 + k, "OW");
    if (bits === undefined || data.length === 0) return undefined;
    const size = n || 65536;
    // (Tables of 8-bit entries may be packed two to a word.)
    const packed = bits === 8 && data.length <= size / 2 + 1;
    const table = new Uint8Array(65536);
    for (let v = 0; v < 65536; ++v) {
      const i = Math.max(0, Math.min(size - 1, v - from));
      table[v] = packed ? (data[i >> 1] >> (8 * (i & 1))) & 255 : bits === 16 && data.some((x) => x > 255) ? data[i] >> 8 : data[i] & 255;
    }
    return table;
  });
  return tables.every((t) => t !== undefined) ? (tables as Uint8Array[]) : undefined;
}

/** The slices a file holds; none when it holds no image, or masks (dicom_labels.ts reads those) unless `masks`. */
export function slicesOf(file: DicomFile, path: string, masks = false): Slice[] {
  const s = file.set;
  if (file.pixels === undefined || (!masks && /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.66\.[47]$/.test(s.text(0x00080016)))) return [];
  const allocated = s.number(0x00280100, "US") ?? 16;
  const stored = s.number(0x00280101, "US") ?? allocated;
  const format: PixelFormat = {
    rows: s.number(0x00280010, "US") ?? 0,
    cols: s.number(0x00280011, "US") ?? 0,
    samples: s.number(0x00280002, "US") ?? 1,
    allocated,
    stored,
    high: s.number(0x00280102, "US") ?? stored - 1,
    signed: s.number(0x00280103, "US") === 1,
    float: file.pixels.tag !== 0x7fe00010,
    planar: s.number(0x00280006, "US") === 1,
    photometric: s.text(0x00280004),
  };
  if (format.rows === 0 || format.cols === 0) return [];
  const frames = Math.max(1, s.number(0x00280008, "IS") ?? 1);
  const image: DicomImage = { path, file, format, frames, ...(format.photometric === "PALETTE COLOR" ? { palette: paletteOf(s) } : {}) };
  const shared = s.items(0x52009229)[0];
  const each = s.items(0x52009230);
  const kind = s.text(0x00080060);
  const parts = s.text(0x00080008).split("\\");
  const offsets = s.numbers(0x3004000c, "DS");
  const dose = s.number(0x3004000e, "DS");
  const instance = s.number(0x00200013, "IS") ?? 0;
  const out: Slice[] = [];
  for (let f = 0; f < frames; ++f) {
    const own = each[f];
    /** An attribute's holder: the frame's own group, the one shared by all, the file. */
    const group = (sequence: number) => [own?.items(sequence)[0], shared?.items(sequence)[0], s];
    const direction = vector(group(0x00209116), 0x00200037, 6);
    const across = direction && Math.hypot(...direction.slice(0, 3)) > 0.5 ? unit(direction.slice(0, 3)) : ([1, 0, 0] as Vec3);
    const down = direction && Math.hypot(...direction.slice(3)) > 0.5 ? unit(direction.slice(3)) : ([0, 1, 0] as Vec3);
    const measures = group(0x00289110);
    // (The detector's own spacing where nothing says the patient's.)
    const spacing = (vector(measures, 0x00280030, 2) ?? vector([s], 0x00181164, 2) ?? vector([s], 0x00182010, 2) ?? [1, 1]) as [number, number];
    const between = first(measures, 0x00180088)?.number(0x00180088, "DS");
    const thick = first(measures, 0x00180050)?.number(0x00180050, "DS");
    let position = vector(group(0x00209113), 0x00200032, 3) as Vec3 | undefined;
    const value = group(0x00289145);
    const slope = dose ?? first(value, 0x00281053)?.number(0x00281053, "DS") ?? 1;
    const intercept = dose !== undefined ? 0 : (first(value, 0x00281052)?.number(0x00281052, "DS") ?? 0);
    const content = own?.items(0x00209111)[0];
    const echo = first(group(0x00189114), 0x00189082)?.number(0x00189082, "FD") ?? s.number(0x00180081, "DS") ?? 0;
    const type = (first(group(0x00189226), 0x00089007)?.text(0x00089007).split("\\") ?? parts).slice(2).filter((t) => /^(M|P|R|I|MAGNITUDE|PHASE|REAL|IMAGINARY|PHASE MAP|M_FFE|P_FFE|M_SE|ADC|TRACEW|FA|WATER|FAT|IN_PHASE|OPP_PHASE)$/i.test(t));
    if (frames > 1 && own === undefined && position !== undefined && offsets.length === frames) {
      // A dose grid: each plane's distance from the first, or (a first that is not 0) its place along the body.
      position = along(position, cross(across, down), offsets[f] - offsets[0]);
    } else if (frames > 1 && own === undefined && position !== undefined) position = /^(US|XA|RF|ES|IVUS)$/.test(kind) ? position : along(position, cross(across, down), f * (between ?? thick ?? 1));
    const index = content?.number(0x00209128, "UL") ?? s.number(0x00200100, "IS") ?? 0;
    out.push({
      image, frame: f, rows: format.rows, cols: format.cols, position, across, down, spacing,
      thick: between !== undefined && Math.abs(between) > 0 ? Math.abs(between) : thick,
      measured: thick,
      slope: slope === 0 ? 1 : slope, intercept,
      order: [index, s.number(0x00200012, "IS") ?? 0, instance, f],
      apart: `${echo.toFixed(3)} ${type.join(" ")}`.trim(),
    });
  }
  return out.length === 1 ? (tilesOf(out[0], s, parts) ?? out) : out;
}

/** A Siemens mosaic's slices; undefined when the image is none. */
function tilesOf(whole: Slice, s: DicomSet, type: string[]): Slice[] | undefined {
  if (!type.includes("MOSAIC") || !/siemens/i.test(s.text(0x00080070))) return undefined;
  const csa = readCsa(s.elements.get(0x00291010)?.bytes ?? new Uint8Array(0));
  const count = s.number(0x0019100a, "US") ?? Number(csa.get("NumberOfImagesInMosaic")?.[0] ?? 0);
  if (!(count > 0) || whole.position === undefined) return undefined;
  const side = Math.ceil(Math.sqrt(count));
  const [rows, cols] = [whole.rows / side, whole.cols / side];
  if (!Number.isInteger(rows) || !Number.isInteger(cols)) return undefined;
  // The position given is of the whole mosaic as if it were one slice: its middle is the first tile's.
  const start = along(along(whole.position, whole.across, (whole.spacing[1] * (whole.cols - cols)) / 2), whole.down, (whole.spacing[0] * (whole.rows - rows)) / 2);
  const said = csa.get("SliceNormalVector")?.map(Number);
  const normal = said?.length === 3 && said.every(Number.isFinite) ? unit(said) : cross(whole.across, whole.down);
  return Array.from({ length: count }, (_v, k) => ({
    ...whole, rows, cols,
    tile: [Math.floor(k / side) * rows, (k % side) * cols] as [number, number],
    position: along(start, normal, k * (whole.thick ?? 1)),
  }));
}

/** A short name for what identifies a series, which does not give it away. */
export function shortId(text: string): string {
  let [a, b] = [0x811c9dc5, 0x01000193];
  for (let i = 0; i < text.length; ++i) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b ^ text.charCodeAt(i), 0x5bd1e995) >>> 0;
  }
  return a.toString(36) + b.toString(36);
}

const few = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const mm = (v: number) => `${Number(v.toPrecision(3))} mm`;

/** Whether a file ends before its pixels do. */
const cutShort = ({ file, format, frames }: DicomImage) => !file.pixels!.encapsulated && file.data.size < file.pixels!.at + Math.floor(frameSize(format) * frames);

/** Slices of one grid and kind as a volume: sorted along their normal, gaps left empty. */
function volumeOf(slices: Slice[], id: string, name: string, s: DicomSet): DicomVolume {
  const notes: string[] = [];
  const one = slices[0];
  const normal = cross(one.across, one.down);
  const byOrder = (a: Slice, b: Slice) => {
    for (let k = 0; k < a.order.length; ++k) if (a.order[k] !== b.order[k]) return a.order[k] - b.order[k];
    return a.image.path < b.image.path ? -1 : 1;
  };
  slices.sort(byOrder);
  /** Images of each place, in order. */
  let places: { at: number; all: Slice[] }[] = [];
  if (slices.some((x) => x.position === undefined)) {
    places = slices.map((x, i) => ({ at: i * (one.thick ?? 1), all: [x] }));
    if (slices.length > 1) notes.push("the files do not say where their slices are, so they are in the order of their numbers");
  } else {
    const sorted = slices.map((x, i) => ({ x, i, at: dot(x.position!, normal) })).sort((a, b) => a.at - b.at || a.i - b.i);
    for (const { x, at } of sorted) {
      const last = places[places.length - 1];
      if (last !== undefined && at - last.at < 0.005) last.all.push(x);
      else places.push({ at, all: [x] });
    }
    for (const p of places) p.all.sort(byOrder);
  }
  const short = new Set(slices.filter((x) => cutShort(x.image)).map((x) => x.image.path)).size;
  if (short > 0) notes.push(`${few(short, "file")} cut short: the missing part is empty`);
  const times = Math.max(...places.map((p) => p.all.length));
  const lacking = places.reduce((n, p) => n + times - p.all.length, 0);
  if (lacking > 0) notes.push(`${few(lacking, "slice")} of ${few(times, "time point")} missing, left empty`);
  let step = along([0, 0, 0], normal, one.thick ?? 1);
  let grid: (Slice[] | undefined)[] = places.map((p) => p.all);
  if (places.length > 1 && one.position !== undefined) {
    const [from, to] = [places[0].all[0].position!, places[places.length - 1].all[0].position!];
    const gaps = places.slice(1).map((p, i) => p.at - places[i].at);
    const middle = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
    const least = Math.min(...gaps);
    const near = Math.max(0.01, 0.02 * middle);
    let count = places.length;
    if (gaps.some((g) => Math.abs(g - middle) > near)) {
      // Slices left out: most are one step apart, the others a whole number of steps.
      const whole = 2 * gaps.filter((g) => g - least <= near).length >= gaps.length && gaps.every((g) => Math.abs(g / least - Math.round(g / least)) < 0.05);
      const span = places[places.length - 1].at - places[0].at;
      count = Math.round(span / least) + 1;
      if (count > Math.max(4096, 4 * places.length)) throw new Error(`the slices are ${mm(least)} to ${mm(Math.max(...gaps))} apart, too uneven to make one volume`);
      let k = 0;
      let off = 0;
      grid = Array.from({ length: count }, (_v, i) => {
        const at = places[0].at + (i * span) / (count - 1);
        while (k + 1 < places.length && Math.abs(places[k + 1].at - at) <= Math.abs(places[k].at - at)) ++k;
        const away = Math.abs(places[k].at - at);
        if (whole && away > least / 4) return undefined;
        off = Math.max(off, away);
        return places[k].all;
      });
      notes.push(whole ? `${few(count - places.length, "slice")} missing, left empty` : `the slices are ${mm(least)} to ${mm(Math.max(...gaps))} apart: each place shows the nearest one, up to ${mm(off)} from where it was taken`);
    }
    step = to.map((v, k) => (v - from[k]) / (count - 1)) as Vec3;
  }
  const start = places[0].all[0];
  const repetition = s.number(0x00180080, "DS");
  return {
    id, name, modality: s.text(0x00080060),
    slices: Array.from({ length: times }, (_v, t) => grid.map((g) => g?.[t])),
    size: [one.cols, one.rows, grid.length, times],
    origin: start.position ?? [0, 0, 0],
    steps: [along([0, 0, 0], one.across, one.spacing[1]), along([0, 0, 0], one.down, one.spacing[0]), step],
    repetition: times > 1 && repetition !== undefined && repetition > 0 ? repetition / 1000 : undefined,
    window: windowOf(s),
    notes,
    set: s,
    files: [...new Set(slices.map((x) => x.image.path))],
  };
}

/** A CT's first window; other scans' differ from slice to slice, and say little. */
function windowOf(s: DicomSet): [number, number] | undefined {
  if (s.text(0x00080060) !== "CT") return undefined;
  const voi = [s, s.items(0x52009229)[0]?.items(0x00289132)[0], s.items(0x52009230)[0]?.items(0x00289132)[0]];
  const [centre] = first(voi, 0x00281050)?.numbers(0x00281050, "DS") ?? [];
  const [width] = first(voi, 0x00281051)?.numbers(0x00281051, "DS") ?? [];
  return centre !== undefined && width > 1 ? [centre - width / 2, centre + width / 2] : undefined;
}

/** The images in some files, by series; `others` are DICOM files that hold none, and `refused` says which could not be read. */
export async function readSeries(files: Iterable<[string, Blob]>, only?: string): Promise<{ volumes: DicomVolume[]; refused: string[]; others: { file: DicomFile; path: string }[] }> {
  const refused: string[] = [];
  const groups = new Map<string, { slices: Slice[]; set: DicomSet }>();
  const seen = new Set<string>();
  const list = [...files];
  let next = 0;
  const read: (Slice[] | undefined)[] = new Array(list.length);
  const others: { file: DicomFile; path: string }[] = [];
  await Promise.all(
    Array.from({ length: Math.min(12, list.length) }, async () => {
      for (let i = next++; i < list.length; i = next++) {
        const [path, blob] = list[i];
        try {
          if (!(await isDicom(blob))) continue;
          const file = await readDicom(blob);
          read[i] = slicesOf(file, path);
          if (read[i]!.length === 0) others.push({ file, path });
        } catch (e) {
          refused.push(`${path}: ${(e as Error).message}`);
        }
      }
    }),
  );
  for (const slices of read) {
    if (slices === undefined || slices.length === 0) continue;
    const s = slices[0].image.file.set;
    // The same image twice (a copy in another folder) is one.
    const uid = s.text(0x00080018);
    if (uid !== "" && seen.has(uid)) continue;
    seen.add(uid);
    for (const x of slices) {
      const f = x.image.format;
      const key = [s.text(0x0020000e), x.rows, x.cols, f.samples, f.photometric, ...[...x.across, ...x.down].map((v) => (Math.round(v * 500) + 0).toString()), ...x.spacing.map((v) => v.toFixed(4)), x.apart].join("|");
      const g = groups.get(key);
      if (g === undefined) groups.set(key, { slices: [x], set: s });
      else g.slices.push(x);
    }
  }
  const volumes: DicomVolume[] = [];
  const names = new Map<string, number>();
  for (const [key, g] of [...groups].sort((a, b) => (a[1].set.number(0x00200011, "IS") ?? 0) - (b[1].set.number(0x00200011, "IS") ?? 0))) {
    const s = g.set;
    const number = s.number(0x00200011, "IS");
    const title = [number, s.words(0x0008103e) || s.words(0x00181030) || s.text(0x00080060) || "DICOM"].filter((v) => v !== undefined).join(" ");
    const many = (names.get(title) ?? 0) + 1;
    names.set(title, many);
    const id = shortId(key);
    if (only !== undefined && id !== only) continue;
    try {
      volumes.push(volumeOf(g.slices, id, many > 1 ? `${title} (${many})` : title, s));
    } catch (e) {
      refused.push(`${title}: ${(e as Error).message}`);
    }
  }
  return { volumes, refused, others };
}

/** Bytes a frame takes uncompressed (with 1-bit values, not always a whole number). */
const frameSize = (f: PixelFormat) => (f.rows * f.cols * (f.photometric === "YBR_FULL_422" ? 2 : f.samples) * f.allocated) / 8;

/** A frame's compressed bytes, or its place in the file when they are plain. */
export async function frameBytes(image: DicomImage, frame: number): Promise<Uint8Array> {
  const { data, pixels } = image.file;
  if (pixels!.encapsulated) {
    image.fragments ??= framesOf(data, pixels!, image.frames);
    const parts = (await image.fragments)[frame];
    return new Uint8Array(await new Blob(parts.map(([a, b]) => data.slice(a, b))).arrayBuffer());
  }
  const size = frameSize(image.format);
  const from = Math.floor(frame * size);
  const to = Math.ceil((frame + 1) * size);
  const { allocated } = image.format;
  // Bytes in words of the other order: each two have changed places.
  const swapped = allocated === 8 && pixels!.words && !image.file.set.little;
  const start = swapped ? from & ~1 : from;
  const bytes = new Uint8Array(await data.slice(pixels!.at + start, pixels!.at + (swapped ? (to + 1) & ~1 : to)).arrayBuffer());
  if (swapped) for (let i = 0; i + 1 < bytes.length; i += 2) [bytes[i], bytes[i + 1]] = [bytes[i + 1], bytes[i]];
  return bytes.subarray(from - start, to - start);
}
