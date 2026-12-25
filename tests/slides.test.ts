/**
 * Pathology slides read tile by tile: the pixels of every level as libjpeg and
 * OpenJPEG decode them, pixel sizes, and what is left out (a slide's label and
 * photograph, other depths, padding).  The files are made by
 * tests/testdata/slides/generate.py.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { TIFF_FORMAT } from "../src/virtual/local_data.js";
import { openImage } from "../src/virtual/images/open.js";
import { SlideStore, slideOf } from "../src/virtual/images/slide.js";
import { readTiffStack } from "../src/virtual/images/tiff.js";

const DIR = new URL("./testdata/slides/", import.meta.url);
const expected: Record<string, string[]> = JSON.parse(readFileSync(new URL("expected.json", DIR), "utf8"));
const file = (name: string) => new File([readFileSync(new URL(name, DIR))], name);
const json = async (store: { get(key: string): Promise<Uint8Array | undefined> }, key: string) => JSON.parse(new TextDecoder().decode((await store.get(key))!));

/** A level's red, green and blue. */
async function pixels(store: SlideStore, level: number): Promise<Uint8Array> {
  const [w, h] = store.levels[level].size;
  return (await store.region(level, 0, 0, w, h)).filter((_v, i) => i % 4 !== 3);
}
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const levels = async (store: SlideStore) => Promise.all(store.levels.map(async (_l, i) => sha(await pixels(store, i))));

describe("slides", () => {
  it("reads an Aperio slide's levels and pixel size, and leaves its thumbnail out", async () => {
    const store = (await openImage(file("aperio.svs"))) as SlideStore;
    expect(store).toBeInstanceOf(SlideStore);
    expect(store.name).toBe("aperio");
    expect(store.levels.map((l) => l.size)).toEqual([[300, 200], [150, 100]]);
    expect(store.slide.pixel).toEqual([0.499, 0.499]);
    expect(await levels(store)).toEqual(expected["aperio.svs"]);
  });

  it("reads JPEG 2000 with chroma of half the size", async () => {
    const store = new SlideStore((await slideOf(file("half.svs")))!, "half");
    const want = inflateSync(readFileSync(new URL("half.raw", DIR)));
    const got = await pixels(store, 0);
    expect(got.length).toBe(want.length);
    expect(got.reduce((most, v, i) => Math.max(most, Math.abs(v - want[i])), 0)).toBeLessThanOrEqual(2);
  });

  it("cuts a Hamamatsu slide at its restart markers; other depths and the photograph are left out", async () => {
    const store = new SlideStore((await slideOf(file("hamamatsu.ndpi")))!, "h");
    expect(store.levels.map((l) => l.size)).toEqual([[320, 200], [160, 100]]);
    // Four MCUs of 16 pixels, one row of them.
    expect([store.slide.levels[0].tileWidth, store.slide.levels[0].tileHeight]).toEqual([64, 16]);
    expect(store.slide.pixel![0]).toBeCloseTo(1e4 / ((20000 * 320) / 300), 3);
    expect(await levels(store)).toEqual(expected["hamamatsu.ndpi"]);
  });

  it("leaves out the padding of a Philips slide's levels", async () => {
    const store = new SlideStore((await slideOf(file("philips.tiff")))!, "p");
    expect(store.levels.map((l) => l.size)).toEqual([[320, 256], [160, 128]]);
    // Written down, then across.
    expect(store.slide.pixel).toEqual([0.25, 0.5]);
    expect(await levels(store)).toEqual(expected["philips.tiff"]);
  });

  it("serves OME-Zarr whose chunks are the picture's, edges filled with 0", async () => {
    const store = new SlideStore((await slideOf(file("aperio.svs")))!, "a");
    const { attributes } = await json(store, "zarr.json");
    expect(attributes.ngplatform).toEqual({ rendering: "rgb" });
    const [scale] = attributes.ome.multiscales;
    expect(scale.coordinateTransformations[0].affine).toEqual([[0.499, 0, 0, 0], [0, 0.499, 0, 0], [0, 0, 0.499, 0]]);
    expect(scale.datasets[1].coordinateTransformations[0].transformations).toEqual([{ type: "scale", scale: [2, 2, 1] }, { type: "translation", translation: [0.5, 0.5, 0] }]);
    const array = await json(store, "0/zarr.json");
    expect([array.shape, array.data_type, array.chunk_grid.configuration.chunk_shape]).toEqual([[300, 200, 1], "uint32", [300, 200, 1]]);
    expect((await store.get("0/c/0/0/0"))!.length).toBe(300 * 200 * 4);
    expect(await store.get("0/c/1/0/0")).toBeUndefined();
    expect(await store.get("5/zarr.json")).toBeUndefined();
  });

  it("makes coarser levels where the file has none, each pixel the mean of the four it covers", async () => {
    const [w, h] = [3001, 40];
    const value = (x: number, y: number) => (x * 7 + y * 13) % 251;
    const tile = async (tx: number, ty: number) => {
      // One tile the file leaves out.
      if (tx === 2) return undefined;
      const out = new Uint8Array(256 * 256 * 4).fill(255);
      for (let y = 0; y < 256; ++y) for (let x = 0; x < 256; ++x) out[(y * 256 + x) * 4] = value(tx * 256 + x, ty * 256 + y);
      return out;
    };
    const store = new SlideStore({ levels: [{ width: w, height: h, tileWidth: 256, tileHeight: 256, tile }], about: "" }, "made");
    expect(store.levels.map((l) => [l.size, l.factor])).toEqual([[[3001, 40], [1, 1]], [[1501, 20], [2, 2]]]);
    const got = await store.region(1, 0, 0, 1501, 20);
    const at = (x: number, y: number) => [...got.subarray((y * 1501 + x) * 4, (y * 1501 + x) * 4 + 4)];
    expect(at(10, 3)).toEqual([Math.round((value(20, 6) + value(21, 6) + value(20, 7) + value(21, 7)) / 4), 255, 255, 255]);
    // The last column covers one pixel across; the tile left out stays empty.
    expect(at(1500, 5)).toEqual([Math.round((value(3000, 10) + value(3000, 11)) / 2), 255, 255, 255]);
    expect(at(300, 5)).toEqual([0, 0, 0, 0]);
  });

  it("reads JPEG in a stack of planes as a stack", async () => {
    expect(await slideOf(file("stack_jpeg.tif"))).toBeUndefined();
    expect((await readTiffStack(file("stack_jpeg.tif"))).pages.length).toBe(3);
    const store = (await openImage(file("stack_jpeg.tif"))) as unknown as { data(): Promise<{ size: number; read(a: number, b: number): Promise<Uint8Array> }> };
    const data = await store.data();
    expect(sha(await data.read(0, data.size))).toBe(expected["stack_jpeg.tif"][0]);
  });

  it("takes the scanners' own names", () => {
    expect(TIFF_FORMAT.extensions).toEqual(expect.arrayContaining([".svs", ".ndpi"]));
  });
});
