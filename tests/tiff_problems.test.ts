/**
 * TIFF files with one thing wrong each (testdata/tiff/bad/generate.py): each
 * says what, and what of it can be read is read right.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Problem, problemOf, told } from "../src/sdk/data_problems.js";
import { openImage } from "../src/virtual/images/open.js";

const bytes = (name: string) => readFileSync(new URL(`testdata/tiff/bad/${name}`, import.meta.url));
interface Opened {
  shape: number[];
  get(key: string): Promise<Uint8Array | undefined>;
  met(): Problem | undefined;
  data(): Promise<{ size: number; read(from: number, to: number): Promise<Uint8Array> }>;
}
const open = (name: string, content: Uint8Array = bytes(name)) => openImage(new File([content as BlobPart], name), {}) as unknown as Promise<Opened>;
const problems = async (store: Opened) => (JSON.parse(new TextDecoder().decode((await store.get("zarr.json"))!)) as any).attributes.ngplatform?.problems ?? [];
const values = async (store: Opened) => {
  const data = await store.data();
  return new Uint16Array((await data.read(0, data.size)).slice().buffer);
};
/** The value at a page, row and column of every image. */
const at = (z: number, y: number, x: number) => 100 * z + 10 * Math.floor(y / 4) + Math.floor(x / 4);
/** Pixels that are not as they were written, page by page. */
const wrong = (got: Uint16Array, pages = got.length / 384) => Array.from({ length: pages }, (_, z) => Array.from({ length: 384 }, (_, i) => got[384 * z + i] !== at(z, Math.floor(i / 24), i % 24)).filter(Boolean).length);

describe("a TIFF file with something wrong", () => {
  it.each([
    ["cut.tif", [3], { code: "file-short", found: "3 of 6 images" }],
    ["count.ome.tif", [6], { code: "tiff-count", said: "9 images", found: "6 images" }],
    ["sizes.tif", [2], { code: "tiff-sizes", found: "1 image" }],
  ])("%s says so when it is opened", async (name, [pages], problem) => {
    const store = await open(name);
    expect(store.shape[2]).toBe(pages);
    expect(await problems(store)).toEqual([problem]);
    if (name !== "sizes.tif") expect(wrong(await values(store))).toEqual(Array(pages).fill(0));
  });

  it.each(["damaged_lzw.tif", "damaged_deflate.tif", "damaged_zstd.tif"])("%s: the damaged tile is 0, the rest right, and it is told of once read", async (name) => {
    const store = await open(name);
    expect(await problems(store)).toEqual([]);
    // (Pages 16 x 24 in tiles of 16: the second tile is half outside.)
    const got = await values(store);
    expect(wrong(got)).toEqual([0, 0, 128, 0, 0, 0]);
    expect(got[384 * 2 + 20]).toBe(0);
    expect(store.met()).toEqual({ code: "tiff-damaged", where: "3", found: "one place" });
  });

  it("one that ends inside a page is read up to there", async () => {
    const store = await open("cut_page.tif");
    const [problem] = await problems(store);
    expect(problem.code).toBe("file-short");
    expect(wrong(await values(store)).slice(0, 4)).toEqual([0, 0, 0, 0]);
  });

  it("a good one says nothing: zstd, and 16-bit floats as 32-bit ones", async () => {
    const zstd = await open("zstd.tif");
    expect(await problems(zstd)).toEqual([]);
    expect(wrong(await values(zstd))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(zstd.met()).toBeUndefined();
    const data = await (await open("half.tif")).data();
    expect([...new Float32Array((await data.read(0, 32)).slice().buffer)]).toEqual([0, 1, -2, 0.5, 2 ** -24, 65504, Infinity, NaN]);
  });

  it.each([
    ["lerc.tif", undefined, "tiff-packing", /LERC/],
    ["page.tif", "<!DOCTYPE html><html><body>Sign in</body></html>", "web-page", /page\.tif is a web page/],
    ["picture.tif", "\x89PNG\r\n\x1a\n and so on", "file-other", /picture\.tif is not a TIFF/],
    ["empty.tif", "", "file-empty", /empty\.tif is empty/],
    ["start.tif", "II*\0\x08\0\0\0", "file-cut", /start\.tif ends too early/],
  ])("%s is not opened, and says why", async (name, text, code, words) => {
    const error = await open(name, text === undefined ? undefined : Buffer.from(text, "latin1")).catch((e: unknown) => e);
    expect(problemOf(error)?.code).toBe(code);
    expect((error as Error).message).toMatch(words);
  });

  it("every one is told in whole words", () => {
    for (const problem of [
      { code: "file-short", found: "1 of 6 images" },
      { code: "tiff-count", said: "9 images", found: "6 images" },
      { code: "tiff-sizes", found: "1 image" },
      { code: "tiff-damaged", where: "3", found: "one place" },
    ]) for (const text of Object.values(told(problem))) expect(text).not.toMatch(/\{|\?|undefined/);
  });
});
