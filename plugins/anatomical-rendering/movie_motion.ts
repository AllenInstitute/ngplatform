/**
 * How a movie moves between its keyframes: one smooth curve for each thing that changes, through every keyframe at its
 * time without stopping there. The same as the render computer's (runner/ngplatform_render/motion.py, which says how
 * and why; both are checked against runner/tests/movie_motion.json).
 */
export type Vec = number[];

/** A cut whose normal turns further than this between two keyframes is two cuts: one leaves, the other comes. */
const SAME_CUT_DEGREES = 120;
/** A cut without an id is taken for the last keyframe's whose normal is within this of its own. */
const LIKE_CUT_DEGREES = 60;
/** Turns this near half a circle could go either way: they go on as the turn before them went. */
const HALF_TURN_DEGREES = 1;

const sub = (a: Vec, b: Vec): Vec => a.map((x, i) => x - b[i]);
const times = (a: Vec, k: number): Vec => a.map((x) => x * k);
const dot = (a: Vec, b: Vec): number => a.reduce((s, x, i) => s + x * b[i], 0);
const norm = (a: Vec): number => Math.hypot(...a);
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** How far along stretch `k` of so many: at rest where the movie starts and ends, as fast on one side of a keyframe as on the other. */
export function eased(u: number, k: number, stretches: number): number {
  if (stretches === 1) return u * u * (3 - 2 * u);
  const c = stretches === 2 ? 1.5 : 1;
  const start = (x: number) => x * x * (3 - c + (c - 2) * x);
  return k === 0 ? start(u) : k === stretches - 1 ? 1 - start(1 - u) : u;
}

/** The speed at a keyframe from the mean speeds before and after it: between them, never against either, at most three times the slower. */
function speedAt(before: Vec, after: Vec, h0: number, h1: number): Vec {
  const n0 = norm(before), n1 = norm(after);
  if (n0 === 0 || n1 === 0) return before.map(() => 0);
  let m = before.map((x, i) => (x * h1 + after[i] * h0) / (h0 + h1));
  for (const way of [times(before, 1 / n0), times(after, 1 / n1)]) m = sub(m, times(way, Math.min(0, dot(m, way))));
  const n = norm(m), most = 3 * Math.min(n0, n1);
  return n > most ? times(m, most / n) : m;
}

type Ends = [Vec, Vec] | undefined;

/** For each stretch, the speeds at its start and end, from every stretch's mean speed (undefined: not joined). */
function speeds(t: readonly number[], slopes: readonly (Vec | undefined)[]): Ends[] {
  const at = (i: number, own: Vec): Vec => {
    const a = slopes[i - 1], b = slopes[i];
    return i <= 0 || i >= slopes.length || a === undefined || b === undefined ? own : speedAt(a, b, t[i] - t[i - 1], t[i + 1] - t[i]);
  };
  return slopes.map((s, k) => (s === undefined ? undefined : [at(k, s), at(k + 1, s)]));
}

/** Numbers along the keyframes (each on its own; `together`: as one vector). Where a keyframe leaves them out, and between equal times, they hold. */
export class Track {
  private readonly slopes: (Vec | undefined)[];
  private readonly ends: Ends[];

  constructor(private readonly t: readonly number[], private readonly values: readonly (Vec | undefined)[], together = false) {
    this.slopes = values.slice(1).map((b, k) => {
      const a = values[k], h = t[k + 1] - t[k];
      return a !== undefined && b !== undefined && h > 0 && a.length === b.length ? times(sub(b, a), 1 / h) : undefined;
    });
    if (together) this.ends = speeds(t, this.slopes);
    else {
      const size = Math.max(0, ...values.map((v) => v?.length ?? 0));
      const each = Array.from({ length: size }, (_, i) => speeds(t, this.slopes.map((s) => (s && i < s.length ? [s[i]] : undefined))));
      this.ends = this.slopes.map((s, k) => s && [s.map((_, i) => each[i][k]![0][0]), s.map((_, i) => each[i][k]![1][0])]);
    }
  }

  /** The value `u` of the way along stretch `k`. */
  at(k: number, u: number): Vec | undefined {
    const s = this.slopes[k], e = this.ends[k];
    if (s === undefined || e === undefined) return u < 1 ? this.values[k] : this.values[k + 1];
    const h = this.t[k + 1] - this.t[k];
    return this.values[k]!.map((v, i) => v + h * (s[i] * u + (e[0][i] - s[i]) * u * (1 - u) ** 2 - (e[1][i] - s[i]) * u * u * (1 - u)));
  }
}

