/**
 * The Annotations panel with 10^5 annotations: moving the view (a change of
 * state that leaves the layers as they are) neither writes out the state
 * nor scans the annotations again; a change to a layer does.  The list
 * draws 200 rows at a time, and the measurements' CSV has every one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json, PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeViewTools, fakeSelection } from "@ngplatform/sdk/testing";
import { ROWS_STEP } from "../panel.js";
import { saveMeasurements } from "../readings.js";
import { mainPanel } from "./main_panel.js";

const MM = 1e-3;
const N = 100_000;

/** A viewer whose state is written out afresh on each read (as Neuroglancer's is), with a layers generation. */
function fakeContext(options: { generation: boolean }) {
  const ng: { dimensions: Record<string, [number, string]>; position: number[]; layers: Json[]; selectedLayer?: Json; selection?: Json } = {
    dimensions: { x: [MM, "m"], y: [MM, "m"], z: [MM, "m"] },
    position: [0, 0, 0],
    layers: [],
  };
  let generation = 0;
  let state: unknown;
  const reads = { full: 0 };
  const listeners = { ng: new Set<() => void>(), state: new Set<() => void>(), layers: new Set<() => void>() };
  const fire = (set: Set<() => void>) => [...set].forEach((f) => f());
  const overlay = () => ({ element: document.createElement("div"), dispose: () => {} });
  const commands = new Map<string, () => unknown>();
  const viewer: Record<string, unknown> = {
    getState: () => {
      reads.full++;
      return structuredClone(ng);
    },
    patchState: (edit: (s: Json) => void) => {
      edit(ng as unknown as Json);
      generation++;
      fire(listeners.ng);
    },
    layers: () => ng.layers.map((l) => ({ name: l.name as string, type: l.type as string, visible: true, sources: [] })),
    layerSpec: (name: string) => {
      const l = ng.layers.find((x) => x.name === name);
      // Only image and segmentation layers are asked for here (their source): an annotation layer's would be its annotations too.
      return l && { name: l.name, type: l.type, source: l.source };
    },
    layerTransform: () => undefined,
    onStateChanged: (f: () => void) => (listeners.ng.add(f), () => listeners.ng.delete(f)),
    onLayersChanged: (f: () => void) => (listeners.layers.add(f), () => listeners.layers.delete(f)),
    onCursorChanged: () => () => {},
    onRendered: () => () => {},
    panels: () => [],
    cursor: () => ({ active: false, values: {} }),
    annotationInProgress: () => false,
    lookupTables: { catalogue: () => [] },
  };
  if (options.generation) {
    viewer.layersGeneration = () => generation;
    viewer.statePart = (key: string) => structuredClone((ng as Record<string, unknown>)[key]);
  }
  const ctx = {
    viewer,
    state: {
      get: () => state,
      set: (v: unknown) => ((state = JSON.parse(JSON.stringify(v))), fire(listeners.state)),
      onChanged: (f: () => void) => (listeners.state.add(f), () => listeners.state.delete(f)),
    },
    workspace: { ...fakeSelection().workspace, selectLayer: vi.fn() },
    services: { get: () => new Promise(() => {}) },
    context: { set: () => {} },
    views: fakeViewTools(),
    ui: { overlay, screenshotOverlay: () => () => {}, toast: vi.fn(), confirm: vi.fn(async () => true), showPanel: vi.fn() },
    commands: { register: (id: string, f: () => unknown) => (commands.set(id, f), () => commands.delete(id)), invoke: vi.fn(async () => undefined) },
  };
  return {
    ctx: ctx as unknown as PlatformContext,
    ng,
    reads,
    commands,
    /** Moves the view: the state changes, no layer does. */
    move: (i: number) => {
      ng.position = [i, i / 2, 0];
      fire(listeners.ng);
    },
  };
}

/** 10^5 lines (each measured) in one layer. */
function lines(n: number): Json {
  const annotations: Json[] = [];
  for (let i = 0; i < n; ++i) annotations.push({ id: `a${i}`, type: "line", pointA: [i, 0, 0], pointB: [i, 3, 4], description: i % 10 === 0 ? `line ${i}` : "" });
  return { name: "lines", type: "annotation", source: "local://annotations", annotations };
}

