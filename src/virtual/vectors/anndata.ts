/**
 * AnnData (`.h5ad`, or the same tree in Zarr), the table of cells that
 * scanpy, squidpy and SpatialData write: each cell's place, its columns
 * (cell type, sample, counts) and its place in maps such as UMAP, as a
 * table of points.  The genes' values (`X`) are not read here.
 */
import type { Values } from "../hdf5.js";
import type { Tree, TreeArray } from "../tree.js";
import { axesOf, NameColumn, pointsOf, type RawColumn } from "./columns.js";
import type { PointTable } from "./point_files.js";

/** Numbers of any width as they are kept for a column. */
const toNumbers = (values: Values): Float64Array => (values instanceof Float64Array ? values : Float64Array.from(values as ArrayLike<number | bigint>, Number));

/** A column from an array of numbers or text; `none`: the rows without a value. */
function columnOf(name: string, values: Values, none?: ArrayLike<number>): RawColumn {
  if (Array.isArray(values)) {
    const names = new NameColumn(name, values.length);
    values.forEach((v, i) => none?.[i] || names.set(i, v));
    return names.done();
  }
  const out = toNumbers(values).slice();
  if (none !== undefined) for (let i = 0; i < out.length; ++i) if (none[i]) out[i] = NaN;
  return { name, values: out };
}

/** Text, however it is kept: an array, or an array and which of its values are not there. */
async function textsOf(tree: Tree, path: string): Promise<string[] | undefined> {
  const own = (await tree.read(path)) ?? (await tree.read(`${path}/values`));
  if (own === undefined) return undefined;
  return Array.isArray(own.values) ? own.values : Array.from(own.values as ArrayLike<number | bigint>, String);
}

/** One column of a data frame; undefined where it is of a kind not read. */
async function readColumn(tree: Tree, frame: string, name: string): Promise<RawColumn | undefined> {
  const path = `${frame}/${name}`;
  const attributes = await tree.attributes(path);
  if (attributes === undefined) return undefined;
  const array = await tree.read(path);
  if (array === undefined) {
    // Categories, and each row's index into them (-1: none).
    const codes = await tree.read(`${path}/codes`);
    if (codes !== undefined) {
      const names = await textsOf(tree, `${path}/categories`);
      return names && { name, values: toNumbers(codes.values).slice(), names };
    }
    // Values that may be missing, and which are.
    const [values, mask] = [await tree.read(`${path}/values`), await tree.read(`${path}/mask`)];
    return values && columnOf(name, values.values, mask?.values as ArrayLike<number> | undefined);
  }
  if (array.shape.length !== 1) return undefined;
  // Before AnnData 0.8, categories were kept apart from their column.
  const categories = await textsOf(tree, `${frame}/__categories/${name}`);
  if (categories !== undefined) return { name, values: toNumbers(array.values).slice(), names: categories };
  return columnOf(name, array.values);
}

/** A data frame's rows' names and its columns, in the order it gives. */
async function readFrame(tree: Tree, path: string): Promise<{ index: string[] | undefined; columns: RawColumn[]; rows: number }> {
  const attributes = await tree.attributes(path);
  if (attributes === undefined) throw new Error(`an AnnData file without ${path}`);
  const whole = await tree.read(path);
  if (whole?.fields !== undefined) {
    // Before AnnData 0.7 a data frame was one array of rows.
    const [rows] = whole.shape;
    const fields = [...whole.fields].filter(([, v]) => v.length === rows);
    const index = fields.find(([n, v]) => (n === "index" || n === "_index") && Array.isArray(v));
    return { index: index?.[1] as string[] | undefined, rows, columns: fields.filter((f) => f !== index).map(([n, v]) => columnOf(n, v)) };
  }
  const indexName = typeof attributes._index === "string" ? attributes._index : "_index";
  const index = await textsOf(tree, `${path}/${indexName}`);
  const there = (await tree.children(path)) ?? [];
  const ordered = Array.isArray(attributes["column-order"]) ? (attributes["column-order"] as unknown[]).map(String) : [];
  const names = [...new Set([...ordered, ...there])].filter((n) => n !== indexName && n !== "__categories" && there.includes(n));
  const columns = (await Promise.all(names.map((n) => readColumn(tree, path, n).catch(() => undefined)))).filter((c) => c !== undefined);
  const rows = index?.length ?? columns[0]?.values.length ?? 0;
  return { index, rows, columns: columns.filter((c) => c.values.length === rows) };
}

/** A place for each cell, from a two- or three-column array, or a data frame of x and y. */
async function readPlaces(tree: Tree, path: string, rows: number): Promise<RawColumn[] | undefined> {
  const array = await tree.read(path).catch(() => undefined);
  if (array !== undefined) return splitPlaces(array, rows);
  if ((await tree.attributes(path))?.["encoding-type"] !== "dataframe") return undefined;
  const { columns } = await readFrame(tree, path);
  const numbers = columns.filter((c) => c.names === undefined && c.values.length === rows);
  const named = axesOf(numbers.map((c) => c.name));
  const picked = named[0] >= 0 && named[1] >= 0 ? named.filter((a) => a >= 0).map((a) => numbers[a]) : numbers.slice(0, 3);
  return picked.length < 2 ? undefined : picked;
}

