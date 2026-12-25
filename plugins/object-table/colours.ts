/** A table's column as colours: numbers through a colour map, names each in one of its own. Pure. */
import { colormapSamples, groupPalette } from "@ngplatform/sdk/colour_by";
import { counts, type ObjectTable, quantile, sortedValues, type TableColumn } from "@ngplatform/sdk/table";

/** Objects without a value. */
export const NONE: [number, number, number] = [110, 110, 110];

export interface Colouring {
  ids: BigUint64Array;
  rgb: Uint8Array;
}

const byte = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);

/** The numbers a colour map spans when none are said: from the 2nd to the 98th in a hundred, or all where those are one. */
export function spanOf(c: TableColumn): [number, number] {
  if (c.kind !== "number") return [0, 1];
  const s = sortedValues(c, Uint32Array.from({ length: c.values.length }, (_, i) => i));
  if (s.length === 0) return [0, 1];
  const [lo, hi] = [quantile(s, 0.02), quantile(s, 0.98)];
  return hi > lo ? [lo, hi] : s[s.length - 1] > s[0] ? [s[0], s[s.length - 1]] : [s[0], s[0] + 1];
}

export const mapSteps = (map: string, n = 256): [number, number, number][] => (colormapSamples(map, n) ?? colormapSamples("viridis", n)!).map((c) => c.map(byte) as [number, number, number]);

export const classColour = (k: number) => groupPalette(k).map(byte) as [number, number, number];

/** Each name's colour, the commonest first in the palette, so that a filter does not change them.  Classes given here keep theirs, however many objects each has. */
export function nameColours(c: Extract<TableColumn, { kind: "text" }>): [number, number, number][] {
  if (c.key.startsWith("class:")) return c.names.map((_n, k) => classColour(k));
  const out = c.names.map(() => NONE);
  const code = new Map(c.names.map((n, i) => [n, i]));
  let k = 0;
  for (const { name } of counts(c, Uint32Array.from({ length: c.codes.length }, (_, i) => i))) if (name !== "") out[code.get(name)!] = groupPalette(k++).map(byte) as [number, number, number];
  return out;
}

/** Every row's colour; undefined for a table without ids or a column that cannot be coloured by. */
export function colouring(table: ObjectTable, key: string, map: string, span?: [number, number]): Colouring | undefined {
  const c = table.column(key);
  const { ids } = table;
  if (ids === undefined || c === undefined || c.kind === "id") return undefined;
  const rgb = new Uint8Array(3 * table.rows);
  const put = (i: number, of: readonly number[]) => {
    rgb[3 * i] = of[0];
    rgb[3 * i + 1] = of[1];
    rgb[3 * i + 2] = of[2];
  };
  if (c.kind === "text") {
    const colours = nameColours(c);
    for (let i = 0; i < table.rows; ++i) put(i, c.codes[i] < 0 ? NONE : colours[c.codes[i]]);
    return { ids, rgb };
  }
  const steps = mapSteps(map);
  const [lo, hi] = span ?? spanOf(c);
  const scale = steps.length / (hi - lo);
  for (let i = 0; i < table.rows; ++i) {
    const v = c.values[i];
    put(i, v !== v ? NONE : steps[Math.min(steps.length - 1, Math.max(0, Math.floor((v - lo) * scale)))]);
  }
  return { ids, rgb };
}
