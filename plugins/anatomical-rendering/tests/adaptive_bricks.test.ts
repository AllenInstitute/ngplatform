import { describe, expect, it, vi } from "vitest";

// The bricks' reader: each level's voxels its own value (level index 0: 200, 1: 100), read as asked; or, with `mock.ramp`,
// each voxel its x in its level (a ramp, which trilinear sampling gives back exactly).
const reads: { level: number; lo: number[]; hi: number[] }[] = [];
const mock = { ramp: false, levels: [] as unknown[], fail: 0 };
vi.mock("../../volume-view/volume_client.js", () => ({
  VolumeClient: class {
    open() {
      return Promise.resolve({ levels: mock.levels, name: "", window: [0, 255] });
    }
    volume(level: number, _p: unknown, _s: unknown, region: { lo: number[]; hi: number[] }) {
      reads.push({ level, ...region });
      if (mock.fail > 0) {
        --mock.fail;
        return Promise.reject(new Error("network"));
      }
      const size = region.hi.map((h, k) => h - region.lo[k]) as [number, number, number];
      const data = new Uint8Array(size[0] * size[1] * size[2]).fill(level === 0 ? 200 : 100);
      if (mock.ramp) for (let i = 0; i < data.length; ++i) data[i] = region.lo[0] + (i % size[0]);
      return Promise.resolve({ data, size });
    }
    dispose() {}
  },
}));

const { MAX_POOL_LAYERS, Multiscale, MS_NONE, POOL_LAYER_BYTES, POOL_SLOTS, poolLayersFor, tableSample } = await import("../adaptive_bricks.js");
const { REGION, SLOT } = await import("../adaptive.js");
const { invert } = await import("../local/local.js");

/** A level's voxel to RAS (row-major): `s` mm voxels, voxel 0's centre at s / 2. */
const affine = (s: number) => [s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1];

/** The base (s2, 1 mm, 32³) and two finer levels, as readLevel gives them. */
const level = {
  data: new Uint8Array(32 ** 3),
  size: [32, 32, 32] as [number, number, number],
  voxelToRas: affine(1),
  range: [0, 255] as [number, number],
  pct: new Map<number, number>(),
  window: undefined,
  path: "s2",
  levels: [
    { path: "s0", size: [128, 128, 128] as [number, number, number], voxelMm: 0.25, voxelToRas: affine(0.25) },
    { path: "s1", size: [64, 64, 64] as [number, number, number], voxelMm: 0.5, voxelToRas: affine(0.5) },
    { path: "s2", size: [32, 32, 32] as [number, number, number], voxelMm: 1, voxelToRas: affine(1) },
  ],
};

/** Column-major matrices of a camera at `eye` looking along +z (90° across), and its inverse. */
function camera(eye: number[]) {
  const n = 0.1, f = 1000;
  const a = (f + n) / (f - n), b = (-2 * f * n) / (f - n);
  // clip = (x - ex, y - ey, a (z - ez) + b, z - ez)
  const vp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, a, 1, -eye[0], -eye[1], -a * eye[2] + b, -eye[2]];
  // (Its inverse: the transpose's inverse, transposed, is the inverse.)
  const inv = invert(vp);
  return { vp, inv };
}

const U = "https://example.org/image.zarr";
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

async function settle(m: InstanceType<typeof Multiscale>, timeout = 5000) {
  await vi.waitFor(() => expect(m.busy()).toBe(false), { timeout, interval: 5 });
}

