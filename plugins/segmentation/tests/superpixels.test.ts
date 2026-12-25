/** The brush that paints superpixels: whole, on one side of an edge, the same from anywhere in them, and quick. */
import { describe, expect, it } from "vitest";
import type { ImageBlock, Vec3 } from "../kernels.js";
import { paintVoxels } from "../kernels.js";
import { Stroke } from "../history.js";
import { LabelVolume } from "../label_volume.js";
import { holds, Superpixels } from "../superpixels.js";

const SIZE: Vec3 = [300, 200, 6];
/** Bright inside a disc in every section, dark outside; noise; nothing past x = 280. */
const bright = (x: number, y: number) => Math.hypot(x - 150, y - 100) < 40;
const value = (x: number, y: number, z: number) => (x >= 280 ? NaN : (bright(x, y) ? 200 : 100) + (((x * 7919 + y * 104729 + z * 1299709) % 101) / 101 - 0.5) * 40);
function superpixels() {
  let reads = 0;
  const s = new Superpixels(async (lo, hi): Promise<ImageBlock> => {
    ++reads;
    const from = lo.map((v) => Math.max(0, v)) as Vec3;
    const size = hi.map((v, k) => Math.min(SIZE[k], v) - from[k]) as Vec3;
    const data = new Float32Array(size[0] * size[1] * size[2]);
    for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x) data[i++] = value(from[0] + x, from[1] + y, from[2] + z);
    return { lo: from, size, data };
  });
  return { s, reads: () => reads };
}
const CELL: Vec3 = [12, 12, 12];

describe("superpixels", () => {
  it("keep to one side of an edge, and are about the size asked for", async () => {
    const { s } = superpixels();
    let [wrong, all, count] = [0, 0, 0];
    for (let a = 0; a < 40; ++a) {
      for (const r of [36, 44]) {
        const at = [Math.round(150 + r * Math.cos(a / 6.3)), Math.round(100 + r * Math.sin(a / 6.3)), 2] as Vec3;
        const mask = (await s.at(at, 2, CELL))!;
        expect(holds(mask, at)).toBe(true);
        mask.data.forEach((on, i) => {
          if (!on) return;
          ++all;
          if (bright(mask.lo[0] + (i % mask.size[0]), mask.lo[1] + Math.floor(i / mask.size[0])) !== bright(at[0], at[1])) ++wrong;
        });
        ++count;
      }
    }
    expect(wrong / all).toBeLessThan(0.01);
    expect(all / count).toBeGreaterThan(70);
    expect(all / count).toBeLessThan(220);
  });

  it("are the same from anywhere in them, and read once", async () => {
    const { s, reads } = superpixels();
    const mask = (await s.at([100, 60, 3], 2, CELL))!;
    const before = reads();
    let same = 0;
    for (let i = 0; i < mask.data.length; ++i) {
      if (!mask.data[i]) continue;
      const again = (await s.at([mask.lo[0] + (i % mask.size[0]), mask.lo[1] + Math.floor(i / mask.size[0]), 3], 2, CELL))!;
      if (again.lo.join() === mask.lo.join() && again.data.join() === mask.data.join()) ++same;
    }
    // (One that lies over two tiles can differ by a voxel or two between them.)
    expect(same).toBeGreaterThan(0.9 * mask.data.reduce((a, b) => a + b));
    expect(reads() - before).toBeLessThan(4);
  });

  it("lie in the section across any axis; none where there is no image; painting obeys what may be painted over", async () => {
    const { s } = superpixels();
    expect((await s.at([150, 100, 3], 0, CELL))!.size[0]).toBe(1);
    expect(await s.at([290, 100, 3], 2, CELL)).toBeUndefined();
    const mask = (await s.at([150, 100, 3], 2, CELL))!;
    const v = new LabelVolume(SIZE, "uint8", Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), "t");
    const stroke = new Stroke(v);
    stroke.set(150, 100, 3, 9);
    const n = mask.data.reduce((a, b) => a + b);
    expect(paintVoxels(stroke, mask, { value: 2, only: 0 })).toBe(n - 1);
    expect([v.get(150, 100, 3), v.get(151, 100, 3), v.get(151, 100, 2)]).toEqual([9, 2, 0]);
  });
});
