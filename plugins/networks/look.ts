/** How a network is shown, as the link keeps it, and what that makes of each point and link.  Pure. */
import { find, type ObjectTable, parseQuery, type TableColumn } from "@ngplatform/sdk/table";
import { mapSteps, nameColours, NONE, spanOf } from "../object-table/colours.js";
import { FADED, HIDDEN, type LinkLook, type PointLook, SHAPES, type Shape, SHOWN, STYLE, type Style } from "./drawing.js";
import type { NetworkData } from "./network.js";
import { FORCES, type Forces } from "./simulation.js";

export interface ColourBy {
  /** A column; without one, `one`. */
  by?: string;
  one: string;
  map: string;
  span?: [number, number];
}
export interface SizeBy {
  by?: string;
  one: number;
  least: number;
  most: number;
}
/** What is asked of a table's rows. */
export interface Asked {
  query?: string;
  ranges?: Record<string, [number, number]>;
  picks?: Record<string, string[]>;
}

export interface Look {
  /** The files it came from, by name (the files are not in the link), and what their columns are. */
  files?: string[];
  /** Or the layer it came from, and which of its levels. */
  layer?: { name: string; level: number };
  columns?: { source?: string; target?: string; id?: string };
  dimensions: 2 | 3;
  /** Columns that say where the points are; with `still`, they stay there. */
  places?: { x: string; y: string; z?: string };
  forces: Forces;
  /** Steps until the forces are a hundredth of what they were; 0: they never fade. */
  steps: number;
  group?: string;
  /** Each link's own length, and strength, by a column of theirs. */
  linkLength?: string;
  colour: ColourBy;
  size: SizeBy;
  shape: { by?: string; all: Shape };
  image?: string;
  label?: string;
  /** Labels shown at once, the largest points first. */
  labels: number;
  groupLabels: boolean;
  linkColour: ColourBy;
  linkWidth: SizeBy;
  style: Omit<Style, "background">;
  points?: Asked;
  links?: Asked;
  /** What is not found, or not chosen, is not drawn at all. */
  hide: boolean;
  /** A click also chooses the point's neighbours. */
  neighbours: boolean;
  charts: string[];
  linkCharts: string[];
  legend: boolean;
}

const { background: _ground, ...style } = STYLE;
export const LOOK: Look = {
  dimensions: 2,
  forces: FORCES,
  steps: 600,
  colour: { one: "#6ea8fe", map: "viridis" },
  size: { by: "count:links", one: 6, least: 4, most: 24 },
  shape: { all: "circle" },
  labels: 30,
  groupLabels: false,
  linkColour: { one: "#8a8f98", map: "viridis" },
  linkWidth: { one: 1, least: 0.5, most: 6 },
  style,
  hide: false,
  neighbours: true,
  charts: [],
  linkCharts: [],
  legend: true,
};

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a link holds, over the defaults; a value of another kind than the default's is left out. */
export function readLook(saved: unknown): Look {
  const over = <T>(base: T, v: unknown): T => {
    if (!object(v) || !object(base)) return base;
    const out: Record<string, unknown> = { ...base };
    for (const [k, value] of Object.entries(v)) {
      const was = (base as Record<string, unknown>)[k];
      if (value === null) delete out[k];
      else if (was === undefined || (Array.isArray(was) && Array.isArray(value))) out[k] = value;
      else if (object(was)) out[k] = over(was, value);
      else if (typeof was === typeof value && (typeof value !== "number" || Number.isFinite(value))) out[k] = value;
    }
    return out as T;
  };
  const look = over(LOOK, saved);
  return { ...look, dimensions: look.dimensions === 3 ? 3 : 2, shape: { ...look.shape, all: SHAPES.includes(look.shape.all) ? look.shape.all : "circle" } };
}

/** The link keeps only what is not as it would be anyway. */
export function savedLook(look: Look): Record<string, unknown> {
  const less = (v: Record<string, unknown>, base: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, value] of Object.entries(v)) {
      const was = base[k];
      if (value === undefined || JSON.stringify(value) === JSON.stringify(was)) continue;
      out[k] = object(value) && object(was) ? less(value, was) : value;
    }
    // A default taken off is said, or it would come back.
    for (const k of Object.keys(base)) if (base[k] !== undefined && v[k] === undefined) out[k] = null;
    return out;
  };
  return less(look as unknown as Record<string, unknown>, LOOK as unknown as Record<string, unknown>);
}

export const rgb = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const v = m === null ? 0x888888 : parseInt(m[1], 16);
  return [v >> 16, (v >> 8) & 255, v & 255];
};

/** Text that is a colour in every row that has some: those colours are the points'. */
const HEX = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i;
const hexNames = (c: TableColumn): boolean => c.kind === "text" && c.names.length > 0 && c.names.every((n) => HEX.test(n));
const wide = (hex: string) => (hex.length === 4 ? `#${[...hex.slice(1)].map((x) => x + x).join("")}` : hex);

/** Each name's colour, or its own when the names are colours. */
export const namesColours = (c: Extract<TableColumn, { kind: "text" }>): [number, number, number][] => (hexNames(c) ? c.names.map((n) => rgb(wide(n))) : nameColours(c));

