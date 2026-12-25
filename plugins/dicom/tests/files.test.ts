/** Labels written as DICOM segmentations and outlines, read back by the platform's own reader: the same voxels, in the same place, whatever the grid. */
import { describe, expect, it } from "vitest";
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { readAll } from "../../../src/virtual/images/dicom_all.js";
import { headerOf, servedAs, volumeSource } from "../../../src/virtual/images/dicom.js";
import type { DicomVolume } from "../../../src/virtual/images/dicom_series.js";
import { gridOf } from "../made_from.js";
import { readDicom } from "../../../src/virtual/images/dicom_file.js";
import { readReport } from "../report.js";
import { reportFile } from "../report_file.js";
import { outlinesFile, trace, withoutHoles } from "../outlines_file.js";
import { segmentationFile } from "../segmentation_file.js";
import { decimal } from "../write.js";

/** Blobs, holes, touching corners and single voxels, in sizes that are no multiple of 8. */
const SIZE: [number, number, number] = [37, 29, 7];
const [nx, ny, nz] = SIZE;
let seed = 5;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const labels = new Uint16Array(nx * ny * nz);
for (let i = 0, z = 0; z < nz; ++z) {
  for (let y = 0; y < ny; ++y) {
    for (let x = 0; x < nx; ++x, ++i) {
      const r = Math.hypot(x - 14, y - 13);
      if (z > 0 && z < 6) labels[i] = r < 10 && r > 4 ? 3 : r < 2 ? 3 : x > 26 && random() < 0.5 ? 70 : 0;
    }
  }
}
const slice = (k: number) => labels.subarray(k * nx * ny, (k + 1) * nx * ny);
const SEGMENTS = [{ value: 3, name: "Anneau élargi", colour: "#c81e28" }, { value: 70, name: "Speckle", colour: "#1ea0dc" }];

/** Directions turned about two axes. */
const [c, s] = [Math.cos(0.4), Math.sin(0.4)];
const ACROSS = [c, s, 0];
const DOWN = [-s * c, c * c, s];
const NORMAL = [s * s, -c * s, c];
const step = [0.9, 0.7, 2.2];
const position = (k: number) => [-31.25, 12.5, 40].map((v, i) => v + k * step[2] * NORMAL[i]);
const source: DicomSource = {
  about: [{ tag: 0x0020000d, vr: "UI", text: "1.2.3" }, { tag: 0x00100010, vr: "PN", text: "Made^Up" }],
  series: "1.2.3.4", frameOfReference: "1.2.3.5", modality: "MR", size: [...SIZE, 1], spacing: [step[0], step[1]], across: ACROSS, down: DOWN,
  slices: Array.from({ length: nz }, (_v, k) => ({ sopClass: "1.2.840.10008.5.1.4.1.1.4", sopInstance: `1.2.3.4.${k + 1}`, frame: 1, frames: 1, position: position(k), thick: 2 })),
};
const affine = (origin: number[]) => [0, 1, 2].flatMap((r) => [ACROSS[r] * step[0], DOWN[r] * step[1], NORMAL[r] * step[2], origin[r]].map((v) => (r < 2 ? -v : v)));
const grid = gridOf(SIZE, affine(position(0)));

/** Each segment's voxels as read back, on the labels' own grid. */
async function readBack(volumes: DicomVolume[]) {
  const out = new Uint16Array(labels.length);
  const names = new Map<number, string>();
  for (const v of volumes) {
    const served = servedAs(v);
    const bytes = await volumeSource(v, served).read(0, 1e9);
    const values = new Uint16Array(bytes.buffer);
    const { srow } = headerOf(v, served);
    // The volume may begin at a later slice.
    const want = affine(position(0));
    const shift = [0, 1, 2].reduce((n, r) => n + (srow[r][3] - want[4 * r + 3]) * (r < 2 ? -1 : 1) * NORMAL[r], 0) / step[2];
    const k0 = Math.round(shift);
    expect(Math.abs(shift - k0)).toBeLessThan(1e-4);
    [0, 1, 2].forEach((r) => {
      expect(srow[r][3]).toBeCloseTo(want[4 * r + 3] + k0 * want[4 * r + 2], 3);
      [0, 1, 2].forEach((col) => expect(srow[r][col]).toBeCloseTo(want[4 * r + col], 4));
    });
    expect(v.size.slice(0, 2)).toEqual([nx, ny]);
    for (const l of v.labels!) names.set(l.value, `${l.name} ${l.colour?.join()}`);
    values.forEach((x, i) => {
      if (x > 0) out[i + k0 * nx * ny] = x;
    });
  }
  return { out, names: [...names.values()] };
}
const numbered = Array.from(labels, (v) => (v === 3 ? 1 : v === 70 ? 2 : 0));

