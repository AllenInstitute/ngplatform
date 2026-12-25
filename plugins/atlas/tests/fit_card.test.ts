/**
 * The card that fits an atlas to a brain, against a runner and a scene that
 * hold only what it uses: the atlas opened with its names, image and regions
 * moved together, the fit begun where the two are shown, and the regions
 * brought to where the brain is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledTool, LayerTransform, RunnerJob } from "@ngplatform/sdk";
import { apply4, invert4, type Mat4, multiply4 } from "@ngplatform/sdk/mat4";
import { type FakeDom, fakeDocument, fakeJobs } from "@ngplatform/sdk/testing";
import { FitCard, voxelText } from "../fit_card.js";
import { moved, movedTo } from "../places.js";

const ATLAS = { id: "allen_mouse_10um", title: "allen mouse", species: "Mus musculus", voxel_um: [10, 10, 10], image: "/state/a/allen_mouse_image.ome.zarr", regions: "/state/a/allen_mouse_regions.ome.zarr", names: true, cite: "Wang et al 2020" };
const NAMES = "identifier,parent_identifier,annotation_value,name,abbreviation,color_hex_triplet,root_identifier_path\n997,,997,root,root,#FFFFFF,[997]\n382,997,382,Field CA1,CA1,#7ED04B,\"[997, 382]\"\n";
const TOOL = { name: "ants-fit", title: "ANTs", problem: null, how: "fit", about: "Bends.", settings: {} } as unknown as InstalledTool;
/** Where the brain is shown: turned and moved from where its file says. */
const BRAIN = Float64Array.from([0, -1, 0, 4, 1, 0, 0, -2, 0, 0, 1, 7, 0, 0, 0, 1]);
/** The move the aligner finds. */
const FOUND = Float64Array.from([1.1, 0, 0, 3, 0, 0.9, 0, -5, 0, 0.1, 1, 2, 0, 0, 0, 1]);

/** A store's transform: its axes z, y, x at `um`, as OME-Zarr is read. */
function transform(um: number): LayerTransform {
  const names = ["z", "y", "x"];
  const m = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { rank: 3, input: { names, scales: [um * 1e-6, um * 1e-6, um * 1e-6], units: ["m", "m", "m"] }, output: { names, scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] }, matrix: m, defaultMatrix: Float64Array.from(m) } as unknown as LayerTransform;
}

const near = (a: ArrayLike<number>, b: ArrayLike<number>) => Array.from(a).forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));

