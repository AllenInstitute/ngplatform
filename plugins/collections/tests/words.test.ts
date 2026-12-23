/**
 * Placements in words and numbers against matrices made another way (Euler
 * angles multiplied out here), and boxes' relations against sizes worked by
 * hand.
 */
import { describe, expect, it } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import type { Mat4 } from "../collection.js";
import { type Box, boxOf, lengthText, matrixOf, middleOf, moveOf, moveWords, relations, sizeText, voxelOf, within } from "../words.js";

const box = (lo: number[], size: number[], voxel = 1): Box => ({ m: [voxel, 0, 0, lo[0], 0, voxel, 0, lo[1], 0, 0, voxel, lo[2], 0, 0, 0, 1], size: size.map((v) => v / voxel) as [number, number, number] });

describe("a placement in words", () => {
  it("says how far the middle goes, the turn, the size and a mirror", () => {
    const c = Math.cos((12 * Math.PI) / 180);
    const s = Math.sin((12 * Math.PI) / 180);
    // Turned 12° about z and scaled 0.95 about the origin, then moved: the middle (10, 20, 0) goes elsewhere.
    const m: Mat4 = [0.95 * c, -0.95 * s, 0, 5, 0.95 * s, 0.95 * c, 0, -8, 0, 0, 0.95, 3, 0, 0, 0, 1];
    const to = [0.95 * (c * 10 - s * 20) + 5, 0.95 * (s * 10 + c * 20) - 8, 3];
    const far = Math.hypot(to[0] - 10, to[1] - 20, to[2]);
    const move = moveOf(m, [10, 20, 0])!;
    expect(move.distance).toBeCloseTo(far, 9);
    expect(move.angle).toBeCloseTo(12, 9);
    expect(move.scale[0]).toBeCloseTo(0.95, 9);
    expect(move.scale[1]).toBeCloseTo(0.95, 9);
    expect(moveWords(m, [10, 20, 0])).toEqual([`moved ${lengthText(far)}`, "turned 12.0°", "scaled 0.95"]);
  });

  it("names a mirror by the axis that leaves the least turn, and leaves out what is not changed", () => {
    expect(moveWords([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toEqual(["mirrored along x"]);
    expect(moveWords([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0.25, 0, 0, 0, 1])).toEqual(["moved 250 µm", "mirrored along z"]);
    expect(moveWords([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toEqual([]);
    // About a middle that the mirror leaves where it is: not moved.
    expect(moveWords([-1, 0, 0, 20, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], [10, 5, 5])).toEqual(["mirrored along x"]);
  });

  it("says three sizes along the image's axes, a stretch when it is sheared, and one that cannot be shown", () => {
    expect(moveWords([1.2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1])).toEqual(["scaled 1.2 × 1 × 0.5"]);
    const sheared: Mat4 = [1, 0.5, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    // Singular values of [[1, .5], [0, 1]]: (√(4.25) ± .5) / 2.
    expect(moveOf(sheared)!.scale[0]).toBeCloseTo((Math.sqrt(4.25) - 0.5) / 2, 9);
    expect(moveOf(sheared)!.scale[1]).toBeCloseTo((Math.sqrt(4.25) + 0.5) / 2, 9);
    expect(moveOf(sheared)!.numbers).toBeUndefined();
    expect(moveWords(sheared).at(-1)).toBe("stretched 0.781 to 1.28");
    expect(moveWords([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])[0]).toMatch(/flattened/);
  });

  it("goes to numbers and back to the same matrix, mirrored or not", () => {
    for (const size of [[0.95, 0.95, 0.95], [1.1, 0.9, 1], [1, 1, -1], [-0.8, 0.8, 0.8]] as [number, number, number][]) {
      const m = matrixOf({ moved: [5, -8, 3], turned: [10, -20, 35], size }, [7, 8, 9]);
      const n = moveOf(m, [7, 8, 9])!.numbers!;
      expect(n.moved[0]).toBeCloseTo(5, 9);
      const again = matrixOf(n, [7, 8, 9]);
      m.forEach((v, i) => expect(again[i]).toBeCloseTo(v, 6));
    }
  });
});

describe("boxes", () => {
  it("reads a layer's box in mm, whatever the order of its axes", () => {
    // z, y, x in; x, y, z out (column-major), 2 mm voxels along z, 1 mm along the others; moved by (−91, −126, −72) mm.
    const t = {
      rank: 3,
      input: { names: ["z", "y", "x"], scales: [2e-3, 1e-3, 1e-3], units: ["m", "m", "m"], bounds: { lower: [-0.5, -0.5, -0.5], upper: [9.5, 19.5, 29.5] } },
      output: { names: ["x", "y", "z"], scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] },
      matrix: Float64Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, -91, -126, -72, 1]),
    } as unknown as LayerTransform;
    const b = boxOf(t)!;
    expect(b.size).toEqual([30, 20, 10]);
    expect(voxelOf(b)).toEqual([1, 1, 2]);
    expect(middleOf(b).map((v) => +v.toFixed(6))).toEqual([-91 + 14.5, -126 + 9.5, -72 + 9]);
    expect(boxOf({ ...t, input: { ...t.input, bounds: undefined } } as LayerTransform)).toBeUndefined();
  });

  it("says which box holds which, how much of one is in another, and how far apart they are", () => {
    const whole = box([0, 0, 0], [100, 100, 100]);
    const zoom = box([20, 20, 20], [40, 40, 40], 0.25);
    const finer = box([30, 30, 30], [10, 10, 10], 0.05);
    const half = box([60, 0, 0], [80, 80, 80]);
    const away = box([112, 0, 0], [5, 5, 5]);
    expect(relations([
      { name: "whole", box: whole },
      { name: "zoom", box: zoom },
      { name: "finer", box: finer },
      { name: "half", box: half },
      { name: "away", box: away },
      { name: "loading", box: undefined },
    ])).toEqual(["the largest here", "inside whole", "inside zoom", "50 % of its box inside whole", "inside half", ""]);
    expect(within(away, whole).part).toBe(0);
    expect(relations([{ name: "whole", box: whole }, { name: "away", box: away }])[1]).toBe("about 12 mm from whole");
    expect(relations([{ name: "a", box: whole }, { name: "b", box: whole }])).toEqual(["the largest here", "the same box as a"]);
    expect(relations([{ name: "a", box: whole }])).toEqual([""]);
  });

  it("writes sizes", () => {
    expect(sizeText([182, 218, 182])).toBe("182 × 218 × 182 mm");
    expect(sizeText([0.0625, 0.0625, 0.0625], true)).toBe("62.5 µm");
    expect(sizeText([0.5, 0.5, 2], true)).toBe("0.5 × 0.5 × 2 mm");
    expect(lengthText(1234.5)).toBe("1235 mm");
  });
});
