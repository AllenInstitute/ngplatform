/**
 * The size and place a layer has in the scene against what its file says:
 * a voxel's sides as they are now, a state edited so that they are what a
 * user says (for a file that states a wrong size), and the difference as a
 * matrix, for writing the image out as it is shown.  Pure functions.
 */
import { invert4, type Mat4, multiply4 } from "./mat4.js";
import { giveUnits, metresNow, type SourceSpace } from "./image_units.js";

type Three = [number, number, number];
const XYZ = ["x", "y", "z"];

/** The source's axes that run along x, y and z, in that order; undefined when there are not three. */
function spatialAxes({ transform: t }: SourceSpace): Three | undefined {
  const n = t.rank + 1;
  const rows = XYZ.map((a) => t.output.names.indexOf(a));
  if (rows.includes(-1)) return undefined;
  const out: number[] = [];
  for (let i = 0; i < t.rank; ++i) {
    const along = rows.map((r) => Math.abs(t.defaultMatrix[n * i + r]));
    const most = Math.max(...along);
    if (most > 0 && out[along.indexOf(most)] === undefined) out[along.indexOf(most)] = i;
  }
  return out.length === 3 && out.every((i) => i !== undefined) ? (out as Three) : undefined;
}

/** A voxel's sides along x, y and z as the layer is shown, metres; undefined when they are not known. */
export function voxelNow(space: SourceSpace): Three | undefined {
  const axes = spatialAxes(space);
  const { transform: t } = space;
  const rows = XYZ.map((a) => t.output.names.indexOf(a));
  // (The matrix gives lengths in the outputs' unit, whatever the inputs count.)
  if (axes === undefined || rows.some((r) => t.output.units[r] !== "m")) return undefined;
  const n = t.rank + 1;
  return axes.map((i) => t.input.scales[i] * Math.hypot(...rows.map((r) => t.matrix[n * i + r]))) as Three;
}

/**
 * Edits a Neuroglancer state so that the voxels of these layers have sides
 * of `metres` along x, y and z.  `stated`: the dimensions other data is in,
 * whose scales stay.
 */
export function setVoxelSize(ng: Record<string, unknown>, layers: { layer: string; space: SourceSpace }[], metres: Three, stated: ReadonlySet<string> = new Set()): void {
  giveUnits(
    ng,
    layers.flatMap(({ layer, space }) => {
      const now = voxelNow(space);
      const axes = spatialAxes(space);
      if (now === undefined || axes === undefined) return [];
      const step = axes.map((i, k) => (space.transform.input.scales[i] * metres[k]) / now[k] / space.stated.scales[i]) as Three;
      return [{ layer, space: { ...space, noUnit: 1 }, metres: step }];
    }),
    stated,
  );
}

const identity = (): Mat4 => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** What takes a point from where the file puts it to where the scene shows it, in millimetres; undefined when they are the same place. */
export function placedOver(space: SourceSpace): Mat4 | undefined {
  const { transform: t, stated } = space;
  if (space.noUnit !== undefined) {
    // The file's own numbers are written as millimetres until its unit is said.
    const metres = metresNow(space);
    if (metres === undefined) return undefined;
    const m = identity();
    metres.forEach((v, k) => (m[5 * k] = v * 1000));
    return same(m) ? undefined : m;
  }
  const axes = spatialAxes(space);
  if (axes === undefined) return undefined;
  const n = t.rank + 1;
  const mm = (unit: string) => (unit === "m" ? 1000 : 1);
  const place = (matrix: ArrayLike<number>, scales: number[]) => {
    const m = identity();
    XYZ.forEach((a, k) => {
      const r = t.output.names.indexOf(a);
      axes.forEach((i, c) => (m[4 * k + c] = matrix[n * i + r] * scales[i] * mm(t.output.units[r])));
      m[4 * k + 3] = matrix[n * t.rank + r] * t.output.scales[r] * mm(t.output.units[r]);
    });
    return m;
  };
  const m = multiply4(place(t.matrix, t.input.scales), invert4(place(t.defaultMatrix, stated.scales)));
  return m.every(Number.isFinite) && !same(m) ? m : undefined;
}

const same = (m: Mat4) => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-6);
