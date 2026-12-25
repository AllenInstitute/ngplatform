/**
 * Images in HDF5 files and MRC images: made-up voxels, each a number that
 * says where it is, saved by npy2bdv (BigDataViewer), pynwb (NWB), h5py
 * (Imaris's layout, plain arrays) and mrcfile, come back at their places.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Hdf5 } from "../src/virtual/hdf5.js";
import { flatSource, hdfPictures, parseBdvXml } from "../src/virtual/images/hdf_images.js";
import { partName } from "../src/virtual/images/hdf_names.js";
import { openImage } from "../src/virtual/images/open.js";
import { blobSource, type ByteSource, type VirtualStore } from "../src/virtual/images/store.js";
import { type LevelInfo, readLevel, storeLevels } from "../src/virtual/out/read_level.js";

const DIR = new URL("./testdata/hdf_images/", import.meta.url);
const file = (name: string, as = name) => new File([readFileSync(new URL(name, DIR))], as);
const beside = (stem: string) => Object.fromEntries(readdirSync(DIR).filter((n) => n.startsWith(stem)).map((n) => [n, file(n)]));

/** What the maker of the files put at a voxel, channel and time. */
const made = (x: number, y: number, z: number, c = 0, t = 0) => (x * 7 + y * 131 + z * 1009 + c * 17 + t * 5) % 60000;

async function voxels(store: VirtualStore, index = 0, at: number[] = []) {
  const { levels } = await storeLevels(store);
  const v = (await readLevel(store, levels[index], undefined, undefined, at)) as unknown as { data: ArrayLike<number>; size: number[] };
  return { level: levels[index] as LevelInfo, get: (i: number, j: number, k: number) => Number(v.data[i + v.size[0] * (j + v.size[1] * k)]), size: v.size };
}
function every(v: { get(i: number, j: number, k: number): number; size: number[] }, want: (i: number, j: number, k: number) => number) {
  const wrong: number[][] = [];
  for (let k = 0; k < v.size[2]; ++k) for (let j = 0; j < v.size[1]; ++j) for (let i = 0; i < v.size[0]; ++i) if (v.get(i, j, k) !== want(i, j, k)) wrong.push([i, j, k, v.get(i, j, k), want(i, j, k)]);
  expect(wrong.slice(0, 3)).toEqual([]);
}
const metadata = async (store: VirtualStore) => JSON.parse(new TextDecoder().decode(await store.get("zarr.json"))).attributes;

describe("BigDataViewer", () => {
  it("lists each view, and reads each time and level", async () => {
    const related = beside("bdv");
    const pictures = await hdfPictures(file("bdv.h5"), "bdv.h5", related);
    expect(pictures.map((p) => p.path)).toEqual(["s00", "s01"]);
    const store = await openImage(file("bdv.h5", partName("bdv.h5", "s01")), related);
    for (const t of [0, 1]) every(await voxels(store, 0, [t]), (x, y, z) => made(x, y, z, 1, t));
    const coarse = await voxels(store, 1, [1]);
    expect(coarse.size).toEqual([26, 19, 20]);
    // The writer counts places in voxels and gives the size apart: 0.5 × 0.5 × 2 µm, sheared by half a voxel a section.
    const { multiscales } = (await metadata(store)).ome;
    expect(multiscales[0].coordinateTransformations[0].affine.slice(1)).toEqual([[0, 0.5, 0, 0.25, 1.5], [0, 0, 0.5, 0, -2], [0, 0, 0, 2, 10]]);
    expect(multiscales[0].datasets[1].coordinateTransformations[0].transformations).toEqual([{ type: "scale", scale: [1, 2, 2, 1] }, { type: "translation", translation: [0, 0.5, 0.5, 0] }]);
    expect(multiscales[0].coordinateSystems[0].axes[1]).toEqual({ name: "x", type: "space", unit: "micrometer" });
  });
  it("puts a view where its transforms do, the last in the list applied first", () => {
    const xml = `<SpimData><ViewSetup><id>0</id><name>a</name><voxelSize><unit>um</unit><size>0.5 0.5 2</size></voxelSize></ViewSetup><ViewRegistration timepoint="0" setup="0">
      <ViewTransform type="affine"><affine>1 0 0 10 0 1 0 0 0 0 1 0</affine></ViewTransform><ViewTransform type="affine"><affine>0.5 0 0 0 0 0.5 0 0 0 0 2 0</affine></ViewTransform></ViewRegistration></SpimData>`;
    expect(parseBdvXml(xml).get("0")!.places.get(0)).toEqual([[0.5, 0, 0, 10], [0, 0.5, 0, 0], [0, 0, 2, 0]]);
    // BigStitcher: the smallest side counted as 1, moves in that unit too.
    const stitched = xml.replace("0.5 0 0 0 0 0.5 0 0 0 0 2 0", "1 0 0 0 0 1 0 0 0 0 4 0");
    expect(parseBdvXml(stitched).get("0")!.places.get(0)).toEqual([[0.5, 0, 0, 5], [0, 0.5, 0, 0], [0, 0, 2, 0]]);
  });
  it("follows its main file into the others, and says so when they are not there", async () => {
    every(await voxels(await openImage(file("split.h5"), beside("split-"))), (x, y, z) => made(x, y, z, 3));
    await expect(openImage(file("split.h5"))).rejects.toThrow(/open the folder that holds them all/);
  });
});

