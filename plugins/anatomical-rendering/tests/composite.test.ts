import { describe, expect, it } from "vitest";
import { BRICK_SIDE, finerLevels } from "../adaptive.js";
import { CompositeStore, type CompositeSource } from "../composite.js";

type V3 = [number, number, number];

/** A level's voxel to RAS (row-major): `s` mm voxels, voxel 0's centre at s / 2. */
const affine = (s: number) => [s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1];
const S = BRICK_SIDE;

// Base 32³ at 1 mm, a ramp along x (value 4x); two finer levels, 2 and 4 times finer (s1 64³, s0 128³).
const baseSize: V3 = [32, 32, 32];
const base = new Uint8Array(32 ** 3);
for (let z = 0; z < 32; ++z) for (let y = 0; y < 32; ++y) for (let x = 0; x < 32; ++x) base[x + 32 * (y + 32 * z)] = 4 * x;
const levels = finerLevels({ voxelToRas: affine(1), voxelMm: 1 }, [
  { index: 0, path: "s0", size: [128, 128, 128], voxelMm: 0.25, voxelToRas: affine(0.25) },
  { index: 1, path: "s1", size: [64, 64, 64], voxelMm: 0.5, voxelToRas: affine(0.5) },
]).map((l) => ({ ...l, voxelToRas: affine(l.voxelMm) }));

/** A source whose finer levels read as a constant (s1: 100, s0: 200), the bricks `marked` (level|x,y,z) its own. */
function source(marked: string[], reads: string[] = []): CompositeSource {
  const own = new Set(marked);
  return {
    name: "test",
    base: { data: base, size: baseSize, voxelToRas: affine(1), path: "b" },
    levels,
    needed: (level, b) => own.has(`${level}|${b.join(",")}`),
    read: async (level, lo, hi) => {
      reads.push(`${level}|${lo.join(",")}`);
      const n = hi.map((x, k) => x - lo[k]);
      return new Uint8Array(n[0] * n[1] * n[2]).fill(level === 2 ? 200 : 100);
    },
    window: [0, 255],
  };
}

const json = async (store: CompositeStore, key: string) => JSON.parse(new TextDecoder().decode(await store.get(key)));
const at = (chunk: Uint8Array, x: number, y: number, z: number) => chunk[x + S * (y + S * z)];

describe("the composited image", () => {
  it("is an OME-Zarr of the finest level down to the base, placed as they are", async () => {
    const store = new CompositeStore(source([]));
    const root = await json(store, "zarr.json");
    const ms = root.attributes.ome.multiscales[0];
    expect(root.attributes.ome.version).toBe("0.5");
    expect(ms.datasets.map((d: { path: string }) => d.path)).toEqual(["0", "1", "2"]);
    // Path 0 is s0 (0.25 mm), 2 the base (1 mm); translations as the levels' voxel 0 centres (z, y, x).
    expect(ms.datasets[0].coordinateTransformations[0].scale).toEqual([0.25, 0.25, 0.25]);
    expect(ms.datasets[2].coordinateTransformations[1].translation).toEqual([0.5, 0.5, 0.5]);
    expect(root.attributes.ngplatform.composite.levels).toEqual(["s0", "s1", "b"]);
    const a0 = await json(store, "0/zarr.json");
    expect(a0.shape).toEqual([128, 128, 128]);
    expect(a0.data_type).toBe("uint8");
    expect(a0.chunk_grid.configuration.chunk_shape).toEqual([S, S, S]);
    expect(await json(store, "held/0/zarr.json")).toMatchObject({ shape: [4, 4, 4] });
    expect(await store.get("3/c/0/0/0")).toBeUndefined();
    expect(await store.get("0/c/9/0/0")).toBeUndefined();
    expect(await store.get("nothing")).toBeUndefined();
    expect(store.list("")).toEqual(["zarr.json", "0/", "1/", "2/", "held/"]);
  });

  it("serves the base from memory, cut in chunks", async () => {
    const store = new CompositeStore(source([]));
    const c = (await store.get("2/c/0/0/0"))!;
    expect(c.length).toBe(S ** 3);
    expect(at(c, 5, 3, 7)).toBe(20);
    expect(at(c, 31, 0, 0)).toBe(124);
  });

  it("gives a marked brick the store's own data, read once", async () => {
    const reads: string[] = [];
    const store = new CompositeStore(source(["2|1,0,0"], reads));
    // Path 0 (s0, level 2 of the finer levels), chunk x 1: the store's own (200).
    const c = (await store.get("0/c/0/0/1"))!;
    expect(at(c, 0, 0, 0)).toBe(200);
    expect(at(c, 31, 31, 31)).toBe(200);
    await store.get("0/c/0/0/1");
    expect(reads).toEqual(["2|32,0,0"]);
    expect(store.read).toBe(1);
    expect(store.isOwn(0, [1, 0, 0])).toBe(true);
    expect(store.isOwn(0, [0, 0, 0])).toBe(false);
  });

  it("scales the next coarser level up where the brick is not marked: trilinear, so a ramp stays a ramp", async () => {
    const reads: string[] = [];
    const store = new CompositeStore(source([], reads));
    // s1 (path 1) voxel u is base voxel (u − 0.5) / 2; the base's ramp is 4 per base voxel.
    const c = (await store.get("1/c/0/0/0"))!;
    for (const u of [3, 10, 20, 31]) expect(at(c, u, 4, 4)).toBe(Math.round(4 * ((u - 0.5) / 2)));
    // s0 (path 0) through s1, through the base: base voxel (u − 1.5) / 4.
    const f = (await store.get("0/c/0/0/1"))!;
    for (const u of [40, 50, 63]) expect(Math.abs(at(f, u - 32, 4, 4) - 4 * ((u - 1.5) / 4))).toBeLessThanOrEqual(1);
    expect(reads).toEqual([]);
  });

  it("scales up from a coarser level's own data where only that one is marked", async () => {
    // s1's brick 0 is the store's own (100); s0 over it is not marked: s1's 100 scaled up.
    const store = new CompositeStore(source(["1|0,0,0"]));
    const f = (await store.get("0/c/0/0/0"))!;
    expect(at(f, 10, 10, 10)).toBe(100);
  });

  it("says which level each brick of the finest truly holds", async () => {
    // s0 brick (0,0,0) marked; s1 brick (1,0,0) (s0 bricks 2 and 3 along x) marked; the rest the base.
    const store = new CompositeStore(source(["2|0,0,0", "1|1,0,0"]));
    const held = store.heldLevels();
    expect(held.length).toBe(64);
    expect([held[0], held[1], held[2], held[3], held[4]]).toEqual([0, 2, 1, 1, 2]);
    const chunk = (await store.get("held/0/c/0/0/0"))!;
    expect(chunk.length).toBe(64 ** 3);
    expect([chunk[0], chunk[2], chunk[1]]).toEqual([0, 1, 2]);
    expect(await store.get("held/0/c/1/0/0")).toBeUndefined();
  });

  it("makes a chunk once however many ask at once", async () => {
    const reads: string[] = [];
    const store = new CompositeStore(source(["2|0,0,0"], reads));
    await Promise.all([store.get("0/c/0/0/0"), store.get("0/c/0/0/0"), store.get("0/c/0/0/0")]);
    expect(reads.length).toBe(1);
  });
});
