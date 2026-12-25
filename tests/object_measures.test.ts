/** Every object's measurements in the page: the job's own numbers, however the image is cut. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { eigen, LargerStep, marginOf, Measurer } from "../plugins/object-table/measure.js";
import { levelFor, measuredTable } from "../plugins/object-table/measuring.js";

interface Case {
  shape: number[];
  voxel: number[] | null;
  thickness: number;
  labels: number[];
  image: number[];
  whole: boolean;
  table: Record<string, (number | null)[]>;
}
const CASES = JSON.parse(readFileSync(new URL("./testdata/objects/expected.json", import.meta.url)).toString()) as Record<string, Case>;

/** Measures an image in blocks of `side` voxels, as the worker reads it. */
function measured(c: Pick<Case, "shape" | "voxel" | "thickness" | "labels" | "whole"> & { image?: number[] }, side: number, step?: number) {
  const size = [...[...c.shape].reverse(), 1].slice(0, 3);
  const voxel = c.voxel === null ? undefined : [...[...c.voxel].reverse(), 1].slice(0, 3);
  const m = new Measurer({ size, voxel, thickness: c.thickness, whole: c.whole, step });
  const margin = marginOf(c.thickness);
  const cutOut = (from: number[], lo: number[], hi: number[]) => {
    const out: number[] = [];
    for (let z = lo[2]; z < hi[2]; ++z) for (let y = lo[1]; y < hi[1]; ++y) for (let x = lo[0]; x < hi[0]; ++x) out.push(x < 0 || y < 0 || z < 0 || x >= size[0] || y >= size[1] || z >= size[2] ? NaN : from[x + size[0] * (y + size[1] * z)]);
    return Float64Array.from(out);
  };
  for (let z = 0; z < size[2]; z += side) {
    for (let y = 0; y < size[1]; y += side) {
      for (let x = 0; x < size[0]; x += side) {
        const lo = [x, y, z];
        const hi = lo.map((v, k) => Math.min(size[k], v + side));
        m.add(lo, hi, cutOut(c.labels, lo.map((v) => v - margin), hi.map((v) => v + margin)), margin, c.image && cutOut(c.image, lo, hi));
      }
    }
  }
  return m.finish();
}

describe("measuring every object", () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(`gives the job's numbers: ${name}`, () => {
      const { ids, columns } = measured(c, 1000);
      expect(Array.from(ids, Number)).toEqual(c.table.object);
      expect(new Set(columns.keys())).toEqual(new Set(Object.keys(c.table).filter((k) => k !== "object")));
      for (const [k, values] of columns) {
        values.forEach((v, i) => {
          const want = c.table[k][i];
          if (want === null) expect(v, `${k} ${i}`).toBeNaN();
          // The direction of an object as long one way as another is anyone's.
          else if (!k.startsWith("long_")) expect(Math.abs(v - want), `${k} ${i}: ${v} for ${want}`).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
        });
      }
      const along = (t: (k: string) => ArrayLike<number | null>, i: number) => ["long_z", "long_y", "long_x"].flatMap((k) => (columns.has(k) ? [t(k)[i]!] : []));
      const alike = Array.from({ length: ids.length }, (_v, i) => along((k) => columns.get(k)!, i).reduce((s, v, d) => s + v * along((k) => c.table[k], i)[d], 0));
      const clear = Array.from({ length: ids.length }, (_v, i) => c.table[Object.keys(c.table).find((k) => k.startsWith("axis_long"))!][i]! / c.table[Object.keys(c.table).find((k) => /axis_(mid|short)/.test(k))!][i]! > 1.001);
      alike.forEach((v, i) => clear[i] && expect(Math.abs(v)).toBeCloseTo(1, 8));
      expect(clear.filter(Boolean).length).toBeGreaterThan(2);
    });
    it(`does not depend on the cut: ${name}`, () => {
      const [a, b] = [measured(c, 1000), measured(c, 7)];
      expect([...b.columns].map(([k, v]) => [k, Array.from(v)])).toEqual([...a.columns].map(([k, v]) => [k, Array.from(v)]));
    });
  }

  it("names objects by their own 64-bit numbers, in order", () => {
    const m = new Measurer({ size: [3, 1, 1], thickness: 0 });
    m.add([0, 0, 0], [3, 1, 1], [1, 2, 2], 0);
    const { ids, columns } = m.finish([0n, 720575940379283652n, 720575940379283651n]);
    expect([Array.from(ids), Array.from(columns.get("voxels")!)]).toEqual([[720575940379283651n, 720575940379283652n], [2, 1]]);
  });

  it("counts only voxels the image has, and says so", () => {
    const c = { shape: [1, 1, 4], voxel: null, thickness: 0, labels: [5, 5, 5, 0], whole: true, image: [1, 3, NaN, 9] };
    const { columns } = measured(c, 4);
    expect([columns.get("value_mean")![0], columns.get("value_voxels")![0], columns.get("voxels")![0]]).toEqual([2, 2, 3]);
    expect(columns.has("thickness")).toBe(false);
  });

  it("adds up large decimal values in larger steps", () => {
    const c = { shape: [2, 1, 2], voxel: null, thickness: 0, labels: [1, 1, 1, 1], whole: false, image: [1e6, 1e6, 3e6, 3e6] };
    expect(() => measured(c, 4)).toThrow(LargerStep);
    expect(measured(c, 4, 1 / 256).columns.get("value_mean")![0]).toBe(2e6);
  });

  it("finds a symmetric matrix's own directions", () => {
    const { values, vectors } = eigen([[2, 1, 0], [1, 2, 0], [0, 0, 5]]);
    expect([...values].sort().map((v) => Math.round(v * 1e12) / 1e12)).toEqual([1, 3, 5]);
    const at = values.findIndex((v) => Math.abs(v - 3) < 1e-9);
    expect(Math.abs(vectors[0][at] / vectors[1][at])).toBeCloseTo(1, 12);
  });
});

describe("the measured table", () => {
  const columns: [string, Float64Array][] = [["voxels", Float64Array.of(3, 4)], ["z", Float64Array.of(1, 2)], ["y", Float64Array.of(3, 4)], ["x", Float64Array.of(5, 6)], ["x_min", Float64Array.of(0, 0)], ["surface_um2", Float64Array.of(7, 8)]];
  it("has the layer's objects, their centres in its finest voxels", () => {
    // A level half as fine: voxel i covers 2 i and 2 i + 1.
    const t = measuredTable("cells measured", BigUint64Array.of(4n, 720575940379283651n), columns, [2, 0, 0, 0.5, 0, 2, 0, 0.5, 0, 0, 2, 0.5, 0, 0, 0, 1]);
    expect(t.columns.map((c) => c.title)).toEqual(["Id", "voxels", "z", "y", "x", "surface (µm²)"]);
    expect([t.ids![1], t.place!.unit, (t.column("measured:x") as { values: Float64Array }).values[0]]).toEqual([720575940379283651n, "voxel", 10.5]);
  });
  it("is of the finest level that is not too much", () => {
    const levels = [[4096, 4096, 4096], [1024, 1024, 1024], [512, 512, 512]].map((size) => ({ size }));
    expect([levelFor(levels), levelFor(levels.slice(0, 1)), levelFor(levels, 2 ** 40)]).toEqual([2, undefined, 0]);
  });
});
