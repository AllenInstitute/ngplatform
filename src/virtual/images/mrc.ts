/**
 * MRC images (`.mrc`, `.rec`, `.st` …), electron microscopy's: a header of
 * 1024 bytes, an extended one, and the voxels in one piece.
 * https://www.ccpem.ac.uk/mrc_format/mrc2014.php
 * Lengths are in ångström there and in micrometres here.
 */
import type { DType } from "./nifti.js";
import { type Raster, type Row, unpacked } from "./raster.js";
import { gunzipHead, isGzip } from "./store.js";

export const MRC_FILE = /\.(mrcs?|rec|st|ali|map)(\.gz)?$/i;

const HEADER = 1024;

export async function mrcRaster(file: Blob & { name: string }): Promise<Raster> {
  const packed = isGzip(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
  const bytes = packed ? await gunzipHead(file, HEADER) : new Uint8Array(await file.slice(0, HEADER).arrayBuffer());
  if (bytes.length < HEADER) throw new Error("not an MRC file (it is shorter than its header)");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The machine stamp says the byte order; older files lack it, and only one order makes sense of the mode.
  const plausible = (little: boolean) => [0, 1, 2, 3, 4, 5, 6, 7].every((k) => { const v = view.getInt32(4 * k, little); return k < 3 ? v > 0 && v < 2 ** 28 : k === 3 ? v >= 0 && v <= 101 : v > -(2 ** 24) && v < 2 ** 24; });
  const little = bytes[212] === 0x44 ? true : bytes[212] === 0x11 ? false : plausible(true);
  if (!plausible(little)) throw new Error("not an MRC file");
  const int = (word: number) => view.getInt32(4 * (word - 1), little);
  const float = (word: number) => view.getFloat32(4 * (word - 1), little);
  const mode = int(4);
  // IMOD's own files keep mode 0 without a sign, and say so in their flags.
  const imod = view.getInt32(152, little) === 1146047817;
  const type = ({ 0: imod && (int(40) & 1) === 0 ? "uint8" : "int8", 1: "int16", 2: "float32", 6: "uint16", 12: "float16" } as Record<number, DType | "float16">)[mode];
  if (type === undefined) throw new Error(`MRC voxels of mode ${mode} are not read${mode === 3 || mode === 4 ? " (they are a transform's complex numbers, not an image)" : ""}`);

  const size = [int(1), int(2), int(3)] as [number, number, number];
  // Which of x, y and z the columns, rows and sections run along.
  const said = [int(17), int(18), int(19)];
  const along = [...said].sort().join() === "1,2,3" ? said.map((a) => a - 1) : [0, 1, 2];
  const intervals = [int(8), int(9), int(10)];
  const cell = [float(11), float(12), float(13)];
  const step = [0, 1, 2].map((a) => (cell[a] > 0 && intervals[a] > 0 && Number.isFinite(cell[a]) ? cell[a] / intervals[a] : 0));
  // No voxel size, or 1 for want of one: then lengths are in voxels.
  const known = step.some((s) => s > 0);
  const um = step.map((s) => (s > 0 ? s : Math.max(...step) || 1e4) * 1e-4);
  const origin = [50, 51, 52].map((w) => (Number.isFinite(float(w)) ? float(w) * 1e-4 : 0));
  const start = [int(5), int(6), int(7)];
  const first = [0, 1, 2].map((a) => (origin.some((o) => o !== 0) ? origin[a] : start[along.indexOf(a)] * um[a]));
  const voxelToRas = [0, 1, 2].map((r) => [...along.map((a) => (a === r ? um[a] : 0)), first[r]]) as [Row, Row, Row];
  return {
    format: "MRC image",
    size,
    ...(known ? { voxelToRas, space: 2 } : {}),
    unit: "um",
    type,
    littleEndian: little,
    data: unpacked(file, 0, packed ? "gzip" : "raw"),
    offset: HEADER + Math.max(0, int(24)),
    note: new TextDecoder("latin1").decode(bytes.subarray(224, 304)).replace(/\0.*$/s, "").trim() || undefined,
  };
}
