/**
 * The parts of a SpatialData set that are not images: transcripts (tables
 * in Parquet, often in several files), shapes (cells as circles or as
 * outlines) with what the set's tables say of them, and tables of cells.
 * Each is put where its transform says (./spatial_transform.ts), so that
 * they lie on the set's images.
 */
import { type Tree, zarrTree } from "../tree.js";
import { readCells } from "./anndata.js";
import { pointsOf, type RawColumn } from "./columns.js";
import { type PointTable, readParquetColumns } from "./point_files.js";
import { CellStore, pointStore } from "./points.js";
import { place, placementOf } from "./spatial_transform.js";

/** More points than this are more than a browser holds at once. */
const MOST_POINTS = 30e6;

/** Tables one after another as one: a column missing from some has no value there. */
export function concatColumns(parts: { columns: RawColumn[]; rows: number }[]): { columns: RawColumn[]; rows: number } {
  if (parts.length === 1) return parts[0];
  const rows = parts.reduce((n, p) => n + p.rows, 0);
  const names = [...new Set(parts.flatMap((p) => p.columns.map((c) => c.name)))];
  const columns = names.map((name): RawColumn => {
    const text = parts.some((p) => p.columns.find((c) => c.name === name)?.names !== undefined);
    const values = new Float64Array(rows).fill(text ? -1 : NaN);
    const all: string[] = [];
    const codes = new Map<string, number>();
    let at = 0;
    for (const p of parts) {
      const c = p.columns.find((k) => k.name === name);
      if (c !== undefined && !text) values.set(c.values, at);
      else if (c?.names !== undefined) {
        // Each file has its own list of names.
        const to = c.names.map((n) => {
          let code = codes.get(n);
          if (code === undefined) codes.set(n, (code = all.push(n) - 1));
          return code;
        });
        for (let i = 0; i < p.rows; ++i) if (c.values[i] >= 0) values[at + i] = to[c.values[i]];
      }
      at += p.rows;
    }
    return text ? { name, values, names: all } : { name, values };
  });
  return { columns, rows };
}

const spaceless = (table: PointTable): PointTable => ({ ...table, unit: "" });

