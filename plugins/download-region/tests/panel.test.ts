/**
 * Download region's panel, against a context with only what it uses: a box
 * lined up with a section, what each voxel size costs shown before Download
 * can be pressed, a size too large and the one offered instead, upright
 * voxels, and what is said of a save (done, cancelled, failed, incomplete).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerTransform, PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { boxBetween } from "@ngplatform/sdk/boxes";
import { type FakeDom, fakeDocument, fakePanel, fakeViewTools, fakeJobs, fakeSelection, fakeBoxes } from "@ngplatform/sdk/testing";
import { MAX_DOWNLOAD } from "../cost.js";
import { DownloadRegion, type RegionWorker, type Saved, sectionNames } from "../plugin.js";
import type { CostRequest, Opened, SaveRequest } from "../region_worker.js";

const MM = 1e-3;
const ONE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Voxels of 0.02, 0.04 and 0.08 mm; 800, 400 and 200 of them a side (16 mm). */
const OPENED: Opened = {
  window: [0, 100],
  levels: [0.02, 0.04, 0.08].map((s) => ({ size: [16 / s, 16 / s, 16 / s], voxelToRas: Float64Array.from([s, 0, 0, s / 2, 0, s, 0, s / 2, 0, 0, s, s / 2, 0, 0, 0, 1]), type: "uint16" })),
};

let dom: FakeDom;
beforeEach(() => {
  vi.useFakeTimers();
  dom = fakeDocument();
});
afterEach(() => {
  dom.restore();
  vi.useRealTimers();
});

