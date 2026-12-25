/**
 * Neuroglancer's global space, and where a layer's own coordinates are in
 * it.  Its matrices are homogeneous and column-major, in multiples of each
 * side's scales.
 */
import type { Json, LayerTransform } from "./types.js";

/** Millimetres in one step of a scale in a unit (metres or, unitless, as is). */
export const mmOf = (scale: number, unit: string): number => (unit === "m" ? scale * 1000 : scale);

/** Neuroglancer's global coordinate space: its dimensions in order, each scale in its unit. */
export interface GlobalSpace {
  names: string[];
  scales: number[];
  units: string[];
  /**
   * No length can be told in it: an image in it states no unit and nobody
   * has given one, or no dimension is a length.  Its lengths are still
   * worked out, a step for a millimetre, to choose levels and samples by;
   * they are never shown or saved.
   */
  noUnit?: boolean;
}

export function globalSpace(ng: Json): GlobalSpace {
  const dims = (ng.dimensions ?? {}) as Record<string, [number, string]>;
  const entries = Object.entries(dims);
  const units = entries.map(([, [, u]]) => u);
  return { names: entries.map(([n]) => n), scales: entries.map(([, [s]]) => s), units, ...(units.includes("m") ? {} : { noUnit: true }) };
}

/**
 * An annotation layer's coordinates as global positions: Neuroglancer's
 * matrix (homogeneous, column-major, rank + 1 square) from the layer's
 * coordinates to its output dimensions, each in its own scale, then those
 * as global coordinates.  Dimensions it does not reach are NaN.
 */
export function annotationToGlobal(t: LayerTransform | undefined, space: GlobalSpace, rank: number): (point: ArrayLike<number>) => number[] {
  if (t === undefined || t.rank !== rank || t.matrix.length !== (rank + 1) * (rank + 1)) {
    // No transform known: the coordinates are taken as the global ones, in order.
    return (point) => space.names.map((_, i) => (i < point.length ? point[i] : NaN));
  }
  const R = rank;
  const m = t.matrix;
  const target = t.output.names.map((n) => space.names.indexOf(n));
  const ratio = t.output.names.map((_, r) => {
    const g = target[r];
    return g < 0 ? 1 : mmOf(t.output.scales[r], t.output.units[r]) / mmOf(space.scales[g], space.units[g]);
  });
  const scale = (c: number, r: number) => {
    const i = t.input.scales[c];
    const o = t.output.scales[r];
    return i > 0 && o > 0 ? i / o : 1;
  };
  return (point) => {
    const out = space.names.map(() => NaN);
    for (let r = 0; r < R; ++r) {
      const g = target[r];
      if (g < 0) continue;
      let v = m[R * (R + 1) + r];
      // The linear part is physical: each coefficient times the input's scale over the output's
      // (Neuroglancer's convention), the translation in the output's units.
      for (let c = 0; c < R; ++c) v += m[c * (R + 1) + r] * scale(c, r) * point[c];
      out[g] = v * ratio[r];
    }
    return out;
  };
}
