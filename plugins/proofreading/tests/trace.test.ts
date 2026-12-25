/** Paths and widths from an image (../trace.ts), on made-up tubes whose middle and width are known. */
import { describe, expect, it } from "vitest";
import { Bricks, bricksNear, cheapestWay, runBox, runsOf, smooth, thin, type Vec3, widthAt } from "../trace.js";

let seed = 1;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const noise = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());

/** An image given by a function of place, read into bricks around `places`. */
function read(value: (x: number, y: number, z: number) => number, size: Vec3, places: Vec3[], reach: number, dark = false): Bricks {
  const bricks = new Bricks(size);
  for (const run of runsOf(bricksNear(places, reach, size))) {
    const { lo, size: n } = runBox(run.lo, run.count);
    const block = new Float32Array(n[0] * n[1] * n[2]);
    for (let z = 0, i = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x) block[i++] = value(lo[0] + x, lo[1] + y, lo[2] + z);
    bricks.add({ ...run, block }, dark);
  }
  return bricks;
}

/** A winding tube of radius 2 along x, and a brighter straight one that crosses near it. */
const middleAt = (x: number): Vec3 => [x, 48 + 14 * Math.sin(x / 18), 32 + 8 * Math.cos(x / 25)];
const tube = (x: number, y: number, z: number, bright = 100) => {
  let best = Infinity;
  // Most of the image is far from it.
  if (Math.hypot(y - middleAt(x)[1], z - middleAt(x)[2]) > 12) return 0;
  for (let t = x - 4; t <= x + 4; t += 0.5) {
    const m = middleAt(t);
    best = Math.min(best, Math.hypot(x - t, y - m[1], z - m[2]));
  }
  return bright / (1 + Math.exp((best - 2) / 0.4));
};

describe("a path between two places", () => {
  const size: Vec3 = [160, 96, 64];
  const line = (a: Vec3, b: Vec3) => Array.from({ length: 41 }, (_, i) => a.map((v, k) => v + ((b[k] - v) * i) / 40) as Vec3);
  const [a, b] = [middleAt(10), middleAt(150)];

  it("follows the branch clicked through noise, not a brighter one beside it", () => {
    const image = (x: number, y: number, z: number) => 50 + tube(x, y, z) + (Math.hypot(y - 48, z - 16) < 2.5 ? 400 : 0) + 15 * noise();
    const way = smooth(cheapestWay(read(image, size, line(a, b), 40), a, b, [1, 1, 1])!);
    const off = way.map((p) => Math.min(...Array.from({ length: 17 }, (_, i) => Math.hypot(...middleAt(p[0] - 4 + i / 2).map((v, k) => v - p[k])))));
    expect(Math.max(...off)).toBeLessThan(1.6);
    expect(way[0]).toEqual(a.map(Math.round));
    expect(way.at(-1)).toEqual(b.map(Math.round));
  });

  it("follows a dark branch as well", () => {
    const way = cheapestWay(read((x, y, z) => 500 - tube(x, y, z) + 10 * noise(), size, line(a, b), 40, true), a, b, [1, 1, 1])!;
    for (const p of way) expect(Math.hypot(p[1] - middleAt(p[0])[1], p[2] - middleAt(p[0])[2])).toBeLessThan(3.5);
  });

  it("goes straight where there is no branch, and nowhere through what was not read", () => {
    const flat = read(() => 7, [96, 32, 32], line([4, 16, 16], [90, 16, 16]), 20);
    expect(cheapestWay(flat, [4, 16, 16], [90, 16, 16], [1, 1, 1])).toHaveLength(87);
    const gap = new Bricks([96, 32, 32]);
    for (const x of [0, 2]) gap.add({ lo: [x, 0, 0], count: [1, 1, 1], block: new Float32Array(48 ** 3) }, false);
    expect(cheapestWay(gap, [4, 16, 16], [90, 16, 16], [1, 1, 1])).toBeUndefined();
  });

  it("is kept in few nodes, near it, and with no long link", () => {
    const way = Array.from({ length: 281 }, (_, i) => middleAt(10 + i / 2));
    const kept = thin(way, [1, 1, 1], 0.5, 12).map((i) => way[i]);
    expect(kept.length).toBeLessThan(40);
    for (let i = 1; i < kept.length; ++i) expect(Math.hypot(...kept[i].map((v, k) => v - kept[i - 1][k]))).toBeLessThanOrEqual(12);
    expect(kept[0]).toBe(way[0]);
    expect(kept.at(-1)).toBe(way.at(-1));
  });
});

