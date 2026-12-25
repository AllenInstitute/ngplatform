/**
 * The Filters panel: which images it offers, how a filtered layer is first
 * shown, and the panel itself (drawn into the SDK's stand-in document,
 * against a context holding only what it uses): its empty state, its
 * controls updated in place, adding a view, tuning a selected one in
 * place, and letting go of its listeners.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputedPipeline, LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { boxBetween } from "@ngplatform/sdk/boxes";
import { type FakeDom, fakeDocument, fakeBoxes } from "@ngplatform/sdk/testing";
import { newStep, type Step } from "../pipeline.js";
import { displayOf, plainFailure, plugin, shownRange, sizeText, uniqueName, unfilterable } from "../plugin.js";

/** A source's axes as layerTransform gives them: names, units and extents (bounds from 0). */
const axes = (...a: [string, string, number][]): Pick<LayerTransform, "input"> => ({
  input: { names: a.map((x) => x[0]), units: a.map((x) => x[1]), scales: a.map(() => 1), bounds: { lower: a.map(() => 0), upper: a.map((x) => x[2]) } },
});
const VOLUME = axes(["x", "m", 100], ["y", "m", 100], ["z", "m", 80]);

describe("the images offered", () => {
  it("are 3-D: one channel and one time point, or a singleton axis of either", () => {
    expect(unfilterable(VOLUME)).toBeUndefined();
    expect(unfilterable(axes(["c'", "", 1], ["t", "s", 1], ["z", "m", 10], ["y", "m", 10], ["x", "m", 10]))).toBeUndefined();
    expect(unfilterable({ input: { names: ["x", "y", "z"], units: ["m", "m", "m"], scales: [1, 1, 1] } })).toBeUndefined();
  });

  it("are not 2-D images, channels (RGB among them) or time series, each with why", () => {
    expect(unfilterable(axes(["x", "m", 512], ["y", "m", 512]))).toBe("2-D");
    expect(unfilterable(axes(["x", "m", 512], ["y", "m", 512], ["z", "m", 1]))).toBe("2-D");
    expect(unfilterable(axes(["x", "m", 512], ["y", "m", 512], ["z", "m", 9], ["c^", "", 3]))).toBe("3 channels");
    expect(unfilterable(axes(["t", "s", 12], ["z", "m", 9], ["y", "m", 9], ["x", "m", 9]))).toBe("a time series of 12");
    expect(unfilterable(axes(["x", "m", 9], ["y", "m", 9], ["z", "m", 9], ["t'", "", 5]))).toBe("a time series of 5");
    expect(unfilterable(undefined)).toBe("still loading");
  });
});

describe("a filtered layer is first shown", () => {
  const image = { shader: "#uicontrol invlerp normalized\nvoid main() {}", shaderControls: { normalized: { range: [0, 900] } }, opacity: 0.5 };
  // Opaque, or half of what shows over the image would still be the image.
  const over = { ...image, opacity: 1 };
  it("as the image, when the steps keep its values", () => {
    expect(displayOf([newStep("gaussian"), newStep("median")], image)).toEqual(over);
    expect(displayOf([newStep("sharpen")], image)).toEqual(over);
    expect(displayOf([newStep("dog"), newStep("python")], image)).toEqual(over);
  });

  it("in a range of its own for vesselness and a difference of Gaussians, which are not the image's values", () => {
    expect(displayOf([newStep("gaussian"), newStep("frangi")], image)).toEqual({ opacity: 1, shaderControls: { normalized: { range: [0, 0.3] } } });
    expect(displayOf([newStep("dog")], image)).toEqual({ opacity: 1, shaderControls: { normalized: { range: [64, 192] } } });
    // Edge strength and what is left of the background: as in the preview.
    expect(displayOf([newStep("edges")], image, [0, 70])).toEqual({ opacity: 1, shaderControls: { normalized: { range: [0, 70] } } });
    // With no preview yet, a share of the image's range; with neither, Neuroglancer's own.
    expect(displayOf([newStep("flatten")], image)).toEqual({ opacity: 1, shaderControls: { normalized: { range: [-450, 450] } } });
    expect(displayOf([newStep("edges")], undefined)).toEqual({ opacity: 1 });
  });

  it("as Neuroglancer shows it otherwise: labels, masks", () => {
    expect(displayOf([newStep("threshold")], image)).toBeUndefined();
    expect(displayOf([{ ...newStep("python"), code: "#output uint32 label\n" }], image)).toBeUndefined();
  });

  it("named apart from the other layers", () => {
    expect(uniqueName("a", ["b"])).toBe("a");
    expect(uniqueName("a", ["a", "a 2"])).toBe("a 3");
  });
});

