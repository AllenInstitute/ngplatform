/**
 * The Annotations panel against a context that holds only what it uses (a
 * viewer state with layers, the plugin's state): drawing from an empty
 * scene, the list and the one selected, readings of the image, its cards
 * and their empty states, a label's statistics cancelled and replaced, and
 * edits waiting for an annotation being drawn with Neuroglancer's own tools
 * applied when drawing ends, with no polling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json, PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeViewTools, fakeJobs, fakeSelection } from "@ngplatform/sdk/testing";
import { Annotate } from "../annotate.js";
import { AnnotatePanel } from "../annotate_panel.js";
import type { Summary } from "../statistics.js";
import { Statistics } from "../statistics_panel.js";
import type { ImageLevel, Voxels } from "../voxels.js";
import { mainPanel } from "./main_panel.js";

const MM = 1e-3;

function fakeContext() {
  const ng: { dimensions: Record<string, [number, string]>; position: number[]; layers: Json[] } = {
    dimensions: { x: [MM, "m"], y: [MM, "m"], z: [MM, "m"] },
    position: [0, 0, 0],
    layers: [],
  };
  let state: unknown;
  let drawing = false;
  // One view, which tells the place under the pointer as the 3-D view does.
  const view = document.createElement("div");
  document.body.append(view);
  let cursor: number[] = [];
  let clicks = 0;
  const listeners = { ng: new Set<() => void>(), state: new Set<() => void>(), layers: new Set<() => void>() };
  const fire = (set: Set<() => void>) => [...set].forEach((f) => f());
  const views = fakeViewTools();
  const overlay = () => ({ element: document.createElement("div"), dispose: () => {} });
  const ctx = {
    viewer: {
      getState: () => ng,
      patchState: vi.fn((edit: (s: Json) => void) => {
        edit(ng as unknown as Json);
        fire(listeners.ng);
      }),
      layers: () => ng.layers.map((l) => ({ name: l.name as string, type: l.type as string, visible: true, sources: [] })),
      layerSpec: (name: string) => ng.layers.find((l) => l.name === name),
      layerTransform: () => undefined,
      onStateChanged: (f: () => void) => (listeners.ng.add(f), () => listeners.ng.delete(f)),
      onLayersChanged: (f: () => void) => (listeners.layers.add(f), () => listeners.layers.delete(f)),
      onCursorChanged: () => () => {},
      onRendered: () => () => {},
      panels: () => [{ kind: "3d", element: view, project: () => undefined }],
      setPosition: vi.fn(),
      cursor: () => ({ active: cursor.length > 0, position: cursor, values: {} }),
      annotationInProgress: () => drawing,
      lookupTables: { catalogue: () => [] },
    },
    state: {
      get: () => state,
      set: (v: unknown) => ((state = JSON.parse(JSON.stringify(v))), fire(listeners.state)),
      onChanged: (f: () => void) => (listeners.state.add(f), () => listeners.state.delete(f)),
    },
    workspace: { ...fakeSelection().workspace, selectLayer: vi.fn() },
    services: { get: () => new Promise(() => {}) },
    context: { set: vi.fn() },
    views,
    ui: { overlay, screenshotOverlay: () => () => {}, toast: vi.fn(), confirm: vi.fn(async () => true), showPanel: vi.fn() },
    commands: { register: () => () => {}, invoke: vi.fn(async () => undefined) },
    jobs: fakeJobs().jobs,
  };
  return {
    ctx: ctx as unknown as PlatformContext,
    raw: ctx,
    /** A click in the view, on this place; each a little further along, so that no two are a double-click. */
    click: (at: number[]) => {
      cursor = at;
      clicks++;
      for (const type of ["pointerdown", "pointerup"]) view.dispatchEvent({ type, target: null, bubbles: true, stopped: false, button: 0, clientX: 10 * clicks, clientY: 0, stopPropagation: () => {} } as unknown as Event);
      vi.advanceTimersByTime(0);
    },
    ng,
    fireState: () => fire(listeners.ng),
    setDrawing: (on: boolean) => void (drawing = on),
  };
}

let dom: FakeDom;
beforeEach(() => (dom = fakeDocument()));
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

/** Every checkbox under `host` made by toggle() or checkbox() (in a label.choice). */
function handMade(host: HTMLElement): number {
  return [...host.querySelectorAll("input")].filter((i) => i.getAttribute("type") === "checkbox" && (i.parentNode as HTMLElement).className !== "choice").length;
}

