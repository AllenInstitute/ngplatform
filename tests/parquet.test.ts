/** Parquet tables of points (as 10x Xenium writes transcripts), against pyarrow. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePointParquet } from "../src/virtual/vectors/point_files.js";

const DIR = new URL("./testdata/parquet/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", DIR), "utf8"));

describe("Parquet points", () => {
  for (const codec of ["snappy", "zstd"]) {
    it(`reads a ${codec} table: x, y, z from *_location, numbers as values, text as names`, async () => {
      const table = await parsePointParquet(new Blob([readFileSync(new URL(`transcripts_${codec}.parquet`, DIR))]));
      expect(table.positions.length).toBe(expected.positions.length);
      Array.from(table.positions).forEach((v, i) => expect(v).toBeCloseTo(expected.positions[i], 3));
      expect(table.columns.map((c) => c.name)).toEqual(["transcript_id", "feature_name", "qv"]);
      expect(table.columns[1].names).toEqual(["GENE0", "GENE1", "GENE2", "GENE3", "GENE4", "GENE5", "GENE6"]);
      expect(table.columns[1].values.every((v, i) => v === i % 7)).toBe(true);
      Array.from(table.columns[2].values).forEach((v, i) => expect(v).toBeCloseTo(expected.qv[i], 3));
      expect(table.unit).toBe("micrometer");
    });
  }
});
