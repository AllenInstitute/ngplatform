/** SpatialData sets, as a folder on this computer: which parts are offered, and that each lies where the spatialdata library says. */
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import type { FoundDataset, LocalData } from "../src/virtual/local_data.js";
import { concatColumns, openSpatial } from "../src/virtual/vectors/spatial_data.js";
import { imageMetadata, placementOf } from "../src/virtual/vectors/spatial_transform.js";

const DIR = new URL("./testdata/spatialdata/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", DIR)).toString()) as {
  circles: number[][]; outlines: number[][]; points: number[][]; genes: string[]; nuclei: number[][]; told: Record<string, [string, number]>;
};
const unpacked = Object.entries(unzipSync(readFileSync(new URL("set.zip", DIR)))).map(([path, b]) => [path, new File([b as BlobPart], path.split("/").pop()!)] as const);

let local: LocalData;
let found: FoundDataset[];
const open = (id: string, name: string, files: Map<string, File>) =>
  (local as unknown as { entries: Map<string, unknown> }).entries.set(id, { id, name, kind: "folder", needsPermission: false, files });
/** The store a part is served as, opened the way the worker is asked to. */
async function store(name: string): Promise<any> {
  const at = found.find((f) => f.name === name)!;
  const l = local as any;
  const { path } = l.parse(/https?:.*?(?=\|)/.exec(at.source)![0]);
  const { splitVirtual } = await import("../src/virtual/local_data.js");
  const virtual = splitVirtual(`${path.replace(/\/$/, "")}/`, l.formats)!;
  const file: File = await l.virtualFile("s", virtual);
  return openSpatial(/@(\w+)\./.exec(file.name)![1], await file.text(), await l.related("s", virtual.file, virtual.format));
}
const near = (got: ArrayLike<number>, want: number[][]) => {
  expect(got.length).toBe(3 * want.length);
  want.forEach(([x, y], i) => {
    expect(got[3 * i]).toBeCloseTo(x, 3);
    expect(got[3 * i + 1]).toBeCloseTo(y, 3);
  });
};
const column = (s: any, name: string) => {
  const c = s.spec.vertexAttributes.find((a: any) => a.name === name);
  return c && Array.from(c.values as Float32Array, (v) => (c.names === undefined ? (Number.isNaN(v) ? null : v) : (c.names[v] ?? null)));
};

beforeAll(async () => {
  const { LocalData } = await import("../src/virtual/local_data.js");
  local = new LocalData("http://app.test/");
  open("s", "set.zarr", new Map(unpacked));
  found = await local.detect("s");
});

describe("a SpatialData set", () => {
  it("is offered as its parts; a table of shapes comes with the shapes", () => {
    expect(found.map((f) => [f.name, f.format])).toEqual([
      ["dapi", "SpatialData image"],
      ["nuclei", "SpatialData labels"],
      ["circles", "SpatialData shapes"],
      ["outlines", "SpatialData shapes"],
      ["transcripts", "SpatialData points"],
      ["nuclei_table", "SpatialData cells"],
    ]);
  });

  it("puts circles where the library does, and says what the table says of each", async () => {
    const s = await store("circles");
    near(s.spec.positions, expected.circles);
    // A name to each shape: no groups to colour by, but a column of the object table.
    const ids = s.spec.textColumns.find((c: any) => c.name === "id").values as string[];
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => `cell_${i}`));
    expect(column(s, "cell_type")).toEqual(ids.map((i) => expected.told[i]?.[0] ?? null));
    expect(column(s, "count")).toEqual(ids.map((i) => expected.told[i]?.[1] ?? null));
    expect(column(s, "radius")![0]).toBe(3.5);
    // scanpy's colours, in the order of the names (glia, neuron).
    expect(s.spec.vertexAttributes.find((a: any) => a.name === "cell_type").colours).toEqual([0x1f77b4, 0xff7f0e]);
  });

  it("draws outlines as closed lines, one object to a shape, holes and parts included", async () => {
    const { spec } = await store("outlines");
    expect(spec.objectRows).toEqual(Array.from({ length: 40 }, (_, i) => (i === 5 || i === 6 ? 16 : 8)));
    const at = 7 * 8 + 16;
    near(spec.positions.subarray(3 * at, 3 * (at + 8)), expected.outlines);
    expect(Array.from(spec.links.slice(2 * at, 2 * at + 16), (v: number) => v - at)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 0]);
  });

  it("reads transcripts from all their files, axes exchanged as told", async () => {
    const s = await store("transcripts");
    near(s.spec.positions, expected.points);
    expect(column(s, "gene")).toEqual(expected.genes);
  });

  it("puts a table's cells on the labels they are of", async () => {
    // The table's places are pixel centres; the library's centroids are those of the same discs.
    near((await store("nuclei_table")).spec.positions, expected.nuclei);
  });
});

describe("SpatialData transforms", () => {
  it("gives an image one matrix over its own axes, from a pixel's centre", () => {
    const xy = [{ name: "x" }, { name: "y" }];
    const cyx = [{ name: "c" }, { name: "y" }, { name: "x" }];
    const said = { ome: { omero: { channels: [{ label: 0 }, { label: "DAPI", color: "FF0000" }] }, version: "0.5-dev-spatialdata", multiscales: [{ axes: cyx, datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] }], coordinateTransformations: [{ type: "affine", affine: [[2, 0, 10], [0, 3, 20]], input: { axes: xy }, output: { name: "global", axes: xy } }] }] } };
    const { ome } = imageMetadata(said);
    expect(ome.version).toBe("0.6");
    expect(ome.omero.channels).toEqual([{ label: "0" }, { label: "DAPI", color: "FF0000" }]);
    expect(ome.multiscales[0].coordinateTransformations).toEqual([{ type: "affine", affine: [[1, 0, 0, 0], [0, 3, 0, 21.5], [0, 0, 2, 11]] }]);
  });

  it("takes the space all parts share, steps in their order, and says what it cannot read", () => {
    const scale = { type: "scale", scale: [2, 2], input: { axes: ["x", "y"] }, output: { name: "other", axes: ["x", "y"] } };
    const steps = { type: "sequence", output: { name: "global" }, input: { axes: ["x", "y"] }, transformations: [{ type: "translation", translation: [1, 2] }, { type: "scale", scale: [10, 10] }] };
    expect(placementOf([scale, steps])).toEqual([[10, 0, 0, 10], [0, 10, 0, 20], [0, 0, 1, 0]]);
    expect(placementOf(undefined)).toEqual([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
    expect(() => placementOf([{ type: "displacements" }])).toThrow(/displacements/);
  });

  it("joins files whose lists of names differ, and columns some lack", () => {
    const a = { rows: 2, columns: [{ name: "g", values: Float64Array.of(0, 1), names: ["p", "q"] }] };
    const b = { rows: 2, columns: [{ name: "g", values: Float64Array.of(0, -1), names: ["q"] }, { name: "v", values: Float64Array.of(3, 4) }] };
    const { columns, rows } = concatColumns([a, b]);
    expect(rows).toBe(4);
    expect([Array.from(columns[0].values), columns[0].names]).toEqual([[0, 1, 1, -1], ["p", "q"]]);
    expect(Array.from(columns[1].values)).toEqual([NaN, NaN, 3, 4]);
  });
});
