/** The tools plugin: what its form takes and sends, and its panel against a stand-in runner. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledTool, InstalledTools, LayerInfo, PlatformContext, RunnerJob } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { asksDirection, defaults, inputsOf, isNifti, jobArgs, limits, needsText, numberFor, orientation, size, suggested, takes, unreadBy } from "../form.js";
import { plugin } from "../plugin.js";
import { TOOLS_PANEL } from "../manifest.js";

const TOOL: InstalledTool = {
  name: "regions",
  title: "Brain regions",
  problem: null,
  about: "Labels regions.",
  made_for: "Head MRI",
  not_for: "Tissue scans",
  licence: { name: "Own", url: "https://example.org/licence", terms: "Research only." },
  settings: {
    fast: { title: "Fast", type: "bool", default: false },
    rounds: { title: "Rounds", type: "int", default: 3, low: 1, high: 9 },
    wide: { title: "Width", type: "size", default: "2 mm", low: "500 um", high: "5 mm" },
    mode: { title: "Mode", type: "choice", default: "a", choices: ["a", "b"] },
  },
  results: { result: { title: "Regions", show: "labels", names: "freesurfer" } },
  at: "1 mm",
  needs_orientation: true,
  minutes: 2,
  memory_gb: 16,
};

const CONVERTER: InstalledTool = { name: "conv", title: "Convert", problem: null, takes: [".czi", ".lif"], settings: { picture: { title: "Picture", type: "int", default: 1, low: 1, high: 9 } }, results: { result: { title: "Image", show: "image" } } };

describe("the form", () => {
  it("offers the scene's images, each once", () => {
    const layers = [
      { name: "a", type: "image", sources: ["s1"] },
      { name: "a again", type: "image", sources: ["s1"] },
      { name: "labels", type: "segmentation", sources: ["s2"] },
      { name: "empty", type: "image", sources: [] },
    ];
    expect(inputsOf(layers)).toEqual([{ key: "layer:s1", label: "a", source: "s1" }]);
  });

  it("knows a NIfTI by its name, in a path or a source", () => {
    for (const yes of ["/d/a.nii", "/d/a.nii.gz", "nifti://http://127.0.0.1/x/a.nii.gz", "http://h/a.nii.gz|nifti:", "http://h/a.nii.gz/0"]) expect(isNifti(yes), yes).toBe(true);
    for (const no of ["/d/a.ome.zarr", "/d/a.niid", "/nii/a.zarr"]) expect(isNifti(no), no).toBe(false);
  });

  it("reads sizes and gives limits in the setting's own unit", () => {
    expect(size("1.5 µm")).toEqual({ value: 1.5, unit: "um" });
    expect(size("3")).toBeUndefined();
    expect(limits(TOOL.settings!.wide)).toEqual({ low: 0.5, high: 5, unit: "mm" });
    expect(numberFor(TOOL.settings!.wide, 1.5)).toEqual({ value: "1.5 mm" });
    expect(numberFor(TOOL.settings!.wide, 6)).toEqual({ wrong: "Width: from 0.5 to 5 mm" });
    expect(numberFor(TOOL.settings!.rounds, 2.5)).toEqual({ wrong: "Rounds: a whole number is needed" });
    expect(numberFor(TOOL.settings!.rounds, NaN)).toHaveProperty("wrong");
  });

  it("takes three directions, one of each pair", () => {
    expect(orientation(["S", "P", "R"])).toEqual({ value: "SPR" });
    expect(orientation(["S", "I", "R"])).toHaveProperty("wrong");
    expect(orientation(["S", "P", ""])).toHaveProperty("wrong");
    expect(orientation(["S", "P"])).toHaveProperty("wrong");
  });

  it("asks for the direction only when the tool must know and the image does not say", () => {
    const zarr = { key: "k", label: "brain", source: "http://127.0.0.1:1/stores/x/brain.ome.zarr" };
    expect(asksDirection(TOOL, zarr)).toBe(true);
    expect(asksDirection(TOOL, { ...zarr, source: "nifti://http://127.0.0.1:1/stores/x/t1.nii.gz" })).toBe(false);
    expect(asksDirection({ ...TOOL, needs_orientation: false }, zarr)).toBe(false);
    expect(asksDirection(TOOL, undefined)).toBe(false);
  });

  it("names the result after the image and the tool", () => {
    expect(suggested("/d/t1.nii.gz", TOOL)).toBe("/d/t1_regions.nii.gz");
    expect(suggested("/d/t1.nii", TOOL)).toBe("/d/t1_regions.nii.gz");
    expect(suggested("/d/brain.ome.zarr/", TOOL)).toBe("/d/brain_regions.ome.zarr");
  });

  it("gives a converter only files of its endings, and keeps the file's name", () => {
    const file = (path: string) => ({ key: path, label: path, path });
    expect([file("/d/a.CZI"), file("/d/a.nii.gz"), { key: "k", label: "a.czi", source: "http://h/a.czi" }, undefined].map((i) => takes(CONVERTER, i))).toEqual([true, false, false, false]);
    expect([file("/d/a.czi"), file("/d/a.nii.gz"), file("/d/a.ome.zarr/"), { key: "k", label: "a", source: "http://h/a.zarr" }].map((i) => takes(TOOL, i))).toEqual([false, true, true, true]);
    expect(suggested("/d/my.scan.czi", CONVERTER, { picture: 1 })).toBe("/d/my.scan.ome.zarr");
    expect(suggested("/d/a.czi", CONVERTER, { picture: 3 })).toBe("/d/a_3.ome.zarr");
  });

  it("sends only the settings that were changed", () => {
    expect(jobArgs(TOOL, "/d/a.nii.gz", "/d/b.nii.gz", { ...defaults(TOOL), rounds: 5 })).toEqual({ tool: "regions", input: "/d/a.nii.gz", output: "/d/b.nii.gz", settings: { rounds: 5 } });
    expect(jobArgs(TOOL, "a", "b", defaults(TOOL), "SPR")).toEqual({ tool: "regions", input: "a", output: "b", settings: {}, orientation: "SPR" });
    expect(needsText(TOOL)).toBe("Takes about 2 min, 16 GB of memory. Works at 1 mm; the result is laid over the full image.");
  });
});

const job = (state: RunnerJob["state"], more: Partial<RunnerJob> = {}): RunnerJob => ({ id: "j1", kind: "tool", title: "Brain regions: t1.nii.gz", args: {}, pid: 1, state, created: 1, started: 1, finished: null, progress: null, message: "", outputs: [], ...more });

function world(options: { tools?: InstalledTools; paired?: boolean; layers?: Pick<LayerInfo, "name" | "type" | "sources">[]; choose?: (string | undefined)[]; refuse?: string } = {}) {
  let paired = options.paired ?? true;
  const layerListeners = new Set<() => void>();
  const runnerListeners = new Set<() => void>();
  const panels = new Map<string, (host: HTMLElement) => (() => void) | void>();
  const asked: { title: string; mode: string; suggested?: string; find?: unknown }[] = [];
  const answers = [...(options.choose ?? [])];
  let finish: (j: RunnerJob) => void = () => {};
  let progress: (j: RunnerJob) => void = () => {};
  const tools = { value: options.tools ?? { tools: [TOOL], offered: [], why: null } };
  const runner = {
    available: () => paired,
    onChanged: (f: () => void) => (runnerListeners.add(f), () => runnerListeners.delete(f)),
    tools: vi.fn(async () => tools.value),
    pathOf: vi.fn(async (source: string) => (source.includes("/stores/") ? `/data/${source.split("/").pop()}` : undefined)),
    choose: vi.fn(async (o: { title: string; mode: string }) => (asked.push(o), answers.shift())),
    start: vi.fn(async () => {
      if (options.refuse) throw new Error(options.refuse);
      return job("running");
    }),
    wait: vi.fn((_id: string, on: (j: RunnerJob) => void) => ((progress = on), new Promise<RunnerJob>((r) => (finish = r)))),
    cancel: vi.fn(async () => {}),
    open: vi.fn(async () => "d1"),
  };
  const layers = options.layers ?? [{ name: "t1", type: "image", sources: ["nifti://http://127.0.0.1:8765/stores/abc/t1.nii.gz"] }];
  const ctx = {
    runner,
    viewer: { layers: () => layers, layerTransform: () => undefined, onLayersChanged: (f: () => void) => (layerListeners.add(f), () => layerListeners.delete(f)) },
    workspace: { local: { locate: (u: string) => (u.includes("/local/") ? { writable: false } : undefined), sourceFile: async (u: string) => (u.includes("/local/") ? { name: "mine.nii.gz", size: 7 } : undefined) } },
    commands: { invoke: vi.fn(async () => undefined) },
    ui: { panel: (id: string, render: (host: HTMLElement) => (() => void) | void) => (panels.set(id, render), () => panels.delete(id)), toast: vi.fn() },
    log: { info: vi.fn(), error: vi.fn() },
  };
  void plugin.activate(ctx as unknown as PlatformContext);
  return { ctx, runner, asked, tools, panels, listeners: () => layerListeners.size + runnerListeners.size, end: (j: RunnerJob) => finish(j), now: (j: RunnerJob) => progress(j), pair: () => ((paired = true), runnerListeners.forEach((f) => f())) };
}

const settle = async () => {
  for (let i = 0; i < 12; ++i) await Promise.resolve();
};

describe("the panel", () => {
  let dom: FakeDom;
  beforeEach(() => {
    dom = fakeDocument();
  });
  afterEach(() => dom.restore());

  const show = async (w: ReturnType<typeof world>) => {
    const host = dom.host();
    const off = w.panels.get(TOOLS_PANEL)!(host) as () => void;
    await settle();
    const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>("button"));
    const labelled = <E extends HTMLElement>(tag: string, label: string) => Array.from(host.querySelectorAll<E>(tag)).find((e) => e.getAttribute("aria-label") === label)!;
    const button = (label: string) => buttons().find((b) => dom.text(b) === label);
    return {
      host,
      off,
      button,
      press: async (label: string) => (button(label)!.click(), await settle()),
      pick: async (label: string, value: string) => (dom.type(labelled<HTMLSelectElement>("select", label) as unknown as HTMLInputElement, value), await settle()),
      type: async (label: string, value: string) => (dom.type(labelled<HTMLInputElement>("input", label), value), await settle()),
      text: () => dom.text(host),
    };
  };

  it("offers to pair a computer when none is, and reads the tools once one is", async () => {
    const w = world({ paired: false });
    const p = await show(w);
    await p.press("Pair this computer…");
    expect(w.ctx.commands.invoke).toHaveBeenCalledWith("settings.open", { section: "compute" });
    expect(w.runner.tools).not.toHaveBeenCalled();
    w.pair();
    await settle();
    expect(w.runner.tools).toHaveBeenCalled();
    expect(p.button("Run…")!.disabled).toBe(false);
  });

  it("says what to type when nothing is installed, and why when nothing can be", async () => {
    const w = world({ tools: { tools: [], offered: [{ name: "synthseg", title: "Brain regions (SynthSeg)" }], why: null } });
    const p = await show(w);
    expect(p.text()).toContain("python -m ngplatform_runner tools add synthseg");
    w.tools.value = { tools: [], offered: [], why: "pip install blockrunner" };
    await p.press("Look again");
    expect(p.text()).toContain("pip install blockrunner");
  });

  it("shows the licence, its terms and what the tool is not for", async () => {
    const p = await show(world());
    for (const t of ["Research only.", "Not for: ", "Tissue scans", "Made for: "]) expect(p.text()).toContain(t);
  });

  it("runs on a scan the runner serves and adds the labels with their names", async () => {
    const w = world({ choose: ["/data/t1_regions.nii.gz"] });
    const p = await show(w);
    await p.press("Run…");
    expect(w.asked[0]).toMatchObject({ mode: "save", suggested: "/data/t1_regions.nii.gz" });
    expect(w.runner.start).toHaveBeenCalledWith("tool", { tool: "regions", input: "/data/t1.nii.gz", output: "/data/t1_regions.nii.gz", settings: {} });
    w.now(job("running", { progress: 0.4, message: "Half way" }));
    expect(p.text()).toContain("Half way");
    await p.press("Cancel");
    expect(w.runner.cancel).toHaveBeenCalledWith("j1");
    w.end(job("done", { outputs: [{ path: "/data/t1_regions.nii.gz", type: "nifti", show: "labels", names: "freesurfer" }] }));
    await settle();
    expect(w.runner.open).toHaveBeenCalledWith("/data/t1_regions.nii.gz", { name: "t1: Regions", show: "labels", names: "freesurfer" });
    expect(p.button("Cancel")).toBeUndefined();
  });

  it("converts a chosen file, not an image of the scene", async () => {
    const w = world({ tools: { tools: [CONVERTER], offered: [], why: null }, choose: ["/data/notes.txt", "/data/a.czi", "/data/a.ome.zarr"] });
    const p = await show(w);
    expect(p.text()).toContain("Choose a file: .czi, .lif.");
    expect(p.button("Run…")!.disabled).toBe(true);
    await p.pick("File", "another");
    expect(w.asked[0]).toMatchObject({ title: "The file to convert", mode: "open" });
    expect(p.text()).toContain("notes.txt: this tool reads .czi, .lif.");
    await p.pick("File", "another");
    expect(p.button("Run…")!.disabled).toBe(false);
    await p.press("Run…");
    expect(w.asked[2]).toMatchObject({ mode: "save", suggested: "/data/a.ome.zarr" });
    expect(w.runner.start).toHaveBeenCalledWith("tool", { tool: "conv", input: "/data/a.czi", output: "/data/a.ome.zarr", settings: {} });
    w.end(job("done", { outputs: [{ path: "/data/a.ome.zarr", type: "ome-zarr", show: "image" }] }));
    await settle();
    expect(w.runner.open).toHaveBeenCalledWith("/data/a.ome.zarr", { name: "a", show: "image", names: undefined });
  });

  it("finds a file the browser opened before it runs, and stops when the person does", async () => {
    const local = [{ name: "mine", type: "image", sources: ["nifti://http://127.0.0.1:4180/local/x/mine.nii.gz"] }];
    const w = world({ layers: local, choose: ["/data/mine.nii.gz", undefined] });
    await (await show(w)).press("Run…");
    expect(w.asked[0]).toMatchObject({ mode: "open", find: { name: "mine.nii.gz", size: 7 } });
    expect(w.asked[1]).toMatchObject({ mode: "save" });
    expect(w.runner.start).not.toHaveBeenCalled();
  });

  it("will not run on an image read from the web, and says what to do", async () => {
    const p = await show(world({ layers: [{ name: "far", type: "image", sources: ["zarr3://https://example.org/a.ome.zarr"] }] }));
    expect(p.button("Run…")!.disabled).toBe(true);
    expect(p.text()).toContain("Save it here first");
  });

  it("asks which way a store points before a tool that must know", async () => {
    const w = world({ layers: [{ name: "b", type: "image", sources: ["zarr3://http://127.0.0.1:8765/stores/abc/b.ome.zarr"] }], choose: ["/data/b_regions.ome.zarr"] });
    const p = await show(w);
    expect(p.button("Run…")!.disabled).toBe(true);
    for (const [axis, way] of [["z", "S"], ["y", "P"], ["x", "R"]]) await p.pick(`Axis ${axis} points`, way);
    await p.press("Run…");
    expect(w.runner.start).toHaveBeenCalledWith("tool", expect.objectContaining({ orientation: "SPR" }));
  });

  it("does not run a tool on a file it cannot read, or on several channels at once, and says what to do", async () => {
    const p = await show(world({ layers: [{ name: "c", type: "image", sources: ["zarr3://http://h/local/a88/cells3d.tif/"] }] }));
    expect(p.button("Run…")!.disabled).toBe(true);
    expect(p.text()).toContain("not .tif");
    const w = world({ layers: [{ name: "b", type: "image", sources: ["zarr3://http://127.0.0.1:8765/stores/abc/b.ome.zarr"] }] });
    (w.ctx.viewer as { layerTransform: unknown }).layerTransform = () => ({ input: { names: ["c'", "z", "y", "x"], bounds: { lower: [0, 0, 0, 0], upper: [2, 9, 9, 9] } } });
    const q = await show(w);
    expect(q.button("Run…")!.disabled).toBe(true);
    expect(q.text()).toContain("has 2 channels");
  });

  it("does not run a tool that is out of order or with a wrong number", async () => {
    const p = await show(world({ tools: { tools: [{ ...TOOL, problem: "The program is no longer there" }], offered: [], why: null } }));
    expect(p.button("Run…")!.disabled).toBe(true);
    const q = await show(world());
    await q.type("Rounds", "50");
    expect(q.text()).toContain("Rounds: from 1 to 9");
    expect(q.button("Run…")!.disabled).toBe(true);
  });

  it("says why the runner refused, and why a run failed", async () => {
    const p = await show(world({ choose: ["/data/x.nii.gz"], refuse: "x.nii.gz exists already" }));
    await p.press("Run…");
    expect(p.text()).toContain("exists already");
    const w = world({ choose: ["/data/x.nii.gz"] });
    const q = await show(w);
    await q.press("Run…");
    w.now(job("failed", { message: "out of memory" }));
    w.end(job("failed", { message: "out of memory" }));
    await settle();
    expect(w.ctx.ui.toast).toHaveBeenCalledWith("Brain regions failed: out of memory", "error");
    await q.press("Take off");
    expect(q.text()).not.toContain("out of memory");
  });

  it("keeps a run and its result when the panel is closed, and lets go of its listeners", async () => {
    const w = world({ choose: ["/data/t1_regions.nii.gz"] });
    const p = await show(w);
    await p.press("Run…");
    p.off();
    expect(w.listeners()).toBe(0);
    w.end(job("done", { outputs: [{ path: "/data/t1_regions.nii.gz", type: "nifti", show: "labels" }] }));
    await settle();
    expect(w.runner.open).toHaveBeenCalled();
  });
});

it("knows an image here that tools do not read by its ending", () => {
  expect(unreadBy("zarr3://http://127.0.0.1:4931/local/a88/cells3d.tif/")).toBe(".tif");
  expect(unreadBy("zarr3://http://h/local/a88/@1f.dicom/")).toBe(".dicom");
  expect(unreadBy("zarr3://http://h/local/a88/brain.nii.gz/")).toBeUndefined();
  expect(unreadBy("zarr3://http://h/local/a88/a.tif.ome.zarr/")).toBeUndefined();
});
