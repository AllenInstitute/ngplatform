/**
 * A layer's transform as a placement: where it is put, as a 4 × 4 on x, y, z
 * in millimetres that comes after what its own file says, and back.  For
 * layers with other axes too (channels, time), which are left alone.  Pure
 * functions, tested in ./tests.
 */
import type { LayerTransform } from "@ngplatform/sdk";
import { apply4, invert4, multiply4 } from "@ngplatform/sdk/mat4";
import { IDENTITY, type Mat4 } from "./collection.js";

/**
 * The matrix that puts a layer where its own file does.  Neuroglancer's
 * default goes by the outputs' order, so for a layer whose link names them in
 * another order than its file (x, y, z for z, y, x) it would swap the axes:
 * each is matched to the file's by name here.
 */
export function homeOf(t: LayerTransform): Float64Array {
  const at = t.input.names.map((name) => t.output.names.indexOf(name));
  if (at.every((o, k) => o === k) || new Set(at).size !== t.rank || at.includes(-1)) return t.defaultMatrix;
  const n = t.rank + 1;
  const m = Float64Array.from(t.defaultMatrix);
  at.forEach((o, k) => {
    for (let i = 0; i < t.rank; ++i) m[n * i + o] = t.defaultMatrix[n * i + k];
    m[n * t.rank + o] = (t.defaultMatrix[n * t.rank + k] * t.output.scales[k]) / t.output.scales[o];
  });
  return m;
}

/** The outputs that are x, y and z, and their scales in mm; or why the layer cannot be placed. */
function spaceOf(t: LayerTransform): { out: number[]; mm: number[] } | string {
  const out = ["x", "y", "z"].map((n) => t.output.names.indexOf(n));
  const lacking = ["x", "y", "z"].filter((_, i) => out[i] === -1);
  if (lacking.length) return `it has no ${lacking.join(", ")} axis`;
  if (out.some((o) => t.output.units[o] !== "m")) return "its axes have no unit of length";
  return { out, mm: out.map((o) => t.output.scales[o] * 1000) };
}

/** Its x, y, z rows in `matrix`, as a 4 × 4 from the three inputs that move them; undefined when more or fewer do. */
function xyz(t: LayerTransform, matrix: Float64Array, inputs: number[], { out, mm }: { out: number[]; mm: number[] }): Float64Array {
  const n = t.rank + 1;
  const m = new Float64Array(16);
  m[15] = 1;
  for (let r = 0; r < 3; ++r) {
    inputs.forEach((i, c) => (m[4 * r + c] = matrix[n * i + out[r]]));
    m[4 * r + 3] = matrix[n * t.rank + out[r]] * mm[r];
  }
  return m;
}

/** The inputs that move x, y or z in `matrix`. */
const movers = (t: LayerTransform, matrix: Float64Array, out: number[]): number[] =>
  Array.from({ length: t.rank }, (_, i) => i).filter((i) => out.some((o) => matrix[(t.rank + 1) * i + o] !== 0));

/** How a layer is placed relative to where its own file puts it (mm); or why that cannot be said. */
export function placementIn(t: LayerTransform): Mat4 | string {
  const space = spaceOf(t);
  if (typeof space === "string") return space;
  const home = homeOf(t);
  const inputs = movers(t, home, space.out);
  if (inputs.length !== 3 || movers(t, t.matrix, space.out).some((i) => !inputs.includes(i))) return "its x, y and z are mixed with its other axes";
  const own = xyz(t, home, inputs, space);
  return Array.from(multiply4(xyz(t, t.matrix, inputs, space), invert4(own)), (v) => v + 0);
}

/** A layer's matrix (Neuroglancer's form) with `placement` (mm) after what its own file says; or why it cannot be placed. */
export function matrixFor(t: LayerTransform, placement: Mat4): Float64Array | string {
  const space = spaceOf(t);
  const home = homeOf(t);
  // Where its file puts it: nothing to work out.
  if (placement.every((v, i) => v === IDENTITY[i])) return Float64Array.from(home);
  if (typeof space === "string") return space;
  const { out, mm } = space;
  const n = t.rank + 1;
  const m = Float64Array.from(home);
  for (let i = 0; i < t.rank; ++i) out.forEach((o, r) => (m[n * i + o] = out.reduce((s, p, c) => s + placement[4 * r + c] * home[n * i + p], 0)));
  const to = apply4(Float64Array.from(placement), out.map((o, r) => home[n * t.rank + o] * mm[r]) as [number, number, number]);
  out.forEach((o, r) => (m[n * t.rank + o] = to[r] / mm[r]));
  return m;
}

/** Whether two of a layer's matrices put it in the same place, to a millionth of a length and a hundredth of a micrometre. */
export function samePlace(t: LayerTransform, a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  const n = t.rank + 1;
  return Array.from(a).every((v, k) => {
    const o = k % n;
    const step = k >= n * t.rank && o < t.rank && t.output.units[o] === "m" ? 1e-8 / t.output.scales[o] : 1e-6;
    return Math.abs(v - b[k]) <= step;
  });
}
