/**
 * Bending with a tool of this computer: what the runner is asked, where the
 * warp it writes then lies in the views, what is said of the marked pairs,
 * and what is missing when there is nothing to bend with.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledTool, InstalledTools, RunnerJob } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { placedWarp, PointMover, readWarpBlob, warpBlob } from "@ngplatform/sdk/warps";
import { apply4, invert4, type Mat4, type Vec3 } from "../fit.js";
import { type FitHost, Fits, pairsText, startOf } from "../fit_panel.js";
import { Warps } from "../warp_panel.js";
import { readWarp } from "../warps.js";
import { FIXED, lps, minus, nifti, truth } from "./warp_samples.js";

const tool = (name: string, how: string, more: Partial<InstalledTool> = {}): InstalledTool => ({ name, title: name.toUpperCase(), problem: null, how, about: "Bends.", settings: { detail: { title: "Detail", type: "choice", choices: ["quick", "fine"], default: "quick" }, rounds: { title: "Rounds", type: "int", default: 2, low: 1, high: 9 } }, ...more });
const TOOLS: InstalledTools = { tools: [tool("synthseg", "whole"), tool("ants-fit", "fit"), tool("chunkreg-fit", "fit", { can_use_card: true }), tool("ants-template", "template")], offered: [], why: null };
/** Where the views show the two images: turned, moved and stretched from where their files say. */
const M = Float64Array.from([0, -1.1, 0, 12, 0.9, 0, 0, -7, 0, 0.1, 1, 4, 0, 0, 0, 1]);
const F = Float64Array.from([1, 0, 0, 5, 0, 0.8, -0.6, 3, 0, 0.6, 0.8, -2, 0, 0, 0, 1]);
const WARP = nifti((v) => minus(lps(truth(apply4(FIXED, v))), lps(apply4(FIXED, v))));
/** Places inside the image that stays, in its file. */
const PLACES = [[10, 20, 15], [3, 5, 9], [15, 8, 4]].map((v) => apply4(FIXED, v));
const viewed = (p: ArrayLike<number>) => apply4(M, truth(apply4(invert4(F), p)));

const IMAGES = [
  { name: "head", type: "image", source: "nifti://http://127.0.0.1:8765/stores/a/head.nii.gz", dataset: "d1" },
  { name: "mni", type: "image", source: "nifti://http://127.0.0.1:8765/stores/b/mni.nii.gz", dataset: "d2" },
];

