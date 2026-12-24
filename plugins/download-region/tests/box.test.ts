/** The box: lined up with a section (its middle slice is the section, not mirrored), set upright, and the grid it is saved on. */
import { describe, expect, it } from "vitest";
import { apply4, type Mat4, type Vec3 } from "@ngplatform/sdk/mat4";
import { type Box, edgesOf, gridFor, isStraight, lineUp, type PlacedLevel, type Section, shareOutside, straighten } from "../box.js";

/** 100 x 80 x 60 voxels of 0.02 mm, the first half a voxel in. */
const placed = (size: Vec3, step: number | Vec3): PlacedLevel => {
  const [x, y, z] = typeof step === "number" ? [step, step, step] : step;
  return { size, voxelToShown: Float64Array.from([x, 0, 0, x / 2, 0, y, 0, y / 2, 0, 0, z, z / 2, 0, 0, 0, 1]) as Mat4 };
};
const image = placed([100, 80, 60], 0.02);
const dot = (a: Vec3, b: Vec3) => a.reduce((s, v, k) => s + v * b[k], 0);
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: number[]) => v.map((x) => x / Math.hypot(...v)) as Vec3;

const sections: [string, Vec3, Vec3][] = [
  ["the first section (x across, y down)", [1, 0, 0], [0, 1, 0]],
  ["the second (x across, z down)", [1, 0, 0], [0, 0, 1]],
  ["the third (z across, y down)", [0, 0, 1], [0, 1, 0]],
  ["a turned one", unit([0.8, 0.5, 0.2]), unit(cross(unit([-0.37, 0.57, 0.73]), unit([0.8, 0.5, 0.2])))],
];

describe("a box lined up with a section", () => {
  it.each(sections)("%s: its middle slice is what the section shows, not mirrored", (_, right, down) => {
    const centre: Vec3 = [1, 0.8, 0.6];
    const section: Section = { centre, right, down, width: 0.5, height: 0.4 };
    const box = lineUp(section, image)!;
    // As much as the view shows, a little inside it.
    expect(box.size[0]).toBeCloseTo(0.45, 9);
    expect(box.size[1]).toBeCloseTo(0.36, 9);
    const grid = gridFor(box, image, "tilted", false);
    expect(grid.size[2] % 2).toBe(1);
    const middle = (grid.size[2] - 1) / 2;
    const at = (x: number, y: number, z = middle) => apply4(grid.voxelToShown, [x, y, z]);
    // Every voxel of the middle slice lies in the section's plane, across and down as the screen.
    const normal = cross(right, unit(down.map((v, k) => v - dot(down, right) * right[k])));
    for (const [x, y] of [[0, 0], [grid.size[0] - 1, 0], [3, 7]]) expect(dot(at(x, y).map((v, k) => v - centre[k]) as Vec3, normal)).toBeCloseTo(0, 9);
    const step = (a: Vec3, b: Vec3) => a.map((v, k) => (v - b[k]) / 0.02) as Vec3;
    expect(dot(step(at(1, 0), at(0, 0)), right)).toBeCloseTo(1, 9);
    expect(dot(step(at(0, 1), at(0, 0)), down)).toBeCloseTo(1, 6);
    // Slices go into the screen: a right-handed file.
    expect(dot(step(at(0, 0, middle + 1), at(0, 0)), normal)).toBeCloseTo(1, 9);
  });

  it("is only as large as the image where the view shows more, still in its plane", () => {
    const box = lineUp({ centre: [0.1, 0.1, 0.6], right: [1, 0, 0], down: [0, 1, 0], width: 50, height: 50 }, image)!;
    expect(box.size.slice(0, 2).map((v) => Number(v.toFixed(9)))).toEqual([2, 1.6]);
    expect(box.centre.map((v) => Number(v.toFixed(9)))).toEqual([1, 0.8, 0.6]);
  });

  it("is none where the section misses the image", () => {
    expect(lineUp({ centre: [1, 1, 9], right: [1, 0, 0], down: [0, 1, 0], width: 1, height: 1 }, image)).toBeUndefined();
  });
});

