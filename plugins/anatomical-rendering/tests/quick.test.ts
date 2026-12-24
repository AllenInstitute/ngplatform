/** The panel's small pictures: a small copy made of a level, and what a picture of it shows. */
import { describe, expect, it } from "vitest";
import { softwareRenderer } from "../live.js";
import { type Level8, PRESETS, levelResolved, levelTable, tissuePercentiles } from "../local/local.js";
import { frameBox, quickPicture, type QuickSpec, sweep, tissueBox } from "../quick/picture.js";
import { shrink } from "../quick/pictures.js";
import { duration, QUALITIES, qualityOf, sizeOf, stillSamples, timeLeft } from "../shot.js";

const N = 32;
/** A ball of tissue (radius 10 of 32 voxels), its half at x > 16 brighter; around it nothing. */
function ball(): Level8 {
  const data = new Uint8Array(N ** 3);
  for (let z = 0, i = 0; z < N; ++z) for (let y = 0; y < N; ++y) for (let x = 0; x < N; ++x, ++i) if (Math.hypot(x - 16, y - 16, z - 16) < 10) data[i] = x > 16 ? 200 : 120;
  return { data, size: [N, N, N], voxelToRas: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], range: [0, 255], pct: tissuePercentiles(data), window: undefined, quantiles: undefined, medium: undefined, path: "0" } as unknown as Level8;
}

/** A look by hand: the same grey for all tissue, opaque. */
const GREY = Float32Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? (i >> 2 > 60 ? 1 : 0) : 0.6));

/** Seen along +z (the camera looks from -z), x to the right, y down the picture. */
function spec(level: Level8, look: string, more: Partial<QuickSpec> = {}): QuickSpec {
  const preset = levelResolved((PRESETS.find((p) => p.name === look) ?? PRESETS[0]) as never, level);
  const box = tissueBox({ data: level.data, size: level.size }, 60);
  const right = [1, 0, 0] as [number, number, number], up = [0, -1, 0] as [number, number, number], back = [0, 0, -1] as [number, number, number];
  return {
    width: 40, height: 30, worldFromVox: level.voxelToRas, right, up, back,
    ...frameBox(box, level.voxelToRas, right, up, 4 / 3),
    table: look === "grey" ? GREY : levelTable(preset, level), density: 20, shadeMix: 0.8, gradScale: 40, roughness: 0.45, specular: 0.15, phaseG: 0, albedo: 0.9, exposure: 1,
    lightDir: [-0.7, -0.5, -0.5], lightRgb: [3, 3, 3], envTop: [0.5, 0.5, 0.5], envHorizon: [0.4, 0.4, 0.4], envBottom: [0.2, 0.2, 0.2], envScale: 1, clips: [], boxes: [], ...more,
  };
}
const at = (p: Uint8ClampedArray, x: number, y: number) => [...p.slice(4 * (y * 40 + x), 4 * (y * 40 + x) + 4)];
const covered = (p: Uint8ClampedArray) => p.filter((_, i) => i % 4 === 3 && p[i] > 128).length;

