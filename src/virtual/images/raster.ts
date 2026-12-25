/**
 * Scans in other programs' formats (NRRD, MetaImage, MRtrix, AFNI, MINC),
 * read as virtual OME-Zarr images.  Each format's reader says what its
 * header says, as a `Raster`: the voxels' size, type, place and order in
 * the file.  Here that becomes the NIfTI header saying the same, served by
 * the NIfTI store unchanged, as for MGH.  What NIfTI cannot say is put
 * right on the way, as the bytes are read: components stored beside each
 * other, one bit a voxel, a scale of its own for each slice, and voxels in
 * several files.
 */
import { numbersOf } from "../../sdk/examine.js";
import { cacheKeyOf, type DType, type NiftiHeader, NiftiStore, packedColours, stopIfShort } from "./nifti.js";
import { type ByteSource, blobSource, gunzipSource, Lru } from "./store.js";

export type Row = [number, number, number, number];

export interface Raster {
  /** What wrote it: "NRRD", for the description. */
  format: string;
  /** Voxels along the three axes of space, the one that varies fastest in the file first. */
  size: [number, number, number];
  /** Voxels (in that order) to RAS, in `unit`; none where the file places it nowhere. */
  voxelToRas?: [Row, Row, Row];
  /** The voxels' size, for a file without a place. */
  spacing?: [number, number, number];
  unit?: "mm" | "um" | "m";
  /** Which space it is in, as NIfTI numbers them: 1 the scanner's (the default), 2 another scan's, 3 Talairach's, 4 MNI's. */
  space?: number;
  /** An axis that is not space: time (`step` in seconds, where known) or components; `at` is how many axes vary faster than it does. */
  extra?: { name: "t" | "c"; size: number; at: 0 | 1 | 2 | 3; step?: number };
  type: DType | "bit" | "float16";
  littleEndian: boolean;
  /** value = slope × stored + inter; several are for as many equal runs of the file's voxels (a slice's, a volume's). */
  scale?: { slope: number[]; inter: number[] };
  /** The components are a colour's. */
  colour?: boolean;
  label?: boolean;
  channels?: { label: string; color?: string }[];
  /** The voxels, from `offset`. */
  data: () => Promise<ByteSource>;
  offset: number;
  note?: string;
}

const CODES: Record<DType, [code: number, bits: number]> = {
  uint8: [2, 8],
  int8: [256, 8],
  uint16: [512, 16],
  int16: [4, 16],
  uint32: [768, 32],
  int32: [8, 32],
  uint64: [1280, 64],
  int64: [1024, 64],
  float32: [16, 32],
  float64: [64, 64],
};

/** Voxels of one bit (the first the highest of its byte, as MRtrix stores them) as bytes, 0 or 1. */
export function bitSource(source: ByteSource, offset: number, voxels: number): ByteSource {
  return {
    size: voxels,
    async read(start, end) {
      const last = Math.min(end, voxels);
      const bytes = await source.read(offset + Math.floor(start / 8), offset + Math.ceil(last / 8));
      const out = new Uint8Array(Math.max(0, last - start));
      for (let i = 0, v = start; v < last; ++i, ++v) out[i] = (bytes[(v >> 3) - (start >> 3)] >> (7 - (v & 7))) & 1;
      return out;
    },
  };
}

/** Voxels of 16-bit floats as 32-bit ones. */
export function halfSource(source: ByteSource, offset: number, voxels: number, littleEndian: boolean): ByteSource {
  return {
    size: 4 * voxels,
    async read(start, end) {
      const v0 = Math.floor(start / 4);
      const stored = await source.read(offset + 2 * v0, offset + 2 * Math.min(voxels, Math.ceil(end / 4)));
      const out = Float32Array.from(numbersOf(stored, "float16", !littleEndian));
      return new Uint8Array(out.buffer).subarray(start - 4 * v0, Math.min(out.byteLength, end - 4 * v0));
    },
  };
}

/** Voxels whose scale changes along the file, as float32 values. */
export function scaledSource(source: ByteSource, offset: number, voxels: number, type: DType, littleEndian: boolean, scale: { slope: number[]; inter: number[] }): ByteSource {
  const width = CODES[type][1] / 8;
  const run = voxels / scale.slope.length;
  return {
    size: 4 * voxels,
    async read(start, end) {
      const v0 = Math.floor(start / 4);
      const v1 = Math.min(voxels, Math.ceil(end / 4));
      const stored = numbersOf(await source.read(offset + width * v0, offset + width * v1), type, !littleEndian);
      const out = new Float32Array(stored.length);
      for (let i = 0; i < out.length; ++i) {
        const k = Math.floor((v0 + i) / run);
        out[i] = Number(stored[i]) * scale.slope[k] + scale.inter[k];
      }
      return new Uint8Array(out.buffer).subarray(start - 4 * v0, Math.min(out.byteLength, end - 4 * v0));
    },
  };
}

