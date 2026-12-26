/**
 * Points and skeletons from text files: SWC neuron morphologies (`n type x
 * y z radius parent` per line) and delimited point tables (.csv, .tsv, .xyz:
 * x, y, z columns by name or the first three, other numeric columns kept as
 * per-point values, text columns a name per point).  As zarr-vectors-tools
 * reads them, except that a table's x, y and z are found by name.
 */
import { axesOf, NameColumn, pointsOf, type RawColumn, readDelimited } from "./columns.js";
import { fileShort, type Problem } from "../../sdk/data_problems.js";

export interface SwcNode {
  id: number;
  type: number;
  position: [number, number, number];
  radius: number;
  /** The parent's id, -1 for a root. */
  parent: number;
}

export function parseSwc(text: string): SwcNode[] {
  const nodes: SwcNode[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const p = line.split(/\s+/).map(Number);
    // zarr-vectors-tools skips short lines too.
    if (p.length < 7) continue;
    if (p.slice(0, 7).some((v) => !Number.isFinite(v))) throw new Error(`not an SWC line: ${line}`);
    nodes.push({ id: p[0], type: p[1], position: [p[2], p[3], p[4]], radius: p[5], parent: p[6] });
  }
  if (nodes.length === 0) throw new Error("an SWC file without nodes");
  const ids = new Set<number>();
  for (const n of nodes) {
    if (ids.has(n.id)) throw new Error(`node ${n.id} appears twice`);
    ids.add(n.id);
  }
  // A parent not in the file makes a root, as in zarr-vectors-tools.
  for (const n of nodes) if (!ids.has(n.parent)) n.parent = -1;
  return nodes;
}

/**
 * Several SWC files as one (a folder's `@all.swc`): each file's text after a
 * `# @file <name>` line.  Each file's ids are its own, so they are numbered
 * apart; a file that does not parse is left out and named in `skipped`.
 */
export function parseSwcCollection(text: string): { nodes: SwcNode[]; files: string[]; fileOf: Int32Array; skipped: string[] } {
  const parts = text.split(/^# @file (.*)$/m);
  const nodes: SwcNode[] = [];
  const files: string[] = [];
  const skipped: string[] = [];
  const owner: number[] = [];
  let base = 0;
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i].trim();
    let mine: SwcNode[];
    try {
      mine = parseSwc(parts[i + 1]);
    } catch {
      skipped.push(name);
      continue;
    }
    const renumber = new Map(mine.map((n, k) => [n.id, base + k + 1]));
    for (const n of mine) {
      nodes.push({ ...n, id: renumber.get(n.id)!, parent: n.parent === -1 ? -1 : renumber.get(n.parent)! });
      owner.push(files.length);
    }
    files.push(name);
    base += mine.length;
  }
  if (nodes.length === 0) throw new Error("no SWC file in the folder could be read");
  return { nodes, files, fileOf: Int32Array.from(owner), skipped };
}

export interface PointTable {
  /** x y z per point. */
  positions: Float64Array;
  /**
   * The other columns, one value per point: a number (NaN where the table
   * has none), or, with `names`, the index of the point's name (-1: none);
   * `colours`, a colour the table gives each name (0xRRGGBB).
   */
  columns: { name: string; values: Float32Array; names?: string[]; colours?: number[] }[];
  /** What was found wrong with the file. */
  problem?: Problem;
  /** The positions' unit, when the x, y, z columns' names say it (x_um, x_mm, x_nm); "": known to have none. */
  unit?: string;
}

/**
 * A Parquet table of points (spatial transcriptomics, cell tables, any
 * table with x, y and z columns), read column by column (hyparquet, with
 * the usual compressions).
 */
export async function parsePointParquet(file: Blob): Promise<PointTable> {
  const { columns, rows } = await readParquetColumns(file);
  return pointsOf(columns, rows, "Parquet");
}

