/** Where the network is looked at from: flat (a middle and a zoom) or round a middle in 3-D.  Lengths are the layout's. Pure. */
export type Vec3 = [number, number, number];

export interface Camera {
  dimensions: 2 | 3;
  middle: Vec3;
  /** Screen pixels to one unit, at the middle. */
  zoom: number;
  /** 3-D: turned round the vertical, then tipped (radians). */
  turn: number;
  tip: number;
  /** 3-D: the angle seen from top to bottom (degrees). */
  field: number;
}

export const camera = (dimensions: 2 | 3): Camera => ({ dimensions, middle: [0, 0, 0], zoom: 1, turn: 0.5, tip: 0.35, field: 40 });

export interface Sight {
  /** Layout to clip, column by column. */
  matrix: Float32Array;
  /** Pixels a unit is at clip w = 1. */
  pixels: number;
  right: Vec3;
  up: Vec3;
  /** Towards the eye. */
  back: Vec3;
  width: number;
  height: number;
}

/** What the camera sees in a view of this many pixels. */
export function sight(c: Camera, width: number, height: number): Sight {
  if (c.dimensions === 2) {
    const [sx, sy] = [(2 * c.zoom) / width, (2 * c.zoom) / height];
    return { matrix: Float32Array.of(sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 0, 0, -c.middle[0] * sx, -c.middle[1] * sy, 0, 1), pixels: c.zoom, right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, 1], width, height };
  }
  const [ct, st, cp, sp] = [Math.cos(c.turn), Math.sin(c.turn), Math.cos(c.tip), Math.sin(c.tip)];
  const right: Vec3 = [ct, 0, -st];
  const back: Vec3 = [st * cp, sp, ct * cp];
  const up: Vec3 = [-st * sp, cp, -ct * sp];
  const focal = height / 2 / Math.tan((c.field * Math.PI) / 360);
  const far = focal / c.zoom;
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // Everything from a hundredth of the way to the middle, to far behind it.
  const [near, end] = [far / 100, far * 100];
  const [a, b] = [(near + end) / (near - end), (2 * near * end) / (near - end)];
  const [fx, fy] = [(2 * focal) / width, (2 * focal) / height];
  const [ex, ey, ez] = [-dot(right, c.middle), -dot(up, c.middle), -dot(back, c.middle) - far];
  const m = new Float32Array(16);
  for (let k = 0; k < 3; ++k) {
    m[4 * k] = fx * right[k];
    m[4 * k + 1] = fy * up[k];
    m[4 * k + 2] = a * back[k];
    m[4 * k + 3] = -back[k];
  }
  m[12] = fx * ex;
  m[13] = fy * ey;
  m[14] = a * ez + b;
  m[15] = -ez;
  return { matrix: m, pixels: focal, right, up, back, width, height };
}

/** Where a place is in the view (pixels from its top left), and its clip w (how far away it is in 3-D); behind the eye w is below 0. */
export function project(s: Sight, x: number, y: number, z: number): [number, number, number] {
  const m = s.matrix;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const u = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
  const v = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
  return [((u + 1) / 2) * s.width, ((1 - v) / 2) * s.height, w];
}

/** The place under a pixel, as far away as `at` is. */
export function under(s: Sight, px: number, py: number, at: Vec3): Vec3 {
  const [x, y, w] = project(s, ...at);
  const per = w / s.pixels;
  const [dx, dy] = [(px - x) * per, (y - py) * per];
  return [0, 1, 2].map((k) => at[k] + s.right[k] * dx + s.up[k] * dy) as Vec3;
}

export function moved(c: Camera, dx: number, dy: number, s: Sight): Camera {
  return { ...c, middle: [0, 1, 2].map((k) => c.middle[k] - (s.right[k] * dx - s.up[k] * dy) / c.zoom) as Vec3 };
}

export function turned(c: Camera, dx: number, dy: number): Camera {
  return { ...c, turn: c.turn - dx * 0.008, tip: Math.min(1.55, Math.max(-1.55, c.tip + dy * 0.008)) };
}

/** Closer by a factor; what is under the pixel stays there. */
export function closer(c: Camera, factor: number, px: number, py: number, s: Sight): Camera {
  const zoom = Math.min(1e4, Math.max(1e-4, c.zoom * factor));
  const at = under(s, px, py, c.middle);
  const part = 1 - c.zoom / zoom;
  return { ...c, zoom, middle: c.middle.map((m, k) => m + (at[k] - m) * part) as Vec3 };
}

/** The camera that shows these points (all of them without `rows`), with a margin as a part of the view. */
export function fitted(c: Camera, positions: Float32Array, width: number, height: number, margin = 0.1, rows?: ArrayLike<number>): Camera {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const n = rows?.length ?? positions.length / 3;
  for (let i = 0; i < n; ++i) {
    const p = 3 * (rows === undefined ? i : rows[i]);
    for (let k = 0; k < 3; ++k) {
      lo[k] = Math.min(lo[k], positions[p + k]);
      hi[k] = Math.max(hi[k], positions[p + k]);
    }
  }
  if (n === 0) return c;
  const middle = lo.map((v, k) => (v + hi[k]) / 2) as Vec3;
  const room = 1 - 2 * margin;
  if (c.dimensions === 2) return { ...c, middle, zoom: Math.min((width * room) / Math.max(20, hi[0] - lo[0]), (height * room) / Math.max(20, hi[1] - lo[1])) };
  let far = 10;
  for (let i = 0; i < n; ++i) {
    const p = 3 * (rows === undefined ? i : rows[i]);
    far = Math.max(far, Math.hypot(positions[p] - middle[0], positions[p + 1] - middle[1], positions[p + 2] - middle[2]));
  }
  // The ball round them, seen from outside it.
  const half = Math.atan(Math.tan((c.field * Math.PI) / 360) * Math.min(1, width / height) * room);
  const away = far / Math.sin(half);
  return { ...c, middle, zoom: height / 2 / Math.tan((c.field * Math.PI) / 360) / away };
}

/** Between two cameras, for a move that can be followed. */
export function between(a: Camera, b: Camera, t: number): Camera {
  const f = t * t * (3 - 2 * t);
  const mix = (x: number, y: number) => x + (y - x) * f;
  return { ...b, zoom: Math.exp(mix(Math.log(a.zoom), Math.log(b.zoom))), middle: a.middle.map((v, k) => mix(v, b.middle[k])) as Vec3, turn: mix(a.turn, b.turn), tip: mix(a.tip, b.tip) };
}