/** How much of a file with its components side by side is read at a time, and kept. */
const BLOCK = 8 * 2 ** 20;
const KEPT = 256 * 2 ** 20;

/**
 * Voxels with `count` components (or time points) stored within them, as one
 * whole volume after another.  In the file `inner` voxels come first, then
 * the components, then `outer` more of the same.
 */
export function volumesSource(source: ByteSource, offset: number, width: number, inner: number, count: number, outer: number): ByteSource {
  const row = inner * width;
  const volume = row * outer;
  const group = row * count;
  // Rows of all the components are read together, and kept while the other components are asked for.
  const groups = Math.max(1, Math.floor(BLOCK / group));
  const blocks = new Lru<Uint8Array>(KEPT);
  const block = (b: number) => blocks.get(String(b), () => source.read(offset + b * groups * group, offset + Math.min(outer, (b + 1) * groups) * group), (v) => v.byteLength);
  return {
    size: volume * count,
    async read(start, end) {
      const last = Math.min(end, volume * count);
      const out = new Uint8Array(Math.max(0, last - start));
      let at = start;
      while (at < last) {
        const c = Math.floor(at / volume);
        const within = at - c * volume;
        const o = Math.floor(within / row);
        const skip = within - o * row;
        if (group > BLOCK) {
          const n = Math.min(row - skip, last - at);
          const from = offset + o * group + c * row + skip;
          out.set(await source.read(from, from + n), at - start);
          at += n;
          continue;
        }
        const b = Math.floor(o / groups);
        const bytes = await block(b);
        // To the end of the block, the volume or what was asked for.
        const stop = Math.min(last, c * volume + Math.min(outer, (b + 1) * groups) * row);
        let from = (o - b * groups) * group + c * row + skip;
        let left = row - skip;
        while (at < stop) {
          const n = Math.min(left, stop - at);
          if (n <= 8) for (let i = 0; i < n; ++i) out[at - start + i] = bytes[from + i];
          else out.set(bytes.subarray(from, from + n), at - start);
          at += n;
          from += n + group - row;
          left = row;
        }
      }
      return out;
    },
  };
}

/** `size` bytes of a file from `start`: to its end, without a size. */
export interface Piece {
  source: ByteSource;
  start?: number;
  size?: number;
}

/** Pieces of files, one after another, as one. */
export function joinedSource(pieces: Piece[]): ByteSource {
  const parts = pieces.map(({ source, start = 0, size }) => ({ source, start, size: size ?? source.size - start }));
  const total = parts.reduce((n, p) => n + p.size, 0);
  return {
    size: total,
    async read(start, end) {
      const out = new Uint8Array(Math.max(0, Math.min(end, total) - start));
      let first = 0;
      for (const part of parts) {
        const lo = Math.max(start, first);
        const hi = Math.min(end, first + part.size);
        if (lo < hi) out.set(await part.source.read(part.start + lo - first, part.start + hi - first), lo - start);
        first += part.size;
      }
      return out;
    },
  };
}

/** Numbers written as text, as the bytes of `type` (little-endian). */
export function textSource(text: string, type: DType): ByteSource {
  const words = text.split(/[\s,]+/).filter((w) => w !== "");
  const [, bits] = CODES[type];
  const out = new DataView(new ArrayBuffer((words.length * bits) / 8));
  words.forEach((word, i) => {
    const at = (i * bits) / 8;
    if (type === "float32") out.setFloat32(at, Number(word), true);
    else if (type === "float64") out.setFloat64(at, Number(word), true);
    else if (bits === 64) out.setBigInt64(at, BigInt.asIntN(64, BigInt(word)), true);
    else if (bits === 32) out.setInt32(at, Number(word) | 0, true);
    else if (bits === 16) out.setInt16(at, Number(word), true);
    else out.setInt8(at, Number(word));
  });
  return blobSource(new Blob([out.buffer]));
}

/** A file, or the rest of one from `start`, unpacked when it is packed; a file on this computer is kept unpacked between visits. */
export function unpacked(file: Blob, start: number, packing: "raw" | "gzip" | "deflate"): () => Promise<ByteSource> {
  if (packing === "raw") {
    const whole = blobSource(file);
    return () => Promise.resolve(start === 0 ? whole : joinedSource([{ source: whole, start }]));
  }
  const key = cacheKeyOf(file);
  return gunzipSource(file.slice(start), key && `${key.name}|${key.size}|${key.lastModified}|${start}`, undefined, packing);
}