describe("a failure", () => {
  it("is the error and the line of the code it is at, not Python's whole traceback", () => {
    const traceback = 'Traceback (most recent call last):\n  File "<exec>", line 103, in compute\n  File "<python op>", line 4, in apply\nNameError: name \'nothing\' is not defined\n';
    expect(plainFailure(traceback)).toBe("NameError: name 'nothing' is not defined (line 4 of the code)");
    expect(plainFailure("Unexpected response status 503 Service Unavailable")).toBe("Unexpected response status 503 Service Unavailable");
  });
});

describe("the pictures", () => {
  it("are shown in the image's own range: its control, else its shader's", () => {
    const shader = "#uicontrol invlerp normalized(range=[0, 4000])\nvoid main() {}";
    expect(shownRange({ shader })).toEqual([0, 4000]);
    expect(shownRange({ shader, shaderControls: { normalized: { range: [10, 90] } } })).toEqual([10, 90]);
    expect(shownRange({ shader: "void main() {}" })).toBeUndefined();
    expect(shownRange(undefined)).toBeUndefined();
  });

  it("say how large their voxels are, x first", () => {
    expect(sizeText([0.001, 0.001, 0.001])).toBe("1 mm");
    expect(sizeText([4e-8, 4e-9, 4e-9])).toBe("4 nm × 4 nm × 40 nm");
  });
});

interface FakeLayer {
  name: string;
  type: string;
  source: unknown;
  [key: string]: unknown;
}

/**
 * A context with what the panel uses: Neuroglancer's layers (each with its
 * source's axes), patched as patchState does; the computed engine, whose
 * URLs carry their pipeline; the plugin's state; the selection.
 */
