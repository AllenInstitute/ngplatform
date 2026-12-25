/** DICOM: every way of writing the same small volume, by pydicom and imagecodecs (testdata/dicom/generate.py), gives its values in its place; and a folder of them, on this computer, opens as its series. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { headerOf, openDicom, servedAs, volumeSource } from "../src/virtual/images/dicom.js";
import { readSeries } from "../src/virtual/images/dicom_series.js";
import { LocalData, splitVirtual } from "../src/virtual/local_data.js";

const { volume, size, sets } = JSON.parse(readFileSync(new URL("./testdata/dicom/expected.json", import.meta.url)).toString()) as {
  volume: number[]; size: number[]; sets: Record<string, { files: Record<string, string> }>;
};
const filesOf = (set: string, folder = "") => Object.entries(sets[set].files).map(([name, b]) => [`${folder}${name}`, new File([Buffer.from(b, "base64")], name)] as [string, File]);
const SLICE = size[0] * size[1];

async function valuesOf(files: [string, File][]) {
  const { volumes, refused } = await readSeries(files);
  expect(refused).toEqual([]);
  expect(volumes).toHaveLength(1);
  const served = servedAs(volumes[0]);
  const source = volumeSource(volumes[0], served);
  const bytes = await source.read(0, source.size);
  const header = headerOf(volumes[0], served);
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = Array.from({ length: bytes.byteLength / 2 }, (_v, i) => words.getInt16(2 * i, true) * (header.sclSlope || 1) + (header.sclSlope ? header.sclInter : 0));
  return { v: volumes[0], header, values };
}

describe("a DICOM series", () => {
  it.each(["plain", "implicit", "big endian", "deflated", "lossless JPEG", "JPEG-LS", "JPEG 2000", "RLE"])("%s: its values, slices in order, where the files say", async (set) => {
    const { v, header, values } = await valuesOf(filesOf(set));
    expect(v.size).toEqual([...size, 1]);
    expect(v.notes).toEqual([]);
    expect(values).toEqual(volume);
    // Columns 0.5 mm, rows 0.8 mm; slices 2 mm up and 0.6 mm back each; to right-anterior-superior.
    const want = [[-0.5, 0, 0, 20], [0, -0.8, -0.6, -5], [0, 0, 2, 7]];
    header.srow.forEach((row, r) => row.forEach((x, c) => expect(x).toBeCloseTo(want[r][c], 5)));
  });

  it("with a slice missing leaves it empty, and says so", async () => {
    const { v, values } = await valuesOf(filesOf("one missing"));
    expect(v.size).toEqual([...size, 1]);
    expect(v.notes.join()).toMatch(/missing/);
    expect(values).toEqual(volume.map((x, i) => (Math.floor(i / SLICE) === 2 ? 0 : x)));
  });

  it("is given in the units its rescale says", async () => {
    expect((await valuesOf(filesOf("rescaled"))).values).toEqual(volume.map((x) => x - 1024));
  });

  it("cut short in the middle of its pixels keeps what there is", async () => {
    const files = filesOf("plain").map(([n, f], i) => [n, i === 0 ? new File([f.slice(0, f.size - 100)], n) : f] as [string, File]);
    const { v, values } = await valuesOf(files);
    expect(v.notes.join()).toMatch(/cut short/);
    expect(values.filter((x, i) => x !== volume[i]).length).toBeLessThanOrEqual(50);
  });
});

describe("DICOM on this computer", () => {
  const local = (kind: "folder" | "file", name: string, files: Map<string, File>) => {
    const l = new LocalData("http://app.test/") as any;
    l.entries.set("s", { id: "s", name, kind, needsPermission: false, files });
    return l;
  };
  const opened = async (l: any, source: string) => {
    const { path } = l.parse(/https?:.*?(?=\|)/.exec(source)?.[0] ?? source.replace(/^zarr3:\/\//, ""));
    const virtual = splitVirtual(`${path.replace(/\/$/, "")}/`, l.formats)!;
    return openDicom(await l.virtualFile("s", virtual), await l.related("s", virtual.file, virtual.format));
  };

  it("a folder of two series and other files opens as the two", async () => {
    const files = new Map([...filesOf("plain", "study/a/"), ...filesOf("rescaled", "study/b/"), ["study/readme.txt", new File(["hello"], "readme.txt")] as [string, File]]);
    const l = local("folder", "scan", files);
    const found = await l.detect("s");
    expect(found.map((f: any) => [f.name, f.kind, f.format])).toEqual([
      ["1 made", "image", expect.stringContaining("10 × 12 × 5")],
      ["1 made (2)", "image", expect.stringContaining("10 × 12 × 5")],
    ]);
    expect(new Set(found.map((f: any) => f.source)).size).toBe(2);
    for (const f of found) expect(await opened(l, f.source)).toBeDefined();
  });

  it("a file with no extension opens by what is in it", async () => {
    const [[, file]] = filesOf("plain");
    const l = local("file", "IM0001", new Map([["IM0001", new File([file], "IM0001")]]));
    const found = await l.detect("s");
    expect(found.map((f: any) => f.name)).toEqual(["1 made"]);
  });
});
