/** A label volume used as a mask on an image: which voxels are inside, what is shown outside, the store and the layer. */
import { describe, expect, it, vi } from "vitest";
import { maskedInfo, originalSource, registerMasked } from "../../volume-view/masked.js";
import { LabelVolume } from "../label_volume.js";
import { hiddenValue, MASK_CHUNK, maskChunkOf, MaskGrid } from "../mask_grid.js";
import { maskChunks, MaskedStore, Masks, placedRas } from "../masks.js";
import type { Session } from "../session.js";
import { fakeContext } from "./editor_context.js";

type V3 = [number, number, number];
const S = MASK_CHUNK;
const scale = (s: number, shift = 0) => Float64Array.from([s, 0, 0, shift, 0, s, 0, shift, 0, 0, s, shift, 0, 0, 0, 1]);
const N: V3 = [150, 100, 90];
const ball = (x: number, y: number, z: number) => Math.hypot(x - 70, y - 50, z - 45) < 30;

function gridOf(inside: (x: number, y: number, z: number) => boolean): MaskGrid {
  const g = new MaskGrid(N);
  for (let cz = 0; cz * S < N[2]; ++cz)
    for (let cy = 0; cy * S < N[1]; ++cy)
      for (let cx = 0; cx * S < N[0]; ++cx) {
        const c = new Uint8Array(S ** 3);
        for (let z = 0, i = 0; z < S; ++z) for (let y = 0; y < S; ++y) for (let x = 0; x < S; ++x, ++i) {
          const p = [cx * S + x, cy * S + y, cz * S + z];
          if (p.every((v, k) => v < N[k]) && inside(p[0], p[1], p[2])) c[i] = 3;
        }
        g.set([cx, cy, cz], maskChunkOf(c, 3));
      }
  return g;
}
const at = (c: ReturnType<MaskGrid["coverage"]>, i: number) => (c === "all" ? 1 : c === "none" ? 0 : c[i]);

