/**
 * The Registration class and its panel, against a context that holds only
 * what they use (a viewer with layers, transforms, a global space and
 * annotation layers; the plugin's state; a worker that answers as told):
 * marking pairs, refitting, Live and Apply, the volumes that follow, undo,
 * warping, saving, transform files, and the panel kept up to date in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json, LayerTransform, PlatformContext, ViewShape } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeViewTools, fakeJobs, fakeSelection } from "@ngplatform/sdk/testing";
import { notOffered, Registration, type Saved, type SaveWorker } from "../plugin.js";
import { finestThatFits, saveBytes } from "../volume_io.js";

const MM = 1e-3;
const identity = () => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A layer of the fake viewer: a 1 mm, 100-voxel cube at the origin unless said otherwise. */
interface FakeLayer {
  name: string;
  type: string;
  visible: boolean;
  rank: number;
  source: string;
  matrix: Float64Array;
  shader?: string;
  opacity?: number;
  shaderControls?: Record<string, unknown>;
  /** The order it keeps its dimensions in. */
  names?: string[];
}

function transformOf(l: FakeLayer): LayerTransform {
  const n = l.rank;
  const names = l.names ?? ["x", "y", "z", "t"].slice(0, n);
  return {
    rank: n,
    input: { names, scales: names.map(() => MM), units: names.map(() => "m"), bounds: { lower: names.map(() => 0), upper: names.map(() => 100) } },
    output: { names, scales: names.map(() => MM), units: names.map(() => "m") },
    matrix: l.matrix,
    defaultMatrix: identity(),
  } as unknown as LayerTransform;
}

function fakeContext() {
  const layers: FakeLayer[] = [];
  const ng: { dimensions: Record<string, [number, string]>; position: number[]; layers: Json[] } = {
    dimensions: { x: [MM, "m"], y: [MM, "m"], z: [MM, "m"] },
    position: [50, 50, 50],
    layers: [],
  };
  let state: unknown;
  let cursor: number[] | undefined;
  const listeners = { state: new Set<() => void>(), layers: new Set<() => void>(), rendered: new Set<() => void>(), ng: new Set<() => void>() };
  const fire = (set: Set<() => void>) => [...set].forEach((f) => f());
  const panels = new Map<string, (host: HTMLElement) => (() => void) | void>();
  const commands = new Map<string, () => unknown>();
  const invoked: string[] = [];
  const subscriptions: (() => void)[] = [];
  const views = fakeViewTools({ centre: () => ng.position });
  const selection = fakeSelection();
  const ctx = {
    views,
    viewer: {
      layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: l.visible })),
      layerTransform: (name: string) => {
        const l = layers.find((x) => x.name === name);
        return l && transformOf(l);
      },
      setLayerTransform: (name: string, m: Float64Array) => {
        layers.find((x) => x.name === name)!.matrix = Float64Array.from(m);
        fire(listeners.ng);
      },
      setImageLook: vi.fn((name: string, look: { shader?: string | null; opacity?: number | null; controls?: Record<string, unknown> }) => {
        const l = layers.find((x) => x.name === name)!;
        if (look.shader !== undefined) l.shader = look.shader ?? undefined;
        if (look.opacity !== undefined) l.opacity = look.opacity ?? undefined;
        if (look.controls !== undefined) l.shaderControls = { ...l.shaderControls, ...look.controls };
        return true;
      }),
      setLayerVisible: (name: string, on: boolean) => void (layers.find((x) => x.name === name)!.visible = on),
      panels: () => [],
      onRendered: (f: () => void) => (listeners.rendered.add(f), () => listeners.rendered.delete(f)),
      layerSpec: (name: string) => {
        const l = layers.find((x) => x.name === name);
        return l && { type: l.type, source: l.source, shader: l.shader, opacity: l.opacity, shaderControls: l.shaderControls };
      },
      getState: () => ng,
      patchState: (edit: (s: Json) => void) => {
        edit(ng as unknown as Json);
        fire(listeners.ng);
      },
      onStateChanged: (f: () => void) => (listeners.ng.add(f), () => listeners.ng.delete(f)),
      onLayersChanged: (f: () => void) => (listeners.layers.add(f), () => listeners.layers.delete(f)),
      cursor: () => ({ active: cursor !== undefined, position: cursor ?? [], names: ["x", "y", "z"], units: ["m", "m", "m"], values: {} }),
      setPosition: vi.fn((p: number[]) => void (ng.position = [...p])),
    },
    state: {
      get: () => state,
      set: (v: unknown) => ((state = JSON.parse(JSON.stringify(v))), fire(listeners.state)),
      onChanged: (f: () => void) => (listeners.state.add(f), () => listeners.state.delete(f)),
    },
    settings: { get: () => undefined, set: vi.fn() },
    ui: {
      panel: (id: string, render: (host: HTMLElement) => (() => void) | void) => (panels.set(id, render), () => panels.delete(id)),
      showPanel: vi.fn(),
      overlay: () => {
        const element = document.createElement("div");
        document.body.append(element);
        return { element, dispose: () => element.remove() };
      },
      toast: vi.fn(),
      confirm: vi.fn(async () => true),
    },
    commands: {
      register: (id: string, run: () => unknown) => (commands.set(id, run), () => commands.delete(id)),
      invoke: async (id: string) => void invoked.push(id),
    },
    log: { info: vi.fn(), error: vi.fn() },
    runner: { available: () => false, onChanged: () => () => {} },
    jobs: fakeJobs().jobs,
    workspace: { ...selection.workspace, computed: { url: vi.fn(async () => "computed://warped") }, addDataset: vi.fn() },
    subscriptions,
  };
  return {
    ctx: ctx as unknown as PlatformContext,
    raw: ctx,
    select: selection.select,
    ng,
    views,
    panels,
    commands,
    invoked,
    saved: () => state as Saved,
    layer: (name: string) => layers.find((l) => l.name === name)!,
    /** How many watch the views being drawn. */
    watching: () => listeners.rendered.size,
    remove(name: string) {
      layers.splice(layers.findIndex((l) => l.name === name), 1);
      fire(listeners.layers);
    },
    matrix: (name: string) => layers.find((l) => l.name === name)!.matrix,
    add(name: string, o: Partial<FakeLayer> = {}) {
      layers.push({ name, type: "image", visible: true, rank: 3, source: `zarr://https://example.org/${name}.ome.zarr`, matrix: identity(), ...o });
      fire(listeners.layers);
    },
    /** The mouse over the views at this global position (mm), or off them. */
    point(at?: number[]) {
      cursor = at;
    },
    dispose: () => subscriptions.forEach((d) => d()),
  };
}

