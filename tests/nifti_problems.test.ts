/**
 * NIfTI files with one thing wrong each (runner/tests/data/bad_data.json.gz):
 * every one says what is wrong with it, and is read right or not at all.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { problemOf, told } from "../src/sdk/data_problems.js";
import { storeFiles } from "../src/sdk/examined.js";
import { madeFromFile, problemHeader, problemIn } from "../src/sdk/file_problems.js";
import { type NiftiHeader, type NiftiStore, niftiProblems, openNifti, parseNiftiHeader } from "../src/virtual/images/nifti.js";

const data = (name: string) => new URL(`../runner/tests/data/${name}`, import.meta.url);
const CASES = JSON.parse(gunzipSync(readFileSync(data("bad_data.json.gz"))).toString()) as Record<string, { kind: string; files: Record<string, string>; truth: { voxel: number[]; value: number }[] | null }>;
const FILES = Object.entries(CASES).filter(([, c]) => c.kind === "file");
const EXPECTED = (JSON.parse(readFileSync(data("bad_data_expected.json"), "utf8")) as { files: Record<string, string[]> }).files;

const fileOf = (name: string) => {
  const [path, text] = Object.entries(CASES[name].files)[0];
  return new File([Buffer.from(text, "base64")], path);
};

/** A voxel's value, read from the store's first chunk. */
async function valueAt(store: NiftiStore, [x, y, z]: number[]): Promise<number> {
  const meta = JSON.parse(new TextDecoder().decode((await store.get("0/zarr.json"))!)) as any;
  const chunk = meta.chunk_grid.configuration.chunk_shape as number[];
  const bytes = (await store.get(`0/c/${chunk.map(() => 0).join("/")}`))!;
  // (Stored as the file has it, the first axis fastest.)
  const at = x + chunk[0] * (y + chunk[1] * z);
  return new DataView(bytes.buffer, bytes.byteOffset).getUint16(2 * at, true);
}

describe("a NIfTI file on this computer", () => {
  it.each(FILES)("%s", async (name, c) => {
    let problems;
    try {
      const store = await openNifti(fileOf(name), "image");
      const group = JSON.parse(new TextDecoder().decode((await store.get("zarr.json"))!)) as any;
      problems = group.attributes.ngplatform?.problems ?? [];
      if (c.truth !== null) for (const { voxel, value } of c.truth) expect(await valueAt(store, voxel)).toBe(value);
      else await store.get(`0/c/${store.extra ? "0/" : ""}0/0/0`);
    } catch (error) {
      const problem = problemOf(error);
      if (problem === undefined) throw error;
      expect(told(problem).level).toBe("stopped");
      expect(c.truth).toBeNull();
      problems = [problem];
    }
    expect(problems.map((p: { code: string }) => p.code)).toEqual(EXPECTED[name] ?? []);
    for (const p of problems) for (const text of Object.values(told(p))) expect(text).not.toMatch(/\{|\?|undefined/);
  });

  const good = (change: Partial<NiftiHeader> = {}): NiftiHeader => ({ ...parseNiftiHeader(new Uint8Array(Buffer.from(Object.values(CASES["nifti good"].files)[0], "base64"))), ...change });
  const codes = (h: NiftiHeader) => niftiProblems(h).map((p) => p.code);

  it("tells of two placements that are not the same, in one space only", () => {
    const half = Math.SQRT1_2;
    const scaled = (x: number) => [[x, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
    expect(codes(good({ qformCode: 1, quatern: [0, 0, 0], qoffset: [0, 0, 0] }))).toEqual([]);
    const mirrored = niftiProblems(good({ qformCode: 1, quatern: [0, 0, 0], qoffset: [0, 0, 0], srow: scaled(-1) }));
    expect(told(mirrored[0]).what).toContain("mirror images");
    expect(codes(good({ qformCode: 1, quatern: [half, 0, 0], qoffset: [0, 0, 0] }))).toEqual(["nifti-two-places"]);
    // The scanner's place, and the place in a template: they differ, and ought to.
    expect(codes(good({ qformCode: 1, quatern: [half, 0, 0], qoffset: [0, 0, 0], sformCode: 4 }))).toEqual([]);
  });

  it("uses the qform when the sform cannot be, and neither when neither can", () => {
    const flat = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 0]];
    const one = niftiProblems(good({ srow: flat, qformCode: 1, quatern: [0, 0, 0], qoffset: [0, 0, 0] }));
    expect(one.map((p) => told(p).done)).toEqual(["The image is placed by its other placement (its qform)."]);
    const two = niftiProblems(good({ srow: flat, qformCode: 1, quatern: [1, 1, 0], qoffset: [0, 0, 0] }));
    expect(two.map((p) => [p.where, p.found])).toEqual([["sform", "it puts every voxel in one plane"], ["qform", "its rotation is not one"]]);
    // Voxels a tenth of a micrometre long, in millimetres, are small, not flat.
    expect(codes(good({ srow: [[1e-4, 0, 0, 0], [0, 1e-4, 0, 0], [0, 0, 1e-4, 0]] }))).toEqual([]);
  });

  it("reads numbers said to begin inside the header from after it", () => {
    const h = good({ voxOffset: 0 });
    expect(codes(h)).toEqual(["nifti-start"]);
    expect(h.voxOffset).toBe(352);
  });
});

describe("what is wrong with a file, on its way to the page", () => {
  const problem = { code: "nifti-short", said: "1,312", found: "832" };
  it("goes in a header, and is believed of this app's own files only", () => {
    const answer = new Response("", { status: 422, headers: problemHeader(problem) });
    expect(problemIn("https://a.org/app/local/x1/scans/brain.nii.gz/0/c/0/0/0", answer)).toEqual(problem);
    expect(problemIn("https://a.org/data/brain.zarr/0/c/0/0/0", answer)).toBeUndefined();
    expect(madeFromFile("https://a.org/app/local/x1/scans/brain.nii.gz/0/c/0/0/0")).toBe("https://a.org/app/local/x1/scans/brain.nii.gz");
    expect(madeFromFile("https://a.org/app/local/x1/brain.ome.zarr/0/c/0")).toBeUndefined();
    for (const name of ["a.tif", "slide.svs", "cut.tck", "tracts.tt.gz", "lh.ico.surf.gii", "cells.csv"]) expect(madeFromFile(`https://a.org/local/x1/${name}/0/vertices/c/0/0/0`)).toBe(`https://a.org/local/x1/${name}`);
    expect(madeFromFile("https://a.org/data/cut.tck/0/c/0")).toBeUndefined();
  });

  it("damaged in part is read all the same by the tools", async () => {
    const base = "https://a.org/local/x1/cells.tif/";
    const headers = problemHeader({ code: "tiff-damaged", where: "3", found: "one place" });
    const files = (status: number) => storeFiles(base, async () => new Response("abc", { status, headers }));
    expect((await files(200)("0/c/0/0/0", {}))!.bytes).toHaveLength(3);
    expect(problemOf(await files(422)("0/c/0/0/0", {})!.catch((e: unknown) => e))?.code).toBe("tiff-damaged");
  });
});
