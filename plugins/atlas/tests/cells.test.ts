/** Cells by region: every cell is counted once, wherever its block's edge falls, and one near a border is told. */
import { describe, expect, it } from "vitest";
import type { Vec3 } from "@ngplatform/sdk/mat4";
import { type Block, CellCounter, voxelsRound } from "../cells.js";

/** A number from 0 to 1 that is the same every time. */
function numbers(seed: number) {
  let s = seed;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), s / 2 ** 32);
}

const SIZE: Vec3 = [23, 17, 14];
const VOXEL: Vec3 = [0.02, 0.025, 0.05];

/** Regions in lumps of 3 voxels, with some places that have none. */
function image() {
  const next = numbers(7);
  const lumps = Array.from({ length: 8 * 6 * 5 }, () => (next() < 0.3 ? 0 : 1 + Math.floor(5 * next()) * 1e8));
  return (x: number, y: number, z: number) => lumps[Math.floor(x / 3) + 8 * (Math.floor(y / 3) + 6 * Math.floor(z / 3))];
}

function block(of: ReturnType<typeof image>, lo: Vec3, hi: Vec3): Block {
  const size = hi.map((h, k) => h - lo[k]) as Vec3;
  const data = new Float64Array(size[0] * size[1] * size[2]);
  for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x) data[i++] = of(x + lo[0], y + lo[1], z + lo[2]);
  return { data, lo, size };
}

function count(points: Float64Array, distance: number | undefined, side: Vec3) {
  const of = image();
  const counter = new CellCounter(points, SIZE, VOXEL, distance);
  for (const { cells, lo, hi } of counter.blocks(side)) counter.add(cells, block(of, lo, hi));
  return counter;
}

const some = (n: number) => {
  const next = numbers(3);
  // Some of them outside the image.
  return Float64Array.from({ length: 3 * n }, (_, i) => -2 + next() * (SIZE[i % 3] + 3));
};

describe("cells by region", () => {
  it("counts every cell once, however the image is cut", () => {
    const points = some(4000);
    const whole = count(points, 0.03, SIZE);
    const r = whole.result();
    expect(r.total).toBe(4000);
    expect(r.beyond).toBeGreaterThan(100);
    expect(r.beyond + r.empty + r.counts.reduce((a, b) => a + b, 0)).toBe(4000);
    // By hand: each cell's own voxel.
    const of = image();
    for (let i = 0; i < 4000; ++i) {
      const v = [0, 1, 2].map((k) => Math.round(points[3 * i + k]));
      expect(whole.values[i]).toBe(v.every((x, k) => x >= 0 && x < SIZE[k]) ? of(v[0], v[1], v[2]) : NaN);
    }
    for (const side of [[5, 4, 3], [8, 17, 1], [1, 1, 1]] as Vec3[]) {
      const cut = count(points, 0.03, side);
      expect(cut.values).toEqual(whole.values);
      expect(cut.near).toEqual(whole.near);
    }
  });

  it("tells a cell within the distance of another region, by the voxels' true faces", () => {
    const points = some(1500);
    const of = image();
    for (const distance of [0, 0.004, 0.03, 0.09]) {
      const { near, values } = count(points, distance, [6, 6, 6]);
      let told = 0;
      for (let i = 0; i < 1500; ++i) {
        if (Number.isNaN(values[i])) continue;
        // By hand: the nearest place of every voxel that differs.
        let least = Infinity;
        for (let z = 0; z < SIZE[2]; ++z)
          for (let y = 0; y < SIZE[1]; ++y)
            for (let x = 0; x < SIZE[0]; ++x)
              if (of(x, y, z) !== values[i]) least = Math.min(least, Math.hypot(...[x, y, z].map((c, k) => Math.max(0, Math.abs(points[3 * i + k] - c) - 0.5) * VOXEL[k])));
        expect(near[i], `${i} at ${distance}`).toBe(least <= distance ? 1 : 0);
        told += near[i];
      }
      if (distance > 0) expect(told).toBeGreaterThan(20);
    }
  });

  it("leaves borders alone when no distance is given, and adds up those near one by region", () => {
    expect(count(some(500), undefined, [9, 9, 9]).near.some((v) => v === 1)).toBe(false);
    const counter = count(some(2000), 0.02, [9, 9, 9]);
    const r = counter.result();
    expect(r.emptyNear + r.near.reduce((a, b) => a + b, 0)).toBe(counter.near.reduce((a, b) => a + b, 0));
    r.labels.forEach((label, k) => expect(r.counts[k]).toBe(counter.values.filter((v) => v === label).length));
  });

  it("looks at the nearest voxels first, and at no more than can matter", () => {
    const round = voxelsRound(0.02, [0.02, 0.02, 0.02]);
    expect(Array.from(round.slice(0, 78)).every((v) => Math.abs(v) <= 1)).toBe(true);
    expect(Math.max(...round)).toBe(2);
    expect(voxelsRound(100, [1, 1, 1]).length).toBeLessThanOrEqual(3 * 11 ** 3);
  });
});
