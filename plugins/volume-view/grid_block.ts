/** An image's values on another image's voxels, for the workers that read two at once (annotations, object table). */
import type { Unread } from "@ngplatform/sdk/pieces";
import type { VolumeReader } from "./volume_reader.js";

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const isIdentity = (a: number[]) => a.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9);

/**
 * The image's values on another grid's block (`size` voxels from `lo`, x
 * fastest): each voxel's nearest image voxel, through `affine` (that grid's
 * voxels to the image's).  `exact` reads 64-bit floats, which hold labels
 * above 2^24 exactly, where 32-bit ones would round them.
 */
export async function gridBlock(reader: VolumeReader, level: number, lo: number[], size: number[], affine: number[], signal: AbortSignal, unread: Unread, exact = false): Promise<Float32Array | Float64Array> {
  const hi = lo.map((v, k) => v + size[k]);
  const read = (box: { lo: [number, number, number]; hi: [number, number, number] }) => (exact ? reader.exactRegion(level, box, signal, undefined, unread) : reader.rawRegion(level, box, signal, undefined, unread));
  if (isIdentity(affine)) {
    const { data } = await read({ lo: lo as [number, number, number], hi: hi as [number, number, number] });
    return data;
  }
  const at = (p: number[], r: number) => affine[4 * r] * p[0] + affine[4 * r + 1] * p[1] + affine[4 * r + 2] * p[2] + affine[4 * r + 3];
  const a = [Infinity, Infinity, Infinity];
  const b = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; ++c) {
    const p = [c & 1 ? hi[0] : lo[0] - 1, c & 2 ? hi[1] : lo[1] - 1, c & 4 ? hi[2] : lo[2] - 1];
    for (let r = 0; r < 3; ++r) {
      const v = at(p, r);
      a[r] = Math.min(a[r], Math.floor(v));
      b[r] = Math.max(b[r], Math.ceil(v) + 1);
    }
  }
  const region = await read({ lo: a as [number, number, number], hi: b as [number, number, number] });
  const n = size[0] * size[1] * size[2];
  const out = exact ? new Float64Array(n) : new Float32Array(n);
  out.fill(NaN);
  const rs = region.size;
  let i = 0;
  for (let z = lo[2]; z < hi[2]; ++z) {
    for (let y = lo[1]; y < hi[1]; ++y) {
      for (let x = lo[0]; x < hi[0]; ++x, ++i) {
        const X = Math.round(at([x, y, z], 0)) - a[0];
        const Y = Math.round(at([x, y, z], 1)) - a[1];
        const Z = Math.round(at([x, y, z], 2)) - a[2];
        if (X >= 0 && Y >= 0 && Z >= 0 && X < rs[0] && Y < rs[1] && Z < rs[2]) out[i] = region.data[X + rs[0] * (Y + rs[1] * Z)];
      }
    }
  }
  return out;
}
