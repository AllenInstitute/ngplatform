/**
 * A section straightened along a line through space: its length along one
 * side, the image across the line along the other.  Places are in
 * millimetres.  The line is taken as drawn (straight from point to point),
 * so a length along the picture is the length along the line.  The way
 * across turns with the line and never about it (a rotation-minimising
 * frame, by the double reflection of Wang and others, 2008), so nothing in
 * the picture is twisted that is not in the image.  Pure.
 */
export type Vec3 = [number, number, number];

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const plus = (a: Vec3, b: Vec3, s: number): Vec3 => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
const size = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => {
  const n = size(a);
  return n > 0 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
};

export class Line {
  /** The points, those in one place taken once. */
  readonly points: Vec3[];
  /** How far along the line each point is. */
  private readonly far: number[] = [0];

  constructor(points: Vec3[]) {
    this.points = points.filter((p, i) => i === 0 || size(sub(p, points[i - 1])) > 0);
    for (let i = 1; i < this.points.length; ++i) this.far.push(this.far[i - 1] + size(sub(this.points[i], this.points[i - 1])));
  }

  get length(): number {
    return this.far[this.far.length - 1];
  }

  /** The place `s` along it; before its start and past its end, its ends. */
  at(s: number): Vec3 {
    const { far, points } = this;
    if (points.length === 1 || s <= 0) return points[0];
    if (s >= this.length) return points[points.length - 1];
    let lo = 0;
    let hi = far.length - 1;
    while (hi - lo > 1) {
      const middle = (lo + hi) >> 1;
      if (far[middle] <= s) lo = middle;
      else hi = middle;
    }
    return plus(points[lo], sub(points[hi], points[lo]), (s - far[lo]) / (far[hi] - far[lo]));
  }
}

/**
 * The direction the line bends about: normal to the plane it lies nearest
 * (the sum of its triangles about its middle, so exact for a line drawn in
 * one section); for a straight one, the axis it is most square to.
 */
export function bendsAbout(line: Line): Vec3 {
  const { points } = line;
  const along = unit(sub(points[points.length - 1], points[0]));
  // The least spread about the middle, by the scatter's smallest eigenvector: found with the two directions of most spread.
  const middle = points.reduce<Vec3>((m, p) => plus(m, p, 1 / points.length), [0, 0, 0]);
  const scatter = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const p of points) {
    const d = sub(p, middle);
    for (let r = 0; r < 3; ++r) for (let c = 0; c < 3; ++c) scatter[3 * r + c] += d[r] * d[c];
  }
  const times = (v: Vec3): Vec3 => [0, 1, 2].map((r) => scatter[3 * r] * v[0] + scatter[3 * r + 1] * v[1] + scatter[3 * r + 2] * v[2]) as Vec3;
  const most = (start: Vec3, without?: Vec3): Vec3 => {
    let v = start;
    for (let i = 0; i < 200; ++i) {
      if (without !== undefined) v = plus(v, without, -dot(v, without));
      const next = times(unit(v));
      if (!(size(next) > 0)) return [0, 0, 0];
      v = unit(next);
    }
    return without === undefined ? v : unit(plus(v, without, -dot(v, without)));
  };
  const first = most(size(along) > 0 ? along : [1, 0.7, 0.4]);
  const starts: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const others = starts.map((s) => most(s, first));
  const spread = (v: Vec3) => (size(v) > 0 ? dot(v, times(v)) : 0);
  const second = others.reduce((a, b) => (spread(b) > spread(a) ? b : a));
  // Bent by less than a ten-thousandth of its length is straight.
  if (spread(second) > 1e-8 * spread(first)) {
    const normal = unit(cross(first, second));
    // The same way up as the axis it is nearest.
    const k = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
    return normal[k] < 0 ? [-normal[0], -normal[1], -normal[2]] : normal;
  }
  const k = [2, 1, 0].reduce((a, b) => (Math.abs(first[b]) < Math.abs(first[a]) - 1e-6 ? b : a));
  return starts[k];
}

export interface Straightened {
  /** Pixels along the line and across it. */
  columns: number;
  rows: number;
  /** Millimetres from one pixel to the next, along and across. */
  along: number;
  across: number;
  /** Each pixel's place, a row at a time from the top, x y z. */
  places: Float64Array;
}

/**
 * The places of a straightened section's pixels: `width` across, a pixel
 * every `step` (along, the nearest that ends exactly at the line's end),
 * turned `turn` degrees about the line from the plane it bends in.  The
 * direction of the line is taken over `ease` round each place, so that the
 * picture does not break at a corner between two of its points.
 */
export function straightenAlong(line: Line, { step, width, turn, ease }: { step: number; width: number; turn: number; ease: number }): Straightened {
  const { length } = line;
  if (!(length > 0)) throw new Error("the line has no length");
  const columns = Math.max(2, Math.round(length / step) + 1);
  // An odd number: the line itself is the middle row.
  const half = Math.max(1, Math.round(width / 2 / step));
  const rows = 2 * half + 1;
  const along = length / (columns - 1);
  const h = Math.max(ease / 2, along / 2);
  const places = new Float64Array(3 * columns * rows);
  const ways: Vec3[] = [];
  for (let i = 0; i < columns; ++i) {
    const s = i * along;
    const way = unit(sub(line.at(Math.min(length, s + h)), line.at(Math.max(0, s - h))));
    // Turning straight back within the window: the way it had.
    ways.push(size(way) > 0 ? way : (ways[i - 1] ?? unit(sub(line.points[1], line.points[0]))));
  }
  const about = bendsAbout(line);
  let normal = unit(plus(about, ways[0], -dot(about, ways[0])));
  if (!(size(normal) > 1e-6)) normal = unit(cross(ways[0], Math.abs(ways[0][0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const angle = (turn * Math.PI) / 180;
  for (let i = 0; i < columns; ++i) {
    const p = line.at(i * along);
    if (i > 0) {
      // Double reflection: in the plane halfway between the places, then in the one halfway between the directions.
      const v1 = sub(p, line.at((i - 1) * along));
      const c1 = dot(v1, v1);
      if (c1 > 0) {
        const nl = plus(normal, v1, (-2 / c1) * dot(v1, normal));
        const tl = plus(ways[i - 1], v1, (-2 / c1) * dot(v1, ways[i - 1]));
        const v2 = sub(ways[i], tl);
        const c2 = dot(v2, v2);
        normal = c2 > 0 ? plus(nl, v2, (-2 / c2) * dot(v2, nl)) : nl;
        normal = unit(plus(normal, ways[i], -dot(normal, ways[i])));
      }
    }
    // Across, in the plane the line bends in, then turned about the line.
    const flat = cross(normal, ways[i]);
    const over: Vec3 = [0, 1, 2].map((k) => Math.cos(angle) * flat[k] + Math.sin(angle) * normal[k]) as Vec3;
    for (let r = 0; r < rows; ++r) {
      const at = 3 * (r * columns + i);
      const d = (half - r) * step;
      for (let k = 0; k < 3; ++k) places[at + k] = p[k] + d * over[k];
    }
  }
  return { columns, rows, along, across: step, places };
}
