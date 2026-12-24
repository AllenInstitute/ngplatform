/**
 * What comes before the voxels in a TIFF stack: every slice's description
 * (a page of the file), so the voxels follow one another after it, slice by
 * slice, as in a NIfTI.  The voxel size is written as ImageJ and Fiji have
 * it (which other readers of TIFF stacks follow): pixels a micrometre on
 * each page, and the distance between slices in the first page's text.
 */
import { ARRAYS, type VoxelType } from "@ngplatform/sdk/volume_out";
import type { Vec3 } from "@ngplatform/sdk/mat4";

/** Bytes of text kept for the first page's description: the same whatever is said in it. */
const TEXT = 1024;

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;

/** TIFF's sample formats: whole numbers without a sign, with one, and floats. */
const formatOf = (type: VoxelType) => (type.startsWith("float") ? 3 : type.startsWith("u") ? 1 : 2);

export interface TiffStack {
  /** Columns, rows and slices, and the voxel's edges (mm). */
  size: Vec3;
  voxel: Vec3;
  type: VoxelType;
  /** The values shown black and white. */
  window?: [number, number];
  description: string;
}

/** 1 / `micrometres` as a fraction of two 32-bit numbers. */
function perMicrometre(micrometres: number): [number, number] {
  const top = Math.min(1e9, Math.floor(4e9 / micrometres));
  return [top, Math.max(1, Math.round(top * micrometres))];
}

/** The bytes before the voxels (little-endian, x fastest, slice after slice) of an uncompressed TIFF stack. */
export function tiffStart({ size: [nx, ny, nz], voxel, type, window, description }: TiffStack): Uint8Array {
  const width = ARRAYS[type].BYTES_PER_ELEMENT;
  const plane = nx * ny * width;
  // Header, the text and the two resolutions, then the pages.
  const textAt = 8;
  const xAt = textAt + TEXT;
  const yAt = xAt + 8;
  const pagesAt = yAt + 8;
  const entries = 13;
  const pageBytes = (n: number) => 2 + 12 * n + 4;
  const total = Math.ceil((pagesAt + pageBytes(entries + 1) + (nz - 1) * pageBytes(entries)) / 16) * 16;
  if (total + plane * nz > 2 ** 32 - 1) throw new Error("a TIFF stack holds at most 4 GB");
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]);
  v.setUint32(4, pagesAt, true);
  const micrometres = voxel.map((mm) => mm * 1000);
  const text = [
    "ImageJ=1.54f",
    `images=${nz}`,
    `slices=${nz}`,
    "unit=micron",
    `spacing=${Number(micrometres[2].toPrecision(9))}`,
    "loop=false",
    ...(window ? [`min=${window[0]}`, `max=${window[1]}`] : []),
    // (One line, and ASCII.)
    description.replace(/[^\x20-\x7e]+/g, " "),
  ].join("\n");
  out.fill(0x20, textAt, textAt + TEXT - 1);
  out.set(new TextEncoder().encode(text.slice(0, TEXT - 2)), textAt);
  out[textAt + Math.min(text.length, TEXT - 2)] = 10;
  for (const [at, step] of [[xAt, micrometres[0]], [yAt, micrometres[1]]]) perMicrometre(step).forEach((n, i) => v.setUint32(at + 4 * i, n, true));
  let at = pagesAt;
  for (let page = 0; page < nz; ++page) {
    const tags: [number, number, number, number][] = [
      [256, LONG, 1, nx],
      [257, LONG, 1, ny],
      [258, SHORT, 1, 8 * width],
      [259, SHORT, 1, 1],
      [262, SHORT, 1, 1],
      ...(page === 0 ? ([[270, ASCII, TEXT, textAt]] as [number, number, number, number][]) : []),
      [273, LONG, 1, total + page * plane],
      [277, SHORT, 1, 1],
      [278, LONG, 1, ny],
      [279, LONG, 1, plane],
      [282, RATIONAL, 1, xAt],
      [283, RATIONAL, 1, yAt],
      [296, SHORT, 1, 1],
      [339, SHORT, 1, formatOf(type)],
    ];
    v.setUint16(at, tags.length, true);
    at += 2;
    for (const [tag, kind, count, value] of tags) {
      v.setUint16(at, tag, true);
      v.setUint16(at + 2, kind, true);
      v.setUint32(at + 4, count, true);
      if (kind === SHORT) v.setUint16(at + 8, value, true);
      else v.setUint32(at + 8, value, true);
      at += 12;
    }
    v.setUint32(at, page === nz - 1 ? 0 : at + 4, true);
    at += 4;
  }
  return out;
}