describe("fitting an atlas to a brain", () => {
  let dom: FakeDom;
  beforeEach(() => void (dom = fakeDocument()));
  afterEach(() => dom.restore());

  async function setUp(options: { ok?: boolean; atlases?: (typeof ATLAS)[]; old?: string[]; fail?: string; brain?: string } = {}) {
    const layers: { name: string; type: string; source: string; dataset: string; visible: boolean; table?: string; t: LayerTransform }[] = [];
    const add = (name: string, type: string, source: string, um: number) => (layers.push({ name, type, source, dataset: `d-${name}`, visible: true, t: transform(um) }), `d-${name}`);
    const of = (name: string) => layers.find((l) => l.name === name);
    add("brain", "image", options.brain ?? "zarr3://http://127.0.0.1:8765/stores/b/brain.ome.zarr/", 25);
    of("brain")!.t.matrix.set(movedTo(of("brain")!.t, BRAIN)!);
    const paths: Record<string, string> = { brain: "/data/brain.ome.zarr", "allen mouse": ATLAS.image, "allen mouse regions": ATLAS.regions };
    const job = (more: Partial<RunnerJob>) => ({ id: "j", state: "running", progress: null, message: "", outputs: [], ...more }) as RunnerJob;
    const runner = {
      available: () => true,
      onChanged: () => () => {},
      tools: async () => ({ tools: [TOOL], offered: [], why: null }),
      atlases: vi.fn(async () => ({ atlases: options.atlases ?? [ATLAS], old: options.old ?? [] })),
      atlasNames: vi.fn(async () => NAMES),
      pathOf: async (source: string) => paths[layers.find((l) => l.source === source)!.name],
      choose: vi.fn(async (o: { suggested?: string }) => o.suggested),
      start: vi.fn(async (kind: string, _args: Record<string, unknown>) => job({ id: kind })),
      wait: vi.fn(async (id: string) => job(id === options.fail ? { state: "failed", message: "out of memory" } : { state: "done", message: id === "fit" ? "bends by 0.4 mm" : "written" })),
      cancel: vi.fn(),
      open: vi.fn(async (path: string, o: { name: string; show: string }) => add(o.name, o.show === "labels" ? "segmentation" : "image", `zarr3://http://127.0.0.1:8765/stores/${layers.length}/${path.split("/").pop()}/`, 10)),
    };
    const viewer = {
      layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: l.visible, dataset: l.dataset, sources: [l.source] })),
      layerSpec: (name: string) => of(name) && { source: of(name)!.source },
      layerTransform: (name: string) => of(name)?.t,
      setLayerTransform: vi.fn((name: string, m: Float64Array) => void (of(name)!.t = { ...of(name)!.t, matrix: Float64Array.from(m) })),
      setLayerVisible: (name: string, on: boolean) => void (of(name)!.visible = on),
      hasUnit: () => true,
      lookupTables: { of: (name: string) => of(name)?.table, apply: async (name: string, url: string) => void (of(name)!.table = url) },
    };
    const ctx = { runner, jobs: fakeJobs().jobs, viewer, hosts: { list: () => [] }, ui: { toast: vi.fn() }, commands: { invoke: vi.fn() }, workspace: { local: { locate: () => undefined, sourceFile: async () => undefined } } };
    const result = { ok: options.ok ?? true, failure: options.ok === false ? "unrelated" : undefined, move: FOUND, turned: 90.2, shifted: 6.16, scale: 0.99, overlap: 0.9, repeat: 0.01, rival: 0 };
    const request = vi.fn(async (_message: unknown) => ({ result, levels: {} }));
    const choose = vi.fn();
    const fit = new FitCard(ctx as never, { choose }, () => ({ request, dispose: () => {} }) as never);
    const element = fit.render() as HTMLDetailsElement;
    document.body.append(element);
    fit.sync();
    expect(runner.atlases).not.toHaveBeenCalled();
    element.open = true;
    fit.sync();
    await vi.waitFor(() => expect(element.textContent).not.toContain("Asking which"));
    return { fit, element, runner, viewer, request, choose, layers, of, ctx, add, press: (label: string) => dom.find<HTMLButtonElement>(element, "button", label) };
  }

  it("opens the atlas with its names, aligns image and regions together, fits, and shows the regions where the brain is", async () => {
    const f = await setUp();
    expect(f.element.textContent).toContain("Mus musculus. Cite: Wang et al 2020");
    f.press("Open the atlas").click();
    await vi.waitFor(() => expect(f.choose).toHaveBeenCalledWith("allen mouse regions"));
    expect(f.of("allen mouse regions")!.table).toMatch(/^lut:\/\/inline\/allen%20mouse\//);
    await vi.waitFor(() => expect(f.press("Align it to the brain").disabled).toBe(false));

    await f.fit.align();
    expect(f.request.mock.calls[0][0]).toMatchObject({ type: "align", model: "affine", near: false, fixed: { move: Array.from(moved(f.of("brain")!.t)!) } });
    expect(f.element.textContent).toContain("Aligned: turned by 90°, moved by 6.2 mm, 0.99 times its size.");
    for (const name of ["allen mouse", "allen mouse regions"]) near(moved(f.of(name)!.t)!, FOUND);
    expect(moved(f.of("brain")!.t)![3]).toBeCloseTo(4, 9);

    f.press("Fit it, and write the regions…").click();
    await vi.waitFor(() => expect(f.choose).toHaveBeenLastCalledWith("brain_allen_mouse_regions"));
    const [[first, fitted], [second, brought]] = f.runner.start.mock.calls;
    expect([first, second]).toEqual(["fit", "bring"]);
    expect(fitted).toMatchObject({ tool: "ants-fit", moving: ATLAS.image, fixed: "/data/brain.ome.zarr", output: "/data/brain_allen_mouse_regions_warp.nii.gz" });
    // The start takes a place of the brain's file to the atlas's file: both are shown at the same place.
    const p = [1, 2, 3] as [number, number, number];
    near(apply4(FOUND, apply4(Float64Array.from(fitted.start as number[]) as Mat4, p)), apply4(BRAIN, p));
    expect(brought).toEqual({ warp: "/data/brain_allen_mouse_regions_warp.nii.gz", image: ATLAS.regions, like: "/data/brain.ome.zarr", output: "/data/brain_allen_mouse_regions.ome.zarr", labels: true, voxel_um: expect.closeTo(10, 6) });
    const made = f.of("brain_allen_mouse_regions")!;
    near(moved(made.t)!, BRAIN);
    expect(made.table).toBe(f.of("allen mouse regions")!.table);
    expect(f.layers.filter((l) => l.visible).map((l) => l.name)).toEqual(["brain", "brain_allen_mouse_regions"]);
    await vi.waitFor(() => expect(f.element.textContent).toContain("bends by 0.4 mm"));
    expect(f.element.textContent).toContain("Look at its borders on the brain before using it");
  });

  it("moves nothing when the images cannot be matched, and adds nothing when a step fails", async () => {
    const f = await setUp({ ok: false, fail: "bring" });
    await f.fit.open();
    await f.fit.align();
    expect(f.element.textContent).toContain("Not aligned: the brightness of one says almost nothing about the other's");
    expect(f.viewer.setLayerTransform).not.toHaveBeenCalled();
    f.press("Fit it, and write the regions…").click();
    await vi.waitFor(() => expect(f.element.textContent).toContain("Writing the regions failed: out of memory"));
    expect(f.layers.map((l) => l.name)).toEqual(["brain", "allen mouse", "allen mouse regions"]);
    expect(f.of("allen mouse")!.visible).toBe(true);
  });

  it("writes a NIfTI for a NIfTI brain, on its own voxels", async () => {
    const f = await setUp({ brain: "nifti://http://127.0.0.1:8765/stores/b/brain.nii.gz" });
    f.runner.pathOf = async (source: string) => (source.startsWith("nifti") ? "/data/brain.nii.gz" : source.includes("regions") ? ATLAS.regions : ATLAS.image);
    await f.fit.open();
    f.press("Fit it, and write the regions…").click();
    await vi.waitFor(() => expect(f.runner.start).toHaveBeenCalledTimes(2));
    expect(f.runner.start.mock.calls[1][1]).toEqual({ warp: "/data/brain_allen_mouse_regions_warp.nii.gz", image: ATLAS.regions, like: "/data/brain.nii.gz", output: "/data/brain_allen_mouse_regions.nii.gz", labels: true });
  });

  it("says how to have an atlas when there is none, and takes one already in the scene", async () => {
    const f = await setUp({ atlases: [], old: ["allen_mouse_25um_v1.2"] });
    await vi.waitFor(() => expect(f.element.textContent).toContain("(allen_mouse_25um_v1.2) are in BrainGlobe's former layout"));
    f.add("template", "image", "zarr3://http://127.0.0.1:8765/stores/t/template.ome.zarr/", 10);
    f.add("labels", "segmentation", "zarr3://http://127.0.0.1:8765/stores/l/labels.ome.zarr/", 10);
    f.fit.sync();
    expect(f.element.textContent).not.toContain("former layout");
    expect(f.press("Align it to the brain").disabled).toBe(false);
    expect(voxelText([10, 10, 10])).toBe("10 µm");
    expect(voxelText([10, 10, 25])).toBe("10 × 10 × 25 µm");
    near(multiply4(moved(f.of("brain")!.t)!, invert4(BRAIN)), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  });
});