/** RGBA a row. */
export function colours(table: ObjectTable, rows: number, by: ColourBy): Uint8Array {
  const out = new Uint8Array(4 * rows);
  const put = (i: number, c: readonly number[]) => {
    out[4 * i] = c[0];
    out[4 * i + 1] = c[1];
    out[4 * i + 2] = c[2];
    out[4 * i + 3] = 255;
  };
  const c = table.column(by.by);
  if (c === undefined || c.kind === "id") {
    const one = rgb(by.one);
    for (let i = 0; i < rows; ++i) put(i, one);
  } else if (c.kind === "text") {
    const names = namesColours(c);
    for (let i = 0; i < rows; ++i) put(i, c.codes[i] < 0 ? NONE : names[c.codes[i]]);
  } else {
    const steps = mapSteps(by.map);
    const [lo, hi] = by.span ?? spanOf(c);
    for (let i = 0; i < rows; ++i) {
      const v = c.values[i];
      put(i, v !== v ? NONE : steps[Math.min(steps.length - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * steps.length)))]);
    }
  }
  return out;
}

/** A length a row: `one`, or from `least` to `most` as the column goes from its smallest to its largest; an area, for points, grows evenly. */
export function sizes(table: ObjectTable, rows: number, by: SizeBy, area: boolean): Float32Array {
  const out = new Float32Array(rows).fill(by.one);
  const c = table.column(by.by);
  if (c?.kind !== "number") return out;
  let [lo, hi] = [Infinity, -Infinity];
  for (const v of c.values) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
  if (!(hi > lo)) return out.fill(by.least);
  for (let i = 0; i < rows; ++i) {
    const v = c.values[i];
    const f = v !== v ? 0 : Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    out[i] = area ? Math.sqrt(by.least ** 2 + f * (by.most ** 2 - by.least ** 2)) : by.least + f * (by.most - by.least);
  }
  return out;
}

const asks = (a: Asked | undefined) => a !== undefined && ((a.query ?? "").trim() !== "" || Object.keys(a.ranges ?? {}).length > 0 || Object.keys(a.picks ?? {}).length > 0);

/** The rows asked for, or undefined when nothing is asked. */
export function asked(table: ObjectTable, a: Asked | undefined, but?: string): Uint32Array | undefined {
  if (a === undefined || !asks(a)) return undefined;
  const without = <T>(of: Record<string, T> = {}) => Object.fromEntries(Object.entries(of).filter(([k]) => k !== but));
  return find(table, { terms: parseQuery(a.query ?? ""), ranges: without(a.ranges), picks: without(a.picks) });
}

/** Whether each row is among those asked for and those chosen. */
export function states(rows: number, hide: boolean, ...among: (Uint32Array | undefined)[]): Uint8Array {
  const sets = among.filter((s) => s !== undefined);
  const out = new Uint8Array(rows);
  if (sets.length === 0) return out;
  const hits = new Uint8Array(rows);
  for (const s of sets) for (const r of s) ++hits[r];
  for (let i = 0; i < rows; ++i) out[i] = hits[i] === sets.length ? SHOWN : hide ? HIDDEN : FADED;
  return out;
}

export function pointLook(data: NetworkData, look: Look, state: Uint8Array, image: (name: string) => number): PointLook {
  const n = data.points.rows;
  const shapes = new Uint8Array(n).fill(SHAPES.indexOf(look.shape.all));
  const s = data.points.column(look.shape.by);
  if (s?.kind === "text") {
    // By name: a shape's own name is that shape, others take them in turn.
    const of = s.names.map((name, k) => (SHAPES.includes(name.toLowerCase() as Shape) ? SHAPES.indexOf(name.toLowerCase() as Shape) : k % SHAPES.length));
    for (let i = 0; i < n; ++i) if (s.codes[i] >= 0) shapes[i] = of[s.codes[i]];
  } else if (s?.kind === "number") for (let i = 0; i < n; ++i) if (s.values[i] === s.values[i]) shapes[i] = ((Math.floor(s.values[i]) % SHAPES.length) + SHAPES.length) % SHAPES.length;
  const images = new Int16Array(n).fill(-1);
  const pictures = data.points.column(look.image);
  if (pictures?.kind === "text") {
    const of = pictures.names.map(image);
    for (let i = 0; i < n; ++i) if (pictures.codes[i] >= 0) images[i] = of[pictures.codes[i]];
  }
  return { colours: colours(data.points, n, look.colour), sizes: sizes(data.points, n, look.size, true), shapes, images, state };
}

export function linkLook(data: NetworkData, look: Look, state: Uint8Array): LinkLook {
  const n = data.links.length / 2;
  return { colours: colours(data.linkTable, n, look.linkColour), widths: sizes(data.linkTable, n, look.linkWidth, false), state };
}

/** Each link's length as a multiple of the usual one, from a column: its values over their mean. */
export function linkLengths(data: NetworkData, key: string | undefined): Float32Array | undefined {
  const c = data.linkTable.column(key);
  if (c?.kind !== "number") return undefined;
  let [sum, n] = [0, 0];
  for (const v of c.values) if (v > 0 && Number.isFinite(v)) [sum, n] = [sum + v, n + 1];
  return n === 0 ? undefined : Float32Array.from(c.values, (v) => (v > 0 && Number.isFinite(v) ? (v * n) / sum : 1));
}
