/**
 * What a person comes to do (the whole organ, a structure, painting), from
 * the choice to the tool in hand: the layer made for it, the ways
 * a structure is picked out, stopping the
 * organ's mask, and a model that cannot be had said in plain words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import type { ImageLevel, Voxels } from "../../annotations/voxels.js";
import { drawingLevel, Editor } from "../editor.js";
import { forgetPersist } from "../keep.js";
import { modelProblem } from "../model_files.js";
import { suggestedLevel } from "../organ_model.js";
import { JOBS, jobOf, PAINT_TOOLS, WAYS } from "../tools.js";
import { fakeContext, memoryStorage } from "./editor_context.js";

const PLACE = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const level = (n: number, voxelSize: number): ImageLevel => ({ size: [n, n, n], voxelSize, voxelToRas: PLACE, type: "uint16" }) as unknown as ImageLevel;

let dom: FakeDom;
beforeEach(() => {
  dom = fakeDocument();
  forgetPersist();
  // Workers that never answer.
  vi.stubGlobal("Worker", class {
    onmessage: unknown;
    onerror: unknown;
    postMessage() {}
    terminate() {}
    addEventListener() {}
  });
});
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

/** An editor over a scene showing the image "scan" (levels of 1024³, 256³ and 64³ voxels). */
function onScan() {
  vi.stubGlobal("navigator", { storage: memoryStorage().storage, hardwareConcurrency: 4 });
  const f = fakeContext();
  f.layers.push({ name: "scan", type: "image", visible: true, sources: ["zarr3://http://x/scan.zarr"], ready: true });
  f.ng.layers.push({ name: "scan", type: "image", source: "zarr3://http://x/scan.zarr" } as unknown as Json);
  const levels = [level(1024, 1), level(256, 4), level(64, 16)];
  const remove = f.ctx.workspace.removeLayer as unknown as ReturnType<typeof vi.fn>;
  remove.mockImplementation((name: string) => void f.layers.splice(f.layers.findIndex((l) => l.name === name), 1));
  const editor = new Editor(f.ctx, { levels: async () => levels } as unknown as Voxels);
  return { ...f, editor, remove };
}