describe("bending with a tool of this computer", () => {
  let dom: FakeDom;
  beforeEach(() => void (dom = fakeDocument()));
  afterEach(() => dom.restore());

  function setUp(options: { tools?: InstalledTools; paired?: boolean; layers?: typeof IMAGES; choose?: (string | undefined)[]; pairs?: { fixed: Vec3; moving: Vec3 }[]; end?: Partial<RunnerJob> } = {}) {
    const layers = (options.layers ?? IMAGES).map((l) => ({ ...l }));
    const added: any[] = [];
    const hidden = new Set<string>();
    const opened: File[] = [];
    const asked: { title: string; suggested?: string }[] = [];
    const answers = [...(options.choose ?? ["/data/out.nii.gz"])];
    const job = (more: Partial<RunnerJob>) => ({ id: "j1", state: "running", progress: null, message: "", outputs: [], ...more }) as RunnerJob;
    const runner = {
      available: () => options.paired ?? true,
      onChanged: () => () => {},
      tools: vi.fn(async () => options.tools ?? TOOLS),
      pathOf: async (source: string) => `/data/${source.split("/").pop()}`,
      choose: vi.fn(async (o: { title: string }) => (asked.push(o), answers.shift())),
      start: vi.fn(async (_kind: string, _args: Record<string, unknown>) => job({})),
      wait: vi.fn(async (_id: string, on: (j: RunnerJob) => void) => (on(job({ progress: 0.5, message: "Level 2 of 4" })), job({ state: "done", message: "bends by 3 mm", ...options.end }))),
      cancel: vi.fn(async () => {}),
      open: vi.fn(async (path: string, { name }: { name: string }) => (layers.push({ name, type: "image", source: `nifti://http://127.0.0.1:8765/stores/d${path}`, dataset: "d9" }), "d9")),
      read: vi.fn(async (path: string) => new File([WARP], path.split("/").pop()!)),
    };
    const ctx = {
      subscriptions: [],
      runner,
      hosts: { list: () => [{ name: "This computer", info: { gpus: [{ index: 0, name: "NVIDIA X", ok: false }, { index: 1, name: "NVIDIA RTX A6000", ok: true, memoryUsed: 12288, memoryTotal: 49152 }] } }] },
      log: { info: vi.fn(), error: vi.fn() },
      ui: { toast: vi.fn() },
      commands: { invoke: vi.fn(async () => {}) },
      viewer: {
        layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: !hidden.has(l.name), dataset: l.dataset })),
        setLayerVisible: (name: string, on: boolean) => void hidden[on ? "delete" : "add"](name),
        layerSpec: (name: string) => layers.find((l) => l.name === name),
        layerTransform: () => {
          const names = ["x", "y", "z"];
          const side = { names, scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] };
          return { rank: 3, input: side, output: side, matrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
        },
        hasUnit: () => true,
      },
      workspace: {
        local: { open: vi.fn(async (f: File) => (opened.push(f), [{ source: `http://app/local/${f.name}/` }])), locate: () => undefined, sourceFile: async () => undefined, sourceFiles: async () => undefined },
        addLayer: vi.fn((dataset: string, spec: any) => (added.push(spec), layers.push({ name: spec.name, type: "image", source: "x", dataset }), spec.name)),
        removeLayer: vi.fn((name: string) => void layers.splice(layers.findIndex((l) => l.name === name), 1)),
      },
    };
    // The worker's own steps (./warp_worker.ts), here.
    const ask = async (m: any) => {
      if (m.type === "points") {
        const points = Float64Array.from(m.points);
        const one = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        new PointMover(await readWarpBlob(m.warp)).moveAll(points, m.way, one, one);
        return { points };
      }
      const { program, what, field, summary } = await readWarp(m.files);
      const placed = m.place === undefined ? field : placedWarp(field, { moving: Float64Array.from(m.place.moving), fixed: Float64Array.from(m.place.fixed) });
      return { program, what, summary, size: placed.size, spacing: placed.spacing, warp: warpBlob(placed) };
    };
    const warps = new Warps(ctx as never, () => ({ ask, dispose: () => {} }) as never);
    const warpPart = warps.render();
    const host: FitHost & { look: ReturnType<typeof vi.fn> } = {
      layer: () => layers.find((l) => l.name === "head")?.name,
      stays: () => layers.find((l) => l.name === "mni")?.name,
      images: () => layers.filter((l) => l.type === "image" && !l.name.includes("(warped")).map((l) => l.name),
      place: (name): Mat4 | undefined => (name === "head" ? M : F),
      pairs: () => options.pairs ?? [],
      look: vi.fn(),
    };
    const fits = new Fits(ctx as never, warps, host);
    const { element } = fits.render();
    document.body.append(element);
    const press = (label: string) => dom.find<HTMLButtonElement>(element, "button", label);
    return { ctx, runner, fits, element, press, asked, added, hidden, opened, host, warpPart, layers, settled: () => vi.waitFor(() => expect(element.textContent).not.toContain("Asking which")) };
  }

  it("begins a fit where the views show the two images", () => {
    const start = Float64Array.from(startOf(M, F));
    for (const p of PLACES) apply4(M, apply4(start, p)).forEach((v, k) => expect(v).toBeCloseTo(apply4(F, p)[k], 9));
  });

  it("asks for the fit by the tool's name, and shows its warp where the two images are", async () => {
    // Marked where the warp takes them, one of them 1 mm off.
    const pairs = PLACES.map((p, i) => ({ fixed: apply4(F, p), moving: viewed(apply4(F, p)).map((v, k) => v + (i === 0 && k === 0 ? 1 : 0)) as Vec3 }));
    const f = setUp({ pairs });
    await f.settled();
    const rounds = f.element.querySelector<HTMLInputElement>('input[aria-label="Rounds"]')!;
    rounds.value = "4";
    dom.fire(rounds, "change");
    f.press("Bend it onto the one that stays…").click();
    await vi.waitFor(() => expect(f.added).toHaveLength(1));
    expect(f.asked[0].suggested).toBe("/data/head_to_mni_warp.nii.gz");
    expect(f.runner.start).toHaveBeenCalledWith("fit", { tool: "ants-fit", moving: "/data/head.nii.gz", fixed: "/data/mni.nii.gz", output: "/data/out.nii.gz", start: startOf(M, F), settings: { rounds: 4 } });
    expect(f.added[0]).toMatchObject({ name: "head (warped)", source: { transformSource: "http://app/local/out.nii.gz.vwarp/", prependTransform: true } });
    const mover = new PointMover(await readWarpBlob(f.opened[0]));
    for (const p of PLACES.map((q) => apply4(F, q))) mover.toMoving(p).forEach((v, k) => expect(v).toBeCloseTo(viewed(p)[k], 3));
    await vi.waitFor(() => expect(f.element.textContent).toContain("head (warped): bends by 3 mm."));
    expect(f.element.textContent).toContain("Your 3 pairs, which the fit did not use, were ");
    expect(f.element.textContent).toMatch(/are now 0\.00 mm \(medians; 3 of 3 are nearer, the farthest is 1\.00 mm\)/);
    expect(f.host.look).toHaveBeenCalledWith("head (warped)");
    // It is the warp of "Warp file" too, for the labels and tracts that go with the image; the image itself is done.
    expect(f.warpPart.element.textContent).toContain("99 in 100 places by less than");
    expect(Array.from(f.warpPart.element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).some((b) => b.checked)).toBe(false);
    f.press("Take off again").click();
    expect(f.layers.map((l) => l.name)).toEqual(["head", "mni"]);
    expect(f.element.textContent).not.toContain("bends by 3 mm");
  });

  it("asks once a visit where a file opened in the browser is", async () => {
    const f = setUp({ choose: ["/data/my/head.nii.gz", "/data/w.nii.gz", "/data/w2.nii.gz"] });
    f.runner.pathOf = async (source: string) => (source.includes("head") ? (undefined as never) : "/data/mni.nii.gz");
    f.layers[0].source = "nifti://http://127.0.0.1:8765/stores/c/head.nii.gz";
    await f.settled();
    await f.fits.bend();
    await f.fits.bend();
    expect(f.asked.map((a) => a.title)).toEqual(["Where is head?", "Where the warp goes", "Where the warp goes"]);
    expect(f.runner.start.mock.calls.map(([, a]) => a.moving)).toEqual(["/data/my/head.nii.gz", "/data/my/head.nii.gz"]);
  });

  it("offers the processor and the cards that work, for a tool that can use one", async () => {
    const f = setUp();
    await f.settled();
    expect(f.element.querySelector('select[aria-label="Runs on"]')).toBeNull();
    const which = f.element.querySelector<HTMLSelectElement>('select[aria-label="Tool"]')!;
    which.value = "chunkreg-fit";
    dom.fire(which, "change");
    const where = f.element.querySelector<HTMLSelectElement>('select[aria-label="Runs on"]')!;
    expect(where.textContent).toBe("The processorCard 1: RTX A6000, 12 of 48 GB in use");
    where.value = "1";
    dom.fire(where, "change");
    await f.fits.bend();
    expect(f.runner.start.mock.calls[0][1]).toMatchObject({ tool: "chunkreg-fit", cards: ["1"] });
  });

  it("makes a template in the views' space, then shows each image bent onto it", async () => {
    const f = setUp({ choose: ["/data/group.nii.gz", "/data/group2.nii.gz"] });
    await f.settled();
    await f.fits.average();
    expect(f.runner.start).toHaveBeenCalledWith("template", { tool: "ants-template", images: ["/data/head.nii.gz", "/data/mni.nii.gz"], output: "/data/group.nii.gz", starts: [Array.from(invert4(M)), Array.from(invert4(F))], settings: {} });
    expect(f.runner.open).toHaveBeenCalledWith("/data/group.nii.gz", { name: "group", show: "image" });
    f.press("Show each image bent").click();
    await vi.waitFor(() => expect(f.added).toHaveLength(2));
    expect(f.runner.read.mock.calls.map(([p]) => p)).toEqual(["/data/group_warps/01_head_warp.nii.gz", "/data/group_warps/02_mni_warp.nii.gz"]);
    const mover = new PointMover(await readWarpBlob(f.opened[0]));
    for (const p of PLACES) mover.toMoving(p).forEach((v, k) => expect(v).toBeCloseTo(apply4(M, truth(p))[k], 3));
    // The images as they were are hidden meanwhile, not left shining through.
    await vi.waitFor(() => expect(f.press("Take off again")).toBeDefined());
    expect([...f.hidden]).toEqual(["head", "mni"]);
    f.press("Take off again").click();
    expect([...f.hidden]).toEqual([]);
    // The average is no image of the next one.
    await f.fits.average();
    expect(f.runner.start.mock.calls.at(-1)![1].images).toEqual(["/data/head.nii.gz", "/data/mni.nii.gz"]);
  });

  it("says why it cannot, and leaves the scene alone when it fails or is cancelled", async () => {
    const reason = async (options: Parameters<typeof setUp>[0]) => {
      const f = setUp(options);
      await f.settled();
      const text = f.element.textContent!;
      f.element.remove();
      return text;
    };
    expect(await reason({ paired: false })).toContain("None is paired");
    expect(await reason({ tools: { tools: [], offered: [{ name: "ants-fit", title: "ANTs", how: "fit" }, { name: "synthseg", title: "SynthSeg", how: "whole" }], why: null } })).toMatch(/Add one at a terminal.*ANTspython -m ngplatform_runner tools add ants-fitLook again/);
    expect(await reason({ tools: { tools: [], offered: [], why: "no block runner" } })).toContain("no block runner");
    expect(await reason({ layers: [IMAGES[0]] })).toContain("Open the image it should match.");
    expect(await reason({ layers: [{ ...IMAGES[0], source: "zarr://https://a/head.ome.zarr" }, IMAGES[1]] })).toContain("“head”: This image is read from the web");
    expect(await reason({ layers: [{ ...IMAGES[0], type: "segmentation" }, IMAGES[1]] })).toContain("“head” is not an image");
    expect(await reason({ tools: { ...TOOLS, tools: [tool("x", "fit", { needs_card: true, problem: "its program moved" })] } })).toContain("its program moved");

    const failed = setUp({ end: { state: "failed", message: "out of memory" } });
    await failed.settled();
    await failed.fits.bend();
    expect(failed.element.textContent).toContain("ANTS-FIT failed: out of memory");
    for (const f of [failed, setUp({ end: { state: "cancelled" } }), setUp({ choose: [undefined] })]) {
      await f.settled();
      await f.fits.bend();
      expect(f.added).toEqual([]);
    }
  });

  it("counts the pairs that came nearer", () => {
    expect(pairsText([4], [1])).toBe("Your pair, which the fit did not use, was 4.00 mm apart and is now 1.00 mm.");
    expect(pairsText([4, 12, 2], [1, 3, 2.5])).toBe("Your 3 pairs, which the fit did not use, were 4.00 mm apart and are now 2.50 mm (medians; 2 of 3 are nearer, the farthest is 3.00 mm).");
  });
});
