/** The maths of bundles: points along them, clusters, odd ones out, profiles, and two compared. Numbers here are worked out by hand; those of real tracts were held against DIPY, pyAFQ, scilpy and MRtrix3. */
import { describe, expect, it } from "vitest";
import { belonging, bundleDistance, centreLine, comparingLines, crossed, type Lines, lineValues, mdf, profile, quickBundles, resampled, sharedVoxels, turnedRows } from "../bundles.js";
import { along, clustered, compared, endsOf, measured, NODES } from "../tract_maths.js";

const lines = (...each: number[][][]): Lines => {
  const offsets = new Uint32Array(each.length + 1);
  each.forEach((l, i) => (offsets[i + 1] = offsets[i] + l.length));
  return { offsets, positions: Float32Array.from(each.flat(2)) };
};
/** Along x at `y`, from 0 to `length`, a point a millimetre; `back`: from its far end. */
const straight = (y: number, length = 40, back = false) => {
  const l = Array.from({ length: length + 1 }, (_, i) => [i, y, 0]);
  return back ? l.reverse() : l;
};

describe("bundles", () => {
  it("spaces points evenly along the length, whatever the points it had", () => {
    const r = resampled(lines([[0, 0, 0], [1, 0, 0], [1, 9, 0]]), 6);
    const want = [[0, 0], [1, 1], [1, 3], [1, 5], [1, 7], [1, 9]].flatMap(([x, y]) => [x, y, 0]);
    r.forEach((v, i) => expect(v).toBeCloseTo(want[i], 5));
  });

  it("measures two streamlines apart the same from either end", () => {
    const [a, b] = [resampled(lines(straight(0)), 12), resampled(lines(straight(3, 40, true)), 12)];
    const d = mdf(a, 0, b, 0, 12);
    expect(typeof d === "number" ? d : (d as any).distance ?? (d as any)[0]).toBeCloseTo(3, 5);
  });

  it("sorts streamlines that run alike together, whichever way they run", () => {
    const l = lines(straight(30), straight(0), straight(1, 40, true), straight(2), straight(31, 40, true));
    const c = quickBundles(resampled(l, 12), 12, 5);
    expect(Array.from(c.of)).toEqual([0, 1, 1, 1, 0]);
    expect(c.sizes).toEqual([2, 3]);
    // The panel's: the largest first.
    const sorted = clustered(l, 5);
    expect(Array.from(sorted.of)).toEqual([1, 0, 0, 0, 1]);
    expect(sorted.sizes).toEqual([3, 2]);
    expect(sorted.centres[1]).toBeCloseTo(1, 5);
  });

  it("drops what strays from the bundle's middle, or is far longer", () => {
    const l = lines(...Array.from({ length: 30 }, (_, i) => straight((i % 6) / 3)), straight(25), straight(1, 200));
    const length = Array.from(l.offsets.subarray(1), (o, i) => o - l.offsets[i]);
    expect(Array.from(belonging(resampled(l, 100), 100, length, { spreads: 4, longer: 4 }))).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it("gives a flat profile of a constant, and the image's own slope of a slope", () => {
    const l = lines(straight(0), straight(1, 40, true), straight(2));
    const rows = along(l);
    const flat = profile(rows, new Float64Array(3 * NODES).fill(7), NODES);
    flat.mean.forEach((v) => expect(v).toBeCloseTo(7, 9));
    flat.sd.forEach((v) => expect(v).toBeCloseTo(0, 6));
    // The value is the place along x: the one drawn backwards is turned.
    const m = measured(l, Float64Array.from({ length: l.positions.length / 3 }, (_, i) => l.positions[3 * i]), rows, Float64Array.from({ length: rows.length / 3 }, (_, i) => rows[3 * i]));
    m.profile.mean.forEach((v, i) => expect(v).toBeCloseTo((40 * i) / (NODES - 1), 3));
    expect(m.ends).toEqual(["left", "right"]);
    expect(Array.from(m.lines.mean)).toEqual([20, 20, 20]);
    expect(Array.from(m.lines.max)).toEqual([40, 40, 40]);
  });

  it("begins at the left, back or bottom end whichever way most were drawn, and at the other when turned round", () => {
    const l = lines(straight(0, 40, true), straight(1, 40, true), straight(2));
    expect(along(l)[0]).toBeCloseTo(0, 5);
    expect(along(l, true)[0]).toBeCloseTo(40, 5);
    expect(endsOf(along(l, true))).toEqual(["right", "left"]);
    const up = lines([[0, 0, 50], [3, 2, 0]], [[1, 0, 0], [1, 1, 50]]);
    expect(endsOf(along(up))).toEqual(["bottom", "top"]);
    const { turned } = centreLine(resampled(l, 20), 20);
    const rows = turnedRows(resampled(l, 20), 20, turned);
    expect(new Set([0, 1, 2].map((k) => Math.round(rows[60 * k]))).size).toBe(1);
  });

  it("weighs a streamline's mean by length, and leaves out points without a value", () => {
    // Steps of 1 and 9: the middle point stands for half of both.
    const l = lines([[0, 0, 0], [1, 0, 0], [10, 0, 0]], [[0, 0, 0], [1, 0, 0]]);
    const v = lineValues(l, [0, 10, 20, NaN, 4]);
    expect(v.mean[0]).toBeCloseTo((0 * 0.5 + 10 * 5 + 20 * 4.5) / 10, 9);
    expect([v.median[0], v.min[0], v.max[0]]).toEqual([10, 0, 20]);
    expect([v.mean[1], v.min[1], v.max[1]]).toEqual([4, 4, 4]);
  });

  it("counts the voxels two bundles share", () => {
    const at = (y: number) => crossed(lines(straight(y, 9), straight(y, 9)), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], [10, 4, 1]);
    const same = sharedVoxels(at(1), at(1));
    expect([same.overlap, same.weighted, same.voxels]).toEqual([1, 1, [10, 10, 10]]);
    expect(same.alike).toBeCloseTo(1, 6);
    expect(sharedVoxels(at(1), at(3))).toMatchObject({ overlap: 0, weighted: 0, voxels: [10, 10, 0] });
  });

  it("compares two bundles in millimetres, on one grid, and refuses one too large", () => {
    const a = lines(...Array.from({ length: 20 }, (_, i) => straight(i / 10)));
    const same = compared(a, a, 2);
    expect([same.overlap, same.weighted]).toEqual([1, 1]);
    expect(same.distance).toBeCloseTo(0, 5);
    const moved = compared(a, { ...a, positions: a.positions.map((v, i) => (i % 3 === 2 ? v + 6 : v)) }, 2);
    expect(moved.overlap).toBe(0);
    expect(moved.distance).toBeCloseTo(6, 3);
    expect(bundleDistance(comparingLines(a), comparingLines(a))).toBeCloseTo(0, 5);
    expect(() => compared(a, lines([[1e4, 1e4, 1e4], [1e4, 1e4, 1.1e4]]), 0.5)).toThrow("choose larger ones");
  });
});
