/** Growth to an edge: the blur is SciPy's, the random walk scikit-image's; shapes come back from one click, without their noise. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blur, growToEdge, randomWalk } from "../edge.js";
import type { Vec3 } from "../label_volume.js";

const CASES = JSON.parse(readFileSync(new URL("../../../tests/testdata/edge/expected.json", import.meta.url)).toString()) as { shape: number[]; values: number[]; blurred: number[]; marks: number[]; chance: number[] }[];
const most = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.max(...Array.from(a, (v, i) => Math.abs(v - b[i])));

describe("the parts of growth to an edge", () => {
  CASES.forEach((c, k) => {
    const n = [...c.shape].reverse() as Vec3;
    it(`blur as SciPy does: block ${k}`, () => expect(most(blur(Float32Array.from(c.values), n, 0.7), c.blurred)).toBeLessThan(2e-4));
    it(`walk as scikit-image does: block ${k}`, () => expect(most(randomWalk(Float32Array.from(c.values), n, Int8Array.from(c.marks)), c.chance)).toBeLessThan(3e-4));
  });
});

/** A block of 1 inside and 0 outside, an edge a voxel or two wide, and noise. */
function block(n: Vec3, inside: (x: number, y: number, z: number) => boolean, noise = 0.12) {
  const truth = new Uint8Array(n[0] * n[1] * n[2]);
  let i = 0;
  for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x, ++i) truth[i] = inside(x, y, z) ? 1 : 0;
  let s = 7;
  const random = () => ((s = Math.imul(s, 1103515245) + 12345) >>> 8) / 2 ** 24;
  const values = blur(Float32Array.from(truth), n, 1).map((v) => v + noise * (random() + random() + random() + random() - 2) * 1.73);
  return { truth, values };
}
const at = (n: Vec3, x: number, y: number, z: number) => x + n[0] * (y + n[1] * z);
const dice = (a: Uint8Array, b: Uint8Array) => {
  let [both, sum] = [0, 0];
  for (let i = 0; i < a.length; ++i) (both += a[i] & b[i]), (sum += a[i] + b[i]);
  return (2 * both) / sum;
};
const ball = (x: number, y: number, z: number, [cx, cy, cz]: number[], r: number) => (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2 < r * r;

describe("a structure grown from a click", () => {
  const n: Vec3 = [70, 50, 40];
  it("is found to its edge, in noise, from anywhere in it", () => {
    const { truth, values } = block(n, (x, y, z) => ball(x, y, z, [25, 25, 20], 12) || (x >= 25 && x < 58 && Math.hypot(y - 25, z - 20) < 5));
    for (const click of [at(n, 25, 25, 20), at(n, 52, 25, 20)]) {
      const { mask, limited } = growToEdge(values, n, [click]);
      expect(dice(mask, truth)).toBeGreaterThan(0.95);
      expect(limited).toBe(false);
    }
  });
  it("leaves out what a click says is not wanted, cut where it is narrow", () => {
    const { truth, values } = block(n, (x, y, z) => ball(x, y, z, [18, 25, 20], 11) || ball(x, y, z, [50, 25, 20], 11) || (x > 18 && x < 50 && Math.hypot(y - 25, z - 20) < 4));
    const [left, right] = [at(n, 18, 25, 20), at(n, 50, 25, 20)];
    expect(dice(growToEdge(values, n, [left]).mask, truth)).toBeGreaterThan(0.93);
    const { mask } = growToEdge(values, n, [left], [right]);
    const xs = Array.from(mask.keys()).filter((i) => mask[i]).map((i) => i % n[0]);
    expect(Math.max(...xs)).toBeGreaterThan(28);
    expect(Math.max(...xs)).toBeLessThan(41);
    expect(mask[left]).toBe(1);
  });
  it("says when it goes on past the block; keeps to a section; and stays out of where nothing was read", () => {
    const rod = block(n, (_x, y, z) => Math.hypot(y - 25, z - 20) < 8);
    expect(growToEdge(rod.values, n, [at(n, 35, 25, 20)]).limited).toBe(true);
    const flat: Vec3 = [70, 50, 1];
    const disc = block(flat, (x, y) => Math.hypot(x - 30, y - 25) < 13);
    expect(dice(growToEdge(disc.values, flat, [at(flat, 30, 25, 0)]).mask, disc.truth)).toBeGreaterThan(0.95);
    for (let i = 0; i < rod.values.length; ++i) if (i % n[0] > 50) rod.values[i] = NaN;
    const { mask } = growToEdge(rod.values, n, [at(n, 35, 25, 20)]);
    expect(Array.from(mask.keys()).filter((i) => mask[i] && i % n[0] > 50)).toEqual([]);
  });
});