// ------------------------------------------------------------------ turning
// Quaternions as [x, y, z, w]; a turn as its axis times its angle.

function mul(a: Vec, b: Vec): Vec {
  const c = cross(a, b);
  return [a[3] * b[0] + b[3] * a[0] + c[0], a[3] * b[1] + b[3] * a[1] + c[1], a[3] * b[2] + b[3] * a[2] + c[2], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}

function exp(v: Vec): Vec {
  const angle = norm(v), k = angle < 1e-9 ? 0.5 : Math.sin(angle / 2) / angle;
  return [v[0] * k, v[1] * k, v[2] * k, Math.cos(angle / 2)];
}

/** The turn of a quaternion, by at most half a circle. */
function log(q: Vec): Vec {
  const p = q[3] < 0 ? times(q, -1) : q;
  const v = p.slice(0, 3), s = norm(v);
  return times(v, s < 1e-12 ? 2 : (2 * Math.atan2(s, p[3])) / s);
}

/** The orientation with these axes (right, up, back: unit, square to each other). */
export function quaternion(right: Vec, up: Vec, back: Vec): Vec {
  const m = (r: number, c: number) => [right, up, back][c][r];
  // The largest of the four parts first, so nothing is divided by a small number.
  const four = [1 + m(0, 0) - m(1, 1) - m(2, 2), 1 - m(0, 0) + m(1, 1) - m(2, 2), 1 - m(0, 0) - m(1, 1) + m(2, 2), 1 + m(0, 0) + m(1, 1) + m(2, 2)];
  const i = four.indexOf(Math.max(...four));
  let q: Vec;
  if (i === 3) q = [m(2, 1) - m(1, 2), m(0, 2) - m(2, 0), m(1, 0) - m(0, 1), four[3]];
  else {
    const j = (i + 1) % 3, k = (i + 2) % 3;
    q = [0, 0, 0, m(k, j) - m(j, k)];
    q[i] = four[i];
    q[j] = m(j, i) + m(i, j);
    q[k] = m(k, i) + m(i, k);
  }
  return times(q, 1 / norm(q));
}

/** Up and back of an orientation. */
export function axes(q: Vec): { up: Vec; back: Vec } {
  const [x, y, z, w] = times(q, 1 / norm(q));
  return { up: [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)], back: [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)] };
}

/** An orientation along the keyframes, by the shortest turn from each to the next. */
export class Turning {
  private readonly turns: Vec[];
  private readonly ends: Ends[];

  constructor(private readonly t: readonly number[], private readonly q: readonly Vec[]) {
    const turns = q.slice(1).map((b, k) => log(mul([-q[k][0], -q[k][1], -q[k][2], q[k][3]], b)));
    const half = turns.map((v) => Math.PI - norm(v) < (HALF_TURN_DEGREES * Math.PI) / 180);
    turns.forEach((v, k) => {
      if (!half[k]) return;
      // Half a circle: on the way of the turn before (or the first after that has one), else to the camera's left.
      const order = [...turns.keys()].filter((i) => i < k).reverse().concat([...turns.keys()].filter((i) => i > k && !half[i]));
      const other = order.find((i) => norm(turns[i]) > 1e-6);
      const along = other === undefined ? 0 : dot(v, turns[other]);
      const way = Math.abs(along) > 1e-9 ? along : Math.abs(v[1]) > 1e-6 ? v[1] : v[0] + v[2];
      if (way < 0) turns[k] = times(v, 1 - (2 * Math.PI) / norm(v));
    });
    this.turns = turns;
    this.ends = speeds(t, turns.map((v, k) => (t[k + 1] > t[k] ? times(v, 1 / (t[k + 1] - t[k])) : undefined)));
  }

  at(k: number, u: number): Vec {
    const e = this.ends[k];
    if (e === undefined) return u < 1 ? this.q[k] : this.q[k + 1];
    const h = this.t[k + 1] - this.t[k];
    const a = times(e[0], h / 3), b = times(e[1], h / 3);
    const mid = log(mul(mul(exp(times(a, -1)), exp(this.turns[k])), exp(times(b, -1))));
    return mul(mul(mul(this.q[k], exp(times(a, 1 - (1 - u) ** 3))), exp(times(mid, u * u * (3 - 2 * u)))), exp(times(b, u ** 3)));
  }
}

