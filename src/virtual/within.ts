/**
 * A computed image kept to a box of its source: each level is the part of
 * the source's level the box covers, so what is outside is not computed, and
 * the image under it still shows there.  The pieces asked for are cut from
 * those of the whole computed image, which is computed in pieces of its own.
 */

/** A box as shares (0 to 1) of an image's length along x, y and z. */
export type Within = Record<"x" | "y" | "z", [number, number]>;

export interface CropLevel {
  shape: number[];
  voxel: number[];
  origin: number[];
}

/** The voxels of one level that lie in the box: those whose middle does, and always one. */
export function voxelsWithin(n: number, [from, to]: [number, number]): [number, number] {
  const clamp = (v: number) => Math.min(n, Math.max(0, v));
  // (To a millionth of a voxel: a box along voxel edges takes no voxel more for its rounding.)
  const edge = (f: number) => clamp(Math.ceil(f * n - 0.5 - 1e-6));
  const [a, b] = [edge(Math.min(from, to)), edge(Math.max(from, to))];
  if (b > a) return [a, b];
  const at = Math.min(n - 1, Math.max(0, Math.floor(((from + to) / 2) * n)));
  return [at, at + 1];
}

/** Each level cut to the box, and the voxel of the whole level each starts at. */
export function cutLevels<L extends CropLevel>(levels: readonly L[], names: readonly string[], within: Within): { levels: L[]; from: number[][] } {
  const cut = levels.map((l) => l.shape.map((n, a) => voxelsWithin(n, within[names[a] as "x"] ?? [0, 1])));
  return {
    levels: levels.map((l, i) => ({
      ...l,
      shape: cut[i].map(([a, b]) => b - a),
      origin: l.origin.map((o, a) => o + cut[i][a][0] * l.voxel[a]),
    })),
    from: cut.map((c) => c.map(([a]) => a)),
  };
}

/**
 * Piece `index` of an image that starts at voxel `from` of another, cut from
 * that one's pieces (`read` gives one's bytes, undefined where there is
 * none).  `shape` is the cut image's own.  Three axes, one value a voxel.
 */
export async function cutPiece(index: readonly number[], chunk: readonly number[], shape: readonly number[], from: readonly number[], read: (index: number[]) => Promise<ArrayBuffer | undefined>): Promise<ArrayBuffer | undefined> {
  const lo = index.map((i, a) => i * chunk[a]);
  const hi = lo.map((v, a) => Math.min(v + chunk[a], shape[a]));
  if (lo.some((v, a) => v >= hi[a])) return undefined;
  const first = lo.map((v, a) => Math.floor((v + from[a]) / chunk[a]));
  const last = hi.map((v, a) => Math.floor((v + from[a] - 1) / chunk[a]));
  const wanted: number[][] = [];
  for (let z = first[0]; z <= last[0]; z++) for (let y = first[1]; y <= last[1]; y++) for (let x = first[2]; x <= last[2]; x++) wanted.push([z, y, x]);
  const pieces = await Promise.all(wanted.map(async (at) => ({ at, bytes: await read(at) })));
  const voxels = chunk[0] * chunk[1] * chunk[2];
  let out: Uint8Array | undefined;
  for (const { at, bytes } of pieces) {
    if (bytes === undefined) continue;
    const size = bytes.byteLength / voxels;
    if (!Number.isInteger(size)) throw new Error("a piece of the filtered image is not the size it should be");
    out ??= new Uint8Array(bytes.byteLength);
    const src = new Uint8Array(bytes);
    // Where this one starts in the cut image, and the part of it wanted.
    const start = at.map((i, k) => i * chunk[k] - from[k]);
    const a = start.map((v, k) => Math.max(lo[k], v));
    const b = start.map((v, k) => Math.min(hi[k], v + chunk[k]));
    const voxel = (p: number[], origin: number[]) => (((p[0] - origin[0]) * chunk[1] + (p[1] - origin[1])) * chunk[2] + (p[2] - origin[2])) * size;
    for (let z = a[0]; z < b[0]; z++)
      for (let y = a[1]; y < b[1]; y++) {
        const s = voxel([z, y, a[2]], start);
        out.set(src.subarray(s, s + (b[2] - a[2]) * size), voxel([z, y, a[2]], lo));
      }
  }
  return out?.buffer as ArrayBuffer | undefined;
}
