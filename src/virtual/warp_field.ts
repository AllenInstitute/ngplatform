/**
 * A bending of space read from a warp file, whichever program wrote it: a
 * displacement field on a regular grid between two linear maps.
 *
 * The place x (RAS mm) of the image that stays goes to the place in the image
 * that moves
 *
 *     fromGrid ( q + u(q) ),   q = toGrid x
 *
 * q being millimetres along the field's own grid, so u is looked up by its
 * samples alone, however the grid lies.  The linear part is taken out of the
 * samples, so u holds the bending only: it is small, which coarser levels and
 * the way back (`PointMover.toFixed`) both rely on.
 *
 * Read by the plugin that opens such files, kept as a file of its own
 * (`warpBlob`), served to the views as an OME-Zarr transformation
 * (images/warps.ts), and used to move points, lines and surfaces
 * (vectors/bent.ts).
 */
import { apply4, invert4, type Mat4, multiply4 } from "../core/mat4.js";

export type Vec3 = [number, number, number];

export interface WarpField {
  /** Samples along the grid's axes, the first varying fastest. */
  size: Vec3;
  /** Millimetres between samples. */
  spacing: Vec3;
  /** RAS mm in the image that stays to mm along the grid (sample i at i × spacing). */
  toGrid: Mat4;
  /** Mm along the grid, once displaced, to RAS mm in the image that moves. */
  fromGrid: Mat4;
  /** Displacements, mm along the grid: all along its first axis, then the second, then the third. */
  displacements: Float32Array;
}

/** What a field does, for the reader of it. */
export interface WarpSummary {
  /** The bending beyond the linear part, mm in the image that moves: half of the samples by less, 99 in 100 by less, and the most (often in the empty space round an image). */
  half: number;
  nearly: number;
  most: number;
  /** Cells of the grid turned inside out, where the bending folds. */
  folded: number;
  /** Samples the file gives no place for (the linear part is used there). */
  without: number;
}

/**
 * The field between two images where the views show them: `fixed` and `moving`
 * take each image's places in its own file (RAS mm) to its places in the views.
 */
export function placedWarp(field: WarpField, { fixed, moving }: { fixed: Mat4; moving: Mat4 }): WarpField {
  return { ...field, toGrid: multiply4(field.toGrid, invert4(fixed)), fromGrid: multiply4(moving, field.fromGrid) };
}

const determinant = (m: ArrayLike<number>) => m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);

/** The linear map (4 × 4) nearest, by least squares, to sending each grid sample's place to `places` (those that are numbers). */
export function linearFit(size: Vec3, gridToRas: Mat4, places: Float32Array): Mat4 {
  // In sample numbers from the middle, scaled to about one, so the sums are well conditioned.
  const middle = size.map((n) => (n - 1) / 2);
  const half = size.map((n) => Math.max(1, (n - 1) / 2));
  const a = Array.from({ length: 4 }, () => new Float64Array(7));
  const p = [0, 0, 0, 1];
  const steps = size.map((n) => Math.max(1, Math.floor(n / 48)));
  for (let k = 0; k < size[2]; k += steps[2]) {
    p[2] = (k - middle[2]) / half[2];
    for (let j = 0; j < size[1]; j += steps[1]) {
      p[1] = (j - middle[1]) / half[1];
      for (let i = 0; i < size[0]; i += steps[0]) {
        const at = 3 * (i + size[0] * (j + size[1] * k));
        if (Number.isNaN(places[at])) continue;
        p[0] = (i - middle[0]) / half[0];
        for (let r = 0; r < 4; ++r) {
          for (let c = 0; c < 4; ++c) a[r][c] += p[r] * p[c];
          for (let c = 0; c < 3; ++c) a[r][4 + c] += p[r] * places[at + c];
        }
      }
    }
  }
  for (let c = 0; c < 4; ++c) {
    let pivot = c;
    for (let r = c + 1; r < 4; ++r) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r;
    if (!(Math.abs(a[pivot][c]) > 1e-9)) throw new Error("the warp gives places on fewer than three axes, so it bends nothing in three dimensions");
    [a[c], a[pivot]] = [a[pivot], a[c]];
    for (let r = 0; r < 4; ++r) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 7; ++k) a[r][k] -= f * a[c][k];
    }
  }
  const scaled = Float64Array.from([
    1 / half[0], 0, 0, -middle[0] / half[0],
    0, 1 / half[1], 0, -middle[1] / half[1],
    0, 0, 1 / half[2], -middle[2] / half[2],
    0, 0, 0, 1,
  ]);
  const fit = Float64Array.from([0, 1, 2].flatMap((c) => [0, 1, 2, 3].map((r) => a[r][4 + c] / a[r][r])).concat([0, 0, 0, 1]));
  return multiply4(multiply4(fit, scaled), invert4(gridToRas));
}

