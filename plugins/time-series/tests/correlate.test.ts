/**
 * Maps: curves prepared and correlated against r worked out directly (flat
 * voxels, missing values, drift), a level's curves read from a store with a
 * channel axis and partial chunks, where a coarser level's map is placed,
 * the chunks the map's store serves; blocks as text and the curve expected.
 */
import { describe, expect, it, vi } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { correlate, correlateWith, expected, parseBlocks, prepare, takenOff } from "../correlate.js";
import { isMapSource, mapGrid, MapStore } from "../map.js";
import { ChunkCache, MAP_BYTES, mapCost, mapLevels, type SeriesInfo, SeriesReader, spatialAxesOf } from "../reader.js";

/** Pearson's r, after each curve's own straight line is taken off when `line`. */
function pearson(a: number[], b: number[], line: boolean): number {
  const clean = (v: number[]) => {
    const n = v.length;
    const mean = v.reduce((s, x) => s + x, 0) / n;
    const mid = (n - 1) / 2;
    const slope = line ? v.reduce((s, x, i) => s + (i - mid) * x, 0) / v.reduce((s, _, i) => s + (i - mid) ** 2, 0) : 0;
    return v.map((x, i) => x - mean - slope * (i - mid));
  };
  const [x, y] = [clean(a), clean(b)];
  const dot = (p: number[], q: number[]) => p.reduce((s, v, i) => s + v * q[i], 0);
  return dot(x, y) / Math.sqrt(dot(x, x) * dot(y, y));
}

const T = 24;
const wave = (phase: number, drift = 0, level = 1000) => Array.from({ length: T }, (_, i) => Math.fround(level + 20 * Math.sin(i / 2 + phase) + drift * i + ((i * 7919) % 13)));

describe("correlating curves", () => {
  it.each([true, false])("gives Pearson's r (drift taken off: %s)", (line) => {
    const curves = [wave(0), wave(0.7, 3), wave(3, -5), wave(1.5, 0, -1e5)];
    const off = takenOff(T, line);
    const data = Float32Array.from(curves.flat());
    for (let k = 0; k < curves.length; ++k) expect(prepare(data, k * T, T, off)).toBe("ok");
    const reference = Float32Array.from(wave(0.3, 2));
    prepare(reference, 0, T, off);
    const { r, strongest } = correlate([{ index: Uint32Array.of(1, 2, 5, 6), data }], reference, 8);
    curves.forEach((c, k) => expect(r[[1, 2, 5, 6][k]]).toBeCloseTo(pearson(c, wave(0.3, 2), line), 5));
    // Voxels with no curve have 0.
    expect([r[0], r[3], r[4], r[7]]).toEqual([0, 0, 0, 0]);
    expect(strongest).toBe([1, 2, 5, 6][curves.map((c) => pearson(c, wave(0.3, 2), line)).reduce((m, v, i, all) => (v > all[m] ? i : m), 0)]);
  });

  it("tells flat curves (once the drift is off) and missing values apart", () => {
    const ramp = Float32Array.from({ length: T }, (_, i) => 1234.567 + 0.1 * i);
    expect(prepare(ramp.slice(), 0, T, takenOff(T, true))).toBe("flat");
    expect(prepare(ramp.slice(), 0, T, takenOff(T, false))).toBe("ok");
    expect(prepare(new Float32Array(T).fill(0.1), 0, T, takenOff(T, false))).toBe("flat");
    expect(prepare(new Float32Array(T), 0, T, takenOff(T, true))).toBe("flat");
    const gap = Float32Array.from(wave(0));
    gap[3] = NaN;
    expect(prepare(gap, 0, T, takenOff(T, true))).toBe("missing");
  });
});

