import { describe, expect, it } from "vitest";
import { along, cutAt, type Edit, edited, evenStep, nearestLine, readEdits, smoothed, trimmed } from "../edits.js";
import { maskBits, type RoiGeometry } from "../roi.js";

const ONE = [1, 1, 1] as const;
const line = (...points: number[][]) => Float32Array.from(points.flat());
const lines = (...all: Float32Array[]) => {
  const offsets = new Uint32Array(all.length + 1);
  all.forEach((p, i) => (offsets[i + 1] = offsets[i] + p.length / 3));
  return { names: all.map((_, i) => String(i + 10)), offsets, positions: Float32Array.from(all.flatMap((p) => Array.from(p))) };
};
const at = (e: { offsets: Uint32Array; positions: Float32Array }, i: number) => Array.from(e.positions.subarray(3 * e.offsets[i], 3 * e.offsets[i + 1]));
const sphere = (center: [number, number, number], radius: number): RoiGeometry => ({ shape: "sphere", center, radius, size: [1, 1, 1] });
const box = (center: [number, number, number], size: [number, number, number]): RoiGeometry => ({ shape: "box", center, radius: 1, size });
const straight = line([0, 0, 0], [4, 0, 0], [10, 0, 0]);

describe("trimming", () => {
  it("ends exactly on a sphere's border, and on a box's", () => {
    expect(trimmed(straight, sphere([5, 0, 0], 3), "inside").map((p) => Array.from(p))).toEqual([[2, 0, 0, 4, 0, 0, 8, 0, 0]]);
    expect(trimmed(straight, box([3, 0, 0], [4, 2, 2]), "inside").map((p) => Array.from(p))).toEqual([[1, 0, 0, 4, 0, 0, 5, 0, 0]]);
  });
  it("leaves two pieces when the middle goes", () => {
    expect(trimmed(straight, sphere([5, 0, 0], 3), "outside").map((p) => Array.from(p))).toEqual([
      [0, 0, 0, 2, 0, 0],
      [8, 0, 0, 10, 0, 0],
    ]);
  });
  it("follows a mask voxel by voxel", () => {
    // Voxels 0..9 along x; 3, 4 and 7 set: from 2.5 to 4.5 and 6.5 to 7.5.
    const values = new Uint8Array(10);
    values[3] = values[4] = values[7] = 1;
    const mask = maskBits(values, [10, 1, 1], {}, Float64Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1));
    const region: RoiGeometry = { ...sphere([0, 0, 0], 1), shape: "mask" };
    expect(trimmed(straight, region, "inside", mask).map((p) => Array.from(p))).toEqual([
      [2.5, 0, 0, 4, 0, 0, 4.5, 0, 0],
      [6.5, 0, 0, 7.5, 0, 0],
    ]);
    expect(trimmed(straight, region, "outside", mask)).toHaveLength(3);
  });
  it("inside and outside add up to the whole length, whatever the line", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 10;
    for (let n = 0; n < 50; ++n) {
      const p = line(...Array.from({ length: 12 }, () => [random(), random(), random()]));
      for (const region of [sphere([5, 5, 5], 3.5), box([5, 4, 6], [5, 6, 4])]) {
        const sum = (["inside", "outside"] as const).flatMap((k) => trimmed(p, region, k)).reduce((s, q) => s + along(q, ONE).at(-1)!, 0);
        expect(sum).toBeCloseTo(along(p, ONE).at(-1)!, 3);
      }
    }
  });
});

