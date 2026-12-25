/** A box drawn in the scene as the part of the image a filter is kept to. */
import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { boxBetween } from "@ngplatform/sdk/boxes";
import { lengthsOf, readWithin, type Within, withinOf } from "../box.js";

const MM = 1e-3;
const scene = { names: ["x", "y", "z"], scales: [MM, MM, MM], units: ["m", "m", "m"] };
/** An image stored z, y, x (40 x 100 x 200 voxels of 0.1 mm), shown where it says. */
const image = (matrix: number[], names = ["z", "y", "x"], output = ["z", "y", "x"]) =>
  ({
    rank: 3,
    input: { names, scales: [1e-4, 1e-4, 1e-4], units: ["m", "m", "m"], bounds: { lower: [0, 0, 0], upper: [40, 100, 200] } },
    output: { names: output, scales: [MM, MM, MM], units: ["m", "m", "m"] },
    matrix: Float64Array.from(matrix),
  }) as unknown as LayerTransform;
const PLAIN = image([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const figures = (w: ReturnType<typeof withinOf>) => (typeof w === "string" ? w : Object.values(w.within).map((v) => v.map((x) => Number(x.toFixed(6)))));

describe("a filter kept to a box", () => {
  it("takes the box as shares of the image along its own axes, whatever their order", () => {
    // 20 x 10 x 4 mm; the box is x 5 to 10, y 0 to 5, z 1 to 2.
    const w = withinOf(boxBetween("a", "A", [5, 0, 1], [10, 5, 2]), PLAIN, scene);
    expect(figures(w)).toEqual([[0.25, 0.5], [0, 0.5], [0.25, 0.5]]);
    expect(w).toMatchObject({ turned: false });
    expect(lengthsOf((w as { within: Within }).within, PLAIN)!.map((v) => Number(v.toFixed(6)))).toEqual([5, 5, 1]);
  });

  it("keeps to the image, and says when the box is outside it", () => {
    expect(figures(withinOf(boxBetween("a", "A", [-5, 0, 1], [10, 50, 2]), PLAIN, scene))).toEqual([[0, 0.5], [0, 1], [0.25, 0.5]]);
    expect(withinOf(boxBetween("a", "A", [30, 0, 1], [40, 5, 2]), PLAIN, scene)).toContain("outside the image");
  });

  it("is the box round one turned against the image", () => {
    // The image turned 45 degrees about z in the scene.
    const s = Math.SQRT1_2;
    const turned = image([1, 0, 0, 0, 0, s, -s, 0, 0, s, s, 0, 0, 0, 0, 1]);
    const w = withinOf({ centre: [5, 10, 2], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, turned, scene);
    expect(w).toMatchObject({ turned: true });
    // Its middle is 10.6 mm along the image's x; it reaches 1.41 mm each way.
    expect(figures(w)[0]).toEqual([(15 * s - 2 * s) / 20, (15 * s + 2 * s) / 20].map((v) => Number((v as number).toFixed(6))));
  });

  it("reads a NIfTI file's i, j, k as x, y, z, and says when an image has none of them", () => {
    const nifti = image([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], ["i", "j", "k"], ["x", "y", "z"]);
    expect(figures(withinOf(boxBetween("a", "A", [1, 5, 10], [2, 10, 20]), nifti, scene))).toEqual([[0.25, 0.5], [0.5, 1], [0.5, 1]]);
    expect(withinOf(boxBetween("a", "A", [0, 0, 0], [1, 1, 1]), image(Array.from(PLAIN.matrix), ["a", "b", "c"]), scene)).toContain("does not say where");
    expect(withinOf(boxBetween("a", "A", [0, 0, 0], [1, 1, 1]), undefined, scene)).toContain("cannot be filtered");
  });

  it("is read back only when whole", () => {
    expect(readWithin({ x: [0, 1], y: [0, 0.5], z: [0.1, 0.2] })).toEqual({ x: [0, 1], y: [0, 0.5], z: [0.1, 0.2] });
    for (const bad of [undefined, {}, { x: [0, 1], y: [0, 1] }, { x: [1, 0], y: [0, 1], z: [0, 1] }, { x: [0, Number.NaN], y: [0, 1], z: [0, 1] }]) expect(readWithin(bad)).toBeUndefined();
  });
});