let dom: FakeDom;
beforeEach(() => {
  dom = fakeDocument();
  vi.stubGlobal("requestAnimationFrame", () => 0);
  // No store answers: a record is made without its licence.
  vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
});
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

/** Every section listening to the state, as the plugin sets them up; the time per move. */
function everySection(generation: boolean) {
  const f = fakeContext({ generation });
  f.ng.layers.push(lines(N));
  const { model, labels, panel } = mainPanel(f.ctx);
  // The annotation table redraws when the model says so.
  let notified = 0;
  model.onChange(() => notified++);
  const host = dom.host();
  panel.render(host);
  labels.add({ kind: "annotation", layer: "lines", annotation: "a7" }, "a label");
  // Without a generation each move takes seconds: a few are enough to time.
  const moves = generation ? 20 : 3;
  f.reads.full = 0;
  notified = 0;
  const t0 = performance.now();
  for (let i = 1; i <= moves; ++i) f.move(i);
  const perMove = (performance.now() - t0) / moves;
  return { f, model, host, perMove, readsPerMove: f.reads.full / moves, notified: () => notified };
}

describe("10^5 annotations", () => {
  it("moving the view writes out no state and scans nothing again; a layer's change does", () => {
    const before = everySection(false);
    const after = everySection(true);
    console.log(`per camera move with ${N} annotations: ${before.perMove.toFixed(1)} ms (${before.readsPerMove} full reads) without a layers generation, ${after.perMove.toFixed(2)} ms (${after.readsPerMove} full reads) with one`);
    expect(before.readsPerMove).toBeGreaterThan(0);
    expect(after.readsPerMove).toBe(0);
    expect(before.notified()).toBe(3);
    expect(after.notified()).toBe(0);
    expect(after.perMove).toBeLessThan(before.perMove / 10);
    // A layer that changes is read again, once for every part.
    const { f, model, host } = after;
    f.reads.full = 0;
    const l = model.layer("lines")!;
    model.write("lines", { ...l.spec, annotations: [...l.spec.annotations, { id: "new", type: "line", pointA: [0, 0, 0], pointB: [0, 0, 10] }] }, l.meta);
    expect(f.reads.full).toBe(1);
    expect(after.notified()).toBeGreaterThan(0);
    expect(model.allRows().length).toBe(N + 1);
    expect(host.querySelectorAll("button.an-item").length).toBe(ROWS_STEP);
    expect(dom.text(host)).toContain("Show 200 more of 99,801");
  }, 60_000);

  it("the list draws 200 rows at a time, newest first, and the measurements' CSV has every one", async () => {
    const f = fakeContext({ generation: true });
    f.ng.layers.push(lines(434));
    const { panel } = mainPanel(f.ctx);
    const host = dom.host();
    panel.render(host);
    const rows = () => host.querySelectorAll<HTMLElement>("button.an-item");
    expect(rows().length).toBe(ROWS_STEP);
    expect(rows()[0].getAttribute("data-key")).toBe("lines|a433");
    dom.find(host, "button", "Show 200 more of 234").click();
    dom.find(host, "button", "Show 34 more of 34").click();
    expect(rows().length).toBe(434);
    expect(dom.text(host)).not.toContain("more of");
    const saved: Blob[] = [];
    vi.stubGlobal("URL", { createObjectURL: (b: Blob) => (saved.push(b), "blob:x"), revokeObjectURL: () => {} });
    saveMeasurements(f.ctx);
    const text = await saved[0].text();
    expect(text.trim().split("\n").length).toBe(1 + 434);
    // The table stays a plain table: where it came from is in a file of its own.
    expect(text.startsWith("layer,id,")).toBe(true);
    await vi.waitFor(() => expect(saved.length).toBe(2));
    expect(JSON.parse(await saved[1].text())).toMatchObject({ result: "measurements.csv", tool: "Annotations: measurements", settings: { layers: ["lines"] } });
  });
});