describe("Imaris", () => {
  it("reads channels, times and levels, without the filling of the last chunks", async () => {
    const store = await openImage(file("small.ims"));
    for (const [t, c] of [[0, 0], [1, 1]]) {
      const v = await voxels(store, 0, [t, c]);
      expect(v.size).toEqual([51, 37, 20]);
      every(v, (x, y, z) => made(x, y, z, c, t));
      every(await voxels(store, 1, [t, c]), (x, y, z) => made(2 * x, 2 * y, 2 * z, c, t));
    }
    const { ome } = await metadata(store);
    expect(ome.omero.channels.map((c: { label: string; color: string; window: { end: number } }) => [c.label, c.color, c.window.end])).toEqual([["DAPI", "0000FF", 5000], ["GFP", "00FF00", 5000]]);
    // Its extent runs from the first voxel's edge: the first centre is half a voxel in.
    expect(ome.multiscales[0].coordinateTransformations[0].affine).toEqual([[30, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 0.5, 0, 0, 10.25], [0, 0, 0, 0.5, 0, 20.25], [0, 0, 0, 0, 2, 31]]);
  });
});

describe("NWB", () => {
  it("reads recordings, written time, x, y", async () => {
    const pictures = await hdfPictures(file("rec.nwb"), "rec.nwb");
    expect(pictures.map((p) => p.path).sort()).toEqual(["acquisition/movie", "acquisition/stamps"]);
    const open = (path: string) => openImage(file("rec.nwb", partName("rec.nwb", path)));
    const movie = await open("acquisition/movie");
    for (const t of [0, 4]) every(await voxels(movie, 0, [t]), (y, x) => made(x, y, t, 0, t));
    const { axes } = (await metadata(movie)).ome.multiscales[0].coordinateSystems[0];
    expect(axes[0]).toEqual({ name: "t", type: "time", unit: "second" });
    expect((await metadata(movie)).ome.multiscales[0].coordinateTransformations[0].affine[0][0]).toBeCloseTo(0.1, 6);
    expect((await voxels(movie)).level.voxelToRas[1]).toBeCloseTo(0.0007, 9);
    expect((await metadata(await open("acquisition/stamps"))).ome.multiscales[0].coordinateTransformations[0].affine[0][0]).toBeCloseTo(0.5, 6);
  });
});

