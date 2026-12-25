/**
 * NRRD (`.nrrd`; `.nhdr` with its voxels in other files), Teem's and 3D
 * Slicer's format: lines of `field: value`, a blank line, then the voxels,
 * raw, gzipped or as text.  https://teem.sourceforge.net/nrrd/format.html
 * Axes are named by what they are: those with a direction in space are the
 * image's, one more may be time or components, anywhere in the order.
 * A 3D Slicer segmentation (`.seg.nrrd`) is a label image.
 */
import { across, besideIt, joinedSource, type Piece, type Raster, type Row, textSource, unpacked } from "./raster.js";
import type { DType } from "./nifti.js";

export const NRRD_FILE = /\.(nrrd|nhdr)$/i;

function typeOf(said: string): DType | undefined {
  const t = said.trim().toLowerCase().replace(/\s+int$/, "").replace(/_t$/, "");
  const known: Record<string, DType> = {
    "signed char": "int8", int8: "int8", uchar: "uint8", "unsigned char": "uint8", uint8: "uint8",
    short: "int16", "signed short": "int16", int16: "int16", ushort: "uint16", "unsigned short": "uint16", uint16: "uint16",
    int: "int32", signed: "int32", int32: "int32", uint: "uint32", unsigned: "uint32", uint32: "uint32",
    longlong: "int64", "long long": "int64", "signed long long": "int64", int64: "int64",
    ulonglong: "uint64", "unsigned long long": "uint64", uint64: "uint64", float: "float32", double: "float64",
  };
  return known[t];
}

/** The parts of a list, those in quotes whole. */
const words = (s: string) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|(\([^)]*\)|\S+)/g)].map((m) => m[1] ?? m[2]);
const vector = (s: string) => (/^none$/i.test(s) ? undefined : s.replace(/[()]/g, "").split(",").map(Number));

export interface NrrdHeader {
  fields: Map<string, string>;
  /** Slicer's and others' own notes, `key:=value`. */
  notes: Map<string, string>;
  /** The names in a `data file: LIST`. */
  files: string[];
  /** Where the voxels begin, in a file that holds them. */
  end: number;
}

export function parseNrrd(head: Uint8Array): NrrdHeader {
  const text = new TextDecoder("latin1").decode(head);
  if (!/^NRRD\d{4}/.test(text)) throw new Error("not a NRRD file");
  const blank = /\r?\n\r?\n/.exec(text);
  const said = blank === null ? text : text.slice(0, blank.index);
  const fields = new Map<string, string>();
  const notes = new Map<string, string>();
  const files: string[] = [];
  let listing = false;
  for (const line of said.split(/\r?\n/).slice(1)) {
    if (listing) {
      if (line.trim() !== "") files.push(line.trim());
      continue;
    }
    if (line.startsWith("#")) continue;
    const note = /^(.*?):=(.*)$/.exec(line);
    const field = /^([^:]+): ?(.*)$/.exec(line);
    // `a: b:=c` is a field, `a:=b` a note: whichever comes first.
    if (field !== null && (note === null || field[1].length <= note[1].length)) {
      const key = field[1].trim().toLowerCase().replace(/^datafile$/, "data file").replace(/^centers$/, "centerings").replace(/^lineskip$/, "line skip").replace(/^byteskip$/, "byte skip");
      fields.set(key, field[2].trim());
      listing = key === "data file" && /^LIST/i.test(field[2].trim());
    } else if (note !== null) notes.set(note[1], note[2]);
  }
  return { fields, notes, files, end: blank === null ? head.byteLength : blank.index + blank[0].length };
}

/** Which of space's axes point the other way than RAS's. */
const SPACES: Record<string, [number, number, number]> = {
  "right-anterior-superior": [1, 1, 1], ras: [1, 1, 1],
  "left-anterior-superior": [-1, 1, 1], las: [-1, 1, 1],
  "left-posterior-superior": [-1, -1, 1], lps: [-1, -1, 1],
};

/** The files a `data file` field names: one, a list, or a pattern with its first and last number. */
function dataFiles(h: NrrdHeader): string[] {
  const said = h.fields.get("data file");
  if (said === undefined) return [];
  if (/^LIST/i.test(said)) return h.files;
  const pattern = /^(\S*%0?\d*d\S*)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/.exec(said);
  if (pattern === null) return [said];
  const [first, last, step] = [Number(pattern[2]), Number(pattern[3]), Number(pattern[4]) || 1];
  const out: string[] = [];
  for (let i = first; step > 0 ? i <= last : i >= last; i += step) out.push(pattern[1].replace(/%(0?)(\d*)d/, (_, zero: string, n: string) => String(i).padStart(Number(n || 0), zero ? "0" : " ")));
  return out;
}