/** A worker answering each request with `answer` (which may wait for the request's signal). */
function fakeWorker(answer: (message: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>) {
  const requests: Record<string, unknown>[] = [];
  const worker: SaveWorker = {
    request: <T>(message: object, _progress?: unknown, signal?: AbortSignal) => {
      requests.push(message as Record<string, unknown>);
      return answer(message as Record<string, unknown>, signal) as Promise<T>;
    },
    dispose: vi.fn(),
  };
  return { worker, requests };
}

/** Lets the promises waiting settle. */
const settle = async () => {
  for (let i = 0; i < 20; ++i) await Promise.resolve();
};

describe("what Registration can move, and the memory a save needs", () => {
  it("says why a layer is not offered", () => {
    expect(notOffered([{ name: "brain", type: "image", rank: 3 }])).toBe("");
    expect(
      notOffered([
        { name: "movie", type: "image", rank: 4 },
        { name: "section", type: "segmentation", rank: 2 },
        { name: "notes", type: "annotation", rank: 3 },
        { name: "loading", type: "image" },
      ]),
    ).toBe("“movie” is 4-D, “section” is 2-D");
  });

  it("counts the source, the output, the file and cubic's coefficients", () => {
    const n = 100 ** 3;
    expect(saveBytes(n, n, 1, "linear", false)).toBe(3 * n);
    // Cubic's 64-bit coefficients: eight bytes a source voxel, eight times a uint8 source.
    expect(saveBytes(n, n, 1, "cubic", false)).toBe(11 * n);
    expect(saveBytes(n, 8 * n, 2, "nearest", false)).toBe(2 * n + 32 * n);
    expect(saveBytes(n, n, 4, "cubic", true)).toBe(8 * n);
  });

  it("takes the finest level that fits, else the coarsest", () => {
    expect(finestThatFits([900, 300, 100], 512)).toBe(1);
    expect(finestThatFits([400, 100], 512)).toBe(0);
    expect(finestThatFits([2000, 1000], 512)).toBe(1);
  });
});

describe("the Registration panel", () => {
  let dom: FakeDom;
  beforeEach(() => {
    // No store answers: a record is made without its licence.
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    dom = fakeDocument();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    dom.restore();
  });

  /** The plugin activated with `worker`, its panel drawn, and "brain" chosen as the moving layer when there is one and none is yet. */
  async function open(f: ReturnType<typeof fakeContext>, worker?: SaveWorker) {
    const registration = new Registration(f.ctx, worker && (() => worker));
    f.raw.commands.register("registration.fixedHere", () => registration.mark("fixed"));
    f.raw.commands.register("registration.movingHere", () => registration.mark("moving"));
    const host = dom.host();
    const dispose = registration.render(host);
    const layer = host.querySelector<HTMLSelectElement>('select[aria-label="Moving layer"]')!;
    if (layer.value === "" && f.ctx.viewer.layerTransform("brain")) {
      layer.value = "brain";
      dom.fire(layer, "change");
    }
    return { registration, host, dispose };
  }

  const number = (host: HTMLElement, label: string) => host.querySelector<HTMLInputElement>(`input.num-input[aria-label="${label}"]`)!;
  const button = (host: HTMLElement, label: string) => dom.find<HTMLButtonElement>(host, "button", label);
  const card = (host: HTMLElement, id: string) => host.querySelector<HTMLDetailsElement>(`details[data-card="${id}"]`)!;
  const pairCount = (host: HTMLElement) => dom.text(button(host, "Place pairs").parentNode as HTMLElement).replace(/^.*pairs /, "");
  /** The status line of the transform files: before the "Moved image" card. */
  const fileLine = (host: HTMLElement) => Array.from(card(host, "registration.image").parentNode!.childNodes as unknown as HTMLElement[]).find((e) => e.className?.startsWith("status-line"))!;
  const mark = (f: ReturnType<typeof fakeContext>, role: "fixed" | "moving", at: number[]) => {
    f.point(at);
    f.commands.get(role === "fixed" ? "registration.fixedHere" : "registration.movingHere")!();
  };

  it("shows only the empty state, with its action, when there is nothing to move", async () => {
    const f = fakeContext();
    f.add("movie", { rank: 4 });
    const { host } = await open(f);
    const empty = host.querySelector<HTMLElement>(".empty-state")!;
    expect(dom.text(empty)).toBe("No 3-D layer to move: “movie” is 4-D. Open data…");
    button(host, "Open data…").click();
    expect(f.invoked).toEqual(["dataset.add"]);

    f.add("brain");
    expect(dom.text(host)).not.toContain("No 3-D layer");
    expect(empty.isConnected).toBe(true);
    expect(host.querySelector(".hint")!.textContent).toBe("Only 3-D layers can be moved: “movie” is 4-D.");
    expect(dom.text(host)).toContain("Exact values");
  });

  it("is built of cards with stable ids, and the shared controls", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    expect(Array.from(host.querySelectorAll("details"), (d) => d.getAttribute("data-card"))).toEqual([
      "registration.template",
      "registration.transform",
      "registration.landmarks",
      "registration.straighten",
      "registration.image",
    ]);
    // In the order of the task: the two images, align, check, by hand (the sliders closed, for exact entry), save.
    expect(card(host, "registration.transform").open).toBe(false);
    expect(dom.text(host.querySelector(".rg-lead")!)).toMatch(/^Moves .*Stays/);
    expect(Array.from(host.querySelectorAll(".section-title"), (h) => h.childNodes[0].textContent)).toEqual(["Align", "Bend", "Check", "By hand", "Save", "Warp file"]);
    // No private number boxes, radios or headings; every select in the shared field style; every on/off control the SDK's.
    expect(host.querySelectorAll(".rg-num, input[type=radio]")).toEqual([]);
    expect(Array.from(host.querySelectorAll("select"), (s) => s.className).every((c) => c === "text-input")).toBe(true);
    expect(Array.from(host.querySelectorAll("input[type=checkbox]"), (c) => (c.parentNode as Element).className).every((c) => c === "choice")).toBe(true);
    expect(host.querySelectorAll(".slider").length).toBe(9);
  });

  it("updates in place: a typed angle moves the layer and the box keeps the keyboard", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    const cards = host.querySelectorAll("details");
    const x = number(host, "Translate X (L-R)");
    x.focus();
    x.value = "5";
    dom.fire(x, "change");
    expect(f.saved().manual.translate).toEqual([5, 0, 0]);
    expect(f.matrix("brain")[12]).toBeCloseTo(5, 9);
    // Nothing was drawn again: the box typed in is still there, and still has the keyboard (Tab goes on from it).
    expect(number(host, "Translate X (L-R)")).toBe(x);
    expect(dom.document.activeElement).toBe(x);
    expect(x.isConnected).toBe(true);
    expect(host.querySelectorAll("details")).toEqual(cards);
    // An undo while it is typed in waits until it is left.
    f.ctx.state.set({ ...f.saved(), manual: { ...f.saved().manual, translate: [0, 0, 0] } });
    expect(x.value).toBe("5");
    x.blur();
    expect(x.value).toBe("0");
  });

  it("marks pairs, fits them, and moves the layer with each one when Live", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    dom.find<HTMLSelectElement>(host, "select[aria-label=Model]").value = "translation";
    dom.fire(dom.find(host, "select[aria-label=Model]"), "change");
    mark(f, "fixed", [10, 20, 30]);
    expect(f.saved().pairs).toMatchObject([{ fixed: [10, 20, 30], on: true }]);
    mark(f, "moving", [12, 20, 30]);
    expect(f.saved().pairs[0].moving).toEqual([12, 20, 30]);
    // Live: moving onto fixed, 2 mm along -x.
    expect(f.matrix("brain")[12]).toBeCloseTo(-2, 9);
    expect(pairCount(host)).toMatch(/^1\spair$/);
    expect(dom.text(host.querySelector(".rg-pairs")!)).toContain("Fixed x, y, z (mm) Moving x, y, z (mm) Error 1 10.0, 20.0, 30.0");
    expect(dom.text(host)).toContain("RMS 0.00 mm");
    // The landmarks show in their annotation layers, the moving one where the layer now puts it.
    const fixed = f.ng.layers.find((l) => l.name === "landmarks (fixed)")!.annotations as Json[];
    const moving = f.ng.layers.find((l) => l.name === "landmarks (moving)")!.annotations as Json[];
    expect(fixed[0].point).toEqual([10, 20, 30]);
    expect(moving[0].point).toEqual([10, 20, 30]);
  });

  it("waits for Apply when Live is off, and leaves out a pair switched off", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    dom.find<HTMLSelectElement>(host, "select[aria-label=Model]").value = "translation";
    dom.fire(dom.find(host, "select[aria-label=Model]"), "change");
    dom.check(dom.find<HTMLInputElement>(host, "input[role=switch]"), false);
    expect(f.saved().live).toBe(false);
    const apply = button(host, "Apply");
    expect(apply.disabled).toBe(true);
    mark(f, "fixed", [0, 0, 0]);
    mark(f, "moving", [0, 0, 3]);
    expect(f.matrix("brain")[14]).toBe(0);
    expect(apply.disabled).toBe(false);
    apply.click();
    expect(f.matrix("brain")[14]).toBeCloseTo(-3, 9);
    // The pair switched off: too few pairs to fit, said in the panel.
    dom.check(dom.find<HTMLInputElement>(host, 'input[aria-label="Use pair 1"]'), false);
    expect(f.saved().pairs[0].on).toBe(false);
    expect(dom.text(host)).toContain("translation needs 1 complete pair; there are 0.");
    expect(apply.disabled).toBe(true);
  });

  it("moves the other visible volumes with it, and puts them back", async () => {
    const f = fakeContext();
    f.add("atlas");
    f.add("tracts", { source: "zarr-vectors://https://example.org/tracts.zarr" });
    f.add("hidden", { visible: false });
    f.add("brain");
    const { host } = await open(f);
    // The image added last is the moving one.
    expect(dom.find<HTMLSelectElement>(host, 'select[aria-label="Moving layer"]').value).toBe("brain");
    const all = dom.find(host, "label", "Apply to all visible volumes").querySelector<HTMLInputElement>("input")!;
    dom.check(all, true);
    expect(f.saved().all).toBe(true);
    dom.type(number(host, "Translate Y (P-A)"), "4");
    expect(f.matrix("brain")[13]).toBeCloseTo(4, 9);
    expect(f.matrix("atlas")[13]).toBeCloseTo(4, 9);
    // Geometry and hidden layers stay where they are.
    expect(f.matrix("tracts")[13]).toBe(0);
    expect(f.matrix("hidden")[13]).toBe(0);
    dom.check(all, false);
    expect(f.matrix("atlas")[13]).toBe(0);
    expect(f.matrix("brain")[13]).toBeCloseTo(4, 9);
  });

  it("follows an undo: the state put back is read again and shown", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    mark(f, "fixed", [1, 2, 3]);
    const before = f.saved();
    mark(f, "moving", [1, 2, 4]);
    expect(f.saved().pairs[0].moving).toBeDefined();
    f.ctx.state.set(before);
    expect(dom.text(host.querySelector(".rg-pairs")!)).toContain("—");
    expect(pairCount(host)).toMatch(/^1\spair$/);
    f.ctx.state.set({ ...before, pairs: [] });
    expect(host.querySelector(".rg-pairs")).toBeNull();
    expect(button(host, "Clear pairs").disabled).toBe(true);
  });

  it("goes to a pair, and reads back a landmark dragged in its layer", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    mark(f, "fixed", [10, 20, 30]);
    host.querySelector<HTMLButtonElement>('button[aria-label="Go to pair 1"]')!.click();
    expect(f.raw.viewer.setPosition).toHaveBeenLastCalledWith([10, 20, 30]);

    // Neuroglancer keeping the point as a 32-bit float is not a drag: nothing is written.
    const layer = f.ng.layers.find((l) => l.name === "landmarks (fixed)")!;
    const id = f.saved().pairs[0].id;
    const saved = JSON.stringify(f.saved());
    layer.annotations = [{ type: "point", id: `f${id}`, point: [10, 20, 30].map((v) => Math.fround(v + 1e-7)), description: "1" }];
    f.raw.viewer.patchState(() => {});
    vi.advanceTimersByTime(300);
    expect(JSON.stringify(f.saved())).toBe(saved);

    // Dragged 5 mm along z: the pair follows.
    layer.annotations = [{ type: "point", id: `f${id}`, point: [10, 20, 35], description: "1" }];
    f.raw.viewer.patchState(() => {});
    vi.advanceTimersByTime(300);
    expect(f.saved().pairs[0].fixed).toEqual([10, 20, 35]);
  });

  it("places pairs by clicking in the views, fixed then moving, as numbered points that drag", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    dom.find<HTMLSelectElement>(host, "select[aria-label=Model]").value = "translation";
    dom.fire(dom.find(host, "select[aria-label=Model]"), "change");
    button(host, "Place pairs").click();
    expect(dom.text(host)).toContain("Click a feature in the fixed data.");
    f.views.click([10, 20, 30]);
    expect(dom.text(host)).toContain("Click the same feature in the moving layer.");
    f.views.click([12, 20, 30]);
    f.views.click([40, 40, 40]);
    expect(f.saved().pairs.map((q) => [q.fixed, q.moving])).toEqual([
      [
        [10, 20, 30],
        [12, 20, 30],
      ],
      [[40, 40, 40], undefined],
    ]);
    // Numbered points in the views: the moving one where the fitted layer puts it.
    const id = f.saved().pairs[0].id;
    expect(f.views.shapes.get(`f${id}`)).toMatchObject({ kind: "point", at: [10, 20, 30], label: "1" });
    expect(f.views.shapes.get(`m${id}`)).toMatchObject({ kind: "point", label: "1" });
    expect((f.views.shapes.get(`m${id}`) as { at: number[] }).at.map((v) => Math.round(v))).toEqual([10, 20, 30]);
    // Dragging a fixed one moves it, and the pair is fitted again.
    f.views.drag(`f${id}`, { at: [10, 20, 35] }, true);
    expect(f.saved().pairs[0].fixed).toEqual([10, 20, 35]);
    expect(f.matrix("brain")[14]).toBeCloseTo(5, 9);
    // Its card removes the pair.
    const cardHost = dom.host();
    f.views.shapes.get(`f${id}`)!.card!(cardHost);
    button(cardHost, "Remove pair").click();
    expect(f.saved().pairs).toHaveLength(1);
    expect(f.views.shapes.has(`f${id}`)).toBe(false);
    button(host, "Stop placing").click();
    f.views.click([1, 1, 1]);
    expect(f.saved().pairs).toHaveLength(1);
  });

  it("moves, turns and scales the layer by its box in the views, as the sliders do, one undo step a drag", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    const frame = () => f.views.shapes.get("frame") as Extract<ViewShape, { kind: "frame" }>;
    // The layer's box: a 100 mm cube about (50, 50, 50), its ring about its centre, in the 2-D views only.
    expect(frame()).toMatchObject({ kind: "frame", views: "2d", title: "brain", centre: [50, 50, 50], axes: [[50, 0, 0], [0, 50, 0], [0, 0, 50]], pivot: [50, 50, 50] });
    const states: unknown[] = [];
    f.ctx.state.onChanged(() => states.push(f.saved()));
    // Dragged 3 mm along x, then 5: each from where the drag began; saved once, when let go.
    f.views.drag("frame", { change: { kind: "move", by: [3, 0, 0] } }, false);
    f.views.drag("frame", { change: { kind: "move", by: [5, 0, 0] } }, false);
    expect(f.matrix("brain")[12]).toBeCloseTo(5, 9);
    expect(states).toHaveLength(0);
    f.views.drag("frame", { change: { kind: "move", by: [5, 0, 0] } }, true);
    expect(states).toHaveLength(1);
    expect(f.saved().manual.translate).toEqual([5, 0, 0]);
    expect(frame().centre).toEqual([55, 50, 50]);
    expect(frame().pivot).toEqual([55, 50, 50]);
    // Turned 90° about z (an axial view's normal) through its ring's centre: the angle changes, not the translation.
    f.views.drag("frame", { change: { kind: "turn", axis: [0, 0, 1], angle: Math.PI / 2, about: [55, 50, 50] } }, true);
    expect(f.saved().manual.rotate).toEqual([0, 0, 90]);
    expect(f.saved().manual.translate).toEqual([5, 0, 0]);
    expect(frame().centre.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([55, 50, 50]);
    // Its corner pulled: its own first axis (along y now) is the layer's x, scaled.
    f.views.drag("frame", { change: { kind: "scale", factors: [1.5, 1, 1], uniform: false } }, true);
    expect(f.saved().manual.scale).toEqual([1.5, 1, 1]);
    // The sliders show the same values (Rotate Z), and the card shows them as readouts, with Flip and Restore.
    expect(number(host, "Rotate Z (I-S)").value).toBe("90");
    const cardHost = dom.host();
    frame().card!(cardHost);
    expect(Array.from(cardHost.querySelectorAll(".readout-value"), (r) => r.textContent)).toEqual(["0.0", "0.0", "90.0", "5.00", "0.00", "0.00", "1.500", "1.000", "1.000"]);
    expect(Array.from(cardHost.querySelectorAll(".readout-unit"), (r) => r.textContent).filter((u) => u)).toEqual(["°", "mm", "×"]);
    const flipY = Array.from(cardHost.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.getAttribute("aria-label") === "Flip along y")!;
    flipY.click();
    expect(f.saved().manual.flip).toEqual([false, true, false]);
    expect(flipY.getAttribute("aria-pressed")).toBe("true");
    button(cardHost, "Restore").click();
    expect(f.saved().manual).toMatchObject({ translate: [0, 0, 0], rotate: [0, 0, 0], flip: [false, false, false] });
    expect(frame().centre).toEqual([50, 50, 50]);
    // While pairs are placed, the box is not there (a click inside it is a landmark).
    button(host, "Place pairs").click();
    expect(f.views.shapes.has("frame")).toBe(false);
    button(host, "Stop placing").click();
    expect(f.views.shapes.has("frame")).toBe(true);
    // Edit in views selects it.
    button(host, "Edit in views").click();
    expect(f.views.selected()).toBe("frame");
  });

  it("titles a landmark's card by its pair, with both points and the error after the fit as readouts", async () => {
    const f = fakeContext();
    f.add("brain");
    await open(f);
    for (const [x, y, m] of [[10, 20, 12], [40, 50, 41], [70, 20, 73]]) {
      mark(f, "fixed", [x, y, 30]);
      mark(f, "moving", [m, y, 30]);
    }
    const id = f.saved().pairs[0].id;
    const shape = f.views.shapes.get(`m${id}`)!;
    expect(shape).toMatchObject({ label: "1", title: "Pair 1" });
    const cardHost = dom.host();
    shape.card!(cardHost);
    expect(Array.from(cardHost.querySelectorAll(".view-card-label"), (l) => [l.textContent, l.classList.contains("chosen")])).toEqual([
      ["Fixed", false],
      ["Moving", true],
      ["Error", false],
    ]);
    const values = Array.from(cardHost.querySelectorAll<HTMLElement>(".readout-value"), (r) => r.textContent);
    expect(values.slice(0, 6)).toEqual(["10.0", "20.0", "30.0", "12.0", "20.0", "30.0"]);
    // The error, known once the pairs are fitted (three for a rigid fit).
    expect(values[6]).toMatch(/^\d+\.\d\d$/);
    expect(cardHost.querySelector<HTMLElement>(".view-card-wide")!.hidden).toBe(false);
  });

  it("warps through four pairs or more, and says when there are too few", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    // Not Live: the moving points stay where they are marked.
    dom.check(dom.find<HTMLInputElement>(host, "input[role=switch]"), false);
    button(host, "Warp through the pairs").click();
    await settle();
    expect(dom.text(card(host, "registration.landmarks"))).toContain("A warp needs four complete pairs or more");
    for (const p of [
      [0, 0, 0],
      [10, 0, 0],
      [0, 10, 0],
      [0, 0, 10],
    ]) {
      mark(f, "fixed", p);
      mark(f, "moving", p.map((v) => v + 1));
    }
    button(host, "Warp through the pairs").click();
    await settle();
    const asked = f.raw.workspace.computed.url.mock.calls[0] as unknown as [{ source: string; warp: { kind: string; fixed: number[][]; moving: number[][] } }];
    expect(asked[0].source).toBe("zarr://https://example.org/brain.ome.zarr");
    expect(asked[0].warp.kind).toBe("tps");
    expect(asked[0].warp.fixed[1]).toEqual([10, 0, 0]);
    expect(asked[0].warp.moving[1]).toEqual([11, 1, 1]);
    expect(f.raw.workspace.addDataset).toHaveBeenCalledWith({ source: "computed://warped", name: "brain (warped, 4 pairs)", kind: "image" });
    // Done: nothing to report.
    expect(host.querySelectorAll(".status-line.error")).toEqual([]);
  });

  it("saves the image through the worker, and reports a failure with Retry", async () => {
    const f = fakeContext();
    f.add("brain");
    const created: Blob[] = [];
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (created.push(b as Blob), "blob:x"));
    let fail = true;
    let unread = false;
    const { worker, requests } = fakeWorker(async () => {
      if (fail) throw new Error("it needs about 4 GiB of memory");
      return { files: [["image.nii.gz", new Uint8Array([1, 2, 3])]], level: 1, voxelSize: 2, size: [50, 50, 50], unread };
    });
    const { host } = await open(f, worker);
    dom.type(number(host, "Translate X (L-R)"), "5");
    button(host, "Save image…").click();
    await settle();
    expect(requests[0]).toMatchObject({ type: "save", store: "https://example.org/brain.ome.zarr/", header: false, method: "linear", format: "nii.gz", label: false, maxBytes: 512 * 2 ** 20 });
    expect((requests[0].move as number[])[3]).toBeCloseTo(5, 9);
    const status = card(host, "registration.image").querySelector<HTMLElement>(".status-line")!;
    expect(dom.text(status)).toBe("Could not save: it needs about 4 GiB of memory Retry");
    fail = false;
    dom.find(status, "button", "Retry").click();
    await settle();
    // The image, then the record of where it came from.
    expect(created.length).toBe(2);
    expect(JSON.parse(await created[1].text())).toMatchObject({
      result: "brain_registered.nii.gz",
      tool: "Registration: moved image",
      settings: { sampled: "linear", onto_grid_of: "its own", output_size: [50, 50, 50] },
      images: [{ name: "brain", address: "zarr://https://example.org/brain.ome.zarr", level: 1, voxel_size_mm: 2 }],
    });
    expect(status.hidden).toBe(true);
    expect(f.raw.ui.toast).toHaveBeenLastCalledWith("Saved brain_registered.nii.gz: 50 × 50 × 50, level 1 (2 mm): the finest that fits in memory.");
    // Made from an image with pieces refused: said, and kept in the log.
    unread = true;
    button(host, "Save image…").click();
    await settle();
    const said = "Saved brain_registered.nii.gz: 50 × 50 × 50, level 1 (2 mm): the finest that fits in memory. Incomplete: some pieces of the image could not be read (refused by the server, or damaged), and are counted as empty.";
    expect(f.raw.ui.toast).toHaveBeenLastCalledWith(said, "error");
    expect(f.raw.log.error).toHaveBeenLastCalledWith(said);
    createObjectURL.mockRestore();
  });

  it("cancels a save, and removes the OME-Zarr folder it had started", async () => {
    const f = fakeContext();
    f.add("brain");
    const removed: string[] = [];
    const folder = {
      name: "out",
      getDirectoryHandle: async (name: string, o?: { create?: boolean }) => {
        if (!o?.create) throw new DOMException("not there", "NotFoundError");
        return folder;
      },
      removeEntry: async (name: string) => void removed.push(name),
    };
    (globalThis.window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => folder;
    const { worker } = fakeWorker(
      (_m, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))),
    );
    const { host } = await open(f, worker);
    const format = dom.find<HTMLSelectElement>(host, "select[aria-label=Format]", undefined);
    // The image's format: the second Format select.
    const imageFormat = card(host, "registration.image").querySelector<HTMLSelectElement>("select")!;
    expect(format).not.toBe(imageFormat);
    imageFormat.value = "zarr";
    dom.fire(imageFormat, "change");
    button(host, "Save image…").click();
    await settle();
    expect(button(host, "Save image…").disabled).toBe(true);
    button(host, "Stop").click();
    await settle();
    expect(removed).toEqual(["brain_registered.ome.zarr"]);
    expect(card(host, "registration.image").querySelector<HTMLElement>(".status-line")!.hidden).toBe(true);
  });

  /** Two images open, and what the worker answers an alignment with: moved 7 mm along x (RAS), when it is let answer. */
  const answered = (result: Record<string, unknown> = {}) => ({
    result: { ok: true, move: Float64Array.from([1, 0, 0, 7, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), before: 0.21, after: 0.74, overlap: 0.9, repeat: 0.03, rival: 0.4, spacing: 1, shifted: 7, turned: 0, scale: 1, resized: true, ...result },
    levels: { fixed: { level: 1, of: 3, voxelSize: 1 }, moving: { level: 0, of: 1, voxelSize: 2 } },
  });
  const pressed = (host: HTMLElement, label: string) => button(host, label).getAttribute("aria-pressed") === "true";

  it("moves the layer selected, until there is work that choosing another would lose", async () => {
    const f = fakeContext();
    f.add("fixed");
    f.add("brain");
    f.add("other");
    const { worker } = fakeWorker(async () => answered());
    const { host } = await open(f, worker);
    const moving = () => dom.find<HTMLSelectElement>(host, 'select[aria-label="Moving layer"]').value;
    f.select("other");
    expect(moving()).toBe("other");
    // A selection is not a change to the workspace.
    expect(f.saved()?.layer).toBeUndefined();
    button(host, "Align").click();
    await settle();
    expect(f.saved().layer).toBe("other");
    f.select("brain");
    expect(moving()).toBe("other");
  });

  it("aligns one image to the other: one change, shown before and after, undone by the state put back", async () => {
    const f = fakeContext();
    f.add("fixed");
    // Its dimensions kept z, y, x, as OME-Zarr files do: the move found along x goes to its third row.
    f.add("brain", { names: ["z", "y", "x"] });
    const { worker, requests } = fakeWorker(async () => answered());
    const { host } = await open(f, worker);
    expect(dom.find<HTMLSelectElement>(host, 'select[aria-label="Image that stays"]').value).toBe("fixed");
    const before = f.saved();
    button(host, "Align").click();
    expect(button(host, "Align").disabled).toBe(true);
    expect(button(host, "Stop")).toBeDefined();
    await settle();
    expect(requests).toEqual([expect.objectContaining({ type: "align", model: "similarity", near: false, fixed: { store: "https://example.org/fixed.ome.zarr/", move: Array.from(identity()) } })]);
    const m = f.matrix("brain");
    expect([m[12], m[13], m[14]]).toEqual([0, 0, 7]);
    expect(f.matrix("fixed")).toEqual(identity());
    expect(dom.text(host)).toContain("Match 0.21 → 0.74 of 1");
    expect(dom.text(host)).toContain("Voxels, stays 1.00 mm, level 2 of 3");
    expect(dom.text(host)).toContain("not proof of the right place");
    expect(pressed(host, "Aligned")).toBe(true);
    button(host, "Before").click();
    expect(f.matrix("brain")[14]).toBe(0);
    expect(pressed(host, "Before")).toBe(true);
    button(host, "Aligned").click();
    expect(f.matrix("brain")[14]).toBe(7);
    // Moved another way: the numbers no longer say where it is, and go.
    f.layer("brain").matrix = identity().map((v, i) => (i === 12 ? 3 : v));
    f.ctx.state.set({ ...before, layer: "brain" });
    expect(dom.text(host)).not.toContain("Match 0.21");
  });

  it("offers both placements when the one with its size changed lies apart from the one without", async () => {
    const f = fakeContext();
    f.add("fixed");
    f.add("brain");
    const grown = Float64Array.from([1.05, 0, 0, 9, 0, 1.05, 0, 0, 0, 0, 1.05, 0, 0, 0, 0, 1]);
    const { worker } = fakeWorker(async () =>
      answered({ resized: false, apart: 6.61, within: { applied: 0.149, other: 0.088 }, other: { move: grown, after: 0.82, overlap: 1, repeat: 0.7, shifted: 9, turned: 0, scale: 1.05, resized: true } }),
    );
    const { host } = await open(f, worker);
    button(host, "Align").click();
    await settle();
    expect(f.matrix("brain")[12]).toBe(7);
    expect(pressed(host, "Position, angle")).toBe(true);
    expect(dom.text(host)).toContain("“Position, angle” and “With size” put the image 6.61 mm apart");
    expect(dom.text(host)).toContain("(0.15 without, 0.09 with)");
    expect(dom.text(host)).toContain("they cannot say which is right");
    button(host, "With size").click();
    expect([f.matrix("brain")[0], f.matrix("brain")[12]]).toEqual([1.05, 9]);
    expect(pressed(host, "With size")).toBe(true);
    // The numbers are those of the placement shown.
    expect(dom.text(host)).toContain("Match 0.21 → 0.82 of 1");
    // Each switch is in the state, so that undo goes back over it.
    expect(f.saved().at).toEqual(Array.from(f.matrix("brain")));
    button(host, "Before").click();
    expect(f.matrix("brain")).toEqual(identity());
    expect(f.saved().at).toEqual(Array.from(identity()));
    button(host, "Position, angle").click();
    expect(f.matrix("brain")[12]).toBe(7);
  });

  it("moves nothing when an alignment is not to be trusted, fails, is cancelled, or the image was moved meanwhile", async () => {
    const f = fakeContext();
    f.add("fixed");
    f.add("brain");
    let answer: (signal?: AbortSignal) => Promise<unknown> = async () => answered({ ok: false, failure: "ambiguous", rival: 0.93 });
    const { worker } = fakeWorker((_m, signal) => answer(signal));
    const { host } = await open(f, worker);
    const run = async () => {
      button(host, "Align").click();
      await settle();
    };
    await run();
    expect(dom.text(host)).toContain("Not aligned: “brain” is where it was, because another place, far from the best, matches 93 % as well.");
    expect(dom.text(host)).not.toContain("Match");
    answer = async () => Promise.reject(new Error("HTTP 503"));
    await run();
    expect(dom.text(host)).toContain("Could not align: HTTP 503.");
    expect(button(host, "Retry")).toBeDefined();
    answer = (signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("x", "AbortError"))));
    await run();
    button(host, "Stop").click();
    await settle();
    expect(button(host, "Align").disabled).toBe(false);
    expect(dom.text(host)).not.toContain("Could not align");
    expect(f.matrix("brain")).toEqual(identity());
    let letGo!: (v: unknown) => void;
    answer = () => new Promise((resolve) => (letGo = resolve));
    await run();
    dom.type(number(host, "Translate X (L-R)"), "5");
    letGo(answered());
    await settle();
    expect(f.matrix("brain")[12]).toBeCloseTo(5, 9);
    expect(dom.text(host)).toContain("Not applied: the images, or where they are, changed meanwhile.");
  });

  it("drops an answer that comes as another image is chosen, or as the plugin is switched off", async () => {
    const f = fakeContext();
    f.add("fixed");
    f.add("other");
    f.add("brain");
    let letGo!: (v: unknown) => void;
    const { worker } = fakeWorker(() => new Promise((resolve) => (letGo = resolve)));
    const { host } = await open(f, worker);
    button(host, "Align").click();
    const stays = dom.find<HTMLSelectElement>(host, 'select[aria-label="Image that stays"]');
    stays.value = "other";
    dom.fire(stays, "change");
    letGo(answered());
    await settle();
    expect(f.matrix("brain")).toEqual(identity());
    expect(f.saved().stays).toBe("other");
    expect(button(host, "Align").disabled).toBe(false);
    button(host, "Align").click();
    f.dispose();
    letGo(answered());
    await settle();
    expect(f.matrix("brain")).toEqual(identity());
  });

  it("says why it cannot align, and lets labels be placed by hand", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    expect(button(host, "Align").disabled).toBe(true);
    expect(dom.text(host)).toContain("open the image it should match");
    f.add("labels", { type: "segmentation" });
    const layer = dom.find<HTMLSelectElement>(host, 'select[aria-label="Moving layer"]');
    layer.value = "labels";
    dom.fire(layer, "change");
    expect(dom.text(host)).toContain("Only images can be aligned by their brightness.");
    expect(button(host, "Place pairs").disabled).toBe(false);
    layer.value = "brain";
    dom.fire(layer, "change");
    f.add("other");
    expect(button(host, "Align").disabled).toBe(false);
    f.ctx.state.set({ ...f.saved(), all: true });
    expect(button(host, "Align").disabled).toBe(true);
    expect(dom.text(host)).toContain("“other” moves with it");
  });

  it("compares the two images in the views, and draws them as before when off, unchosen or switched off", async () => {
    const shader = "void main() {\n  emitGrayscale(1.0);\n}\n";
    const f = fakeContext();
    f.add("fixed");
    f.add("brain", { shader, opacity: 0.3 });
    const { host } = await open(f);
    button(host, "Wipe").click();
    expect(f.layer("brain").shader).toContain("compare_line");
    expect(f.layer("brain").opacity).toBe(1);
    expect(f.saved().compare).toEqual({ mode: "wipe", layer: "brain", opacity: 0.3 });
    expect(f.watching()).toBe(1);
    dom.type(number(host, "Line at"), "25");
    expect(f.layer("brain").shaderControls).toEqual({ compare_line: 0.25 });
    // From one way to another: still the shader and opacity it had at first.
    button(host, "Squares").click();
    expect(f.layer("brain").shader).toContain("compare_square");
    expect(f.watching()).toBe(0);
    button(host, "Blend").click();
    expect(f.layer("brain")).toMatchObject({ shader, opacity: 0.5 });
    dom.type(number(host, "Moving image"), "80");
    expect(f.layer("brain").opacity).toBeCloseTo(0.8, 9);
    button(host, "Off").click();
    expect(f.layer("brain")).toMatchObject({ shader, opacity: 0.3 });
    expect(f.saved().compare).toBeUndefined();
    // The other image moves: the upper of the two is still the one changed, on the other side of the line.
    button(host, "Wipe").click();
    const layer = dom.find<HTMLSelectElement>(host, 'select[aria-label="Moving layer"]');
    layer.value = "fixed";
    dom.fire(layer, "change");
    expect(f.layer("brain").shader).toContain("if (!movingHere)");
    f.dispose();
    expect(f.layer("brain")).toMatchObject({ shader, opacity: 0.3 });
    expect(f.watching()).toBe(0);
  });

  it("draws the images as they were when the plugin is turned off, before the page goes", async () => {
    const f = fakeContext();
    f.add("fixed");
    f.add("brain", { opacity: 0.3 });
    const { registration, host } = await open(f);
    button(host, "Wipe").click();
    expect(f.layer("brain").shader).toContain("compare_line");
    registration.endCompare();
    expect(f.layer("brain")).toMatchObject({ shader: undefined, opacity: 0.3 });
    expect(f.saved().compare).toBeUndefined();
    expect(f.raw.viewer.setImageLook).toHaveBeenLastCalledWith("brain", { shader: null, opacity: 0.3 }, { quiet: true });
  });

  it("asks before saving an LTA without the volumes' geometry", async () => {
    const f = fakeContext();
    f.add("brain");
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const { worker } = fakeWorker(async () => {
      throw new Error("unreadable");
    });
    f.raw.ui.confirm.mockResolvedValueOnce(false);
    const { host } = await open(f, worker);
    button(host, "Save transform").click();
    await settle();
    expect(f.raw.ui.confirm).toHaveBeenCalledTimes(1);
    expect(f.raw.ui.confirm.mock.calls[0]).toEqual([expect.stringContaining("without the volumes' geometry")]);
    expect(createObjectURL).not.toHaveBeenCalled();
    button(host, "Save transform").click();
    await settle();
    // The transform, and its record.
    expect(createObjectURL).toHaveBeenCalledTimes(2);
    createObjectURL.mockRestore();
  });

  it("imports a transform file, and the same file again", async () => {
    const f = fakeContext();
    f.add("brain");
    const { host } = await open(f);
    const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
    const itk = new File(["#Insight Transform File V1.0\nTransform: AffineTransform_double_3_3\nParameters: 1 0 0 0 1 0 0 0 1 -5 0 0\nFixedParameters: 0 0 0\n"], "reg.txt");
    const choose = async (file: File) => {
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.value = "C:\\fakepath\\reg.txt";
      dom.fire(input, "change");
      await settle();
    };
    await choose(itk);
    // Emptied, so the same file chosen again fires a change.
    expect(input.value).toBe("");
    expect(f.matrix("brain")[12]).toBeCloseTo(-5, 9);
    // A file it cannot read: said under its buttons.
    await choose(new File(["nonsense"], "bad.lta"));
    expect(dom.text(fileLine(host))).toMatch(/^Could not read bad.lta/);
    await choose(itk);
    expect(fileLine(host).hidden).toBe(true);
  });

  it("lets go of its panel when disposed, and of its worker and timers when switched off", async () => {
    const f = fakeContext();
    f.add("brain");
    const { worker } = fakeWorker(async () => ({}));
    const { dispose } = await open(f, worker);
    dispose();
    // A change after the panel is gone draws nothing and throws nothing; a problem is then a toast.
    f.ctx.state.set({ layer: "brain", pairs: [] });
    f.commands.get("registration.fixedHere")!();
    expect(f.saved().pairs.length).toBe(1);
    f.ctx.state.set({ layer: "gone", pairs: [] });
    f.commands.get("registration.fixedHere")!();
    expect(f.raw.ui.toast).toHaveBeenLastCalledWith("Choose the moving layer in the Registration panel first.", "error");
    f.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
