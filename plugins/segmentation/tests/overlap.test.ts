/** Label volumes that overlap: made, painted on the same voxels, saved together and opened again, here and as layers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import type { Voxels } from "../../annotations/voxels.js";
import { LocalData } from "../../../src/virtual/local_data.js";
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

/** Saves into a folder in memory; the files by path. */
async function saved(e: Editor): Promise<Map<string, Uint8Array>> {
  const m = memoryStorage();
  (window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => m.storage.getDirectory();
  await e.save();
  return new Map([...m.files].map(([path, b]) => [path.replace(/^\/+/, ""), b as Uint8Array]));
}

const both = (a: Session, b: Session) => {
  let n = 0;
  for (let z = 0; z < 20; ++z) for (let y = 0; y < 80; ++y) for (let x = 0; x < 130; ++x) if (a.volume.get(x, y, z) === 1 && b.volume.get(x, y, z) === 2) ++n;
  return n;
};

describe("label volumes that overlap", () => {
  it("hold two segments in one voxel, numbered on from one to the other", async () => {
    const { e, first, second } = await two();
    expect(second.volume.size).toEqual(first.volume.size);
    expect(e.value).toBe(2);
    expect(both(first, second)).toBe(500);
    expect(e.overlaps(second)).toEqual(["Tissue"]);
    // A new one in the first is past the second's.
    e.setCurrent(first);
    e.newSegment();
    expect(e.value).toBe(3);
  });

  it("are saved together and opened again with both, names, colours, place and all; and as two layers of labels", async () => {
    const { e, first, second, toast } = await two();
    const files = await saved(e);
    expect(toast.mock.calls.at(-1)?.[0]).toMatch(/^Saved Tissue and Tissue \(overlapping\) as /);
    expect([first.unsaved, second.unsaved]).toEqual([0, 0]);
    const root = [...files.keys()][0].split("/")[0];
    const list = [...files].map(([path, b]) => Object.assign(new File([b as BlobPart], path.split("/").pop()!), { webkitRelativePath: path }));

    const again = await editor();
    expect(await again.e.openEdits(list as File[])).toBe(true);
    const [a, b] = again.e.sessions;
    expect(again.e.overlaps(a)).toEqual([b.layer]);
    expect([Object.fromEntries(a.volume.counts()), Object.fromEntries(b.volume.counts())]).toEqual([{ 1: 9000 }, { 2: 15000 }]);
    expect(both(a, b)).toBe(500);
    expect(Array.from(b.volume.voxelToRas)).toEqual(Array.from(PLACE));
    expect([a.labels.get(1), b.labels.get(2)?.colour]).toEqual([{ name: "vessel", colour: "#ff0000" }, "#00ff00"]);

    const local = new LocalData("http://app.test/");
    const entries = (local as unknown as { entries: Map<string, unknown> }).entries;
    entries.set("s", { id: "s", name: root, kind: "folder", needsPermission: false, files: new Map(list.map((f) => [f.webkitRelativePath.slice(root.length + 1), f])) });
    const found = await local.detect("s");
    expect(found.map((d) => [d.kind, d.format])).toEqual([["segmentation", "OME-Zarr labels"], ["segmentation", "OME-Zarr labels"]]);
  });

  it("in the painted box, are cut to one box round both", async () => {
    const { e } = await two();
    e.saveCrop = true;
    const files = await saved(e);
    const note = JSON.parse(new TextDecoder().decode([...files].find(([p]) => p.endsWith("/labels/zarr.json"))![1])).attributes.ngplatform.overlapping;
    expect(note.map((n: { size: number[] }) => n.size)).toEqual([[70, 50, 15], [70, 50, 15]]);
    expect([note[0].voxelToRas[3], note[0].voxelToRas[7], note[0].voxelToRas[11]]).toEqual([15, 14, 13]);
  });

  it("as NIfTI, are saved one at a time, and it says so", async () => {
    const { e, toast } = await two();
    e.saveFormat = "nii.gz";
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    await e.save();
    expect(toast.mock.calls.map((c) => c[0] as string).find((t) => t.startsWith("Saved"))).toContain("It does not hold “Tissue”, which overlaps it: save as OME-Zarr");
  });
});