/** The files beside a header, by name; an error says which one is missing and what to do. */
export function besideIt(related: Record<string, File>, wanted: string, header: string): File {
  const plain = wanted.replace(/\\/g, "/").replace(/^\.\//, "");
  const last = plain.split("/").pop()!;
  const file = related[plain] ?? related[last] ?? Object.values(related).find((f) => f.name.toLowerCase() === last.toLowerCase());
  if (file === undefined) throw new Error(`${header} is only the description: its voxels are in ${last}. Open the folder that holds both, or drop both files together`);
  return file;
}

/** Three directions and an origin given in LPS (left, posterior, superior, as DICOM and ITK count) as rows to RAS. */
export function fromLps(columns: number[][], origin: number[]): [Row, Row, Row] {
  return [-1, -1, 1].map((s, r) => [...columns.map((c) => s * c[r] + 0), s * origin[r] + 0]) as [Row, Row, Row];
}

/** A direction along which a flat image has one voxel: at right angles to its other two. */
export function across(a: number[], b: number[]): number[] {
  const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const n = Math.hypot(...c);
  return n > 0 ? c.map((v) => v / n) : [0, 0, 1];
}

export function rasterStore(r: Raster, name: string, file: Blob, options: { label?: boolean } = {}): NiftiStore {
  const count = r.extra?.size ?? 1;
  const voxels = r.size[0] * r.size[1] * r.size[2] * count;
  if (![...r.size, count].every((n) => Number.isInteger(n) && n > 0)) throw new Error(`the header gives ${[...r.size, count].join(" × ")} voxels`);
  let { data, offset, littleEndian } = r;
  let type: DType;
  const change = (wrap: (s: ByteSource) => ByteSource) => {
    const before = data;
    let made: Promise<ByteSource> | undefined;
    data = () => (made ??= before().then(wrap));
    offset = 0;
  };
  {
    const [first, needed] = [offset, r.type === "bit" ? Math.ceil(voxels / 8) : r.type === "float16" ? 2 * voxels : (voxels * CODES[r.type][1]) / 8];
    const before = data;
    data = () => before().then((s) => (stopIfShort(s.size, first + needed), s));
  }
  if (r.type === "bit") {
    const from = offset;
    change((s) => bitSource(s, from, voxels));
    type = "uint8";
  } else if (r.type === "float16") {
    const [from, order] = [offset, littleEndian];
    change((s) => halfSource(s, from, voxels, order));
    [type, littleEndian] = ["float32", true];
  } else type = r.type;
  let scale = { slope: 0, inter: 0 };
  if (r.scale !== undefined) {
    const { slope, inter } = r.scale;
    if (slope.every((v) => v === slope[0]) && inter.every((v) => v === inter[0])) scale = { slope: slope[0], inter: inter[0] };
    else {
      const [from, stored, order] = [offset, type, littleEndian];
      change((s) => scaledSource(s, from, voxels, stored, order, r.scale!));
      [type, littleEndian] = ["float32", true];
    }
  }
  const colour = r.colour === true && r.extra?.at === 0 && (count === 3 || count === 4) && type === "uint8";
  if (colour) {
    const from = offset;
    change((s) => packedColours(s, from, voxels / count, count));
    type = "uint32";
    littleEndian = true;
    scale = { slope: 0, inter: 0 };
  } else if (r.extra !== undefined && count > 1 && r.extra.at < 3) {
    const inner = r.size.slice(0, r.extra.at).reduce((a, n) => a * n, 1);
    const [from, width] = [offset, CODES[type][1] / 8];
    change((s) => volumesSource(s, from, width, inner, count, voxels / count / inner));
  }
  const many = !colour && count > 1;
  const time = many && r.extra!.name === "t";
  const [code, bits] = CODES[type];
  const m = r.voxelToRas;
  const spacing = r.spacing ?? (m === undefined ? [1, 1, 1] : [0, 1, 2].map((c) => Math.hypot(m[0][c], m[1][c], m[2][c])));
  const step = time ? r.extra!.step : undefined;
  const header: NiftiHeader = {
    version: 1,
    littleEndian,
    magic: "n+1",
    dim: [many ? (time ? 4 : 5) : 3, ...r.size, time ? count : 1, many && !time ? count : 1, 1, 1],
    intentCode: colour ? 1002 : 0,
    datatype: code,
    bitpix: bits,
    pixdim: [1, ...spacing, step ?? 1, 1, 1, 1],
    voxOffset: offset,
    sclSlope: scale.slope,
    sclInter: scale.inter,
    xyztUnits: { mm: 2, um: 3, m: 1 }[r.unit ?? "mm"] + (step === undefined ? 0 : 8),
    toffset: 0,
    description: `${r.format}: ${name}${r.note ? ` (${r.note})` : ""}`,
    qformCode: 0,
    sformCode: m === undefined ? 0 : (r.space ?? 1),
    quatern: [0, 0, 0],
    qoffset: [0, 0, 0],
    srow: m ?? [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
    ],
  };
  return new NiftiStore(header, data, name, { rgb: colour, label: !colour && (r.label ?? options.label), channels: many && !time ? r.channels : undefined, cacheKey: cacheKeyOf(file), problems: m === undefined ? [{ code: "nifti-no-place" }] : [] });
}
