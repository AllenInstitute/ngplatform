import { describe, expect, it } from "vitest";
import { examplesIn, gathered, mirrored, padded, readTaught, taughtFile } from "../classifier.js";
import { featureNames } from "../features.js";
import { chances, grow, randomFrom } from "../forest.js";
import type { Vec3 } from "../kernels.js";

const at = (x: number, y: number, z: number) => x + 64 * (y + 64 * z);

describe("paint a few, classify the rest", () => {
  it("mirrors an image at its edges, however narrow", () => {
    expect([-3, -1, 0, 4, 5, 7].map((i) => mirrored(i, 5))).toEqual([3, 1, 0, 4, 3, 1]);
    expect([-4, -1, 3, 9].map((i) => mirrored(i, 2))).toEqual([0, 1, 1, 1]);
    expect(mirrored(-7, 1)).toBe(0);
  });

  it("reads a box with its margins, asking only for what is in the volume", async () => {
    const volume = [6, 5, 1];
    const value = (x: number, y: number) => 10 * y + x;
    const asked: Vec3[][] = [];
    const got = await padded(volume, [4, 0, 0], [2, 2, 1], [3, 1, 0], async (lo, hi) => {
      asked.push([lo, hi]);
      const size = hi.map((v, k) => v - lo[k]) as Vec3;
      const data = new Float32Array(size[0] * size[1]);
      for (let y = 0, i = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x) data[i++] = value(lo[0] + x, lo[1] + y);
      return { data, size };
    });
    expect(asked).toEqual([[[1, 0, 0], [6, 3, 1]]]);
    expect(got!.size).toEqual([8, 4, 1]);
    expect([...got!.block.subarray(0, 8)]).toEqual([11, 12, 13, 14, 15, 14, 13, 12]);
    expect([...got!.block.subarray(8, 16)]).toEqual([1, 2, 3, 4, 5, 4, 3, 2]);
  });

  it("takes examples from few sections, some of every label, across the way they are painted", () => {
    const chunk = new Uint8Array(64 ** 3);
    // A stroke in one x section, a thick block of another label, and a dot of a third.
    for (let y = 3; y < 9; ++y) chunk[at(20, y, 7)] = 1;
    for (let z = 0; z < 64; ++z) for (let y = 30; y < 60; ++y) for (let x = 18; x < 40; ++x) chunk[at(x, y, z)] = 2;
    chunk[at(39, 2, 2)] = 3;
    const parts = examplesIn(chunk, [64, 0, 128], 1);
    expect(parts.length).toBeLessThanOrEqual(5);
    expect(parts.every((p) => p.size[0] === 1)).toBe(true);
    const count = new Map<number, number>();
    for (const p of parts) p.picks.forEach((v, i) => {
      const [y, z] = [v % p.size[1], Math.floor(v / p.size[1])];
      expect(chunk[at(p.lo[0] - 64, p.lo[1] + y, p.lo[2] - 128 + z)]).toBe(p.values[i]);
      count.set(p.values[i], (count.get(p.values[i]) ?? 0) + 1);
    });
    expect(count.get(1)).toBe(6);
    expect(count.get(3)).toBe(1);
    expect(count.get(2)).toBeGreaterThan(800);
    expect(count.get(2)).toBeLessThan(1200);
    expect(examplesIn(new Uint8Array(64 ** 3), [0, 0, 0], 1)).toEqual([]);
  });

  it("keeps the scarce labels whole when there are too many examples", () => {
    const values = Uint32Array.from({ length: 1000 }, (_, i) => (i % 100 === 0 ? 7 : i % 2 ? 2 : 5));
    const rows = Float32Array.from({ length: 2000 }, (_, i) => Math.floor(i / 2));
    const g = gathered([{ rows, values }], 110);
    expect(g.labels).toEqual([2, 5, 7]);
    expect(g.counts).toEqual([500, 490, 10]);
    expect([0, 1, 2].map((c) => g.classes.filter((v) => v === c).length)).toEqual([50, 50, 10]);
    for (let i = 0; i < g.classes.length; ++i) expect(g.labels[g.classes[i]]).toBe(values[g.rows[2 * i]]);
  });

  it("saves what was learnt and reads it back; a damaged file is refused", () => {
    const sizes = [1, 2];
    const n = featureNames({ sizes, flat: true }).length;
    const random = randomFrom(2);
    const rows = Float32Array.from({ length: 60 * n }, random);
    const { held: _held, ...forest } = grow(rows, Uint8Array.from({ length: 60 }, (_, i) => (rows[i * n] > 0.5 ? 1 : 0)), 2, { trees: 7 });
    const taught = { sizes, flat: true, classes: [{ value: 3, name: "Zellkern é", colour: "#ff0000" }, { value: 9, name: "", colour: "#00ff00" }], forest };
    const text = taughtFile(taught);
    const back = readTaught(text);
    expect(back).toEqual(taught);
    expect(chances(back.forest, rows, 60)).toEqual(chances(forest, rows, 60));
    expect(() => readTaught("{}")).toThrow("not a classifier");
    const raw = JSON.parse(text);
    expect(() => readTaught(JSON.stringify({ ...raw, version: 2 }))).toThrow("newer");
    // A node that leads back to itself would never end.
    const next = forest.next.slice();
    next[0] = 0;
    expect(() => readTaught(taughtFile({ ...taught, forest: { ...forest, next } }))).toThrow("damaged");
    expect(() => readTaught(JSON.stringify({ ...raw, sizes: [1] }))).toThrow("damaged");
  });
});
