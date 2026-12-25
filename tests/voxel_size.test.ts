import { describe, expect, it } from "vitest";
import type { SourceSpace } from "../src/core/image_units.js";
import { placedOver, setVoxelSize, voxelNow } from "../src/core/voxel_size.js";
import { stepShown } from "../src/ui/export.js";

/** An image z, y, x whose file says 26 pm where it means 0.26 µm, as Neuroglancer reads it. */
function wrong(): SourceSpace {
  const names = ["x", "y", "z"];
  const scales = [2.6e-11, 2.6e-11, 1e-6];
  const identity = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const space = { names, scales, units: ["m", "m", "m"] };
  return { index: 0, url: "zarr3://http://h/a/", transform: { rank: 3, input: space, output: space, matrix: identity, defaultMatrix: identity }, stated: { scales, units: ["m", "m", "m"] } };
}

describe("an image whose file states a wrong size", () => {
  it("is shown in the size said, and written out in it", () => {
    const space = wrong();
    expect(voxelNow(space)).toEqual([2.6e-11, 2.6e-11, 1e-6]);
    expect(placedOver(space)).toBeUndefined();
    const ng: Record<string, any> = { dimensions: { x: [2.6e-11, "m"], y: [2.6e-11, "m"], z: [1e-6, "m"] }, layers: [{ name: "a", source: space.url }, { name: "b", source: "other" }] };
    setVoxelSize(ng, [{ layer: "a", space }], [2.6e-7, 2.6e-7, 2.9e-7]);
    const { inputDimensions, outputDimensions, matrix } = ng.layers[0].source.transform;
    expect([inputDimensions.x[0], inputDimensions.z[0]]).toEqual([expect.closeTo(2.6e-7, 15), expect.closeTo(2.9e-7, 15)]);
    expect(ng.dimensions.x[0]).toBeCloseTo(2.6e-7, 15);
    expect(ng.layers[1].source).toBe("other");
    const read = (d: Record<string, [number, string]>) => ({ names: Object.keys(d), scales: Object.values(d).map((v) => v[0]), units: Object.values(d).map((v) => v[1]) });
    const flat = new Float64Array(16);
    matrix.forEach((row: number[], r: number) => row.forEach((v, i) => (flat[4 * i + r] = v)));
    flat[15] = 1;
    const now: SourceSpace = { ...space, transform: { ...space.transform, input: read(inputDimensions), output: read(outputDimensions), matrix: flat } };
    expect(voxelNow(now)!.map((v) => Number((v * 1e9).toPrecision(6)))).toEqual([260, 260, 290]);
    const m = placedOver(now)!;
    expect([m[0], m[5], m[10], m[3]].map((v) => Number(v.toPrecision(6)))).toEqual([10000, 10000, 0.29, 0]);
  });

  it("keeps the scene's scales where other data states them", () => {
    const space = wrong();
    const ng: Record<string, any> = { dimensions: { x: [1e-6, "m"], y: [1e-6, "m"], z: [1e-6, "m"] }, layers: [{ name: "a", source: space.url }] };
    setVoxelSize(ng, [{ layer: "a", space }], [2.6e-7, 2.6e-7, 2.9e-7], new Set(["x", "y", "z"]));
    expect(ng.dimensions.x[0]).toBe(1e-6);
  });
});

describe("the channel written out", () => {
  it("is the layer's own, or the time point in view", () => {
    const nav = { names: ["x", "y", "z", "t"], position: [1, 2, 3, 4.5] };
    expect(stepShown({ localDimensions: { "c'": [1, ""] }, localPosition: [1.5] }, nav, { name: "c", size: 2 })).toBe(1);
    expect(stepShown({ localDimensions: { "c^": [1, ""] }, localPosition: [0.5] }, nav, { name: "c", size: 2 })).toBe(0);
    expect(stepShown({}, nav, { name: "t", size: 10 })).toBe(4);
    expect(stepShown(undefined, { names: [], position: [] }, { name: "c", size: 2 })).toBe(0);
  });
});
