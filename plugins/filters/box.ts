/** A filter kept to a box: a box drawn in the scene as shares of the image filtered, along its own axes. */
import type { LayerTransform, SharedBox } from "@ngplatform/sdk";
import { apply4, invert4 } from "@ngplatform/sdk/mat4";
import { annotationToGlobal, type GlobalSpace, mmOf } from "@ngplatform/sdk/space";

export type Within = Record<"x" | "y" | "z", [number, number]>;

/** The image's own x, y and z: the axes of those names, else a file's first three (NIfTI's i, j, k); undefined without all three. */
function spatial(t: LayerTransform): [number, number, number] | undefined {
  for (const names of ["xyz", "ijk"]) {
    const at = [...names].map((n) => t.input.names.indexOf(n));
    if (at.every((i) => i !== -1)) return at as [number, number, number];
  }
  return undefined;
}

/**
 * The part of an image a box covers.  A box that does not lie along the
 * image's own axes is taken as the box round it that does (`turned`).  A
 * text when it cannot be used: said to the person.
 */
export function withinOf(box: Pick<SharedBox, "centre" | "axes">, t: LayerTransform | undefined, space: GlobalSpace): { within: Within; turned: boolean } | string {
  const at = t && spatial(t);
  const bounds = t?.input.bounds;
  if (t === undefined || at === undefined || bounds === undefined) return "This image cannot be filtered inside a box: it does not say where its x, y and z axes are.";
  // The map from the image's coordinates to the scene's is affine: read off at its corner and one step along each axis.
  const toGlobal = annotationToGlobal(t, space, t.rank);
  const corner = [...bounds.lower];
  const o = toGlobal(corner);
  const columns = at.map((i) => toGlobal(corner.map((v, k) => (k === i ? v + 1 : v))).map((v, g) => v - o[g]));
  const dims = o.flatMap((_, g) => (columns.some((c) => Math.abs(c[g]) > 1e-12) ? [g] : []));
  if (dims.length !== 3) return "This image cannot be filtered inside a box: it does not lie along the scene's x, y and z.";
  const forward = new Float64Array(16);
  forward[15] = 1;
  dims.forEach((g, r) => {
    columns.forEach((c, k) => (forward[4 * r + k] = c[g]));
    forward[4 * r + 3] = o[g];
  });
  const back = invert4(forward);
  const middle = apply4(back, dims.map((g) => box.centre[g]));
  const edges = box.axes.map((a) => apply4(back, dims.map((g) => box.centre[g] + a[g])).map((v, k) => v - middle[k]));
  const half = [0, 1, 2].map((k) => edges.reduce((s, e) => s + Math.abs(e[k]), 0));
  const share = (k: number): [number, number] => {
    const length = bounds.upper[at[k]] - bounds.lower[at[k]];
    return [(middle[k] - half[k]) / length, (middle[k] + half[k]) / length];
  };
  const shares = [0, 1, 2].map(share);
  if (shares.some(([a, b]) => b <= 0 || a >= 1)) return "This box is outside the image. Choose one that overlaps it.";
  const [x, y, z] = shares.map(([a, b]): [number, number] => [Math.max(0, a), Math.min(1, b)]);
  const turned = edges.some((e) => e.filter((v) => Math.abs(v) > 1e-6 * Math.max(...e.map(Math.abs))).length > 1);
  return { within: { x, y, z }, turned };
}

/** The lengths of the part of an image, along its x, y and z, in mm. */
export function lengthsOf(within: Within, t: LayerTransform | undefined): number[] | undefined {
  const at = t && spatial(t);
  const bounds = t?.input.bounds;
  if (t === undefined || at === undefined || bounds === undefined) return undefined;
  return (["x", "y", "z"] as const).map((k, i) => (within[k][1] - within[k][0]) * (bounds.upper[at[i]] - bounds.lower[at[i]]) * mmOf(t.input.scales[at[i]], t.input.units[at[i]]));
}

/** A part kept in the workspace or a layer's address, checked. */
export function readWithin(raw: unknown): Within | undefined {
  const w = raw as Within | undefined;
  const ok = (["x", "y", "z"] as const).every((k) => Array.isArray(w?.[k]) && w[k].length === 2 && w[k].every(Number.isFinite) && w[k][0] < w[k][1]);
  return ok ? { x: w!.x, y: w!.y, z: w!.z } : undefined;
}