export async function nrrdRaster(file: Blob & { name: string }, related: Record<string, File>): Promise<Raster> {
  let length = 64 * 1024;
  let head = new Uint8Array(await file.slice(0, length).arrayBuffer());
  // A long header (a diffusion scan's directions, a segmentation's names) is read on.
  while (length < file.size && length < 2 ** 24 && !/\n\r?\n/.test(new TextDecoder("latin1").decode(head))) head = new Uint8Array(await file.slice(0, (length *= 8)).arrayBuffer());
  const h = parseNrrd(head);
  const get = (key: string) => h.fields.get(key);
  const type = typeOf(get("type") ?? "");
  if (type === undefined) throw new Error(`NRRD voxels of type ${get("type")} are not read`);
  const sizes = words(get("sizes") ?? "").map(Number);
  const rank = Number(get("dimension"));
  if (sizes.length !== rank || sizes.length === 0) throw new Error("the NRRD header's sizes do not match its dimension");
  const kinds = get("kinds") === undefined ? [] : words(get("kinds")!).map((k) => k.toLowerCase());
  const directions = get("space directions") === undefined ? undefined : words(get("space directions")!).map(vector);
  const spacings = words(get("spacings") ?? "").map(Number);

  // The axes that are space: those with a direction, or of a kind that is space, or the last three.
  const isSpace = (a: number) => (directions !== undefined ? directions[a] !== undefined : kinds[a] !== undefined && !/^(\?+|none)$/.test(kinds[a]) ? /^(domain|space)$/.test(kinds[a]) : rank <= 3 || a >= rank - 3);
  let space = sizes.map((_, a) => a).filter(isSpace);
  // A fourth "domain" is time, the slowest.
  if (space.length > 3) space = space.slice(0, 3);
  const others = sizes.map((_, a) => a).filter((a) => !space.includes(a) && sizes[a] > 1);
  if (space.length === 0) throw new Error("the NRRD header names no axis of space");
  if (others.length > 1) throw new Error(`a NRRD image of ${sizes.join(" × ")} is not read: it has ${others.length} axes that are not space, and one is read`);
  const [other] = others;
  const size = [0, 1, 2].map((k) => (space[k] === undefined ? 1 : sizes[space[k]])) as [number, number, number];

  let voxelToRas: Raster["voxelToRas"];
  const frame = SPACES[(get("space") ?? "").toLowerCase().replace(/-time$/, "").replace(/t$/, (t, at: number) => (at === 3 ? "" : t))];
  if (directions !== undefined && frame !== undefined) {
    const columns = space.map((a) => directions[a]!.slice(0, 3));
    if (columns.length === 1) columns.push([0, 1, 0]);
    if (columns.length === 2) columns.push(across(columns[0], columns[1]));
    const origin = vector(get("space origin") ?? "none")?.slice(0, 3) ?? [0, 0, 0];
    voxelToRas = frame.map((s, r) => [...columns.map((c) => s * c[r] + 0), s * (Number.isFinite(origin[r]) ? origin[r] : 0) + 0]) as [Row, Row, Row];
  }
  const units = words(get("space units") ?? get("units") ?? "").map((u) => u.toLowerCase());
  const unitOf = units.find((u) => /^(mm|um|µm|μm|microns?|micrometers?|m|millimeters?)$/.test(u));
  const spacing = [0, 1, 2].map((k) => {
    const a = space[k];
    const said = a === undefined ? 1 : directions?.[a] !== undefined ? Math.hypot(...directions[a]) : Math.abs(spacings[a]);
    return Number.isFinite(said) && said > 0 ? said : 1;
  }) as [number, number, number];
  const time = other !== undefined && (/time/.test(kinds[other] ?? "") || (other === rank - 1 && !/list|vector|color|matrix|normal|gradient|complex|quaternion|scalar/.test(kinds[other] ?? "")));

  const encoding = (get("encoding") ?? "raw").toLowerCase();
  const packing = /^(gz|gzip)$/.test(encoding) ? "gzip" : encoding === "raw" ? "raw" : undefined;
  const plain = /^(txt|text|ascii)$/.test(encoding);
  if (packing === undefined && !plain) throw new Error(`NRRD voxels packed as ${encoding} are not read (raw, gzip and text are): save it with gzip`);
  const names = dataFiles(h);
  const files: Blob[] = names.length > 0 ? names.map((n) => besideIt(related, n, file.name)) : [file];
  const own = names.length === 0 ? h.end : 0;
  const lines = Number(get("line skip") ?? 0);
  const skip = Number(get("byte skip") ?? 0);
  const bytes = (sizes.reduce((a, n) => a * n, 1) * { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, uint64: 8, int64: 8, float32: 4, float64: 8 }[type]) / files.length;
  const data = async () => {
    const pieces = await Promise.all(
      files.map(async (f): Promise<Piece> => {
        if (plain) return { source: textSource(new TextDecoder("latin1").decode(await f.slice(own).arrayBuffer()).split("\n").slice(lines).join("\n"), type) };
        let start = own;
        if (lines > 0) {
          const text = new Uint8Array(await f.slice(start, start + 2 ** 20).arrayBuffer());
          for (let n = 0, at = 0; n < lines && at < text.length; ++at) if (text[at] === 10 && ++n === lines) start += at + 1;
        }
        const source = await unpacked(f, start, packing!)();
        return { source, start: skip === -1 ? source.size - bytes : skip, ...(files.length > 1 ? { size: bytes } : {}) };
      }),
    );
    return pieces.length === 1 && (pieces[0].start ?? 0) === 0 ? pieces[0].source : joinedSource(pieces);
  };
  const segments = [...h.notes.keys()].some((k) => /^Segment\d+_ID$/.test(k));
  return {
    format: segments ? "3D Slicer segmentation" : "NRRD",
    size,
    voxelToRas,
    spacing: voxelToRas === undefined ? spacing : undefined,
    unit: unitOf === undefined || /^m(m|illi)/.test(unitOf) ? "mm" : unitOf === "m" ? "m" : "um",
    extra: other === undefined ? undefined : { name: time ? "t" : "c", size: sizes[other], at: space.filter((a) => a < other).length as 0 | 1 | 2 | 3, ...(time && spacings[other] > 0 && /^s(ec\w*)?$/.test(units[other] ?? "") ? { step: spacings[other] } : {}) },
    type,
    littleEndian: plain || (get("endian") ?? "little").toLowerCase() !== "big",
    // Three or four bytes called a vector are a colour too: so ITK writes them.
    colour: other !== undefined && /^vector$|^rgba?-color$|^[34]-color$/.test(kinds[other] ?? ""),
    label: segments || undefined,
    data,
    offset: 0,
    note: get("content"),
  };
}
