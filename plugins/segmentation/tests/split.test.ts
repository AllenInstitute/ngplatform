/** Touching objects cut apart: scikit-image's watershed, voxel for voxel, from the same seeds as its reconstruction finds. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Vec3 } from "../label_volume.js";
import { depthOf, seedsOf, split, watershed } from "../split.js";

interface Case {
  shape: number[];
  spacing: number[];
  neck: number;
  bits: number[];
  seeds: number[];
  labels: number[];
}
const CASES = JSON.parse(readFileSync(new URL("../../../tests/testdata/split/expected.json", import.meta.url)).toString()) as Case[];

describe("a clump split", () => {
  CASES.forEach((c, k) => {
    const n = [...c.shape].reverse() as Vec3;
    const spacing = [...c.spacing].reverse();
    const mask = Uint8Array.from({ length: n[0] * n[1] * n[2] }, (_v, i) => (c.bits[i >> 3] >> (i & 7)) & 1);
    it(`as scikit-image does: clump ${k}`, () => {
      const depth = depthOf(mask, n, spacing);
      expect(seedsOf(depth, mask, n, c.neck)).toEqual(c.seeds);
      const inside = (l: Int32Array) => Array.from(l).filter((_v, i) => mask[i] === 1);
      expect(inside(watershed((i) => -depth[i], c.seeds, mask, n))).toEqual(c.labels);
      const { labels, count } = split(mask, n, spacing, c.neck);
      expect([count, inside(labels)]).toEqual([c.seeds.length, c.labels]);
    });
  });
  it("leaves one ball whole", () => {
    const n: Vec3 = [21, 21, 21];
    const ball = Uint8Array.from({ length: 9261 }, (_v, i) => Number(((i % 21) - 10) ** 2 + ((Math.floor(i / 21) % 21) - 10) ** 2 + (Math.floor(i / 441) - 10) ** 2 <= 64));
    expect(split(ball, n, [1, 1, 1], 1).count).toBe(1);
  });
});
