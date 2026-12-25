import { describe, expect, it } from "vitest";
import { type Eye, featureNames, featuresOf, gaussian, marginsOf } from "../features.js";
import { randomFrom } from "../forest.js";

const EYE: Eye = { sizes: [0.7, 1.6, 3.5], flat: false, sides: [1, 1, 1] };

/** A box with its margins, from a function of the place in the image. */
function box(eye: Eye, lo: number[], size: number[], f: (x: number, y: number, z: number) => number) {
  const m = marginsOf(eye);
  const n = size.map((s, k) => s + 2 * m[k]) as [number, number, number];
  const data = new Float32Array(n[0] * n[1] * n[2]);
  let i = 0;
  for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x) data[i++] = f(lo[0] - m[0] + x, lo[1] - m[1] + y, lo[2] - m[2] + z);
  return featuresOf(data, n, eye);
}
/** The features of the box's first voxel, by name. */
const named = (eye: Eye, out: Float32Array, n = 1) => Object.fromEntries(featureNames(eye).map((name, c) => [name, out[c * n]]));

/** Noise that a place always has. */
const noise = (x: number, y: number, z: number) => randomFrom((x + 100) * 73856093 ^ (y + 100) * 19349663 ^ (z + 100) * 83492791)();

describe("what a voxel looks like", () => {
  it("has kernels that are exact on level, sloping and bowl-shaped images, however narrow", () => {
    for (const s of [0.05, 0.3, 1, 4.2]) {
      const sum = (o: 0 | 1 | 2, f: (x: number) => number) => {
        const { weights, odd } = gaussian(s, o);
        return weights.reduce((t, w, i) => t + (i === 0 ? w * f(0) : w * (f(i) + (odd ? -1 : 1) * f(-i))), 0);
      };
      expect(sum(0, () => 1)).toBeCloseTo(1, 10);
      expect(sum(1, (x) => 3 * x + 2)).toBeCloseTo(3, 10);
      expect(sum(2, (x) => x * x + x + 7)).toBeCloseTo(2, 10);
    }
  });

  it("measures a slope and a bowl as they are", () => {
    const slope = named(EYE, box(EYE, [5, 6, 7], [1, 1, 1], (x, y, z) => 2 * x - y + 2 * z));
    expect(slope["value"]).toBeCloseTo(18, 4);
    for (const s of EYE.sizes) {
      expect(slope[`smooth@${s}`]).toBeCloseTo(18, 3);
      expect(slope[`steep@${s}`]).toBeCloseTo(3, 3);
      expect(slope[`blob@${s}`]).toBeCloseTo(0, 3);
      expect(slope[`texture1@${s}`]).toBeCloseTo(9, 2);
      expect(slope[`texture3@${s}`]).toBeCloseTo(0, 2);
    }
    const bowl = named(EYE, box(EYE, [0, 0, 0], [1, 1, 1], (x, y, z) => 3 * x * x + y * y - z * z + x * y));
    // The Hessian [[6, 1, 0], [1, 2, 0], [0, 0, -2]].
    expect(bowl["blob@1.6"]).toBeCloseTo(6, 3);
    expect(bowl["shape1@1.6"]).toBeCloseTo(4 + Math.sqrt(5), 3);
    expect(bowl["shape2@1.6"]).toBeCloseTo(4 - Math.sqrt(5), 3);
    expect(bowl["shape3@1.6"]).toBeCloseTo(-2, 3);
  });

  it("is the same for a voxel whatever box it is worked out in, a section across any axis or a block", () => {
    for (const flat of [false, true]) {
      const eye: Eye = { sizes: [1, 3.5], flat, sides: [1, 1, 2.5] };
      const channels = featureNames(eye).length;
      const all = box(eye, [0, 0, 0], [9, 8, 7], noise);
      expect(all.length).toBe(channels * 9 * 8 * 7);
      for (const [lo, size] of [[[0, 0, 3], [9, 8, 1]], [[0, 5, 0], [9, 1, 7]], [[4, 0, 0], [1, 8, 7]], [[2, 3, 1], [4, 3, 5]]]) {
        const part = box(eye, lo, size, noise);
        const n = size[0] * size[1] * size[2];
        let worst = 0;
        for (let c = 0; c < channels; ++c) for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x, ++i) worst = Math.max(worst, Math.abs(part[c * n + i] - all[c * 504 + lo[0] + x + 9 * (lo[1] + y + 8 * (lo[2] + z))]));
        expect(worst).toBeLessThan(2e-6);
      }
    }
  });

  it("takes sections by themselves when asked", () => {
    const eye: Eye = { sizes: [2], flat: true, sides: [1, 1, 1] };
    expect(marginsOf(eye)[2]).toBe(0);
    const of = (z: number) => named(eye, box(eye, [0, 0, z], [1, 1, 1], (x, y, k) => (k === 0 ? 2 * x : 50 + y * 9)));
    expect(of(0)["steep@2"]).toBeCloseTo(2, 4);
    expect(of(0)["smooth@2"]).toBeCloseTo(0, 4);
    expect(of(1)["steep@2"]).toBeCloseTo(9, 4);
  });

  it("looks as far along thick sections as across them", () => {
    // A slope of 1 for each side of the shortest: 3 a voxel along z.
    const eye: Eye = { sizes: [2], flat: false, sides: [1, 1, 3] };
    const m = marginsOf(eye);
    expect(m[2]).toBeLessThan(m[0] / 2);
    const round = named(eye, box(eye, [0, 0, 0], [1, 1, 1], (x, y, z) => x * x + y * y + (3 * z) ** 2));
    expect(round["shape1@2"]).toBeCloseTo(2, 3);
    expect(round["shape3@2"]).toBeCloseTo(2, 3);
  });
});
