/**
 * Directions in words: "front–back, 25° up at the front" for a fibre
 * direction (which has no sign), from the sides each axis points to.
 * OME-Zarr may name them (an axis's anatomical `orientation`); when it does
 * not, x is taken as left to right, y as back to front and z as bottom to
 * top, as the app takes them everywhere.
 */

/** What the low and the high end of x, y and z are called. */
export type Sides = [Side, Side, Side];
export interface Side {
  neg: string;
  pos: string;
}

export const RAS_SIDES: Sides = [
  { neg: "left", pos: "right" },
  { neg: "back", pos: "front" },
  { neg: "bottom", pos: "top" },
];

/** Anatomical words with a plain one that means the same. */
const PLAIN: Record<string, string> = { anterior: "front", posterior: "back", superior: "top", inferior: "bottom" };

/** Pairs of sides with a name of their own; any other is named by its two ends. */
const PAIRS: Record<string, string> = { "left|right": "left–right", "back|front": "front–back", "bottom|top": "up–down" };

/** Which way something leans, towards a side. */
const TOWARDS: Record<string, string> = { left: "to the left", right: "to the right", front: "forward", back: "back", top: "up", bottom: "down" };

const OPPOSITE = ["left", "right", "back", "front", "bottom", "top"];

/** The sides an OME-Zarr image's axes name (each axis's `orientation`), when all three do; undefined otherwise. */
export function sidesOf(axes: { name?: unknown; orientation?: { type?: unknown; value?: unknown } }[]): Sides | undefined {
  const out = ["x", "y", "z"].map((name): Side | undefined => {
    const o = axes.find((a) => a.name === name)?.orientation;
    const m = typeof o?.value === "string" ? /^([a-z]+)-to-([a-z]+)$/.exec(o.value) : null;
    return m === null ? undefined : { neg: PLAIN[m[1]] ?? m[1], pos: PLAIN[m[2]] ?? m[2] };
  });
  return out.every((s) => s !== undefined) ? (out as Sides) : undefined;
}

/** An axis's name: "front–back". */
export function axisName(side: Side): string {
  return PAIRS[[side.neg, side.pos].sort().join("|")] ?? `${side.neg}–${side.pos}`;
}

/**
 * A direction without a sign, in words: the axis it is nearest to, and how
 * far it leans from it and where, seen at that axis's named end.  Leans
 * under 3 degrees are not said.
 */
export function directionWords(d: ArrayLike<number>, sides: Sides = RAS_SIDES): string {
  const n = Math.hypot(d[0], d[1], d[2]);
  if (!(n > 0)) return "none";
  const u = [d[0] / n, d[1] / n, d[2] / n];
  const main = [0, 1, 2].reduce((best, k) => (Math.abs(u[k]) > Math.abs(u[best]) + 1e-9 ? k : best), 0);
  const side = sides[main];
  const name = axisName(side);
  const lean = Math.round((Math.acos(Math.min(1, Math.abs(u[main]))) * 180) / Math.PI);
  if (lean < 3) return name;
  // Seen from the end that reads best: right, front or top.
  const end = OPPOSITE.indexOf(side.pos) % 2 === 1 || !OPPOSITE.includes(side.pos) ? side.pos : side.neg;
  const sign = (u[main] > 0) === (end === side.pos) ? 1 : -1;
  const across = Math.hypot(...u.filter((_, k) => k !== main));
  const leans = [0, 1, 2]
    .filter((k) => k !== main && Math.abs(u[k]) >= 0.4 * across)
    .sort((a, b) => Math.abs(u[b]) - Math.abs(u[a]))
    .map((k) => {
      const to = sign * u[k] > 0 ? sides[k].pos : sides[k].neg;
      return TOWARDS[to] ?? `towards ${to}`;
    });
  return `${name}, ${lean}° ${leans.join(" and ")} at the ${end}${OPPOSITE.includes(end) ? "" : " end"}`;
}

/** The side a direction points to most, one word ("right"). */
export function sideWord(d: ArrayLike<number>, sides: Sides = RAS_SIDES): string {
  const k = [0, 1, 2].reduce((best, i) => (Math.abs(d[i]) > Math.abs(d[best]) ? i : best), 0);
  return d[k] > 0 ? sides[k].pos : sides[k].neg;
}
