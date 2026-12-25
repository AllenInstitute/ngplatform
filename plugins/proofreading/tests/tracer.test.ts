/** The tracer (../tracer.ts) with the image and the worker in the test: levels, places in nm, corrections. */
import { describe, expect, it, vi } from "vitest";
import type { Vec3 } from "../trace.js";
import { findWay, findWidths } from "../trace_worker.js";

/** Voxels of 2 x 2 x 4 um; a branch of radius 4 um that bends, and a much brighter one that comes near it. */
const SIZE: Vec3 = [400, 120, 50];
const STEP: Vec3 = [2, 2, 4];
const branch = (x: number): Vec3 => [x, 120 + 60 * Math.sin(x / 90), 100];
const other = (x: number): Vec3 => [x, 120 + 60 * Math.sin(x / 90) + 13 + 30 * (1 - Math.cos(x / 60)), 100];
function level(k: number) {
  const f = 2 ** k;
  const size = SIZE.map((s) => Math.floor(s / f)) as Vec3;
  const data = new Float32Array(size[0] * size[1] * size[2]);
  let seed = 7;
  for (let z = 0, i = 0; z < size[2]; ++z)
    for (let y = 0; y < size[1]; ++y)
      for (let x = 0; x < size[0]; ++x, ++i) {
        const p = [x, y, z].map((v, a) => (f * v + (f - 1) / 2) * STEP[a]);
        const near = (c: Vec3, slope: number) => Math.hypot((p[1] - c[1]) / Math.hypot(1, slope), p[2] - c[2]);
        const own = Math.min(1, Math.max(0, 4.5 - near(branch(p[0]), (60 / 90) * Math.cos(p[0] / 90))));
        const beside = Math.min(1, Math.max(0, 4.5 - near(other(p[0]), (60 / 90) * Math.cos(p[0] / 90) + 0.5 * Math.sin(p[0] / 60))));
        seed = (seed * 16807) % 2147483647;
        data[i] = 50 + Math.max(60 * own, 130 * beside) + (12 / f) * (seed / 2147483647 - 0.5);
      }
  return { data, size };
}
const levels = [0, 1, 2].map(level);
const reads: number[] = [];

vi.mock("../../annotations/voxels.js", () => ({
  layerStore: (_: unknown, name: string) => name,
  readableImages: () => ["image"],
  Voxels: class {
    levels = async () => levels.map((l, k) => ({ size: l.size, k }));
    block = async (_store: string, k: number, lo: number[], size: number[]) => {
      reads.push(k);
      const { data, size: whole } = levels[k];
      const out = new Float32Array(size[0] * size[1] * size[2]);
      for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x) out[i++] = data[((lo[2] + z) * whole[1] + lo[1] + y) * whole[0] + lo[0] + x];
      return out;
    };
    dispose() {}
  },
}));
vi.mock("../../annotations/scene.js", () => ({
  // Global coordinates are um.
  imagePlacement: (_: unknown, __: string, { k }: { k: number }) => {
    const f = 2 ** k;
    const at = -(f - 1) / 2 / f;
    return { dims: [0, 1, 2], globalToVoxel: [1 / (2 * f), 0, 0, at, 0, 1 / (2 * f), 0, at, 0, 0, 1 / (4 * f), at] };
  },
}));
vi.mock("@ngplatform/sdk/worker_rpc", () => ({
  WorkerRpc: class {
    request = async (ask: { type: string }) => (ask.type === "way" ? findWay(ask as never) : findWidths(ask as never));
    dispose() {}
  },
}));

const { Tracer } = await import("../tracer.js");
const nm = (p: Vec3) => p.map((v) => 1000 * v) as Vec3;
const space = { toGlobal: (p: ArrayLike<number>) => Array.from(p, (v) => v / 1000), toNm: nm };
const tracer = new Tracer({} as never, () => space as never, () => [0, 0, 0]);
/** How far a place is from the branch's middle, um. */
const off = (p: Vec3) => {
  let least = Infinity;
  for (let x = 0; x < 800; x += 0.5) least = Math.min(least, Math.hypot(...branch(x).map((v, k) => v - p[k] / 1000)));
  return least;
};
const signal = new AbortController().signal;

describe("the tracer", () => {
  it("keeps to its own branch where a brighter one touches it, with nodes in its middle and its radius", async () => {
    const got = await tracer.trace([nm(branch(20)), nm(branch(740))], {}, signal);
    expect(Math.max(...got.nodes.map((n) => off(n.xyz)))).toBeLessThan(3);
    const radii = got.nodes.map((n) => (n.radius ?? 0) / 1000).sort((a, b) => a - b);
    expect(Math.abs(radii[radii.length >> 1] - 4)).toBeLessThan(1);
    expect(got.faint).toBe(false);
    expect(got.length / 1000).toBeGreaterThan(740);
    expect(got.length / 1000).toBeLessThan(860);
  });

  it("passes a place on the way without going there and back", async () => {
    const aside = branch(400);
    aside[1] += 4;
    const got = await tracer.trace([nm(branch(20)), nm(aside), nm(branch(740))], {}, signal);
    let back = 0;
    const at = [nm(branch(20)), ...got.nodes.map((n) => n.xyz)];
    for (let i = 2; i < at.length; ++i) if (at[i][0] < at[i - 1][0]) ++back;
    expect(back).toBe(0);
    expect(Math.max(...got.nodes.map((n) => off(n.xyz)))).toBeLessThan(3);
  });

  it("says where a place is not in the image", async () => {
    await expect(tracer.trace([nm(branch(20)), [-1e6, 0, 0]], {}, signal)).rejects.toThrow("outside the image");
  });
});