/**
 * The field that sends each sample of a grid (`gridToRas`: sample numbers to
 * RAS mm in the image that stays) to its `places`: x, y, z after each other,
 * RAS mm in the image that moves, NaN where there is none.
 */
export function warpFromPlaces(size: Vec3, gridToRas: Mat4, places: Float32Array): { field: WarpField; summary: WarpSummary } {
  const n = size[0] * size[1] * size[2];
  if (size.some((s) => s < 2)) throw new Error("the warp is a single plane, and only warps in three dimensions are read");
  if (Math.abs(determinant(gridToRas)) < 1e-12) throw new Error("the file puts the warp's whole grid in one plane");
  const spacing = [0, 1, 2].map((k) => Math.hypot(gridToRas[k], gridToRas[4 + k], gridToRas[8 + k])) as Vec3;
  const unscale = Float64Array.from([1 / spacing[0], 0, 0, 0, 0, 1 / spacing[1], 0, 0, 0, 0, 1 / spacing[2], 0, 0, 0, 0, 1]);
  const axes = multiply4(gridToRas, unscale);
  const linear = linearFit(size, gridToRas, places);
  if (!(Math.abs(determinant(linear)) > 1e-6)) throw new Error("the warp squeezes the whole image flat, so it was not read rightly or is damaged");
  const fromGrid = multiply4(linear, axes);
  const back = invert4(fromGrid);
  const displacements = new Float32Array(3 * n);
  const sizes = new Float32Array(n);
  let without = 0;
  let most = 0;
  for (let k = 0, v = 0; k < size[2]; ++k) {
    for (let j = 0; j < size[1]; ++j) {
      for (let i = 0; i < size[0]; ++i, ++v) {
        const [x, y, z] = [places[3 * v], places[3 * v + 1], places[3 * v + 2]];
        if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) {
          ++without;
          continue;
        }
        const u = back[0] * x + back[1] * y + back[2] * z + back[3] - i * spacing[0];
        const w = back[4] * x + back[5] * y + back[6] * z + back[7] - j * spacing[1];
        const t = back[8] * x + back[9] * y + back[10] * z + back[11] - k * spacing[2];
        displacements[v] = u;
        displacements[n + v] = w;
        displacements[2 * n + v] = t;
        const mm = Math.hypot(fromGrid[0] * u + fromGrid[1] * w + fromGrid[2] * t, fromGrid[4] * u + fromGrid[5] * w + fromGrid[6] * t, fromGrid[8] * u + fromGrid[9] * w + fromGrid[10] * t);
        sizes[v] = mm;
        if (mm > most) most = mm;
      }
    }
  }
  if (without === n) throw new Error("the warp gives no place for any of its samples");
  sizes.sort();
  const field = { size, spacing, toGrid: invert4(axes), fromGrid, displacements };
  const least = (share: number) => sizes[without + Math.min(n - without - 1, Math.floor((n - without) * share))];
  return { field, summary: { half: least(0.5), nearly: least(0.99), most, folded: foldedCells(field), without } };
}

