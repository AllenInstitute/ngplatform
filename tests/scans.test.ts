/**
 * NRRD, MetaImage, MRtrix, AFNI and MINC images: one made-up scan, placed
 * obliquely, was saved in each format by the format's own program (MRtrix3's
 * mrconvert, SimpleITK, MINC's rawtominc and mincreshape; the AFNI pairs were
 * read back with nibabel), and shows the same number at the same place in all.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { NiftiStore } from "../src/virtual/images/nifti.js";
import { openImage } from "../src/virtual/images/open.js";
import { readLevel, storeLevels } from "../src/virtual/out/read_level.js";

const DIR = new URL("./testdata/scans/", import.meta.url);
const file = (name: string) => new File([readFileSync(new URL(name, DIR))], name);
const beside = () => Object.fromEntries(readdirSync(DIR).filter((n) => /\.(raw|zraw|dat|BRIK|BRIK\.gz)$/.test(n)).map((n) => [n, file(n)]));
const open = async (name: string, related = beside()) => (await openImage(file(name), related)) as unknown as NiftiStore;

/** Every voxel of the store's finest level (and step `at`) by its place in RAS, to a hundredth of a millimetre. */
async function byPlace(store: NiftiStore, at: number[] = []): Promise<Map<string, number>> {
  const { levels } = await storeLevels(store);
  const m = store.worldAffine().slice(-3).map((row) => row.slice(-4));
  const { data, size: dims } = (await readLevel(store, levels[0], undefined, undefined, at)) as unknown as { data: ArrayLike<number>; size: number[] };
  const out = new Map<string, number>();
  for (let k = 0, n = 0; k < dims[2]; ++k)
    for (let j = 0; j < dims[1]; ++j)
      for (let i = 0; i < dims[0]; ++i, ++n) out.set(m.map((r) => (r[0] * i + r[1] * j + r[2] * k + r[3] + 1e-7).toFixed(2).replace("-0.00", "0.00")).join(), Number(data[n]));
  return out;
}

const near = (got: number, want: number) => Math.abs(got - want) <= 1e-3 * Math.max(1, Math.abs(want));
function same(got: Map<string, number>, want: Map<string, number>, change = (v: number) => v) {
  expect(got.size).toBe(want.size);
  const wrong = [...want].filter(([place, v]) => !near(got.get(place) ?? NaN, change(v)));
  expect(wrong.slice(0, 3)).toEqual([]);
}

const scan = open("scan.nii").then((s) => byPlace(s));
/** The scan's four volumes, as the maker of the files had them (int16). */
const FOUR = [(v: number) => v, (v: number) => Math.floor(v / 2), (v: number) => Math.floor(v / 3) + 5, (v: number) => -v];

describe("one scan in each program's format", () => {
  for (const name of ["itk.nrrd", "itk_gz.nrrd", "itk.nhdr", "itk.mha", "itk_z.mha", "itk_z.mhd", "mr.mif", "mr.mif.gz", "mr.mih", "mr_back.mif", "one+orig.HEAD"]) {
    it(`${name} shows the same number at the same place`, async () => same(await byPlace(await open(name)), await scan));
  }
  it("mr_be.mif: 64-bit numbers, highest byte first", async () => same(await byPlace(await open("mr_be.mif")), await scan, (v) => v / 3));
  it("mr_bit.mif: one bit a voxel", async () => same(await byPlace(await open("mr_bit.mif")), await scan, (v) => (v > 200 ? 1 : 0)));
  it("mr_scaled.mif: what the header's scaling makes of the stored numbers", async () => same(await byPlace(await open("mr_scaled.mif")), await scan));

  for (const name of ["straight.mnc", "turned.mnc"]) {
    it(`${name}: a scale for each slice`, async () => {
      const [store, plain] = [await open(name), await open("itk.nrrd")];
      // The MINC files' scan stands straight: compared by voxel, through where each voxel is said to be.
      const places = [...(await byPlace(store))];
      const { levels } = await storeLevels(plain);
      const { data, size: dims } = (await readLevel(plain, levels[0])) as unknown as { data: ArrayLike<number>; size: number[] };
      expect(places.length).toBe(data.length);
      for (const [place, v] of places) {
        const [x, y, z] = place.split(",").map(Number);
        const [i, j, k] = [(12 - x) / 1.5, (y + 8) / 2, (z + 30) / 2.5].map(Math.round);
        expect(Math.abs(v - Number(data[i + dims[0] * (j + dims[1] * k)]))).toBeLessThan(0.05);
      }
    });
  }
});

describe("several numbers a voxel", () => {
  for (const [name, factors] of [["itk_components.nrrd", [1, 1, 1, 1]], ["itk_components.mha", [1, 1, 1, 1]], ["mr4.mif", [1, 1, 1, 1]], ["parts+orig.HEAD", [1, 0.5, 2, 0.25]]] as const) {
    it(`${name}: each volume, wherever its numbers are in the file`, async () => {
      const store = await open(name);
      expect(store.extra?.size).toBe(4);
      const want = await scan;
      for (let c = 0; c < 4; ++c) same(await byPlace(store, [c]), want, (v) => FOUR[c](v) * factors[c]);
    });
  }
  it("a time series has its step", async () => {
    const store = await open("time+tlrc.HEAD");
    expect(store.extra).toEqual({ name: "t", size: 4 });
    expect(store.header.pixdim[4]).toBe(2.5);
    const group = JSON.parse(new TextDecoder().decode(await store.get("zarr.json")));
    expect(group.attributes.ome.multiscales[0].coordinateSystems[0].axes[0]).toEqual({ name: "t", type: "time", unit: "second" });
  });
  it("named parts are named channels", async () => {
    const group = JSON.parse(new TextDecoder().decode(await (await open("parts+orig.HEAD")).get("zarr.json")));
    expect(group.attributes.ome.omero.channels.map((c: { label: string }) => c.label)).toEqual(["part0", "part1", "part2", "part3"]);
  });
  it("colours are colours", async () => {
    const store = await open("itk_colour.nrrd");
    const group = JSON.parse(new TextDecoder().decode(await store.get("zarr.json")));
    expect(group.attributes.ngplatform.rendering).toBe("rgb");
    const byte = (v: number) => Math.max(0, Math.min(255, v));
    same(await byPlace(store), await scan, (v) => (byte(v) | (byte(Math.floor(v / 2)) << 8) | ((255 - byte(v)) << 16) | (255 << 24)) >>> 0);
  });
});

describe("less usual files", () => {
  it("a flat NRRD keeps its spacing", async () => {
    const store = await open("itk_flat.nrrd");
    expect(store.shape).toEqual([13, 11, 1]);
    expect(store.header.pixdim.slice(1, 3)).toEqual([0.5, 0.7]);
  });
  it("numbers as text, axes in another order", async () => {
    const want = await scan;
    const got = await byPlace(await open("text.nrrd"));
    expect(got.size).toBe(24);
    for (const [place, v] of got) expect(want.get(place)).toBe(v);
  });
  it("says which file is missing beside a header", async () => {
    await expect(open("itk.nhdr", {})).rejects.toThrow(/its voxels are in itk\.raw\. Open the folder/);
    await expect(open("one+orig.HEAD", {})).rejects.toThrow(/its voxels are in one\+orig\.BRIK/);
  });
  it("says when a file was not copied whole", async () => {
    const whole = readFileSync(new URL("itk.mha", DIR));
    const cut = (await openImage(new File([whole.subarray(0, whole.length - 500)], "itk.mha"))) as unknown as NiftiStore;
    await expect(cut.get("0/c/0/0/0")).rejects.toThrow(/shorter|bytes/);
  });
});
