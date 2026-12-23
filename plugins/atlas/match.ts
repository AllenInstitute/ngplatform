/**
 * Which lookup table a label image was made with, from the values in it.
 *
 * Values alone rarely say: every atlas numbered from 1 shares its small
 * values with every other, and FreeSurfer's table names nearly every number
 * up to 255.  So a table is called clear only with evidence besides its
 * having the values:
 *
 * - its left and right names lie on opposite sides of the image (they
 *   would not, were the names another atlas's); or
 * - the values are ones few numbers would hit by chance (1000 to 2035, say,
 *   in a table that names a small part of the numbers up to there).
 *
 * A table whose left and right names are mixed over the image is left out,
 * and so is one numbered 1 to N of which the image has half or less.
 * Tables that give the image's values the same names (FreeSurfer's whole
 * table and its aparc+aseg part) count as one.  Pure functions, no DOM.
 */
import type { LookupTable } from "@ngplatform/sdk";
import { nameSide } from "./hierarchy.js";

/** A value's voxels in the image: how many, and the sums of their positions. */
export interface ValueStats {
  count: number;
  sum: readonly [number, number, number];
}

export interface Candidate {
  url: string;
  title: string;
  table: LookupTable;
}

export interface Fit {
  url: string;
  title: string;
  /** The names it gives. */
  names: Map<bigint, string>;
  /** The image's values it names, of how many. */
  matched: number;
  values: number;
  /** The part of the labelled voxels it names, 0 to 1. */
  voxels: number;
  /** Its labels that are in the image, of how many (the background aside). */
  used: number;
  entries: number;
  /** Whether something besides the values says it is this table (see the top of this file). */
  clear: boolean;
  /** Left and right names on their own sides, of how many; undefined with too few to tell. */
  sides?: { apart: number; of: number };
  /** Other tables giving the image's values the same names. */
  same: string[];
}

export interface Match {
  /** The tables that fit, the likeliest first. */
  fits: Fit[];
  /** The best of those that do not: how far it was from fitting. */
  nearest?: { title: string; matched: number };
  /** The image's values, the background aside. */
  values: number;
  /** They are 1 to N with few gaps, as in any atlas numbered from 1. */
  run: boolean;
}

/** Fewer values than this say nothing of an atlas: a mask, a few objects. */
export const FEWEST_VALUES = 3;

/** Sided labels needed to tell whether left and right lie apart. */
const FEWEST_SIDED = 12;

/** How many sided labels lie on their own side, along the axis that parts them best (the image's axes need not be named). */
function sidesApart(names: Map<bigint, string>, image: ReadonlyMap<bigint, ValueStats>): { apart: number; of: number } | undefined {
  const left: number[][] = [];
  const right: number[][] = [];
  for (const [v, name] of names) {
    const side = nameSide(name)?.side;
    const s = image.get(v);
    if (side === undefined || s === undefined || s.count === 0) continue;
    (side === "left" ? left : right).push(s.sum.map((x) => x / s.count));
  }
  if (left.length < 4 || right.length < 4 || left.length + right.length < FEWEST_SIDED) return undefined;
  let best = 0;
  for (let k = 0; k < 3; ++k) {
    const mean = (list: number[][]) => list.reduce((a, c) => a + c[k], 0) / list.length;
    const l = mean(left);
    const r = mean(right);
    const middle = (l + r) / 2;
    const own = (list: number[][], below: boolean) => list.filter((c) => (below ? c[k] < middle : c[k] > middle)).length;
    best = Math.max(best, own(left, l < r) + own(right, r < l));
  }
  return { apart: best, of: left.length + right.length };
}

/** Whether a list of numbers is 1 to its largest with at most a fifth missing. */
const isRun = (count: number, max: number) => max > 0 && count / max >= 0.8;

/** How many of an address's or a name's words are in a table's id ("7Networks", "100Parcels"). */
function hinted(id: string, text: string): number {
  const words = id.replace(/^lut:\/\//, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  return words.filter((w) => new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test(text)).length;
}

/**
 * The tables that fit an image's values.  `hint` is the layer's name and
 * address: it only orders tables that fit equally.
 */
export function matchTables(image: ReadonlyMap<bigint, ValueStats>, tables: readonly Candidate[], hint = ""): Match {
  const values = [...image.keys()].filter((v) => v !== 0n);
  const max = values.reduce((m, v) => Math.max(m, Number(v)), 0);
  const run = isRun(values.length, max);
  const out: Match = { fits: [], values: values.length, run };
  if (values.length < FEWEST_VALUES) return out;
  const total = values.reduce((n, v) => n + image.get(v)!.count, 0);
  const text = hint.toLowerCase();
  const fits: Fit[] = [];
  for (const { url, title, table } of tables) {
    const all = new Map(table.entries.filter((e) => e.value !== 0n).map((e) => [e.value, e.name]));
    const names = new Map<bigint, string>();
    let voxels = 0;
    for (const v of values) {
      const name = all.get(v);
      if (name === undefined) continue;
      names.set(v, name);
      voxels += image.get(v)!.count;
    }
    voxels /= total;
    const matched = names.size;
    const share = matched / values.length;
    if (matched > (out.nearest?.matched ?? 0)) out.nearest = { title, matched };
    // Half the values and most of the voxels, at least: a coarser level averaged from a finer one has values of its own along the borders.
    if (share < 0.5 || voxels < 0.8) continue;
    const largest = [...all.keys()].reduce((m, v) => Math.max(m, Number(v)), 0);
    // A list from 1 to N, or an image that is: the image has most of the atlas, or it is another's.
    if ((run || isRun(all.size, largest)) && matched / all.size <= 0.5) continue;
    const sides = sidesApart(names, image);
    if (sides !== undefined && sides.apart / sides.of < 0.8) continue;
    // The chance that as many numbers picked up to the image's largest would all be in the table.
    const density = [...all.keys()].filter((v) => Number(v) <= max).length / max;
    const rare = density ** matched < 1e-3 && !run;
    const clear = share >= 0.95 && voxels >= 0.95 && (rare || (sides !== undefined && sides.apart / sides.of >= 0.9));
    fits.push({ url, title, names, matched, values: values.length, voxels, used: matched, entries: all.size, clear, sides, same: [] });
  }
  fits.sort((a, b) => Number(b.clear) - Number(a.clear) || b.matched - a.matched || hinted(b.url, text) - hinted(a.url, text) || b.used / b.entries - a.used / a.entries);
  // A clear one leaves those that only have the values out.
  for (const f of fits[0]?.clear ? fits.filter((g) => g.clear) : fits) {
    const as = out.fits.find((g) => g.matched === f.matched && [...f.names].every(([v, name]) => g.names.get(v) === name));
    if (as === undefined) out.fits.push(f);
    else as.same.push(f.title);
  }
  return out;
}
