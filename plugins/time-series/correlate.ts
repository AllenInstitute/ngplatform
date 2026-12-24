/**
 * How strongly every voxel's curve follows a chosen one: Pearson's r
 * between curves whose mean (and, asked for, straight-line drift) has been
 * taken off.  Each voxel's curve is prepared once (what is taken off taken
 * off, its length made 1), so r with any other prepared curve is a sum of
 * products and a new choice takes a fraction of a second.  And stimulus
 * blocks as text, and the curve expected from them.  Plain code, run by the
 * worker (./worker.ts) and tested without one.
 */

/**
 * A curve is flat when what is left after its mean (and drift) is taken off
 * is no more than the rounding of 32-bit values: this fraction of its sum of
 * squares.
 */
const FLAT = 1e-13;

/** Time points a correlation needs at least: fewer fit almost anything. */
export const MIN_POINTS = 5;

/** What is taken off every curve of `n` time points, as unit vectors at right angles: its mean and, with `line`, a straight line. */
export function takenOff(n: number, line: boolean): Float64Array[] {
  const mean = new Float64Array(n).fill(1 / Math.sqrt(n));
  if (!line || n < 2) return [mean];
  const mid = (n - 1) / 2;
  let ss = 0;
  for (let i = 0; i < n; ++i) ss += (i - mid) ** 2;
  return [mean, Float64Array.from({ length: n }, (_, i) => (i - mid) / Math.sqrt(ss))];
}

/** What became of a curve: prepared, flat (nothing is left), or missing a value at some time point. */
export type Prepared = "ok" | "flat" | "missing";

const scratch = { values: new Float64Array(0) };

/** Prepares the `n` values of `data` from `at`, in place: `off` taken off, then the length made 1. */
export function prepare(data: Float32Array, at: number, n: number, off: Float64Array[]): Prepared {
  if (scratch.values.length < n) scratch.values = new Float64Array(n);
  const v = scratch.values;
  let raw = 0;
  for (let i = 0; i < n; ++i) {
    const x = data[at + i];
    if (!Number.isFinite(x)) return "missing";
    v[i] = x;
    raw += x * x;
  }
  for (const q of off) {
    let dot = 0;
    for (let i = 0; i < n; ++i) dot += q[i] * v[i];
    for (let i = 0; i < n; ++i) v[i] -= dot * q[i];
  }
  let left = 0;
  for (let i = 0; i < n; ++i) left += v[i] * v[i];
  if (!(left > FLAT * raw)) return "flat";
  const scale = 1 / Math.sqrt(left);
  for (let i = 0; i < n; ++i) data[at + i] = v[i] * scale;
  return "ok";
}

/** Some voxels' prepared curves, one after another, and each one's place in the level. */
export interface Curves {
  /** Each voxel's index in the level's volume (the last axis fastest). */
  index: Uint32Array;
  /** `points` values a voxel. */
  data: Float32Array;
}

export interface Correlation {
  /** r at every voxel of the level (the last axis fastest); 0 where there is none (a flat curve, or one with missing values). */
  r: Float32Array;
  /** The voxel with the largest r, as its index in `r`; -1 when no voxel has one. */
  strongest: number;
}

/** r between a prepared reference and every prepared curve. */
export function correlate(parts: Curves[], reference: Float32Array, voxels: number): Correlation {
  const n = reference.length;
  const r = new Float32Array(voxels);
  let strongest = -1;
  let most = -Infinity;
  for (const { index, data } of parts) {
    for (let k = 0, at = 0; k < index.length; ++k, at += n) {
      let sum = 0;
      for (let i = 0; i < n; ++i) sum += reference[i] * data[at + i];
      r[index[k]] = sum;
      if (sum > most) {
        most = sum;
        strongest = index[k];
      }
    }
  }
  return { r, strongest };
}

/** A level's curves, prepared, and how many voxels have none. */
export interface LevelCurves {
  parts: Curves[];
  points: number;
  /** Voxels in the level. */
  voxels: number;
  /** Voxels whose values do not change (once their drift is off), and those with a time point that has no value. */
  flat: number;
  missing: number;
  /** Pieces the server refused, their values taken as the fill value. */
  unread: number;
}

/**
 * r between every curve of a level and a reference: a curve as it is (its
 * mean, and with `line` its drift, are taken off here), or one of the
 * level's own voxels.  An error says why there is nothing to compare with.
 */