describe("arrays in other HDF5 files", () => {
  it("lists those that are pictures, tables left out", async () => {
    const pictures = await hdfPictures(file("plain.h5"), "plain.h5");
    expect(pictures.map((p) => p.path).sort()).toEqual(["big", "blosc", "group/labels", "half", "prob", "raw"]);
    expect(pictures.find((p) => p.path === "group/labels")!.label).toBe(true);
  });
  const open = (path: string) => openImage(file("plain.h5", partName("plain.h5", path)));
  it("reads LZ4 chunks and their voxel size", async () => {
    const v = await voxels(await open("raw"));
    every(v, (x, y, z) => made(x, y, z));
    expect([v.level.voxelToRas[0], v.level.voxelToRas[5], v.level.voxelToRas[10]].map((n) => +(1000 * n).toFixed(6))).toEqual([0.25, 0.5, 2]);
  });
  it("reads labels, big-endian numbers, half floats and channels last", async () => {
    every(await voxels(await open("group/labels")), (x, y, z) => made(x, y, z) % 9);
    every(await voxels(await open("big")), (x, y, z) => made(x, y, z));
    every(await voxels(await open("half")), (x, y, z) => made(x, y, z) % 2048);
    for (const c of [0, 1]) every(await voxels(await open("prob"), 0, [c]), (x, y, z) => made(x, y, z, c));
  });
  it("opens a file of one image as that image, of the newest kind too", async () => every(await voxels(await openImage(file("latest.h5"))), (x, y, z) => made(x, y, z)));

  it("reads only the chunks a box needs, wherever it starts and ends", async () => {
    const whole = blobSource(file("plain.h5"));
    let read = 0;
    const counted: ByteSource = { size: whole.size, read: (a, b) => ((read += b - a), whole.read(a, b)) };
    const array = (await (await Hdf5.open(counted)).slices("raw"))!;
    const flat = flatSource(array);
    const all = new Uint16Array((await flat.read(0, flat.size)).slice().buffer);
    expect(all[51 * 37 * 3 + 51 * 5 + 9]).toBe(made(9, 5, 3));
    for (const [a, b] of [[0, 2], [100, 2222], [3773, 3775], [2 * 1886, 2 * 1888], [5, 40001], [70000, 75480]]) expect([...new Uint8Array(await flat.read(a, b))]).toEqual([...new Uint8Array(all.buffer).slice(a, b)]);
    read = 0;
    const again = (await (await Hdf5.open(counted)).slices("raw"))!;
    await again.box([0, 0, 0], [7, 11, 13]);
    expect(read).toBeLessThan(whole.size / 2);
  });
});

describe("MRC", () => {
  it("reads each kind of number, where the header puts it", async () => {
    // Its columns run along z, rows along x and sections along y, as its header says.
    const v = await voxels(await openImage(file("vol.mrc")));
    every(v, (x, y, z) => made(x, y, z) % 30000);
    const row = (r: number) => Array.from(v.level.voxelToRas.slice(4 * r, 4 * r + 4) as ArrayLike<number>, (n) => +(1e7 * n).toFixed(3));
    expect([row(0), row(1), row(2)]).toEqual([[0, 13.6, 0, 100], [0, 0, 13.6, 200], [20.4, 0, 0, -300]]);
    every(await voxels(await openImage(file("bytes.mrc.gz"))), (x, y, z) => ((made(x, y, z) % 256) << 24) >> 24);
    every(await voxels(await openImage(file("half.mrc.gz"))), (x, y, z) => made(x, y, z) % 2048);
    every(await voxels(await openImage(file("u16.mrc.gz"))), (x, y, z) => made(x, y, z));
    every(await voxels(await openImage(file("float.mrc.gz"))), (x, y, z) => made(x, y, z));
  });
  it("refuses what is not one", async () => await expect(openImage(new File([new Uint8Array(2000).fill(65)], "a.map"))).rejects.toThrow(/not an MRC file/));
});

it.skipIf(!existsSync(new URL("minc2.mnc", DIR)))("MINC 2: a scale for each slice, in chunks", async () => {
  const want = JSON.parse(readFileSync(new URL("minc2.json", DIR), "utf8")) as { shape: number[]; values: number[] };
  const v = await voxels(await openImage(file("minc2.mnc")));
  const [nz, ny, nx] = want.shape;
  expect(v.size).toEqual([nx, ny, nz]);
  let worst = 0;
  for (let k = 0; k < nz; ++k) for (let j = 0; j < ny; ++j) for (let i = 0; i < nx; ++i) worst = Math.max(worst, Math.abs(v.get(i, j, k) - want.values[(k * ny + j) * nx + i]));
  expect(worst).toBeLessThan(1e-4);
});
