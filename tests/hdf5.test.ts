/** The HDF5 reader against h5py: old and new kinds of file, every way of keeping an array, each filter and kind of value. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Hdf5, type Values } from "../src/virtual/hdf5.js";
import { blobSource } from "../src/virtual/images/store.js";

const DIR = new URL("./testdata/hdf5/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", DIR), "utf8")) as {
  sets: Record<string, { shape: number[]; values: unknown }>;
  many: string[];
  attrs: Record<string, unknown>;
};
const bytes = (name: string) => readFileSync(new URL(name, DIR));
const open = (name: string) => Hdf5.open(blobSource(new Blob([bytes(name)])));

/** As the test data writes them: whole numbers past 2^53 and what is not finite as text. */
const plain = (values: Values): unknown[] =>
  Array.from(values as ArrayLike<unknown>, (v) => (typeof v === "bigint" ? (v < 2n ** 53n && v > -(2n ** 53n) ? Number(v) : String(v)) : typeof v === "number" && !Number.isFinite(v) ? (v > 0 ? "inf" : v < 0 ? "-inf" : "nan") : v));

describe("HDF5", () => {
  for (const name of ["earliest.h5", "latest.h5", "ordered.h5", "userblock.h5"]) {
    describe(name, () => {
      for (const [set, want] of Object.entries(expected.sets)) {
        it(`reads ${set}`, async () => {
          const file = await open(name);
          const got = (await file.read(`sets/${set}`))!;
          expect(got.shape).toEqual(want.shape);
          expect(await file.shape(`sets/${set}`)).toEqual(want.shape);
          if (got.fields !== undefined) expect(Object.fromEntries([...got.fields].map(([k, v]) => [k, plain(v)]))).toEqual(want.values);
          else expect(plain(got.values)).toEqual(Array.isArray(want.values) ? want.values : [want.values]);
        });
      }

      it("lists groups, follows links, and reads attributes", async () => {
        const file = await open(name);
        expect((await file.children("many"))!.sort()).toEqual(expected.many);
        expect(plain((await file.read("many/column_123"))!.values)).toEqual([123, -123]);
        expect((await file.children(""))!.sort()).toEqual(["few", "many", "sets"]);
        expect((await file.read("few/inner/soft"))!.values).toEqual(expected.sets.texts.values);
        const attributes = (await file.attributes("few/inner"))!;
        // An empty one has no value, and a reference is not read.
        expect(attributes).toEqual(expected.attrs);
        expect([await file.children("nothing"), await file.attributes("few/nothing"), await file.read("few"), await file.read("sets/nothing")]).toEqual([undefined, undefined, undefined, undefined]);
      });
    });
  }

  it("reads no more of the file than it needs", async () => {
    const all = bytes("earliest.h5");
    // The same file with 200 MB after it, none of which is there to be read.
    let read = 0;
    const file = await Hdf5.open({
      size: all.length + 200e6,
      read: async (start, end) => {
        read += end - start;
        if (start >= all.length) throw new Error("read past what was asked for");
        const out = new Uint8Array(end - start);
        out.set(all.subarray(start, Math.min(end, all.length)));
        return out;
      },
    });
    await file.read("sets/gzip");
    expect(read).toBeLessThan(all.length + 65536);
  });

  it("says what is wrong", async () => {
    await expect(Hdf5.open(blobSource(new Blob(["not one of these"])))).rejects.toThrow(/not an HDF5 file/);
    const cut = await Hdf5.open(blobSource(new Blob([bytes("earliest.h5").subarray(0, 3000)])));
    await expect(cut.read("sets/gzip")).rejects.toThrow(/cut short/);
  });
});