const tilted: Box = lineUp({ centre: [1, 0.8, 0.6], right: sections[3][1], down: sections[3][2], width: 0.5, height: 0.4 }, image)!;

describe("the grid", () => {
  it("covers the box at any voxel size: its middle stays, and its sides to within a voxel", () => {
    for (const step of [0.01, 0.02, 0.04, 0.08]) {
      const grid = gridFor(tilted, placed([200, 160, 120], step), "tilted", false);
      const middle = apply4(grid.voxelToShown, grid.size.map((n) => (n - 1) / 2));
      middle.forEach((v, k) => expect(v).toBeCloseTo(tilted.centre[k], 9));
      [0, 1].forEach((k) => expect(Math.abs(grid.size[k] * step - tilted.size[k])).toBeLessThanOrEqual(step / 2 + 1e-9));
      expect(Math.abs(grid.size[2] * step - tilted.size[2])).toBeLessThanOrEqual(step + 1e-9);
    }
  });

  it("is one slice, in the plane, when one is asked for", () => {
    const grid = gridFor(tilted, image, "tilted", true);
    expect(grid.size[2]).toBe(1);
    const at = apply4(grid.voxelToShown, [0, 0, 0]);
    expect(dot(at.map((v, k) => v - tilted.centre[k]) as Vec3, tilted.axes[2])).toBeCloseTo(0, 9);
  });

  it("has cubic voxels as fine as the image's finest edge", () => {
    expect(edgesOf(gridFor(tilted, placed([50, 80, 60], [0.04, 0.02, 0.02]), "tilted", false).voxelToShown).map((v) => Number(v.toFixed(9)))).toEqual([0.02, 0.02, 0.02]);
  });
});

describe("a box set upright", () => {
  it("lies along the image's axes, turned the least, as many times as before", () => {
    for (const [, right, down] of sections) {
      const box = lineUp({ centre: [1, 0.8, 0.6], right, down, width: 0.5, height: 0.4 }, image)!;
      const set = straighten(box, image);
      expect(isStraight(set, image)).toBe(true);
      expect(set.size).toEqual(box.size);
      expect(dot(cross(set.axes[0], set.axes[1]), set.axes[2])).toBeCloseTo(1, 12);
    }
    expect(isStraight(tilted, image)).toBe(false);
    // A section along the axes is upright already.
    const second = lineUp({ centre: [1, 0.8, 0.6], right: [1, 0, 0], down: [0, 0, 1], width: 0.5, height: 0.4 }, image)!;
    expect(isStraight(second, image)).toBe(true);
  });

  it("is saved as whole voxels, the plane's own in the middle", () => {
    for (const [, right, down] of sections) {
      const box = straighten(lineUp({ centre: [1.003, 0.8, 0.613], right, down, width: 0.5, height: 0.4 }, image)!, image);
      const { toVoxel, size } = gridFor(box, image, "upright", false);
      expect(Array.from(toVoxel).every(Number.isInteger)).toBe(true);
      const middle = apply4(toVoxel, [0, 0, (size[2] - 1) / 2]);
      const through = box.axes[2].findIndex((v) => Math.abs(v) > 0.5);
      // The voxel the plane goes through: its centre within half a voxel of it.
      expect(Math.abs((middle[through] + 0.5) * 0.02 - box.centre[through])).toBeLessThanOrEqual(0.01 + 1e-9);
    }
  });
});

it("says what share of the box is outside the image", () => {
  const box: Box = { centre: [0, 0.8, 0.6], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], size: [0.8, 0.4, 0.4] };
  expect(shareOutside(gridFor(box, image, "tilted", false), image)).toBeCloseTo(0.5, 1);
  expect(shareOutside(gridFor(tilted, image, "tilted", false), image)).toBe(0);
});
