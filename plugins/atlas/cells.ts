/**
 * Which region each cell (a point) lies in, and whether another region comes
 * near it: the points are looked up in the label image a block at a time, so
 * that only the pieces with points in them are read.  Plain code, run in
 * ./label_worker.ts, tested without one.
 */
import type { Vec3 } from "@ngplatform/sdk/mat4";

/** A block of the label image: its values, x fastest, from voxel `lo` on. */
export interface Block {
  data: ArrayLike<number>;
  lo: Vec3;
  size: Vec3;
}

/** The voxels round one that are looked at for a border, at most this many away. */
export const MOST_VOXELS_AWAY = 5;

/** The cells of one region: how many, and how many of them have another region (or none) near. */
export interface CellCounts {
  /** Every cell read. */
  total: number;
  /** Those outside the label image, and those in it where it has no region. */
  beyond: number;
  empty: number;
  /** Of those where there is no region, the ones with a region near. */
  emptyNear: number;
  /** For each region with cells: its label, its cells, and those of them near a border. */
  labels: Float64Array;
  counts: Float64Array;
  near: Float64Array;
}

/**
 * The voxels (as steps along x, y and z) that can come within `near` mm of a
 * point somewhere in the voxel in the middle, the nearest first.
 */
export function voxelsRound(near: number, voxel: Vec3): Int32Array {
  if (!(near >= 0)) return new Int32Array(0);
  const reach = voxel.map((v) => Math.min(MOST_VOXELS_AWAY, Math.floor(near / v) + 1));
  const found: { d: number; at: number[] }[] = [];
  for (let z = -reach[2]; z <= reach[2]; ++z)
    for (let y = -reach[1]; y <= reach[1]; ++y)
      for (let x = -reach[0]; x <= reach[0]; ++x) {
        const at = [x, y, z];
        const d = Math.hypot(...at.map((o, k) => Math.max(0, Math.abs(o) - 1) * voxel[k]));
        if (d <= near && (x !== 0 || y !== 0 || z !== 0)) found.push({ d, at });
      }
  found.sort((a, b) => a.d - b.d);
  return Int32Array.from(found.flatMap((f) => f.at));
}

/** Counts cells by the region they lie in. */
export class CellCounter {
  /** Each cell's label: NaN outside the image, 0 where it has no region. */
  readonly values: Float64Array;
  /** 1 where another region (or none) comes near. */
  readonly near: Uint8Array;
  private readonly round: Int32Array;

  /**
   * `points`: x, y, z in voxels of the label image, whole numbers at the
   * voxels' middles.  `size` and `voxel`: the image's voxels, and one's
   * sides in mm.  `distance`: how near a border counts, mm; undefined to
   * leave borders alone.
   */
  constructor(
    private readonly points: Float64Array,
    private readonly size: Vec3,
    private readonly voxel: Vec3,
    private readonly distance?: number,
  ) {
    const n = points.length / 3;
    this.values = new Float64Array(n).fill(NaN);
    this.near = new Uint8Array(n);
    this.round = distance === undefined ? new Int32Array(0) : voxelsRound(distance, voxel);
  }

  /** The cells inside the image by the block of `side` voxels they lie in, with the voxels each block needs. */
  blocks(side: Vec3): { cells: Uint32Array; lo: Vec3; hi: Vec3 }[] {
    const { points, size } = this;
    const grid = size.map((n, k) => Math.ceil(n / side[k]));
    const n = points.length / 3;
    const keys = new Float64Array(n).fill(-1);
    const many = new Map<number, number>();
    for (let i = 0; i < n; ++i) {
      const v = [0, 1, 2].map((k) => Math.round(points[3 * i + k]));
      if (!v.every((x, k) => x >= 0 && x < size[k])) continue;
      const b = v.map((x, k) => Math.floor(x / side[k]));
      const key = b[0] + grid[0] * (b[1] + grid[1] * b[2]);
      keys[i] = key;
      many.set(key, (many.get(key) ?? 0) + 1);
    }
    const lists = new Map([...many].map(([key, count]) => [key, { cells: new Uint32Array(count), next: 0 }]));
    for (let i = 0; i < n; ++i) {
      if (keys[i] < 0) continue;
      const list = lists.get(keys[i])!;
      list.cells[list.next++] = i;
    }
    let away = 0;
    for (const o of this.round) away = Math.max(away, Math.abs(o));
    return [...lists]
      .sort(([a], [b]) => a - b)
      .map(([key, { cells }]) => {
        const b = [key % grid[0], Math.floor(key / grid[0]) % grid[1], Math.floor(key / (grid[0] * grid[1]))];
        return { cells, lo: b.map((c, k) => Math.max(0, c * side[k] - away)) as Vec3, hi: b.map((c, k) => Math.min(size[k], (c + 1) * side[k] + away)) as Vec3 };
      });
  }

  /** Looks cells up in the block that holds their voxels and those round them. */
  add(cells: Uint32Array, { data, lo, size: s }: Block): void {
    const { points, size, voxel, distance, round } = this;
    for (const i of cells) {
      const v = [0, 1, 2].map((k) => Math.round(points[3 * i + k]));
      const at = v[0] - lo[0] + s[0] * (v[1] - lo[1] + s[1] * (v[2] - lo[2]));
      const own = data[at];
      this.values[i] = own;
      if (distance === undefined) continue;
      const [fx, fy, fz] = [points[3 * i] - v[0], points[3 * i + 1] - v[1], points[3 * i + 2] - v[2]];
      for (let o = 0; o < round.length; o += 3) {
        const [ox, oy, oz] = [round[o], round[o + 1], round[o + 2]];
        const [x, y, z] = [v[0] + ox, v[1] + oy, v[2] + oz];
        if (x < 0 || y < 0 || z < 0 || x >= size[0] || y >= size[1] || z >= size[2]) continue;
        if (data[at + ox + s[0] * (oy + s[1] * oz)] === own) continue;
        // From the point to the nearest place of that voxel.
        const dx = Math.max(0, Math.abs(ox - fx) - 0.5) * voxel[0];
        const dy = Math.max(0, Math.abs(oy - fy) - 0.5) * voxel[1];
        const dz = Math.max(0, Math.abs(oz - fz) - 0.5) * voxel[2];
        if (dx * dx + dy * dy + dz * dz > distance * distance * (1 + 1e-9)) continue;
        this.near[i] = 1;
        break;
      }
    }
  }

  result(): CellCounts {
    const found = new Map<number, [number, number]>();
    let [beyond, empty, emptyNear] = [0, 0, 0];
    this.values.forEach((v, i) => {
      if (v !== v) ++beyond;
      else if (v === 0) {
        ++empty;
        emptyNear += this.near[i];
      } else {
        const c = found.get(v);
        if (c === undefined) found.set(v, [1, this.near[i]]);
        else {
          ++c[0];
          c[1] += this.near[i];
        }
      }
    });
    const all = [...found.values()];
    return { total: this.values.length, beyond, empty, emptyNear, labels: Float64Array.from(found.keys()), counts: Float64Array.from(all, (c) => c[0]), near: Float64Array.from(all, (c) => c[1]) };
  }
}