describe("small pictures of a look", () => {
  const level = ball(), volume = { data: level.data, size: level.size };

  it("show the tissue in the middle, clear around it, brighter on the light's side", () => {
    const p = quickPicture(volume, spec(level, "grey"));
    expect(at(p, 20, 15)[3]).toBeGreaterThan(200);
    expect(at(p, 0, 0)[3]).toBe(0);
    const sum = (x: number, y: number) => at(p, x, y).slice(0, 3).reduce((a, b) => a + b, 0);
    expect(sum(14, 10)).toBeGreaterThan(1.2 * sum(26, 21));
  });

  it("differ from look to look, and are the same drawn again", () => {
    const [a, b, c] = ["Translucent tissue", "Histology (BigBrain)", "Translucent tissue"].map((l) => quickPicture(volume, spec(level, l)));
    expect(at(a, 20, 15)).not.toEqual(at(b, 20, 15));
    expect(c).toEqual(a);
  });

  it("are smooth over a smooth surface coloured by value, not speckled", () => {
    // Its value rises over 3 voxels from the outside in, and its colour with it.
    const soft = new Uint8Array(N ** 3);
    for (let z = 0, i = 0; z < N; ++z) for (let y = 0; y < N; ++y) for (let x = 0; x < N; ++x, ++i) soft[i] = 200 * Math.min(1, Math.max(0, (12 - Math.hypot(x - 16, y - 16, z - 16)) / 3));
    const table = Float32Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? ((i >> 2) > 20 ? 1 : 0) : (i >> 2) / 255));
    const p = quickPicture({ data: soft, size: level.size }, spec(level, "grey", { table, shadeMix: 0 }));
    let sum = 0, apart = 0;
    for (let y = 11; y < 19; ++y)
      for (let x = 16; x < 24; ++x) {
        sum += at(p, x, y)[0];
        apart += Math.abs(at(p, x, y)[0] - at(p, x + 1, y)[0]);
      }
    expect(sum).toBeGreaterThan(0);
    expect(apart / sum).toBeLessThan(0.08);
  });

  it("leave out what is cut away: the half on a plane's far side, all outside a box", () => {
    const whole = covered(quickPicture(volume, spec(level, "grey")));
    const half = quickPicture(volume, spec(level, "grey", { clips: [[-1, 0, 0, 16]] }));
    expect(covered(half) / whole).toBeGreaterThan(0.4);
    expect(covered(half) / whole).toBeLessThan(0.6);
    expect(at(half, 28, 15)[3]).toBe(0);
    expect(covered(quickPicture(volume, spec(level, "grey", { boxes: [{ keep: true, lo: [0, 0, 0], hi: [3, 3, 3] }] })))).toBe(0);
  });

  it("frame the tissue, not the image", () => {
    const b = tissueBox(volume, 60);
    expect([...b.lo, ...b.hi].every((v) => v >= 4 && v <= 28)).toBe(true);
  });

  it("dim the light by what it passes, and only behind it", () => {
    // One full layer (x = 4) of a 8 x 4 x 4 grid, lit along +x: from the far side everything reaches down to it.
    const sigma = new Float32Array(8 * 4 * 4);
    for (let i = 4; i < sigma.length; i += 8) sigma[i] = Math.log(2);
    const T = sweep(sigma, [8, 4, 4], [1, 1e-6, 1e-6], 1);
    expect([7, 5, 4].map((x) => T[x])).toEqual([1, 1, 1]);
    expect(T[3]).toBeCloseTo(0.5);
    expect(T[0]).toBeCloseTo(0.5);
  });
});

describe("a small copy", () => {
  it("averages a level down to within what is asked, where it was, and keeps its values' placing", () => {
    const level = ball(), small = shrink(level, 5000);
    expect(small.size).toEqual([16, 16, 16]);
    expect(small.voxelToRas).toEqual([2, 0, 0, 0.5, 0, 2, 0, 0.5, 0, 0, 2, 0.5, 0, 0, 0, 1]);
    const mean = (d: Uint8Array) => d.reduce((a, b) => a + b, 0) / d.length;
    expect(mean(small.data)).toBeCloseTo(mean(level.data), 0);
    expect(small.pct).toBe(level.pct);
    expect(shrink(level, 1e6)).toBe(level);
  });
  it("keeps an axis that is thin already", () => {
    const level = { ...ball(), size: [64, 512, 1] as [number, number, number] };
    expect(shrink(level, 3000).size[2]).toBe(1);
  });
});

describe("taking a picture", () => {
  it("names the sizes and qualities; a picture has twice a movie frame's samples, to the most asked for", () => {
    expect([sizeOf(1280, 720), sizeOf(1280, 722)]).toEqual(["screen", ""]);
    expect(QUALITIES.map((q) => [qualityOf(q.samples), stillSamples(q.samples)])).toEqual([["quick", 32], ["good", 256], ["fine", 1024]]);
    expect(qualityOf(77)).toBe("");
  });
  it("says how long is left once it can, from what is done", () => {
    expect(timeLeft(0.01, 30)).toBe("");
    expect(timeLeft(0.5, 1)).toBe("");
    expect(timeLeft(0.25, 20)).toBe("about 60 s left");
    expect(timeLeft(0.1, 60)).toBe("about 9 min left");
    expect([duration(0.2), duration(89), duration(7200)]).toEqual(["1 s", "89 s", "2.0 h"]);
  });
  it("knows a WebGL that has no graphics card behind it", () => {
    expect(["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", "llvmpipe (LLVM 15.0.7, 256 bits)", "Microsoft Basic Render Driver"].every(softwareRenderer)).toBe(true);
    expect(["ANGLE (NVIDIA, NVIDIA RTX 6000 Ada, OpenGL 4.5)", "Apple M3", "Mesa Intel(R) UHD Graphics 770"].some(softwareRenderer)).toBe(false);
  });
});
