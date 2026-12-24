/** The tables there are: each layer's own (its segment properties), and those opened from files, joined to a layer by id. Pure. */
import type { LayerTransform, SegmentProperties } from "@ngplatform/sdk";
import { type NumberColumn, ObjectTable, placeOf, type TableColumn, textColumn } from "@ngplatform/sdk/table";

/** A layer's segment properties as a table; its tags are one column of text. */
export function layerTable(name: string, p: SegmentProperties): ObjectTable {
  const n = p.ids.length;
  const columns: TableColumn[] = [{ key: "id", title: "Id", kind: "id", values: p.ids }];
  const label = (id: string) => (id === "label" ? "Name" : id);
  for (const t of p.text ?? []) columns.push(textColumn(`text:${t.id}`, label(t.id), t.values, t.description));
  if (p.tags !== undefined) {
    const { names, values } = p.tags;
    // Many objects share one set of tags: each set is written out once.
    const known = new Map<string, string>();
    const text = (v: string) => {
      let s = known.get(v);
      if (s === undefined) known.set(v, (s = Array.from(v, (_, i) => names[v.charCodeAt(i)]).join(", ")));
      return s;
    };
    columns.push(textColumn("tags", "Tags", values.map(text)));
  }
  for (const c of p.numeric) columns.push({ key: `number:${c.id}`, title: c.id, kind: "number", values: c.values as NumberColumn["values"], ...(c.description ? { description: c.description } : {}) });
  const at = placeOf(columns.map((c) => c.title), (k) => columns[k].kind === "number");
  return new ObjectTable(name, n, columns, "id", at && { x: columns[at.x].key, y: columns[at.y].key, ...(at.z !== undefined ? { z: columns[at.z].key } : {}), ...(at.unit ? { unit: at.unit } : {}) });
}

/** What a table's positions count: a length, or a layer's own voxels. */
export const PLACE_UNITS: [string, string][] = [
  ["", "not said"],
  ["voxel", "the layer's voxels"],
  ["nm", "nm"],
  ["um", "µm"],
  ["mm", "mm"],
];
const METRES: Record<string, number> = { nm: 1e-9, um: 1e-6, mm: 1e-3, m: 1 };

/** The views' dimensions as the state keeps them: each one's scale and unit. */
export type Dimensions = Record<string, [number, string]>;

/** Metres (or seconds) a dimension's unit is. */
const baseOf = (unit: string) => METRES[unit === "µm" ? "um" : unit] ?? 1;

/** Which of a place's coordinates a dimension takes (NIfTI's own are i, j and k). */
const axisOf = (name: string) => ({ i: "x", j: "y", k: "z" })[name.toLowerCase()] ?? name.toLowerCase();

/** A point through a transform's matrix (column by column): the linear part relates lengths, the last column is in output coordinates. */
function through(matrix: Float64Array, { rank, input, output }: LayerTransform, from: number[]): number[] {
  return output.scales.map((scale, o) => {
    let v = matrix[rank * (rank + 1) + o];
    for (let i = 0; i < rank; ++i) v += (matrix[i * (rank + 1) + o] * from[i] * input.scales[i]) / scale;
    return v;
  });
}

/** The point a transform's matrix takes to `to`; undefined when it flattens space. */
function back(matrix: Float64Array, { rank, input, output }: LayerTransform, to: number[]): number[] | undefined {
  const rows = to.map((v, o) => [...input.scales.map((s, i) => (matrix[i * (rank + 1) + o] * s) / output.scales[o]), v - matrix[rank * (rank + 1) + o]]);
  for (let c = 0; c < rank; ++c) {
    let p = c;
    for (let r = c + 1; r < rank; ++r) if (Math.abs(rows[r][c]) > Math.abs(rows[p][c])) p = r;
    if (rows[p][c] === 0) return undefined;
    [rows[c], rows[p]] = [rows[p], rows[c]];
    for (let r = 0; r < rank; ++r) {
      if (r === c) continue;
      const f = rows[r][c] / rows[c][c];
      for (let k = c; k <= rank; ++k) rows[r][k] -= f * rows[c][k];
    }
  }
  return rows.map((row, r) => row[rank] / row[r]);
}

/**
 * A row's global position (NaN along a dimension the table says nothing
 * of), its place given in `unit`; undefined where the table does not say, or
 * the unit is not known.  Voxels are the layer's, and go through its
 * transform.  A length is in the space the layer's file puts it in; a layer
 * the user has since moved takes its table's places with it.
 */
export function globalPosition(table: ObjectTable, row: number, unit: string, dimensions: Dimensions, transform?: LayerTransform): number[] | undefined {
  const { place } = table;
  if (place === undefined || unit === "" || (unit === "voxel" && transform === undefined)) return undefined;
  const at: Record<string, number> = {};
  for (const axis of ["x", "y", "z"] as const) {
    const c = table.column(place[axis]);
    if (c?.kind === "number") at[axis] = c.values[row];
  }
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) return undefined;
  const names = Object.keys(dimensions);
  const said = (name: string) => at[axisOf(name)] !== undefined;
  let place3: Map<string, number>;
  if (unit === "voxel") {
    // The middle of a voxel, counted from nought.
    const out = through(transform!.matrix, transform!, transform!.input.names.map((n) => (said(n) ? at[axisOf(n)] + 0.5 : 0)));
    place3 = new Map(transform!.output.names.map((n, i) => [n, out[i]]));
  } else {
    const length = (name: string, scale: number, u: string) => (said(name) ? (at[axisOf(name)] * METRES[unit]) / (scale * baseOf(u)) : 0);
    place3 = new Map(names.map((n) => [n, length(n, ...dimensions[n])]));
    if (transform !== undefined && transform.matrix.some((v, i) => Math.abs(v - transform.defaultMatrix[i]) > 1e-9 * Math.max(1, Math.abs(v)))) {
      const own = back(transform.defaultMatrix, transform, transform.output.names.map((n, i) => length(n, transform.output.scales[i], transform.output.units[i])));
      if (own === undefined) return undefined;
      through(transform.matrix, transform, own).forEach((v, i) => place3.set(transform.output.names[i], v));
    }
  }
  return names.map((name) => (said(name) ? (place3.get(name) ?? NaN) : NaN));
}
