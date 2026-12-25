/** AnnData tables of cells against what the anndata library reads back: HDF5 and Zarr, today's layout and older ones. */
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { hdf5Tree, type Tree, zarrTree } from "../src/virtual/tree.js";
import { type Cells, readCells } from "../src/virtual/vectors/anndata.js";

const DIR = new URL("./testdata/anndata/", import.meta.url);
const bytes = (name: string) => readFileSync(new URL(name, DIR));
const expected = JSON.parse(bytes("expected.json").toString()) as { spatial: number[][]; umap: number[][]; index: string[]; obs: Record<string, (string | number | boolean | null)[]> };
const open = async (name: string): Promise<Tree> =>
  name.endsWith(".zip") ? zarrTree(new Map(Object.entries(unzipSync(bytes(name))).map(([path, b]) => [path, new Blob([b as BlobPart])]))) : hdf5Tree(new Blob([bytes(name)]));
/** A column of the points as the table has it: names, numbers, null for none. */
const column = (cells: Cells, name: string) => {
  const c = cells.table!.columns.find((k) => k.name === name);
  return c && Array.from(c.values, (v) => (c.names !== undefined ? (v < 0 ? null : c.names[v]) : Number.isNaN(v) ? null : v));
};
const number = (v: string | number | boolean | null) => (v === null ? null : Math.fround(Number(v)));

describe("AnnData", () => {
  for (const name of ["cells.h5ad", "cells_gzip.h5ad", "cells_zarr2.zip", "cells_zarr3.zip"]) {
    it(`reads the cells of ${name}: places, types, numbers, what is missing`, async () => {
      const cells = await readCells(await open(name));
      expect([cells.rows, cells.places, cells.table!.unit]).toEqual([60, "obsm/spatial", ""]);
      expect(Array.from(cells.table!.positions)).toEqual(expected.spatial.flatMap(([x, y]) => [x, y, 0]));
      // A column with nothing in it is left out; the map from the genes is two columns more.
      expect(cells.table!.columns.map((c) => c.name)).toEqual(["cell", "cell_type", "n_counts", "score", "doublet", "sample", "maybe", "maybe_flag", "umap_1", "umap_2"]);
      expect(column(cells, "cell")).toEqual(expected.index);
      for (const c of ["cell_type", "sample"]) expect(column(cells, c), c).toEqual(expected.obs[c]);
      for (const c of ["n_counts", "score", "doublet", "maybe", "maybe_flag"]) expect(column(cells, c), c).toEqual(expected.obs[c].map(number));
      expect(column(cells, "umap_2")).toEqual(expected.umap.map((p) => Math.fround(p[1])));
      expect(cells.table!.columns[1].names).toEqual(["B", "T cell", "Zelle β", "nobody"]);
    });
  }

  it("places cells without a place in tissue on their map", async () => {
    const cells = await readCells(await open("no_place.h5ad"));
    expect(cells.places).toBe("obsm/X_umap");
    expect(Array.from(cells.table!.positions.subarray(0, 3))).toEqual([...expected.umap[0], 0]);
  });

  it("reads the layouts of older AnnData", async () => {
    const seven = await readCells(await open("cells_0_7.h5ad"));
    expect([seven.places, column(seven, "cell_type"), column(seven, "cell")]).toEqual(["obsm/X_spatial", expected.obs.cell_type, expected.index]);
    expect(Array.from(seven.table!.positions.subarray(3, 6))).toEqual([...expected.spatial[1], 1]);
    const six = await readCells(await open("cells_0_6.h5ad"));
    expect([six.places, six.table!.unit, column(six, "n_counts"), column(six, "cell")]).toEqual(["obs", "micrometer", expected.obs.n_counts, expected.index]);
    expect(Array.from(six.table!.positions.subarray(3, 6))).toEqual([...expected.spatial[1], 0]);
  });

  it("reads single values, and arrays kept column by column", async () => {
    const store = (order: string, shape: number[], bytes: Uint8Array) =>
      zarrTree(new Map([["a/.zarray", new Blob([JSON.stringify({ zarr_format: 2, shape, chunks: shape, dtype: "|u1", compressor: null, fill_value: 0, order, filters: null })])], [`a/${shape.length === 0 ? "0" : shape.map(() => 0).join(".")}`, new Blob([bytes as BlobPart])]]));
    const byColumn = await store("F", [3, 2], Uint8Array.of(1, 2, 3, 4, 5, 6)).read("a");
    expect([byColumn!.shape, Array.from(byColumn!.values as Uint8Array)]).toEqual([[3, 2], [1, 4, 2, 5, 3, 6]]);
    const byRow = await store("C", [3, 2], Uint8Array.of(1, 2, 3, 4, 5, 6)).read("a");
    expect(Array.from(byRow!.values as Uint8Array)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Array.from((await store("C", [], Uint8Array.of(7)).read("a"))!.values as Uint8Array)).toEqual([7]);
  });

  it("says what it is given is not", async () => {
    await expect(readCells(zarrTree(new Map([["zarr.json", new Blob(['{"zarr_format":3,"node_type":"group","attributes":{}}'])]])))).rejects.toThrow(/no table of cells/);
  });
});
