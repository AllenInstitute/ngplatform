/**
 * What comes before the voxels in a TIFF stack: every slice's description
 * (a page of the file), so the voxels follow one another after it, slice by
 * slice, as in a NIfTI.  The voxel size is written in one of two ways: as
 * ImageJ and Fiji have it (pixels a micrometre on each page, and the
 * distance between slices in the first page's text), or as OME-TIFF (the
 * first page's text is OME's XML).  Neither holds where the image lies.
 */
import { ARRAYS, type VoxelType } from "./volume.js";

/** Bytes of text kept for the first page's description: the same whatever is said in it. */
const TEXT = 2048;

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;

/** TIFF's sample formats: whole numbers without a sign, with one, and floats. */
const formatOf = (type: VoxelType) => (type.startsWith("float") ? 3 : type.startsWith("u") ? 1 : 2);

export interface TiffStack {
  /** Columns, rows and slices, and the voxel's edges (mm). */
  size: readonly number[];
  voxel: readonly number[];
  type: VoxelType;
  /** The values shown black and white (ImageJ's alone: OME-TIFF has no place for them). */
  window?: [number, number];
  description: string;
  /** Written as OME-TIFF, under this name; else as ImageJ's. */
  ome?: { name: string };
}

/** 1 / `micrometres` as a fraction of two 32-bit numbers. */
function perMicrometre(micrometres: number): [number, number] {
  const top = Math.max(1, Math.min(1e9, Math.floor(4e9 / micrometres)));
  return [top, Math.max(1, Math.round(top * micrometres))];
}

const OME_TYPES: Partial<Record<VoxelType, string>> = { float32: "float", float64: "double" };
const escaped = (text: string) => text.replace(/[^\x20-\x7e]+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const short = (value: number) => Number(value.toPrecision(9));

function omeText({ size, voxel, type, description, ome }: TiffStack): string {
  const step = voxel.map((mm) => short(mm * 1000));
  const before = `<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openmicroscopy.org/Schemas/OME/2016-06 http://www.openmicroscopy.org/Schemas/OME/2016-06/ome.xsd" Creator="ngplatform"><Image ID="Image:0" Name="${escaped(ome!.name.slice(0, 200))}"><Description>`;
  const after = `</Description><Pixels ID="Pixels:0" DimensionOrder="XYZCT" Type="${OME_TYPES[type] ?? type}" SizeX="${size[0]}" SizeY="${size[1]}" SizeZ="${size[2]}" SizeC="1" SizeT="1" BigEndian="false" PhysicalSizeX="${step[0]}" PhysicalSizeXUnit="µm" PhysicalSizeY="${step[1]}" PhysicalSizeYUnit="µm" PhysicalSizeZ="${step[2]}" PhysicalSizeZUnit="µm"><Channel ID="Channel:0:0" SamplesPerPixel="1"/><TiffData IFD="0" PlaneCount="${size[2]}"/></Pixels></Image></OME>`;
  // The XML must stay whole: only what is said in it is cut (never inside an &…;).
  const room = TEXT - 20 - before.length - after.length;
  return before + escaped(description).slice(0, Math.max(0, room)).replace(/&[^;]*$/, "") + after;
}

function imagejText({ size, voxel, type, window, description }: TiffStack): string {
  // ImageJ counts signed 16-bit values from its lowest one, the window's too.
  const from = type === "int16" ? 32768 : 0;
  return [
    "ImageJ=1.54f",
    `images=${size[2]}`,
    `slices=${size[2]}`,
    "unit=micron",
    `spacing=${short(voxel[2] * 1000)}`,
    "loop=false",
    ...(window ? [`min=${window[0] + from}`, `max=${window[1] + from}`] : []),
    // (One line, and ASCII.)
    description.replace(/[^\x20-\x7e]+/g, " "),
  ].join("\n");
}

/** The bytes before the voxels (little-endian, x fastest, slice after slice) of an uncompressed TIFF stack. */
export function tiffStart(stack: TiffStack): Uint8Array {
  const { size: [nx, ny, nz], voxel, type } = stack;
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
  const text = new TextEncoder().encode(stack.ome ? omeText(stack) : imagejText(stack)).subarray(0, TEXT - 2);
  // Spaces to the end (after XML they are allowed), and a 0.
  out.fill(0x20, textAt, textAt + TEXT - 1);
  out.set(text, textAt);
  out[textAt + text.length] = 10;
  const micrometres = voxel.map((mm) => mm * 1000);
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