function fakeContext() {
  const ng: { layers: FakeLayer[]; selectedLayer?: { layer?: string } } = { layers: [] };
  const transforms = new Map<string, Pick<LayerTransform, "input"> | undefined>();
  let state: unknown;
  const listeners = { layers: new Set<() => void>(), workspace: new Set<() => void>(), state: new Set<() => void>(), computed: new Set<() => void>(), rendered: new Set<() => void>() };
  const on = (set: Set<() => void>) => (f: () => void) => (set.add(f), () => set.delete(f));
  const fire = (set: Set<() => void>) => [...set].forEach((f) => f());
  const pipelines = new Map<string, ComputedPipeline>();
  /** The engine's URL for a pipeline, held until `release` (to ask meanwhile). */
  let hold: Promise<void> | undefined;
  const patches: { quiet: boolean }[] = [];
  const settings = new Map<string, unknown>();
  /** Layers drawn only right of the line, and where it is; and those not drawn. */
  const wiped = new Map<string, number>();
  const hidden = new Set<string>();
  const invoked: string[] = [];
  const panels = new Map<string, (host: HTMLElement) => (() => void) | void>();
  let datasets = 0;
  let added = "";
  const boxes = fakeBoxes();
  const toasts: string[] = [];
  const places = { computers: [] as { name: string; ready: boolean }[], on: undefined as string | undefined, why: undefined as string | undefined, asked: [] as ComputedPipeline[] };
  const ctx = {
    subscriptions: [] as (() => void)[],
    viewer: {
      layers: () => ng.layers.map((l) => ({ name: l.name, type: l.type, visible: l.visible !== false, ready: true, sources: [] })),
      layerSpec: (name: string) => ng.layers.find((l) => l.name === name),
      layerTransform: (name: string) => transforms.get(name),
      onLayersChanged: on(listeners.layers),
      onRendered: on(listeners.rendered),
      panels: () => [],
      getState: () => ng,
      wipeLayer: (name: string, at: number | undefined) => void (at === undefined ? wiped.delete(name) : wiped.set(name, at)),
      hideLayerDrawing: (name: string, on: boolean) => void (on ? hidden.add(name) : hidden.delete(name)),
      patchState: (edit: (ng: unknown) => void, options?: { quiet?: boolean }) => {
        edit(ng);
        patches.push({ quiet: options?.quiet === true });
        fire(listeners.layers);
      },
    },
    workspace: {
      onChanged: on(listeners.workspace),
      selectedLayer: () => ng.selectedLayer?.layer,
      selectLayer: (name: string | undefined) => ((ng.selectedLayer = { layer: name }), fire(listeners.workspace)),
      removeLayer: (name: string) => {
        ng.layers.splice(ng.layers.findIndex((l) => l.name === name), 1);
        fire(listeners.layers);
      },
      addDataset: vi.fn((spec: { source: string; name: string; kind: string }) => {
        const name = uniqueName(spec.name, ng.layers.map((l) => l.name));
        ng.layers.push({ name, type: spec.kind, source: spec.source });
        const id = `d${++datasets}`;
        added = name;
        // As the app does: the layer just added is selected.
        ng.selectedLayer = { layer: name };
        fire(listeners.layers);
        fire(listeners.workspace);
        return id;
      }),
      sceneDatasets: () => [{ id: `d${datasets}`, layers: [{ name: added }] }],
      computed: {
        url: async (p: ComputedPipeline) => {
          await hold;
          const url = `https://app/virtual/ngp/p${pipelines.size}/`;
          pipelines.set(url, structuredClone(p));
          return url;
        },
        pipelineOf: async (source: string) => pipelines.get(source),
        status: () => ({ status: "", computed: 0, dropped: 0, failed: 0, failure: null }),
        onChanged: on(listeners.computed),
        ownPython: (code: string) => code,
        computers: () => places.computers,
        computeOn: () => places.on,
        setComputeOn: (name: string | undefined) => ((places.on = name), fire(listeners.computed)),
        placeOf: async (p: ComputedPipeline) => (places.asked.push(p), places.on === undefined ? {} : places.why === undefined ? { on: places.on } : { why: places.why }),
      },
    },
    state: {
      get: () => state,
      set: (v: unknown) => ((state = v), fire(listeners.state)),
      onChanged: on(listeners.state),
    },
    settings: { get: (key: string) => settings.get(key), set: (key: string, v: unknown) => void settings.set(key, v) },
    commands: { invoke: async (id: string) => void invoked.push(id) },
    boxes: boxes.boxes,
    ui: { toast: (text: string) => void toasts.push(text), panel: (id: string, render: (host: HTMLElement) => (() => void) | void) => (panels.set(id, render), () => panels.delete(id)) },
  };
  return {
    ctx: ctx as unknown as PlatformContext,
    ng,
    boxes,
    toasts,
    wiped,
    hidden,
    patches,
    invoked,
    pipelines,
    /** Where images can be computed; `tellPlaces` after a change. */
    places,
    tellPlaces: () => fire(listeners.computed),
    addDataset: ctx.workspace.addDataset,
    listeners: () => Object.values(listeners).reduce((n, s) => n + s.size, 0),
    /** Adds an image layer with these axes (a 3-D volume unless given; null: still loading). */
    image(name: string, t: Pick<LayerTransform, "input"> | null = VOLUME, extra: Record<string, unknown> = {}) {
      ng.layers.push({ name, type: "image", source: `zarr3://https://data/${name}.zarr`, ...extra });
      transforms.set(name, t ?? undefined);
      fire(listeners.layers);
    },
    select(name: string | undefined) {
      ng.selectedLayer = { layer: name };
      fire(listeners.workspace);
    },
    /** Holds the engine's answer until the returned function is called. */
    holdUrls(): () => void {
      let release!: () => void;
      hold = new Promise((r) => (release = r));
      return () => ((hold = undefined), release());
    },
    async open(dom: FakeDom) {
      await plugin.activate(ctx as unknown as PlatformContext);
      const host = dom.host();
      const dispose = panels.get("filters.panel")!(host);
      return { host, dispose };
    },
  };
}

