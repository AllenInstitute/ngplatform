/** Between the views' global coordinates and the service's nanometres. */
import type { Vec3 } from "./client.js";

/** Neuroglancer's `dimensions`: each global dimension's scale and unit. */
export type Dimensions = Record<string, [number, string]>;

const METRES: Record<string, number> = { m: 1, mm: 1e-3, um: 1e-6, "µm": 1e-6, nm: 1e-9 };

export interface Space {
  toNm(global: ArrayLike<number>): Vec3;
  /** The other dimensions (time) are taken from `base`. */
  toGlobal(nm: ArrayLike<number>, base: ArrayLike<number>): number[];
}

/** The space the views show, or undefined when it has no x, y and z with lengths. */
export function spaceOf(dimensions: Dimensions | undefined): Space | undefined {
  const entries = Object.entries(dimensions ?? {});
  const at = ["x", "y", "z"].map((axis) => entries.findIndex(([name]) => name.toLowerCase() === axis));
  if (at.includes(-1)) return undefined;
  const nm = at.map((i) => entries[i][1][0] * (METRES[entries[i][1][1]] ?? NaN) * 1e9);
  if (nm.some((v) => !(v > 0))) return undefined;
  return {
    toNm: (g) => at.map((i, k) => g[i] * nm[k]) as Vec3,
    toGlobal(p, base) {
      const out = entries.map((_e, i) => base[i] ?? 0);
      at.forEach((i, k) => (out[i] = p[k] / nm[k]));
      return out;
    },
  };
}

/** A length in nm, in the unit that suits it. */
export function lengthText(nm: number): string {
  const [value, unit] = Math.abs(nm) >= 1e6 ? [nm / 1e6, "mm"] : Math.abs(nm) >= 1e3 ? [nm / 1e3, "µm"] : [nm, "nm"];
  return `${value >= 100 || unit === "nm" ? value.toFixed(0) : value.toPrecision(3)} ${unit}`;
}
