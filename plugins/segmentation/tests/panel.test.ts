/**
 * The Segmentation panel against a stand-in editor (only the fields and
 * calls the panel uses), and the browser copies: the empty state, the three
 * things to do on an image, whether what is painted is saved, a save that
 * fails (the status line, Save again), the organ's states, the kept copies listed with size and age and removed only when confirmed,
 * on/off controls from the shared parts, the panel kept in place, and a
 * session's changes kept when the page is hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeSelection } from "@ngplatform/sdk/testing";
import type { Editor } from "../editor.js";
import { age, forgetPersist, type KeptInfo, keptBytes, persist } from "../keep.js";
import { LabelVolume } from "../label_volume.js";
import { Panel, volumeText } from "../panel.js";
import { SamModel } from "../sam_model.js";
import { MEDSAM2, MedSam2Model } from "../medsam2_model.js";
import { SamMed3dModel } from "../sammed3d_model.js";
import { noGroups } from "../segment_groups.js";
import { WAYS } from "../tools.js";
import { Session } from "../session.js";
import type { Voxels } from "../../annotations/voxels.js";

const PLACE = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function fakeContext(images: string[] = [], segmentations: string[] = []) {
  const layers = [...images.map((name) => ({ name, type: "image" })), ...segmentations.map((name) => ({ name, type: "segmentation" }))].map((l) => ({ ...l, visible: true, ready: true, sources: [`zarr3://http://x/${l.name}`] }));
  const ctx = {
    viewer: { layers: () => layers, layerSpec: (name: string) => layers.some((l) => l.name === name) ? { name, source: `zarr3://http://x/${name}` } : undefined },
    ui: { toast: vi.fn(), confirm: vi.fn(async () => true), showPanel: vi.fn() },
    commands: { invoke: vi.fn(async () => undefined) },
    workspace: fakeSelection().workspace,
    log: { info: vi.fn(), error: vi.fn() },
  };
  return { ctx: ctx as unknown as PlatformContext, raw: ctx };
}

/** An editor with no volume open, or one session; `changed()` tells the panel. */
function fakeEditor(session?: Partial<Session>) {
  const listeners = new Set<() => void>();
  const e = {
    current: session as Session | undefined,
    editing: false,
    tool: "move",
    job: "paint" as "organ" | "structure" | "paint",
    starting: false,
    organ: undefined as unknown,
    maskImage: vi.fn(async () => {}),
    maskOrgan: vi.fn(async () => {}),
    stopOrgan: vi.fn(),
    retryOrgan: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    setJob: vi.fn(async () => {}),
    defaultImage: () => undefined as string | undefined,
    ways: () => [{ id: "medsam2", title: "AI 3-D (MedSAM2)", ai: true, prompts: ["box"] }, { id: "threshold", title: "Threshold", prompts: ["box"] }],
    way: () => ({ id: "medsam2", title: "AI 3-D (MedSAM2)", ai: true, prompts: ["box"] }),
    chooseWay: vi.fn(),
    value: 1,
    radius: 2,
    unit: "voxels",
    shape: "disc",
    overwrite: "all",
    eraseOnly: false,
    lassoErase: false,
    fill3d: false,
    fillBy: "label",
    reach: 32,
    method: "threshold",
    tolerance: 0.1,
    quickMode: "preview",
    quickContext: 256,
    quickStatus: undefined,
    pending: undefined,
    spreadCount: 5,
    limit: false,
    low: 0,
    high: 1,
    saveFormat: "nii.gz",
    formatFor: () => "nii.gz",
    saveCrop: false,
    saveInPlace: "edits",
    saveStatus: undefined as { kind: "progress" | "error"; text: string } | undefined,
    keptHere: [] as KeptInfo[],
    masks: { list: () => [] as { layer: string; labels?: string; value: number }[], status: undefined, remove: vi.fn() },
    surfaces: { smooth: 10, format: "ply", busy: undefined, said: undefined, state: () => "none", show: vi.fn(), save: vi.fn() },
    classifier: { toSave: () => undefined, otherSize: () => undefined, why: () => undefined, labels: () => [], background: () => undefined, reach: "middle", flat: false, maps: false },
    maps: { border: 0.5, status: undefined, of: () => undefined, images: () => [], set: vi.fn() },
    storage: {},
    sam: new SamModel(),
    medsam2: new MedSam2Model(),
    sammed3d: new SamMed3dModel(),
    quickSelect: { methods: () => [{ id: "threshold", title: "Threshold" }] },
    quickMethod: () => ({ id: "threshold", title: "Threshold" }),
    canSpread: () => false,
    rows: vi.fn(() => [{ value: 1, name: "", colour: "#ff0000", voxels: 10, visible: true }]),
    overlaps: () => [],
    onDicom: () => false,
    saveReport: false,
    groups: () => noGroups(),
    inScene: () => (session ? [session] : []),
    refreshKept: vi.fn(async () => {}),
    discardKept: vi.fn(async (id: string) => void (e.keptHere = e.keptHere.filter((k) => k.id !== id))),
    save: vi.fn(async () => {}),
    setTool: vi.fn(),
    onChanged: (f: () => void) => (listeners.add(f), () => listeners.delete(f)),
    changed: () => listeners.forEach((f) => f()),
  };
  return e;
}

