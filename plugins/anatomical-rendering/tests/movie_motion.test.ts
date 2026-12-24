import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { framesFor, momentsFor } from "../movie_camera.js";
import { type CropBox, Crops, Cuts } from "../movie_motion.js";

interface Case {
  name: string;
  easing: "smooth" | "linear";
  fps: number;
  aspect: number;
  corners: number[][];
  keyframes: { time: number; view: { inv_view_projection: number[]; orbit_center: number[]; clips?: number[][]; clip_ids?: string[]; boxes?: CropBox[] } }[];
  frames: { inv_view_projection: number[]; clips?: number[][]; boxes?: CropBox[] }[];
}
const cases = JSON.parse(readFileSync(resolve(__dirname, "../../../runner/tests/movie_motion.json"), "utf8")) as Case[];
const flat = (boxes: readonly CropBox[]) => boxes.flatMap((b) => [...b.lo, ...b.hi, Number(b.keep)]);
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps: number) => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; ++i) expect(Math.abs(a[i] - b[i])).toBeLessThan(eps * Math.max(1, Math.abs(b[i])));
};

describe("a movie here moves as the render computer's", () => {
  it.each(cases)("$name", (c) => {
    const kf = c.keyframes, times = kf.map((k) => k.time);
    const views = framesFor(kf.map((k) => ({ time: k.time, inv: k.view.inv_view_projection, center: k.view.orbit_center })), c.fps, c.easing, c.aspect);
    expect(views.length).toBe(c.frames.length);
    // (The matrices here are of 32-bit numbers.)
    views.forEach((v, i) => near(v.invViewProjection, c.frames[i].inv_view_projection, 2e-3));
    const cuts = new Cuts(times, kf.map((k) => k.view.clips ?? []), kf.map((k) => k.view.clip_ids), c.corners);
    const crops = new Crops(times, kf.map((k) => k.view.boxes ?? []));
    momentsFor(times, c.fps, c.easing).forEach((m, i) => {
      near(cuts.at(m.stretch, m.u).flat(), (c.frames[i].clips ?? []).flat(), 1e-6);
      near(flat(crops.at(m.stretch, m.u)), flat(c.frames[i].boxes ?? []), 1e-6);
    });
  });
});