/** Cells whose corner at the lowest sample is turned inside out by the displacements. */
export function foldedCells({ size, spacing, displacements: u }: WarpField): number {
  const [nx, ny, nz] = size;
  const n = nx * ny * nz;
  const step = [1, nx, nx * ny];
  let folded = 0;
  const m = new Float64Array(9);
  for (let k = 0; k + 1 < nz; ++k) {
    for (let j = 0; j + 1 < ny; ++j) {
      for (let i = 0; i + 1 < nx; ++i) {
        const v = i + nx * (j + ny * k);
        for (let c = 0; c < 3; ++c) for (let a = 0; a < 3; ++a) m[3 * c + a] = (u[c * n + v + step[a]] - u[c * n + v]) / spacing[a] + (a === c ? 1 : 0);
        if (m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]) <= 0) ++folded;
      }
    }
  }
  return folded;
}

// ---------------------------------------------------------------- its file

/** A warp kept as a file: this many bytes of header (a number), the header (JSON), then the displacements. */
export const WARP_FILE = /\.vwarp$/i;

export function warpBlob(field: WarpField): Blob {
  const head = new TextEncoder().encode(JSON.stringify({ size: field.size, spacing: field.spacing, toGrid: [...field.toGrid], fromGrid: [...field.fromGrid] }));
  // (The numbers after it start at a multiple of 4.)
  const padded = new Uint8Array(4 * Math.ceil(head.length / 4)).fill(32);
  padded.set(head);
  return new Blob([Uint32Array.of(padded.length), padded, field.displacements as Float32Array<ArrayBuffer>]);
}

export async function readWarpBlob(blob: Blob): Promise<WarpField> {
  const length = new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0, true);
  const head = JSON.parse(await blob.slice(4, 4 + length).text()) as { size: Vec3; spacing: Vec3; toGrid: number[]; fromGrid: number[] };
  const displacements = new Float32Array(await blob.slice(4 + length).arrayBuffer());
  if (displacements.length !== 3 * head.size[0] * head.size[1] * head.size[2]) throw new Error("the warp's file is cut short");
  return { size: head.size, spacing: head.spacing, toGrid: Float64Array.from(head.toGrid), fromGrid: Float64Array.from(head.fromGrid), displacements };
}

// ---------------------------------------------------------------- points

/** The most steps the way back takes for a point. */
const STEPS = 60;

/** Moves points through a field, both ways. RAS mm in and out. */
export class PointMover {
  private readonly back: Mat4;
  private readonly fromAxes: Mat4;
  private readonly tolerance: number;
  /** Points the way back found no place for to within a hundredth of a sample: where the bending folds. */
  unsettled = 0;

  constructor(readonly field: WarpField) {
    this.back = invert4(field.fromGrid);
    this.fromAxes = invert4(field.toGrid);
    this.tolerance = 1e-4 * Math.min(...field.spacing);
  }

  /** The displacement at q (mm along the grid), between samples linearly; past the grid's edge, the edge's. */
  private displacement(x: number, y: number, z: number, out: Float64Array): void {
    const { size, spacing, displacements: u } = this.field;
    const [nx, ny, nz] = size;
    const px = Math.min(Math.max(x / spacing[0], 0), nx - 1);
    const py = Math.min(Math.max(y / spacing[1], 0), ny - 1);
    const pz = Math.min(Math.max(z / spacing[2], 0), nz - 1);
    const i = Math.min(Math.floor(px), nx - 2);
    const j = Math.min(Math.floor(py), ny - 2);
    const k = Math.min(Math.floor(pz), nz - 2);
    const [fx, fy, fz] = [px - i, py - j, pz - k];
    const sy = nx;
    const sz = nx * ny;
    const n = sz * nz;
    for (let c = 0, v = i + sy * j + sz * k; c < 3; ++c, v += n) {
      const a = (u[v] * (1 - fx) + u[v + 1] * fx) * (1 - fy) + (u[v + sy] * (1 - fx) + u[v + sy + 1] * fx) * fy;
      const b = (u[v + sz] * (1 - fx) + u[v + sz + 1] * fx) * (1 - fy) + (u[v + sz + sy] * (1 - fx) + u[v + sz + sy + 1] * fx) * fy;
      out[c] = a * (1 - fz) + b * fz;
    }
  }

