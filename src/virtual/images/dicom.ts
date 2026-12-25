/**
 * DICOM series read as virtual OME-Zarr images.  The volume a series makes
 * (dicom_series.ts) is described as the NIfTI header that says the same
 * thing and served by the NIfTI store; its slices are read, decompressed and
 * put in order as they are asked for.
 *
 * Values are what the scan measured: the rescale slope and intercept (the
 * dose grid's scaling) applied, as whole numbers where they stay whole.
 */
import { codecName, decompress, type Plain, reads } from "./dicom_codecs.js";
import { readAll } from "./dicom_all.js";
import { numbersOf, type Values } from "./dicom_pixels.js";
import { type DicomImage, type DicomVolume, frameBytes, type Slice } from "./dicom_series.js";
import { type CacheKey, type NiftiHeader, NiftiStore } from "./nifti.js";
import { type ByteSource, Lru } from "./store.js";

/** Files named so, or a series of a folder (`@<id>.dicom`). */
export const DICOM_FILE = /\.(dcm|dicom|ima)$/i;
export const DICOM_SERIES = /^@(\w+)\.dicom$/;

/** What a volume's values are served as: a NIfTI type, its bytes, and what is done to the file's numbers. */
interface Served {
  datatype: number;
  bytes: number;
  make: (n: number) => Values;
  /** Applied here to each slice; otherwise `slope` and `intercept` go in the header. */
  apply: boolean;
  slope: number;
  intercept: number;
  colour: boolean;
}

/** The smallest type that holds every number from `lo` to `hi`. */
function whole(lo: number, hi: number): Pick<Served, "datatype" | "bytes" | "make"> {
  if (lo >= 0 && hi <= 255) return { datatype: 2, bytes: 1, make: (n) => new Uint8Array(n) };
  if (lo >= -32768 && hi <= 32767) return { datatype: 4, bytes: 2, make: (n) => new Int16Array(n) };
  if (lo >= 0 && hi <= 65535) return { datatype: 512, bytes: 2, make: (n) => new Uint16Array(n) };
  if (lo >= -(2 ** 31) && hi < 2 ** 31) return { datatype: 8, bytes: 4, make: (n) => new Int32Array(n) };
  return { datatype: 768, bytes: 4, make: (n) => new Uint32Array(n) };
}

const isColour = (image: DicomImage) => image.format.samples > 1 || image.palette !== undefined;

export function servedAs(v: DicomVolume): Served {
  if (v.plane !== undefined) return { datatype: 512, bytes: 2, make: (n) => new Uint16Array(n), apply: false, slope: 1, intercept: 0, colour: false };
  const all = v.slices.flat().filter((s) => s !== undefined);
  const [one] = all;
  const f = one.image.format;
  if (isColour(one.image)) return { datatype: 768, bytes: 4, make: (n) => new Uint32Array(n), apply: false, slope: 1, intercept: 0, colour: true };
  const same = all.every((s) => s.slope === one.slope && s.intercept === one.intercept);
  const float: Pick<Served, "datatype" | "bytes" | "make"> = f.allocated === 64 ? { datatype: 64, bytes: 8, make: (n) => new Float64Array(n) } : { datatype: 16, bytes: 4, make: (n) => new Float32Array(n) };
  if (f.float) return { ...float, apply: !same || one.slope !== 1 || one.intercept !== 0, slope: 1, intercept: 0, colour: false };
  let [lo, hi] = [Infinity, -Infinity];
  for (const s of all) {
    const g = s.image.format;
    lo = Math.min(lo, g.signed ? -(2 ** (g.stored - 1)) : 0);
    hi = Math.max(hi, g.signed ? 2 ** (g.stored - 1) - 1 : 2 ** g.stored - 1);
  }
  if (!same) return { datatype: 16, bytes: 4, make: (n) => new Float32Array(n), apply: true, slope: 1, intercept: 0, colour: false };
  if (one.slope === 1 && Number.isInteger(one.intercept)) return { ...whole(lo + one.intercept, hi + one.intercept), apply: true, slope: 1, intercept: 0, colour: false };
  return { ...whole(lo, hi), apply: false, slope: one.slope, intercept: one.intercept, colour: false };
}

