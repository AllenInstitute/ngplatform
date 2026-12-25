import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { viewsOf, voxelsFor } from "../slabs.js";
import { usualWindow } from "../picture.js";

/** An image of 100 × 80 × 40 voxels of 0.5 × 0.5 × 2 mm, its axes turned `degrees` about z, x and y swapped when asked. */
function transform(degrees = 0, extra?: number): LayerTransform {
  const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  const names = ["x", "y", "z"];
  return {
    rank: 3,
    input: { names: extra === undefined ? names : ["x", "y", "t"], scales: [5e-4, 5e-4, 2e-3], units: ["m", "m", "m"], bounds: { lower: [0, 0, 0], upper: [100, 80, extra ?? 40] } },
    output: { names, scales: [5e-4, 5e-4, 5e-4], units: ["m", "m", "m"] },
    matrix: Float64Array.from([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 7, 8, 9, 1]),
    defaultMatrix: Float64Array.from([1]),
  } as unknown as LayerTransform;
}

describe("slabs in the views", () => {
  it("are along the image's axis nearest the way each view looks", () => {
    const views = viewsOf(transform(), ["x", "y", "z"])!;
    expect(views.map((v) => [v.title, v.axis, v.voxel, v.count, v.tilt])).toEqual([["y–z", "x", 0.5, 100, 0], ["x–z", "y", 0.5, 80, 0], ["x–y", "z", 2, 40, 0]]);
    const turned = viewsOf(transform(80), ["x", "y", "z"])!;
    expect(turned.map((v) => v.axis)).toEqual(["y", "x", "z"]);
    expect(turned[0].tilt).toBeCloseTo(10, 6);
    expect(turned[0].voxel).toBeCloseTo(0.5, 12);
    expect(viewsOf(transform(0, 5), ["x", "y", "z"])).toBeUndefined();
    expect(viewsOf(undefined, ["x", "y", "z"])).toBeUndefined();
  });

  it("go by the file's names of its axes, not by their order", () => {
    // A head stored front to back, top to bottom, left to right: y, z, x; Neuroglancer calls them x, y, z.
    const names = ["x", "y", "z"];
    const input = { names, scales: [1e-3, 1e-3, 1.3e-3], units: ["m", "m", "m"], bounds: { lower: [0, 0, 0], upper: [256, 250, 130] } };
    const output = { names, scales: [1e-3, 1e-3, 1.3e-3], units: ["m", "m", "m"] };
    const image = { rank: 3, input: { ...input, stored: ["y", "z", "x"] }, output, matrix: Float64Array.from([0, -1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 0, 0, 0, 0, 1]), defaultMatrix: new Float64Array(16) } as LayerTransform;
    const of = (t: LayerTransform) => viewsOf(t, names)!.map((v) => [v.title, v.axis, v.count]);
    expect(of(image)).toEqual([["y–z", "x", 130], ["x–z", "y", 256], ["x–y", "z", 250]]);
    // The slab of it, computed in the order z, y, x: seen along the same axes.
    const slab = { ...image, input: { ...input, scales: [1e-3, 1e-3, 1.3e-3], bounds: { lower: [0, 0, 0], upper: [250, 256, 130] }, stored: ["z", "y", "x"] }, matrix: Float64Array.from([0, 0, -1, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]) } as LayerTransform;
    expect(of(slab)).toEqual(of(image));
  });

  it("are a whole, odd number of voxels thick, up to twice the image", () => {
    expect([0.1, 1, 2, 3, 4, 10, 21].map((mm) => voxelsFor(mm, 1, 100))).toEqual([1, 1, 3, 3, 5, 11, 21]);
    expect(voxelsFor(1000, 1, 5)).toBe(9);
    expect(voxelsFor(Number.NaN, 1, 5)).toBe(1);
  });
});

describe("the straightened picture", () => {
  it("leaves the rarest values out of its greys", () => {
    const values = Float32Array.from({ length: 1000 }, (_, i) => (i === 0 ? 1e6 : i % 100));
    expect(usualWindow(values)[1]).toBeLessThan(100);
    expect(usualWindow([Number.NaN])).toEqual([0, 1]);
    expect(usualWindow([3, 3])).toEqual([3, 4]);
  });
});
