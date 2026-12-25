/**
 * A table of objects (cells, regions, segments, streamlines, neurons): one
 * row an object, in columns, so that a million rows are found, sorted and
 * counted in a fraction of a second.  Pure code, for plugins and workers:
 *
 *     import { ObjectTable, find, parseQuery, sortRows, textColumn } from "@ngplatform/sdk/table";
 *
 * A column holds numbers (NaN where there is none), text (each row a code
 * into a list of names, -1 where there is none) or ids (whole numbers of up
 * to 64 bits, exact: a segment's id does not fit a number).
 *
 * A query is words, each of which a row must match: plain text anywhere in
 * the row's text or ids, `column:text` (contains), `column=text` (is;
 * `column=` is empty), `column!=text`, `column>n`, `<`, `>=`, `<=`
 * (numbers), and `-word` for rows that do not match.  Columns are named by
 * their titles, without spaces or case ("celltype" for "Cell type").  Text
 * with spaces goes in quotes.
 */

interface ColumnBase {
  /** Unique in its table, and kept when the title is changed. */
  key: string;
  title: string;
  description?: string;
}
export interface NumberColumn extends ColumnBase {
  kind: "number";
  values: Float64Array | Float32Array | Int32Array | Uint32Array | Int16Array | Uint16Array | Int8Array | Uint8Array;
  unit?: string;
}
export interface TextColumn extends ColumnBase {
  kind: "text";
  /** Each row's place in `names`, or -1. */
  codes: Int32Array;
  names: string[];
}
export interface IdColumn extends ColumnBase {
  kind: "id";
  values: BigUint64Array;
}
export type TableColumn = NumberColumn | TextColumn | IdColumn;

/** Where a table's objects are: the columns with their x, y and z, in `unit`. */
export interface TablePlace {
  x: string;
  y: string;
  z?: string;
  unit?: string;
}

export class ObjectTable {
  private readonly byKey: Map<string, TableColumn>;
  constructor(
    readonly name: string,
    readonly rows: number,
    readonly columns: TableColumn[],
    /** The column that says which segment a row is, by its key. */
    readonly idKey?: string,
    readonly place?: TablePlace,
  ) {
    this.byKey = new Map(columns.map((c) => [c.key, c]));
    if (this.byKey.size !== columns.length) throw new Error(`the table ${name} has two columns with one key`);
    for (const c of columns) {
      const n = c.kind === "text" ? c.codes.length : c.values.length;
      if (n !== rows) throw new Error(`the column ${c.title} has ${n} values for ${rows} rows`);
    }
  }
  column(key: string | undefined): TableColumn | undefined {
    return key === undefined ? undefined : this.byKey.get(key);
  }
  /** The ids of the rows' segments, when the table says them. */
  get ids(): BigUint64Array | undefined {
    const c = this.column(this.idKey);
    return c?.kind === "id" ? c.values : undefined;
  }
  /** The same table with columns added; one of a key it has takes that one's place. */
  with(columns: TableColumn[]): ObjectTable {
    const keys = new Set(columns.map((c) => c.key));
    return new ObjectTable(this.name, this.rows, [...this.columns.filter((c) => !keys.has(c.key)), ...columns], this.idKey, this.place);
  }
}

/** A text column from each row's text ("" for none). */
export function textColumn(key: string, title: string, values: ArrayLike<string>, description?: string): TextColumn {
  const names: string[] = [];
  const code = new Map<string, number>();
  const codes = new Int32Array(values.length);
  for (let i = 0; i < values.length; ++i) {
    const v = values[i];
    if (v === "") {
      codes[i] = -1;
      continue;
    }
    let c = code.get(v);
    if (c === undefined) {
      code.set(v, (c = names.length));
      names.push(v);
    }
    codes[i] = c;
  }
  return { key, title, kind: "text", codes, names, ...(description ? { description } : {}) };
}

/** A cell as text; a number to `digits` significant figures when given, else in full. */
export function cellText(c: TableColumn, row: number, digits?: number): string {
  if (c.kind === "text") return c.codes[row] < 0 ? "" : c.names[c.codes[row]];
  if (c.kind === "id") return String(c.values[row]);
  const v = c.values[row];
  if (v !== v) return "";
  return digits === undefined || Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(digits)));
}

// ----------------------------------------------------------------- query