describe("multiscale bricks", () => {
  it("the camera's inverse undoes it", () => {
    const { vp, inv } = camera([16, 16, -20]);
    const p = [3, 4, 30, 1];
    const c = [0, 1, 2, 3].map((r) => vp[r] * p[0] + vp[4 + r] * p[1] + vp[8 + r] * p[2] + vp[12 + r] * p[3]);
    const ndc = c.map((x) => x / c[3]);
    const w = [0, 1, 2, 3].map((r) => inv[r] * ndc[0] + inv[4 + r] * ndc[1] + inv[8 + r] * ndc[2] + inv[12 + r]);
    expect(w.slice(0, 3).map((x) => +(x / w[3]).toFixed(6))).toEqual([3, 4, 30]);
  });

  it("refines what the camera is near, coarse levels first, and tables it", async () => {
    reads.length = 0;
    const m = new Multiscale();
    expect(m.attach(U, level)).toBe(true);
    const { vp, inv } = camera([16, 16, -20]);
    const view = { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" };
    m.plan(U, view, POOL_SLOTS);
    await settle(m);
    // s1 (index 1) read before s0 (index 0).
    expect(reads[0].level).toBe(1);
    expect(reads.some((r) => r.level === 0)).toBe(true);
    const shares = m.shares(U, "s2")!;
    expect(shares.map((s) => s.path)).toEqual(["s2", "s1", "s0"]);
    expect(shares[2].share).toBeGreaterThan(0);
    // The table: each region drawn finer points at slots holding that level's bricks.
    const t = m.table([U]);
    expect(t.ms[0]).toBe(1);
    expect(Array.from(t.grid)).toEqual([32 / REGION, 32 / REGION, 32 / REGION]);
    const regions = (32 / REGION) ** 3;
    let fine = 0;
    for (let r = 0; r < regions; ++r) {
      const e = t.data[4 * r];
      const lvl = e & 255;
      if (lvl === 0) continue;
      ++fine;
      const n = ((e >> 8) & 255) * ((e >> 16) & 255) * (e >>> 24);
      for (let i = 0; i < n; ++i) {
        const slot = t.data[4 * (t.data[4 * r + 1] + i)];
        const bytes = m.slotBytes(slot)!;
        expect(bytes.length).toBe(SLOT ** 3);
        expect(bytes[0]).toBe(lvl === 2 ? 200 : 100);
      }
    }
    expect(fine).toBeGreaterThan(0);
    // Every slot written is given once to a renderer that has none.
    const w = m.written(0);
    expect(w.slots.length).toBeGreaterThan(0);
    expect(m.written(w.stamp).slots).toEqual([]);
    // The majorant's cells under a finer region take its bricks' values.
    const cells = m.cellBounds(U, 4, [8, 8, 8])!;
    expect(cells.size).toBeGreaterThan(0);
    for (const [lo, hi] of cells.values()) {
      expect([100, 200]).toContain(Math.round(hi * 255));
      expect(lo).toBeLessThanOrEqual(hi);
    }
  });

  it("tells its listeners when the last brick is read, however soon after the one before", async () => {
    const m = new Multiscale();
    const said: string[] = [];
    m.listen(() => said.push(m.text));
    m.attach(U, level);
    const { vp, inv } = camera([16, 16, -20]);
    m.plan(U, { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" }, POOL_SLOTS);
    await settle(m);
    await vi.waitFor(() => expect(said[said.length - 1]).toBe(""), { timeout: 1000, interval: 20 });
  });

  it("asks for nothing again when the camera has not moved, and lets an image go", async () => {
    const m = new Multiscale();
    m.attach(U, level);
    const { vp, inv } = camera([16, 16, -20]);
    const view = { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" };
    m.plan(U, view, POOL_SLOTS);
    await settle(m);
    const version = m.version;
    reads.length = 0;
    m.plan(U, view, POOL_SLOTS);
    expect(reads).toEqual([]);
    expect(m.version).toBe(version);
    m.detach(U);
    expect(m.has(U)).toBe(false);
    expect(m.table([U]).ms[0]).toBe(0);
  });

  it("keeps a far, small image at its base", async () => {
    const m = new Multiscale();
    m.attach(U, level);
    const { vp, inv } = camera([16, 16, -1e5]);
    m.plan(U, { invViewProjection: inv, viewProjection: vp, height: 100, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" }, POOL_SLOTS);
    await settle(m);
    expect(m.shares(U, "s2")![0].share).toBe(1);
  });

  it("looks a point up as the shaders do: each refined region gives its level's value there", async () => {
    mock.ramp = true;
    try {
      const m = new Multiscale();
      m.attach(U, level);
      const { vp, inv } = camera([16, 16, -20]);
      m.plan(U, { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" }, POOL_SLOTS);
      await settle(m);
      const t = m.table([U]);
      const scales = [[2, 0.5], [4, 1.5]];
      let checked = 0;
      for (let i = 0; i < 4000; ++i) {
        // A point well inside the image (the ramp's ends are clamped).
        const v = [1 + ((i * 7.31) % 29), 1 + ((i * 3.17) % 29), (i * 5.71) % 31] as [number, number, number];
        const got = tableSample(t, 0, v, (slot) => m.slotBytes(slot));
        if (got === undefined) continue;
        const r = [0, 1, 2].map((k) => Math.floor((v[k] + 0.5) / REGION));
        const e = t.data[4 * (r[0] + 4 * (r[1] + 4 * r[2]))] & 255;
        const [sc, off] = scales[e - 1];
        expect(got * 255).toBeCloseTo(v[0] * sc + off, 3);
        ++checked;
      }
      expect(checked).toBeGreaterThan(100);
    } finally {
      mock.ramp = false;
    }
  });

  it("keeps the slots a renderer draws with until it lets them go", async () => {
    const m = new Multiscale(48);
    m.attach(U, level);
    const near = camera([16, 16, -20]);
    const view = (c: ReturnType<typeof camera>, key: string) => ({ invViewProjection: c.inv, viewProjection: c.vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key });
    // A small pool share: the next plan must reuse slots.
    m.plan(U, view(near, "a"), 40);
    await settle(m);
    const t = m.table([U]);
    const owner = {};
    m.pin(owner, t.slots);
    const before = new Map([...t.slots].map((s) => [s, m.slotBytes(s)]));
    expect(t.slots.size).toBeGreaterThan(0);
    // Near another corner, the whole pool asked for: slots are reused, but not the pinned ones.
    const stamp = m.written(0).stamp;
    m.plan(U, view(camera([2, 2, -3]), "b"), 48);
    await settle(m);
    const rewritten = m.written(stamp).slots;
    expect(rewritten.length).toBeGreaterThan(0);
    for (const s of t.slots) {
      expect(rewritten).not.toContain(s);
      expect(m.slotBytes(s)).toBe(before.get(s));
    }
    // Let go: they may be reused.
    m.pin(owner, undefined);
  });

  it("reaches the levels chosen with a small pool", async () => {
    const m = new Multiscale(24);
    m.attach(U, level);
    // Near, and a tall view: every region in view wants s0, the budget all of the pool.
    const { vp, inv } = camera([16, 16, -2]);
    m.plan(U, { invViewProjection: inv, viewProjection: vp, height: 8000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" }, 24);
    await settle(m);
    expect(m.shares(U, "s2")![2].share).toBeGreaterThan(0);
    expect(m.unreached(U)).toBe(0);
  });
});

describe("multiscale bricks from what the camera sees", () => {
  // Base 32³ at 1 mm holding an opaque block (voxels 5 … 26), and one level 16 times finer: its bricks are 2 base
  // voxels, so a region (8 base voxels) is 4 of them a side.
  const data = new Uint8Array(32 ** 3);
  for (let z = 5; z < 27; ++z) for (let y = 5; y < 27; ++y) for (let x = 5; x < 27; ++x) data[x + 32 * (y + 32 * z)] = 255;
  const fine = {
    ...level,
    data,
    path: "b",
    levels: [
      { path: "s0", size: [512, 512, 512] as [number, number, number], voxelMm: 1 / 16, voxelToRas: affine(1 / 16) },
      { path: "b", size: [32, 32, 32] as [number, number, number], voxelMm: 1, voxelToRas: affine(1) },
    ],
  };
  const table = new Float32Array(4 * 256);
  for (let i = 1; i < 256; ++i) table[4 * i + 3] = 1;
  const input = { data, size: [32, 32, 32] as [number, number, number], table, density: 8, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], clips: [] as number[], nclip: 0 };
  /** The camera in front of the block (z −40, looking along +z), a view 400 pixels across and 4000 high. */
  const viewAt = (eye: number[]) => {
    const { vp, inv } = camera(eye);
    return { invViewProjection: inv, viewProjection: vp, height: 4000, width: 400, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" };
  };
  /** A read brick's centre, in base voxels (s0 voxel u is base voxel (u − 7.5) / 16). */
  const centre = (r: { lo: number[]; hi: number[] }) => r.lo.map((lo, k) => ((lo + r.hi[k]) / 2 - 7.5) / 16);

  /** The look and view the renderer draws now (one planner per image). */
  let look = input;
  let view = viewAt([16, 16, -40]);
  /**
   * The planners made: each let go when the next is made (the page has one; a redraw an earlier one still had queued
   * would otherwise plan it again with the next test's view, its reads counted with the next test's).
   */
  const made: InstanceType<typeof Multiscale>[] = [];
  const fresh = () => {
    for (const old of made.splice(0)) old.detach(U);
    const m = new Multiscale();
    made.push(m);
    return m;
  };
  async function planned(options: { surface?: boolean; complete?: boolean; budget?: number; chunks?: number } = {}) {
    reads.length = 0;
    look = input;
    view = viewAt([16, 16, -40]);
    // The store's chunks (64³ unless asked otherwise), as the reader says them (z, y, x).
    const c = options.chunks ?? 64;
    mock.levels = [{ path: "s0", axes: ["z", "y", "x"], chunk: [c, c, c], type: "uint8" }, { path: "b", axes: ["z", "y", "x"], chunk: [32, 32, 32], type: "uint8" }];
    const m = fresh();
    m.surface = options.surface ?? true;
    m.complete = options.complete ?? false;
    if (options.budget !== undefined) m.downloadBudget = options.budget;
    expect(m.attach(U, fine)).toBe(true);
    m.listenRedraw(() => m.plan(U, view, POOL_SLOTS, undefined, look));
    m.plan(U, view, POOL_SLOTS, undefined, look);
    return m;
  }

  it("casts the camera's rays first, then reads only the bricks of the face they meet", async () => {
    const m = await planned();
    expect(reads.length).toBe(0);
    await vi.waitFor(() => expect(m.mapState(U)?.making).toBe(true), { timeout: 2000, interval: 2 });
    expect(m.busy()).toBe(true);
    expect(m.text).toMatch(/rays/);
    await settle(m);
    const state = m.mapState(U)!;
    expect(state.making).toBe(false);
    // (Rays every 4000 / 384 pixels: 39 across, 384 down.)
    expect(state.rays).toBe(39 * 384);
    expect(state.planned!.bricks).toBeGreaterThan(0);
    expect(reads.length).toBeGreaterThan(0);
    // Every brick read is at the front face (z = 5): the sides face away and the back is hidden.
    for (const r of reads) expect(Math.abs(centre(r)[2] - 5)).toBeLessThanOrEqual(2.5);
    // By size on screen alone, the same level is read inside and out.
    const all = await planned({ surface: false });
    await settle(all);
    expect(all.mapState(U)?.making ?? false).toBe(false);
    expect(reads.some((r) => Math.abs(centre(r)[2] - 16) < 4)).toBe(true);
  });

  it("tables the bricks it leaves out as the base's, and the shares count them there", async () => {
    const m = await planned();
    await settle(m);
    const t = m.table([U]);
    expect(Array.from(t.data).includes(MS_NONE)).toBe(true);
    const bytes = (slot: number) => m.slotBytes(slot);
    // On the front face the fine level (200); in the same region, out in the clear, the base; behind, the base.
    expect(tableSample(t, 0, [16, 16, 5], bytes)).toBeCloseTo(200 / 255, 5);
    expect(tableSample(t, 0, [16, 16, 1], bytes)).toBeUndefined();
    expect(tableSample(t, 0, [16, 16, 16], bytes)).toBeUndefined();
    expect(tableSample(t, 0, [16, 16, 26], bytes)).toBeUndefined();
    const shares = m.shares(U, "b")!;
    expect(shares[1].share).toBeGreaterThan(0);
    expect(shares[1].share).toBeLessThan(0.5);
  });

  it("casts again when a cut opens the block, and when the camera moves", async () => {
    const m = await planned();
    await settle(m);
    const first = reads.length;
    // Cut away z < 16 (world): the face is now at z = 16.
    look = { ...input, clips: [0, 0, 1, -16], nclip: 1 };
    m.plan(U, view, POOL_SLOTS, undefined, look);
    expect(m.busy()).toBe(true);
    await settle(m);
    expect(tableSample(m.table([U]), 0, [16, 16, 16], (s) => m.slotBytes(s))).toBeCloseTo(200 / 255, 5);
    expect(reads.length).toBeGreaterThan(first);
    // The camera moved across: cast again.
    view = viewAt([30, 16, -40]);
    m.plan(U, view, POOL_SLOTS, undefined, look);
    expect(m.mapState(U)!.making).toBe(true);
    await settle(m);
  });

  it("reads within the download budget, a chunk at a time", async () => {
    // Chunks of 64³ s0 voxels (4 base voxels, 262 kB): a budget of 8 of them. (A brick's box starts its 1-voxel
    // border before it.)
    const m = await planned({ budget: 8 * 64 ** 3 });
    await settle(m);
    const state = m.mapState(U)!;
    expect(state.planned!.bytes).toBeLessThanOrEqual(8 * 64 ** 3);
    const chunkOf = (r: { lo: number[]; hi: number[] }) => r.lo.map((x) => Math.floor((x + 1) / 64)).join(",");
    const chunks = new Set(reads.map(chunkOf));
    expect(chunks.size).toBeLessThanOrEqual(8);
    // A chunk's bricks are read together: once left, a chunk is not come back to.
    const seen: string[] = [];
    for (const r of reads) {
      const c = chunkOf(r);
      if (seen[seen.length - 1] !== c) {
        expect(seen.includes(c)).toBe(false);
        seen.push(c);
      }
    }
    // A larger budget reads more of the face.
    const more = await planned({ budget: 64 * 64 ** 3 });
    await settle(more);
    expect(more.mapState(U)!.planned!.bricks).toBeGreaterThan(state.planned!.bricks);
  });

  it("goes straight to each region's level in Complete mode", async () => {
    // A level between: the regions step through it unless Complete.
    const three = { ...fine, levels: [fine.levels[0], { path: "s1", size: [128, 128, 128] as [number, number, number], voxelMm: 1 / 4, voxelToRas: affine(1 / 4) }, fine.levels[1]] };
    const run = async (complete: boolean) => {
      reads.length = 0;
      mock.levels = [];
      const m = fresh();
      m.complete = complete;
      m.attach(U, three);
      m.listenRedraw(() => m.plan(U, view, POOL_SLOTS, undefined, input));
      m.plan(U, view, POOL_SLOTS, undefined, input);
      await settle(m);
      return new Set(reads.map((r) => r.level));
    };
    view = viewAt([16, 16, -40]);
    // The reader's level 1 is s1, 0 is s0.
    expect((await run(false)).has(1)).toBe(true);
    expect((await run(true)).has(1)).toBe(false);
  });

  it("makes its pool larger or smaller, keeping its bricks while they fit", async () => {
    const m = await planned();
    await settle(m);
    expect(m.poolSlots).toBe(POOL_SLOTS);
    const share = m.shares(U, "b")![1].share;
    expect(share).toBeGreaterThan(0);
    const before = m.version;
    m.setPoolLayers(3);
    expect(m.poolSlots).toBe(3 * POOL_SLOTS);
    expect(m.poolLayers).toBe(3);
    expect(m.version).toBeGreaterThan(before);
    // Larger: nothing let go, and the renderers make only the layers in use.
    expect(m.shares(U, "b")![1].share).toBe(share);
    expect(m.layersWanted).toBe(1);
    // Smaller, above every slot handed out: kept too.
    m.setPoolLayers(1);
    expect(m.shares(U, "b")![1].share).toBe(share);
    m.setPoolLayers(99);
    expect(m.poolLayers).toBe(MAX_POOL_LAYERS);
  });

  it("sizes its pool from GPU memory in GB, in whole layers", () => {
    expect(POOL_LAYER_BYTES).toBe(60 * 40 * 34 ** 3);
    expect(MAX_POOL_LAYERS).toBe(60);
    expect(poolLayersFor(0)).toBe(1);
    expect(poolLayersFor(0.1e9)).toBe(1);
    expect(poolLayersFor(0.25e9)).toBe(2);
    expect(poolLayersFor(1.5e9)).toBe(15);
    expect(poolLayersFor(5.7e9)).toBe(MAX_POOL_LAYERS);
    expect(poolLayersFor(2 * POOL_LAYER_BYTES)).toBe(2);
    expect(poolLayersFor(1e12)).toBe(MAX_POOL_LAYERS);
  });

  it("lowers its pool, and its reads, when a renderer cannot make it", async () => {
    const m = await planned();
    await settle(m);
    // At one layer there is nothing smaller to try.
    m.poolRefused();
    expect(m.poolLayers).toBe(1);
    m.setPoolLayers(12);
    m.downloadBudget = 12e9;
    // The renderer had none and could not make the 12 layers wanted: half as many.
    let wanted = 12;
    Object.defineProperty(m, "layersWanted", { get: () => Math.min(wanted, m.poolLayers) });
    m.poolRefused();
    expect(m.poolLayers).toBe(6);
    expect(m.downloadBudget).toBe(6e9);
    // Asking for more again stays within what the GPU made.
    m.setPoolLayers(40);
    expect(m.poolLayers).toBe(6);
    // It had 4 and could not grow to 6: 4 from now on.
    m.poolRefused(4);
    expect(m.poolLayers).toBe(4);
    expect(m.downloadBudget).toBe(4e9);
    wanted = 1;
    m.poolRefused(0);
    expect(m.poolLayers).toBe(4);
  });

  it("grows the layers made with what the plans choose", async () => {
    const m = await planned();
    m.setPoolLayers(5);
    await settle(m);
    const bricks = m.mapState(U)!.planned!.bricks;
    expect(m.layersWanted).toBe(Math.ceil(bricks / POOL_SLOTS));
    expect(m.layersWanted).toBeLessThanOrEqual(5);
  });

  it("lets a brick's bytes go once every renderer's pool has it, and reads them again for a new pool", async () => {
    const owner = {};
    const m = fresh();
    m.openPool(owner);
    m.attach(U, level);
    const { vp, inv } = camera([16, 16, -20]);
    const view = { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" };
    m.plan(U, view, POOL_SLOTS);
    await settle(m);
    const w = m.written(0);
    expect(w.slots.length).toBeGreaterThan(0);
    for (const s of w.slots) expect(m.slotBytes(s)).toBeDefined();
    m.taken(owner, w.stamp);
    for (const s of w.slots) expect(m.slotBytes(s)).toBeUndefined();
    // Still drawn: the table points at the slots the pool has.
    expect(m.shares(U, "s2")![2].share).toBeGreaterThan(0);
    // A second pool cannot have them: every brick let go, drawn at the base, and read again.
    const other = {};
    const version = m.version;
    reads.length = 0;
    m.openPool(other);
    expect(m.version).toBeGreaterThan(version);
    expect(m.shares(U, "s2")![0].share).toBe(1);
    m.plan(U, view, POOL_SLOTS);
    await settle(m);
    expect(reads.length).toBeGreaterThan(0);
    expect(m.shares(U, "s2")![2].share).toBeGreaterThan(0);
    m.closePool(other);
    m.closePool(owner);
  });

  it("reuses the slots of earlier views first, so a view's own bricks stay", async () => {
    const m = new Multiscale(48);
    m.attach(U, level);
    const at = (eye: number[], key: string) => {
      const { vp, inv } = camera(eye);
      return { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key };
    };
    m.plan(U, at([16, 16, -20], "a"), 48);
    await settle(m);
    m.plan(U, at([2, 2, -3], "b"), 48);
    await settle(m);
    expect(m.unreached(U)).toBe(0);
    // Every slot the table points at holds a brick of its region's level.
    const t = m.table([U]);
    for (const slot of t.slots) expect(m.slotBytes(slot)).toBeDefined();
  });

  it("reads a brick again after a failed read", async () => {
    reads.length = 0;
    mock.fail = 1;
    const m = fresh();
    m.attach(U, level);
    const { vp, inv } = camera([16, 16, -20]);
    m.plan(U, { invViewProjection: inv, viewProjection: vp, height: 1000, worldFromVox: identity, cropLo: [-1e9, -1e9, -1e9], cropHi: [1e9, 1e9, 1e9], key: "k" }, POOL_SLOTS);
    await vi.waitFor(() => expect(m.text).toMatch(/try again/), { timeout: 2000, interval: 5 });
    await settle(m, 8000);
    const first = JSON.stringify(reads[0]);
    expect(reads.filter((r) => JSON.stringify(r) === first).length).toBe(2);
    expect(mock.fail).toBe(0);
  }, 10000);
});