/** An OME-Zarr 0.5 store in memory, t, c, y, x, in chunks of 5 × 1 × 2 × 4, uncompressed. */
function movie(shape: number[], value: (t: number, c: number, y: number, x: number) => number) {
  const chunk = [5, 1, 2, 4];
  const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const files = new Map<string, Uint8Array>([
    ["zarr.json", json({ zarr_format: 3, node_type: "group", attributes: { ome: { version: "0.5", multiscales: [{ axes: [{ name: "t", type: "time" }, { name: "c", type: "channel" }, { name: "y", type: "space" }, { name: "x", type: "space" }], datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1, 1] }] }] }] } } })],
    ["0/zarr.json", json({ zarr_format: 3, node_type: "array", shape, data_type: "float32", chunk_grid: { name: "regular", configuration: { chunk_shape: chunk } }, chunk_key_encoding: { name: "default", configuration: { separator: "/" } }, fill_value: 0, codecs: [{ name: "bytes", configuration: { endian: "little" } }], attributes: {} })],
  ]);
  const grid = shape.map((s, d) => Math.ceil(s / chunk[d]));
  for (let a = 0; a < grid[0]; ++a) for (let b = 0; b < grid[1]; ++b) for (let c = 0; c < grid[2]; ++c) for (let d = 0; d < grid[3]; ++d) {
    const out = new Float32Array(5 * 2 * 4).fill(-999);
    for (let t = 0; t < 5; ++t) for (let y = 0; y < 2; ++y) for (let x = 0; x < 4; ++x) {
      const at = [a * 5 + t, b, c * 2 + y, d * 4 + x];
      if (at.every((v, k) => v < shape[k])) out[(t * 2 + y) * 4 + x] = value(at[0], at[1], at[2], at[3]);
    }
    files.set(`0/c/${a}/${b}/${c}/${d}`, new Uint8Array(out.buffer));
  }
  return files;
}

