/**
 * Aligning by brightness, on volumes made here: a lopsided head of a few
 * tissues, moved by a known placement, with another contrast.  Errors are
 * in mm against that placement; what cannot be aligned must say so.
 */
import { describe, expect, it } from "vitest";
import { type AlignVolume, align, apart, atMost, change, pickLevel } from "../align.js";
import { apply4, identity4, invert4, type Mat4, multiply4, type Vec3 } from "../fit.js";

type Blob = { centre: Vec3; radii: Vec3; tissue: number };

/** Lumps of tissue all over the head, larger and smaller: alike from no two sides, so there is one right placement. */
const LUMPS: Blob[] = [
  { centre: [18, 24, 10], radii: [16, 20, 13], tissue: 3 },
  { centre: [-18, -12, 16], radii: [14, 18, 12], tissue: 2 },
  { centre: [4, -36, -14], radii: [20, 12, 14], tissue: 3 },
  { centre: [-20, 26, -12], radii: [10, 14, 18], tissue: 2 },
  { centre: [24, -8, -16], radii: [10, 22, 10], tissue: 2 },
  { centre: [-6, 8, -4], radii: [12, 9, 9], tissue: 3 },
  { centre: [0, 0, 0], radii: [40, 56, 38], tissue: 1 },
  // A lump outside the rest, as a nose is.
  { centre: [8, 50, -24], radii: [16, 18, 20], tissue: 1 },
];
/** The same from many sides. */
const BALL: Blob[] = [{ centre: [0, 0, 0], radii: [40, 40, 40], tissue: 1 }];

/** The tissue's value at a place (mm). */
function head(p: Vec3, values: number[], lumps: Blob[]): number {
  const lump = lumps.find((l) => l.centre.reduce((sum, c, k) => sum + ((p[k] - c) / l.radii[k]) ** 2, 0) < 1);
  return values[lump?.tissue ?? 0];
}

/** The head seen through a grid of `n` voxels of `voxel` mm a side about the origin, its file putting it at `inverse(truth)` of its place. */
function volume(values: number[], truth: Mat4 = identity4(), lumps = LUMPS, n: Vec3 = [42, 58, 42], voxel = 2.6): AlignVolume {
  const placed = Float64Array.from([voxel, 0, 0, (-voxel * (n[0] - 1)) / 2, 0, voxel, 0, (-voxel * (n[1] - 1)) / 2, 0, 0, voxel, (-voxel * (n[2] - 1)) / 2, 0, 0, 0, 1]);
  const data = new Float32Array(n[0] * n[1] * n[2]);
  const at = multiply4(truth, placed);
  let i = 0;
  for (let z = 0; z < n[2]; ++z) for (let y = 0; y < n[1]; ++y) for (let x = 0; x < n[0]; ++x) data[i++] = head(apply4(at, [x, y, z]), values, lumps) + 0.4 * Math.sin(12.9898 * i);
  return { data, size: n, placed };
}

