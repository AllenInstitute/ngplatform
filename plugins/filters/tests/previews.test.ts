/** Where the previews look: the level the sections show, and a global position in the image's array. */
import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { arrayMap, levelShown } from "../previews.js";

const level = (n: number, size: number) => ({ path: String(size), shape: [n, n, n] as [number, number, number], chunk: [64, 64, 64] as [number, number, number], scale: [size, size, size] as [number, number, number] });

describe("the level pictured", () => {
  const three = [level(400, 1), level(200, 2), level(100, 4)];
  it("is the one the sections ask for, or the nearest in size when the layer counts others", () => {
    expect(levelShown(three, { levels: [1, 2, 4], wanted: 1, drawn: 2 })).toBe(1);
    expect(levelShown(three, { levels: [0.5, 1, 2, 3.8], wanted: 3 })).toBe(2);
  });

  it("is the coarsest that fills a picture while the layer is not drawn", () => {
    expect(levelShown(three, undefined)).toBe(2);
    expect(levelShown([level(60, 1), level(30, 2)], undefined)).toBe(0);
    expect(levelShown([level(10, 1)], undefined)).toBe(0);
  });
});

/** A 3-D source of these axes, `matrix` rows per input, column-major (rank + 1) as layerTransform gives it. */
const transform = (names: string[], shape: number[], linear: number[][], offset: number[]): LayerTransform => {
  const n = 4;
  const matrix = new Array<number>(n * n).fill(0);
  linear.forEach((row, o) => row.forEach((v, i) => (matrix[n * i + o] = v)));
  offset.forEach((v, o) => (matrix[n * 3 + o] = v));
  matrix[15] = 1;
  const metres = names.map(() => "m");
  const scales = names.map(() => 0.001);
  return {
    rank: 3,
    matrix,
    input: { names, units: metres, scales, bounds: { lower: [0, 0, 0], upper: shape } },
    output: { names: ["x", "y", "z"], units: metres, scales },
  } as unknown as LayerTransform;
};
const SPACE = { names: ["x", "y", "z"], scales: [0.001, 0.001, 0.001] };

describe("a position in the image's array (z, y, x)", () => {
  it("goes through the layer's transform, flips and all, its axes found by name", () => {
    const t = transform(["x", "y", "z"], [100, 80, 60], [[-1, 0, 0], [0, 1, 0], [0, 0, 2]], [50, -40, 10]);
    const map = arrayMap(t, ["z", "y", "x"], SPACE)!;
    // x = 50 - i, y = j - 40, z = 2k + 10
    expect(map.toVoxel([20, 5, 30]).map((v) => Math.round(v * 1e6) / 1e6)).toEqual([10, 45, 30]);
    expect(map.step(2)[0]).toBeCloseTo(-1);
    expect(map.length(0)).toBeCloseTo(0.002);
  });

  it("with axes of other names, as their reverse (i, j, k: a file's own order)", () => {
    const t = transform(["i", "j", "k"], [100, 80, 60], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0]);
    expect(arrayMap(t, ["z", "y", "x"], SPACE)!.toVoxel([1, 2, 3]).map(Math.round)).toEqual([3, 2, 1]);
  });

  it("is none when the layer lies in other axes than the views'", () => {
    const t = transform(["x", "y", "z"], [100, 80, 60], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0]);
    expect(arrayMap(t, ["z", "y", "x"], { names: ["a", "b", "z"], scales: [1, 1, 1] })).toBeUndefined();
  });
});