describe("a branch's width", () => {
  /** A straight tube with a soft edge, in voxels of different sizes; radius and place in nm. */
  const made = (radius: number, step: Vec3, along: Vec3, options: { noise?: number; dark?: boolean; beside?: number } = {}) => {
    const reach = 4 * radius + 4 * Math.max(...step);
    const size = step.map((s) => 2 * Math.ceil(reach / s) + 1) as Vec3;
    const centre = size.map((s, k) => ((s - 1) / 2) * step[k] + 0.3 * step[k]) as Vec3;
    const n = Math.hypot(...along);
    const w = along.map((v) => v / n);
    const data = new Float32Array(size[0] * size[1] * size[2]);
    const soft = Math.min(...step) / 2;
    const lines = [[0, 0, 0], ...(options.beside ? [[0, 0, options.beside]] : [])];
    for (let z = 0, i = 0; z < size[2]; ++z)
      for (let y = 0; y < size[1]; ++y)
        for (let x = 0; x < size[0]; ++x) {
          let v = 0;
          for (const o of lines) {
            const d = [x * step[0] - centre[0] - o[0], y * step[1] - centre[1] - o[1], z * step[2] - centre[2] - o[2]];
            const t = d[0] * w[0] + d[1] * w[1] + d[2] * w[2];
            v = Math.max(v, 100 / (1 + Math.exp((Math.hypot(...d.map((c, k) => c - t * w[k])) - radius) / soft)));
          }
          data[i++] = (options.dark ? 300 - v : 20 + v) + (options.noise ?? 0) * noise();
        }
    return { block: { data, size, lo: [0, 0, 0] as Vec3 }, centre: centre.map((c, k) => c / step[k]) as Vec3, reach: reach - Math.max(...step) };
  };

  it.each([
    [2, [1, 1, 1], [1, 0, 0]],
    [3.5, [1, 1, 1], [1, 1, 0.5]],
    [8, [1, 1, 1], [0.2, 1, 1]],
    [60, [16, 16, 40], [1, 0.3, 0.2]],
  ] as [number, Vec3, Vec3][])("of radius %d in voxels of %j is found within half a voxel", (radius, step, along) => {
    const { block, centre, reach } = made(radius, step, along, { noise: 6 });
    // Begun a voxel off the middle, as a click is.
    const found = widthAt(block, [centre[0], centre[1] + 0.8, centre[2] - 0.5], along, step, false, reach)!;
    expect(Math.abs(2 * found.radius - 2 * radius)).toBeLessThan(0.5 * Math.max(...step));
  });

  it("is found for a dark branch, and for one with another beside it", () => {
    const dark = made(3, [1, 1, 1], [1, 0, 0], { dark: true, noise: 5 });
    expect(widthAt(dark.block, dark.centre, [1, 0, 0], [1, 1, 1], true, dark.reach)!.radius).toBeCloseTo(3, 0);
    const two = made(3, [1, 1, 1], [1, 0, 0], { beside: 7.5, noise: 3 });
    expect(Math.abs(widthAt(two.block, two.centre, [1, 0, 0], [1, 1, 1], false, two.reach)!.radius - 3)).toBeLessThan(0.5);
  });

  it("is not made up where there is no branch", () => {
    const flat = { data: new Float32Array(21 ** 3).fill(5), size: [21, 21, 21] as Vec3, lo: [0, 0, 0] as Vec3 };
    expect(widthAt(flat, [10, 10, 10], [1, 0, 0], [1, 1, 1], false, 9)).toBeUndefined();
  });
});