function splitPlaces(array: TreeArray, rows: number): RawColumn[] | undefined {
  const [n, k] = array.shape;
  if (array.shape.length !== 2 || n !== rows || (k !== 2 && k !== 3) || Array.isArray(array.values)) return undefined;
  const all = toNumbers(array.values);
  return Array.from({ length: k }, (_, d) => ({ name: "xyz"[d], values: Float64Array.from({ length: n }, (_v, i) => all[i * k + d]) }));
}

export interface Cells {
  /** The cells with a place; undefined when the table gives none. */
  table?: PointTable;
  /** Every cell's columns, its name first. */
  columns: RawColumn[];
  rows: number;
  /** Where the places are from: "obsm/spatial", "obsm/X_umap", "obs". */
  places?: string;
  /** In a SpatialData set: which shapes the cells are, by region, and the column that names each one. */
  region?: { names: string[]; column?: string; instance?: string };
}

/** The keys of cells' places in tissue, the likeliest first; then of maps drawn from their genes. */
const TISSUE = [/^spatial$/i, /^x_spatial$/i, /spatial/i, /centroid|coord/i];
const MAPS = [/^x_umap$/i, /umap/i, /tsne/i, /^x_pca/i];

/** The cells of an AnnData tree; `under`: where it is in a larger store. */
export async function readCells(tree: Tree, under = ""): Promise<Cells> {
  const at = (path: string) => (under === "" ? path : `${under}/${path}`);
  if ((await tree.attributes(at("obs"))) === undefined) throw new Error("not an AnnData file: it has no table of cells (obs)");
  const { index, rows, columns } = await readFrame(tree, at("obs"));
  if (rows === 0) throw new Error("an AnnData file without cells");
  const all: RawColumn[] = [];
  if (index !== undefined) all.push(columnOf(columns.some((c) => c.name === "cell") ? "cell_name" : "cell", index));
  all.push(...columns);

  // scanpy keeps the colours it drew each type in.
  for (const c of all) {
    if (c.names === undefined) continue;
    const colours = (await textsOf(tree, at(`uns/${c.name}_colors`)).catch(() => undefined))?.map((t) => /^#([0-9a-f]{6})/i.exec(t)?.[1]);
    if (colours !== undefined && colours.length >= c.names.length && colours.every((t) => t !== undefined)) c.colours = colours.map((t) => parseInt(t!, 16));
  }

  const keys = (await tree.children(at("obsm"))) ?? [];
  let table = undefined as PointTable | undefined;
  let places = undefined as string | undefined;
  const put = (xyz: RawColumn[], from: string) => {
    // The places first, under names no column has.
    const own = xyz.map((c, d) => ({ ...c, name: `place ${"xyz"[d]}` }));
    if (own.some((c) => c.values.some((v) => !Number.isFinite(v)))) return;
    // AnnData says nothing of units (pixels, µm, or neither), and a guess would be taken for a fact.
    table = { ...pointsOf([...own, ...all], rows, "AnnData", [0, 1, own.length > 2 ? 2 : -1]), unit: "" };
    places = from;
  };
  const search = async (patterns: RegExp[]) => {
    for (const pattern of patterns) {
      for (const key of keys.filter((k) => pattern.test(k))) {
        const xyz = await readPlaces(tree, at(`obsm/${key}`), rows);
        if (xyz !== undefined) put(xyz, `obsm/${key}`);
        if (table !== undefined) return;
      }
    }
  };
  // The maps' places are columns too, to plot one against the other.
  for (const key of keys.filter((k) => /umap|tsne/i.test(k)).slice(0, 4)) {
    const xyz = await readPlaces(tree, at(`obsm/${key}`), rows);
    xyz?.forEach((c, d) => all.push({ name: `${key.replace(/^X_/, "")} ${d + 1}`, values: c.values }));
  }
  // Sections stacked in depth (squidpy's `spatial3d`) before the same ones lying on each other.
  for (const key of keys.filter((k) => /spatial.*3d|3d.*spatial/i.test(k))) {
    const xyz = table === undefined ? await readPlaces(tree, at(`obsm/${key}`), rows) : undefined;
    if (xyz?.length === 3) put(xyz, `obsm/${key}`);
  }
  if (table === undefined) await search(TISSUE);
  if (table === undefined) {
    const axes = axesOf(columns.map((c) => c.name));
    if (axes[0] >= 0 && axes[1] >= 0 && axes.every((a) => a < 0 || columns[a].names === undefined)) {
      put(axes.filter((a) => a >= 0).map((a) => columns[a]), "obs");
      const { unit } = pointsOf(columns, rows, "AnnData", axes);
      if (table !== undefined && unit !== undefined) (table as PointTable).unit = unit;
    }
  }
  const attributes = at("uns/spatialdata_attrs");
  let region: Cells["region"];
  if ((await tree.attributes(attributes)) !== undefined) {
    const [names, column, instance] = await Promise.all(["region", "region_key", "instance_key"].map((k) => textsOf(tree, `${attributes}/${k}`).catch(() => undefined)));
    region = { names: names ?? [], column: column?.[0], instance: instance?.[0] };
  }
  // A map only where the cells have no place in tissue, here or in the shapes they are.
  if (table === undefined && region === undefined) await search(MAPS);
  return { table, columns: all, rows, places, region };
}