  private readonly d = new Float64Array(3);

  /** From the image that stays to the one that moves, as the file says it. */
  toMoving(p: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    const q = apply4(this.field.toGrid, p);
    this.displacement(q[0], q[1], q[2], this.d);
    const r = apply4(this.field.fromGrid, [q[0] + this.d[0], q[1] + this.d[1], q[2] + this.d[2]]);
    [out[0], out[1], out[2]] = r;
    return out;
  }

  /** From the image that moves to the one that stays: the place the field sends to p. */
  toFixed(p: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    const q = apply4(this.back, p);
    this.settle(q);
    const r = apply4(this.fromAxes, q);
    [out[0], out[1], out[2]] = r;
    return out;
  }

  /**
   * Moves many points in place (x, y, z after each other): `before` takes them
   * to RAS mm and `after` takes them from there.
   */
  moveAll(points: Float32Array | Float64Array, way: "toFixed" | "toMoving", before: Mat4, after: Mat4): void {
    const a = multiply4(way === "toFixed" ? this.back : this.field.toGrid, before);
    const b = multiply4(after, way === "toFixed" ? this.fromAxes : this.field.fromGrid);
    const q = [0, 0, 0];
    const d = this.d;
    for (let i = 0; i + 2 < points.length; i += 3) {
      const [x, y, z] = [points[i], points[i + 1], points[i + 2]];
      q[0] = a[0] * x + a[1] * y + a[2] * z + a[3];
      q[1] = a[4] * x + a[5] * y + a[6] * z + a[7];
      q[2] = a[8] * x + a[9] * y + a[10] * z + a[11];
      if (way === "toFixed") this.settle(q);
      else {
        this.displacement(q[0], q[1], q[2], d);
        q[0] += d[0];
        q[1] += d[1];
        q[2] += d[2];
      }
      points[i] = b[0] * q[0] + b[1] * q[1] + b[2] * q[2] + b[3];
      points[i + 1] = b[4] * q[0] + b[5] * q[1] + b[6] * q[2] + b[7];
      points[i + 2] = b[8] * q[0] + b[9] * q[1] + b[10] * q[2] + b[11];
    }
  }

  /**
   * Turns a displaced place (mm along the grid) into the one it came from,
   * step by step, each step taking off what is still missing.  A step that
   * makes it worse is halved, so it also settles where the bending is steep.
   */
  private settle(t: number[]): void {
    const d = this.d;
    this.displacement(t[0], t[1], t[2], d);
    let [x, y, z] = [t[0] - d[0], t[1] - d[1], t[2] - d[2]];
    this.displacement(x, y, z, d);
    let [ex, ey, ez] = [t[0] - x - d[0], t[1] - y - d[1], t[2] - z - d[2]];
    let error = Math.hypot(ex, ey, ez);
    let share = 1;
    for (let i = 0; i < STEPS && error > this.tolerance; ++i) {
      const [nx, ny, nz] = [x + share * ex, y + share * ey, z + share * ez];
      this.displacement(nx, ny, nz, d);
      const [fx, fy, fz] = [t[0] - nx - d[0], t[1] - ny - d[1], t[2] - nz - d[2]];
      const next = Math.hypot(fx, fy, fz);
      if (next < error) {
        [x, y, z, ex, ey, ez, error] = [nx, ny, nz, fx, fy, fz, next];
        share = Math.min(1, share * 1.5);
      } else share /= 2;
    }
    if (error > 100 * this.tolerance) ++this.unsettled;
    [t[0], t[1], t[2]] = [x, y, z];
  }
}