async function openPoints(files: Map<string, Blob>, tree: Tree): Promise<PointTable> {
  const attributes = (await tree.attributes("")) ?? {};
  const parts = [...files.keys()].filter((f) => /^points\.parquet(\/[^/]+\.parquet)?$/.test(f)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (parts.length === 0) throw new Error("points without a table (points.parquet)");
  const read: Awaited<ReturnType<typeof readParquetColumns>>[] = [];
  let rows = 0;
  for (const p of parts) {
    const part = await readParquetColumns(files.get(p)!, undefined, (n) => {
      if (rows + n > MOST_POINTS) throw new Error(`more than ${MOST_POINTS / 1e6} million points, more than the browser holds at once: make a Zarr Vectors store of them first (zarr-vectors-tools)`);
    });
    rows += part.rows;
    read.push(part);
  }
  const { columns } = concatColumns(read);
  const named = Array.isArray(attributes.axes) ? (attributes.axes as unknown[]).map(String) : ["x", "y", "z"];
  const table = pointsOf(columns, rows, "SpatialData", ["x", "y", "z"].map((a) => (named.includes(a) ? columns.findIndex((c) => c.name === a) : -1)));
  place(table.positions, placementOf(attributes.coordinateTransformations));
  return spaceless(table);
}

interface Shapes {
  /** Each shape's rings (x y after x y, not closed); a circle's is its centre alone. */
  rings: number[][][];
  circles: boolean;
  /** Each shape's name. */
  index: string[];
  columns: RawColumn[];
}

async function readShapes(file: Blob): Promise<Shapes> {
  const { parquetMetadataAsync, parquetRead, parquetSchema } = await import("hyparquet/src/index.js");
  const { compressors } = await import("hyparquet-compressors");
  const buffer = { byteLength: file.size, slice: (start: number, end?: number) => file.slice(start, end).arrayBuffer() };
  const metadata = await parquetMetadataAsync(buffer);
  const rows = Number(metadata.num_rows);
  const names: string[] = parquetSchema(metadata).children.map((c: { element: { name: string } }) => c.element.name);
  // The rows' names: the column pandas says is the index, or the one it makes for an index without a name.
  const pandas = metadata.key_value_metadata?.find((k: { key: string }) => k.key === "pandas")?.value;
  const said = pandas === undefined ? undefined : (JSON.parse(pandas).index_columns as unknown[] | undefined)?.find((c) => typeof c === "string");
  const indexName = (said as string | undefined) ?? names.find((n) => /^__index_level_0__$/.test(n));
  const geometry = new Array<any>(rows);
  const index = Array.from({ length: rows }, (_, i) => String(i));
  await parquetRead({
    file: buffer,
    metadata,
    compressors,
    columns: ["geometry", ...(indexName === undefined ? [] : [indexName])],
    onChunk: ({ columnName, columnData, rowStart }: { columnName: string; columnData: ArrayLike<unknown>; rowStart: number }) => {
      for (let i = 0; i < columnData.length; ++i) {
        if (columnName === "geometry") geometry[rowStart + i] = columnData[i];
        else index[rowStart + i] = String(columnData[i]);
      }
    },
  });
  const open = (ring: number[][]) => (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring);
  const flat = (ring: number[][]) => open(ring).flatMap(([x, y]) => [x, y]);
  let circles = rows > 0;
  const rings = geometry.map((g): number[][] => {
    if (g?.type === "Point") return [[g.coordinates[0], g.coordinates[1]]];
    circles = false;
    if (g?.type === "Polygon") return g.coordinates.map(flat);
    if (g?.type === "MultiPolygon") return g.coordinates.flatMap((p: number[][][]) => p.map(flat));
    throw new Error(`shapes of a kind that is not read (${String(g?.type ?? typeof g)})`);
  });
  const { columns } = await readParquetColumns(file, (n) => n !== "geometry" && n !== indexName);
  return { rings, circles, index, columns };
}

/** What the set's tables say of these shapes: each table's columns, a row to a shape by its name. */
async function toldBy(files: Map<string, Blob>, element: string, index: string[]): Promise<RawColumn[]> {
  const out: RawColumn[] = [];
  const tables = new Set([...files.keys()].map((f) => /^\.\.\/\.\.\/(tables?\/[^/]+)\//.exec(f)?.[1]).filter((t) => t !== undefined));
  for (const t of tables) {
    const under = `../../${t}/`;
    const own = new Map([...files].filter(([f]) => f.startsWith(under)).map(([f, b]) => [f.slice(under.length), b]));
    const cells = await readCells(zarrTree(own));
    const { region } = cells;
    if (region?.instance === undefined || !region.names.includes(element)) continue;
    const textAt = (name: string | undefined) => {
      const c = cells.columns.find((k) => k.name === name);
      return c && ((i: number) => (c.names === undefined ? String(c.values[i]) : c.names[c.values[i]]));
    };
    const [regionOf, instanceOf] = [textAt(region.column), textAt(region.instance)];
    if (instanceOf === undefined) continue;
    const row = new Map<string, number>();
    for (let i = 0; i < cells.rows; ++i) if (regionOf === undefined || regionOf(i) === element) row.set(instanceOf(i), i);
    const rows = index.map((n) => row.get(n) ?? -1);
    for (const c of cells.columns) {
      if (c.name === region.column || c.name === region.instance || c.name === "cell") continue;
      out.push({ ...c, values: Float64Array.from(rows, (r) => (r < 0 ? (c.names === undefined ? NaN : -1) : c.values[r])) });
    }
  }
  return out;
}

/** Outlines as a store: each shape an object, its rings closed lines, its columns on every point of it. */
export function outlineStore(shapes: Pick<Shapes, "rings">, columns: PointTable["columns"], placement: ReturnType<typeof placementOf>, name: string): CellStore {
  const objectRows = shapes.rings.map((rings) => rings.reduce((n, r) => n + r.length / 2, 0));
  const total = objectRows.reduce((a, b) => a + b, 0);
  const positions = new Float64Array(3 * total);
  const links = new Int32Array(2 * total);
  const owner = new Int32Array(total);
  let v = 0;
  shapes.rings.forEach((rings, o) => {
    for (const ring of rings) {
      const [first, n] = [v, ring.length / 2];
      for (let i = 0; i < n; ++i, ++v) {
        positions[3 * v] = ring[2 * i];
        positions[3 * v + 1] = ring[2 * i + 1];
        links[2 * v] = v;
        links[2 * v + 1] = i + 1 < n ? v + 1 : first;
        owner[v] = o;
      }
    }
  });
  place(positions, placement);
  return new CellStore(
    {
      kind: "graph",
      positions,
      objectRows,
      vertexAttributes: columns.filter((c) => c.names === undefined || c.names.length < Math.max(2, shapes.rings.length)).map((c) => ({ ...c, values: Float32Array.from(owner, (o) => c.values[o]) })),
      objectColumns: columns.filter((c) => c.names === undefined),
      textColumns: columns.flatMap((c) => (c.names === undefined ? [] : [{ name: c.name, values: Array.from(c.values, (k) => c.names![k] ?? "") }])),
      links,
    },
    name,
  );
}

async function openShapes(files: Map<string, Blob>, tree: Tree, element: string): Promise<CellStore> {
  const file = files.get("shapes.parquet");
  if (file === undefined) throw new Error("shapes kept in the way of SpatialData before 0.1, which is not read: open the set with today's spatialdata and write it again");
  const placement = placementOf(((await tree.attributes("")) ?? {}).coordinateTransformations);
  const shapes = await readShapes(file);
  const rows = shapes.index.length;
  const count = (d: number) => ({ name: `place ${"xy"[d]}`, values: Float64Array.from(shapes.rings, (r) => r[0]?.[d] ?? 0) });
  const id: RawColumn = { name: "id", values: Float64Array.from(shapes.index, (_n, i) => i), names: shapes.index };
  const table = pointsOf([count(0), count(1), id, ...shapes.columns, ...(await toldBy(files, element, shapes.index))], rows, "SpatialData", [0, 1, -1]);
  if (!shapes.circles) return outlineStore(shapes, table.columns, placement, element);
  place(table.positions, placement);
  return pointStore(spaceless(table), element);
}

async function openCells(files: Map<string, Blob>, tree: Tree): Promise<PointTable> {
  const cells = await readCells(tree);
  if (cells.table === undefined) throw new Error(`the table gives its cells no place${cells.region === undefined ? "" : ` (they are the labels or shapes "${cells.region.names.join('", "')}")`}`);
  // Cells of a set's labels lie where the labels do.
  for (const region of cells.region?.names ?? []) {
    const under = `../../labels/${region}/`;
    const own = new Map([...files].filter(([f]) => f.startsWith(under)).map(([f, b]) => [f.slice(under.length), b]));
    const attributes = own.size === 0 ? undefined : await zarrTree(own).attributes("");
    const multiscales = ((attributes?.ome as any) ?? attributes)?.multiscales;
    if (multiscales === undefined) continue;
    place(cells.table.positions, placementOf(multiscales[0]?.coordinateTransformations));
    break;
  }
  return cells.region === undefined ? cells.table : spaceless(cells.table);
}

/** A part of a set (or an AnnData store in Zarr), from the files in its folder and the ones it needs beside it. */
export async function openSpatial(what: string, element: string, related: Record<string, Blob>): Promise<CellStore> {
  const files = new Map(Object.entries(related));
  const tree = zarrTree(files);
  if (what === "points") return pointStore(await openPoints(files, tree), element);
  if (what === "shapes") return openShapes(files, tree, element);
  return pointStore(await openCells(files, tree), element);
}