describe("a level's curves", () => {
  it("reads every voxel of one channel, partial chunks too, and leaves flat ones out", async () => {
    const shape = [12, 2, 3, 6];
    const value = (t: number, c: number, y: number, x: number) => (x === 5 ? 7 : y === 2 && x === 0 && t === 4 ? NaN : 100 * c + Math.sin(t * (1 + y + 0.3 * x) + c));
    const files = movie(shape, value);
    let read = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      const data = files.get(String(url).replace("http://movie.test/", ""));
      if (String(url).includes("/c/")) read++;
      return data === undefined ? new Response(null, { status: 404 }) : new Response(data as BodyInit);
    });
    try {
      const reader = new SeriesReader(new ChunkCache(1 << 20));
      const info = await reader.open("http://movie.test/");
      expect(info.spatial).toEqual([2, 3]);
      // (One is looked at as the image is opened.)
      expect(read).toBe(1);
      read = 0;
      const steps: number[] = [];
      const curves = await reader.curves(0, [0, 1, 0, 0], true, new AbortController().signal, (done, total) => steps.push(done / total));
      const { parts: _parts, ...counts } = curves;
      expect(counts).toEqual({ points: 12, voxels: 18, flat: 3, missing: 1, unread: 0 });
      expect(steps.at(-1)).toBe(1);
      // Only the channel asked for: 3 chunks along time, 2 × 2 in space.
      expect(read).toBe(12);
      const curve = (y: number, x: number) => Array.from({ length: 12 }, (_, t) => value(t, 1, y, x));
      const { r, strongest } = correlateWith(curves, Float32Array.from(curve(1, 2)), true);
      expect(strongest).toBe(1 * 6 + 2);
      for (let y = 0; y < 3; ++y) for (let x = 0; x < 6; ++x) expect(r[6 * y + x]).toBeCloseTo(x === 5 || (y === 2 && x === 0) ? 0 : pearson(curve(y, x), curve(1, 2), true), 4);
      // The same from the level's own voxel; a flat one, or one with a gap, is nothing to compare with.
      correlateWith(curves, 1 * 6 + 2, true).r.forEach((v, i) => expect(v).toBeCloseTo(r[i], 5));
      expect(() => correlateWith(curves, 5, true)).toThrow("do not change (once the drift is taken off), or some are missing");
      expect(() => correlateWith(curves, new Float32Array(12).fill(3), false)).toThrow("that curve does not change");
      expect(() => correlateWith(curves, new Float32Array(12).fill(NaN), false)).toThrow("no value");
      // The mean course of parcels, in one pass: those of a parcel with a gap are of what is there.
      const parcel = Uint16Array.from({ length: 18 }, (_, i) => (i === 8 || i === 9 ? 1 : i === 0 ? 3 : 0));
      const means = await reader.parcels(parcel, 3, [0, 1, 0, 0], new AbortController().signal);
      for (let t = 0; t < 12; ++t) {
        expect(means[t]).toBeCloseTo((value(t, 1, 1, 2) + value(t, 1, 1, 3)) / 2, 4);
        expect(means[12 + t]).toBeNaN();
        expect(means[24 + t]).toBeCloseTo(value(t, 1, 0, 0), 4);
      }
      const stopped = new AbortController();
      stopped.abort();
      await expect(reader.curves(0, [0, 0, 0, 0], true, stopped.signal)).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("knows the axes of space, and the levels whose curves fit in memory", () => {
    expect(spatialAxesOf([{ name: "t" }, { name: "c" }, { name: "y" }, { name: "x" }])).toEqual([2, 3]);
    expect(spatialAxesOf([{ name: "x", type: "space" }, { name: "dt", type: "time" }, { name: "band", type: "channel" }])).toEqual([0]);
    const level = (n: number) => ({ path: "", shape: [1200, n, n, n], chunk: [1, 64, 64, 64], factor: [1, 1, 1, 1], offset: [0, 0, 0, 0] });
    const info = { shape: [1200, 100, 100, 100], timeAxis: 0, spatial: [1, 2, 3], type: "int16", levels: [level(100), level(50), level(25)] } as unknown as SeriesInfo;
    expect(mapCost(info, 1)).toEqual({ voxels: 125000, memory: 6e8, read: 3e8 });
    expect(MAP_BYTES).toBe(600 * 2 ** 20);
    expect(mapLevels(info)).toEqual([1, 2]);
  });
});

describe("the map's image", () => {
  const n = 4;
  const m = new Float64Array(25);
  for (let i = 0; i < 5; ++i) m[i * 6] = 1;
  // Moved 7 mm along x; the source starts at -10 voxels along z.
  m[n * 5 + 3] = 7;
  const t = {
    rank: 4,
    input: { names: ["t", "z", "y", "x"], scales: [2, 3e-3, 3e-3, 3e-3], units: ["s", "m", "m", "m"], bounds: { lower: [-0.5, -10.5, -0.5, -0.5], upper: [9.5, 50, 72, 60] } },
    output: { names: ["t", "z", "y", "x"], scales: [2, 1e-3, 1e-3, 1e-3], units: ["s", "m", "m", "m"] },
    matrix: m,
    defaultMatrix: m,
  } as LayerTransform;
  const info = { axes: ["t", "z", "y", "x"], timeAxis: 0, spatial: [1, 2, 3], levels: [{}, { shape: [10, 70, 3, 5], factor: [1, 2, 2, 2], offset: [0, 0.5, 0.5, 0.5] }] } as unknown as SeriesInfo;

  it("is placed where the image's layer is, a coarser level's voxels centred between the finest's", () => {
    const grid = mapGrid(info, 1, t);
    expect(grid.shape).toEqual([70, 3, 5]);
    expect(grid.axes.map((a) => [a.name, a.unit])).toEqual([["z", "meter"], ["y", "meter"], ["x", "meter"]]);
    grid.scale.forEach((s) => expect(s).toBeCloseTo(6e-3, 12));
    [-28.5, 1.5, 1.5].forEach((v, k) => expect(grid.translation[k]).toBeCloseTo(v * 1e-3, 12));
    expect(grid.transform).toEqual({ matrix: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 7]], outputDimensions: { z: [1e-3, "m"], y: [1e-3, "m"], x: [1e-3, "m"] } });
  });

  it("is refused when time and space are mixed", () => {
    const mixed = Float64Array.from(m);
    mixed[1 * 5 + 0] = 0.5;
    expect(() => mapGrid(info, 1, { ...t, matrix: mixed })).toThrow("dimensions of space");
  });

  it("is served in chunks, and changes in place", async () => {
    const store = new MapStore();
    const values = Float32Array.from({ length: 70 * 3 * 5 }, (_, i) => i);
    store.set("1", "bold: r", mapGrid(info, 1, t), values);
    const chunk = new Float32Array((await store.get("correlation/1/0/c/1/0/0"))!.buffer);
    expect(chunk.length).toBe(64 ** 3);
    // Voxel z 65, y 2, x 3.
    expect(chunk[(1 * 64 + 2) * 64 + 3]).toBe((65 * 3 + 2) * 5 + 3);
    expect(chunk[(6 * 64 + 0) * 64]).toBe(0);
    expect(await store.get("correlation/1/0/c/2/0/0")).toBeUndefined();
    expect(await store.get("correlation/2/zarr.json")).toBeUndefined();
    store.set("1", "bold: r", mapGrid(info, 1, t), values.map((v) => -v));
    expect(new Float32Array((await store.get("correlation/1/0/c/0/0/0"))!.buffer)[1]).toBe(-1);
    expect(isMapSource("zarr3://https://example.org/app/virtual/page/abc-1/correlation/1/")).toBe(true);
    expect(isMapSource("zarr3://https://example.org/correlation/1/")).toBe(false);
  });
});