describe("the jobs", () => {
  it("know their tools: painting has no model and no threshold, and Move belongs to whichever is under way", () => {
    expect(JOBS.map((j) => j.id)).toEqual(["organ", "structure", "paint"]);
    expect(PAINT_TOOLS.map((t) => t.id)).toEqual(["move", "brush", "erase", "lasso", "fill", "cut", "pick"]);
    expect(jobOf("move", "organ", false)).toBe("organ");
    expect(jobOf("ai", "paint", false)).toBe("structure");
    expect(jobOf("ai", "paint", true)).toBe("organ");
    expect(jobOf("brush", "organ", true)).toBe("paint");
  });

  it("start on a level that suits: painting the finest that can be saved, the organ one no finer than it needs", () => {
    const levels = [level(1024, 1), level(512, 2), level(256, 4), level(64, 16)];
    expect(drawingLevel(levels)).toBe(1);
    expect(suggestedLevel(levels)).toBe(2);
    expect(drawingLevel([level(2000, 1)])).toBe(0);
  });

  it("a copy of labels the server refused pieces of is marked", async () => {
    for (const refused of [0, 2]) {
      const w = onScan();
      w.layers.push({ name: "atlas", type: "segmentation", visible: true, sources: ["zarr3://http://x/atlas.zarr"], ready: true });
      w.ng.layers.push({ name: "atlas", type: "segmentation", source: "zarr3://http://x/atlas.zarr" } as unknown as Json);
      Object.assign(w.ctx.viewer, { lookupTables: { of: () => undefined, catalogue: () => [] }, setLayerVisible: vi.fn() });
      Object.assign(w.ctx.jobs, { run: (_title: string, work: (job: object) => Promise<void>) => work({ cancelled: false, progress: () => {} }) });
      const labels: Voxels["labels"] = async (_s, _l, _lo, size, _a, _signal, unread) => {
        if (unread) unread.count += refused;
        return new Float64Array(size[0] * size[1] * size[2]).fill(3);
      };
      Object.assign((w.editor as unknown as { voxels: object }).voxels, { labels });
      expect(await w.editor.create({ layer: "atlas", level: 2, copy: true, name: "Copy", type: "uint8" } as never)).toBe(true);
      expect(w.editor.current!.volume.unread).toBe(refused > 0);
      w.editor.dispose();
    }
  });

  it("painting starts with the brush on a new layer, a structure with the model's tool", async () => {
    const w = onScan();
    expect(w.editor.defaultImage()).toBe("scan");
    await w.editor.start("paint", "scan");
    expect(w.editor.current?.volume.size).toEqual([256, 256, 256]);
    expect([w.editor.job, w.editor.tool, w.editor.editing, w.editor.starting]).toEqual(["paint", "brush", true, false]);
    await w.editor.setJob("structure");
    expect([w.editor.job, w.editor.tool]).toEqual(["structure", "ai"]);
    // Back to painting: the tool last used for it.
    w.editor.setTool("lasso");
    await w.editor.setJob("structure");
    await w.editor.setJob("paint");
    expect(w.editor.tool).toBe("lasso");
    w.editor.dispose();
  });

  it("offers each way to pick a structure out, section by section first, and takes its tool in hand", async () => {
    const w = onScan();
    expect(w.editor.ways().map((m) => m.id)).toEqual(Object.keys(WAYS));
    expect(w.editor.way().id).toBe("medsam2");
    await w.editor.start("structure", "scan");
    w.editor.chooseWay("threshold");
    expect([w.editor.tool, w.editor.way().id, w.editor.quickMethod().id]).toEqual(["quick", "threshold", "threshold"]);
    w.editor.chooseWay("mobilesam");
    expect([w.editor.tool, w.editor.quickMethod().id]).toEqual(["ai", "mobilesam"]);
    w.editor.dispose();
  });

  it("the organ stopped before there is a mask leaves nothing behind", async () => {
    const w = onScan();
    await w.editor.start("organ", "scan");
    expect([w.editor.job, w.editor.tool, w.editor.organ?.state]).toEqual(["organ", "move", "running"]);
    expect(w.layers.map((l) => l.name)).toEqual(["scan", "Organ mask"]);
    w.editor.stopOrgan();
    expect(w.editor.organ).toBeUndefined();
    await vi.waitFor(() => expect(w.editor.sessions).toHaveLength(0));
    expect(w.layers.map((l) => l.name)).toEqual(["scan"]);
    // On a volume that was there before, the volume stays.
    await w.editor.start("paint", "scan");
    void w.editor.maskOrgan();
    w.editor.stopOrgan();
    await new Promise((r) => setTimeout(r, 5));
    expect(w.editor.sessions).toHaveLength(1);
    w.editor.dispose();
  });
});

describe("a model that cannot be had", () => {
  it("is said in plain words: what, from where, what to do", () => {
    const url = "https://huggingface.co/Acly/MobileSAM/resolve/abc/mobile_sam_image_encoder.onnx";
    expect(modelProblem("MobileSAM", `${url}: 503 Service Unavailable`)).toMatch(/^MobileSAM could not be downloaded from huggingface\.co \(it answered 503\)\. Check that this computer can reach it, then try again\./);
    expect(modelProblem("MobileSAM", `${url}: 404 Not Found`)).toContain("no longer at huggingface.co");
    expect(modelProblem("MobileSAM", "TypeError: Failed to fetch")).toContain("Check the internet connection");
    expect(modelProblem("MedSAM2", "std::bad_alloc")).toContain("did not fit in this browser's memory");
    expect(modelProblem("MedSAM2", "no such operator")).toBe("MedSAM2 could not be started: no such operator. Nothing was changed.");
  });
});
