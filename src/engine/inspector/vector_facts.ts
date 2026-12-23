/**
 * What a layer of vectors (points, lines, streamlines, neurons, graphs,
 * meshes) is, in words: what to call its objects, how many there are, the
 * values they carry and the level of detail drawn now.  Only what the layer
 * gives; what it does not is left out.  Pure text: tested in Node.
 */

/** What the card calls one of the layer's objects, and several. */
export interface Nouns {
  one: string;
  many: string;
}

const NOUNS: Record<string, Nouns> = {
  streamline: { one: "streamline", many: "streamlines" },
  line: { one: "line", many: "lines" },
  polyline: { one: "line", many: "lines" },
  skeleton: { one: "skeleton", many: "skeletons" },
  graph: { one: "graph", many: "graphs" },
  mesh: { one: "mesh", many: "meshes" },
};

/** The names for a store's kind of geometry; a skeleton read from an SWC file is a neuron, a point its own object only where each is one. */
export function nounsOf(kind: string, source: string, objectPerPoint: boolean): Nouns {
  if (kind === "skeleton" && /\.swc\b/i.test(source)) return { one: "neuron", many: "neurons" };
  if (kind === "point_cloud") return objectPerPoint ? { one: "point", many: "points" } : { one: "object", many: "objects" };
  return NOUNS[kind] ?? { one: "object", many: "objects" };
}

/** A pyramid's level: its own number in the store (0 the finest) and how many points it draws, when the store says. */
export interface LevelFact {
  index: number;
  points?: number;
}

export interface VectorFacts {
  nouns: Nouns;
  /** The objects the store lists; undefined while they are read, or without an object index. */
  objects?: number;
  /** Each point is an object of its own. */
  objectPerPoint: boolean;
  /** Names of the values held for each point, and for each object. */
  pointValues: readonly string[];
  objectValues: readonly string[];
  levels: readonly LevelFact[];
  /** The levels (their numbers) drawn now in the sections and in the 3-D view. */
  drawn: { sections: readonly number[]; view3d: readonly number[] };
}

const count = (n: number) => n.toLocaleString("en-GB");
const counted = (n: number, { one, many }: Nouns) => `${count(n)} ${n === 1 ? one : many}`;
/** Names as a list, or how many past four. */
const listed = (names: readonly string[]) => (names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "3,900 streamlines, 273,000 points". */
export function whatItIs(f: VectorFacts): string {
  const points = f.levels[0]?.points;
  const parts: string[] = [];
  if (f.objects !== undefined) parts.push(counted(f.objects, f.nouns));
  if (points !== undefined && !(f.objectPerPoint && f.objects === points)) parts.push(counted(points, { one: "point", many: "points" }));
  return parts.length > 0 ? parts.join(", ") : capital(f.nouns.many);
}

/** "FA at each point; bundle and length of each streamline"; undefined without values. */
export function valuesHeld(f: VectorFacts): string | undefined {
  const parts: string[] = [];
  if (f.pointValues.length > 0) parts.push(`${listed(f.pointValues)} at each point`);
  if (f.objectValues.length > 0) parts.push(`${listed(f.objectValues)} of each ${f.nouns.one}`);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** One view's levels: "level 0, the finest", "level 1 (25% of the points)", "levels 0 to 2". */
function levelWords(drawn: readonly number[], levels: readonly LevelFact[]): string {
  const [lo, hi] = [Math.min(...drawn), Math.max(...drawn)];
  if (lo !== hi) return `levels ${lo} to ${hi}`;
  if (lo === levels[0].index) return `level ${lo} (the finest)`;
  const [all, own] = [levels[0].points, levels.find((l) => l.index === lo)?.points];
  if (!all || own === undefined) return `level ${lo}`;
  const share = (100 * own) / all;
  return `level ${lo} (${share < 1 ? "under 1" : Math.round(share)}% of the points)`;
}

/** What the views draw now: at full detail, or which of the store's levels; undefined where nothing is drawn. */
export function levelDrawn(f: VectorFacts): string | undefined {
  const { sections, view3d } = f.drawn;
  const all = [...sections, ...view3d];
  if (all.length === 0 || f.levels.length === 0) return undefined;
  if (f.levels.length === 1) return "Drawn at full detail";
  const of = `of ${f.levels.length} levels`;
  const words = [sections, view3d].map((d) => (d.length > 0 ? levelWords(d, f.levels) : undefined));
  const said = words[0] === undefined || words[1] === undefined || words[0] === words[1] ? `Drawing ${words[0] ?? words[1]}, ${of}` : `Drawing ${words[0]} in the sections and ${words[1]} in 3-D, ${of}`;
  return Math.max(...all) > f.levels[0].index ? `${said}. Zoom in for more` : said;
}

/** Which objects show: all, those picked, or none. */
export function whatShows(nouns: Nouns, total: number | undefined, picked: number, allWhenNone: boolean): string {
  if (picked > 0) return total === undefined ? `${counted(picked, nouns)} picked` : `${count(picked)} of ${counted(total, nouns)} picked`;
  if (!allWhenNone) return `None: no ${nouns.one} is picked`;
  return total === undefined ? `All ${nouns.many}` : total === 1 ? `The one ${nouns.one}` : `All ${counted(total, nouns)}`;
}

/** A value for a readout: four figures. */
export function figure(v: number): string {
  if (!Number.isFinite(v)) return "–";
  if (Number.isInteger(v) && Math.abs(v) < 1e7) return String(v);
  return String(Number(v.toPrecision(4)));
}

/** How many of `values` lie in each of `bins` equal parts of [lo, hi]. */
export function binCounts(values: ArrayLike<number>, lo: number, hi: number, bins: number): number[] {
  const out = new Array<number>(bins).fill(0);
  const scale = bins / (hi - lo || 1);
  for (let i = 0; i < values.length; ++i) {
    const v = values[i];
    if (v >= lo && v <= hi) ++out[Math.min(bins - 1, Math.floor((v - lo) * scale))];
  }
  return out;
}
