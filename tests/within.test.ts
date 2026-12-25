/** A computed image kept to a box: which voxels of each level, and its pieces cut from the whole image's. */
import { describe, expect, it } from "vitest";
import { cutLevels, cutPiece, voxelsWithin } from "../src/virtual/within.js";

describe("a computed image kept to a box", () => {
  it("takes the voxels whose middle is in the box, and always one", () => {
    expect(voxelsWithin(10, [0, 1])).toEqual([0, 10]);
    expect(voxelsWithin(10, [0.2, 0.5])).toEqual([2, 5]);
    // Edges on voxel edges, but for rounding.
    expect(voxelsWithin(10, [0.1 + 0.2, 0.7 - 1e-12])).toEqual([3, 7]);
    // Thinner than a voxel of a coarse level, and past the end.
    expect(voxelsWithin(4, [0.3, 0.31])).toEqual([1, 2]);
    expect(voxelsWithin(4, [1.2, 1.5])).toEqual([3, 4]);
  });

  it("starts each level where its first voxel is", () => {
    const levels = [
      { shape: [8, 20, 40], voxel: [1, 1, 1], origin: [0, 0, 0] },
      { shape: [4, 10, 20], voxel: [2, 2, 2], origin: [0.5, 0.5, 0.5] },
    ];
    const cut = cutLevels(levels, ["z", "y", "x"], { x: [0.5, 0.75], y: [0, 1], z: [0.25, 0.5] });
    expect(cut.from).toEqual([[2, 0, 20], [1, 0, 10]]);
    expect(cut.levels.map((l) => l.shape)).toEqual([[2, 20, 10], [1, 10, 5]]);
    expect(cut.levels.map((l) => l.origin)).toEqual([[2, 0, 20], [2.5, 0.5, 20.5]]);
  });

  it("cuts pieces from the whole image's, voxel for voxel", async () => {
    const full = [11, 9, 13];
    const chunk = [4, 4, 5];
    const value = (z: number, y: number, x: number) => 1 + z * 1000 + y * 50 + x;
    let reads = 0;
    const read = async ([c0, c1, c2]: number[]) => {
      reads++;
      const out = new Uint16Array(4 * 4 * 5);
      for (let z = 0; z < 4; z++) for (let y = 0; y < 4; y++) for (let x = 0; x < 5; x++) {
        const at = [c0 * 4 + z, c1 * 4 + y, c2 * 5 + x];
        if (at.every((v, k) => v < full[k])) out[(z * 4 + y) * 5 + x] = value(at[0], at[1], at[2]);
      }
      return out.buffer;
    };
    const from = [3, 2, 4];
    const shape = [7, 7, 8];
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let k = 0; k < 2; k++) {
      const got = new Uint16Array((await cutPiece([i, j, k], chunk, shape, from, read))!);
      for (let z = 0; z < 4; z++) for (let y = 0; y < 4; y++) for (let x = 0; x < 5; x++) {
        const p = [i * 4 + z, j * 4 + y, k * 5 + x];
        const inside = p.every((v, a) => v < shape[a]);
        expect(got[(z * 4 + y) * 5 + x]).toBe(inside ? value(p[0] + 3, p[1] + 2, p[2] + 4) : 0);
      }
    }
    expect(reads).toBeLessThanOrEqual(8 * 8);
    // Past its end: no piece.
    expect(await cutPiece([2, 0, 0], chunk, shape, from, read)).toBeUndefined();
    expect(await cutPiece([0, 0, 0], chunk, shape, from, async () => undefined)).toBeUndefined();
  });
});
