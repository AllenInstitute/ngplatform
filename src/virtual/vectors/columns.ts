/**
 * Columns of a table read from a file: numbers, or names (gene names, cell
 * types) kept once each, with every row's index into them.  Rows are taken
 * one value at a time, so that a table of millions never exists as text in
 * memory twice.
 */
import type { PointTable } from "./point_files.js";

export interface RawColumn {
  name: string;
  /** A number per row, NaN where none is given; or, with `names`, the index of the row's name (-1: none). */
  values: Float64Array;
  names?: string[];
  /** A colour the file gives each name (0xRRGGBB). */
  colours?: number[];
}

/** What tables write for a value that is not there. */
export const NOTHING = /^\s*(|na|n\/a|nan|null|none|<na>|-)\s*$/i;

/** Names given row by row, each kept once. */
export class NameColumn {
  readonly names: string[] = [];
  private readonly codes = new Map<string, number>();
  constructor(
    readonly name: string,
    private readonly rows: number,
    readonly values = new Float64Array(rows).fill(-1),
  ) {}
  set(row: number, text: string | undefined | null): void {
    if (row >= this.rows || text === undefined || text === null || text === "") return;
    let code = this.codes.get(text);
    if (code === undefined) this.codes.set(text, (code = this.names.push(text) - 1));
    this.values[row] = code;
  }
  done(): RawColumn {
    return { name: this.name, values: this.values, names: this.names };
  }
}

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i;
/** A text's number: NaN when it says there is none, undefined when it is no number. */
export function numberOf(text: string): number | undefined {
  if (NUMBER.test(text)) return Number(text);
  if (NOTHING.test(text)) return NaN;
  const inf = /^\s*([-+]?)inf(inity)?\s*$/i.exec(text);
  return inf === null ? undefined : inf[1] === "-" ? -Infinity : Infinity;
}

/** Each field of a delimited text, row by row (RFC 4180 quotes; `separator` " " is any run of blanks). */
function eachField(text: string, separator: string, take: (row: number, column: number, value: string) => void, from = 0): number {
  const blanks = separator === " ";
  const sep = separator.charCodeAt(0);
  const n = text.length;
  let row = 0;
  let i = from;
  while (i < n) {
    // Comments and empty lines are left out.
    let ch = text.charCodeAt(i);
    while (i < n && (ch === 10 || ch === 13 || (blanks && (ch === 32 || ch === 9)))) ch = text.charCodeAt(++i);
    if (i >= n) break;
    if (ch === 35) {
      const next = text.indexOf("\n", i);
      i = next < 0 ? n : next + 1;
      continue;
    }
    for (let column = 0; ; ++column) {
      if (blanks) while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) ++i;
      let value: string;
      if (text.charCodeAt(i) === 34) {
        value = "";
        let start = ++i;
        for (;;) {
          const q = text.indexOf('"', i);
          if (q < 0) {
            value += text.slice(start);
            i = n;
            break;
          }
          value += text.slice(start, q);
          i = q + 1;
          if (text.charCodeAt(i) !== 34) break;
          value += '"';
          start = ++i;
        }
        while (i < n && (ch = text.charCodeAt(i)) !== 10 && ch !== 13 && (blanks ? ch !== 32 && ch !== 9 : ch !== sep)) ++i;
      } else {
        const start = i;
        while (i < n && (ch = text.charCodeAt(i)) !== 10 && ch !== 13 && (blanks ? ch !== 32 && ch !== 9 : ch !== sep)) ++i;
        value = text.slice(start, i);
      }
      // Blanks at a line's end start no field.
      if (!(blanks && value === "")) take(row, column, value);
      ch = i < n ? text.charCodeAt(i) : 10;
      if (ch === 10 || ch === 13) break;
      ++i;
      if (!blanks && i >= n) take(row, column + 1, "");
    }
    ++row;
  }
  return row;
}