describe("Layers, groups and fields", () => {
  it("with no layer offers + New layer, and with one its groups and fields, each with its action and its info", () => {
    const f = fakeContext();
    const model = new Annotate(f.ctx);
    const host = dom.host();
    new AnnotatePanel(f.ctx, model).render(host);
    expect(dom.text(host)).toContain("No annotation layer yet");
    dom.find(host, "button", "+ New layer").click();
    expect(f.ng.layers.map((l) => l.name)).toEqual(["annotations"]);
    model.notify();
    expect(dom.text(host)).toContain("No groups.");
    expect(dom.text(host)).toContain("No fields.");
    // Explanations are behind info, not in the panel.
    expect(host.querySelectorAll("span.info").length).toBeGreaterThanOrEqual(2);
    expect(dom.text(host)).not.toContain("shown or hidden together");
    dom.find(host, "button", "+ Group").click();
    model.notify();
    expect(host.querySelectorAll("div.an-group").length).toBe(1);
    expect(handMade(host)).toBe(0);
    // A field being added stays while a group changes.
    dom.find(host, "button", "+ Field").click();
    const name = host.querySelector("div.an-form")!.querySelector("input.text-input")!;
    dom.find(host, "button", "+ Group").click();
    model.notify();
    expect(host.querySelector("div.an-form")!.querySelector("input.text-input")).toBe(name);
  });

  it("shows a number's colours as their colour map, with the values at its ends", () => {
    const f = fakeContext();
    f.ng.layers.push({ name: "cells", type: "annotation", annotationProperties: [{ id: "size", type: "float32", default: 0 }], annotations: [2, 9.5, 4].map((v, i) => ({ type: "point", id: `p${i}`, point: [i, 0, 0], props: [v] })) });
    const model = new Annotate(f.ctx);
    const host = dom.host();
    new AnnotatePanel(f.ctx, model).render(host);
    expect(host.querySelector("div.an-colours")).toBeNull();
    const l = model.layer("cells")!;
    model.write("cells", l.spec, { ...l.meta, colourBy: "size" });
    expect(dom.text(host.querySelector("div.an-colours")!)).toBe("2 9.5");
    expect(f.ng.layers[0].shader).toContain("mix(vec3(0.231, 0.298, 0.753), vec3(0.906, 0.776, 0.149), t)");
    model.dispose();
  });

  it("applies an edit made while an annotation is drawn when drawing ends, without polling", () => {
    vi.useFakeTimers();
    try {
      const f = fakeContext();
      const model = new Annotate(f.ctx);
      model.newLayer();
      const l = model.layer("annotations")!;
      f.raw.viewer.patchState.mockClear();
      f.setDrawing(true);
      model.write("annotations", { ...l.spec, annotations: [{ id: "a", type: "point", point: [1, 2, 3] }] }, l.meta);
      expect(f.raw.viewer.patchState).not.toHaveBeenCalled();
      // Nothing is checked on a timer.
      vi.advanceTimersByTime(5000);
      expect(f.raw.viewer.patchState).not.toHaveBeenCalled();
      // Drawing ends: the annotation is added, the state changes.
      f.setDrawing(false);
      f.fireState();
      expect(f.raw.viewer.patchState).toHaveBeenCalledTimes(1);
      expect((f.ng.layers[0].annotations as Json[]).map((a) => a.id)).toEqual(["a"]);
      // Dropped with Escape (no change of state): a key ends the wait.
      f.setDrawing(true);
      model.write("annotations", model.layer("annotations")!.spec, model.layer("annotations")!.meta);
      f.setDrawing(false);
      dom.fire(document, "keyup", "Escape");
      vi.advanceTimersByTime(0);
      expect(f.raw.viewer.patchState).toHaveBeenCalledTimes(2);
      model.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Drawing", () => {
  const drawn = (f: ReturnType<typeof fakeContext>, layer = "annotations") => (f.ng.layers.find((l) => l.name === layer)?.annotations ?? []) as Json[];
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const start = () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const f = fakeContext();
    const parts = mainPanel(f.ctx);
    const host = dom.host();
    parts.panel.render(host);
    const tool = (id: string) => [...host.querySelectorAll<HTMLElement>("button")].find((b) => b.getAttribute("data-tool") === id)!;
    return { f, host, tool, ...parts };
  };

  it("draws from an empty scene: a tool, two clicks, and a line is in a layer made for it, in one change", () => {
    const { f, host, tool, model } = start();
    tool("line").click();
    expect(tool("line").getAttribute("aria-pressed")).toBe("true");
    expect(f.raw.viewer.patchState).not.toHaveBeenCalled();
    f.click([0, 0, 5]);
    expect(f.raw.viewer.patchState).not.toHaveBeenCalled();
    f.click([3, 4, 5]);
    expect(f.raw.viewer.patchState).toHaveBeenCalledTimes(1);
    expect(drawn(f)).toMatchObject([{ type: "line", pointA: [0, 0, 5], pointB: [3, 4, 5] }]);
    expect(model.selected).toEqual({ layer: "annotations", id: drawn(f)[0].id });
    expect(dom.text(host.querySelector("button.an-item")!)).toContain("5 mm");
    // The tool stays on for the next.
    expect(tool("line").getAttribute("aria-pressed")).toBe("true");
    f.click([0, 0, 0]);
    f.click([0, 0, 1]);
    expect(drawn(f).length).toBe(2);
  });

  it("Escape drops the shape begun, then puts the tool down; Backspace takes back a click; Enter ends a polyline", () => {
    const { f, tool, drawing } = start();
    tool("polyline").click();
    f.click([0, 0, 0]);
    f.click([1, 0, 0]);
    dom.fire(document, "keydown", "Escape");
    expect(drawing.drafting).toBe(false);
    expect(drawing.tool).toBe("polyline");
    f.click([0, 0, 0]);
    f.click([1, 0, 0]);
    f.click([9, 9, 9]);
    dom.fire(document, "keydown", "Backspace");
    dom.fire(document, "keydown", "Enter");
    expect(drawn(f)).toMatchObject([{ type: "polyline", points: [[0, 0, 0], [1, 0, 0]] }]);
    dom.fire(document, "keydown", "Escape");
    expect(drawing.tool).toBeUndefined();
    // With no tool on, a click draws nothing.
    f.click([5, 5, 5]);
    expect(drawn(f).length).toBe(1);
  });

  it("two clicks in one place make no shape: the first stands", () => {
    const { f, tool } = start();
    tool("box").click();
    f.click([1, 1, 1]);
    f.click([1, 1, 1]);
    expect(drawn(f)).toEqual([]);
    f.click([3, 4, 1]);
    expect(drawn(f)).toMatchObject([{ type: "axis_aligned_bounding_box", pointA: [1, 1, 1], pointB: [3, 4, 2] }]);
  });

  it("draws into the chosen layer with its properties' defaults (the group new ones go to)", () => {
    const { f, tool, model } = start();
    f.ng.layers.push({ name: "cells", type: "annotation", annotations: [], annotationProperties: [{ id: "group", type: "uint16", default: 2, enum_values: [0, 1, 2], enum_labels: ["", "A", "B"] }] });
    model.notify();
    tool("point").click();
    f.click([1, 2, 3]);
    expect(drawn(f, "cells")).toMatchObject([{ type: "point", point: [1, 2, 3], props: [2] }]);
    expect(f.ng.layers.length).toBe(1);
  });

  it("a label is made at a click and listed; an annotation's label reads its name, or its size", () => {
    const { f, host, tool, labels, model } = start();
    tool("label").click();
    f.click([1, 2, 3]);
    expect(labels.list()).toMatchObject([{ text: "Label", anchor: { kind: "point", position: [1, 2, 3] } }]);
    expect(host.querySelectorAll("button.an-item").length).toBe(1);
    tool("line").click();
    f.click([0, 0, 0]);
    f.click([0, 0, 7]);
    const own = labels.add({ kind: "annotation", ...{ layer: model.selected!.layer, annotation: model.selected!.id } }, "");
    expect(labels.textOf(own)).toBe("7 mm");
    model.rename(model.selected!, "Fornix");
    expect(labels.textOf(own)).toBe("Fornix");
    // It is with its annotation, not listed twice.
    expect(host.querySelectorAll("button.an-item").length).toBe(2);
  });

  it("types a side: a flat box is given depth about its section", () => {
    const { f, host, tool } = start();
    tool("box").click();
    f.click([0, 0, 10]);
    f.click([4, 6, 10]);
    const side = [...host.querySelectorAll("input")].find((i) => i.getAttribute("aria-label") === "Side along z, mm")!;
    expect(side.value).toBe("0");
    side.value = "3";
    dom.fire(side, "change");
    expect(drawn(f)).toMatchObject([{ pointA: [0, 0, 8.5], pointB: [4, 6, 11.5] }]);
    expect(dom.text(host.querySelector("button.an-item")!)).toContain("72 mm³");
  });

  it("reads the image inside a box unasked, but asks first where even its coarsest level is large", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const f = fakeContext();
    f.ng.layers.push({ name: "img", type: "image", source: "zarr://https://example.org/img.ome.zarr" });
    const summary: Summary = { count: 8, mean: 2, sd: 1, min: 0, max: 4, median: 2 };
    const level: ImageLevel = { size: [600, 600, 600], voxelToRas: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as unknown as ImageLevel["voxelToRas"], voxelSize: 1, type: "uint16" };
    const m = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const axes = { names: ["x", "y", "z"], scales: [MM, MM, MM], units: ["m", "m", "m"] };
    f.raw.viewer.layerTransform = ((name: string) => (name === "img" ? { rank: 3, input: axes, output: axes, matrix: m, defaultMatrix: m } : undefined)) as never;
    const voxels = { levels: async () => [level], stats: vi.fn(async () => summary) };
    const host = dom.host();
    const { drawing, model } = mainPanel(f.ctx, voxels as unknown as Voxels, (panel) => panel.render(host));
    const wait = () => vi.advanceTimersByTimeAsync(500);
    drawing.set("box");
    f.click([0, 0, 10]);
    f.click([4, 6, 10]);
    await wait();
    expect(dom.text(host)).toContain("Mean 2");
    expect(dom.text(host)).toContain("Middle x 2 y 3 z 10 mm");
    expect(voxels.stats).toHaveBeenCalledTimes(1);
    expect(dom.text(host)).not.toContain("Incomplete");
    // Pieces the server refused: the numbers are marked.
    voxels.stats.mockResolvedValueOnce({ ...summary, unread: 1 });
    model.change(model.selected!, (b) => ({ ...b, pointB: [4, 6, 14] }));
    await wait();
    expect(dom.text(host)).toContain("Incomplete: 1 piece of the image could not be read (refused by the server, or damaged), and is counted as empty.");
    voxels.stats.mockClear();
    model.change(model.selected!, (b) => ({ ...b, pointB: [4, 6, 10] }));
    await wait();
    model.change(model.selected!, (b) => ({ ...b, pointA: [0, 0, 0], pointB: [400, 400, 400] }));
    await wait();
    expect(voxels.stats).toHaveBeenCalledTimes(1);
    expect(dom.text(host)).toMatch(/Reading img inside it takes \d+ MB, at its coarsest level\./);
    dom.find(host, "button", "Read it").click();
    await wait();
    expect(voxels.stats).toHaveBeenCalledTimes(2);
    // The level asked for would be more than is read at once in the next shape.
    model.change(model.selected!, (b) => ({ ...b, pointA: [0, 0, 0], pointB: [600, 600, 600] }));
    await wait();
    expect(dom.text(host)).toMatch(/Reading level 0 of img inside it takes 1,\d+ MB, more than is read at once\. ?Read by size/);
  });

  it("with nothing open, offers Open data…, and the tools are off", () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const f = fakeContext();
    f.ng.dimensions = {};
    const host = dom.host();
    mainPanel(f.ctx).panel.render(host);
    expect(dom.text(host)).toContain("Nothing to draw on yet.");
    expect([...host.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.getAttribute("data-tool")).every((b) => b.disabled)).toBe(true);
    dom.find(host, "button", "Open data…").click();
    expect(f.raw.commands.invoke).toHaveBeenCalledWith("dataset.add");
  });
});

