/**
 * The lookup table a label image is given when it has none of its own: the
 * one its values clearly fit (plugins/atlas/match.ts says which do, and how
 * surely), SynthSeg's and the Allen Institute's before any other.  Nothing
 * is given when two tables would name the same value differently, or when
 * only the values speak for a table: objects numbered from 1 fit many.
 *
 * Pure functions; ../ui/default_tables.ts reads the image and applies it.
 */

/** The tables tried first, in this order. */
export const DEFAULT_TABLES = ["lut://SynthSeg", "lut://AllenCCF2017"] as const;

const ALLEN = DEFAULT_TABLES[1];

/** Large regions of the Allen mouse atlas, by number: one of its annotation images has most of them. */
const ALLEN_REGIONS = [672, 382, 463, 726, 423, 56, 776, 795, 128, 4, 302, 961, 507, 159, 362, 718, 733].map(BigInt);

/**
 * Whether an image may be the Allen mouse atlas, so that its table is worth
 * fetching from the Allen Institute: it is not asked for on account of
 * other images.
 */
export function mayBeAllen(values: ReadonlySet<bigint> | ReadonlyMap<bigint, unknown>): boolean {
  let most = 0n;
  for (const v of values.keys()) if (v > most) most = v;
  // Objects numbered from 1 have these numbers too.
  if (BigInt(values.size) * 5n >= most * 4n) return false;
  return ALLEN_REGIONS.filter((v) => values.has(v)).length >= ALLEN_REGIONS.length / 2;
}

/** A table that fits, as `matchTables` gives it. */
export interface FittingTable {
  url: string;
  title: string;
  names: ReadonlyMap<bigint, string>;
  clear: boolean;
}

/** The table to give, of those that fit (likeliest first); undefined when none is sure. */
export function defaultTable(fits: readonly FittingTable[]): { url: string; title: string } | undefined {
  const clear = fits.filter((f) => f.clear);
  if (clear.length === 0) return undefined;
  const [first, ...rest] = clear;
  // A smaller table with the same names is no rival (SynthSeg's beside FreeSurfer's).
  if (rest.some((f) => [...f.names].some(([v, name]) => first.names.has(v) && first.names.get(v) !== name))) return undefined;
  return { url: first.url, title: first.title };
}

/** The catalogue with the default tables first, so that of tables that fit alike one of them is the one named. */
export function defaultsFirst<T extends { url: string }>(tables: readonly T[]): T[] {
  const rank = (t: T) => {
    const i = (DEFAULT_TABLES as readonly string[]).indexOf(t.url);
    return i === -1 ? DEFAULT_TABLES.length : i;
  };
  return [...tables].sort((a, b) => rank(a) - rank(b));
}

export const isAllen = (url: string) => url === ALLEN;