/** The point looked at along the keyframes, with the camera's distance from it: at a steady speed on screen, whatever the zoom does. */
export class Flight {
  private readonly log: Track;
  private readonly slopes: (Vec | undefined)[];
  private readonly ends: Ends[];

  constructor(private readonly t: readonly number[], private readonly targets: readonly Vec[], private readonly d: readonly number[]) {
    this.log = new Track(t, d.map((x) => [Math.log(x)]));
    this.slopes = d.slice(1).map((next, k) => {
      const h = t[k + 1] - t[k], r = Math.log(next / d[k]);
      return h > 0 ? times(sub(targets[k + 1], targets[k]), (Math.abs(r) > 1e-9 ? r / Math.expm1(r) : 1) / (h * d[k])) : undefined;
    });
    this.ends = speeds(t, this.slopes);
  }

  at(k: number, u: number): { target: Vec; distance: number } {
    const distance = Math.exp(this.log.at(k, u)![0]);
    const s = this.slopes[k], e = this.ends[k], a = this.targets[k], b = this.targets[k + 1];
    if (s === undefined || e === undefined) return { target: u < 1 ? a : b, distance };
    const r = Math.log(this.d[k + 1] / this.d[k]), h = this.t[k + 1] - this.t[k];
    const way = Math.abs(r) > 1e-9 ? Math.expm1(u * r) / Math.expm1(r) : u;
    const near = h * this.d[k] * Math.exp(u * r);
    return { target: a.map((x, i) => x + (b[i] - x) * way + near * ((e[0][i] - s[i]) * u * (1 - u) ** 2 - (e[1][i] - s[i]) * u * u * (1 - u))), distance };
  }
}

// ------------------------------------------------------------------ cuts and crops

export type Clip = [number, number, number, number];
export interface CropBox {
  id?: string;
  lo: number[];
  hi: number[];
  keep: boolean;
}

/**
 * What is the same thing in each keyframe: for each thing, its value at every keyframe (undefined where it is not). Told
 * by its id where the keyframes give one, else by `alike(last, now)`: how unlike two are (undefined: not the same).
 */
function followed<T>(ids: readonly (readonly (string | undefined)[] | undefined)[], items: readonly (readonly T[])[], alike: (last: T, now: T, named: boolean) => number | undefined): (T | undefined)[][] {
  const out: (T | undefined)[][] = [], names: (string | undefined)[] = [];
  items.forEach((now, i) => {
    const own = ids[i]?.length === now.length ? ids[i]! : now.map(() => undefined);
    const last = (t: number): T => out[t].slice(0, i).filter((x) => x !== undefined).at(-1)!;
    const taken = new Set<number>();
    let left: number[] = [];
    now.forEach((x, j) => {
      const t = own[j] === undefined ? -1 : names.findIndex((name, k) => name === own[j] && !taken.has(k) && alike(last(k), x, true) !== undefined);
      if (t < 0) return void left.push(j);
      taken.add(t);
      out[t].push(x);
    });
    const pairs = left.flatMap((j) => out.flatMap((_, t) => {
      const c = taken.has(t) || (own[j] !== undefined && names[t] !== undefined) ? undefined : alike(last(t), now[j], false);
      return c === undefined ? [] : [[c, Math.abs(t - j), t, j]];
    })).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
    for (const [, , t, j] of pairs) {
      if (taken.has(t) || !left.includes(j)) continue;
      taken.add(t);
      left = left.filter((x) => x !== j);
      out[t].push(now[j]);
    }
    for (const j of left) {
      out.push([...Array<undefined>(i).fill(undefined), now[j]]);
      names.push(own[j]);
      taken.add(out.length - 1);
    }
    out.forEach((x, t) => taken.has(t) || x.push(undefined));
  });
  return out;
}

/** The nearest keyframe that has a thing (the earlier of two as near). */
const nearest = (list: readonly unknown[], i: number): number =>
  list.flatMap((x, j) => (x === undefined ? [] : [j])).sort((a, b) => Math.abs(a - i) - Math.abs(b - i) || a - b)[0];

/** Clip planes ([n, d], keeping n·x + d >= 0) along the keyframes; one a keyframe does not have waits just outside the specimen, whose `corners` these are. */
export class Cuts {
  private readonly centre: Vec;
  private readonly tracks: { normal: Track; depth: Track }[];