describe("An image inside a label", () => {
  const image = { name: "img", type: "image", source: "zarr://https://example.org/img.ome.zarr" };
  const atlas = { name: "atlas", type: "segmentation", source: "zarr://https://example.org/atlas.ome.zarr" };

  it("offers Open data… without an image, and says so without a label", () => {
    const f = fakeContext();
    const host = dom.host();
    new Statistics(f.ctx, {} as Voxels).render(host);
    dom.find(host, "button", "Open data…").click();
    expect(f.raw.commands.invoke).toHaveBeenCalledWith("dataset.add");
    f.ng.layers.push(image);
    f.fireState();
    expect(dom.text(host)).toContain("No label to read in");
  });

  it("is cancelled, and a new request replaces the one under way", async () => {
    const f = fakeContext();
    f.ng.layers.push(image, atlas);
    // The image's levels come when told.
    const waiting: ((l: ImageLevel[]) => void)[] = [];
    const voxels = { levels: () => new Promise<ImageLevel[]>((resolve) => waiting.push(resolve)) } as unknown as Voxels;
    const host = dom.host();
    new Statistics(f.ctx, voxels).render(host);
    const status = dom.find(host, "div.status-line");
    dom.find(host, "button", "Compute").click();
    expect(dom.text(status)).toBe("Reading… Stop");
    dom.find(host, "button", "Stop").click();
    expect(status.hidden).toBe(true);
    expect(() => dom.find(host, "button", "Stop")).toThrow();
    // What it was reading comes later: nothing is said or added.
    waiting.shift()!([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(status.hidden).toBe(true);
    // Compute again, and again while it runs: the first is let go.
    dom.find(host, "button", "Compute").click();
    dom.find(host, "button", "Compute").click();
    waiting.shift()!([]);
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    expect(dom.text(status)).toBe("Reading… Stop");
    waiting.shift()!([]);
    await vi.waitFor(() => expect(status.className).toContain("error"));
    expect(dom.text(status)).toContain("Could not compute: img is not placed in 3-D here");
  });
});
