/** A file read as labels because someone said so (its name in the address ends in "~labels"). */
import { describe, expect, it } from "vitest";
import { madeFromFile } from "../src/sdk/file_problems.js";
import { openImage } from "../src/virtual/images/open.js";
import { splitVirtual } from "../src/virtual/local_data.js";
import { readLevel, storeLevels } from "../src/virtual/out/read_level.js";

/** Labels 0, 3 and 300 as floats, 140 voxels a side, as FSL writes them: 3 and 300 side by side, so that a mean is another number. */
function npy(): Uint8Array {
  const n = 140;
  const text = `{'descr': '<f4', 'fortran_order': False, 'shape': (${n}, ${n}, ${n}), }`;
  const head = text.padEnd(117) + "\n";
  const bytes = new Uint8Array(10 + head.length + 4 * n ** 3);
  bytes.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, head.length, 0]);
  bytes.set(new TextEncoder().encode(head), 10);
  const view = new DataView(bytes.buffer, 10 + head.length);
  for (let i = 0; i < n ** 3; ++i) view.setFloat32(4 * i, i % n < 47 ? 0 : i % n < 93 ? 3 : 300, true);
  return bytes;
}

describe("an image read as labels", () => {
  it("has whole numbers at every level, none of them made up", async () => {
    const read = async (name: string) => {
      const store = await openImage(Object.assign(new Blob([npy() as BlobPart]), { name }));
      const { levels } = await storeLevels(store);
      const meta = JSON.parse(new TextDecoder().decode((await store.get("0/zarr.json"))!));
      return { type: meta.data_type, levels: await Promise.all(levels.map(async (l) => [...new Set((await readLevel(store, l)).data)].sort((a, b) => Number(a) - Number(b)).map(Number))) };
    };
    const labels = await read("rater1.npy~labels");
    expect(labels.type).toBe("uint32");
    expect(labels.levels.length).toBeGreaterThan(1);
    for (const values of labels.levels) expect(values).toEqual([0, 3, 300]);
    const image = await read("rater1.npy");
    expect(image.type).toBe("float32");
    expect(image.levels.at(-1)!.length).toBeGreaterThan(3);
  });

  it("keeps the file's name in its address", () => {
    expect(splitVirtual("sub/rater1.nii.gz~labels/0/c/0/0/0")).toMatchObject({ file: "sub/rater1.nii.gz~labels", key: "0/c/0/0/0" });
    expect(madeFromFile("https://app/local/ab/rater1.nii.gz~labels/0/zarr.json")).toBe("https://app/local/ab/rater1.nii.gz~labels");
  });
});