/** A volume with 10 voxels painted (or none), 2 changes since it was last saved. */
const session = (painted = true): Partial<Session> => {
  const volume = new LabelVolume([64, 64, 64], "uint8", PLACE, "t");
  if (painted) volume.chunk(0, true)!.fill(1, 0, 10);
  return { fileName: "labels-1.ngplabels", layer: "Labels", volume, unsaved: painted ? 2 : 0, savedTo: undefined, keptHere: true, counts: new Map(painted ? [[1, 10]] : []), labels: new Map(), colour: () => "#ff0000", reference: undefined, placement: () => undefined };
};

let dom: FakeDom;
beforeEach(() => {
  dom = fakeDocument();
  // A frame at once: the panel draws on the next one.
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => (f(), 0));
});
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

function draw(e: ReturnType<typeof fakeEditor>, images: string[] = [], segmentations: string[] = []) {
  const { ctx, raw } = fakeContext(images, segmentations);
  const host = dom.host();
  const off = new Panel(ctx, e as unknown as Editor, { levels: async () => [] } as unknown as Voxels).render(host);
  return { host, raw, off };
}

describe("the Segmentation panel", () => {
  it("with nothing to draw on, says so with Open data…", () => {
    const { host, raw } = draw(fakeEditor());
    expect(dom.text(host)).toContain("Open an image first");
    dom.find(host, "button", "Open data…").click();
    expect(raw.commands.invoke).toHaveBeenCalledWith("dataset.add");
    expect(dom.find(host, "div.status-line").hidden).toBe(true);
  });

  it("asks what to do, and each choice starts at once on the image shown", () => {
    const e = fakeEditor();
    e.defaultImage = () => "t2";
    const { host } = draw(e, ["t1", "t2"], ["atlas"]);
    expect(dom.text(host)).toContain("What do you want to do?");
    const choices = [...host.querySelectorAll("button.sg-choice")] as HTMLButtonElement[];
    expect(choices.map((c) => dom.text(c.querySelector(".sg-choice-title")!))).toEqual(["Find the whole organ", "Pick out a structure", "Paint by hand", "Correct atlas"]);
    for (const c of choices) c.click();
    expect(e.start.mock.calls).toEqual([["organ", "t2"], ["structure", "t2"], ["paint", "t2"], ["paint", "atlas"]]);
    // The other ways to start are there, closed.
    expect((host.querySelector('details[data-card="segmentation.other"]') as HTMLDetailsElement).open).toBe(false);
    e.starting = true;
    e.changed();
    expect(([...host.querySelectorAll("button.sg-choice")] as HTMLButtonElement[]).every((c) => c.disabled)).toBe(true);
  });

  it("marks the volumes of a copy the server refused pieces of", () => {
    const s = session();
    const { host } = draw(fakeEditor(s));
    expect(dom.text(host)).not.toContain("Incomplete");
    s.volume!.unread = true;
    expect(dom.text(draw(fakeEditor(s)).host)).toContain("Incomplete: some pieces of the image could not be read (refused by the server, or damaged), and are counted as empty.");
  });

  it("shows a failed save in its status line, and saves again from there", () => {
    const e = fakeEditor(session());
    const { host } = draw(e);
    e.saveStatus = { kind: "progress", text: "Writing: 40%" };
    e.changed();
    const status = dom.find(host, "div.status-line");
    expect(dom.text(status)).toBe("Writing: 40%");
    expect((dom.find(host, "button", "Save…") as HTMLButtonElement).disabled).toBe(true);
    e.saveStatus = { kind: "error", text: "Could not save: the disk is full" };
    e.changed();
    expect(status.className).toContain("error");
    expect(dom.text(status)).toContain("Could not save: the disk is full");
    dom.find(status, "button", "Save again").click();
    expect(e.save).toHaveBeenCalled();
    e.saveStatus = undefined;
    e.changed();
    expect(status.hidden).toBe(true);
  });

  it("always says whether what is painted is saved, and where", () => {
    const s = session(false) as { unsaved: number; savedTo?: { name: string; time: number }; keptHere: boolean; from?: string; volume: LabelVolume };
    const e = fakeEditor(s as Partial<Session>);
    const { host } = draw(e);
    const said = () => dom.text(host.querySelector(".sg-saved")!);
    expect(said()).toBe("Nothing painted yet");
    s.volume.chunk(0, true)![0] = 1;
    s.unsaved = 1;
    e.changed();
    expect(said()).toBe("Not saved to a file yet; kept in this browser");
    s.keptHere = false;
    e.changed();
    expect(said()).toContain("could not keep a copy");
    Object.assign(s, { unsaved: 0, keptHere: true, savedTo: { name: "labels.nii.gz", time: Date.now() } });
    e.changed();
    expect(said()).toBe("Saved as labels.nii.gz, just now");
    s.unsaved = 3;
    e.changed();
    expect(said()).toBe("3 changes since it was saved as labels.nii.gz; kept in this browser");
    Object.assign(s, { unsaved: 0, savedTo: undefined, from: "brought back from this browser" });
    e.changed();
    expect(said()).toBe("Brought back from this browser; not changed since");
  });

  it("makes every on/off control with the shared parts", () => {
    const e = fakeEditor(session());
    const { host } = draw(e);
    const boxes = [...host.querySelectorAll("input")].filter((i) => i.getAttribute("type") === "checkbox");
    expect(boxes.length).toBeGreaterThan(0);
    for (const b of boxes) expect((b.parentNode as HTMLElement).className).toBe("choice");
    const crop = boxes.find((b) => b.getAttribute("aria-label") === null && dom.text(b.parentNode as HTMLElement).startsWith("Only the painted box"))!;
    dom.check(crop, true);
    expect(e.saveCrop).toBe(true);
  });

  it("says a model is for research and education only where it is chosen, in its notes and as it downloads", () => {
    const e = fakeEditor(session());
    e.job = "structure";
    const { host } = draw(e);
    const work = host.querySelector(".sg-work")!;
    expect([...work.querySelectorAll("option")].map((o) => dom.text(o))).toContain("Section by section (research and education only)");
    expect(dom.text(work)).toContain("Research and education only: what the authors of its model, MedSAM2, allow.");
    expect(MEDSAM2.licence).toBe("research and education only");
    expect(MEDSAM2.terms).toContain("The model weights can only be used for research and education purposes.");
    expect(Object.keys(WAYS)[0]).toBe(MEDSAM2.id);
  });

  it("shows one job's part at a time: painting's tools, a structure's ways, the organ's progress, mask and failure", () => {
    const e = fakeEditor(session());
    const { host } = draw(e);
    const work = () => dom.text(host.querySelector(".sg-work")!);
    dom.find(host, "button", "Brush").click();
    expect(e.setTool).toHaveBeenCalledWith("brush");
    dom.find(host, "button", "Structure").click();
    expect(e.setJob).toHaveBeenCalledWith("structure");
    e.job = "structure";
    e.changed();
    expect(work()).toContain("Drag a box round it in one section");
    expect(work()).not.toContain("Brush");
    e.job = "organ";
    e.organ = { state: "running", status: { text: "Finding it: 10 of 72 sections", fraction: 0.1 }, boxes: [], made: false };
    e.changed();
    expect(work()).toContain("10 of 72 sections");
    dom.find(host, "button", "Stop").click();
    expect(e.stopOrgan).toHaveBeenCalled();
    const setKeep = vi.fn();
    e.organ = { state: "review", keep: "tissue", agreement: 0.95, marked: 0, boxes: [], made: true, setKeep };
    e.pending = { voxels: 131072 } as never;
    e.changed();
    // Of 64³ voxels of 1 mm.
    expect(work()).toContain("131.1 cm³, 50 % of the image");
    dom.find(host, "button", "Wider").click();
    expect(setKeep).toHaveBeenCalledWith("extra");
    e.organ = { state: "failed", problem: "MobileSAM could not be downloaded from huggingface.co.", boxes: [] };
    e.changed();
    expect(work()).toContain("could not be downloaded from huggingface.co");
    dom.find(host, "button", "Try again").click();
    expect(e.retryOrgan).toHaveBeenCalled();
  });

  it("shows an image only inside the segment by ticking it, and says when another segment masks it", () => {
    const e = fakeEditor(session());
    const { host } = draw(e, ["t1", "t2"]);
    const boxes = () => [...host.querySelector('details[data-card="segmentation.mask"]')!.querySelectorAll("input")] as HTMLInputElement[];
    dom.check(boxes()[1], true);
    expect(e.maskImage).toHaveBeenCalledWith("t2", 1);
    e.masks.list = () => [{ layer: "t2", labels: "Labels", value: 4 }];
    e.changed();
    expect(dom.text(host.querySelector('details[data-card="segmentation.mask"]')!)).toContain("inside segment 4");
    dom.check(boxes()[1], false);
    expect(e.masks.remove).toHaveBeenCalledWith("t2");
  });

  it("is kept in place: a change to another segment leaves the job's part as it was", () => {
    const e = fakeEditor(session());
    const { host } = draw(e);
    const tools = () => host.querySelector(".sg-work")!.querySelectorAll("div.segmented")[1];
    const tool = tools();
    e.rows.mockReturnValue([
      { value: 1, name: "", colour: "#ff0000", voxels: 10, visible: true },
      { value: 2, name: "two", colour: "#00ff00", voxels: 5, visible: true },
    ]);
    e.changed();
    expect(dom.text(host)).toContain("two");
    expect(tools()).toBe(tool);
  });

  it("gives volumes in cm³ from 1 cm³ up", () => {
    expect(volumeText(1_727_000)).toBe("1727 cm³");
    expect(volumeText(12)).toBe("12 mm³");
  });

  it("lists the copies kept in this browser with size and age, and removes one only when confirmed", async () => {
    const e = fakeEditor();
    const now = Date.now();
    e.keptHere = [
      { id: "a", name: "Cortex", size: [64, 64, 64], type: "uint16", voxelToRas: [], labels: [], time: now - 3 * 86400_000, chunks: 2 },
      { id: "b", name: "Nuclei", size: [64, 64, 64], type: "uint8", voxelToRas: [], labels: [], time: now - 120_000, chunks: 1 },
    ];
    e.storage = { usage: 5 * 2 ** 20, quota: 2 ** 30, persisted: false };
    const { host, raw } = draw(e);
    const kept = dom.find(host, 'details[data-card="segmentation.kept"]');
    expect(kept.hidden).toBe(false);
    const text = dom.text(kept);
    expect(text).toContain("Cortex");
    expect(text).toContain("1 MB · 3 days ago");
    expect(text).toContain("256 KB · 2 min ago");
    expect(text).toContain("may be cleared");
    raw.ui.confirm.mockResolvedValueOnce(false);
    dom.find(kept, "button", "Remove…").click();
    await vi.waitFor(() => expect(raw.ui.confirm).toHaveBeenCalledTimes(1));
    expect(e.discardKept).not.toHaveBeenCalled();
    dom.find(kept, "button", "Remove…").click();
    await vi.waitFor(() => expect(e.discardKept).toHaveBeenCalledWith("a"));
    e.changed();
    expect(dom.text(kept)).not.toContain("Cortex");
  });
});

