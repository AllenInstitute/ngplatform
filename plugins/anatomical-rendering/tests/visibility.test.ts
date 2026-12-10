import { describe, expect, it } from "vitest";
import { finerLevels } from "../adaptive.js";
import { invert } from "../local/local.js";
import { brickGrid } from "../surface_map.js";
import { castSight, rayGrid } from "../visibility.js";

type V3 = [number, number, number];

/** A level's voxel to RAS (row-major): `s` mm voxels, voxel 0's centre at s / 2. */
const affine = (s: number) => [s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1];
// Base 32³ at 1 mm (world = voxel coordinates), one level 16 times finer: a brick is 2 base voxels.
const levels = finerLevels({ voxelToRas: affine(1), voxelMm: 1 }, [{ index: 0, path: "s0", size: [512, 512, 512], voxelMm: 1 / 16, voxelToRas: affine(1 / 16) }]);
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const opaque = (() => {
  const t = new Float32Array(4 * 256);
  for (let i = 1; i < 256; ++i) t[4 * i + 3] = 1;
  return t;
})();

/** A 32³ base with an opaque block (voxels 5 … 26 on each axis). */
const data = new Uint8Array(32 ** 3);
for (let z = 5; z < 27; ++z) for (let y = 5; y < 27; ++y) for (let x = 5; x < 27; ++x) data[x + 32 * (y + 32 * z)] = 255;
const input = (extra: Record<string, unknown> = {}) => ({ data, size: [32, 32, 32] as V3, table: opaque, density: 8, worldFromVox: identity, ...extra });

/** A camera at `eye` looking along +z (focal length f: narrow for large f), as clip to world (column-major). */
function view(eye: number[], f = 3, width = 200, height = 200) {
  const n = 0.1, far = 1000;
  const a = (far + n) / (far - n), b = (-2 * far * n) / (far - n);
  const vp = [f, 0, 0, 0, 0, f, 0, 0, 0, 0, a, 1, -f * eye[0], -f * eye[1], -a * eye[2] + b, -eye[2]];
  return { invViewProjection: invert(vp), width, height };
}

/** Whether the fine level's brick holding base voxel (x, y, z) is marked. */
function seen(bricks: { has(b: number): boolean }[], x: number, y: number, z: number): boolean {
  const g = brickGrid(levels[0]);
  const b = [x, y, z].map((c) => Math.floor((c * 16 + 7.5 + 0.5) / 32));
  return bricks[0].has(b[0] + g[0] * (b[1] + g[1] * b[2]));
}
/** A region's index (8³ base voxels; 4 a side). */
const region = (x: number, y: number, z: number) => Math.floor(x / 8) + 4 * (Math.floor(y / 8) + 4 * Math.floor(z / 8));

describe("what the camera sees", () => {
  it("marks bricks of a level too large to hold a byte a brick (MICrONS EM's 8 nm: 1.5e10 bricks)", async () => {
    const huge = [{ ...levels[0], size: [212992, 180224, 13088] as V3 }];
    const s = (await castSight(input(), huge, view([16, 16, -60])))!;
    const g = brickGrid(huge[0]);
    const b = [16, 16, 5].map((c) => Math.floor((c * 16 + 7.5 + 0.5) / 32));
    expect(s.bricks[0].has(b[0] + g[0] * (b[1] + g[1] * b[2]))).toBe(true);
    expect(s.bricks[0].has(b[0] + g[0] * (b[1] + g[1] * (b[2] + 8)))).toBe(false);
  });

  it("marks no level finer than a pixel there resolves", async () => {
    // A pixel 0.2 voxels wide at the face resolves the level 16 times finer; one 2 voxels wide does not.
    expect(seen((await castSight(input(), levels, view([16, 16, -60])))!.bricks, 16, 16, 5)).toBe(true);
    const far = (await castSight(input(), levels, view([16, 16, -60], 3, 20, 20)))!;
    expect(seen(far.bricks, 16, 16, 5)).toBe(false);
    expect(far.regionLevel.every((l) => l === 0)).toBe(true);
  });

  it("marks the face the rays meet and nothing behind it", async () => {
    const s = (await castSight(input(), levels, view([16, 16, -60])))!;
    expect(seen(s.bricks, 16, 16, 5)).toBe(true);
    expect(seen(s.bricks, 16, 16, 9)).toBe(false);
    expect(seen(s.bricks, 16, 16, 26)).toBe(false);
    expect(s.regionLevel[region(16, 16, 5)]).toBe(1);
    expect(s.regionLevel[region(16, 16, 16)]).toBe(0);
    expect(s.regionLevel[region(16, 16, 28)]).toBe(0);
    expect(s.rays).toBe(rayGrid({ width: 200, height: 200 }).nx ** 2);
    expect(s.seen).toBeGreaterThan(0);
  });

  it("sees the face a cut makes, and the face it removed no longer", async () => {
    // Removed where z − 16 < 0 (world = voxels here).
    const s = (await castSight(input({ clips: [0, 0, 1, -16], nclip: 1 }), levels, view([16, 16, -60])))!;
    expect(seen(s.bricks, 16, 16, 5)).toBe(false);
    expect(seen(s.bricks, 16, 16, 16)).toBe(true);
    expect(seen(s.bricks, 16, 16, 20)).toBe(false);
  });

  it("sees the face a crop makes", async () => {
    const s = (await castSight(input({ cropLo: [-1e9, -1e9, 16], cropHi: [1e9, 1e9, 1e9] }), levels, view([16, 16, -60])))!;
    expect(seen(s.bricks, 16, 16, 5)).toBe(false);
    expect(seen(s.bricks, 16, 16, 16)).toBe(true);
  });

  it("sees into tissue light goes through", async () => {
    // Optical depth 0.05 a voxel: depth 1 (the finest level's shell) is 20 voxels in.
    const s = (await castSight(input({ density: 0.05 }), levels, view([16, 16, -60])))!;
    expect(seen(s.bricks, 16, 16, 16)).toBe(true);
    expect(seen(s.bricks, 16, 16, 26)).toBe(false);
  });

  it("sees what the camera turns to, not what is behind it", async () => {
    // Looking along +z from inside the block's far side: nothing in front of it.
    const s = (await castSight(input(), levels, view([16, 16, 40])))!;
    expect(s.seen).toBe(0);
    expect(Array.from(s.regionLevel).some((l) => l > 0)).toBe(false);
  });

  it("can be given up part way", async () => {
    expect(await castSight(input(), levels, view([16, 16, -60], 3, 2000, 2000), { stop: () => true, pause: () => Promise.resolve() })).toBeUndefined();
  });
});