describe("a mask on an image's grid", () => {
  const g = gridOf(ball);

  it("is the mask itself on its own grid", () => {
    const c = g.coverage(scale(1), [0, 0, 0], N);
    let wrong = 0;
    for (let z = 0, i = 0; z < N[2]; ++z) for (let y = 0; y < N[1]; ++y) for (let x = 0; x < N[0]; ++x, ++i) if (at(c, i) !== Number(ball(x, y, z))) ++wrong;
    expect(wrong).toBe(0);
  });

  it("keeps every coarse voxel that touches it, and none two mask voxels away", () => {
    // Each place's answer once, as far past the mask as is looked: it is asked for again by every voxel near it.
    const margin = 10, [w, h2, d] = N.map((v) => v + 2 * margin);
    const inBall = new Uint8Array(w * h2 * d);
    for (let z = 0, i = 0; z < d; ++z) for (let y = 0; y < h2; ++y) for (let x = 0; x < w; ++x, ++i) inBall[i] = ball(x - margin, y - margin, z - margin) ? 1 : 0;
    const inside = (x: number, y: number, z: number) => inBall[x + margin + w * (y + margin + h2 * (z + margin))] === 1;
    // A level 2 or 3 or 5 times coarser: its voxel covers that many of the mask's.
    for (const f of [2, 3, 5]) {
      const n = N.map((v) => Math.ceil(v / f)) as V3;
      const c = g.coverage(scale(f, (f - 1) / 2), [0, 0, 0], n);
      let cut = 0, far = 0;
      for (let z = 0, i = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x, ++i) {
        let own = false, near = false;
        for (let k = -f; k < 2 * f; ++k) for (let j = -f; j < 2 * f; ++j) for (let h = -f; h < 2 * f; ++h) if (inside(x * f + h, y * f + j, z * f + k)) {
          near = true;
          if (Math.min(h, j, k) >= 0 && Math.max(h, j, k) < f) own = true;
        }
        if (own && !at(c, i)) ++cut;
        if (!near && at(c, i)) ++far;
      }
      expect([f, cut, far]).toEqual([f, 0, 0]);
    }
  });

  it("has a smooth edge on a finer level, and says when a box is all in or all out", () => {
    const fine = scale(1 / 8, -7 / 16);
    expect(g.coverage(fine, [70 * 8, 50 * 8, 45 * 8], [64, 64, 64])).toBe("all");
    expect(g.coverage(fine, [0, 0, 0], [64, 64, 64])).toBe("none");
    // Across the ball's side: within a mask voxel of the true edge.
    const lo: V3 = [96 * 8, 48 * 8, 45 * 8];
    const c = g.coverage(fine, lo, [64, 8, 1]);
    for (let y = 0; y < 8; ++y) for (let x = 0; x < 64; ++x) {
      const r = Math.hypot((lo[0] + x) / 8 - 7 / 16 - 70, (lo[1] + y) / 8 - 7 / 16 - 50);
      if (r < 28.8) expect(at(c, x + 64 * y)).toBe(1);
      if (r > 30.7) expect(at(c, x + 64 * y)).toBe(0);
    }
  });

  it("follows an image turned and flipped against it", () => {
    // The image's x is the mask's −y, its y the mask's x.
    const m = Float64Array.from([0, 1, 0, 0, -1, 0, 0, 99, 0, 0, 1, 0, 0, 0, 0, 1]);
    const c = g.coverage(m, [0, 0, 0], [100, 150, 90]);
    let wrong = 0;
    for (let z = 0, i = 0; z < 90; ++z) for (let y = 0; y < 150; ++y) for (let x = 0; x < 100; ++x, ++i) if (at(c, i) !== Number(ball(y, 99 - x, z))) ++wrong;
    expect(wrong).toBe(0);
  });

  it("changes where a chunk is changed, at every level", () => {
    const h = gridOf(ball);
    const coarse = scale(4, 1.5);
    expect(h.coverage(coarse, [17, 12, 11], [1, 1, 1])).toBe("all");
    for (let cz = 0; cz < 2; ++cz) for (let cy = 0; cy < 2; ++cy) for (let cx = 0; cx < 3; ++cx) h.set([cx, cy, cz], undefined);
    expect(h.empty).toBe(true);
    expect(h.coverage(coarse, [17, 12, 11], [1, 1, 1])).toBe("none");
  });
});

describe("what is shown outside", () => {
  it("is the end of the range on the background's side, within the type", () => {
    expect(hiddenValue([-1000.4, 900], 500, 200, "int16")).toBe(-1001);
    expect(hiddenValue([100.4, 70000], 200, 500, "uint16")).toBe(65535);
    expect(hiddenValue([-0.5, 1.5], 1, 0, "float32")).toBe(-0.5);
  });

  it("is black round bright tissue, though the image's lowest value is far above 0", () => {
    expect(hiddenValue([23900, 32500], 24000, 23950, "uint16")).toBe(0);
  });
});

describe("the masked store", () => {
  const info = { of: "n5:https://x/y/", range: [10, 900] as [number, number] };
  const chunk = vi.fn(async (level: number) => (level === 0 ? new Uint8Array([1, 2]) : undefined));
  const store = new MaskedStore([{ size: [100, 80, 60], voxelToRas: scale(0.1) }, { size: [50, 40, 30], voxelToRas: scale(0.2, 0.05) }], "uint16", "Spleen", 10, info, undefined, chunk);
  const json = async (k: string) => JSON.parse(new TextDecoder().decode(await store.get(k)));

  it("is an OME-Zarr on the image's grid, all hidden where no chunk is, whatever its version", async () => {
    expect(await json("v7/1/zarr.json")).toMatchObject({ shape: [30, 40, 50], data_type: "uint16", fill_value: 10 });
    expect(maskedInfo((await json("zarr.json")).attributes)).toEqual(info);
    expect(await store.get("v2/0/c/2/1/0")).toEqual(new Uint8Array([1, 2]));
    expect(chunk).toHaveBeenLastCalledWith(0, [0, 1, 2]);
    expect(await store.get("1/c/0/0/0")).toBeUndefined();
    expect(await store.get("nothing")).toBeUndefined();
  });
});

