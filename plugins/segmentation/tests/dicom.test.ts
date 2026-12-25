/** Labels drawn on a DICOM scan saved as DICOM: overlapping ones in one file, a report of their measures beside it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import type { Voxels } from "../../annotations/voxels.js";
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { readDicom } from "@ngplatform/sdk/dicom";
import { readAll } from "../../../src/virtual/images/dicom_all.js";
import { readReport } from "../../dicom/report.js";
import { Editor } from "../editor.js";
import { Stroke } from "../history.js";
import { LabelVolume, type Vec3 } from "../label_volume.js";
import { Session } from "../session.js";
import { fakeContext, memoryStorage } from "./editor_context.js";

// Voxels of 0.5 × 0.5 × 2 mm, off the origin.
const PLACE = Float64Array.from([0.5, 0, 0, -10, 0, 0.5, 0, 4, 0, 0, 2, 7, 0, 0, 0, 1]);
let dom: FakeDom;
beforeEach(() => {
  dom = fakeDocument();
  vi.stubGlobal("navigator", { storage: memoryStorage().storage });
});
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

const paint = (s: Session, lo: Vec3, hi: Vec3, value: number) => {
  const stroke = new Stroke(s.volume);
  for (let z = lo[2]; z < hi[2]; ++z) for (let y = lo[1]; y < hi[1]; ++y) for (let x = lo[0]; x < hi[0]; ++x) stroke.set(x, y, z, value);
};

async function editor() {
  const f = fakeContext();
  const e = new Editor(f.ctx, {} as Voxels);
  return { e, f, toast: f.ctx.ui.toast as unknown as ReturnType<typeof vi.fn> };
}

/** Two volumes over each other: segment 1 (named) in the first, 2 in the second, sharing 10 × 10 × 5 voxels. */
async function two() {
  const made = await editor();
  const first = await Session.open(made.f.ctx, {} as Voxels, new LabelVolume([130, 80, 20], "uint8", PLACE, "Tissue"), "Tissue");
  (made.e as unknown as { adopt(s: Session): void }).adopt(first);
  first.labels.set(1, { name: "vessel", colour: "#ff0000" });
  paint(first, [50, 20, 3], [80, 50, 13], 1);
  await made.e.newOverlap();
  const second = made.e.current!;
  paint(second, [70, 40, 8], [120, 70, 18], 2);
  made.e.recolour(2, "#00ff00");
  return { ...made, first, second };
}

const source: DicomSource = {
  about: [{ tag: 0x0020000d, vr: "UI", text: "1.2.3" }],
  series: "1.2.3.4", frameOfReference: "1.2.3.5", modality: "CT", size: [130, 80, 20, 1], spacing: [0.5, 0.5], across: [-1, 0, 0], down: [0, -1, 0],
  slices: Array.from({ length: 20 }, (_v, k) => ({ sopClass: "1.2.840.10008.5.1.4.1.1.2", sopInstance: `1.2.3.4.${k + 1}`, frame: 1, frames: 1, position: [10, -4, 7 + 2 * k], thick: 2 })),
};

describe("labels drawn on a DICOM scan", () => {
  const files: { name: string; blob: Blob }[] = [];
  const ready = async (send: unknown, store = "http://local/f/@ab12.dicom/") => {
    const made = await two();
    files.length = 0;
    let last: Blob;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => ((last = b), "blob:x"), revokeObjectURL: () => {} }));
    const create = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const e = create(tag);
      if (tag === "a") (e as unknown as { click(): void }).click = () => void files.push({ name: (e as HTMLAnchorElement).download ?? e.getAttribute("download") ?? "", blob: last });
      return e;
    }) as never);
    Object.assign(made.f.ctx.workspace.local, { send: vi.fn(async () => send) });
    for (const s of [made.first, made.second]) {
      s.reference = { store, layer: "CT", level: 0, levels: [{ path: "0" }], affines: [PLACE] } as never;
      s.unsaved = 3;
      // The scan's value is the column's number.
      s.imageBox = async (lo, hi) => {
        const size = hi.map((v, k) => v - lo[k]) as Vec3;
        return { lo, size, data: Float32Array.from({ length: size[0] * size[1] * size[2] }, (_v, i) => lo[0] + (i % size[0])) };
      };
    }
    return made;
  };

  it("are one segmentation, overlaps and all, and a report of each", async () => {
    const { e, first, second, toast } = await ready(source);
    expect(e.onDicom(second)).toBe(true);
    e.saveFormat = "dicom";
    e.saveReport = true;
    await e.save();
    expect(toast.mock.calls.at(-1)?.[0]).toBe("Saved Tissue and Tissue (overlapping) as Tissue_seg.dcm and Tissue_seg_report.dcm.");
    expect([first.unsaved, second.unsaved]).toEqual([0, 0]);
    const dicom = files.filter((f) => f.name.endsWith(".dcm"));
    expect(dicom.map((f) => f.name).sort()).toEqual(["Tissue_seg.dcm", "Tissue_seg_report.dcm"]);
    const [seg, report] = ["Tissue_seg.dcm", "Tissue_seg_report.dcm"].map((n) => dicom.find((f) => f.name === n)!.blob);
    const { volumes, refused } = await readAll([["a.dcm", seg]]);
    expect(refused).toEqual([]);
    // Two layers, as they share voxels; the unnamed one has its number for a name.
    expect(volumes.map((v) => v.labels!.map((l) => [l.name, l.colour]))).toEqual([[["vessel", [255, 0, 0]]], [["Segment 2", [0, 255, 0]]]]);
    const lines = readReport((await readDicom(report)).set).filter((l) => /^(Tracking Identifier|Volume|Attenuation)/.test(l.name)).map((l) => [l.value, ...l.about].join(" "));
    // 30 × 30 × 10 and 50 × 30 × 10 voxels of 0.5 mm³.
    expect(lines).toEqual([
      "vessel", "4500 mm³", "64.5 HU Mean", "8.65592 HU Standard Deviation", "50 HU Minimum", "79 HU Maximum",
      "Segment 2", "7500 mm³", "94.5 HU Mean", "14.4314 HU Standard Deviation", "70 HU Minimum", "119 HU Maximum",
    ]);
  });

  it("are outlines too", async () => {
    const { e } = await ready(source);
    e.saveFormat = "outlines";
    await e.save();
    const [file] = files.filter((f) => f.name.endsWith(".dcm"));
    expect(file.name).toBe("Tissue_outlines.dcm");
    expect((await readAll([["a.dcm", file.blob]])).volumes.flatMap((v) => v.labels!.map((l) => l.name))).toEqual(["vessel", "Segment 2"]);
  });

  it("drawn on another image are not saved as DICOM, and nothing is said to be saved", async () => {
    const { e, first, toast } = await ready(source, "https://data.example/brain.ome.zarr");
    e.saveFormat = "dicom";
    await e.save();
    expect(toast.mock.calls.at(-1)?.[0]).toContain("choose a DICOM scan");
    const gone = await ready(undefined);
    gone.e.saveFormat = "dicom";
    await gone.e.save();
    expect(gone.e.saveStatus).toMatchObject({ kind: "error" });
    expect([files.length, first.unsaved > 0, gone.first.unsaved > 0]).toEqual([0, true, true]);
  });
});