/** Lets the panel's promises (a pipeline read back, a URL worked out) settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the Filters panel", () => {
  let dom: FakeDom;
  beforeEach(() => {
    dom = fakeDocument();
    // No views here to put the line over.
    vi.stubGlobal("requestAnimationFrame", () => 0);
  });
  afterEach(() => {
    dom.restore();
    vi.unstubAllGlobals();
  });

  it("offers to open data with no image it can filter, and says why the others are not offered", async () => {
    const f = fakeContext();
    const { host } = await f.open(dom);
    const empty = host.querySelector<HTMLElement>(".empty-state")!;
    expect(dom.text(empty)).toBe("No 3-D image to filter. Open data…");
    empty.querySelector("button")!.click();
    expect(f.invoked).toEqual(["dataset.add"]);

    f.image("photo", axes(["x", "m", 512], ["y", "m", 512]));
    f.image("rgb", axes(["x", "m", 9], ["y", "m", 9], ["z", "m", 9], ["c^", "", 3]));
    expect(empty.hidden).toBe(false);
    f.image("loading", null);
    // One still loading is neither offered nor listed, until it has loaded.
    expect(dom.text(host)).toContain("Not offered: photo (2-D), rgb (3 channels).");
    expect(dom.text(host)).not.toContain("Add filtered view");

    f.image("brain");
    expect(empty.hidden).toBe(true);
    const image = host.querySelector<HTMLSelectElement>("select")!;
    expect(image.getAttribute("aria-label")).toBe("Image");
    expect(Array.from(image.children).map((o) => o.textContent)).toEqual(["brain"]);
    expect(image.value).toBe("brain");
  });

  it("offers another computer to compute on once there is one, and says when a view stays in this browser", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    const on = host.querySelector<HTMLSelectElement>("select[aria-label=\"Runs on\"]")!;
    expect(Array.from(on.children).map((o) => o.textContent)).toEqual(["This browser", "Pair a computer…"]);
    f.places.computers = [{ name: "workstation", ready: true }];
    f.tellPlaces();
    expect(Array.from(on.children).map((o) => o.textContent)).toEqual(["This browser", "workstation", "Pair a computer…"]);
    expect(on.value).toBe("");
    on.value = "on workstation";
    on.dispatchEvent({ type: "change", bubbles: true } as unknown as Event);
    await settle();
    expect(f.places.on).toBe("workstation");
    expect(f.places.asked.at(-1)).toMatchObject({ source: "zarr3://https://data/brain.zarr", ops: [{ op: "gaussian", sigma: 1 }] });
    expect(dom.text(host)).not.toContain("computed in this browser");
    f.places.why = "only this browser can read it";
    f.places.computers = [{ name: "workstation", ready: false }];
    f.tellPlaces();
    await settle();
    expect(Array.from(on.children).map((o) => o.textContent)).toEqual(["This browser", "workstation (not answering)", "Pair a computer…"]);
    expect(on.value).toBe("on workstation");
    expect(dom.text(host)).toContain("This view is computed in this browser: only this browser can read it.");
    // Choosing writes nothing in the workspace: it is this browser's, not the link's.
    expect(f.patches).toEqual([]);
  });

  /** The picture of this name, and the one shown as pressed. */
  const tile = (host: HTMLElement, label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("button.filters-tile")).find((b) => dom.text(b).endsWith(label))!;
  const pressed = (host: HTMLElement) =>
    Array.from(host.querySelectorAll("button.filters-tile"))
      .filter((b) => b.getAttribute("aria-pressed") === "true")
      .map((b) => dom.text(b.querySelector(".filters-label")!));
  const number = (host: HTMLElement) => host.querySelector(".slider")!.querySelector<HTMLInputElement>("input.num-input")!;
  const saved = (f: ReturnType<typeof fakeContext>) => f.ctx.state.get() as { image: string; steps: Step[] };

  it("applies what a picture shows when it is pressed, shown as the image and over it", async () => {
    const f = fakeContext();
    f.image("brain", VOLUME, { shaderControls: { normalized: { range: [0, 900] } } });
    f.image("lesions");
    f.select("brain");
    const { host } = await f.open(dom);
    expect(pressed(host)).toEqual(["As it is"]);
    // Nothing to set before there is something to see.
    expect(host.querySelector<HTMLElement>("details.card")!.hidden).toBe(true);
    tile(host, "Smooth noise").click();
    await settle();
    expect(f.addDataset).toHaveBeenCalledWith({ source: expect.stringContaining("/virtual/ngp/"), name: "brain (gaussian σ 1)", kind: "image" });
    // Right over its image, under what lies over that; opaque.
    expect(f.ng.layers.map((l) => l.name)).toEqual(["brain", "brain (gaussian σ 1)", "lesions"]);
    expect(f.ng.layers[1]).toMatchObject({ opacity: 1, shaderControls: { normalized: { range: [0, 900] } } });
    // The look was set on the user's behalf, in the same undo step as the layer.
    expect(f.patches).toEqual([{ quiet: true }]);
    expect(saved(f)).toMatchObject({ image: "brain", steps: [{ kind: "gaussian", sigma: 1 }] });
    expect(pressed(host)).toEqual(["Smooth noise"]);
    expect(dom.text(host.querySelector(".card-title")!)).toBe("Smooth noise");
    // Pressed again, nothing changes.
    tile(host, "Smooth noise").click();
    await settle();
    expect(f.patches.length).toBe(1);
  });

  it("is kept to a box drawn in the scene, and to the whole image again", async () => {
    const f = fakeContext();
    const space = { names: ["x", "y", "z"], scales: [1, 1, 1], units: ["m", "m", "m"] };
    f.image("brain", { ...VOLUME, output: space, rank: 3, matrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) } as unknown as LayerTransform);
    (f.ng as unknown as Record<string, unknown>).dimensions = { x: [1, "m"], y: [1, "m"], z: [1, "m"] };
    f.boxes.there.push({ ...boxBetween("a", "Tumour", [0, 0, 0], [50, 25, 40]), from: "marks" }, { ...boxBetween("b", "Far", [200, 0, 0], [250, 25, 40]), from: "marks" });
    const { host } = await f.open(dom);
    const use = (name: string) => {
      dom.find(host, "button", "Use a box…").click();
      [...host.querySelectorAll<HTMLButtonElement>("button.box-pick")].find((b) => dom.text(b).startsWith(name))!.click();
    };
    use("Far");
    expect(f.toasts.at(-1)).toContain("outside the image");
    tile(host, "Smooth noise").click();
    await settle();
    use("Tumour");
    await settle();
    const now = () => f.pipelines.get(String(f.ng.layers[1].source))!;
    expect(now().within).toEqual({ x: [0, 0.5], y: [0, 0.25], z: [0, 0.5] });
    expect(f.ng.layers.map((l) => l.name)).toEqual(["brain", "brain (gaussian σ 1, in a box)"]);
    expect(dom.text(host)).toContain("Only in a box");
    expect((saved(f) as { within?: unknown }).within).toEqual(now().within);
    dom.find(host, "button", "Whole image").click();
    await settle();
    expect(now().within).toBeUndefined();
    expect(f.ng.layers[1].name).toBe("brain (gaussian σ 1)");
    expect(dom.text(host)).toContain("Use a box…");
  });

  it("changes the view in place with another picture and with its settings, one undo step each", async () => {
    const f = fakeContext();
    f.image("brain", VOLUME, { shaderControls: { normalized: { range: [0, 900] } } });
    const { host } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    // Sigma: a slider, bounded.
    expect(number(host).getAttribute("max")).toBe("10");
    dom.type(number(host), "500");
    await settle();
    expect(f.ng.layers.map((l) => l.name)).toEqual(["brain", "brain (gaussian σ 10)"]);
    expect(f.pipelines.get(f.ng.layers[1].source as string)!.ops).toEqual([{ op: "gaussian", sigma: 10 }]);
    expect(f.ng.selectedLayer?.layer).toBe("brain (gaussian σ 10)");
    expect(f.patches.at(-1)).toEqual({ quiet: false });
    // A contrast the person set stays while the result is of the same kind.
    f.ng.layers[1].shaderControls = { normalized: { range: [5, 50] } };
    tile(host, "Sharpen").click();
    await settle();
    expect(f.ng.layers[1].shaderControls).toEqual({ normalized: { range: [5, 50] } });
    // A mask is labels, and an image again after it.
    tile(host, "Bright parts").click();
    await settle();
    expect(f.ng.layers[1]).toMatchObject({ type: "segmentation" });
    expect(f.ng.layers[1].shaderControls).toBeUndefined();
    // Back to the first, as it was last set.
    tile(host, "Smooth noise").click();
    await settle();
    expect(f.ng.layers[1]).toMatchObject({ name: "brain (gaussian σ 10)", type: "image", opacity: 1, shaderControls: { normalized: { range: [0, 900] } } });
    expect(f.addDataset).toHaveBeenCalledTimes(1);
    expect(f.patches.filter((p) => p.quiet).length).toBe(1);
  });

  it("makes only the last of several changes asked for while the first is being made", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    const release = f.holdUrls();
    for (const v of ["2", "3", "4"]) dom.type(number(host), v);
    release();
    await settle();
    await settle();
    expect(f.ng.layers.map((l) => l.name)).toEqual(["brain", "brain (gaussian σ 4)"]);
    // The first, already under way, and the last.
    expect(f.patches.length).toBeLessThanOrEqual(3);
  });

  it("takes the filtered view away with As it is, and an update still waiting with it", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    dom.type(number(host), "3");
    tile(host, "As it is").click();
    await settle();
    expect(f.ng.layers.map((l) => l.name)).toEqual(["brain"]);
    expect(f.ng.selectedLayer?.layer).toBe("brain");
    expect(pressed(host)).toEqual(["As it is"]);
  });

  it("keeps a view and changes a copy of it with Add as a new view", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    dom.find(host, "button", "Add as a new view").click();
    await settle();
    tile(host, "Sharpen").click();
    await settle();
    expect(f.ng.layers.map((l) => [l.name, l.visible !== false])).toEqual([
      ["brain", true],
      ["brain (gaussian σ 1)", false],
      ["brain (sharpened σ 1.5 × 1.5)", true],
    ]);
    // The first selected: the panel shows it, says it is hidden, and shows it again.
    f.select("brain (gaussian σ 1)");
    await settle();
    expect(pressed(host)).toEqual(["Smooth noise"]);
    dom.find(host, "button", "Show it").click();
    await settle();
    expect(f.ng.layers.map((l) => l.visible !== false)).toEqual([true, true, false]);
  });

  it("names and shows a view from the image asked for, even if another is chosen meanwhile", async () => {
    const f = fakeContext();
    f.image("brain", VOLUME, { shaderControls: { normalized: { range: [0, 900] } } });
    f.image("other");
    f.select("brain");
    const { host } = await f.open(dom);
    const release = f.holdUrls();
    tile(host, "Smooth noise").click();
    const image = host.querySelector<HTMLSelectElement>("select")!;
    image.value = "other";
    dom.fire(image, "change");
    release();
    await settle();
    expect(f.addDataset).toHaveBeenCalledWith({ source: expect.stringContaining("/virtual/ngp/"), name: "brain (gaussian σ 1)", kind: "image" });
    expect(f.pipelines.get(f.ng.layers[1].source as string)!.source).toBe("zarr3://https://data/brain.zarr");
    expect(f.ng.layers[1].shaderControls).toEqual({ normalized: { range: [0, 900] } });
  });

  it("filters the image selected, or the one chosen in the panel until another is selected", async () => {
    const f = fakeContext();
    f.image("a");
    f.image("b");
    f.image("c");
    const { host } = await f.open(dom);
    const image = host.querySelector<HTMLSelectElement>("select")!;
    f.select("c");
    expect(image.value).toBe("c");
    image.value = "b";
    dom.fire(image, "change");
    // Told again of the same selection: still the one chosen here.
    f.select("c");
    f.tellPlaces();
    expect(image.value).toBe("b");
    tile(host, "Smooth noise").click();
    await settle();
    expect(f.ng.layers.map((l) => l.name)).toEqual(["a", "b", "b (gaussian σ 1)", "c"]);
    expect(image.value).toBe("b");
    f.select("a");
    await settle();
    expect(image.value).toBe("a");
    expect(pressed(host)).toEqual(["As it is"]);
  });

  it("compares before and after: the filtered view right of a line, or gone while held", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host, dispose } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    const name = "brain (gaussian σ 1)";
    expect([...f.wiped]).toEqual([[name, 0.5]]);
    const line = Array.from(host.querySelectorAll<HTMLInputElement>("input")).find((i) => i.getAttribute("role") === "switch")!;
    dom.check(line, false);
    expect(f.wiped.size).toBe(0);
    dom.check(line, true);
    expect(f.wiped.size).toBe(1);
    const hold = dom.find(host, "button", "Hold for before");
    dom.fire(hold, "keydown", " ");
    expect([...f.hidden]).toEqual([name]);
    expect(hold.getAttribute("aria-pressed")).toBe("true");
    dom.fire(hold, "keyup", " ");
    expect(f.hidden.size).toBe(0);
    // Closed while held: drawn whole again.
    dom.fire(hold, "keydown", " ");
    dispose?.();
    expect([f.hidden.size, f.wiped.size]).toEqual([0, 0]);
  });

  it("has every filter, in steps of one's own, updated in place", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    const cards = () => Array.from(host.querySelectorAll("details.card")).filter((c) => c.getAttribute("data-card") !== "filters.settings");
    expect(cards()).toEqual([]);
    tile(host, "Own steps").click();
    expect(cards().length).toBe(1);
    // Nothing is added until it is asked for.
    expect(f.ng.layers.length).toBe(1);
    const remove = host.querySelector<HTMLButtonElement>("button[aria-label=\"Remove this step\"]")!;
    expect(remove.disabled).toBe(true);
    dom.type(cards()[0].querySelector<HTMLInputElement>("input.num-input")!, "2");
    expect(saved(f).steps[0].sigma).toBe(2);

    // A second step, its filter changed: the cards stay, only its settings are drawn again.
    dom.find(host, "button", "Add step").click();
    expect(remove.disabled).toBe(false);
    const both = cards();
    const kind = both[1].querySelector<HTMLSelectElement>("select")!;
    expect(kind.children.length).toBe(11);
    kind.value = "morphology";
    dom.fire(kind, "change");
    expect(cards()).toEqual(both);
    expect(dom.text(both[1])).toContain("Open (removes small objects)");
    expect(both[1].querySelector<HTMLInputElement>("input.num-input")!.getAttribute("max")).toBe("15");
    dom.find(host, "button", "Add filtered view").click();
    await settle();
    expect(f.ng.layers.length).toBe(2);
    expect(pressed(host)).toEqual(["Own steps"]);
    // From now on a change is seen at once.
    remove.click();
    await settle();
    expect(f.pipelines.get(f.ng.layers[1].source as string)!.ops).toEqual([{ op: "morphology", operation: "open", radius: 1 }]);
    expect(pressed(host)).toEqual(["Own steps"]);
  });

  it("does not write the workspace for looking: a selected view's steps are shown, not saved", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    tile(host, "Smooth noise").click();
    await settle();
    f.ctx.state.set({ image: "brain", steps: [{ kind: "median", radius: 4 }] });
    f.select("brain");
    f.select("brain (gaussian σ 1)");
    await settle();
    expect(pressed(host)).toEqual(["Smooth noise"]);
    expect(f.ctx.state.get()).toEqual({ image: "brain", steps: [{ kind: "median", radius: 4 }] });
  });

  it("shows a link's image, steps and filtered view: before the layer it has selected", async () => {
    const f = fakeContext();
    f.image("other");
    f.image("brain");
    const url = await f.ctx.workspace.computed.url({ source: "zarr3://https://data/brain.zarr", ops: [{ op: "gaussian", sigma: 2 }, { op: "threshold", low: 5 }], chunk: [64, 64, 64] });
    f.ng.layers.push({ name: "mask", type: "segmentation", source: url });
    f.ng.selectedLayer = { layer: "other" };
    f.ctx.state.set({ image: "brain", steps: [{ kind: "gaussian", sigma: 2 }, { kind: "threshold", low: 5 }] });
    const { host } = await f.open(dom);
    await settle();
    expect(host.querySelector<HTMLSelectElement>("select")!.value).toBe("brain");
    expect(pressed(host)).toEqual(["Own steps"]);
    expect(Array.from(host.querySelectorAll(".card-badge")).map((b) => b.textContent)).toEqual(expect.arrayContaining(["gaussian σ 2", "≥ 5"]));
  });

  it("reports a step left empty, and a failure, as errors until the steps change", async () => {
    const f = fakeContext();
    f.image("brain");
    const { host } = await f.open(dom);
    const status = host.querySelector<HTMLElement>(".status-line")!;
    f.ctx.state.set({ image: "brain", steps: [{ kind: "threshold", low: null }] });
    tile(host, "Own steps").click();
    dom.find(host, "button", "Add filtered view").click();
    expect(dom.text(status)).toBe("A setting is empty.");
    expect(f.addDataset).not.toHaveBeenCalled();
    const from = Array.from(host.querySelectorAll<HTMLInputElement>("input.num-input")).find((i) => i.getAttribute("aria-label") === "From")!;
    dom.type(from, "40");
    expect(status.hidden).toBe(true);
    f.ctx.workspace.computed.url = async () => Promise.reject(new Error("no service worker"));
    dom.find(host, "button", "Add filtered view").click();
    await settle();
    expect(dom.text(status)).toBe("Could not filter brain: no service worker");
  });

  it("lets go of its listeners when switched off", async () => {
    const f = fakeContext();
    f.image("brain");
    const { dispose } = await f.open(dom);
    expect(f.listeners()).toBeGreaterThan(4);
    dispose?.();
    f.ctx.subscriptions.forEach((off) => off());
    expect(f.listeners()).toBe(0);
  });
});