describe("masking a layer", () => {
  const volume = () => {
    const v = new LabelVolume([64, 64, 64], "uint8", scale(1), "Organ mask");
    v.chunk(0, true)!.fill(1, 0, 1000);
    return v;
  };

  /** A context with an image and a label volume, both loaded, and a worker that answers as the masked image's does. */
  function scene(source: unknown = "zarr://https://a/b.zarr/") {
    const f = fakeContext();
    const sent: any[] = [];
    f.layers.push({ name: "Spleen", type: "image", visible: true, sources: ["zarr://https://a/b.zarr/"], ready: true }, { name: "Organ mask", type: "segmentation", visible: true, sources: ["zarr3://http://local/L1.ngplabels/"], ready: true });
    f.ng.layers.push({ name: "Spleen", type: "image", source, shader: "mine" } as never, { name: "Organ mask", type: "segmentation", source: "zarr3://http://local/L1.ngplabels/" } as never);
    // Neuroglancer's own: column-major, z y x in mm.
    const eye = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const side = { names: ["x", "y", "z"], scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] };
    (f.ctx.viewer as any).layerTransform = () => ({ rank: 3, input: side, output: side, matrix: eye, defaultMatrix: eye });
    (f.ng as any).dimensions = { x: [1e-3, "m"], y: [1e-3, "m"], z: [1e-3, "m"] };
    const placed = { dims: [0, 1, 2], voxelToGlobal: scale(1), globalToVoxel: scale(1), voxelToMm: scale(1) };
    const session = { id: "L1", layer: "Organ mask", volume: volume(), placement: () => placed } as unknown as Session;
    const worker = () => {
      const w: any = { terminate: vi.fn(), postMessage: (m: any) => {
        sent.push(m);
        const reply = m.type === "open" ? { levels: [{ size: [64, 64, 64], voxelToRas: scale(1), type: "uint16" }], range: [5, 500] } : m.type === "side" ? { hidden: 5 } : {};
        queueMicrotask(() => w.onmessage({ data: { id: m.id, ...reply } }));
      } };
      return w as Worker;
    };
    let n = 0;
    const close = vi.fn();
    const masks = new Masks(f.ctx, () => [session], () => {}, () => ({ url: `http://app/virtual/page/p-${++n}/`, close }), worker);
    const spec = () => f.ng.layers[0] as { source: any; shader: string; visible?: boolean };
    return { ...f, masks, session, sent, spec, close };
  }

  it("points the layer at the masked store, keeps its look, hides the labels, and puts its source back", async () => {
    const s = scene();
    await s.masks.apply("Spleen", s.session, 1);
    expect(s.spec()).toMatchObject({ source: "zarr3://http://app/virtual/page/p-1/v1/", shader: "mine" });
    expect((s.ng.layers[1] as any).visible).toBe(false);
    expect(s.masks.list()).toEqual([{ layer: "Spleen", labels: "Organ mask", value: 1 }]);
    expect(originalSource("http://app/virtual/page/p-1/v1")).toBe("zarr://https://a/b.zarr/");
    s.masks.remove("Spleen");
    expect(s.spec().source).toBe("zarr://https://a/b.zarr/");
    expect(s.masks.list()).toEqual([]);
    s.masks.dispose();
    expect(s.close).toHaveBeenCalled();
    expect(originalSource("http://app/virtual/page/p-1/v1")).toBeUndefined();
  });

  it("keeps a source's settings but not its transform, which is in the store", async () => {
    const own = { url: "zarr://https://a/b.zarr/", transform: { matrix: [] }, subsources: { bounds: false }, enableDefaultSubsources: false };
    const s = scene(own);
    await s.masks.apply("Spleen", s.session, 1);
    expect(s.spec().source).toEqual({ url: "zarr3://http://app/virtual/page/p-1/v1/", subsources: { bounds: false }, enableDefaultSubsources: false });
    s.masks.remove("Spleen");
    expect(s.spec().source).toEqual(own);
    s.masks.dispose();
  });

  it("refuses an empty segment and leaves the layer as it was", async () => {
    const s = scene();
    await expect(s.masks.apply("Spleen", s.session, 2)).rejects.toThrow(/nothing painted/);
    expect(s.spec().source).toBe("zarr://https://a/b.zarr/");
    expect(s.masks.list()).toEqual([]);
    expect(s.masks.status).toBeUndefined();
  });

  it("follows an edit with only the chunks changed, at a new address", async () => {
    vi.useFakeTimers();
    try {
      const s = scene();
      const applied = s.masks.apply("Spleen", s.session, 1);
      await vi.runAllTimersAsync();
      await applied;
      s.sent.length = 0;
      s.masks.edited(s.session, [0]);
      s.masks.edited(s.session, [0]);
      await vi.runAllTimersAsync();
      expect(s.sent.filter((m) => m.type === "mask")).toHaveLength(1);
      expect(s.spec().source).toBe("zarr3://http://app/virtual/page/p-1/v2/");
      s.masks.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("after a reload shows the image whole at once, then masks it again; whole for good when the labels are gone", async () => {
    const s = scene("zarr3://http://app/virtual/page/old/v3/");
    const saved = { masks: { "http://app/virtual/page/old/": { source: "zarr://https://a/b.zarr/", labels: "L1", value: 1 } } };
    s.ctx.state.set(saved);
    let ready!: () => void;
    const back = s.masks.restore(new Promise<void>((r) => (ready = r)));
    expect(s.spec().source).toBe("zarr://https://a/b.zarr/");
    ready();
    await back;
    expect(s.spec().source).toBe("zarr3://http://app/virtual/page/p-1/v1/");
    expect(Object.keys((s.ctx.state.get() as any).masks)).toEqual(["http://app/virtual/page/p-1/"]);
    s.masks.dispose();

    const t = scene("zarr3://http://app/virtual/page/old/v3/");
    t.ctx.state.set({ masks: { "http://app/virtual/page/old/": { source: "zarr://https://a/b.zarr/", labels: "gone", value: 1 } } });
    await t.masks.restore(Promise.resolve());
    expect(t.spec().source).toBe("zarr://https://a/b.zarr/");
    expect(t.log.info).toHaveBeenCalledWith(expect.stringMatching(/shown whole/));
  });

  it("sends the label volume's chunks as the mask's", async () => {
    const v = volume();
    const out: any[] = [];
    for await (const b of maskChunks({ volume: v }, 1)) out.push(...b);
    expect(out).toHaveLength(1);
    expect(out[0][0]).toEqual([0, 0, 0]);
    expect(out[0][1].reduce((a: number, b: number) => a + b, 0)).toBe(1000);
  });

  it("places an image by its layer's axes, z y x or x y z", () => {
    const m = Float64Array.from([0, 0, 3, 30, 0, 2, 0, 20, 1, 0, 0, 10, 0, 0, 0, 1]);
    expect(Array.from(placedRas(["z", "y", "x"], { voxelToMm: m } as never)!)).toEqual([1, 0, 0, 10, 0, 2, 0, 20, 0, 0, 3, 30, 0, 0, 0, 1]);
  });

  it("knows the image under a mask only while it is served, and not as its own place when moved", () => {
    const off = registerMasked("http://app/m/", "n5://https://x", true);
    expect(originalSource("zarr3://http://app/m/v1/")).toBe("n5://https://x");
    expect(originalSource("zarr3://http://app/m/v1/", true)).toBeUndefined();
    off();
    expect(originalSource("zarr3://http://app/m/v1/")).toBeUndefined();
  });
});
