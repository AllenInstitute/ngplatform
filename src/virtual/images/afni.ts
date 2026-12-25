/**
 * AFNI's datasets: a `.HEAD` of named attributes, and the voxels in the
 * `.BRIK` (or `.BRIK.gz`) beside it.  A dataset's sub-bricks may each have
 * a scale of their own.
 * https://afni.nimh.nih.gov/pub/dist/doc/program_help/README.attributes.html
 */
import { besideIt, fromLps, type Raster, unpacked } from "./raster.js";
import { isGzip } from "./store.js";

export const AFNI_FILE = /\.HEAD$/i;

export type Attributes = Map<string, number[] | string>;

/** The attributes of a header.  A text's length is given, so that what it holds cannot be taken for another attribute. */
export function parseAfniHead(text: string): Attributes {
  const out: Attributes = new Map();
  const start = /type\s*=\s*(string|integer|float)-attribute\s*name\s*=\s*(\S+)\s*count\s*=\s*(\d+)[ \t]*\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = start.exec(text)) !== null) {
    const count = Number(m[3]);
    if (m[1] === "string") {
      const quote = text.indexOf("'", start.lastIndex);
      out.set(m[2], text.slice(quote + 1, quote + 1 + count).replace(/~$/, ""));
      start.lastIndex = quote + 1 + count;
    } else {
      const numbers: number[] = [];
      const word = /\s*(\S+)/y;
      word.lastIndex = start.lastIndex;
      for (let w; numbers.length < count && (w = word.exec(text)) !== null; ) numbers.push(Number(w[1]));
      out.set(m[2], numbers);
      start.lastIndex = Math.max(start.lastIndex, word.lastIndex);
    }
  }
  return out;
}

/** The axis (x, y, z in LPS) each orientation code runs along. */
const ALONG = [0, 0, 1, 1, 2, 2];

export async function afniRaster(file: Blob & { name: string }, related: Record<string, File>): Promise<Raster> {
  const at = parseAfniHead(new TextDecoder("latin1").decode(await file.arrayBuffer()));
  const numbers = (key: string) => at.get(key) as number[] | undefined;
  const dims = numbers("DATASET_DIMENSIONS");
  if (dims === undefined) throw new Error("not an AFNI header (no DATASET_DIMENSIONS)");
  const volumes = numbers("DATASET_RANK")?.[1] ?? 1;
  const types = numbers("BRICK_TYPES") ?? [];
  if (types.some((t) => t !== types[0])) throw new Error("an AFNI dataset whose sub-bricks are of different types is not read: make them one with 3dcalc -datum float");
  const type = ({ 0: "uint8", 1: "int16", 3: "float32" } as const)[types[0] as 0 | 1 | 3];
  if (type === undefined) throw new Error(`AFNI voxels of type ${types[0]} are not read`);

  const stem = file.name.split("/").pop()!.replace(AFNI_FILE, "");
  const other = Object.values(related).find((f) => new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.BRIK\\.(bz2|Z)$`, "i").test(f.name));
  const packed = Object.values(related).find((f) => f.name.toLowerCase() === `${stem}.brik.gz`.toLowerCase());
  if (other !== undefined && packed === undefined && related[`${stem}.BRIK`] === undefined) throw new Error(`${other.name} is packed in a way that is not read: unpack it, or pack it with gzip`);
  const voxels = packed ?? besideIt(related, `${stem}.BRIK`, file.name);
  const gz = isGzip(new Uint8Array(await voxels.slice(0, 2).arrayBuffer()));

  const real = numbers("IJK_TO_DICOM_REAL");
  let columns: number[][];
  let origin: number[];
  if (real !== undefined && real.length >= 12) {
    columns = [0, 1, 2].map((c) => [real[c], real[4 + c], real[8 + c]]);
    origin = [real[3], real[7], real[11]];
  } else {
    const axis = (numbers("ORIENT_SPECIFIC") ?? [0, 3, 4]).map((o) => ALONG[o]);
    const delta = numbers("DELTA") ?? [1, 1, 1];
    const first = numbers("ORIGIN") ?? [0, 0, 0];
    columns = [0, 1, 2].map((c) => [0, 1, 2].map((r) => (axis[c] === r ? delta[c] : 0)));
    origin = [0, 0, 0];
    axis.forEach((r, c) => (origin[r] = first[c]));
  }
  const factors = numbers("BRICK_FLOAT_FACS")?.map((f) => f || 1);
  const time = numbers("TAXIS_NUMS");
  const step = numbers("TAXIS_FLOATS")?.[1];
  const labels = (at.get("BRICK_LABS") as string | undefined)?.split("~");
  return {
    format: "AFNI",
    size: [dims[0], dims[1], dims[2]],
    voxelToRas: fromLps(columns, origin),
    unit: "mm",
    space: /\+tlrc$/i.test(stem) ? 3 : 1,
    extra: volumes > 1 ? { name: time !== undefined ? "t" : "c", size: volumes, at: 3, ...(time !== undefined && step !== undefined && step > 0 ? { step: time[2] === 77001 ? step / 1000 : step } : {}) } : undefined,
    type,
    littleEndian: at.get("BYTEORDER_STRING") !== "MSB_FIRST",
    scale: factors !== undefined && factors.some((f) => f !== 1) ? { slope: factors.slice(0, volumes), inter: factors.slice(0, volumes).map(() => 0) } : undefined,
    channels: time === undefined && labels !== undefined && labels.length >= volumes ? labels.slice(0, volumes).map((label) => ({ label })) : undefined,
    data: unpacked(voxels, 0, gz ? "gzip" : "raw"),
    offset: 0,
  };
}