/** Views 400 x 300 px, 20 px a mm, about the position: the first x across and y down, the second x across and z down. */
function view(right: number[], down: number[], left: number, position: number[]): ViewPanelInfo {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => ({ left, top: 0, right: left + 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
  const along = (p: ArrayLike<number>, d: number[]) => d.reduce((s, v, k) => s + v * (p[k] - position[k]) * 20, 0);
  return { kind: "2d", element, project: (p) => ({ x: 200 + along(p, right), y: 150 + along(p, down), depth: 0 }) };
}

type Request = { type: string } & Partial<CostRequest> & Partial<SaveRequest>;

async function open(options: { download?: (level: number) => number; save?: (r: Request, signal?: AbortSignal) => Promise<unknown>; views?: number; source?: string; local?: boolean } = {}) {
  const position = [8, 8, 8];
  let state: unknown;
  const heard = new Set<() => void>();
  const rendered = new Set<() => void>();
  const asked: Request[] = [];
  const views = fakeViewTools({ centre: () => position });
  const panels = [view([1, 0, 0], [0, 1, 0], 0, position), view([1, 0, 0], [0, 0, 1], 400, position)].slice(0, options.views ?? 1);
  const settings = new Map<string, unknown>();
  const toast = vi.fn();
  const panel = fakePanel();
  const boxes = fakeBoxes();
  const names = ["x", "y", "z"];
  const space = { names, scales: [MM, MM, MM], units: ["m", "m", "m"] };
  const transform = { rank: 3, input: space, output: space, matrix: Float64Array.from(ONE), defaultMatrix: Float64Array.from(ONE) } as unknown as LayerTransform;
  const parts: Record<string, unknown> = { dimensions: { x: [MM, "m"], y: [MM, "m"], z: [MM, "m"] }, position };
  const ctx = {
    views,
    boxes: boxes.boxes,
    viewer: {
      layers: () => [{ name: "heart", type: "image", visible: true }],
      layerSpec: () => ({ type: "image", source: options.source ?? "zarr://https://data.test/heart.ome.zarr" }),
      layerTransform: () => transform,
      getState: () => parts,
      statePart: (key: string) => parts[key],
      panels: () => panels,
      onRendered: (f: () => void) => (rendered.add(f), () => rendered.delete(f)),
      onLayersChanged: () => () => {},
    },
    state: { get: () => state, set: (v: unknown) => ((state = JSON.parse(JSON.stringify(v))), heard.forEach((f) => f())), onChanged: (f: () => void) => (heard.add(f), () => heard.delete(f)) },
    settings: { get: (k: string) => settings.get(k), set: (k: string, v: unknown) => settings.set(k, v) },
    workspace: { ...fakeSelection().workspace, local: { locate: () => (options.local ? { writable: false } : undefined) }, computed: { pipelineOf: () => undefined } },
    ui: { toast, showPanel: vi.fn(), ...panel.ui },
    commands: { invoke: vi.fn() },
    log: { info: vi.fn(), error: vi.fn() },
    jobs: fakeJobs().jobs,
    subscriptions: [] as (() => void)[],
  };
  const worker: RegionWorker = {
    request: async <T>(message: object, _progress?: unknown, signal?: AbortSignal) => {
      const r = message as Request;
      asked.push(r);
      if (r.type === "open") return OPENED as T;
      if (r.type === "cost") return { cost: { file: r.bytes, download: r.local ? 0 : (options.download?.(r.level!) ?? 5 * 2 ** 20), held: 0 } } as T;
      return (await (options.save?.(r, signal) ?? Promise.resolve({ unread: false, bytes: new Uint8Array(4) }))) as T;
    },
    dispose: vi.fn(),
  };
  const tool = new DownloadRegion(ctx as unknown as PlatformContext, () => worker);
  const host = dom.host();
  const close = tool.render(host);
  const settle = () => vi.advanceTimersByTimeAsync(400);
  await settle();
  const radios = () => [...host.querySelectorAll("input")].filter((i) => i.getAttribute("type") === "radio") as HTMLInputElement[];
  const pick = async (value: string) => {
    dom.check(radios().find((i) => i.value === value)!, true);
    await settle();
  };
  const press = async (text: string) => {
    dom.find(host, "button", text).click();
    await settle();
  };
  return { tool, host, close, ctx, boxes, panel, toast, asked, views, settle, radios, pick, press, saved: () => state as Saved, text: () => dom.text(host), chosen: () => radios().find((r) => r.checked)!.value, go: () => dom.find(host, "button", "Download…") as unknown as HTMLButtonElement };
}

describe("the panel", () => {
  it("lines a box up with the section, and shows both sizes before anything can start", async () => {
    const p = await open();
    // Shown, though not in the workspace yet: opening the panel changes nothing there.
    expect(p.saved()).toBeUndefined();
    const { box } = p.tool["saved"];
    // The view shows 20 x 15 mm, more than the image across (16) and less than nine tenths of it down.
    expect(box!.size.map((v) => Number(v.toFixed(6)))).toEqual([16, 13.5, 1.35]);
    expect(box!.axes).toEqual([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    expect(p.text()).toContain("5 MB");
    // A pixel is 0.05 mm: the 0.04 mm level is nearest. Its thickness is an odd number of slices.
    expect(p.chosen()).toBe("1");
    expect(p.text()).toContain("400 × 338 × 33 voxels");
    expect(p.go().disabled).toBe(false);
    expect(p.asked.filter((r) => r.type === "cost").map((r) => r.level)).toEqual([1, 0, 2]);
    p.close();
  });

  it("keeps its box in the views only while it is the tool on screen, and in the workspace once it is changed", async () => {
    const p = await open();
    expect(p.views.shapes.size).toBe(1);
    p.panel.show(false);
    expect(p.views.shapes.size).toBe(0);
    p.panel.show(true);
    expect(p.views.shapes.size).toBe(1);
    expect(p.saved()).toBeUndefined();
    await p.pick("2");
    expect(p.saved().box).toBeDefined();
    expect(p.saved().level).toBe(2);
    p.close();
  });

  it("takes a box drawn elsewhere, turned or not, and offers its own once it is set", async () => {
    const p = await open();
    expect(p.boxes.offered()).toEqual([]);
    const s = Math.SQRT1_2;
    p.boxes.there.push(
      { ...boxBetween("a", "Tumour", [4, 5, 6], [8, 7, 10]), from: "marks" },
      { id: "b", name: "Tilted", from: "marks", centre: [8, 8, 8], axes: [[2 * s, 2 * s, 0], [-s, s, 0], [0, 0, -1]] },
    );
    const use = async (name: string) => {
      await p.press("Use a box…");
      [...p.host.querySelectorAll<HTMLButtonElement>("button.box-pick")].find((b) => dom.text(b).startsWith(name))!.click();
      await p.settle();
    };
    await use("Tumour");
    expect(p.saved().box).toEqual({ centre: [6, 6, 8], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], size: [4, 2, 4] });
    expect(p.tool.shared()).toEqual([{ id: "download-region", name: "The part to save", centre: [6, 6, 8], axes: [[2, 0, 0], [0, 1, 0], [0, 0, 2]] }]);
    await use("Tilted");
    const { box, values } = p.saved();
    expect(values).toBe("tilted");
    expect(box!.size.map((v) => Number(v.toFixed(6)))).toEqual([4, 2, 2]);
    // Its third direction is turned round, so that the file is not mirrored.
    expect(box!.axes[2].map((v) => v + 0)).toEqual([0, 0, 1]);
    p.close();
  });

  it("cannot start until the size is known", async () => {
    const p = await open();
    await p.pick("2");
    p.tool.lineUp();
    expect(p.go().disabled).toBe(false);
    dom.type(p.host.querySelectorAll("input")[2] as never, "0.5");
    expect(p.go().disabled).toBe(true);
    await p.settle();
    expect(p.go().disabled).toBe(false);
    p.close();
  });

  it("starts at the finest voxel size that fits, and offers it when a larger one is chosen", async () => {
    const p = await open({ download: (level) => (level < 2 ? MAX_DOWNLOAD + 1 : 1000) });
    expect(p.chosen()).toBe("2");
    await p.pick("0");
    expect(p.go().disabled).toBe(true);
    expect(p.text()).toMatch(/Too large at 20 µm: a download of 2.0 GB, past the 2.0 GB one save may take/);
    await p.press("Use 80 µm");
    expect(p.chosen()).toBe("2");
    expect(p.go().disabled).toBe(false);
    p.close();
  });

  it("warns when the download is large though the file is small", async () => {
    const p = await open({ download: () => 2 ** 30 });
    expect(p.text()).toMatch(/The download is \d+ times the file/);
    p.close();
  });

  it("names each section when there are several, and lines up with the one pressed", async () => {
    const p = await open({ views: 2 });
    await p.press("Right");
    expect(p.saved().box!.axes[1]).toEqual([0, 0, 1]);
    // Into the screen: across x, down z is along minus y.
    expect(p.saved().box!.axes[2]).toEqual([0, -1, 0]);
    p.close();
  });

  it("sets a turned box upright for original voxels, and back to tilted when it is turned", async () => {
    const p = await open();
    const [name] = [...p.views.shapes.keys()];
    const shape = p.views.shapes.get(name) as { centre: number[]; axes: number[][]; onChange(v: object, done: boolean): void };
    const c = Math.cos(0.3);
    const s = Math.sin(0.3);
    const turn = (a: number[]) => [c * a[0] - s * a[1], s * a[0] + c * a[1], a[2]];
    shape.onChange({ centre: shape.centre, axes: shape.axes.map(turn), change: { kind: "turn", axis: [0, 0, 1], angle: 0.3, about: shape.centre } }, true);
    await p.settle();
    expect(p.saved().box!.axes[0][1]).toBeCloseTo(s, 9);
    await p.pick("upright");
    expect(p.saved().box!.axes[0]).toEqual([1, 0, 0]);
    expect(p.asked.filter((r) => r.type === "cost").pop()!.nearest).toBe(true);
    shape.onChange({ centre: shape.centre, axes: shape.axes.map(turn), change: { kind: "turn", axis: [0, 0, 1], angle: 0.3, about: shape.centre } }, true);
    expect(p.saved().values).toBe("tilted");
    p.close();
    // The box is in the views only while the panel is open.
    expect(p.views.shapes.size).toBe(0);
  });

  it("says why an image cannot be saved from, and that one here downloads nothing", async () => {
    const p = await open({ source: "brainmaps://project:data" });
    expect(p.text()).toContain("this one is stored another way");
    p.close();
    const q = await open({ local: true, download: () => 0 });
    expect(q.text()).toContain("none");
    expect(q.go().disabled).toBe(false);
    q.close();
  });
});

describe("a save", () => {
  it("says what was saved, or that pieces are missing", async () => {
    const whole = await open();
    await whole.press("Download…");
    expect(whole.toast).toHaveBeenCalledWith("Saved heart_region_40um.nii: 400 × 338 × 33 voxels of 40 µm.");
    const request = whole.asked.find((r) => r.type === "save")!;
    expect(request).toMatchObject({ level: 1, format: "nii", nearest: false });
    whole.close();
    const holed = await open({ save: async () => ({ unread: true, bytes: new Uint8Array(4) }) });
    await holed.press("Download…");
    expect(holed.toast.mock.calls[0][0]).toMatch(/Incomplete/i);
    expect(holed.toast.mock.calls[0][1]).toBe("error");
    holed.close();
  });

  it("can be stopped, and says so when the connection is lost", async () => {
    const p = await open({
      save: (_r, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))),
    });
    await p.press("Download…");
    expect(p.go().disabled).toBe(true);
    await p.press("Stop");
    expect(p.toast).not.toHaveBeenCalled();
    expect(p.go().disabled).toBe(false);
    p.close();
    const q = await open({ save: async () => Promise.reject(new Error("the connection was lost")) });
    await q.press("Download…");
    expect(q.toast).toHaveBeenCalledWith("Nothing was saved: the connection was lost", "error", expect.objectContaining({ label: "Retry" }));
    q.close();
  });
});

it("names sections by where they are", () => {
  expect(sectionNames([{ left: 0, top: 0 }])).toEqual([undefined]);
  expect(sectionNames([{ left: 0, top: 0 }, { left: 500, top: 0 }, { left: 0, top: 400 }])).toEqual(["Top left", "Top right", "Bottom left"]);
  expect(sectionNames([{ left: 0, top: 0 }, { left: 300, top: 0 }, { left: 600, top: 0 }])).toEqual(["Left", "Middle", "Right"]);
});
