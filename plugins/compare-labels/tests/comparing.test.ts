/** What the panel's main-thread side works out: the level read, means and the CSV files. */
import { describe, expect, it } from "vitest";
import { agreementCsv, type Combination, levelFor, mean, type Scored, scoresCsv } from "../comparing.js";

const grid = { level: 0, size: [10, 10, 10] as [number, number, number], spacing: [1, 1, 1], unit: "mm", voxel: 2 };

describe("comparing labels", () => {
  it("reads the finest level all the images fit in at", () => {
    const levels = [{ size: [100, 100, 100] }, { size: [50, 50, 50] }];
    expect([levelFor(levels, 2, 2e6), levelFor(levels, 3, 2e6), levelFor(levels, 20, 2e6)]).toEqual([0, 1, undefined]);
  });

  it("leaves labels without a distance out of its mean", () => {
    expect([mean([1, undefined, 3]), mean([undefined]), mean([Number.NaN, 2])]).toEqual([2, undefined, 2]);
  });

  it("saves the scores with their units, and nothing where there is no distance", () => {
    const r: Scored = { ask: { kind: "score", a: "A", b: "B", tolerance: 1 }, grid, labels: [0n, 7n, 9n], scores: [{ label: 1, a: 4, b: 6, both: 3, mean: 0.5, hausdorff: 2, hausdorff95: 1, surfaceDice: 0.75 }, { label: 2, a: 0, b: 5, both: 0 }], differ: [1, 3, 0], map: new Uint8Array(0), unread: 0 };
    const [head, one, two] = scoresCsv(r, (l) => (l === 7n ? "Caudate, left" : "")).split("\n");
    expect(head).toContain("hausdorff95_mm,hausdorff_mm,surface_dice,reference_mm3");
    expect(one).toBe('7,"Caudate, left",0.6,0.42857142857142855,0.75,0.5,0.5,1,2,0.75,8,12');
    expect(two).toBe("9,,0,0,,0,,,,,0,10");
  });

  it("saves how each person did, label by label", () => {
    const r = { ask: { kind: "combine", layers: ["Ann", "Ben"], method: "staple" }, grid, labels: [0n, 3n], raters: [{ sensitivity: [1, 0.9], precision: [1, 0.8] }, { sensitivity: [1, 0.5], precision: [1, 0.25] }] } as unknown as Combination;
    expect(agreementCsv(r, () => "")).toBe("layer,label,name,sensitivity,precision\nAnn,3,,0.9,0.8\nBen,3,,0.5,0.25\n");
  });
});
