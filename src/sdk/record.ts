/**
 * Where a saved result came from, saved with it: the app's version, when,
 * the tool and its settings, and each image it was made from.  For plugins
 * (and the shell):
 *
 *     import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
 *     downloadBlob(table, "measurements.csv");
 *     void saveRecord(ctx, makeRecord(ctx, { tool: "Annotations: measurements", images: [{ layer: "brain" }] }), "measurements.csv");
 *
 * How it is kept, by what breaks least:
 *
 * - beside a file, as `<name>.record.json` (`saveRecord`): tables,
 *   tractograms, meshes, transforms, NIfTI, MGH and movies.  Not as lines
 *   starting with # in a CSV: pandas, R's read.csv, spreadsheets and
 *   Annotations' own CSV reader take those for the table.  A NIfTI also
 *   says the version and the tool in its description (`makerText`), all its
 *   80 characters have room for.  Settings › Storage turns these files off
 *   (src/core/record_files.ts); the two below are kept either way;
 * - in an OME-Zarr, among its attributes, as `ngplatform.record`
 *   (`recordAttributes`), which readers pass over;
 * - in a PNG, as text (`pngWithRecord`), which viewers show or pass over.
 *
 * No address in it has a sign-in, a token or a signed query, nor does any
 * setting (src/core/clean_address.ts).
 */
import { cleanAddress, cleanValue } from "../core/clean_address.js";
import { recordFiles } from "../core/record_files.js";
import { crc32 } from "../core/zip.js";
import { buildInfo } from "../platform/build_info.js";
import { type Choices, choicesOf } from "./choices.js";
import { problemsOf, told } from "./data_problems.js";
import { downloadBlob } from "./dom.js";
import { gcsReadable, layerSourceUrl } from "./sources.js";
import type { PlatformContext, ViewerApi, WorkspaceApi } from "./types.js";

/** Where a record looks its images up: a plugin's `ctx`, or as much of the same (src/ui/save_record.ts). */
export interface RecordContext {
  viewer: Pick<ViewerApi, "layerSpec" | "layerBounds" | "renderedLevel">;
  workspace: { local: Pick<WorkspaceApi["local"], "locate">; computed: Pick<WorkspaceApi["computed"], "pipelineOf"> };
}

/** An image a result was made from. */
export interface ImageUse {
  /** The layer that shows it: its address and voxel size are looked up. */
  layer?: string;
  /** Its name, when not the layer's. */
  name?: string;
  /** Its address, for an image no layer shows. */
  source?: string;
  /** The level of its pyramid that was read (0: the finest). */
  level?: number;
  /** That level's voxel size, mm (one number, or one an axis); looked up when not given. */
  voxelSize?: number | number[];
  /** A picture of the views: the level is the one drawn now. */
  drawn?: boolean;
}

/** An image's voxel size along its own axes, mm, from its voxel-to-RAS matrix (row by row). */
export const voxelSizeOf = (m: ArrayLike<number>): number[] => [0, 1, 2].map((k) => Number(Math.hypot(m[k], m[4 + k], m[8 + k]).toPrecision(6)));

/** Uses without repeats, for a table whose rows were read one by one. */
export const uniqueUses = (uses: ImageUse[]): ImageUse[] => [...new Map(uses.map((u) => [JSON.stringify(u), u])).values()];

/** What a result was made with. */
export interface Made {
  /** The tool, as its panel names it ("Annotations: label statistics"). */
  tool: string;
  settings?: Record<string, unknown>;
  images?: ImageUse[];
}

/** What a store's own metadata says of where it is from; each only when it is there. */
export interface Citation {
  doi?: string;
  licence?: string;
  citation?: string;
  description?: string;
}

