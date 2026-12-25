/** What the Tract values panel works out from streamlines (in millimetres) and the image's values at them.  Pure: ./tract_worker.ts runs it off the page. */
import { bundleDistance, centreLine, comparingLines, crossed, type Lines, type LineValues, lineValues, type Profile, profile, resampled, type Shared, sharedVoxels, turnedRows } from "./bundles.js";
import { clustersOf } from "./edits.js";

/** Points along a bundle that its profile has, as pyAFQ. */
export const NODES = 100;
/** The most voxels two bundles are compared on. */
const MOST_VOXELS = 2 ** 26;

/**
 * Every streamline at 100 points, all running one way: from the end of the
 * bundle's centre line that is further left, back or down, in the direction
 * its two ends differ most in; `turn`: from the other one.
 */
export function along(lines: Lines, turn = false): Float32Array {
  const rows = resampled(lines, NODES);
  if (rows.length === 0) return rows;
  const { centre, turned } = centreLine(rows, NODES);
  const across = [0, 1, 2].map((d) => centre[3 * (NODES - 1) + d] - centre[d]);
  const most = across.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  return turnedRows(rows, NODES, most < 0 !== turn ? turned.map((t) => 1 - t) : turned);
}

const WAYS = [["left", "right"], ["back", "front"], ["bottom", "top"]];

/** Which side the rows' first and last points lie on, by the direction they differ most in. */
export function endsOf(rows: Float32Array): [from: string, to: string] {
  const across = [0, 0, 0];
  for (let r = 0; r < rows.length; r += 3 * NODES) for (let d = 0; d < 3; ++d) across[d] += rows[r + 3 * (NODES - 1) + d] - rows[r + d];
  const d = across.reduce((best, v, k) => (Math.abs(v) > Math.abs(across[best]) ? k : best), 0);
  const [low, high] = WAYS[d];
  return across[d] < 0 ? [high, low] : [low, high];
}

export interface Measured {
  lines: LineValues;
  profile: Profile;
  /** Where the profile begins and ends ("back", "front"). */
  ends: [from: string, to: string];
}

/** `values` at the streamlines' own points, `rowValues` at the 100 of each. */
export const measured = (lines: Lines, values: Float64Array, rows: Float32Array, rowValues: Float64Array): Measured => ({ lines: lineValues(lines, values), profile: profile(rows, rowValues, NODES), ends: endsOf(rows) });

export interface Compared extends Shared {
  /** Between their centre lines, in mm. */
  distance: number;
  /** The voxel's side, in mm. */
  voxel: number;
}

/** Two bundles on one grid of `voxel` mm. */
export function compared(a: Lines, b: Lines, voxel: number): Compared {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const { positions: p } of [a, b]) {
    for (let i = 0; i < p.length; ++i) {
      const d = i % 3;
      if (p[i] < lo[d]) lo[d] = p[i];
      if (p[i] > hi[d]) hi[d] = p[i];
    }
  }
  // Voxels at whole multiples of their side, so that the same two bundles always meet the same grid.
  const first = lo.map((v) => Math.floor(v / voxel));
  const dims = hi.map((v, d) => Math.floor(v / voxel) - first[d] + 1);
  const voxels = dims[0] * dims[1] * dims[2];
  if (!(voxels <= MOST_VOXELS)) throw new Error(`voxels of ${voxel} mm are too many here (${(voxels / 1e6).toFixed(0)} million): choose larger ones`);
  const toVoxel = [0, 1, 2].flatMap((d) => [0, 1, 2, 3].map((k) => (k === d ? 1 / voxel : k === 3 ? -first[d] - 0.5 : 0)));
  return { ...sharedVoxels(crossed(a, toVoxel, dims), crossed(b, toVoxel, dims)), distance: bundleDistance(comparingLines(a), comparingLines(b)), voxel };
}

export interface Clustered {
  of: Int32Array;
  /** Largest first. */
  sizes: number[];
  /** Each cluster's centre line, 12 points of x y z. */
  centres: Float32Array;
}
export const clustered = (lines: Lines, mm: number): Clustered => clustersOf(lines, mm);