describe("the copies kept in this browser", () => {
  it("are sized by their chunks and dated by their age", () => {
    const info = { id: "x", name: "x", size: [1, 1, 1], type: "uint32", voxelToRas: [], labels: [], time: 0, chunks: 3 } as KeptInfo;
    expect(keptBytes(info)).toBe(3 * 64 ** 3 * 4);
    expect(age(1000, 30_000)).toBe("just now");
    expect(age(0, 5 * 60_000)).toBe("5 min ago");
    expect(age(0, 3 * 3600_000)).toBe("3 h ago");
    expect(age(0, 86400_000)).toBe("1 day ago");
  });

  it("are asked to be kept for good once a visit", async () => {
    forgetPersist();
    const ask = vi.fn(async () => false);
    vi.stubGlobal("navigator", { storage: { persist: ask, persisted: async () => false } });
    expect(await persist()).toBe(false);
    expect(await persist()).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    forgetPersist();
    vi.stubGlobal("navigator", {});
    expect(await persist()).toBeUndefined();
    forgetPersist();
  });
});

/** Browser storage in memory: folders and files, as much as keep.ts uses. */
function memoryStorage() {
  const files = new Map<string, unknown>();
  const folder = (path: string): unknown => ({
    kind: "directory",
    getDirectoryHandle: async (name: string) => folder(`${path}/${name}`),
    getFileHandle: async (name: string) => ({ createWritable: async () => ({ write: async (d: unknown) => void files.set(`${path}/${name}`, d), close: async () => {} }) }),
    removeEntry: async (name: string) => void files.delete(`${path}/${name}`),
  });
  return { files, storage: { getDirectory: async () => folder(""), persist: async () => false, persisted: async () => false } };
}

