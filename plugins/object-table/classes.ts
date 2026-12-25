/** Objects classed by example: a few are given a class by hand, and a forest learns from the table's numbers which class each of the others is. */
import { type NumberColumn, ObjectTable, queryName, type TableColumn } from "@ngplatform/sdk/table";
import { chances, grow, type Held, heldBack } from "../segmentation/forest.js";

/** What was said by hand: kept in the link. */
export interface Classes {
  names: string[];
  /** Each example's class (its place among the names), by the object's number. */
  examples: Record<string, number>;
  /** Columns not learnt from, by key. */
  without?: string[];
}
export interface Learnt {
  /** Each row's class. */
  codes: Uint8Array;
  /** The share of the trees that say so. */
  sure: Float64Array;
  held: Held;
  examples: number;
}

export const [LEARNT, SURE, GIVEN] = ["class:learnt", "class:sure", "class:given"];
export const MOST_CLASSES = 9;

/** The columns that can be learnt from: the numbers, but not where an object is. */
export function learnable(table: ObjectTable): NumberColumn[] {
  const { x, y, z } = table.place ?? {};
  return table.columns.filter((c): c is NumberColumn => c.kind === "number" && c.key !== x && c.key !== y && c.key !== z);
}

/** What a row is called among the examples: its object's number; its own where the table has none. */
export const exampleKey = (table: ObjectTable, row: number) => String(table.ids?.[row] ?? row);

/** The class given to each row, -1 for none. */
export function given(table: ObjectTable, { names, examples }: Classes): Int32Array {
  const out = new Int32Array(table.rows).fill(-1);
  if (Object.keys(examples).length === 0) return out;
  for (let i = 0; i < table.rows; ++i) {
    const k = examples[exampleKey(table, i)];
    if (k !== undefined && k < names.length) out[i] = k;
  }
  return out;
}

const PIECE = 20000;

/** Learns from the examples and classes every row, a piece at a time so that the page stays awake; undefined when there is nothing to tell apart, or it was stopped. */
export async function learn(table: ObjectTable, classes: Classes, stopped: () => boolean): Promise<Learnt | undefined> {
  const columns = learnable(table).filter((c) => !classes.without?.includes(c.key));
  const by = given(table, classes);
  const rows = Uint32Array.from([...by.keys()].filter((i) => by[i] >= 0));
  const C = columns.length;
  if (C === 0 || new Set(Array.from(rows, (i) => by[i])).size < 2) return undefined;
  const valuesOf = (n: number, row: (i: number) => number) => {
    const out = new Float32Array(n * C);
    columns.forEach(({ values }, c) => {
      for (let i = 0; i < n; ++i) out[i * C + c] = values[row(i)];
    });
    return out;
  };
  const K = classes.names.length;
  const said = Uint8Array.from(rows, (i) => by[i]);
  const forest = grow(valuesOf(rows.length, (i) => rows[i]), said, K);
  const codes = new Uint8Array(table.rows);
  const sure = new Float64Array(table.rows);
  for (let at = 0; at < table.rows; at += PIECE) {
    await new Promise((done) => setTimeout(done, 0));
    if (stopped()) return undefined;
    const n = Math.min(PIECE, table.rows - at);
    const p = chances(forest, valuesOf(n, (i) => at + i), n);
    for (let i = 0; i < n; ++i) {
      let best = 0;
      for (let k = 1; k < K; ++k) if (p[i * K + k] > p[i * K + best]) best = k;
      codes[at + i] = best;
      sure[at + i] = p[i * K + best];
    }
  }
  return { codes, sure, held: heldBack(forest, said), examples: rows.length };
}

/** The table with the classes beside the objects' numbers: the one given or learnt, how sure, and the one given. */
export function classed(table: ObjectTable, classes: Classes, learnt: Learnt | undefined): ObjectTable {
  const taken = new Set(table.columns.map((c) => queryName(c.title)));
  const title = (t: string) => (taken.has(queryName(t)) ? `${t} (here)` : t);
  const by = given(table, classes);
  const more: TableColumn[] = [{ key: GIVEN, title: title("Example"), kind: "text", codes: by, names: classes.names, description: "The class you gave it" }];
  if (learnt !== undefined) {
    more.unshift(
      { key: LEARNT, title: title("Class"), kind: "text", codes: Int32Array.from(learnt.codes, (k, i) => (by[i] >= 0 ? by[i] : k)), names: classes.names, description: "The class you gave it, else the one learnt from your examples" },
      { key: SURE, title: title("Sure"), kind: "number", values: learnt.sure, description: "The share of the forest's trees that say so: 1 is all of them. Sort by it to find those worth an example" },
    );
  }
  const own = table.columns.filter((c) => c.key === table.idKey);
  return new ObjectTable(table.name, table.rows, [...own, ...more, ...table.columns.filter((c) => c.key !== table.idKey)], table.idKey, table.place);
}