/** A turn about z then x (degrees), a scale and a shift (mm). */
function placement(z: number, x: number, scale: number, shift: Vec3): Mat4 {
  const [a, b] = [(z * Math.PI) / 180, (x * Math.PI) / 180];
  const turnZ = Float64Array.from([Math.cos(a), -Math.sin(a), 0, 0, Math.sin(a), Math.cos(a), 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const turnX = Float64Array.from([1, 0, 0, 0, 0, Math.cos(b), -Math.sin(b), 0, 0, Math.sin(b), Math.cos(b), 0, 0, 0, 0, 1]);
  const m = multiply4(turnZ, turnX).map((v, i) => (i % 4 < 3 && i < 12 ? v * scale : v));
  [3, 7, 11].forEach((i, k) => (m[i] = shift[k]));
  return m;
}

const T1 = [0, 40, 70, 100];
/** Another contrast: neither the same order nor a line through the first. */
const OTHER = [5, 90, 30, 60];
const POINTS: Vec3[] = [-30, 0, 30].flatMap((x) => [-40, 0, 40].flatMap((y) => [-28, 0, 28].map((z): Vec3 => [x, y, z])));

describe("aligning by brightness", () => {
  it("finds a moved, turned and shrunk image of another contrast, to a fraction of a voxel", async () => {
    const truth = placement(14, -9, 1.14, [9, -6, 5]);
    const progress: number[] = [];
    const r = await align(volume(T1), volume(OTHER, truth), { model: "similarity", progress: (f) => progress.push(f) });
    expect(r.failure).toBeUndefined();
    expect(apart(r.move, truth, POINTS)).toBeLessThan(0.7);
    expect(r.after).toBeGreaterThan(r.before);
    expect(r.scale).toBeCloseTo(1.14, 1);
    // Its size had changed: that is applied first, and the place without is given too, farther from the truth.
    expect(r.resized).toBe(true);
    expect(r.other).toMatchObject({ resized: false });
    expect(r.other!.scale).toBeCloseTo(1, 6);
    expect(apart(r.other!.move, truth, POINTS)).toBeGreaterThan(1.5);
    expect(r.within!.applied).toBeGreaterThan(r.within!.other);
    expect(progress.at(-1)).toBe(1);
    expect(progress.every((v, i) => i === 0 || v >= progress[i - 1])).toBe(true);
  }, 60_000);

  it("does not stretch an image that shows less of the head to the whole head's outline", async () => {
    const truth = placement(14, -9, 1, [9, -6, 5]);
    // The outer tissue is as dark as what is round the head: only what lies inside shows.
    const r = await align(volume(T1), volume([5, 5, 30, 60], truth), { model: "similarity", near: true });
    expect(r.ok).toBe(true);
    expect(apart(r.move, truth, POINTS)).toBeLessThan(1);
    if (r.other) expect(r.resized).toBe(false);
  }, 60_000);

  it("finds an image that lies the wrong way round", async () => {
    const truth = placement(170, 20, 1, [-12, 8, 0]);
    const r = await align(volume(T1), volume(OTHER, truth), { model: "rigid" });
    expect(r.ok).toBe(true);
    expect(apart(r.move, truth, POINTS)).toBeLessThan(0.7);
    expect(r.scale).toBeCloseTo(1, 6);
  }, 60_000);

  it("refuses images that have nothing to do with one another, and blank ones", async () => {
    const fixed = volume(T1);
    let seed = 1;
    const noise = { ...fixed, data: Float32Array.from(fixed.data, () => (seed = (seed * 16807) % 2147483647) / 2147483647) };
    const r = await align(fixed, noise, { model: "rigid" });
    expect(r.ok).toBe(false);
    expect(r.failure).toBeDefined();
    const blank = await align(fixed, { ...fixed, data: new Float32Array(fixed.data.length) }, { model: "rigid" });
    expect(blank).toMatchObject({ ok: false, failure: "blank" });
  }, 60_000);

  it("refuses a ball turned any way: many placements match it alike", async () => {
    const r = await align(volume(T1, identity4(), BALL), volume(OTHER, placement(60, 40, 1, [8, 0, 0]), BALL), { model: "rigid" });
    expect(r.ok).toBe(false);
  }, 60_000);

  it("stops when its pause throws, as a cancel does", async () => {
    let pauses = 0;
    const stopped = align(volume(T1), volume(OTHER), {
      model: "rigid",
      pause: async () => {
        if (++pauses === 3) throw new DOMException("Stopped", "AbortError");
      },
    });
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
  }, 60_000);

  it("tells what a move does", () => {
    const m = placement(12, 0, 1.05, [3, 4, 0]);
    const c = change(m, [0, 0, 0]);
    expect(c.shifted).toBeCloseTo(5, 6);
    expect(c.turned).toBeCloseTo(12, 6);
    expect(c.scale).toBeCloseTo(1.05, 6);
    expect(apart(m, m, POINTS)).toBe(0);
    expect(multiply4(m, invert4(m))[0]).toBeCloseTo(1, 9);
  });

  it("reads the finest level small enough, and averages down an image that has none", () => {
    const levels = [{ size: [400, 400, 400] }, { size: [200, 200, 200] }, { size: [100, 100, 100] }];
    expect(pickLevel(levels, 2 ** 24)).toBe(1);
    expect(pickLevel(levels.slice(0, 1), 2 ** 24)).toBe(0);
    const v = atMost({ data: Float32Array.from([1, 3, 5, 7, 1, 3, 5, 7]), size: [4, 2, 1], placed: identity4() }, 2);
    expect(v.size).toEqual([2, 1, 1]);
    expect(Array.from(v.data)).toEqual([2, 6]);
    // The middle of the first voxel of the smaller image is between the first two of the larger, each way.
    expect(apply4(v.placed, [0, 0, 0]).slice(0, 2)).toEqual([0.5, 0.5]);
  });
});
