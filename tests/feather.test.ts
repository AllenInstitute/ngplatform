/** Feather (Arrow IPC v2) point tables, against pyarrow: LZ4, ZSTD and uncompressed, several record batches, nulls, skipped text. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readFeather } from "../src/virtual/vectors/feather.js";
import { pointsOf } from "../src/virtual/vectors/columns.js";

const DIR = new URL("./testdata/feather/", import.meta.url);
const expected: Record<string, (number | null)[]> = JSON.parse(readFileSync(new URL("expected.json", DIR), "utf8"));
const read = (name: string) => {
  const t = readFeather(new Uint8Array(readFileSync(new URL(name, DIR))));
  return { ...t, values: new Map(t.columns.map((c) => [c.name, c.values])), numeric: t.columns.filter((c) => c.names === undefined).map((c) => c.name) };
};

describe("Feather", () => {
  for (const name of ["points_lz4.feather", "points_zstd.feather", "points_plain.feather"]) {
    it(`reads every numeric column of ${name}`, () => {
      const t = read(name);
      expect(t.rows).toBe(25);
      expect(t.names[0]).toBe("cell_type");
      expect([...t.numeric].sort()).toEqual(Object.keys(expected).sort());
      for (const [column, want] of Object.entries(expected)) {
        const got = t.values.get(column)!;
        want.forEach((v, i) => (v === null ? expect(got[i]).toBeNaN() : expect(got[i]).toBeCloseTo(v, column === "half" ? 2 : 5)));
      }
      const points = pointsOf(t.columns, t.rows, "Feather");
      expect(points.positions[0]).toBeCloseTo(expected.x_location[0]!, 6);
      expect(points.unit).toBe("micrometer");
      expect(points.columns.map((c) => c.name)).toEqual(["cell_type", "qv", "count", "small", "flag", "half"]);
      // qv has nulls: no value there.  The text is an index into its names.
      expect(points.columns[1].values[3]).toBeNaN();
      expect(Array.from(points.columns[0].values.slice(0, 4), (v) => points.columns[0].names![v])).toEqual(["t0", "t1", "t2", "t0"]);
    });
  }

  for (const name of ["names_lz4.feather", "names_plain.feather"]) {
    it(`reads the text and categories of ${name}, and the numbers after them`, () => {
      const t = read(name);
      const want = JSON.parse(readFileSync(new URL("names.json", DIR), "utf8")) as Record<string, (string | number | null)[]>;
      expect(t.columns.map((c) => c.name)).toEqual(Object.keys(want));
      for (const c of t.columns) {
        const got = Array.from(c.values, (v) => (c.names === undefined ? v : v < 0 ? null : c.names[v]));
        expect(got, c.name).toEqual(c.name === "slice" ? want.slice.map(String) : want[c.name]);
      }
      // A dictionary's own order is kept, a category no row has among them.
      expect(t.columns[0].names).toEqual(["Purkinje, layer 1", "Zelle β", "granule", "none here"]);
    });
  }

  for (const name of ["grid_lz4.feather", "grid_zstd.feather"]) {
    it(`decompresses ${name}'s buffers`, () => {
      const t = read(name);
      expect(t.rows).toBe(4000);
      const x = t.values.get("x")!;
      const y = t.values.get("y")!;
      const label = t.values.get("label")!;
      for (const i of [0, 7, 8, 1499, 1500, 3999]) {
        expect(x[i]).toBe(Math.floor(i / 8));
        expect(y[i]).toBe(i % 8);
        expect(label[i]).toBe(Math.floor(i / 100));
      }
    });
  }

  it("says what it cannot read", () => {
    expect(() => readFeather(new Uint8Array([0x46, 0x45, 0x41, 0x31, 0, 0, 0, 0, 0, 0, 0, 0]))).toThrow(/version 1/);
  });
});