/** A Parquet table's columns of numbers and text; any other kind (lists, bytes) is left out. */
export async function readParquetColumns(file: Blob, only?: (name: string) => boolean, counted?: (rows: number) => void): Promise<{ columns: RawColumn[]; rows: number }> {
  const { parquetMetadataAsync, parquetRead, parquetSchema } = await import("hyparquet/src/index.js");
  const { compressors } = await import("hyparquet-compressors");
  const buffer = { byteLength: file.size, slice: (start: number, end?: number) => file.slice(start, end).arrayBuffer() };
  const metadata = await parquetMetadataAsync(buffer);
  const names: string[] = parquetSchema(metadata)
    .children.map((c: { element: { name: string } }) => c.element.name)
    // The index pandas writes when it has no name is a count of the rows, not a column of theirs.
    .filter((n: string) => !/^__index_level_\d+__$/.test(n) && (only === undefined || only(n)));
  const rows = Number(metadata.num_rows);
  counted?.(rows);
  const found = new Map<string, Float64Array | NameColumn>();
  await parquetRead({
    file: buffer,
    metadata,
    compressors,
    columns: names,
    onChunk: ({ columnName, columnData, rowStart }: { columnName: string; columnData: ArrayLike<unknown>; rowStart: number }) => {
      let column = found.get(columnName);
      for (let i = 0; i < columnData.length; ++i) {
        const v = columnData[i];
        if (v === null || v === undefined) continue;
        if (typeof v === "string") {
          if (column === undefined) found.set(columnName, (column = new NameColumn(columnName, rows)));
          if (column instanceof NameColumn) column.set(rowStart + i, v);
        } else {
          const n = typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : typeof v === "boolean" ? Number(v) : undefined;
          if (n === undefined) continue;
          if (column === undefined) found.set(columnName, (column = new Float64Array(rows).fill(Number.NaN)));
          if (!(column instanceof NameColumn)) column[rowStart + i] = n;
        }
      }
    },
  });
  const columns = names.flatMap((name): RawColumn[] => {
    const c = found.get(name);
    return c === undefined ? [] : [c instanceof NameColumn ? c.done() : { name, values: c }];
  });
  return { columns, rows };
}

/** A delimited table of points: comma, tab, semicolon or space separated, with or without a header row. */
export function parsePointTable(text: string): PointTable {
  const { columns, rows, titled } = readDelimited(text);
  let axes = titled ? axesOf(columns.map((c) => c.name)) : [0, 1, 2];
  if (axes[0] === -1 || axes[1] === -1) axes = [0, 1, 2];
  // Named x and y without a z: flat.  Neither: the first three columns are the place.
  if (axes.some((a) => a >= columns.length)) throw new Error("a point table needs three columns (x, y, z), or two named x and y");
  return pointsOf(columns, rows, "delimited", axes);
}

/**
 * An ASPRS LAS point cloud (versions 1.0 to 1.4, point formats 0 to 10):
 * the points' scaled and offset coordinates, with intensity and
 * classification as columns.  LAZ (compressed LAS) is decompressed to
 * LAS first (laz.ts).
 */
export function parseLas(bytes: Uint8Array): PointTable {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.slice(0, 4)) !== "LASF") throw new Error("not a LAS file (no LASF mark)");
  const headerSize = view.getUint16(94, true);
  const offset = view.getUint32(96, true);
  const rawFormat = view.getUint8(104);
  if (rawFormat & 0xc0) throw new Error("this LAS file is compressed (LAZ); name it .laz to have it decompressed");
  const format = rawFormat & 0x3f;
  const length = view.getUint16(105, true);
  let count = view.getUint32(107, true);
  // LAS 1.4 keeps a 64-bit count, and leaves the old one 0 when it does not fit.
  if (headerSize >= 375) count = Number(view.getBigUint64(247, true)) || count;
  const said = count;
  count = Math.min(count, Math.max(0, Math.floor((bytes.byteLength - offset) / length)));
  const scale = [0, 1, 2].map((k) => view.getFloat64(131 + 8 * k, true));
  const shift = [0, 1, 2].map((k) => view.getFloat64(155 + 8 * k, true));
  const positions = new Float64Array(3 * count);
  const intensity = new Float32Array(count);
  const classification = new Float32Array(count);
  // Formats 6 to 10 keep the classification in its own byte; 0 to 5 in the low five bits of byte 15.
  const modern = format >= 6;
  for (let i = 0, at = offset; i < count; ++i, at += length) {
    for (let k = 0; k < 3; ++k) positions[3 * i + k] = view.getInt32(at + 4 * k, true) * scale[k] + shift[k];
    intensity[i] = view.getUint16(at + 12, true);
    classification[i] = modern ? view.getUint8(at + 16) : view.getUint8(at + 15) & 0x1f;
  }
  return {
    positions,
    columns: [
      { name: "intensity", values: intensity },
      { name: "classification", values: classification },
    ],
    ...(count < said ? { problem: fileShort(count, said, "point") } : {}),
  };
}