export function correlateWith(curves: LevelCurves, reference: Float32Array | number, line: boolean): Correlation {
  const { parts, points, voxels } = curves;
  if (typeof reference === "number") {
    for (const { index, data } of parts) {
      const k = index.indexOf(reference);
      if (k !== -1) return correlate(parts, data.slice(k * points, (k + 1) * points), voxels);
    }
    throw new Error(`that voxel's values do not change${line ? " (once the drift is taken off)" : ""}, or some are missing: there is nothing to compare with`);
  }
  const own = reference.slice();
  const what = own.length === points ? prepare(own, 0, points, takenOff(points, line)) : "missing";
  if (what === "flat") throw new Error(`that curve does not change${line ? " (once the drift is taken off)" : ""}: there is nothing to compare with`);
  if (what === "missing") throw new Error("that curve has no value at some time points");
  return correlate(parts, own, voxels);
}

// --------------------------------------------------------------- blocks

/** A time something was on: its start and length, in the time axis's unit. */
export interface Block {
  start: number;
  length: number;
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/**
 * Blocks as typed or pasted, one a line: a start and a length ("20 10"),
 * further columns ignored (FSL's three-column files); "0 20 every 40"
 * repeats to `end`; a table whose first line names the columns `onset` and
 * `duration` (BIDS events).  An error names the line it cannot read.
 */
export function parseBlocks(text: string, end: number): Block[] {
  const blocks: Block[] = [];
  let columns: [number, number] | undefined;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const bad = (why: string) => new Error(`line ${i + 1} (“${line.slice(0, 40)}”): ${why}`);
    const cells = line.split(/[\s,;]+/);
    const names = cells.map((c) => c.toLowerCase());
    if (names.includes("onset") && names.includes("duration")) {
      columns = [names.indexOf("onset"), names.indexOf("duration")];
      return;
    }
    const [a, b] = columns ?? [0, 1];
    // In a table, split at its tabs or commas, so that an empty or spaced cell does not move the others.
    const fields = columns !== undefined && /[\t,]/.test(line) ? line.split(/[\t,]/).map((c) => c.trim()) : cells;
    if (!NUMBER.test(fields[a] ?? "") || !NUMBER.test(fields[b] ?? "")) throw bad("a start and a length are needed");
    const start = Number(fields[a]);
    const length = Number(fields[b]);
    if (length < 0) throw bad("its length is negative");
    const every = columns === undefined ? names.indexOf("every") : -1;
    if (every === -1) {
      blocks.push({ start, length });
      return;
    }
    const step = Number(cells[every + 1]);
    if (!(step > 0) || step < length) throw bad("after “every”, how far apart the blocks start (no less than their length)");
    if ((end - start) / step > 10_000) throw bad("more than 10,000 blocks");
    for (let s = start; s <= end; s += step) blocks.push({ start: s, length });
  });
  return blocks.sort((x, y) => x.start - y.start);
}

/**
 * The blood flow's response to a brief event, summed up to `t` seconds after
 * it: the usual double-gamma shape (rises for 5 s, a sixth as deep an
 * undershoot around 15 s), as SPM's default.
 */
const RESPONSE_STEP = 0.05;
let summed: Float64Array | undefined;
function responseUpTo(t: number): number {
  if (summed === undefined) {
    const n = Math.round(40 / RESPONSE_STEP);
    summed = new Float64Array(n + 1);
    const at = (s: number) => (s <= 0 ? 0 : (s ** 5 * Math.exp(-s)) / 120 - (s ** 15 * Math.exp(-s)) / 1307674368000 / 6);
    for (let i = 1; i <= n; ++i) summed[i] = summed[i - 1] + (RESPONSE_STEP * (at((i - 1) * RESPONSE_STEP) + at(i * RESPONSE_STEP))) / 2;
  }
  if (t <= 0) return 0;
  const x = Math.min(summed.length - 1, t / RESPONSE_STEP);
  const i = Math.min(summed.length - 2, Math.floor(x));
  return summed[i] + (x - i) * (summed[i + 1] - summed[i]);
}

/**
 * The curve expected from blocks at each time: 1 while one is on and 0
 * otherwise or, with `blood`, that followed by the blood flow's response.
 * `step` (between time points) is the length a block of none is given;
 * `seconds` is the seconds in the times' unit.
 */
export function expected(blocks: Block[], times: ArrayLike<number>, step: number, blood: boolean, seconds = 1): Float32Array {
  const out = new Float32Array(times.length);
  for (const { start, length } of blocks) {
    const end = start + (length > 0 ? length : Math.abs(step));
    for (let i = 0; i < times.length; ++i) {
      const t = times[i];
      if (blood) out[i] += responseUpTo((t - start) * seconds) - responseUpTo((t - end) * seconds);
      // A time point at a block's very end is after it (with room for rounding).
      else if (t >= start - 1e-6 * Math.abs(step) && t < end - 1e-6 * Math.abs(step)) out[i] = 1;
    }
  }
  return out;
}