describe("a session's strokes", () => {
  it("are kept at once when the page is hidden, and the browser asked to keep them (said once if it will not)", async () => {
    forgetPersist();
    const { files, storage } = memoryStorage();
    vi.stubGlobal("navigator", { storage });
    const toast = vi.fn();
    const ctx = {
      workspace: { local: { open: async (f: File) => [{ source: `zarr3://http://local/${f.name}` }], close: vi.fn() }, datasets: () => [], addDataset: vi.fn() },
      viewer: { layers: () => [] },
      ui: { toast },
      log: { info: vi.fn(), error: vi.fn() },
    } as unknown as PlatformContext;
    const volume = new LabelVolume([64, 64, 64], "uint8", PLACE, "t");
    volume.chunk(0, true)![1] = 3;
    const s = await Session.open(ctx, {} as Voxels, volume, "Labels");
    s.changed([0]);
    expect([...files.keys()]).toEqual([]);
    // Hidden (another tab): kept now, not 1.5 s later.
    (document as unknown as { visibilityState: string }).visibilityState = "hidden";
    dom.fire(document, "visibilitychange");
    await vi.waitFor(() => expect([...files.keys()].some((k) => k.endsWith("/c0"))).toBe(true));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toContain("may clear");
    s.dispose();
    forgetPersist();
  });
});