/** An image, as a record has it. */
export interface ImageRecord extends Citation {
  name?: string;
  address?: string;
  level?: number;
  voxel_size_mm?: number | number[];
  /** The steps (filters, a warp) its voxels were computed through from the image at `address`. */
  computed?: unknown;
  /** What was wrong with its files as it was read, and what was done about it. */
  problems?: string[];
  /** How it was read where someone chose that. */
  read_as?: Choices;
}

export interface ResultRecord {
  /** The file it was saved with. */
  result?: string;
  ngplatform: { version: string; commit: string; built: string };
  /** When, UTC, ISO 8601. */
  made: string;
  tool: string;
  settings?: Record<string, unknown>;
  images?: ImageRecord[];
}

/** An address without what opens it (a sign-in, a token, a signed query), for one written elsewhere in a result. */
export { cleanAddress };

/** What `read` gives, or undefined when it fails: a record is made with what there is. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// ------------------------------------------------- the store's metadata

/**
 * Where a page reads the metadata of a Zarr store a layer's source names
 * (a function of the file: `zarr.json`); undefined for other formats, and
 * for the sign-ins only Neuroglancer can use (middleauth, ngauth).  `base`:
 * the app's address, whose own paths read with the Google and AWS sign-ins.
 */
export function attributesOf(source: string, base = attempt(() => new URL(".", location.href).href) ?? "/"): ((file: string) => string) | undefined {
  const scheme = /^(zarr[23]?|ome-zarr):\/\/(?=[a-z][a-z0-9+.-]*:\/\/)/i.exec(source);
  const bar = source.indexOf("|");
  if (scheme === null && bar !== -1 && !/\|(?:zarr[23]?|zarr-vectors):/i.test(source)) return undefined;
  const address = source.slice(scheme?.[0].length ?? 0, bar === -1 ? undefined : bar);
  const url = address
    .replace(/^gs:\/\/([^/]+)\/?/, "https://storage.googleapis.com/$1/")
    .replace(/^s3:\/\/([^/]+)\/?/, "https://$1.s3.amazonaws.com/")
    .replace(/^gs\+google:\/\//, `${base}gcs-google/`)
    .replace(/^s3\+aws:\/\//, `${base}s3-aws/`);
  if (!/^https?:\/\//.test(url)) return undefined;
  // A signed address signs its query: each file is read with it.
  const [, path, query] = /^([^?#]*)(\?[^#]*)?/.exec(url)!;
  return (file) => gcsReadable(`${path.replace(/\/$/, "")}/${file}`) + (query ?? "");
}

/**
 * The DOI, licence, citation and description in a store's attributes: the
 * fields of those names (and the image's OME `metadata.description`, which
 * the 3-D view shows), as they are written.  Nothing is worked out from
 * other text.
 */
export function citationOf(attributes: unknown): Citation {
  const object = (v: unknown) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
  const root = object(attributes);
  const ome = object(root.ome ?? root);
  const image = object(attempt(() => (ome.multiscales as unknown[])[0]));
  const places = [root, ome, image, object(image.metadata)];
  const first = (...names: string[]) => places.flatMap((p) => names.map((n) => p[n])).find((v): v is string => typeof v === "string" && v.trim() !== "");
  const found: Citation = { doi: first("doi", "DOI"), licence: first("license", "licence"), citation: first("citation"), description: first("description") };
  return Object.fromEntries(Object.entries(found).filter(([, v]) => v !== undefined));
}

/** How long a store may take to answer: a record is not worth a longer wait. */
const PATIENCE_MS = 3000;

/** Each store's citation, read once a visit. */
const citations = new Map<string, Promise<Citation>>();

function readCitation(source: string): Promise<Citation> {
  const at = attributesOf(source);
  if (at === undefined) return Promise.resolve({});
  const key = at("");
  let read = citations.get(key);
  if (read === undefined) {
    read = (async () => {
      const signal = AbortSignal.timeout(PATIENCE_MS);
      const json = async (file: string) => {
        const response = await fetch(at(file), { signal });
        return response.ok ? ((await response.json()) as Record<string, unknown>) : undefined;
      };
      return citationOf((await json("zarr.json"))?.attributes ?? (await json(".zattrs")));
    })();
    // Asked again next time.
    read = read.catch(() => (citations.delete(key), {}));
    citations.set(key, read);
  }
  return read;
}

// ---------------------------------------------------------------- making

/** A length in metres as millimetres, without the noise of the conversion. */
const mm = (metres: number) => Number((metres * 1000).toPrecision(6));

/** The level and voxel size of an image, as the tool or else its layer says. */
function resolution(ctx: RecordContext, use: ImageUse): Pick<ImageRecord, "level" | "voxel_size_mm"> {
  let level = use.level;
  if (use.voxelSize !== undefined) return { level, voxel_size_mm: use.voxelSize };
  const bounds = use.layer === undefined ? undefined : attempt(() => ctx.viewer.layerBounds?.(use.layer!));
  // In metres, along the dimensions that are lengths and the image has.
  const finest = bounds?.voxelSize.filter((v, i) => bounds.units[i] === "m" && Number.isFinite(v)) ?? [];
  if (finest.length === 0) return { level };
  const drawn = use.drawn ? attempt(() => ctx.viewer.renderedLevel?.(use.layer!)) : undefined;
  // Not drawn in a section (the 3-D view alone, say): which level was seen is not known.
  if (use.drawn && drawn?.drawn === undefined) return {};
  if (use.drawn) level = drawn!.drawn;
  const size = level === undefined || level === 0 ? undefined : (drawn?.levels[level] ?? bounds!.levels[level]?.voxelSize);
  if (size !== undefined) return { level, voxel_size_mm: mm(size) };
  return level === undefined || level === 0 ? { level, voxel_size_mm: finest.map(mm) } : { level };
}

/** What was put right in an image, or could not be read of it, and how someone chose to have it read. */
function asRead(source: string): Pick<ImageRecord, "problems" | "read_as"> {
  // (Not what to do about it: that was for whoever looked at the image.)
  const problems = problemsOf(source).map(told).filter((t) => t.level !== "note").map(({ what, done }) => (done === undefined ? what : `${what} ${done}`));
  const choices = choicesOf(source);
  return { ...(problems.length === 0 ? {} : { problems }), ...(choices === undefined ? {} : { read_as: choices }) };
}

/** Where an image is: its address, cleaned; for a file on this computer, its name (its address opens in this tab only). */
function whereIs(ctx: RecordContext, source: string): string {
  if (attempt(() => ctx.workspace.local.locate(source)) !== undefined) {
    const path = /\/local\/[^/]+\/([^|]*)/.exec(source)?.[1].replace(/\/$/, "");
    if (path) return `${attempt(() => decodeURIComponent(path)) ?? path} (a file on this computer)`;
  }
  return cleanAddress(source);
}

function imageOf(ctx: RecordContext, use: ImageUse): Promise<ImageRecord> {
  // Read now: the scene may change while the store answers.
  const source = use.source ?? (use.layer === undefined ? undefined : attempt(() => layerSourceUrl(ctx.viewer.layerSpec(use.layer!))));
  const name = use.name ?? use.layer;
  const read = { ...resolution(ctx, use), ...(source === undefined ? {} : attempt(() => asRead(source))) };
  return (async () => {
    if (source === undefined) return { name, ...read };
    const pipeline = await attempt(() => ctx.workspace.computed.pipelineOf(source))?.catch(() => undefined);
    const from = pipeline?.source ?? source;
    const { ops, warp, select } = pipeline ?? {};
    return {
      name,
      address: whereIs(ctx, from),
      ...read,
      ...(pipeline === undefined ? {} : { computed: cleanValue({ ops, warp, select }), ...attempt(() => asRead(from)) }),
      ...(await readCitation(from)),
    };
  })();
}

/** The record of a result made now, of the scene as it is now; never fails (what cannot be read is left out). */
export async function makeRecord(ctx: RecordContext, made: Made, now = new Date()): Promise<ResultRecord> {
  const { version, commit, date } = buildInfo();
  const settings = made.settings && (cleanValue(made.settings) as Record<string, unknown>);
  const images = made.images && (await Promise.all(made.images.map((use) => imageOf(ctx, use))));
  const record: ResultRecord = {
    ngplatform: { version, commit, built: date },
    made: now.toISOString().replace(/\.\d+Z$/, "Z"),
    tool: made.tool,
    settings,
    images,
  };
  // As it is written: what is not known is absent.
  return JSON.parse(JSON.stringify(record)) as ResultRecord;
}

// --------------------------------------------------------------- keeping

export const recordText = (record: ResultRecord): string => `${JSON.stringify(record, null, 2)}\n`;

/** The name of the record beside a file: `brain.nii.gz` → `brain.record.json`. */
export function recordName(file: string): string {
  const name = file.split("/").pop()!;
  return `${name.replace(/(?:\.ome\.zarr|\.nii)?\.[^.\s]+$/i, "").replace(/\.ome$/i, "") || name}.record.json`;
}

/**
 * Saves a record as a file beside the result `file`, which is saved first.
 * It goes to the browser's downloads: a page may not write beside a file
 * chosen in the save dialog.  Not saved when these files are turned off.
 * Never fails: the result is what matters.
 */
export async function saveRecord(ctx: { log?: Pick<PlatformContext["log"], "info"> }, record: ResultRecord | Promise<ResultRecord>, file: string): Promise<void> {
  if (!recordFiles()) return;
  try {
    const name = recordName(file);
    downloadBlob(new Blob([recordText({ result: file, ...(await record) })], { type: "application/json" }), name);
    ctx.log?.info(`Saved ${name}: the images, settings and version ${file} was made with.`);
  } catch (e) {
    ctx.log?.info(`No record was saved with ${file}: ${(e as Error).message}`);
  }
}

/** A record whose first image was read at this level: known only once a worker has chosen it. */
export const atLevel = (record: ResultRecord, level: number, voxelSize: number): ResultRecord => ({
  ...record,
  images: record.images?.map((image, i) => (i === 0 ? { ...image, level, voxel_size_mm: voxelSize } : image)),
});

/** The record among a Zarr group's attributes (beside `ome`), with anything else kept under `ngplatform` there. */
export const recordAttributes = (record: ResultRecord, others: object = {}): { ngplatform: object } => ({ ngplatform: { ...others, record } });

/** The version and the tool, for a NIfTI's description (79 characters and the end). */
export const makerText = (tool: string): string => `ngplatform ${buildInfo().version}: ${tool}`.slice(0, 79);

/** A PNG with the record in it: the app as its Software, the record as its Comment.  Anything else as it is. */
export async function pngWithRecord(png: Blob, record: ResultRecord): Promise<Blob> {
  // The signature and the header (IHDR), which must stay first.
  const HEAD = 33;
  const head = new Uint8Array(await png.slice(0, HEAD).arrayBuffer());
  if (head.length < HEAD || new TextDecoder("latin1").decode(head.subarray(1, 4)) !== "PNG") return png;
  const text = (keyword: string, value: string): Uint8Array => {
    // iTXt: UTF-8, not compressed, no language given.
    const body = new TextEncoder().encode(`iTXt${keyword}\0\0\0\0\0${value}`);
    const out = new Uint8Array(body.length + 8);
    const view = new DataView(out.buffer);
    view.setUint32(0, body.length - 4);
    out.set(body, 4);
    view.setUint32(4 + body.length, crc32(body));
    return out;
  };
  const { version, commit } = record.ngplatform;
  return new Blob([head, text("Software", `ngplatform ${version} (${commit})`), text("Comment", recordText(record)), png.slice(HEAD)] as BlobPart[], { type: png.type });
}
