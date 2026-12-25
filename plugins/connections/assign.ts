/**
 * Streamlines counted between regions, by MRtrix3's rules (tck2connectome):
 * each end belongs to the region of the nearest labelled voxel whose centre
 * is within a distance, and a streamline with an end in no region counts
 * nowhere.  Pure: ./connect_worker.ts runs it.
 */

/** A label image as regions: 0 for none, else a region's number from 1. */
export interface RegionVolume {
  /** x fastest. */
  regions: Uint16Array;
  size: [number, number, number];
  /** Rows of a 3 × 4 matrix from voxels to millimetres. */
  voxelToMm: ArrayLike<number>;
}

export class EndFinder {
  /** Voxel steps, the nearest first. */
  private readonly steps: { d: [number, number, number]; least: number }[] = [];
  private readonly linear: number[];

  /** `radius` in mm; 0: the voxel the end is in. */
  constructor(
    private readonly volume: RegionVolume,
    private readonly radius: number,
  ) {
    const m = volume.voxelToMm;
    this.linear = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
    if (radius <= 0) return;
    // An end is at most half a voxel from the centre of the one it is in.
    const far = (x: number, y: number, z: number) => this.length(x, y, z);
    const half = Math.max(far(0.5, 0.5, 0.5), far(-0.5, 0.5, 0.5), far(0.5, -0.5, 0.5), far(0.5, 0.5, -0.5));
    const edge = [far(1, 0, 0), far(0, 1, 0), far(0, 0, 1)];
    const reach = edge.map((e) => Math.ceil((radius + half) / e) + 1);
    for (let z = -reach[2]; z <= reach[2]; ++z) {
      for (let y = -reach[1]; y <= reach[1]; ++y) {
        for (let x = -reach[0]; x <= reach[0]; ++x) {
          const least = far(x, y, z) - half;
          if (least < radius) this.steps.push({ d: [x, y, z], least });
        }
      }
    }
    this.steps.sort((a, b) => a.least - b.least);
  }

  private length(x: number, y: number, z: number): number {
    const m = this.linear;
    return Math.hypot(m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z);
  }

  /** The region an end at this voxel coordinate belongs to; 0 for none. */
  at(x: number, y: number, z: number): number {
    const { regions, size } = this.volume;
    const [cx, cy, cz] = [Math.round(x), Math.round(y), Math.round(z)];
    if (this.steps.length === 0) return cx < 0 || cy < 0 || cz < 0 || cx >= size[0] || cy >= size[1] || cz >= size[2] ? 0 : regions[cx + size[0] * (cy + size[1] * cz)];
    let found = 0;
    let best = this.radius;
    for (const { d, least } of this.steps) {
      if (least >= best) break;
      const [vx, vy, vz] = [cx + d[0], cy + d[1], cz + d[2]];
      if (vx < 0 || vy < 0 || vz < 0 || vx >= size[0] || vy >= size[1] || vz >= size[2]) continue;
      const region = regions[vx + size[0] * (vy + size[1] * vz)];
      if (region === 0) continue;
      const far = this.length(vx - x, vy - y, vz - z);
      if (far < best) {
        best = far;
        found = region;
      }
    }
    return found;
  }
}

/** Sums between each two of `n` regions; both halves are kept filled. */
export class Between {
  readonly count: Float64Array;
  readonly length: Float64Array;
  /** The sum of 1 / length. */
  readonly inverse: Float64Array;
  /** The sum of the streamlines' mean values, and how many had one. */
  readonly value: Float64Array;
  readonly valued: Float64Array;
  streamlines = 0;
  /** With an end in no region. */
  unassigned = 0;

  constructor(readonly n: number) {
    [this.count, this.length, this.inverse, this.value, this.valued] = Array.from({ length: 5 }, () => new Float64Array(n * n));
  }

  /** Streamlines in voxel coordinates; `lengths` in mm, `values` one a streamline, if any. */
  add({ offsets, positions: p }: { offsets: ArrayLike<number>; positions: ArrayLike<number> }, finder: EndFinder, lengths: ArrayLike<number>, values?: ArrayLike<number>): void {
    for (let t = 0; t + 1 < offsets.length; ++t) {
      const first = 3 * offsets[t];
      const last = 3 * (offsets[t + 1] - 1);
      ++this.streamlines;
      const a = last < first ? 0 : finder.at(p[first], p[first + 1], p[first + 2]);
      const b = a === 0 ? 0 : finder.at(p[last], p[last + 1], p[last + 2]);
      if (b === 0) {
        ++this.unassigned;
        continue;
      }
      const known = values !== undefined && Number.isFinite(values[t]);
      for (const k of a === b ? [(a - 1) * this.n + b - 1] : [(a - 1) * this.n + b - 1, (b - 1) * this.n + a - 1]) {
        this.count[k] += 1;
        this.length[k] += lengths[t];
        if (lengths[t] > 0) this.inverse[k] += 1 / lengths[t];
        if (known) {
          this.value[k] += values[t];
          this.valued[k] += 1;
        }
      }
    }
  }
}

/** Entry by entry, a over b; `none` where b is 0. */
export const over = (a: Float64Array, b: Float64Array, none = 0): Float64Array => a.map((v, i) => (b[i] === 0 ? none : v / b[i]));

/** The count for each cubic centimetre of the two regions' mean volume (volumes in mm³). */
export function perVolume(count: Float64Array, volumes: ArrayLike<number>): Float64Array {
  const n = volumes.length;
  return count.map((v, i) => (v === 0 ? 0 : (2000 * v) / (volumes[Math.floor(i / n)] + volumes[i % n])));
}