describe("one streamline", () => {
  it("is cut at a share of its length, by its own scale", () => {
    expect(cutAt(straight, 0.4, ONE)!.map((p) => Array.from(p))).toEqual([[0, 0, 0, 4, 0, 0], [4, 0, 0, 10, 0, 0]]);
    expect(cutAt(line([0, 0, 0], [1, 0, 0], [1, 1, 0]), 0.5, [1, 3, 1])!.map((p) => Array.from(p))[0].map((v) => +v.toFixed(4))).toEqual([0, 0, 0, 1, 0, 0, 1, 0.3333, 0]);
    expect(cutAt(straight, 0, ONE)).toBeUndefined();
    expect(cutAt(straight, 1, ONE)).toBeUndefined();
  });
  it("keeps its ends when smoothed, a straight one stays, a jagged one is shorter", () => {
    const even = line(...Array.from({ length: 21 }, (_, i) => [i, 2 * i, 0]));
    smoothed(even, 3, ONE).forEach((v, i) => expect(v).toBeCloseTo(even[i], 4));
    const jagged = line(...Array.from({ length: 21 }, (_, i) => [i, i % 2, 0]));
    const out = smoothed(jagged, 2, ONE);
    expect(Array.from(out.subarray(0, 3))).toEqual([0, 0, 0]);
    expect(Array.from(out.subarray(-3))).toEqual([20, 0, 0]);
    expect(along(out, ONE).at(-1)).toBeLessThan(21);
    expect(out[3 * 10 + 1]).toBeCloseTo(0.5, 1);
  });
  it("gets an even step, in mm, its ends kept to the last digit", () => {
    const p = line([0.1, 0, 0], [1, 0, 0], [7.3, 0, 0]);
    const out = evenStep(p, 0.5, [2, 1, 1]);
    const s = along(out, [2, 1, 1]);
    expect(out.length / 3).toBe(Math.round(14.4 / 0.5) + 1);
    for (let i = 1; i < s.length; ++i) expect(s[i] - s[i - 1]).toBeCloseTo(14.4 / 29, 2);
    expect(out[0]).toBe(p[0]);
    expect(out.at(-3)).toBe(p[6]);
  });
  it("is found from a place near it", () => {
    const two = lines(straight, line([0, 5, 0], [10, 5, 0]));
    expect(nearestLine(two, [3, 4, 0], ONE)).toEqual({ index: 1, share: 0.3, mm: 1 });
    expect(nearestLine(lines(), [0, 0, 0], ONE)).toBeUndefined();
  });
});

describe("edits in turn", () => {
  const bundle = () => lines(...Array.from({ length: 30 }, (_, i) => line([0, i / 10, (i * 7) % 3], [5, i / 10, (i * 7) % 3], [10, i / 10, (i * 7) % 3])), line([0, 40, 0], [5, 40, 0], [10, 40, 0]));
  it("name the pieces so that a later edit finds them, and say how many each changed", async () => {
    const out = await edited(lines(straight, straight), [{ op: "cut", line: "10", at: 0.5 }, { op: "cut", line: "10.2", at: 0.5 }, { op: "remove", lines: ["10.1", "nothing"] }, { op: "cut", line: "99", at: 0.5 }], ONE);
    expect(out.names).toEqual(["10.2.1", "10.2.2", "11"]);
    expect(at(out, 0)).toEqual([5, 0, 0, 7.5, 0, 0]);
    expect(out.changed).toEqual([1, 1, 1, 0]);
  });
  it("leave everything as it was when none is asked for, and never touch what they were given", async () => {
    const source = bundle();
    const before = source.positions.slice();
    expect((await edited(source, [], ONE)).positions).toEqual(before);
    await edited(source, [{ op: "smooth", mm: 2 }, { op: "step", mm: 1 }, { op: "trim", region: sphere([5, 0, 0], 3), keep: "inside" }], ONE);
    expect(source.positions).toEqual(before);
  });
  it("drop the one out of place, whichever way each runs", async () => {
    const source = bundle();
    // Every third runs the other way.
    for (let i = 0; i < 30; i += 3) source.positions.set([10, i / 10, (i * 7) % 3, 5, i / 10, (i * 7) % 3, 0, i / 10, (i * 7) % 3], 9 * i);
    const out = await edited(source, [{ op: "clean", spreads: 4, longer: 4 }], ONE);
    expect(out.changed).toEqual([1]);
    expect(out.names).not.toContain("40");
  });
  it("keep a cluster, the largest first, and lengths in a range", async () => {
    expect((await edited(bundle(), [{ op: "cluster", mm: 10, keep: [1] }], ONE)).names).toEqual(["40"]);
    expect((await edited(bundle(), [{ op: "cluster", mm: 10, keep: [0] }], ONE)).names).toHaveLength(30);
    expect((await edited(lines(straight, line([0, 0, 0], [3, 0, 0])), [{ op: "length", min: 5 }], ONE)).names).toEqual(["10"]);
  });
});

it("reads edits from a scene, leaving out what makes no sense", () => {
  const good: Edit[] = [{ op: "remove", lines: ["1"] }, { op: "smooth", mm: 2 }, { op: "cluster", mm: 5, keep: [0] }];
  expect(readEdits([...good, { op: "smooth", mm: 0 }, { op: "smooth" }, null, 3, { op: "burn" }, { op: "trim", keep: "inside", region: {} }, { op: "remove", lines: [1] }])).toEqual(good);
  expect(readEdits("x")).toEqual([]);
});
