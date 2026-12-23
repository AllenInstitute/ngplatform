/**
 * What one voxel holds, for the panel's readout: its main directions (RAS,
 * after the data's frame and flips), strongest first, with how strong each
 * is beside the first; and the usual measures: a tensor's FA, MD and
 * eigenvalues (as Freeview and mrview report them), an ODF's GFA, a
 * vector's length.
 */
import { basisAtSphere, finePeaks, type GlyphOptions } from "./glyphs.js";
import { evaluate, gfa, lmaxOf } from "./sh.js";
import { icosphere } from "./sphere.js";
import { eigenSymmetric, fractionalAnisotropy, meanDiffusivity, tensorMatrix } from "./tensor.js";

export interface Reading {
  /** Unit directions without a sign, RAS, and each one's size relative to the first (0 to 1). */
  directions: { d: [number, number, number]; share: number }[];
  /** Tensors: the second and third axes' sizes relative to the first. */
  across?: [number, number];
  measures: { name: string; value: string }[];
  /** Something wrong with the voxel's values, in words. */
  problem?: string;
}

/** Measures of one kind, short: 3 decimals, or, when small or large, 2 with their power of ten after them ("1.43 0.95 ×10⁻³"). */
export function num(...values: number[]): string {
  const largest = Math.max(...values.map(Math.abs));
  if (largest === 0 || (largest >= 0.01 && largest < 1000)) return values.map((v) => v.toFixed(largest >= 10 ? 1 : 3).replace(/\.?0+$/, "")).join(" ");
  const power = Math.floor(Math.log10(largest));
  const raised = String(power).replace(/[-\d]/g, (c) => (c === "-" ? "⁻" : "⁰¹²³⁴⁵⁶⁷⁸⁹"[Number(c)]));
  return `${values.map((v) => (v / 10 ** power).toFixed(2)).join(" ")} ×10${raised}`;
}

/** Mᵀ v for a row-major 3 × 3: data frame to RAS. */
function toRas(m: number[], v: ArrayLike<number>): [number, number, number] {
  return [0, 1, 2].map((c) => m[c] * v[0] + m[3 + c] * v[1] + m[6 + c] * v[2]) as [number, number, number];
}

/** What a voxel's `components` values are, read as `options` says; undefined when it holds nothing (zeros, or no number). */
export function readVoxel(values: ArrayLike<number>, components: number, options: GlyphOptions): Reading | undefined {
  if (Array.from({ length: components }, (_, c) => values[c]).every((v) => v === 0 || v !== v)) return undefined;
  if (options.kind === "tensor" && components === 6) {
    const e = eigenSymmetric(tensorMatrix(values, 0, options.tensorOrder));
    const [a, b, c] = e.values;
    return {
      directions: a > 0 ? [{ d: toRas(options.toData, e.vectors.subarray(0, 3)), share: 1 }] : [],
      ...(a > 0 ? { across: [b / a, c / a] as [number, number] } : {}),
      measures: [
        { name: "Directional (FA)", value: num(fractionalAnisotropy(e.values)) },
        { name: "Mean diffusivity (MD)", value: num(meanDiffusivity(e.values)) },
        { name: "Eigenvalues", value: num(...e.values) },
      ],
      ...(c < 0 ? { problem: "Not a valid tensor: an eigenvalue is negative." } : {}),
    };
  }
  if (options.kind === "sh") {
    const lmax = lmaxOf(components);
    if (lmax === undefined) return { directions: [], measures: [], problem: `${components} values are not spherical harmonics of even order.` };
    const sphere = icosphere(3);
    const row = evaluate(basisAtSphere(options.basis, lmax, 3, options.toData), components, values, 0, new Float32Array(sphere.count));
    const peaks = finePeaks(row, sphere, values, 0, lmax, options);
    const top = peaks[0]?.value ?? 1;
    return {
      directions: peaks.map((p) => ({ d: p.d, share: p.value / top })),
      measures: [
        { name: "Directional (GFA)", value: num(gfa(values, 0, components, options.basis)) },
        ...(peaks.length > 0 ? [{ name: "Largest value", value: num(top) }] : []),
      ],
    };
  }
  // Vectors and peaks.
  const found: { d: [number, number, number]; share: number }[] = [];
  for (let k = 0; k + 2 < components; k += 3) {
    const v = [values[k], values[k + 1], values[k + 2]];
    const n = Math.hypot(v[0], v[1], v[2]);
    if (n > 0) found.push({ d: toRas(options.toData, v.map((x) => x / n)), share: n });
    if (options.kind === "vector") break;
  }
  if (found.length === 0) return undefined;
  found.sort((a, b) => b.share - a.share);
  const top = found[0].share;
  return { directions: found.map((f) => ({ d: f.d, share: f.share / top })), measures: [{ name: "Length", value: num(top) }] };
}
