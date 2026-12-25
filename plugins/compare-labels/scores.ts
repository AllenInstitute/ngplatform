/**
 * How well two label images agree (pure): for each label the overlap of its
 * voxels and the distances between its two surfaces.
 *
 * Definitions, as MONAI's (and so the Metrics Reloaded guide's):
 *
 * - **Dice** 2 |A∩B| / (|A| + |B|), **Jaccard** |A∩B| / |A∪B|, **sensitivity**
 *   |A∩B| / |A| and **precision** |A∩B| / |B|, A the reference.
 * - A label's **surface** is its voxels with a neighbour through a face that
 *   is not of it; beyond the image's edge nothing is.
 * - **Mean distance**: from every surface voxel of each to the nearest
 *   surface voxel of the other, both ways, averaged together.
 * - **Hausdorff**: the largest of them; **95 %**: the 95th percentile each
 *   way, the larger of the two.
 * - **Surface Dice**: the share of all surface voxels, of both, no further
 *   from the other's than the tolerance.
 */
import { distance2 } from "../segmentation/morphology.js";

export interface Score {
  /** Its place in the labels both images' numbers stand for. */
  label: number;
  /** Voxels in A, in B, and in both. */
  a: number;
  b: number;
  both: number;
  /** Distances, in the spacing's unit; undefined where one of them has none of it. */
  mean?: number;
  hausdorff?: number;
  hausdorff95?: number;
  surfaceDice?: number;
}

export const dice = (s: Score): number => (2 * s.both) / (s.a + s.b);
export const jaccard = (s: Score): number => s.both / (s.a + s.b - s.both);

type Size = [number, number, number];
interface Found extends Score {
  lo: Size;
  hi: Size;
}

/** The labels either image has, but 0, with their voxels and box, in the labels' order. */
export function counted(a: Uint16Array, b: Uint16Array, [nx, ny, nz]: Size): Found[] {
  const found: (Found | undefined)[] = [];
  const of = (label: number) => (found[label] ??= { label, a: 0, b: 0, both: 0, lo: [Infinity, Infinity, Infinity], hi: [-1, -1, -1] });
  for (let z = 0, i = 0; z < nz; ++z) {
    for (let y = 0; y < ny; ++y) {
      for (let x = 0; x < nx; ++x, ++i) {
        const [p, q] = [a[i], b[i]];
        if (p === 0 && q === 0) continue;
        for (const label of p === q ? [p] : [p, q]) {
          if (label === 0) continue;
          const f = of(label);
          if (p === label) ++f.a;
          if (q === label) ++f.b;
          if (p === q) ++f.both;
          if (x < f.lo[0]) f.lo[0] = x;
          if (y < f.lo[1]) f.lo[1] = y;
          if (z < f.lo[2]) f.lo[2] = z;
          if (x > f.hi[0]) f.hi[0] = x;
          if (y > f.hi[1]) f.hi[1] = y;
          if (z > f.hi[2]) f.hi[2] = z;
        }
      }
    }
  }
  return found.filter((f) => f !== undefined);
}

/** The surface voxels of a label in a box: 1 where it is one. */
function surface(v: Uint16Array, label: number, [nx, ny]: Size, lo: Size, n: Size, whole: Size): Uint8Array {
  const out = new Uint8Array(n[0] * n[1] * n[2]);
  const steps = [1, nx, nx * ny];
  for (let z = 0, o = 0; z < n[2]; ++z) {
    for (let y = 0; y < n[1]; ++y) {
      for (let x = 0; x < n[0]; ++x, ++o) {
        const at = [lo[0] + x, lo[1] + y, lo[2] + z];
        const i = at[0] + nx * (at[1] + ny * at[2]);
        if (v[i] !== label) continue;
        // (An axis with one voxel has no sides: a 2-D image's surface is its outline.)
        for (let k = 0; k < 3; ++k) {
          if (whole[k] === 1) continue;
          if (at[k] === 0 || at[k] === whole[k] - 1 || v[i - steps[k]] !== label || v[i + steps[k]] !== label) {
            out[o] = 1;
            break;
          }
        }
      }
    }
  }
  return out;
}

/** The value `share` of the way through sorted ones, between two by their distance (NumPy's and PyTorch's own way). */
export function quantile(sorted: Float64Array, share: number): number {
  const at = share * (sorted.length - 1);
  const i = Math.floor(at);
  return i + 1 < sorted.length ? sorted[i] + (at - i) * (sorted[i + 1] - sorted[i]) : sorted[i];
}

/** Every surface voxel of `from`, its distance to the nearest of `to`, sorted. */
function distances(from: Uint8Array, to: Uint8Array, n: Size, spacing: ArrayLike<number>): Float64Array {
  const d = distance2(to, n, spacing);
  const out = new Float64Array(from.reduce((k, v) => k + v, 0));
  for (let i = 0, o = 0; i < d.length; ++i) if (from[i]) out[o++] = Math.sqrt(d[i]);
  return out.sort();
}

/** Fills in a label's distances. */
export function measured(f: Found, a: Uint16Array, b: Uint16Array, size: Size, spacing: ArrayLike<number>, tolerance: number): Score {
  const { label, a: va, b: vb, both } = f;
  const score: Score = { label, a: va, b: vb, both };
  if (va === 0 || vb === 0) return score;
  const n = f.hi.map((h, k) => h - f.lo[k] + 1) as Size;
  const [sa, sb] = [a, b].map((v) => surface(v, label, size, f.lo, n, size));
  const ab = distances(sa, sb, n, spacing);
  const ba = distances(sb, sa, n, spacing);
  let sum = 0;
  let within = 0;
  for (const d of [ab, ba]) for (const x of d) {
    sum += x;
    if (x <= tolerance) ++within;
  }
  const all = ab.length + ba.length;
  return { ...score, mean: sum / all, hausdorff: Math.max(ab[ab.length - 1], ba[ba.length - 1]), hausdorff95: Math.max(quantile(ab, 0.95), quantile(ba, 0.95)), surfaceDice: within / all };
}

/** Where two label images differ: 1 only A has a label, 2 only B, 3 both, not the same; 0 where they agree. */
export function differences(a: Uint16Array, b: Uint16Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < out.length; ++i) if (a[i] !== b[i]) out[i] = b[i] === 0 ? 1 : a[i] === 0 ? 2 : 3;
  return out;
}
