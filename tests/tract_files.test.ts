/**
 * One tract and one surface saved in each format (by VTK and nibabel; DSI
 * Studio's and AFNI's by their published layouts): the same points within
 * 0.001 mm, the same values, the same triangles.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exportKind, exportKindOf } from "../src/virtual/out/kinds.js";
import { type MeshData, parseMeshFile } from "../src/virtual/vectors/mesh_files.js";
import { parseTckHeader, readTck } from "../src/virtual/vectors/tck.js";
import { handOn, pick, readTract, type Tract } from "../src/virtual/vectors/tracts.js";
import type { TrkBatch } from "../src/virtual/vectors/trk.js";
import { parseVtk, vtkTract } from "../src/virtual/vectors/vtk.js";

const DIR = path.join(import.meta.dirname, "testdata/tracts");
const bytes = (name: string) => new Uint8Array(fs.readFileSync(path.join(DIR, name)));
const file = (name: string, data: Uint8Array = bytes(name)) => new File([data as BlobPart], name);
const expected = JSON.parse(fs.readFileSync(path.join(DIR, "expected.json"), "utf8")) as { lines: number[][][]; tt: number[][][]; fa: number[][]; weight: number[]; points: number[][]; triangles: number[][] };

const linesOf = (t: Pick<Tract, "points"> & { offsets: ArrayLike<number> }) =>
  Array.from({ length: t.offsets.length - 1 }, (_, s) => Array.from({ length: t.offsets[s + 1] - t.offsets[s] }, (_, i) => [...t.points.subarray(3 * (t.offsets[s] + i), 3 * (t.offsets[s] + i) + 3)]));

/** The furthest any point is from where it should be, mm. */
function furthest(a: number[][][], b: number[][][]): number {
  expect(a.map((l) => l.length)).toEqual(b.map((l) => l.length));
  return Math.max(...a.flatMap((l, s) => l.map((p, i) => Math.hypot(...p.map((v, k) => v - b[s][i][k])))));
}

describe("one tract in each format", () => {
  it("reads MRtrix's, the one to compare with", async () => {
    const batches: TrkBatch[] = [];
    await readTck(file("t.tck"), parseTckHeader(bytes("t.tck")), (b) => void batches.push(b));
    expect(furthest(batches.flatMap(linesOf), expected.lines)).toBeLessThan(0.001);
  });

  for (const name of ["v42_ascii.vtk", "v42_binary.vtk", "v51_binary.vtk", "slicer.vtk", "ascii.vtp", "binary_zlib.vtp", "appended_raw.vtp", "appended_base64.vtp"]) {
    it(`reads ${name}, with its values`, async () => {
      const tract = vtkTract(await parseVtk(bytes(name)));
      expect(furthest(linesOf(tract), expected.lines)).toBeLessThan(0.001);
      expect(tract.scalarNames).toEqual(["FA", "dir ec_0", "dir ec_1", "dir ec_2"]);
      expect(tract.points.length).toBe(480);
      expect([...tract.scalars].every(Number.isFinite)).toBe(true);
      const fa = expected.fa.flat();
      expect(Math.max(...fa.map((v, i) => Math.abs(v - tract.scalars[4 * i])))).toBeLessThan(1e-5);
      expect(tract.propertyNames).toEqual(["weight"]);
      expect([...tract.properties]).toEqual(expected.weight);
      expect(await exportKindOf(file(name))).toBe("streamlines");
    });
  }

  it("reads DSI Studio's, whose points are whole 32nds of a voxel", async () => {
    expect(furthest(linesOf(await readTract(file("t.tt.gz"), "t.tt.gz")), expected.tt)).toBeLessThan(0.001);
  });

  it("reads AFNI's, in both byte orders, with each streamline's bundle", async () => {
    const tract = await readTract(file("t.niml.tract"), "t.niml.tract");
    expect(furthest(linesOf(tract), expected.lines)).toBeLessThan(0.001);
    expect([...tract.properties]).toEqual([3, 3, 3, 3, 4, 4]);
  });

  it("hands a tract on whole, and gives streamlines by their ids", async () => {
    const tract = await readTract(file("t.niml.tract"), "t.niml.tract");
    const batches: TrkBatch[] = [];
    expect(await handOn(tract, (b) => void batches.push(b))).toBe(6);
    expect(furthest(batches.flatMap(linesOf), expected.lines)).toBeLessThan(0.001);
    expect(furthest(linesOf(pick(tract, Uint32Array.of(1, 4))), [expected.lines[1], expected.lines[4]])).toBeLessThan(0.001);
  });

  it("says so when a file was not copied whole", async () => {
    for (const name of ["v42_binary.vtk", "v51_binary.vtk"]) await expect(parseVtk(bytes(name).slice(0, 1500))).rejects.toThrow("not copied whole");
    await expect(readTract(file("t.niml.tract", bytes("t.niml.tract").slice(0, 1500)), "t.niml.tract")).rejects.toThrow("not copied whole");
  });
});

describe("one surface in each format", () => {
  const sphere = (mesh: MeshData) => {
    expect(mesh.positions.length / 3).toBe(expected.points.length);
    expect(Math.max(...expected.points.flatMap((p, i) => p.map((v, k) => Math.abs(v - mesh.positions[3 * i + k]))))).toBeLessThan(0.001);
    expect([...mesh.values![0].values]).toEqual(expected.points.map((_, i) => i));
  };
  /** Triangles by their corners, the lowest first, the way round kept. */
  const turned = (t: ArrayLike<number>) =>
    Array.from({ length: t.length / 3 }, (_, i) => [t[3 * i], t[3 * i + 1], t[3 * i + 2]])
      .map((c) => { const at = c.indexOf(Math.min(...c)); return [...c.slice(at), ...c.slice(0, at)].join(); })
      .sort();

  for (const name of ["sphere.vtk", "sphere.vtp", "sphere.mz3", "strips.vtk"]) {
    it(`reads ${name}, with the values at its points`, async () => {
      const mesh = await parseMeshFile(bytes(name), name);
      sphere(mesh);
      expect(turned(mesh.triangles)).toEqual(turned(expected.triangles.flat()));
      expect(mesh.objects).toEqual([name.split(".")[0]]);
      expect(await exportKindOf(file(name))).toBe("mesh");
    });
  }

  it("cuts squares into triangles: a closed cube of the right volume", async () => {
    const { positions: p, triangles: t } = await parseMeshFile(bytes("cube.vtk"), "cube.vtk");
    let volume = 0;
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => p.subarray(3 * t[i + k], 3 * t[i + k] + 3));
      volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    expect(t.length).toBe(36);
    expect(Math.abs(volume)).toBeCloseTo(64, 4);
  });

  it("knows the new names", () => {
    expect(["a.tt.gz", "a.tt", "a.niml.tract", "a.mz3", "a.vtp"].map(exportKind)).toEqual(["streamlines", "streamlines", "streamlines", "mesh", "mesh"]);
  });
});