describe("stimulus blocks", () => {
  it("reads starts and lengths, repeats, three-column files and events tables", () => {
    expect(parseBlocks("0 20\n\n# rest\n40, 20", 100)).toEqual([{ start: 0, length: 20 }, { start: 40, length: 20 }]);
    expect(parseBlocks("10 5 every 30", 80).map((b) => b.start)).toEqual([10, 40, 70]);
    expect(parseBlocks("60 10 1\n0 10 1", 100).map((b) => b.start)).toEqual([0, 60]);
    expect(parseBlocks("trial_type\tonset\tduration\nleft hand\t4\t2.5\nright\t12\t2.5", 100)).toEqual([{ start: 4, length: 2.5 }, { start: 12, length: 2.5 }]);
    expect(parseBlocks("", 100)).toEqual([]);
  });

  it("names the line it cannot read", () => {
    expect(() => parseBlocks("0 20\nten 20", 100)).toThrow("line 2 (“ten 20”)");
    expect(() => parseBlocks("0", 100)).toThrow("a start and a length");
    expect(() => parseBlocks("0 -1", 100)).toThrow("negative");
    expect(() => parseBlocks("0 20 every 10", 100)).toThrow("every");
  });

  it("expects a curve on during the blocks, or the blood flow's response to them", () => {
    const times = Float64Array.from({ length: 60 }, (_, i) => i);
    const box = expected([{ start: 2, length: 3 }, { start: 10, length: 0 }], times, 1, false);
    expect([...box].flatMap((v, i) => (v ? [i] : []))).toEqual([2, 3, 4, 10]);
    const brief = expected([{ start: 0, length: 0.1 }], times, 1, true);
    expect(brief.indexOf(Math.max(...brief))).toBe(5);
    const low = brief.indexOf(Math.min(...brief));
    expect(low).toBeGreaterThanOrEqual(14);
    expect(low).toBeLessThanOrEqual(17);
    // The same in milliseconds.
    const ms = expected([{ start: 0, length: 100 }], times.map((t) => t * 1000), 1000, true, 1e-3);
    ms.forEach((v, i) => expect(v).toBeCloseTo(brief[i], 6));
  });
});