  constructor(t: readonly number[], clips: readonly (readonly (readonly number[])[])[], ids: readonly (readonly string[] | undefined)[], private readonly corners: readonly Vec[]) {
    const centre = (this.centre = [0, 1, 2].map((a) => corners.reduce((s, c) => s + c[a], 0) / corners.length));
    const lo = [0, 1, 2].map((a) => Math.min(...corners.map((c) => c[a]))), hi = [0, 1, 2].map((a) => Math.max(...corners.map((c) => c[a])));
    const margin = 1e-3 * norm(sub(hi, lo));
    const plane = (c: readonly number[]): Vec => {
      const l = Math.hypot(c[0], c[1], c[2]), n = [c[0] / l, c[1] / l, c[2] / l];
      return [...n, c[3] / l + dot(n, centre)]; // how far the centre is within what is kept
    };
    const alike = (a: Vec, b: Vec, named: boolean) => {
      const degrees = (Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI;
      return degrees < (named ? SAME_CUT_DEGREES : LIKE_CUT_DEGREES) ? Math.round(degrees * 1000) / 1000 : undefined;
    };
    this.tracks = followed(ids, clips.map((cs) => cs.filter((c) => Math.hypot(c[0], c[1], c[2]) > 0).map(plane)), alike).map((cut) => {
      const whole = cut.map((c, i) => {
        if (c !== undefined) return c;
        const n = cut[nearest(cut, i)]!.slice(0, 3);
        return [...n, this.clear(n) + margin];
      });
      return { normal: new Track(t, whole.map((c) => c.slice(0, 3)), true), depth: new Track(t, whole.map((c) => [c[3]])) };
    });
  }

  /** How far out a cut with this normal is when it cuts nothing. */
  private clear(n: Vec): number {
    return Math.max(...this.corners.map((c) => -dot(sub(c, this.centre), n)));
  }

  at(k: number, u: number): Clip[] {
    return this.tracks.flatMap(({ normal, depth }) => {
      const v = normal.at(k, u)!, n = times(v, 1 / norm(v)), e = depth.at(k, u)![0];
      return e < this.clear(n) ? [[n[0], n[1], n[2], e - dot(n, this.centre)] as Clip] : [];
    });
  }
}

/** A box shut: on to the sides of the volume it reaches, else on to its middle. */
function closed(lo: Vec, hi: Vec): Vec {
  const across = [0, 1, 2].filter((a) => lo[a] <= 0 && hi[a] >= 1);
  const at = [0, 1, 2].map((a) => (across.includes(a) && (across.length < 3 || a > 0) ? undefined : hi[a] >= 1 ? 1 : lo[a] <= 0 ? 0 : (lo[a] + hi[a]) / 2));
  return [...at.map((x, a) => x ?? lo[a]), ...at.map((x, a) => x ?? hi[a])];
}

/** Crop boxes (fractions of the volume) along the keyframes, opening and closing where a keyframe has none. */
export class Crops {
  private readonly tracks: { keep: boolean; track: Track }[];

  constructor(t: readonly number[], boxes: readonly (readonly CropBox[])[]) {
    const keeps = boxes.map((bs) => bs.some((b) => b.keep));
    this.tracks = followed(boxes.map((bs) => bs.map((b) => b.id)), boxes, (a, b) => (a.keep === b.keep ? 0 : undefined)).map((box) => {
      const keep = box.find((b) => b !== undefined)!.keep;
      const values = box.map((b, i) => {
        const at = b ?? box[nearest(box, i)]!;
        if (b !== undefined) return [...at.lo, ...at.hi];
        return keep && !keeps[i] ? [0, 0, 0, 1, 1, 1] : closed(at.lo, at.hi);
      });
      return { keep, track: new Track(t, values) };
    });
  }

  at(k: number, u: number): CropBox[] {
    const out = this.tracks.map(({ keep, track }) => {
      const v = track.at(k, u)!;
      return { lo: v.slice(0, 3), hi: v.slice(3), keep };
    });
    // A box that keeps the whole volume crops nothing, nor do the others that keep.
    const whole = out.some((b) => b.keep && b.lo.every((x) => x <= 1e-9) && b.hi.every((x) => x >= 1 - 1e-9));
    return out.filter((b) => (b.keep ? !whole : b.hi.every((x, a) => x - b.lo[a] > 1e-9)));
  }
}