/** A delimited table (commas, tabs, semicolons or blanks), with or without a line of titles. */
export function readDelimited(source: string): { columns: RawColumn[]; rows: number; titled: boolean } {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const head = text.slice(0, 65536).split(/\r?\n/).find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  if (head === undefined) throw new Error("a point table without rows");
  const count = (s: string) => head.split(s).length - 1;
  const separator = [",", "\t", ";"].reduce((a, b) => (count(b) > count(a) ? b : a), " ");
  const first: string[] = [];
  eachField(head, separator, (_r, c, v) => void (first[c] = v.trim()));
  const titled = first.some((v) => numberOf(v) === undefined);
  // An upper bound on the rows: the lines.
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) ++lines;
  const columns = first.map((title, c) => ({ title: titled && title !== "" ? title : `col${c}`, number: new Float64Array(lines).fill(NaN), text: undefined as NameColumn | undefined }));
  const skip = titled ? 1 : 0;
  const read = (again: boolean) => {
    let missed = false;
    const n = eachField(text, separator, (row, c, value) => {
      const column = columns[c];
      if (column === undefined || row < skip) return;
      if (column.text !== undefined) {
        column.text.set(row - skip, value.trim());
        return;
      }
      if (again) return;
      const v = numberOf(value);
      if (v !== undefined) column.number[row - skip] = v;
      else {
        // The first name in a column taken for numbers: the rows before it are read again.
        missed ||= row > skip;
        column.text = new NameColumn(column.title, lines);
        column.text.set(row - skip, value.trim());
      }
    });
    return { n, missed };
  };
  let { n, missed } = read(false);
  if (missed) {
    for (const c of columns) if (c.text !== undefined) c.text = new NameColumn(c.title, lines);
    n = read(true).n;
  }
  const rows = n - skip;
  if (rows <= 0) throw new Error("a point table without rows");
  return {
    rows,
    titled,
    columns: columns.map((c) => (c.text === undefined ? { name: c.title, values: c.number.subarray(0, rows) } : { ...c.text.done(), values: c.text.values.subarray(0, rows) })),
  };
}

/** Whether a column's name says it is `axis` (x, y or z) of a point: x, x_position, x_location (10x Xenium), x_um, centroid_x … */
function coordinateName(lower: string, axis: string): boolean {
  return [axis, `${axis}_position`, `position_${axis}`, `${axis}_location`, `${axis}_um`, `${axis}_mm`, `${axis}_nm`, `centroid_${axis}`, `${axis}_centroid`, `center_${axis}`, `global_${axis}`].includes(lower);
}

/** The columns that are x, y and z, by name (-1: none). */
export function axesOf(names: string[]): number[] {
  const lower = names.map((n) => n.toLowerCase());
  return ["x", "y", "z"].map((a) => lower.findIndex((n) => coordinateName(n, a)));
}

/** The unit an x column's name gives. */
function unitOf(name: string | undefined): string | undefined {
  const lower = (name ?? "").toLowerCase();
  // 10x Xenium's x_location and x_centroid, and Vizgen MERSCOPE's global_x and center_x, are micrometres.
  const suffix = /_(um|mm|nm)$/.exec(lower)?.[1] ?? (/^(x_location|x_centroid|global_x|center_x)$/.test(lower) ? "um" : undefined);
  return suffix === undefined ? undefined : { um: "micrometer", mm: "millimeter", nm: "nanometer" }[suffix];
}

/**
 * A table's columns as points: x, y and z from the columns named so, or
 * from `axes` (a table without z lies in z = 0), every other column a value
 * or a name per point.  A column with nothing in it is left out.
 */
export function pointsOf(columns: RawColumn[], rows: number, what: string, axes = axesOf(columns.map((c) => c.name))): PointTable {
  if (axes[0] === -1 || axes[1] === -1) throw new Error(`a ${what} table of points needs x and y columns (x, x_location, x_um …)`);
  const positions = new Float64Array(3 * rows);
  axes.forEach((a, k) => {
    if (a === -1 || a === undefined) return;
    const c = columns[a];
    for (let i = 0; i < rows; ++i) {
      const v = c.values[i];
      if (c.names !== undefined || !Number.isFinite(v)) throw new Error(`a ${what} table with x, y or z values that are not numbers`);
      positions[3 * i + k] = v;
    }
  });
  const used = new Set<string>();
  const out: PointTable["columns"] = [];
  columns.forEach((c, i) => {
    if (axes.includes(i) || (c.names !== undefined ? c.names.length === 0 : c.values.every((v) => v !== v))) return;
    const base = c.name.replace(/[^A-Za-z0-9_]/g, "_") || `col${i}`;
    let name = base;
    for (let k = 2; used.has(name); ++k) name = `${base}_${k}`;
    used.add(name);
    out.push({ name, values: Float32Array.from(c.values), ...(c.names === undefined ? {} : { names: c.names }), ...(c.colours === undefined ? {} : { colours: c.colours }) });
  });
  return { positions, columns: out, unit: unitOf(columns[axes[0]]?.name) };
}
