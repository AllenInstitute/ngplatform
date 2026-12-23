/** Placements to and from Neuroglancer's layer matrices, for layers with other axes and other orders of them too. */
import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { IDENTITY } from "../collection.js";
import { homeOf, matrixFor, placementIn, samePlace } from "../placing.js";

/** A layer with outputs c, z, y, x (z, y, x of 0.5, 0.25 and 0.1 mm), its own file moving it 3 mm along z. */
function layer(): LayerTransform {
  const matrix = new Float64Array(25);
  for (let i = 0; i < 5; ++i) matrix[6 * i] = 1;
  matrix[21] = 6;
  return {
    rank: 4,
    input: { names: ["c", "z", "y", "x"], scales: [1, 5e-4, 2.5e-4, 1e-4], units: ["", "m", "m", "m"] },
    output: { names: ["c^", "z", "y", "x"], scales: [1, 5e-4, 2.5e-4, 1e-4], units: ["", "m", "m", "m"] },
    matrix,
    defaultMatrix: Float64Array.from(matrix),
  };
}

describe("placing a layer", () => {
  it("moves and turns x, y and z in mm after what the file says, leaves other axes, and reads it back", () => {
    const t = layer();
    // A quarter turn about z, then 5, -8 and 3 mm.
    const p = [0, -1, 0, 5, 1, 0, 0, -8, 0, 0, 1, 3, 0, 0, 0, 1];
    const m = matrixFor(t, p) as Float64Array;
    // Voxel (c 1, z 4, y 8, x 30): its file's mm (3, 2, 5); turned (-2, 3, 5); moved (3, -5, 8).
    const at = [1, 4, 8, 30].map((v, i) => v * t.input.scales[i]);
    const out = [0, 1, 2, 3].map((o) => at.reduce((s, v, i) => s + m[5 * i + o] * v, 0) + m[20 + o] * t.output.scales[o]);
    expect(out.map((v, o) => Number((o === 0 ? v : v * 1000).toFixed(9)))).toEqual([1, 8, -5, 3]);
    const back = placementIn({ ...t, matrix: m }) as number[];
    back.forEach((v, i) => expect(v).toBeCloseTo(p[i], 9));
    expect(samePlace(t, m, m)).toBe(true);
    expect(samePlace(t, m, t.matrix)).toBe(false);
  });

  it("matches a link's outputs to the file's axes by name, whatever their order", () => {
    // A z, y, x image whose link has outputs x, y, z: 1 mm voxels, moved 5 mm along x, its axes kept.
    const mm = { scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] };
    const identity = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const t = { rank: 3, input: { names: ["z", "y", "x"], ...mm }, output: { names: ["x", "y", "z"], ...mm }, defaultMatrix: identity, matrix: Float64Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 5, 0, 0, 1]) } as LayerTransform;
    expect(placementIn(t)).toEqual([1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(matrixFor(t, placementIn(t) as number[])).toEqual(t.matrix);
    expect(Array.from(homeOf(t))).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
  });

  it("says why a layer cannot be placed, and leaves one where its file puts it all the same", () => {
    const flat = { ...layer(), output: { names: ["c^", "t", "y", "x"], scales: [1, 1, 1e-3, 1e-3], units: ["", "s", "m", "m"] } };
    expect(placementIn(flat)).toBe("it has no z axis");
    expect(matrixFor(flat, [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toBe("it has no z axis");
    expect(matrixFor(flat, [...IDENTITY])).toEqual(flat.defaultMatrix);
    expect(placementIn({ ...layer(), output: { ...layer().output, units: ["", "", "", ""] } })).toBe("its axes have no unit of length");
  });
});