/** A colour frame as one number a pixel, red lowest. */
function coloursOf(values: Values, image: DicomImage, said: "rgb" | "ybr" | undefined): Uint32Array {
  const f = image.format;
  const n = f.rows * f.cols;
  const out = new Uint32Array(n);
  const p = image.palette;
  if (p !== undefined) {
    for (let i = 0; i < n; ++i) out[i] = (p[0][values[i] & 65535] | (p[1][values[i] & 65535] << 8) | (p[2][values[i] & 65535] << 16) | 0xff000000) >>> 0;
    return out;
  }
  const shift = f.stored > 8 ? f.stored - 8 : 0;
  // (Decompressed colours are side by side.)
  const [step, next] = f.planar && !image.file.pixels!.encapsulated ? [1, n] : [f.samples, 1];
  const luma = said !== undefined ? said === "ybr" : /^YBR/.test(f.photometric);
  const half = luma && f.photometric === "YBR_FULL_422" && !image.file.pixels!.encapsulated;
  const byte = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  for (let i = 0; i < n; ++i) {
    let [r, g, b] = [0, 0, 0];
    if (half) {
      // Two pixels share their colour: Y Y Cb Cr.
      const at = (i >> 1) * 4;
      [r, g, b] = [values[at + (i & 1)], values[at + 2], values[at + 3]];
    } else [r, g, b] = [values[i * step] >>> shift, values[i * step + next] >>> shift, values[i * step + 2 * next] >>> shift];
    if (luma) [r, g, b] = [byte(r + 1.402 * (b - 128)), byte(r - 0.344136 * (g - 128) - 0.714136 * (b - 128)), byte(r + 1.772 * (g - 128))];
    out[i] = (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
  }
  return out;
}

/** The volume's bytes as a NIfTI file would have them, made a slice at a time. */
export function volumeSource(v: DicomVolume, served: Served): ByteSource {
  const [nx, ny, nz, nt] = v.size;
  const plane = nx * ny;
  const bytes = plane * served.bytes;
  const frames = new Lru<Values>(96 << 20);
  const slices = new Lru<Uint8Array>(64 << 20);
  const frame = (image: DicomImage, k: number) =>
    frames.get(`${image.path}|${k}`, async () => {
      const raw = await frameBytes(image, k);
      const { syntax, pixels } = image.file;
      const plain: Plain = pixels!.encapsulated ? decompress(syntax, raw, image.format) : { bytes: raw };
      let f = image.format;
      // 4:2:2 as it is written: two values a pixel.
      if (!pixels!.encapsulated && f.photometric === "YBR_FULL_422") f = { ...f, samples: 2 };
      const values = numbersOf(plain.bytes, f, pixels!.encapsulated || image.file.set.little, pixels!.encapsulated ? 0 : k);
      return served.colour ? coloursOf(values, image, plain.colours) : values;
    }, (x) => x.byteLength);
  const slice = (i: number) =>
    slices.get(String(i), async () => {
      if (v.plane !== undefined) return new Uint8Array((await v.plane(i)).buffer);
      const s: Slice | undefined = v.slices[Math.floor(i / nz)][i % nz];
      const out = served.make(plane);
      if (s === undefined) {
        const near = v.slices.flat().find((x) => x !== undefined)!;
        if (served.apply) out.fill(near.intercept);
        return new Uint8Array(out.buffer);
      }
      const values = await frame(s.image, s.frame);
      const [r0, c0] = s.tile ?? [0, 0];
      const wide = s.image.format.cols;
      for (let r = 0, to = 0; r < ny; ++r) {
        const from = (r0 + r) * wide + c0;
        if (!served.apply || (s.slope === 1 && s.intercept === 0)) {
          out.set(values.subarray(from, from + nx), to);
          to += nx;
        } else for (let c = 0; c < nx; ++c) out[to++] = values[from + c] * s.slope + s.intercept;
      }
      return new Uint8Array(out.buffer);
    }, (x) => x.byteLength);
  const readInto = async (start: number, end: number, target: Uint8Array): Promise<number> => {
    const stop = Math.min(end, bytes * nz * nt);
    const work: Promise<void>[] = [];
    for (let i = Math.floor(start / bytes); i * bytes < stop; ++i) {
      const [a, b] = [Math.max(start, i * bytes), Math.min(stop, (i + 1) * bytes)];
      work.push(slice(i).then((s) => target.set(s.subarray(a - i * bytes, b - i * bytes), a - start)));
      // (A few files at a time.)
      if (work.length >= 16) await Promise.all(work.splice(0));
    }
    await Promise.all(work);
    return Math.max(0, stop - start);
  };
  return {
    size: bytes * nz * nt,
    readInto,
    read: async (start, end) => {
      const out = new Uint8Array(Math.max(0, Math.min(end, bytes * nz * nt) - start));
      await readInto(start, end, out);
      return out;
    },
  };
}

/** The NIfTI header that says where a volume lies: DICOM's left and posterior are NIfTI's right and anterior turned round. */
export function headerOf(v: DicomVolume, served: Served): NiftiHeader {
  const [nx, ny, nz, nt] = v.size;
  const size = v.steps.map((s) => Math.hypot(...s));
  return {
    version: 1, littleEndian: true, magic: "n+1",
    dim: [nt > 1 ? 4 : 3, nx, ny, nz, nt, 1, 1, 1],
    datatype: served.datatype, bitpix: served.bytes * 8,
    pixdim: [1, size[0], size[1], size[2], v.repetition ?? 0, 0, 0, 0],
    voxOffset: 0,
    sclSlope: served.apply || served.colour ? 0 : served.slope,
    sclInter: served.apply || served.colour ? 0 : served.intercept,
    ...(v.window === undefined ? {} : { calMin: v.window[0], calMax: v.window[1] }),
    // Millimetres, and seconds where the time between volumes is known.
    xyztUnits: v.repetition !== undefined ? 2 | 8 : 2,
    toffset: 0,
    intentCode: served.colour ? 1002 : 0,
    qformCode: 0,
    sformCode: 1,
    quatern: [0, 0, 0], qoffset: [0, 0, 0],
    srow: [0, 1, 2].map((r) => [...v.steps.map((s) => (r < 2 ? -s[r] : s[r])), r < 2 ? -v.origin[r] : v.origin[r]]),
    description: `DICOM ${v.modality}`.trim(),
  };
}

export function volumeStore(v: DicomVolume, cacheKey?: CacheKey): NiftiStore {
  const pixels = v.slices.flat().find((s) => s !== undefined)?.image.file;
  if (pixels?.pixels!.encapsulated && !reads(pixels.syntax)) throw new Error(`the pixels are compressed as ${codecName(pixels.syntax)}, which is not read`);
  const served = servedAs(v);
  const source = volumeSource(v, served);
  return new DicomStore(v, headerOf(v, served), () => Promise.resolve(source), v.name, { rgb: served.colour, label: v.labels !== undefined, cacheKey });
}

/** What a file made from a scan (a segmentation, outlines, a report) has to say of it. */
export interface DicomSource {
  /** The patient's and the study's elements, as text, by tag. */
  about: { tag: number; vr: string; text: string }[];
  series: string;
  frameOfReference: string;
  modality: string;
  size: [number, number, number, number];
  /** Millimetres between columns and between rows, and their directions (left-posterior-superior). */
  spacing: [number, number];
  across: number[];
  down: number[];
  /** By slice of the volume: the image it shows, where that lies, and how thick it is; undefined where one is missing. */
  slices: ({ sopClass: string; sopInstance: string; frame: number; frames: number; position: number[] | undefined; thick: number | undefined } | undefined)[];
}

/** Patient and study attributes that everything made of a study repeats. */
const REPEATED: [number, string][] = [
  [0x00080020, "DA"], [0x00080030, "TM"], [0x00080050, "SH"], [0x00080090, "PN"], [0x00081030, "LO"],
  [0x00100010, "PN"], [0x00100020, "LO"], [0x00100030, "DA"], [0x00100040, "CS"], [0x00101010, "AS"], [0x00101030, "DS"],
  [0x0020000d, "UI"], [0x00200010, "SH"], [0x00201040, "LO"],
];

function sourceOf(v: DicomVolume): DicomSource | undefined {
  if (v.plane !== undefined) return undefined;
  const one = v.slices[0].find((s) => s !== undefined)!;
  const { set } = v;
  return {
    about: REPEATED.map(([tag, vr]) => ({ tag, vr, text: set.words(tag) })),
    series: set.text(0x0020000e), frameOfReference: set.text(0x00200052), modality: v.modality, size: v.size,
    spacing: [one.spacing[1], one.spacing[0]], across: [...one.across], down: [...one.down],
    slices: v.slices[0].map((s) => s && { sopClass: s.image.file.set.text(0x00080016), sopInstance: s.image.file.set.text(0x00080018), frame: s.frame + 1, frames: s.image.frames, position: s.position && [...s.position], thick: s.measured ?? s.thick }),
  };
}

/** A DICOM volume's store; it answers `{ dicom: "source" }` with what a file made from it must repeat. */
class DicomStore extends NiftiStore {
  constructor(private readonly volume: DicomVolume, ...rest: ConstructorParameters<typeof NiftiStore>) {
    super(...rest);
  }
  override message(body: unknown): unknown {
    return (body as { dicom?: string } | null)?.dicom === "source" ? sourceOf(this.volume) : super.message(body);
  }
}

/** Opens a series of a folder (`@<id>.dicom`, with the folder's files), or the images of one file. */
export async function openDicom(file: Blob & { name: string }, related: Record<string, File>): Promise<NiftiStore> {
  const id = DICOM_SERIES.exec(file.name)?.[1];
  const files: [string, Blob][] = id === undefined ? [[file.name, file]] : Object.entries(related);
  const { volumes, refused } = await readAll(files, id);
  if (volumes.length === 0) throw new Error(refused[0] ?? "there is no image in the DICOM file");
  const v = volumes[0];
  const key = { name: `${v.id}.dicom`, size: files.reduce((n, [, f]) => n + f.size, 0), lastModified: files.reduce((t, [, f]) => Math.max(t, f instanceof File ? f.lastModified : 0), 0) };
  return volumeStore(v, file instanceof File ? key : undefined);
}
