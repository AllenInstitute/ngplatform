/** Warp files made for the tests: a known bending between two images, as programs write it. */
import { apply4, type Mat4 } from "../fit.js";

export type V = [number, number, number];
export const SIZE: V = [20, 24, 18];
/** The image that stays: 3 mm voxels, its first axis to the left. */
export const FIXED = Float64Array.from([-3, 0, 0, 30, 0, 3, 0, -35, 0, 0, 3, -25, 0, 0, 0, 1]);
/** The image that moves: 2 mm, turned about z. */
export const MOVING = Float64Array.from([0, 2, 0, -40, -2, 0, 0, 45, 0, 0, 2, -40, 0, 0, 0, 1]);
export const MOVING_SIZE: V = [45, 40, 40];
/** Where a place of the image that stays comes from: a turn, a shift and a smooth bending. */
export const LINEAR = Float64Array.from([0.98, -0.1, 0, 2, 0.1, 0.99, 0.05, -3, 0, -0.05, 1.05, 1, 0, 0, 0, 1]);
export const bend = (p: ArrayLike<number>): V => [p[0] + 2 * Math.sin(p[1] / 12), p[1] + 1.5 * Math.cos(p[2] / 10), p[2] + Math.sin(p[0] / 15)];
export const truth = (p: ArrayLike<number>): V => apply4(LINEAR, bend(p));

export const voxels = (size: V, each: (v: V, i: number) => void) => {
  let n = 0;
  for (let k = 0; k < size[2]; ++k) for (let j = 0; j < size[1]; ++j) for (let i = 0; i < size[0]; ++i) each([i, j, k], n++);
};

/** A NIfTI of vectors: `dim5` as ANTs, SPM and surfa keep them (x, y, z, 1, 3), else (x, y, z, 3) as FSL does. */
export function nifti(values: (v: V) => ArrayLike<number>, options: { intent?: number; dim5?: boolean; spacing?: number; affine?: Mat4 } = {}): Blob {
  const n = SIZE[0] * SIZE[1] * SIZE[2];
  const buffer = new ArrayBuffer(352 + 12 * n);
  const view = new DataView(buffer);
  const affine = options.affine ?? FIXED;
  view.setInt32(0, 348, true);
  (options.dim5 === false ? [4, ...SIZE, 3, 1, 1, 1] : [5, ...SIZE, 1, 3, 1, 1]).forEach((d, i) => view.setInt16(40 + 2 * i, d, true));
  view.setInt16(68, options.intent ?? 1007, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  [affine === FIXED ? 1 : 1, 3, 3, 3, 1, 1, 1, 1].forEach((d, i) => view.setFloat32(76 + 4 * i, d, true));
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setUint8(123, 2);
  view.setInt16(254, 1, true);
  for (let i = 0; i < 12; ++i) view.setFloat32(280 + 4 * i, affine[i], true);
  [0x6e, 0x2b, 0x31, 0].forEach((c, i) => view.setUint8(344 + i, c));
  const data = new Float32Array(buffer, 352);
  voxels(SIZE, (v, at) => {
    const p = values(v);
    for (let c = 0; c < 3; ++c) data[at + c * n] = p[c];
  });
  return new Blob([buffer]);
}

export const lps = (p: ArrayLike<number>): V => [-p[0], -p[1], p[2]];
export const minus = (a: ArrayLike<number>, b: ArrayLike<number>): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