export interface QueryTerm {
  column?: string;
  op: ":" | "=" | "!=" | ">" | "<" | ">=" | "<=";
  value: string;
  negate: boolean;
}

/** A column's name in a query: its title without spaces, underscores or case. */
export const queryName = (title: string) => title.toLowerCase().replace(/[\s_-]+/g, "");

/** Columns by their names in a query: the title, or the title without its unit ("size" for "size (µm³)"). */
function namedColumns(table: ObjectTable): Map<string, TableColumn> {
  const out = new Map<string, TableColumn>();
  for (const short of [false, true])
    for (const c of table.columns) {
      const name = queryName(short ? c.title.replace(/\s*\([^()]*\)$/, "") : c.title);
      if (name !== "" && !out.has(name)) out.set(name, c);
    }
  return out;
}

/** The first name in a query that is compared with a number and is no column. */
export function unknownColumn(table: ObjectTable, terms: QueryTerm[]): string | undefined {
  const names = namedColumns(table);
  return terms.find((t) => t.column !== undefined && /[<>]/.test(t.op) && !names.has(queryName(t.column)))?.column;
}

/** Splits a query into its terms (see the module's comment). */
export function parseQuery(query: string): QueryTerm[] {
  const out: QueryTerm[] = [];
  const re = /(-?)(?:([^\s:=!<>"]+)(:|!=|>=|<=|=|>|<))?(?:"([^"]*)"?|(\S*))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    if (m[0] === "") {
      re.lastIndex++;
      continue;
    }
    const value = m[4] ?? m[5] ?? "";
    if (m[2] === undefined && value === "") continue;
    out.push({ ...(m[2] !== undefined ? { column: m[2] } : {}), op: (m[3] as QueryTerm["op"]) ?? ":", value, negate: m[1] === "-" });
  }
  return out;
}

/** What is asked of a table's rows: a query, ranges of numbers and lists of names picked in plots. */
export interface Wanted {
  terms: QueryTerm[];
  /** By column key: numbers from the first to the second, both included. */
  ranges?: Record<string, [number, number]>;
  /** By column key: these names ("" for none). */
  picks?: Record<string, string[]>;
}

/** The rows that match, in the table's order. */
export function find(table: ObjectTable, wanted: Wanted): Uint32Array {
  const keep = new Uint8Array(table.rows).fill(1);
  const byName = namedColumns(table);
  for (const t of wanted.terms) {
    const c = t.column === undefined ? undefined : byName.get(queryName(t.column));
    if (c !== undefined) {
      narrow(keep, c, t);
      continue;
    }
    // A word: anywhere in the row's text or ids.  (One that names no column, such as "a:b", is a word too.)
    const word = (t.column === undefined ? t.value : `${t.column}${t.op}${t.value}`).toLowerCase();
    const hit = new Uint8Array(table.rows);
    for (const column of table.columns) if (column.kind !== "number") mark(hit, column, word);
    for (let i = 0; i < keep.length; ++i) if ((hit[i] === 1) === t.negate) keep[i] = 0;
  }
  for (const [key, [lo, hi]] of Object.entries(wanted.ranges ?? {})) {
    const c = table.column(key);
    if (c?.kind !== "number") continue;
    const v = c.values;
    for (let i = 0; i < keep.length; ++i) if (!(v[i] >= lo && v[i] <= hi)) keep[i] = 0;
  }
  for (const [key, names] of Object.entries(wanted.picks ?? {})) {
    const c = table.column(key);
    if (c?.kind !== "text") continue;
    const want = new Set(names);
    const yes = Uint8Array.from(c.names, (n) => (want.has(n) ? 1 : 0));
    const none = want.has("");
    for (let i = 0; i < keep.length; ++i) if (c.codes[i] < 0 ? !none : yes[c.codes[i]] === 0) keep[i] = 0;
  }
  let n = 0;
  for (let i = 0; i < keep.length; ++i) n += keep[i];
  const out = new Uint32Array(n);
  for (let i = 0, k = 0; i < keep.length; ++i) if (keep[i] === 1) out[k++] = i;
  return out;
}

/** Marks the rows whose text or id holds `word` (lower case). */
function mark(hit: Uint8Array, c: TextColumn | IdColumn, word: string): void {
  if (c.kind === "text") {
    const yes = Uint8Array.from(c.names, (n) => (n.toLowerCase().includes(word) ? 1 : 0));
    for (let i = 0; i < hit.length; ++i) if (c.codes[i] >= 0) hit[i] |= yes[c.codes[i]];
  } else if (/^\d+$/.test(word)) {
    for (let i = 0; i < hit.length; ++i) if (hit[i] === 0 && String(c.values[i]).includes(word)) hit[i] = 1;
  }
}

function narrow(keep: Uint8Array, c: TableColumn, t: QueryTerm): void {
  const n = keep.length;
  if (c.kind === "text") {
    const value = t.value.toLowerCase();
    const q = Number(t.value);
    const test = (name: string): boolean => {
      switch (t.op) {
        case ":":
          return name.toLowerCase().includes(value);
        case "=":
          return name.toLowerCase() === value;
        case "!=":
          return name.toLowerCase() !== value;
        default:
          return name !== "" && compare(Number(name), t.op, q);
      }
    };
    const yes = Uint8Array.from(c.names, (name) => (test(name) !== t.negate ? 1 : 0));
    const none = test("") !== t.negate;
    for (let i = 0; i < n; ++i) if (c.codes[i] < 0 ? !none : yes[c.codes[i]] === 0) keep[i] = 0;
    return;
  }
  if (c.kind === "id") {
    const exact = /^\d{1,20}$/.test(t.value) ? BigInt(t.value) : undefined;
    for (let i = 0; i < n; ++i) {
      if (keep[i] === 0) continue;
      const v = c.values[i];
      let hit = false;
      if (t.op === ":") hit = String(v).includes(t.value);
      else if (exact !== undefined) hit = t.op === "=" ? v === exact : t.op === "!=" ? v !== exact : t.op === ">" ? v > exact : t.op === "<" ? v < exact : t.op === ">=" ? v >= exact : v <= exact;
      else hit = t.op === "!=";
      if (hit === t.negate) keep[i] = 0;
    }
    return;
  }
  const v = c.values;
  if (t.op === ":") {
    for (let i = 0; i < n; ++i) if (keep[i] === 1 && cellText(c, i).includes(t.value) === t.negate) keep[i] = 0;
    return;
  }
  // "size=" finds the rows without one.
  const empty = t.value === "";
  const q = Number(t.value);
  for (let i = 0; i < n; ++i) {
    const hit = empty ? (t.op === "=" ? v[i] !== v[i] : t.op === "!=" && v[i] === v[i]) : compare(v[i], t.op, q);
    if (hit === t.negate) keep[i] = 0;
  }
}

function compare(v: number, op: QueryTerm["op"], q: number): boolean {
  switch (op) {
    case "=":
      return v === q;
    case "!=":
      return v !== q;
    case ">":
      return v > q;
    case "<":
      return v < q;
    case ">=":
      return v >= q;
    default:
      return v <= q;
  }
}

// ------------------------------------------------------------------ sort

/**
 * These rows in a column's order: numbers as numbers, text naturally ("Box
 * 2" before "Box 10"), rows without a value last either way, rows with the
 * same value as they were.
 */
export function sortRows(rows: Uint32Array, c: TableColumn, descending = false): Uint32Array {
  const n = rows.length;
  if (c.kind === "text") {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const order = Array.from(c.names.keys()).sort((a, b) => collator.compare(c.names[a], c.names[b]));
    // Names the collator holds the same ("a" and "A") share a rank, so their rows stay as they were.
    const rank = new Uint32Array(c.names.length);
    let r = 0;
    order.forEach((code, i) => {
      if (i > 0 && collator.compare(c.names[order[i - 1]], c.names[code]) !== 0) ++r;
      rank[code] = r;
    });
    const ranks = r + 1;
    const start = new Uint32Array(ranks + 2);
    const at = (row: number) => (c.codes[row] < 0 ? ranks : descending ? ranks - 1 - rank[c.codes[row]] : rank[c.codes[row]]);
    for (let i = 0; i < n; ++i) start[at(rows[i]) + 1]++;
    for (let k = 1; k < start.length; ++k) start[k] += start[k - 1];
    const out = new Uint32Array(n);
    for (let i = 0; i < n; ++i) out[start[at(rows[i])]++] = rows[i];
    return out;
  }
  // Each value as 64 bits that sort as whole numbers do, then sixteen bits at a time from the lowest.
  const low = new Uint32Array(n);
  const high = new Uint32Array(n);
  if (c.kind === "id") {
    const words = new Uint32Array(c.values.buffer, c.values.byteOffset, c.values.length * 2);
    for (let i = 0; i < n; ++i) {
      low[i] = words[2 * rows[i]];
      high[i] = words[2 * rows[i] + 1];
      if (descending) {
        low[i] = ~low[i];
        high[i] = ~high[i];
      }
    }
  } else {
    const one = new Float64Array(1);
    const bits = new Uint32Array(one.buffer);
    for (let i = 0; i < n; ++i) {
      const v = c.values[rows[i]];
      if (v !== v) {
        low[i] = high[i] = 0xffffffff;
        continue;
      }
      one[0] = v === 0 ? 0 : v; // -0 is 0
      const negative = bits[1] >>> 31 === 1;
      let lo = negative ? ~bits[0] : bits[0];
      let hi = negative ? ~bits[1] : bits[1] ^ 0x80000000;
      if (descending) {
        lo = ~lo;
        hi = ~hi;
      }
      low[i] = lo;
      high[i] = hi;
    }
  }
  return radix(rows, low, high);
}

function radix(rows: Uint32Array, low: Uint32Array, high: Uint32Array): Uint32Array {
  const n = rows.length;
  let order = Uint32Array.from({ length: n }, (_, i) => i);
  let next = new Uint32Array(n);
  const count = new Uint32Array(65537);
  for (const [keys, shift] of [[low, 0], [low, 16], [high, 0], [high, 16]] as [Uint32Array, number][]) {
    count.fill(0);
    for (let i = 0; i < n; ++i) count[((keys[i] >>> shift) & 0xffff) + 1]++;
    // All alike in these bits: nothing to do.
    if (n === 0 || count[((keys[0] >>> shift) & 0xffff) + 1] === n) continue;
    for (let k = 1; k < 65537; ++k) count[k] += count[k - 1];
    for (let i = 0; i < n; ++i) next[count[(keys[order[i]] >>> shift) & 0xffff]++] = order[i];
    [order, next] = [next, order];
  }
  return order.map((i) => rows[i]);
}

// --------------------------------------------------------------- numbers

export interface NumberSummary {
  /** Rows with a value. */
  count: number;
  mean: number;
  /** With n - 1. */
  sd: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
}

/** A sorted list's value at a share of the way along it, between neighbours as NumPy's percentile has it. */
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const at = (n - 1) * q;
  const i = Math.floor(at);
  return i + 1 < n ? sorted[i] + (sorted[i + 1] - sorted[i]) * (at - i) : sorted[n - 1];
}

/** These rows' numbers in a column, those without left out, smallest first. */
export function sortedValues(c: NumberColumn, rows: Uint32Array): Float64Array {
  const out = new Float64Array(rows.length);
  let n = 0;
  for (let i = 0; i < rows.length; ++i) {
    const v = c.values[rows[i]];
    if (Number.isFinite(v)) out[n++] = v;
  }
  return out.subarray(0, n).sort();
}

export function summary(c: NumberColumn, rows: Uint32Array): NumberSummary {
  return summaryOf(sortedValues(c, rows));
}

function summaryOf(s: Float64Array): NumberSummary {
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < s.length; ++i) {
    const d = s[i] - mean;
    mean += d / (i + 1);
    m2 += d * (s[i] - mean);
  }
  const n = s.length;
  return { count: n, mean: n ? mean : NaN, sd: n > 1 ? Math.sqrt(m2 / (n - 1)) : n ? 0 : NaN, min: n ? s[0] : NaN, q1: quantile(s, 0.25), median: quantile(s, 0.5), q3: quantile(s, 0.75), max: n ? s[n - 1] : NaN };
}

export interface Histogram {
  lo: number;
  hi: number;
  counts: Uint32Array;
}

/** How many rows fall in each of `bins` equal parts of [lo, hi] (else of their own range); the last part holds hi too. */
export function histogram(c: NumberColumn, rows: Uint32Array, bins: number, range?: [number, number]): Histogram {
  let [lo, hi] = range ?? [Infinity, -Infinity];
  if (range === undefined) {
    for (let i = 0; i < rows.length; ++i) {
      const v = c.values[rows[i]];
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  const counts = new Uint32Array(bins);
  if (!(hi >= lo)) return { lo: 0, hi: 1, counts };
  const scale = hi > lo ? bins / (hi - lo) : 0;
  for (let i = 0; i < rows.length; ++i) {
    const v = c.values[rows[i]];
    if (v >= lo && v <= hi) counts[Math.min(bins - 1, Math.floor((v - lo) * scale))]++;
  }
  return { lo, hi, counts };
}

export interface NameCount {
  /** "" for rows without a name. */
  name: string;
  count: number;
}

/** How many of these rows have each name, most first. */
export function counts(c: TextColumn, rows: Uint32Array): NameCount[] {
  const n = new Uint32Array(c.names.length + 1);
  for (let i = 0; i < rows.length; ++i) n[c.codes[rows[i]] + 1]++;
  const out: NameCount[] = [];
  n.forEach((count, k) => count > 0 && out.push({ name: k === 0 ? "" : c.names[k - 1], count }));
  return out.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
}

/** A number column's summary for each name of a text column (a box plot's boxes), most rows first. */
export function summaries(c: NumberColumn, by: TextColumn, rows: Uint32Array, most = Infinity): (NumberSummary & { name: string })[] {
  const groups = counts(by, rows).slice(0, most);
  const place = new Int32Array(by.names.length + 1).fill(-1);
  const code = new Map(by.names.map((n, i) => [n, i]));
  groups.forEach((g, k) => (place[g.name === "" ? 0 : code.get(g.name)! + 1] = k));
  const lists = groups.map((g) => new Float64Array(g.count));
  const filled = new Uint32Array(groups.length);
  for (let i = 0; i < rows.length; ++i) {
    const k = place[by.codes[rows[i]] + 1];
    const v = c.values[rows[i]];
    if (k >= 0 && Number.isFinite(v)) lists[k][filled[k]++] = v;
  }
  return groups.map((g, k) => ({ name: g.name, ...summaryOf(lists[k].subarray(0, filled[k]).sort()) }));
}

// --------------------------------------------------------- reading and CSV

const NUMBER = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?\s*$/;
const NOTHING = /^\s*(?:|na|nan|null|none|n\/a|-?inf(?:inity)?)\s*$/i;
const ID_NAME = /^(?:id|.*[_ ]id|label|segment|root|object|cell|index|value)$/i;

/** The column that best names the rows' segments: whole numbers under a name such as "label", "segment id" or "id". */
export function idColumnOf(titles: string[], whole: (k: number) => boolean): number | undefined {
  const rank = (t: string) => {
    const q = queryName(t);
    return ["segmentid", "segment", "rootid", "label", "labelid", "objectid", "cellid", "id"].indexOf(q);
  };
  const known = titles.map((t, k) => [rank(t), k]).filter(([r, k]) => r >= 0 && whole(k)).sort((a, b) => a[0] - b[0]);
  return known[0]?.[1];
}

/** The columns that say where a row is, from their titles: x, x_um, centroid_x, x_location (µm in Xenium) … */
export function placeOf(titles: string[], numeric: (k: number) => boolean): { x: number; y: number; z?: number; unit?: string } | undefined {
  const plain = titles.map((t) => t.toLowerCase().replace(/[\s-]+/g, "_").replace(/\((nm|um|µm|mm)\)/, "$1").replace("µm", "um"));
  for (const form of [
    (a: string) => new RegExp(`^${a}(?:_(nm|um|mm))?$`),
    (a: string) => new RegExp(`^(?:centroid|center|centre|position|pos|global|loc)_?${a}(?:_(nm|um|mm))?$`),
    (a: string) => new RegExp(`^${a}_(?:centroid|center|centre|position|pos|location|loc)(?:_(nm|um|mm))?$`),
  ]) {
    const at = (a: string) => plain.findIndex((t, k) => numeric(k) && form(a).test(t));
    const [x, y, z] = [at("x"), at("y"), at("z")];
    if (x < 0 || y < 0) continue;
    const unit = form("x").exec(plain[x])?.[1];
    return { x, y, ...(z >= 0 ? { z } : {}), ...(unit ? { unit } : {}) };
  }
  return undefined;
}

/** A table from columns of values as read (CSV, Parquet): each made numbers, ids or text by what it holds. */
export function tableOf(name: string, rows: number, read: { title: string; values: ArrayLike<unknown> }[]): ObjectTable {
  const taken = new Set<string>();
  const columns = read.map(({ title, values }, k): TableColumn => {
    let key = title.trim() || `column ${k + 1}`;
    for (let i = 2; taken.has(key); ++i) key = `${title.trim() || `column ${k + 1}`} (${i})`;
    taken.add(key);
    return typed(key, values, rows);
  });
  const id = idColumnOf(columns.map((c) => c.title), (k) => columns[k].kind === "id");
  // Whole numbers that are no ids after all are plain numbers, as long as they are exact.
  const settled = columns.map((c, k): TableColumn => (c.kind === "id" && k !== id && !ID_NAME.test(c.title) && c.values.every((v) => v <= 9007199254740991n) ? { ...c, kind: "number", values: Float64Array.from(c.values, Number) } : c));
  const p = placeOf(settled.map((c) => c.title), (k) => settled[k].kind === "number");
  return new ObjectTable(name, rows, settled, id === undefined ? undefined : settled[id].key, p && { x: settled[p.x].key, y: settled[p.y].key, ...(p.z !== undefined ? { z: settled[p.z].key } : {}), ...(p.unit ? { unit: p.unit } : {}) });
}

function typed(key: string, values: ArrayLike<unknown>, rows: number): TableColumn {
  if (ArrayBuffer.isView(values) && !(values instanceof BigUint64Array) && !(values instanceof BigInt64Array)) return { key, title: key, kind: "number", values: values as unknown as Float64Array };
  // Whole and none missing: ids.  Numbers throughout: numbers.  Else text.
  let whole = rows > 0;
  let numbers = true;
  let some = false;
  for (let i = 0; i < rows && (whole || numbers); ++i) {
    const v = values[i];
    if (typeof v === "bigint") {
      some = true;
      if (v < 0n) whole = false;
    } else if (typeof v === "number") {
      some = true;
      if (!Number.isSafeInteger(v) || v < 0) whole = false;
    } else if (v === null || v === undefined) whole = false;
    else if (typeof v === "string") {
      if (!/^\s*\d{1,19}\s*$/.test(v)) whole = false;
      if (NUMBER.test(v)) some = true;
      else if (!NOTHING.test(v)) numbers = false;
    } else {
      whole = numbers = false;
    }
  }
  if (whole && numbers) return { key, title: key, kind: "id", values: BigUint64Array.from({ length: rows }, (_, i) => BigInt(typeof values[i] === "string" ? (values[i] as string).trim() : (values[i] as bigint | number))) };
  if (numbers && some) {
    return {
      key,
      title: key,
      kind: "number",
      values: Float64Array.from({ length: rows }, (_, i) => {
        const v = values[i];
        return typeof v === "string" ? (NUMBER.test(v) ? Number(v) : /^\s*-?inf/i.test(v) ? (v.trim().startsWith("-") ? -Infinity : Infinity) : NaN) : v === null || v === undefined ? NaN : Number(v);
      }),
    };
  }
  const text = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x)) : v instanceof Date ? v.toISOString() : String(v));
  return textColumn(key, key, Array.from({ length: rows }, (_, i) => text(values[i])));
}

