import { describe, expect, it } from "vitest";
import { brickCount, finerLevels, REGION, SLOT } from "../adaptive.js";
import { brickGrid, COARSE_MARKS, fineMap, Needs, levelOfDepth, levelsFromDepth, mapCost, mapKey, mapNeeds, mapNifti, opticalDepth, regionExtinction, regionToRas, shownLevels, surfaceMap, voxelLevels } from "../surface_map.js";

type V3 = [number, number, number];

/** Column-major world from voxel: scales along x, y, z. */
const scaled = (sx = 1, sy = 1, sz = 1) => [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
/** A table opaque for every value but 0. */
const table = (() => {
  const t = new Float32Array(4 * 256);
  for (let i = 1; i < 256; ++i) t[4 * i + 3] = 1;
  return t;
})();

/** A 64³ volume, `fill(x, y, z)` 255 (tissue) or 0. */
function volume(fill: (x: number, y: number, z: number) => boolean, size: V3 = [64, 64, 64]): Uint8Array {
  const out = new Uint8Array(size[0] * size[1] * size[2]);
  for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x, ++i) out[i] = fill(x, y, z) ? 255 : 0;
  return out;
}

const inBlock = (lo: number, hi: number) => (x: number, y: number, z: number) => [x, y, z].every((c) => c >= lo && c < hi);
/** A region's index in an 8³ grid. */
const at = (x: number, y: number, z: number) => x + 8 * (y + 8 * z);
/** Density giving an optical depth of 1 across one region of unit voxels (REGION world units). */
const ONE = 1 / REGION;

async function depthOf(fill: (x: number, y: number, z: number) => boolean, extra: Record<string, unknown> = {}, W = scaled()) {
  const ext = (await regionExtinction({ data: volume(fill), size: [64, 64, 64], table, density: ONE, worldFromVox: W, ...extra }))!;
  return { ...ext, depth: opticalDepth(ext.sigma, ext.grid, W) };
}

describe("the surface map's depth", () => {
  it("is 0 at a block's faces and grows a region's crossing at a time inside it", async () => {
    // Tissue in regions 1 … 6 on each axis, clear round it.
    const { depth, occupied, sigma } = await depthOf(inBlock(8, 56));
    expect(sigma[at(3, 3, 3)]).toBeCloseTo(ONE, 6);
    expect(occupied[at(0, 0, 0)]).toBe(0);
    expect(depth[at(0, 0, 0)]).toBe(0);
    expect(depth[at(1, 3, 3)]).toBe(0);
    expect(depth[at(2, 3, 3)]).toBeCloseTo(1, 5);
    expect(depth[at(3, 3, 3)]).toBeCloseTo(2, 5);
    expect(depth[at(4, 4, 4)]).toBeCloseTo(2, 5);
    // A corner of the block: entered from the clear corner outside it.
    expect(depth[at(1, 1, 1)]).toBe(0);
  });

  it("gives a cavity reached only through tissue the depth of its wall", async () => {
    const hollow = (x: number, y: number, z: number) => inBlock(8, 56)(x, y, z) && !inBlock(24, 40)(x, y, z);
    const { depth, occupied } = await depthOf(hollow);
    expect(occupied[at(3, 3, 3)]).toBe(0);
    expect(depth[at(3, 3, 3)]).toBeCloseTo(2, 5);
  });

  it("makes a cut's face and a crop's face surface", async () => {
    // Removed where x − 32 < 0: the block's half at x ≥ 32 is open on its cut side.
    const cut = await depthOf(inBlock(8, 56), { clips: [1, 0, 0, -32], nclip: 1 });
    expect(cut.occupied[at(3, 3, 3)]).toBe(0);
    expect(cut.depth[at(4, 3, 3)]).toBe(0);
    expect(cut.depth[at(5, 3, 3)]).toBeCloseTo(1, 5);
    const crop = await depthOf(inBlock(8, 56), { cropLo: [32, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9] });
    expect(crop.depth[at(4, 3, 3)]).toBe(0);
    expect(crop.depth[at(5, 3, 3)]).toBeCloseTo(1, 5);
  });

  it("puts a thin plate in clear space at the surface, whatever its region's mean", async () => {
    const plate = (x: number, y: number, z: number) => z === 28 && x >= 8 && x < 56 && y >= 8 && y < 56;
    const { depth, occupied, sigma } = await depthOf(plate);
    expect(occupied[at(3, 3, 3)]).toBe(1);
    expect(sigma[at(3, 3, 3)]).toBeCloseTo(ONE / REGION, 6);
    expect(depth[at(3, 3, 3)]).toBe(0);
  });

  it("measures steps in the world, so long voxels cost more to cross", async () => {
    // Voxels 4 times as long in z: region (3, 3, 2) is reached cheaper across x (1 + 1) than down z (4).
    const iso = await depthOf(inBlock(8, 56));
    const long = await depthOf(inBlock(8, 56), {}, scaled(1, 1, 4));
    expect(iso.depth[at(3, 3, 2)]).toBeCloseTo(1, 5);
    expect(long.depth[at(3, 3, 2)]).toBeCloseTo(2, 5);
  });
});

