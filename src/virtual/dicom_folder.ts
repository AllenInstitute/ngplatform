/**
 * The DICOM images in a folder on this computer, however it is laid out: a
 * folder a series, as archives export them, or everything in one, the files
 * named .dcm or nothing at all.
 */
import { isDicom } from "./images/dicom_file.js";
import { readAll } from "./images/dicom_all.js";
import type { DicomVolume } from "./images/dicom_series.js";
import { inlineLookupSource } from "../core/lookup_table.js";

export interface Folder {
  files(dir: string): Promise<string[]>;
  folders(dir: string): Promise<string[]>;
  open(path: string): Promise<File | undefined>;
}

/** Names that are not DICOM: another kind of file, whose extension says so. (One of digits, or a long one, is part of a name: 1.2.840.113619.) */
const OTHER = /\.(?!(dcm|dicom|ima|img)$)[a-z][a-z0-9_]{0,7}$/i;
/** Folders of another kind, with files past counting in them. */
const STORE = /\.(zarr|n5|zv|zarrvectors)$/i;
const MARKS = new Set(["zarr.json", ".zarray", ".zgroup", ".zattrs", "info", "attributes.json"]);
/** Folders looked in without finding any before giving up. */
const PATIENCE = 400;

/** The DICOM files in and below a folder, by path. */
async function dicomFiles(root: Folder): Promise<Map<string, File>> {
  const found = new Map<string, File>();
  let without = 0;
  const look = async (dir: string, depth: number): Promise<void> => {
    if (without > PATIENCE) return;
    const names = await root.files(dir);
    if (names.some((n) => MARKS.has(n))) return;
    const path = (n: string) => (dir === "" ? n : `${dir}/${n}`);
    const may = names.filter((n) => !OTHER.test(n) && n !== "DICOMDIR");
    // A few of them tell what the folder holds.
    const tried = await Promise.all([...new Set([may[0], may[may.length >> 1], may[may.length - 1]])].filter((n) => n !== undefined).map(async (n) => {
      const f = await root.open(path(n));
      return f !== undefined && (await isDicom(f));
    }));
    if (tried.some(Boolean)) {
      without = 0;
      for (let i = 0; i < may.length; i += 64) {
        await Promise.all(may.slice(i, i + 64).map(async (n) => {
          const f = await root.open(path(n));
          if (f !== undefined) found.set(path(n), f);
        }));
      }
    } else ++without;
    if (depth < 8) for (const d of await root.folders(dir)) if (!STORE.test(d)) await look(path(d), depth + 1);
  };
  await look("", 0);
  return found;
}

export interface FoundSeries {
  volumes: { id: string; name: string; about: string; notes: string; files: string[]; label: boolean; layer?: Record<string, unknown>; names?: string }[];
  refused: string[];
  reports: { path: string; name: string }[];
}

/** What a volume is, in a few words: "CT, 512 × 512 × 134; 2 slices missing, left empty". */
export function aboutVolume(v: DicomVolume): string {
  const [x, y, z, t] = v.size;
  return [`DICOM ${v.labels === undefined ? v.modality || "image" : v.modality === "SEG" ? "segmentation" : "outlines"}, ${x} × ${y}${z > 1 ? ` × ${z}` : ""}${t > 1 ? `, ${t} times` : ""}`, ...v.notes].join("; ");
}

export async function findSeries(root: Folder): Promise<FoundSeries> {
  return seriesIn(await dicomFiles(root));
}

/** The volumes some files make, by path. */
export async function seriesIn(files: Map<string, File>): Promise<FoundSeries> {
  if (files.size === 0) return { volumes: [], refused: [], reports: [] };
  const { volumes, refused, reports } = await readAll(files);
  return {
    volumes: await Promise.all(volumes.map(async (v) => ({ id: v.id, name: v.name, about: aboutVolume(v), notes: v.notes.join("; "), files: v.files, label: v.labels !== undefined, ...(await namesOf(v)) }))),
    refused,
    reports,
  };
}

/** A segmentation's names, as the lookup table its layer reads, and its colours. */
export async function namesOf(v: DicomVolume): Promise<{ names?: string; layer?: Record<string, unknown> }> {
  if (v.labels === undefined) return {};
  const hex = (c: number[]) => `#${c.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
  const names = await inlineLookupSource(v.name, { entries: v.labels.map((l) => ({ value: BigInt(l.value), name: l.name, colour: l.colour ?? [0, 0, 0] })) });
  return { names, layer: { segmentColors: Object.fromEntries(v.labels.flatMap((l) => (l.colour === undefined ? [] : [[String(l.value), hex(l.colour)]]))) } };
}