/** The separator of a table's first line: a tab, a semicolon or a comma, whichever it has most of. */
export function separatorOf(text: string): string {
  const line = text.slice(0, 65536).split(/\r?\n/, 1)[0];
  const count = (s: string) => line.split(s).length - 1;
  return [",", "\t", ";"].map((s) => [count(s), s] as const).reduce((a, b) => (b[0] > a[0] ? b : a))[1];
}

/** A table from CSV text (RFC 4180; tabs or semicolons too), its first line the titles. */
export function parseTable(name: string, text: string, separator = separatorOf(text)): ObjectTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const sep = separator.charCodeAt(0);
  const columns: string[][] = [];
  let titles: string[] | undefined;
  let row: string[] = [];
  let rows = 0;
  let i = 0;
  const end = () => {
    if (row.length > 1 || row[0] !== "") {
      if (titles === undefined) {
        titles = row;
        for (let k = 0; k < titles.length; ++k) columns.push([]);
      } else {
        for (let k = 0; k < columns.length; ++k) columns[k].push(row[k] ?? "");
        ++rows;
      }
    }
    row = [];
  };
  while (i <= src.length) {
    if (src.charCodeAt(i) === 34) {
      // A quoted field: to the next quote that is not doubled.
      let field = "";
      let from = ++i;
      for (;;) {
        const q = src.indexOf('"', i);
        if (q < 0) {
          field += src.slice(from);
          i = src.length;
          break;
        }
        field += src.slice(from, q);
        if (src.charCodeAt(q + 1) !== 34) {
          i = q + 1;
          break;
        }
        field += '"';
        from = i = q + 2;
      }
      row.push(field);
    } else {
      const from = i;
      while (i < src.length) {
        const ch = src.charCodeAt(i);
        if (ch === sep || ch === 10 || ch === 13) break;
        ++i;
      }
      row.push(src.slice(from, i));
    }
    // What ends the field; anything else after a closing quote is left out.
    while (i < src.length && src.charCodeAt(i) !== sep && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) ++i;
    if (i >= src.length) {
      end();
      break;
    }
    if (src.charCodeAt(i) !== sep) {
      if (src.charCodeAt(i) === 13 && src.charCodeAt(i + 1) === 10) ++i;
      end();
      if (i + 1 >= src.length) break;
    }
    ++i;
  }
  if (titles === undefined) throw new Error(`${name} has no rows`);
  return tableOf(name, rows, titles.map((title, k) => ({ title, values: columns[k] })));
}

