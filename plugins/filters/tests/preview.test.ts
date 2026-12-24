/**
 * The previews' arithmetic against SciPy's (scipy.json: SciPy 1.13 on the
 * volume made below, the steps as pipeline.ts's Python has them), where a
 * patch lies, and the voxels read for it.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newStep, type Step } from "../pipeline.js";
import { type Block, crop, filterPatch, marginOf, paint, percentiles, placePatch, rangeOf, splitValue, type Three } from "../preview.js";
import { firstStep, PURPOSES, purposeOf } from "../purposes.js";
import { Region } from "../region.js";

const SCIPY = JSON.parse(readFileSync(new URL("./scipy.json", import.meta.url), "utf8")) as Record<string, number[]>;
const SHAPE: Three = [20, 22, 24];
const at = (z: number, y: number, x: number) => ((z * 37 + y * 101 + x * 53 + z * y * 7 + x * x * 3) % 997) + ((z - 9) ** 2 + (y - 10) ** 2 + (x - 11) ** 2 < 30 ? 1500 : 0);
const VOLUME: Block = { shape: SHAPE, data: Float32Array.from({ length: 20 * 22 * 24 }, (_, i) => at(Math.floor(i / 528), Math.floor(i / 24) % 22, i % 24)) };
const BOX = { lo: [9, 9, 10] as Three, hi: [11, 12, 14] as Three };

describe("a preview's numbers", () => {
  it.each<[string, Step]>([
    ["gaussian", { ...newStep("gaussian"), sigma: 1.2 }],
    ["median", { ...newStep("median"), radius: 2 }],
    ["sharpen", newStep("sharpen")],
    ["flatten", { ...newStep("flatten"), sigma: 2 }],
    ["edges", { ...newStep("edges"), sigma: 1.2 }],
    ["threshold", { ...newStep("threshold"), low: 600, high: 1900 }],
  ])("are SciPy's: %s", (name, step) => {
    const values = filterPatch(VOLUME, BOX, step)!;
    expect(values.length).toBe(SCIPY[name].length);
    const largest = Math.max(...SCIPY[name].map(Math.abs));
    values.forEach((v, i) => expect(Math.abs(v - SCIPY[name][i])).toBeLessThanOrEqual(2e-6 * largest));
    // It read no further than it says: the same from only that much round the box.
    const m = marginOf(step)!;
    const near = { lo: BOX.lo.map((v) => v - m) as Three, hi: BOX.hi.map((v) => v + m) as Three };
    const tight = { data: crop(VOLUME, near), shape: near.hi.map((v, a) => v - near.lo[a]) as Three };
    expect(filterPatch(tight, { lo: [m, m, m], hi: tight.shape.map((n) => n - m) as Three }, step)).toEqual(values);
  });

  it("are left to the engine for steps that depend on more than the voxels round them, or are one's own", () => {
    for (const kind of ["frangi", "python", "dog", "morphology"] as const) {
      expect(marginOf(newStep(kind))).toBeUndefined();
      expect(filterPatch(VOLUME, BOX, newStep(kind))).toBeUndefined();
    }
  });
});

describe("a preview's range", () => {
  it("is the image's own where the step keeps its values, else from what the patch holds", () => {
    const v = Float32Array.from({ length: 101 }, (_, i) => i - 50);
    expect(rangeOf(newStep("gaussian"), v)).toBeUndefined();
    expect(rangeOf(newStep("flatten"), v)).toEqual([-49, 49]);
    expect(rangeOf(newStep("edges"), v.map(Math.abs))).toEqual([0, 50]);
    // Nothing in it: no range of nothing.
    expect(rangeOf(newStep("edges"), new Float32Array(9))).toBeUndefined();
    expect(percentiles(new Float32Array([Number.NaN, 4, 2]), [0, 1])).toEqual([2, 4]);
  });

  it("starts a mask where the values split in two", () => {
    const two = Float32Array.from({ length: 1000 }, (_, i) => (i % 4 === 0 ? 900 + (i % 50) : 100 + (i % 30)));
    const split = splitValue(two);
    expect(split).toBeGreaterThan(300);
    expect(split).toBeLessThan(800);
    expect(splitValue(new Float32Array(10))).toBeNaN();
    expect(firstStep(PURPOSES.find((p) => p.id === "bright")!, split).low).toBe(split);
    expect(firstStep(PURPOSES.find((p) => p.id === "bright")!, Number.NaN).low).toBe(100);
  });
});

describe("a patch's place", () => {
  it("is the plane the section shows, the way up it shows it, within the image", () => {
    // z towards the viewer; x to the left, y up (a radiological axial section).
    const place = placePatch([10, 100, 5], [40, 200, 200], [1, 1, 1], [[0, 0], [0, -2], [-2, 0]], 64);
    expect(place).toEqual({ box: { lo: [10, 68, 0], hi: [11, 132, 64] }, across: 2, down: 1, flipAcross: true, flipDown: true });
    // Coarser along y: fewer voxels for the same length.  A centre outside: the nearest part of the image.
    const flat = placePatch([500, -3, 5], [40, 200, 200], [1, 4, 1], [[1, 0.1], [0, 1], [0.1, 0]], 64);
    expect(flat).toMatchObject({ across: 0, down: 1, flipAcross: false, flipDown: false });
    expect(flat.box).toEqual({ lo: [0, 0, 5], hi: [40, 16, 6] });
  });

  it("is drawn turned as it lies", () => {
    const place = { box: { lo: [0, 0, 0] as Three, hi: [1, 2, 3] as Three }, across: 2, down: 1, flipAcross: true, flipDown: false };
    const { pixels, width, height } = paint(Float32Array.from([0, 1, 2, 3, 4, 5]), place, [0, 5]);
    expect([width, height]).toEqual([3, 2]);
    expect(Array.from({ length: 6 }, (_, i) => pixels[4 * i])).toEqual([102, 51, 0, 255, 204, 153]);
  });
});

describe("the voxels read", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are the box and its margin, the image's edge repeated beyond it", async () => {
    const chunk = [8, 8, 16];
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const key = url.replace("https://app/virtual/ngp/x/", "");
      asked.push(key);
      const json = (v: unknown) => new Response(JSON.stringify(v));
      if (key === "zarr.json") return json({ attributes: { ome: { multiscales: [{ datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [2, 1, 1] }] }] }] } } });
      if (key === "0/zarr.json") return json({ shape: SHAPE, data_type: "uint16", chunk_grid: { configuration: { chunk_shape: chunk } }, dimension_names: ["z", "y", "x"] });
      const [cz, cy, cx] = key.replace("0/c/", "").split("/").map(Number);
      const out = new Uint16Array(8 * 8 * 16);
      for (let i = 0; i < out.length; i++) {
        const [z, y, x] = [cz * 8 + Math.floor(i / 128), cy * 8 + (Math.floor(i / 16) % 8), cx * 16 + (i % 16)];
        if (z < SHAPE[0] && y < SHAPE[1] && x < SHAPE[2]) out[i] = at(z, y, x);
      }
      return new Response(out.buffer);
    });
    const region = await Region.open("https://app/virtual/ngp/x");
    expect(region.opened).toEqual({ axes: ["z", "y", "x"], levels: [{ path: "0", shape: SHAPE, chunk, scale: [2, 1, 1] }] });
    asked.length = 0;
    const block = await region.read(0, { lo: [18, 9, 0], hi: [19, 12, 4] }, 3);
    expect(block.shape).toEqual([7, 9, 10]);
    // Only the pieces the box touches.
    expect(asked.sort()).toEqual(["0/c/1/0/0", "0/c/1/1/0", "0/c/2/0/0", "0/c/2/1/0"]);
    const near = (v: number, n: number) => Math.min(n - 1, Math.max(0, v));
    block.data.forEach((v, i) => expect(v).toBe(at(near(15 + Math.floor(i / 90), 20), 6 + (Math.floor(i / 10) % 9), near((i % 10) - 3, 24))));
  });
});

describe("what a filter is for", () => {
  it("is told from its one step, whatever its settings; several steps are one's own", () => {
    for (const p of PURPOSES) expect(purposeOf([{ ...firstStep(p), sigma: 4 }])).toBe(p);
    expect(purposeOf([newStep("dog")])).toBeUndefined();
    expect(purposeOf([newStep("gaussian"), newStep("threshold")])).toBeUndefined();
  });
});