describe("the surface map's levels and cost", () => {
  it("are finest within the shell and a level coarser each time the depth doubles", () => {
    const depth = Float32Array.from([0, 0.5, 1, 1.9, 2, 4, 8, Infinity, 0]);
    const occupied = Uint8Array.from([1, 1, 1, 1, 1, 1, 1, 1, 0]);
    expect(Array.from(levelsFromDepth(depth, occupied, 3))).toEqual([3, 3, 2, 2, 1, 0, 0, 0, 0]);
    expect(Array.from(levelsFromDepth(depth, occupied, 3, 2))).toEqual([3, 3, 3, 3, 2, 1, 0, 0, 0]);
    expect(Array.from(levelsFromDepth(depth, occupied, 0))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  /** Base 64³ at 1 mm, one finer level at 0.5 mm (Neuroglancer's placement: voxel 0's centre at s / 2). */
  const affine = (s: number) => [s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1];
  const levels = finerLevels({ voxelToRas: affine(1), voxelMm: 1 }, [{ index: 0, path: "s0", size: [128, 128, 128], voxelMm: 0.5, voxelToRas: affine(0.5) }]);

  it("count a brick two regions share once", () => {
    const chosen = new Uint8Array(512);
    chosen[at(2, 2, 2)] = 1;
    chosen[at(3, 2, 2)] = 1;
    const cost = mapCost(chosen, [8, 8, 8], levels, [64, 64, 64]);
    const apart = brickCount([2, 2, 2], levels[0], [64, 64, 64]) + brickCount([3, 2, 2], levels[0], [64, 64, 64]);
    expect(cost.levels[0].regions).toBe(2);
    expect(cost.levels[0].bricks).toBeGreaterThan(0);
    expect(cost.levels[0].bricks).toBeLessThan(apart);
    expect(cost.levels[0].whole).toBe(64);
    expect(cost.base).toBe(510);
    expect(cost.bytes).toBe(cost.levels[0].bricks * SLOT ** 3);
    expect(cost.finestBytes).toBe(128 ** 3);
  });

  it("refine a block's skin and leave its inside at the base", async () => {
    const map = (await surfaceMap({ data: volume(inBlock(8, 56)), size: [64, 64, 64], table, density: ONE, worldFromVox: scaled() }, levels))!;
    expect(map.chosen[at(1, 3, 3)]).toBe(1);
    expect(map.chosen[at(3, 3, 3)]).toBe(0);
    // Clear, but within a voxel of the block's corner: its bricks there are read, so the edge is sharp.
    expect(map.chosen[at(0, 0, 0)]).toBe(1);
    const shown = shownLevels(map);
    expect([shown[at(0, 0, 0)], shown[at(3, 3, 3)], shown[at(1, 3, 3)]]).toEqual([0, 1, 2]);
  });

  it("place region centres where the base's voxels put them", () => {
    const m = regionToRas(affine(1));
    // Region 0's centre: base voxel 3.5, at 3.5 + 0.5 mm; a region is 8 mm.
    expect(m[3]).toBeCloseTo(4, 9);
    expect(m[0]).toBe(REGION);
    expect(m[5]).toBe(REGION);
  });

  it("can be given up part way", async () => {
    const ext = await regionExtinction({ data: volume(() => true), size: [64, 64, 64], table, density: 1, worldFromVox: scaled() }, { stop: () => true });
    expect(ext).toBeUndefined();
  });

  it("are written as a NIfTI placed by the region grid", () => {
    const m = regionToRas(affine(1));
    const bytes = mapNifti(Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7]), [2, 2, 2], m, "depth");
    const v = new DataView(bytes.buffer);
    expect(v.getInt32(0, true)).toBe(348);
    expect([v.getInt16(42, true), v.getInt16(44, true), v.getInt16(46, true)]).toEqual([2, 2, 2]);
    expect(v.getInt16(70, true)).toBe(16);
    expect(v.getFloat32(80, true)).toBe(REGION);
    expect(v.getFloat32(280 + 12, true)).toBeCloseTo(4, 6);
    expect(new Float32Array(bytes.buffer.slice(352))[7]).toBe(7);
    const u8 = mapNifti(Uint8Array.from([1, 2]), [2, 1, 1], m, "levels");
    expect(new DataView(u8.buffer).getInt16(70, true)).toBe(2);
    expect(u8.length).toBe(354);
  });
});

describe("the fine map", () => {
  const affine = (s: number) => [s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1];
  // Base 64³ at 1 mm; a level 16 times finer (a brick of 32 of its voxels is 2 base voxels; a region 4 bricks a side).
  const levels = finerLevels({ voxelToRas: affine(1), voxelMm: 1 }, [{ index: 0, path: "s0", size: [1024, 1024, 1024], voxelMm: 1 / 16, voxelToRas: affine(1 / 16) }]);
  const opaque = 8;
  const input = (fill: (x: number, y: number, z: number) => boolean, extra: Record<string, unknown> = {}) => ({ data: volume(fill), size: [64, 64, 64] as V3, table, density: opaque, worldFromVox: scaled(), ...extra });
  /** The fine level's brick holding base voxel (x, y, z)'s centre. */
  const brickOf = (x: number, y: number, z: number) => {
    const g = brickGrid(levels[0]);
    const b = [x, y, z].map((c) => Math.floor((c * 16 + 7.5 + 0.5) / 32));
    return b[0] + g[0] * (b[1] + g[1] * b[2]);
  };

  it("finds depth voxel by voxel, so only the bricks the surface passes through are needed", async () => {
    // An opaque block (a voxel's crossing is optical depth 8), off the regions' edges: only its outer layer of voxels
    // is shallow.
    const block = inBlock(11, 53);
    const map = (await surfaceMap(input(block), levels, { keepVoxels: true }))!;
    expect(map.fine).toBeDefined();
    // The face at x = 11 is needed; 4 voxels in (still its region, at the regions' map's level) it is not.
    expect(mapNeeds(map, 1, brickOf(11, 30, 30))).toBe(true);
    expect(mapNeeds(map, 1, brickOf(15, 30, 30))).toBe(false);
    // Clear space a brick away from the block is not needed either (its region is: the face is in it).
    expect(mapNeeds(map, 1, brickOf(8, 30, 30))).toBe(false);
    // The fine map reads a small part of what the regions' map alone would.
    const coarse = mapCost(levelsFromDepth(map.depth, map.occupied, 1), map.grid, levels, [64, 64, 64]);
    expect(map.cost.levels[0].bricks).toBeLessThan(coarse.levels[0].bricks / 2);
    // Its voxels as a layer shows them: the face finer, the inside the base, outside clear.
    const shown = voxelLevels(input(block), map);
    const i = (x: number, y: number, z: number) => x + 64 * (y + 64 * z);
    expect([shown[i(11, 30, 30)], shown[i(15, 30, 30)], shown[i(8, 30, 30)]]).toEqual([2, 1, 0]);
  });

  it("takes the depth of the regions round the band, and a cut's face", async () => {
    const cut = input(inBlock(8, 56), { clips: [1, 0, 0, -32], nclip: 1 });
    const map = (await surfaceMap(cut, levels))!;
    expect(mapNeeds(map, 1, brickOf(32, 30, 30))).toBe(true);
    expect(mapNeeds(map, 1, brickOf(38, 30, 30))).toBe(false);
    expect(mapNeeds(map, 1, brickOf(20, 30, 30))).toBe(false);
  });

  it("stays at the regions when the band is too large", async () => {
    const map = (await surfaceMap(input(inBlock(8, 56)), levels, { maxVoxels: 1000 }))!;
    expect(map.fine).toBeUndefined();
    expect(map.fineSkipped).toMatch(/more than/);
    expect(mapNeeds(map, 1, brickOf(14, 30, 30))).toBe(true);
  });

  it("can be given up part way, and has nothing to do without finer levels", async () => {
    const e = (await regionExtinction(input(inBlock(8, 56))))!;
    const coarse = { grid: e.grid, depth: opticalDepth(e.sigma, e.grid, scaled()), occupied: e.occupied };
    expect(await fineMap(input(inBlock(8, 56)), coarse, levels, { stop: () => true, maxVoxels: 1e9, pause: () => Promise.resolve() })).toBeUndefined();
    const none = await fineMap(input(inBlock(8, 56)), coarse, []);
    expect(none !== undefined && none !== "too large" && none.bricks.length === 0).toBe(true);
  });

  it("gives levels by depth, and a key that changes with the material and the cuts", () => {
    expect([0, 0.99, 1, 3.9, 4, 100].map((d) => levelOfDepth(d, 3))).toEqual([3, 3, 2, 1, 0, 0]);
    const a = input(inBlock(8, 56));
    expect(mapKey(a)).toBe(mapKey({ ...a }));
    expect(mapKey({ ...a, density: 4 })).not.toBe(mapKey(a));
    expect(mapKey({ ...a, clips: [1, 0, 0, -32], nclip: 1 })).not.toBe(mapKey(a));
  });
});

describe("the bricks a voxel seen needs", () => {
  it("are the same worked out when asked as listed, at every scale", () => {
    // Levels 2 … 128 times finer (anisotropic too), offsets as finerLevels makes them; random voxels marked.
    const size: [number, number, number] = [40, 36, 12];
    const mk = (s: [number, number, number]) => ({ index: 0, path: "l", size: size.map((n, k) => Math.ceil(n * s[k])) as [number, number, number], scale: s, offset: s.map((x) => (x - 1) / 2) as [number, number, number], voxelMm: 1 / Math.max(...s) });
    const levels = [mk([2, 2, 2]), mk([8, 8, 2]), mk([16, 16, 4]), mk([128, 128, 32])];
    const needs = new Needs(regionGridOf(size), levels, size);
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
    const voxels = Array.from({ length: 30 }, () => [rand(size[0]), rand(size[1]), rand(size[2])]);
    for (const [x, y, z] of voxels) needs.mark(x, y, z, 1);
    levels.forEach((lv, j) => {
      // What mark lists: level voxels (v ± 1) × scale + offset, + 0.5, over 32.
      const g = brickGrid(lv);
      const listed = new Set<number>();
      for (const v of voxels) {
        const b0 = v.map((c, k) => Math.max(0, Math.floor(((c - 1) * lv.scale[k] + lv.offset[k] + 0.5) / 32)));
        const b1 = v.map((c, k) => Math.min(g[k] - 1, Math.floor(((c + 1) * lv.scale[k] + lv.offset[k] + 0.5) / 32)));
        for (let z = b0[2]; z <= b1[2]; ++z) for (let y = b0[1]; y <= b1[1]; ++y) for (let x = b0[0]; x <= b1[0]; ++x) listed.add(x + g[0] * (y + g[1] * z));
      }
      let wrong = 0;
      for (let b = 0; b < g[0] * g[1] * g[2]; ++b) if (needs.bricks[j].has(b) !== listed.has(b)) ++wrong;
      expect(wrong, `level ${j} (${lv.scale.every((s) => s <= COARSE_MARKS) ? "listed" : "asked"})`).toBe(0);
    });
  });
});

function regionGridOf(size: [number, number, number]): [number, number, number] {
  return size.map((n) => Math.ceil(n / 8)) as [number, number, number];
}