/** These rows as CSV, numbers in full; written in pieces, so that a million rows are never one string twice. */
export function tableCsv(table: ObjectTable, rows: Uint32Array, columns = table.columns): string[] {
  const field = (t: string) => (/[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);
  // A name is made fit for CSV once, however many rows have it.
  const names = columns.map((c) => (c.kind === "text" ? c.names.map(field) : undefined));
  const parts = [`${columns.map((c) => field(c.title)).join(",")}\n`];
  for (let from = 0; from < rows.length; from += 20000) {
    let part = "";
    for (let i = from; i < Math.min(rows.length, from + 20000); ++i) {
      const r = rows[i];
      part += `${columns.map((c, k) => (c.kind === "text" ? (c.codes[r] < 0 ? "" : names[k]![c.codes[r]]) : cellText(c, r))).join(",")}\n`;
    }
    parts.push(part);
  }
  return parts;
}

/** Each row of `ids` in `other`, or -1; the first of several with one id. */
export function matchIds(ids: BigUint64Array, other: BigUint64Array): Int32Array {
  const row = new Map<bigint, number>();
  for (let i = other.length - 1; i >= 0; --i) row.set(other[i], i);
  return Int32Array.from({ length: ids.length }, (_, i) => row.get(ids[i]) ?? -1);
}

/** A table with another's columns beside its own, matched by id; one of the same title is named after the other table. */
export function joined(table: ObjectTable, other: ObjectTable): ObjectTable {
  const [a, b] = [table.ids, other.ids];
  if (a === undefined || b === undefined) return table;
  const at = matchIds(a, b);
  if (at.every((r) => r < 0)) return table;
  const taken = new Set(table.columns.flatMap((c) => [c.key, queryName(c.title)]));
  const more = other.columns.flatMap((c): TableColumn[] => {
    if (c.key === other.idKey) return [];
    const twice = taken.has(c.key) || taken.has(queryName(c.title));
    const name = { key: `${other.name}/${c.key}`, title: twice ? `${c.title} (${other.name})` : c.title, ...(c.description ? { description: c.description } : {}) };
    if (c.kind === "text") return [{ ...name, kind: "text", names: c.names, codes: at.map((r) => (r < 0 ? -1 : c.codes[r])) }];
    if (c.kind === "id") return [{ ...name, kind: "text", ...codesOf(Array.from(at, (r) => (r < 0 ? "" : String(c.values[r])))) }];
    return [{ ...name, kind: "number", ...(c.unit ? { unit: c.unit } : {}), values: Float64Array.from(at, (r) => (r < 0 ? NaN : c.values[r])) }];
  });
  const place = table.place ?? (other.place && { ...other.place, x: `${other.name}/${other.place.x}`, y: `${other.name}/${other.place.y}`, ...(other.place.z ? { z: `${other.name}/${other.place.z}` } : {}) });
  return new ObjectTable(table.name, table.rows, [...table.columns, ...more], table.idKey, place);
}

const codesOf = (values: string[]) => {
  const { codes, names } = textColumn("", "", values);
  return { codes, names };
};
