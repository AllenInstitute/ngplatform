/**
 * How alike regions' time courses are, by nilearn's rules: what is taken
 * off each course first (its mean, a line, slow drifts as cosines, other
 * courses such as head movement), then correlation or partial correlation,
 * from the covariance as it is or shrunk (Ledoit and Wolf).  Pure.
 */

export interface Cleaning {
  /** Take a straight line off. */
  line: boolean;
  /** Take off drifts slower than this, in seconds; 0: none. */
  slower: number;
  /** Seconds between time points. */
  step: number;
  /** Courses to take off, each as long as the regions'. */
  others?: Float64Array[];
}

/** The cosines slower than `slower` seconds, for `n` points `step` seconds apart. */
export function drifts(n: number, slower: number, step: number): Float64Array[] {
  const order = slower > 0 ? Math.min(n - 1, Math.floor((2 * n * step) / slower)) : 0;
  return Array.from({ length: order }, (_, k) => Float64Array.from({ length: n }, (_, t) => Math.cos((Math.PI / n) * (t + 0.5) * (k + 1))));
}

const dot = (a: Float64Array, b: Float64Array) => {
  let s = 0;
  for (let i = 0; i < a.length; ++i) s += a[i] * b[i];
  return s;
};
const takeOff = (v: Float64Array, basis: Float64Array[]) => {
  // Twice: the first leaves rounding behind.
  for (let pass = 0; pass < 2; ++pass) {
    for (const b of basis) {
      const s = dot(v, b);
      for (let i = 0; i < v.length; ++i) v[i] -= s * b[i];
    }
  }
};

/** Each course cleaned, of mean 0 and SD 1 (n - 1); one that is flat, or has missing values, is all NaN. `left`: how many time points are left free. */
export function cleaned(courses: Float64Array[], how: Cleaning): { courses: Float64Array[]; left: number } {
  const n = courses[0]?.length ?? 0;
  const basis: Float64Array[] = [];
  const add = (v: Float64Array) => {
    const size = Math.sqrt(dot(v, v));
    if (!(size > 0)) return;
    takeOff(v, basis);
    const left = Math.sqrt(dot(v, v));
    // One that the others already make up adds nothing.
    if (!(left > 1e-9 * size)) return;
    basis.push(v.map((x) => x / left));
  };
  add(new Float64Array(n).fill(1));
  if (how.line) add(Float64Array.from({ length: n }, (_, i) => i - (n - 1) / 2));
  for (const d of drifts(n, how.slower, how.step)) add(d);
  for (const o of how.others ?? []) {
    // Movement and its first differences begin with a missing value: 0.
    add(o.map((v) => (Number.isFinite(v) ? v : 0)));
  }
  const out = courses.map((c) => {
    const v = c.slice();
    const size = Math.sqrt(dot(v, v));
    takeOff(v, basis);
    const sd = Math.sqrt(dot(v, v) / (n - 1));
    return Number.isFinite(sd) && sd > 1e-9 * size ? v.map((x) => x / sd) : v.fill(NaN);
  });
  return { courses: out, left: n - basis.length };
}

/** The covariance (over n) of courses of mean 0, and with `shrink` drawn towards no covariance by Ledoit and Wolf's amount. */
export function covariance(courses: Float64Array[], shrink: boolean): { matrix: Float64Array; shrunk: number } {
  const p = courses.length;
  const n = courses[0]?.length ?? 0;
  const matrix = new Float64Array(p * p);
  for (let i = 0; i < p; ++i) for (let j = i; j < p; ++j) matrix[i * p + j] = matrix[j * p + i] = dot(courses[i], courses[j]) / n;
  if (!shrink) return { matrix, shrunk: 0 };
  let trace = 0;
  for (let i = 0; i < p; ++i) trace += matrix[i * (p + 1)];
  const mu = trace / p;
  let squares = 0;
  for (const v of matrix) squares += v * v;
  // The sum over time of the square of each time point's sum of squares.
  let fourth = 0;
  for (let t = 0; t < n; ++t) {
    let s = 0;
    for (const c of courses) s += c[t] * c[t];
    fourth += s * s;
  }
  const delta = (squares - 2 * mu * trace + p * mu * mu) / p;
  const beta = Math.min(delta, (fourth / n - squares) / (p * n));
  const shrunk = beta <= 0 ? 0 : beta / delta;
  return { matrix: matrix.map((v, i) => (1 - shrunk) * v + (i % (p + 1) === 0 ? shrunk * mu : 0)), shrunk };
}

/** A symmetric positive matrix's inverse; undefined when it has none. */
export function inverse(m: Float64Array, p: number): Float64Array | undefined {
  // Cholesky: m = L Lᵀ.
  const l = new Float64Array(p * p);
  for (let i = 0; i < p; ++i) {
    for (let j = 0; j <= i; ++j) {
      let s = m[i * p + j];
      for (let k = 0; k < j; ++k) s -= l[i * p + k] * l[j * p + k];
      if (i === j) {
        if (!(s > 1e-10 * m[i * p + i])) return undefined;
        l[i * p + i] = Math.sqrt(s);
      } else l[i * p + j] = s / l[j * p + j];
    }
  }
  // L's inverse, then its transpose times itself.
  const k = new Float64Array(p * p);
  for (let c = 0; c < p; ++c) {
    for (let i = c; i < p; ++i) {
      let s = i === c ? 1 : 0;
      for (let j = c; j < i; ++j) s -= l[i * p + j] * k[j * p + c];
      k[i * p + c] = s / l[i * p + i];
    }
  }
  const out = new Float64Array(p * p);
  for (let i = 0; i < p; ++i) {
    for (let j = i; j < p; ++j) {
      let s = 0;
      for (let r = j; r < p; ++r) s += k[r * p + i] * k[r * p + j];
      out[i * p + j] = out[j * p + i] = s;
    }
  }
  return out;
}

export interface Alike {
  /** n × n, 1 on the diagonal; NaN in the rows of regions without a course. */
  matrix: Float64Array;
  shrunk: number;
}

/** Correlation, or (`partial`) what is left of it once every other region is accounted for. */
export function alike(courses: Float64Array[], partial: boolean, shrink: boolean): Alike {
  const n = courses.length;
  const good = courses.flatMap((c, i) => (Number.isNaN(c[0]) ? [] : [i]));
  if (good.length < 2) throw new Error("fewer than two regions have a time course that changes");
  const { matrix: cov, shrunk } = covariance(good.map((i) => courses[i]), shrink);
  const p = good.length;
  const of = partial ? inverse(cov, p) : cov;
  if (of === undefined) throw new Error("there are too few time points for partial correlation of so many regions: switch shrinking on");
  const matrix = new Float64Array(n * n).fill(NaN);
  for (let i = 0; i < p; ++i) for (let j = 0; j < p; ++j) matrix[good[i] * n + good[j]] = i === j ? 1 : ((partial ? -1 : 1) * of[i * p + j]) / Math.sqrt(of[i * (p + 1)] * of[j * (p + 1)]);
  return { matrix, shrunk };
}
