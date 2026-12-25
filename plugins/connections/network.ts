/** A network of regions as the panel shows it, read from a file or saved to one.  Pure. */
import { csv } from "@ngplatform/sdk/format";
import type { Measures } from "./measures.js";

export interface Matrix {
  id: string;
  /** What an entry is: "Streamlines", "Correlation". */
  label: string;
  unit?: string;
  /** n × n; NaN where nothing is known. */
  values: Float64Array;
  /** Entries go below 0 as well (a correlation). */
  signed?: boolean;
}

export interface Region {
  /** Its number in the region layer; undefined for a file's row that is in none. */
  label?: bigint;
  name: string;
}

export interface Network {
  title: string;
  regions: Region[];
  matrices: Matrix[];
  /** The region layer the regions are in, and the voxel of its level that is the middle of each (3 a region, NaN for one in no layer). */
  place?: { layer: string; level: number; centres: Float64Array };
  /** What was left out, or could not be read: lines for under the matrix. */
  notes: string[];
  /** How it was made, for a file's record. */
  made: Record<string, unknown>;
  /** The layers it is made of. */
  images: { layer: string; level?: number }[];
}

export const nameOf = (r: Region): string => r.name || (r.label === undefined ? "" : String(r.label));

/** A square matrix from text, with a row or a column of names or without; separated by commas, tabs, semicolons or spaces. */
export function readMatrix(text: string): { values: Float64Array; names?: string[] } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("#"));
  if (lines.length === 0) throw new Error("the file is empty");
  const separator = [",", "\t", ";"].find((s) => lines[0].includes(s));
  const cells = lines.map((l) => (separator === undefined ? l.trim().split(/\s+/) : l.split(separator)).map((c) => c.trim().replace(/^"(.*)"$/, "$1")));
  const number = (c: string | undefined) => (c === "" || c === undefined || /^nan$/i.test(c) ? NaN : Number(c));
  const isNumber = (c: string | undefined) => c === "" || c === undefined || /^nan$/i.test(c) || Number.isFinite(Number(c));
  // Names along the top make one row more, names at the left one column more: both, and it is square again.
  const [down, across] = [cells.length, cells[cells.length - 1].length];
  const both = down === across && (cells[0].length === across - 1 || cells[0].slice(1).some((c) => !isNumber(c)) || (cells[0][0] === "" && cells[1]?.[1] !== ""));
  const above = both || down === across + 1;
  const beside = both || across === down + 1;
  const rows = cells.slice(above ? 1 : 0).map((r) => (beside ? r.slice(1) : r));
  const names = above ? cells[0].slice(beside && cells[0].length === across ? 1 : 0) : beside ? cells.map((r) => r[0]) : undefined;
  const n = rows.length;
  if (n < 2 || rows.some((r) => r.length !== n)) throw new Error(`it is not a square matrix: ${down} rows, of ${[...new Set(cells.map((r) => r.length))].slice(0, 3).join(" and ")} values`);
  const values = new Float64Array(n * n);
  rows.forEach((r, i) => r.forEach((c, j) => {
    if (!isNumber(c)) throw new Error(`row ${i + 1} has “${c.slice(0, 20)}” where a number should be`);
    values[i * n + j] = number(c);
  }));
  // Half a matrix, as tck2connectome writes: the other half is its mirror.
  const half = (lower: boolean) => rows.every((_, i) => rows.every((_, j) => (lower ? j >= i : j <= i) || !(Math.abs(values[i * n + j]) > 0)));
  if (half(true) || half(false)) {
    for (let i = 0; i < n; ++i) {
      for (let j = 0; j < i; ++j) {
        const [a, b] = [i * n + j, j * n + i];
        values[a] = values[b] = Math.abs(values[a]) > 0 ? values[a] : values[b];
      }
    }
  } else {
    let scale = 0;
    for (const v of values) if (Math.abs(v) > scale) scale = Math.abs(v);
    for (let i = 0; i < n; ++i) for (let j = 0; j < i; ++j) if (Math.abs(values[i * n + j] - values[j * n + i]) > 1e-4 * scale) throw new Error("the way from one region to another differs from the way back: only matrices without direction can be shown");
  }
  return { values, names };
}

/**
 * Which of a layer's regions each row of a file is: by the names or numbers
 * the file gives, else in the labels' order when there are as many, else
 * (as MRtrix3 writes) row k is label k.  -1 for a row in no region.
 */
export function matchRows(n: number, names: string[] | undefined, regions: Region[]): Int32Array {
  const by = new Map<string, number>();
  const key = (s: string) => s.trim().toLowerCase();
  regions.forEach((r, i) => {
    if (r.label !== undefined) by.set(String(r.label), i);
    if (r.name !== "") by.set(key(r.name), i);
  });
  if (names !== undefined) {
    const at = Int32Array.from({ length: n }, (_, i) => by.get(key(names[i] ?? "")) ?? -1);
    if (at.some((i) => i >= 0)) return at;
  }
  if (n === regions.length) return Int32Array.from({ length: n }, (_, i) => i);
  return Int32Array.from({ length: n }, (_, i) => by.get(String(i + 1)) ?? -1);
}

const blank = (v: number) => (Number.isNaN(v) ? "" : v);

/** A matrix as CSV: the regions' names along the top and the left. */
export function matrixCsv(regions: Region[], { values }: Matrix): string {
  const n = regions.length;
  return csv([["", ...regions.map(nameOf)], ...regions.map((r, i) => [nameOf(r), ...Array.from(values.subarray(i * n, (i + 1) * n), blank)])]);
}

export const COLUMNS: { id: keyof Measures["regions"]; title: string; info: string }[] = [
  { id: "degree", title: "Links", info: "How many other regions it is linked to (its degree)" },
  { id: "strength", title: "Strength", info: "Its links' weights added up" },
  { id: "clustering", title: "Clustering", info: "How strongly the regions it is linked to are linked to one another, from 0 to 1" },
  { id: "betweenness", title: "Between", info: "The share of the shortest ways between two others that pass through it (betweenness centrality)" },
  { id: "participation", title: "Spread", info: "How evenly its links are spread over the groups: 0 when all are in one (participation coefficient)" },
  { id: "group", title: "Group", info: "Regions more linked to one another than to the rest" },
];

export function measuresCsv(regions: Region[], { regions: of }: Measures): string {
  return csv([["label", "name", "links", "strength", "clustering", "betweenness", "participation", "group"], ...regions.map((r, i) => [r.label === undefined ? "" : String(r.label), r.name, ...COLUMNS.map((c) => blank(of[c.id][i]))])]);
}

/** The links among the regions, one a row. */
export function linksCsv(regions: Region[], links: Float64Array): string {
  const n = regions.length;
  const rows: (string | number)[][] = [["from", "to", "weight"]];
  for (let i = 0; i < n; ++i) for (let j = i + 1; j < n; ++j) if (links[i * n + j] > 0) rows.push([nameOf(regions[i]), nameOf(regions[j]), links[i * n + j]]);
  return csv(rows);
}
