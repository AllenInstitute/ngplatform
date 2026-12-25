/**
 * A network from tables: which columns hold a link's ends and a point's
 * name, the pairs of point numbers, and what can be counted from the links.
 * Pure.
 */
import { cellText, type NumberColumn, ObjectTable, type TableColumn, tableOf, textColumn } from "@ngplatform/sdk/table";

export interface NetworkData {
  name: string;
  /** A row a point: the file's columns, and its links counted. */
  points: ObjectTable;
  /** The column with each point's name. */
  nameKey: string;
  /** Pairs of rows of `points`. */
  links: Uint32Array;
  /** A row a link, in the order of `links`. */
  linkTable: ObjectTable;
  /** Links left out because an end is not in the table of points, or is empty. */
  dropped: number;
}

/** Which columns are what, by their keys. */
export interface Columns {
  source: string;
  target: string;
  /** Of the table of points. */
  id?: string;
}

const named = (table: ObjectTable, names: string[]) => {
  const plain = table.columns.map((c) => c.title.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  for (const n of names) {
    const i = plain.indexOf(n);
    if (i >= 0) return table.columns[i].key;
  }
  return undefined;
};

export const SOURCES = ["source", "src", "from", "source_id", "from_id", "u", "node1", "node_1", "start", "pre", "pre_id", "pre_pt_root_id", "bodyid_pre"];
export const TARGETS = ["target", "dst", "to", "target_id", "to_id", "v", "node2", "node_2", "end", "post", "post_id", "post_pt_root_id", "bodyid_post"];
export const NAMES = ["id", "node_id", "node", "name", "label", "vertex", "vertex_id", "key", "root_id", "bodyid"];

/** The columns a table of links most likely means: by name, else its first two. */
export function guessLinks(table: ObjectTable): { source: string; target: string } | undefined {
  if (table.columns.length < 2) return undefined;
  const source = named(table, SOURCES);
  const target = named(table, TARGETS);
  return source !== undefined && target !== undefined ? { source, target } : { source: table.columns[0].key, target: table.columns[1].key };
}

/** Whether a table says by its columns' names that it is one of links. */
export const isLinks = (table: ObjectTable) => named(table, SOURCES) !== undefined && named(table, TARGETS) !== undefined;

export const guessId = (table: ObjectTable) => named(table, NAMES) ?? table.columns[0]?.key;

const keep = (c: TableColumn, rows: Uint32Array): TableColumn => {
  if (c.kind === "text") return { ...c, codes: Int32Array.from(rows, (r) => c.codes[r]) };
  if (c.kind === "id") return { ...c, values: BigUint64Array.from({ length: rows.length }, (_, i) => c.values[rows[i]]) };
  return { ...c, values: Float64Array.from(rows, (r) => c.values[r]) };
};

/** The table with these rows only. */
export function rowsOf(table: ObjectTable, rows: Uint32Array): ObjectTable {
  return new ObjectTable(table.name, rows.length, table.columns.map((c) => keep(c, rows)), table.idKey, table.place);
}

/** Each row's text, one string a name however many rows have it. */
function texts(c: TableColumn): (row: number) => string {
  return c.kind === "text" ? (row) => (c.codes[row] < 0 ? "" : c.names[c.codes[row]]) : (row) => cellText(c, row);
}

/** A network from its links, with a table of points or without one (its points are then the names the links use). */
export function network(name: string, links: ObjectTable, columns: Columns, points?: ObjectTable): NetworkData {
  const [a, b] = [links.column(columns.source), links.column(columns.target)];
  if (a === undefined || b === undefined) throw new Error("the links need a column for each of their ends");
  const row = new Map<string, number>();
  const names: string[] = [];
  let nameKey = "name";
  if (points !== undefined) {
    const id = points.column(columns.id ?? guessId(points));
    if (id === undefined) throw new Error("the table of points has no columns");
    nameKey = id.key;
    const text = texts(id);
    for (let i = 0; i < points.rows; ++i) {
      const t = text(i);
      if (t === "") continue;
      if (row.has(t)) throw new Error(`two points are both called ${t} in the column ${id.title}: choose the column with a name of its own for each`);
      row.set(t, i);
    }
  }
  const at = (t: string) => {
    let i = row.get(t);
    if (i === undefined && points === undefined && t !== "") {
      row.set(t, (i = names.length));
      names.push(t);
    }
    return i;
  };
  const pairs = new Uint32Array(2 * links.rows);
  const kept = new Uint32Array(links.rows);
  const [from, to] = [texts(a), texts(b)];
  let n = 0;
  for (let i = 0; i < links.rows; ++i) {
    const s = at(from(i));
    const t = at(to(i));
    if (s === undefined || t === undefined) continue;
    pairs[2 * n] = s;
    pairs[2 * n + 1] = t;
    kept[n++] = i;
  }
  const table = points ?? tableOf(name, names.length, [{ title: "name", values: names }]);
  if (table.rows === 0) throw new Error("there are no points in it");
  const pairsKept = pairs.slice(0, 2 * n);
  return { name, points: table.with(counted(table.rows, pairsKept)), nameKey: points === undefined ? table.columns[0].key : nameKey, links: pairsKept, linkTable: n === links.rows ? links : rowsOf(links, kept.subarray(0, n)), dropped: links.rows - n };
}

/** A network of the points alone, for a table with places of their own (an embedding). */
export function pointsOnly(points: ObjectTable, id = guessId(points)): NetworkData {
  if (points.rows === 0 || id === undefined) throw new Error("there are no points in it");
  return { name: points.name, points: points.with(counted(points.rows, new Uint32Array(0))), nameKey: id, links: new Uint32Array(0), linkTable: new ObjectTable("links", 0, []), dropped: 0 };
}

const whole = (key: string, title: string, values: Int32Array, description: string): NumberColumn => ({ key, title, kind: "number", values, description });

/** Each point's links, those that come in and go out, and which connected part it is in (0 the largest). */
export function counted(points: number, links: Uint32Array): TableColumn[] {
  const into = new Int32Array(points);
  const out = new Int32Array(points);
  const parent = Int32Array.from({ length: points }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  for (let k = 0; k < links.length; k += 2) {
    ++out[links[k]];
    ++into[links[k + 1]];
    const [x, y] = [root(links[k]), root(links[k + 1])];
    if (x !== y) parent[Math.max(x, y)] = Math.min(x, y);
  }
  const size = new Map<number, number>();
  for (let i = 0; i < points; ++i) size.set(root(i), (size.get(root(i)) ?? 0) + 1);
  const place = new Map([...size].sort((p, q) => q[1] - p[1] || p[0] - q[0]).map(([r], i) => [r, i]));
  return [
    whole("count:links", "links", into.map((v, i) => v + out[i]), "How many links the point has"),
    whole("count:in", "links in", into, "How many links end at the point"),
    whole("count:out", "links out", out, "How many links start at the point"),
    whole("count:part", "part", Int32Array.from({ length: points }, (_, i) => place.get(root(i))!), "The connected part it is in, 0 the largest"),
  ];
}

/** A point's neighbours, found at once for any point. */
export class Neighbours {
  private readonly start: Uint32Array;
  /** The links at each point, one after the other. */
  private readonly links: Uint32Array;
  constructor(readonly points: number, private readonly pairs: Uint32Array) {
    this.start = new Uint32Array(points + 1);
    for (const p of pairs) ++this.start[p + 1];
    for (let i = 0; i < points; ++i) this.start[i + 1] += this.start[i];
    const at = this.start.slice(0, points);
    this.links = new Uint32Array(pairs.length);
    for (let k = 0; k < pairs.length; ++k) this.links[at[pairs[k]]++] = k >> 1;
  }
  linksOf(point: number): Uint32Array {
    return this.links.subarray(this.start[point], this.start[point + 1]);
  }
  of(point: number): Uint32Array {
    const out = new Set<number>();
    for (const l of this.linksOf(point)) out.add(this.pairs[2 * l] === point ? this.pairs[2 * l + 1] : this.pairs[2 * l]);
    out.delete(point);
    return Uint32Array.from(out);
  }
}

/** Where the points start: their own places when the table has them, else spread evenly over a disc (a ball), the same every time. */
export function startPlaces(data: NetworkData, dimensions: 2 | 3, space: number, own?: { x: string; y: string; z?: string }): Float32Array {
  const n = data.points.rows;
  const out = new Float32Array(3 * n);
  if (own !== undefined) {
    const cols = [own.x, own.y, dimensions === 3 ? own.z : undefined].map((k) => data.points.column(k));
    let [reach, some] = [0, false];
    const mid = cols.map((c) => {
      if (c?.kind !== "number") return 0;
      let [lo, hi] = [Infinity, -Infinity];
      for (const v of c.values) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
      if (lo > hi) return 0;
      some = true;
      reach = Math.max(reach, hi - lo);
      return (lo + hi) / 2;
    });
    if (!some) throw new Error("those columns hold no places");
    // Their shape is kept: one scale for all axes, over 0.9 of the space.
    const scale = reach > 0 ? (0.9 * space) / reach : 1;
    cols.forEach((c, k) => {
      if (c?.kind === "number") for (let i = 0; i < n; ++i) out[3 * i + k] = Number.isFinite(c.values[i]) ? (c.values[i] - mid[k]) * scale : 0;
    });
    return out;
  }
  const radius = Math.min(0.45 * space, 10 * n ** (1 / dimensions));
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; ++i) {
    const f = (i + 0.5) / n;
    if (dimensions === 2) {
      const r = radius * Math.sqrt(f);
      out[3 * i] = r * Math.cos(i * golden);
      out[3 * i + 1] = r * Math.sin(i * golden);
    } else {
      // Even over the sphere's directions, and by an unrelated turn over its depth.
      const z = 1 - 2 * f;
      const r = radius * Math.cbrt((i * 0.7548776662466927) % 1);
      const flat = Math.sqrt(1 - z * z);
      out[3 * i] = r * flat * Math.cos(i * golden);
      out[3 * i + 1] = r * flat * Math.sin(i * golden);
      out[3 * i + 2] = r * z;
    }
  }
  return out;
}

/** A column's groups: a number a row, or -1 for none; text by its names, numbers by their value. */
export function groupsOf(c: TableColumn): { groups: Int32Array; names: string[] } {
  if (c.kind === "text") return { groups: c.codes, names: c.names };
  const text = textColumn(c.key, c.title, Array.from({ length: c.values.length }, (_, i) => cellText(c, i)));
  return { groups: text.codes, names: text.names };
}