describe("labels made on a DICOM scan", () => {
  it("as a segmentation: the same voxels, names and colours", async () => {
    const made = segmentationFile(source, grid, [{ segments: SEGMENTS, slice }], "Test");
    expect(made.frames).toBe(10);
    const { volumes, refused } = await readAll([["a.dcm", made.file]]);
    expect(refused).toEqual([]);
    const { out, names } = await readBack(volumes);
    expect(names).toEqual(["Anneau élargi 200,30,40", "Speckle 30,160,220"]);
    expect(Array.from(out)).toEqual(numbered);
  });

  it("as outlines: filled in again, the same voxels, holes and lone voxels too", async () => {
    const made = outlinesFile(source, grid, [{ segments: SEGMENTS, slice }], "Test");
    // On the scan's grid, as when the scan is in the folder too.
    const scan = { slices: [source.slices.map((x) => ({ position: x!.position }))], size: source.size, origin: position(0), steps: [ACROSS.map((v) => v * step[0]), DOWN.map((v) => v * step[1]), NORMAL.map((v) => v * step[2])], files: [], set: { text: (t: number) => (t === 0x0020000e ? source.series : "") } } as unknown as DicomVolume;
    const { readDicom } = await import("../../../src/virtual/images/dicom_file.js");
    const { readOutlines } = await import("../../../src/virtual/images/dicom_labels.js");
    const { out, names } = await readBack(readOutlines(await readDicom(made.file), "a.dcm", [scan], String, "x"));
    expect(names).toEqual(["Anneau élargi 200,30,40", "Speckle 30,160,220"]);
    expect(Array.from(out)).toEqual(numbered);
  });

  it("on no slice of the scan's own are put where they are, without naming its images", async () => {
    const off = gridOf(SIZE, affine(position(0).map((v, i) => v + 5 * ACROSS[i])));
    const { volumes } = await readAll([["a.dcm", segmentationFile(source, off, [{ segments: SEGMENTS, slice }], "Test").file]]);
    expect(volumes[0].origin[0]).toBeCloseTo(position(1)[0] + 5 * ACROSS[0], 4);
    expect(volumes[0].set.items(0x00081115)).toHaveLength(0);
  });
});

describe("outlines", () => {
  it("lie half-way between voxels, and a hole is joined by a cut of no width", () => {
    const ring = (x: number, y: number) => x >= 0 && y >= 0 && x < 5 && y < 5 && !(x === 2 && y === 2);
    const loops = trace(ring, 0, 0, 4, 4);
    expect(loops).toHaveLength(2);
    const [one, ...more] = withoutHoles(loops);
    expect(more).toEqual([]);
    const area = one.reduce((n, [x, y], i) => n + one.at(i - 1)![0] * y - x * one.at(i - 1)![1], 0) / 2;
    // 25 voxels less four cut corners of an eighth, less the hole's half.
    expect(area).toBeCloseTo(25 - 0.5 - 0.5, 6);
  });

  it("write numbers of at most 16 characters", () => {
    for (const v of [1 / 3, -123.45678901234567, 1e-7 / 3, -0.000012345678901234, 5]) {
      expect(decimal(v).length).toBeLessThanOrEqual(16);
      expect(Math.abs(Number(decimal(v)) - v)).toBeLessThanOrEqual(Math.abs(v) * 1e-8);
    }
  });
});

describe("report", () => {
  it("says each segment's measures, and reads back as it was written", async () => {
    const at = { sopClass: "1.2", sopInstance: "1.2.3", series: "1.2.4", file: new Blob() };
    const { file } = reportFile(source, at, [{ segment: 1, name: "Ventrikel, größer", volume: 1234.5, values: { mean: 41.25, sd: 3, min: -2, max: 80 } }, { segment: 2, name: "Empty of values", volume: 8 }], "Measures");
    const lines = readReport((await readDicom(file)).set);
    const said = lines.map((l) => [[l.name, ...l.about].join(", "), l.value].join(" = "));
    expect(said[0]).toBe("Imaging Measurement Report = ");
    expect(said).toContain("Tracking Identifier = Ventrikel, größer");
    expect(said).toContain("Referenced Segment = segment 1 of a segmentation file");
    expect(said.filter((s) => /^Volume/.test(s))).toEqual(["Volume = 1234.5 mm³", "Volume = 8 mm³"]);
    expect(said.filter((s) => /, Mean/.test(s))).toHaveLength(1);
    expect(said.find((s) => /, Mean/.test(s))).toMatch(/= 41\.25/);
  });
});
