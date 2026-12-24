/**
 * The Collections class and its panel, against a context holding only what
 * they use (scenes, datasets and layers with transforms; the plugin's
 * state; a sheet; fetch answering from a table, when the test says):
 * discovery and its timeouts, opening and following a tab's collection,
 * generations, label images, members not shown and why, a link's numbers
 * and matrix, keeping what was moved in the views, making a collection of
 * the scene, and the panel kept up to date in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { Collections, EXAMPLE_URL, GROUPS_KEPT, groupsKept, ORDER_WAIT, plugin, READ_TIMEOUT, type Saved } from "../plugin.js";
import { renderPanel, twelveNumbers } from "../panel.js";
import { showAddSheet } from "../sheet.js";
import { SHOWN } from "../graph_view.js";
import { ADD_COLLECTION, COLLECTION_KIND, COLLECTIONS_PANEL } from "../manifest.js";

const MM = 1e-3;
const identity = () => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A promise and what settles it. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

/** Lets the promises waiting settle. */
const settle = async () => {
  for (let i = 0; i < 60; ++i) await Promise.resolve();
};

/** Answers fetch from `table` (URL to JSON, a status, a promise the test settles, or an error thrown). */
type Answer = unknown | { status: number } | Promise<unknown> | Error;
function fakeFetch(table: Map<string, Answer>) {
  const asked: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    asked.push(url);
    let a = table.get(url);
    if (a instanceof Promise) a = await a;
    if (a instanceof Error) throw a;
    if (a === undefined) return { ok: false, status: 404, statusText: "Not Found", json: async () => undefined };
    if (typeof a === "object" && a !== null && "status" in a) return { ok: false, status: (a as { status: number }).status, statusText: "", json: async () => undefined };
    return { ok: true, status: 200, statusText: "OK", json: async () => structuredClone(a) };
  });
  return { fetch, asked };
}

interface FakeLayer {
  name: string;
  type: string;
  source: string;
  visible: boolean;
  matrix: Float64Array;
  error?: string;
  shaderControls?: unknown;
}

function fakeContext(datasets: { name: string; source: string }[] = []) {
  const layers: FakeLayer[] = [];
  const scenes = [{ id: "s1", name: "Scene 1", active: true, kind: undefined as string | undefined }];
  let state: unknown;
  /** The other scenes' states and layers. */
  const others = new Map<string, { state: unknown; layers: FakeLayer[] }>();
  const leave = () => void others.set(scenes.find((s) => s.active)!.id, { state, layers: layers.splice(0) });
  const writes: Saved[] = [];
  const listeners = { state: new Set<() => void>(), workspace: new Set<() => void>() };
  const fire = (set: Set<() => void>) => [...set].forEach((f) => f());
  const panels = new Map<string, (host: HTMLElement) => (() => void) | void>();
  const commands = new Map<string, () => unknown>();
  const sheets: { title: string; body: HTMLElement; closed: boolean }[] = [];
  const added: { source: string; name: string; kind?: string }[] = [];
  const transforms: { layer: string; matrix: number[] }[] = [];
  const subscriptions: (() => void)[] = [];
  /** Whether each edit of the viewer's state was quiet (part of the person's last undo step). */
  const patches: boolean[] = [];
  const transformOf = (l: FakeLayer): LayerTransform =>
    ({
      rank: 3,
      // 100 × 80 × 60 mm.
      input: { names: ["x", "y", "z"], scales: [MM, MM, MM], units: ["m", "m", "m"], bounds: { lower: [0, 0, 0], upper: [100, 80, 60] } },
      output: { names: ["x", "y", "z"], scales: [MM, MM, MM], units: ["m", "m", "m"] },
      matrix: l.matrix,
      defaultMatrix: identity(),
    }) as unknown as LayerTransform;
  const ctx = {
    workspace: {
      scenes: () => scenes,
      datasets: () => datasets.map((d, i) => ({ id: `d${i}`, ...d })),
      sceneDatasets: () => layers.map((l) => ({ id: `ds-${l.name}`, name: l.name, source: l.source, layers: [{ name: l.name, type: l.type, sources: [l.source] }] })),
      onChanged: (f: () => void) => (listeners.workspace.add(f), () => listeners.workspace.delete(f)),
      newScene: vi.fn((o: { name: string; kind: string }) => {
        leave();
        state = undefined;
        for (const s of scenes) s.active = false;
        scenes.push({ id: `s${scenes.length + 1}`, name: o.name, active: true, kind: o.kind });
        return scenes.at(-1)!.id;
      }),
      addDataset: vi.fn((spec: { source: string; name: string; kind?: string }) => {
        added.push(spec);
        layers.push({ name: spec.name, type: spec.kind ?? "image", source: spec.source, visible: true, matrix: identity() });
        return `ds-${spec.name}`;
      }),
      removeLayer: vi.fn((name: string) => void layers.splice(layers.findIndex((l) => l.name === name), 1)),
      renameLayer: vi.fn(),
      renameScene: vi.fn((id: string, name: string) => void (scenes.find((s) => s.id === id)!.name = name)),
      selectLayer: vi.fn(),
      local: { locate: () => undefined },
      computed: { url: vi.fn(async () => "computed://warped") },
    },
    state: {
      get: () => state,
      set: (v: unknown) => {
        state = JSON.parse(JSON.stringify(v));
        writes.push(state as Saved);
        fire(listeners.state);
      },
      onChanged: (f: () => void) => (listeners.state.add(f), () => listeners.state.delete(f)),
    },
    viewer: {
      layerSpec: (name: string) => {
        const l = layers.find((x) => x.name === name);
        return l && { type: l.type, source: l.source, visible: l.visible };
      },
      getState: () => ({ position: [1, 2, 3], layers: layers.map((l) => ({ ...l, matrix: Array.from(l.matrix) })) }),
      patchState: (edit: (ng: unknown) => void, options?: { quiet?: boolean }) => {
        patches.push(options?.quiet === true);
        const ng = { layers: layers.map((l) => ({ ...l })) };
        edit(ng);
        layers.splice(0, layers.length, ...ng.layers.map((l) => ({ ...l, visible: l.visible !== false, matrix: Float64Array.from(l.matrix) })));
      },
      layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: l.visible, sources: [l.source], ready: l.error === undefined, error: l.error })),
      setLayerVisible: vi.fn((name: string, visible: boolean) => void (layers.find((l) => l.name === name)!.visible = visible)),
      onLayersChanged: () => () => {},
      onStateChanged: () => () => {},
      panels: () => [],
      layerTransform: (name: string) => {
        const l = layers.find((x) => x.name === name);
        return l && l.error === undefined ? transformOf(l) : undefined;
      },
      setLayerTransform: (name: string, m: Float64Array) => {
        layers.find((x) => x.name === name)!.matrix = Float64Array.from(m);
        transforms.push({ layer: name, matrix: Array.from(m) });
      },
    },
    ui: {
      panel: (id: string, render: (host: HTMLElement) => (() => void) | void) => (panels.set(id, render), () => panels.delete(id)),
      sheet: (title: string, draw: (body: HTMLElement, close: () => void) => void) => {
        const sheet = { title, body: document.createElement("div"), closed: false };
        document.body.append(sheet.body);
        sheets.push(sheet);
        draw(sheet.body, () => void (sheet.closed = true));
      },
      toast: vi.fn(),
    },
    commands: { invoke: vi.fn(), register: (id: string, run: () => unknown) => (commands.set(id, run), () => commands.delete(id)) },
    log: { info: vi.fn(), error: vi.fn() },
    subscriptions,
  };
  return {
    ctx: ctx as unknown as PlatformContext,
    raw: ctx,
    layers,
    scenes,
    writes,
    sheets,
    added,
    transforms,
    patches,
    panels,
    commands,
    saved: () => state as Saved,
    /** The state as an undo or a reload would leave it (the plugin did not write it). */
    setState(v: unknown) {
      state = v;
      fire(listeners.state);
    },
    switchTo(id: string) {
      leave();
      const to = others.get(id);
      state = to?.state;
      layers.push(...(to?.layers ?? []));
      for (const s of scenes) s.active = s.id === id;
      fire(listeners.workspace);
    },
    layer: (name: string) => layers.find((l) => l.name === name)!,
  };
}

/** A collection document: members (`path` relative to it) placed into "world" (µm) by translations along x; `extra` transforms and systems added. */
function collection(name: string, nodes: { id: string; path: string; at?: number; attributes?: unknown }[], extra: { systems?: unknown[]; transforms?: unknown[] } = {}) {
  return {
    ome: {
      type: "collection",
      name,
      attributes: {
        scene: {
          coordinateSystems: [{ id: "world", name: "World", axes: ["z", "y", "x"].map((n) => ({ name: n, unit: "micrometer" })) }, ...(extra.systems ?? [])],
          coordinateTransformations: [
            ...nodes.filter((n) => n.at !== undefined).map((n) => ({ type: "translation", translation: [0, 0, n.at], input: { id: n.id }, output: { id: "world" } })),
            ...(extra.transforms ?? []),
          ],
        },
      },
      nodes: nodes.map((n) => ({ type: "multiscale", name: n.id.toUpperCase(), id: n.id, path: { type: "zarr", path: n.path }, ...(n.attributes ? { attributes: n.attributes } : {}) })),
    },
  };
}

/** Presses a box of the drawing. */
function pressBox(panel: HTMLElement, key: string) {
  const box = [...panel.querySelectorAll(".cl-node")].find((b) => b.getAttribute("data-key") === key);
  if (box === undefined) throw new Error(`no box ${key}`);
  dom.fire(box, "click");
}

let dom: FakeDom;
let table: Map<string, Answer>;
let fetched: ReturnType<typeof fakeFetch>;
let n = 0;
/** A fresh host for each test, so images read once per page are read again. */
const host = () => `https://t${++n}.example.org`;

beforeEach(() => {
  dom = fakeDocument();
  table = new Map();
  fetched = fakeFetch(table);
  vi.stubGlobal("fetch", fetched.fetch);
  vi.stubGlobal("location", { href: "http://127.0.0.1:4180/" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  dom.restore();
});

describe("finding collections above the workspace's images", () => {
  it("asks each parent group once, and offers the collection found in the panel", async () => {
    const h = host();
    table.set(`${h}/atlas/zarr.json`, collection("Atlas set", []));
    const w = fakeContext([{ name: "brain", source: `zarr://${h}/atlas/brain.ome.zarr` }]);
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await settle();
    expect(fetched.asked).toEqual([`${h}/atlas/zarr.json`]);
    expect(dom.text(panel)).toContain("This workspace's images are in a collection already: Atlas set Open it");
    expect(dom.text(panel)).toContain("No OME-Zarr images in this scene to make a collection of.");
    await c.discover();
    expect(fetched.asked).toHaveLength(1);
  });

  it("gives up on a group that does not answer in time, and says so in the log", async () => {
    const h = host();
    table.set(`${h}/slow/zarr.json`, new DOMException("timed out", "TimeoutError"));
    const w = fakeContext([{ name: "brain", source: `zarr://${h}/slow/brain.ome.zarr` }]);
    new Collections(w.ctx);
    await settle();
    expect(w.raw.log.error).toHaveBeenCalledWith(`Looking for a collection at ${h}/slow: no answer in ${READ_TIMEOUT / 1000} s.`);
    // Every read is given a deadline.
    expect((fetched.fetch.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) });
  });
});

describe("opening a collection in a tab", () => {
  it("says plainly when the address does not answer in time", async () => {
    const h = host();
    table.set(`${h}/c.json`, new DOMException("timed out", "TimeoutError"));
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    expect(await c.openUrl(`${h}/c.json`)).toBe(false);
    expect(dom.text(panel)).toContain(`Could not read the collection at ${h}/c.json: no answer in 15 s`);
    expect(w.raw.workspace.newScene).not.toHaveBeenCalled();
  });

  it("opens the example in a tab of its own: a layer per member, placed in its first system", async () => {
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    expect(await c.openUrl(EXAMPLE_URL)).toBe(true);
    await settle();
    expect(w.raw.workspace.newScene).toHaveBeenCalledWith({ name: "srb_gallery", kind: COLLECTION_KIND });
    expect(w.saved()).toEqual({ url: EXAMPLE_URL, system: "gallery" });
    expect(w.added.map((a) => a.kind)).toEqual(["image", "image", "image"]);
    // Moved right by 170 000 µm: 170 mm along x (Neuroglancer's matrix is column-major, in 1 µm voxels here: mm / 1e-3 m).
    expect(w.layer("SRB 2026a, moved right").matrix[12]).toBeCloseTo(170);
    const text = dom.text(panel);
    expect(text).toContain("Images 3");
    expect(text).toContain("Moved 170 mm; about 70 mm from");
    expect(text).toContain(`Read from ${EXAMPLE_URL}.`);
    expect(text).not.toContain("Make the collection");
  });

  it("adds a label image as a segmentation, by its metadata or its labels group", async () => {
    const h = host();
    table.set(`${h}/seg.ome.zarr/zarr.json`, { attributes: { ome: { "image-label": { version: "0.5" }, multiscales: [] } } });
    const doc = collection("labelled", [
      { id: "img", path: `${h}/img.ome.zarr`, at: 0 },
      { id: "seg", path: `${h}/seg.ome.zarr`, at: 0 },
      { id: "cells", path: `${h}/img.ome.zarr/labels/cells`, at: 0 },
    ]);
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openDocument(doc);
    await settle();
    expect(w.added.map((a) => `${a.name} ${a.kind}`)).toEqual(["IMG image", "SEG segmentation", "CELLS segmentation"]);
    expect([...panel.querySelectorAll(".cl-row")].map((x) => dom.text(x).includes("Labels, 100 × 80 × 60 mm"))).toEqual([false, true, true]);
  });

  it("names each member's Zarr version in its source, from the metadata it read, so Neuroglancer looks for no other's", async () => {
    const h = host();
    table.set(`${h}/v3.ome.zarr/zarr.json`, { zarr_format: 3, node_type: "group", attributes: { ome: { multiscales: [] } } });
    table.set(`${h}/v2.ome.zarr/.zattrs`, { multiscales: [] });
    const doc = collection("versions", [
      { id: "v3", path: `${h}/v3.ome.zarr`, at: 0 },
      { id: "v2", path: `${h}/v2.ome.zarr`, at: 0 },
      { id: "none", path: `${h}/none.ome.zarr`, at: 0 },
    ]);
    const w = fakeContext();
    const c = new Collections(w.ctx);
    renderPanel(c, dom.host());
    await c.openDocument(doc);
    await settle();
    expect(w.added.map((a) => a.source)).toEqual([`zarr3://${h}/v3.ome.zarr/`, `zarr2://${h}/v2.ome.zarr/`, `zarr://${h}/none.ome.zarr/`]);
    // The metadata read once each, to tell labels from images: no other read to name the version.
    expect(fetched.asked.filter((u) => u.startsWith(`${h}/v3.ome.zarr/`))).toEqual([`${h}/v3.ome.zarr/zarr.json`]);
  });

  it("hides a member it cannot place, and names the transform kinds it does not apply", async () => {
    const h = host();
    const doc = collection("partly", [{ id: "a", path: `${h}/a.zarr`, at: 5 }, { id: "b", path: `${h}/b.zarr` }, { id: "c", path: `${h}/c.zarr` }], {
      transforms: [{ type: "byDimension", input: { id: "b" }, output: { id: "world" }, transformations: [] }],
    });
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openDocument(doc);
    await settle();
    expect(w.layer("A").visible).toBe(true);
    expect(w.layer("B").visible).toBe(false);
    const rows = [...panel.querySelectorAll(".cl-row")].map((x) => dom.text(x));
    expect(rows[1]).toContain("Not shown: its link is of a kind not applied here (byDimension).");
    expect(rows[2]).toContain("Not shown: nothing joins it to World.");
    expect(dom.text(panel)).toContain("1 of 3 images is joined to it.");
    // One press joins it, where its own file puts it.
    dom.find(panel, "button", "Place it as its file says").click();
    await settle();
    expect(w.layer("C").visible).toBe(true);
    expect((w.saved().doc as ReturnType<typeof collection>).ome.attributes.scene.coordinateTransformations.at(-1)).toEqual({ type: "identity", input: { id: "c" }, output: { id: "world" } });
  });

  it("says a system's unit it does not know is read as mm", async () => {
    const h = host();
    const doc = collection("odd", [{ id: "a", path: `${h}/a.zarr`, at: 0 }], { systems: [{ id: "px", axes: ["z", "y", "x"].map((name) => ({ name, unit: "pixel" })) }] });
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openDocument(doc);
    await settle();
    pressBox(panel, "s:px");
    expect(dom.text(panel)).toContain("in pixel (a unit not known here, read as mm)");
    pressBox(panel, "s:world");
    expect(dom.text(panel)).toContain("Axes z, y, x, in µm. 1 image is joined to it");
  });
});

describe("placing many members", () => {
  it("places the others while one member's metadata hangs, in the collection's order", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = host();
      // B's metadata never answers.
      table.set(`${h}/b.zarr/zarr.json`, new Promise(() => {}));
      const doc = collection("slow one", ["a", "b", "c", "d", "e", "f"].map((id, i) => ({ id, path: `${h}/${id}.zarr`, at: i })));
      const w = fakeContext();
      const c = new Collections(w.ctx);
      void c.openDocument(doc);
      await settle();
      // A at once; the rest wait their turn behind B, but only for a while.
      expect(w.added.map((a) => a.name)).toEqual(["A"]);
      await vi.advanceTimersByTimeAsync(ORDER_WAIT);
      await settle();
      expect(w.added.map((a) => a.name)).toEqual(["A", "C", "D", "E", "F"]);
      // A lies where its file puts it: nothing to set.
      expect(w.transforms.map((t) => t.layer)).toEqual(["C", "D", "E", "F"]);
      expect(w.layer("F").matrix[12]).toBeCloseTo(0.005);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for several members' metadata at once, and adds their layers in order", async () => {
    const h = host();
    const answers = ["a", "b", "c"].map((id) => {
      const d = deferred<unknown>();
      table.set(`${h}/${id}.zarr/zarr.json`, d.promise);
      return d;
    });
    const doc = collection("three", ["a", "b", "c"].map((id) => ({ id, path: `${h}/${id}.zarr`, at: 0 })));
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const opening = c.openDocument(doc);
    await settle();
    // All three asked before any answered.
    expect(fetched.asked.filter((u) => u.endsWith("/zarr.json"))).toHaveLength(3);
    // Answered last to first: still added first to last.
    for (const d of answers.reverse()) {
      d.resolve({ attributes: { ome: { multiscales: [] } } });
      await settle();
    }
    await opening;
    expect(w.added.map((a) => a.name)).toEqual(["A", "B", "C"]);
  });

  it("answers once a collection is read without waiting for its members, when asked not to (the Add collection sheet)", async () => {
    const h = host();
    const hung = deferred<unknown>();
    table.set(`${h}/a.zarr/zarr.json`, hung.promise);
    const w = fakeContext();
    const c = new Collections(w.ctx);
    // The member's metadata never answers here, yet the collection is open.
    expect(await c.openDocument(collection("one", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]), undefined, false)).toBe(true);
    expect(w.added).toHaveLength(0);
    hung.resolve({ attributes: { ome: { multiscales: [] } } });
    await settle();
    expect(w.added.map((a) => a.name)).toEqual(["A"]);
  });

  it("keeps at most GROUPS_KEPT images' metadata, and lets go of it when another collection opens", async () => {
    const h = host();
    const many = Array.from({ length: GROUPS_KEPT + 20 }, (_, i) => ({ id: `m${i}`, path: `${h}/m${i}.zarr`, at: 0 }));
    const w = fakeContext();
    const c = new Collections(w.ctx);
    await c.openDocument(collection("many", many));
    expect(w.added).toHaveLength(GROUPS_KEPT + 20);
    expect(groupsKept()).toBe(GROUPS_KEPT);
    await c.openDocument(collection("two", many.slice(0, 2)));
    expect(groupsKept()).toBe(2);
  });
});

describe("following the tab's state", () => {
  it("reads the collection again after an undo or a reload, and the newer one when two race", async () => {
    const h = host();
    const first = deferred<unknown>();
    table.set(`${h}/one.json`, first.promise);
    table.set(`${h}/two.json`, collection("two", []));
    const w = fakeContext();
    w.scenes[0].kind = COLLECTION_KIND;
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    w.setState({ url: `${h}/one.json` });
    await settle();
    expect(dom.text(panel)).toContain("Reading the collection…");
    // While one.json is read, the state moves on to two.json (an undo): that one is shown.
    w.setState({ url: `${h}/two.json` });
    first.resolve(collection("one", []));
    await settle();
    expect((panel.querySelector(".cl-name") as HTMLInputElement).value).toBe("two");
    expect(dom.text(panel)).not.toContain("Reading the collection…");
    // An edited document is kept whole in the state, and read from there.
    w.setState({ doc: collection("three", []) });
    await settle();
    expect((panel.querySelector(".cl-name") as HTMLInputElement).value).toBe("three");
    expect(fetched.asked.filter((u) => u.endsWith(".json") && u.includes(h))).toEqual([`${h}/one.json`, `${h}/two.json`]);
  });

  it("does nothing outside a collection's tab", async () => {
    const w = fakeContext();
    const c = new Collections(w.ctx);
    w.setState({ url: "https://x.example.org/c.json" });
    await c.follow();
    expect(fetched.asked).toEqual([]);
  });
});

describe("generations", () => {
  it("stops placing for a system once another is chosen", async () => {
    const h = host();
    const meta = deferred<unknown>();
    table.set(`${h}/a.zarr/zarr.json`, meta.promise);
    const doc = collection("two systems", [{ id: "a", path: `${h}/a.zarr`, at: 1000 }], {
      systems: [{ id: "atlas", axes: ["z", "y", "x"].map((name) => ({ name, unit: "micrometer" })) }],
      transforms: [{ type: "translation", translation: [0, 0, 7000], input: { id: "a" }, output: { id: "atlas" } }],
    });
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const opening = c.openDocument(doc);
    await settle();
    // Still asking whether A is a label image: the choice of another system overtakes it.
    const choosing = c.choose("atlas");
    meta.resolve({ attributes: { ome: { multiscales: [] } } });
    await Promise.all([opening, choosing]);
    await settle();
    expect(w.transforms.map((t) => t.matrix[12])).toEqual([7]);
    expect(w.saved().system).toBe("atlas");
  });

  it("stops when the person switches to another scene", async () => {
    const h = host();
    const meta = deferred<unknown>();
    table.set(`${h}/a.zarr/zarr.json`, meta.promise);
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const opening = c.openDocument(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    await settle();
    w.switchTo("s1");
    meta.resolve({});
    await opening;
    expect(w.added).toEqual([]);
    // Back in the tab, it is placed after all.
    w.switchTo("s2");
    await settle();
    expect(w.added.map((a) => a.name)).toEqual(["A"]);
  });

  it("puts nothing of one collection's in another's tab, and goes on with it when the person is back", async () => {
    const h = host();
    const meta = deferred<unknown>();
    table.set(`${h}/slow.zarr/zarr.json`, meta.promise);
    const w = fakeContext();
    const c = new Collections(w.ctx);
    await c.openDocument(collection("one", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    const opening = c.openDocument(collection("two", [{ id: "b", path: `${h}/slow.zarr`, at: 7000 }]));
    await settle();
    w.switchTo("s2");
    meta.resolve({});
    await opening;
    await settle();
    expect(w.layers.map((l) => l.name)).toEqual(["A"]);
    expect(c.root!.name).toBe("one");
    w.switchTo("s3");
    await settle();
    expect(w.layers.map((l) => l.name)).toEqual(["B"]);
    expect(w.layer("B").matrix[12]).toBeCloseTo(7, 9);
  });
});

describe("changing it in the panel", () => {
  type Doc = ReturnType<typeof collection>;
  const transformsOf = (w: ReturnType<typeof fakeContext>) => (w.saved().doc as Doc).ome.attributes.scene.coordinateTransformations;
  const input = (panel: HTMLElement, label: string) => [...panel.querySelectorAll("input")].find((e) => e.getAttribute("aria-label") === label) as HTMLInputElement;
  async function opened(doc: unknown) {
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openDocument(doc);
    await settle();
    return { w, c, panel };
  }

  it("says that a layer was moved in the views, and keeps it as its link, or puts it back", async () => {
    const h = host();
    const { w, panel } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }, { id: "b", path: `${h}/b.zarr`, at: 0 }]));
    w.layer("A").matrix[13] = 2;
    w.layer("B").matrix[12] = 7;
    w.switchTo("s2");
    expect(dom.text(panel)).toContain("Moved in the views since: moved 2 mm.");
    dom.find(panel, "button", "Keep").click();
    await settle();
    expect(transformsOf(w)[0]).toEqual({ type: "translation", translation: [0, 2000, 0], input: { id: "a" }, output: { id: "world" } });
    expect(dom.text(panel)).not.toContain("moved 2 mm.");
    // Keeping one leaves the other where it was moved to.
    expect(w.layer("B").matrix[12]).toBe(7);
    dom.find(panel, "button", "Put back").click();
    await settle();
    expect(w.layer("B").matrix[12]).toBe(0);
    expect(dom.text(panel)).not.toContain("Moved in the views since");
  });

  it("keeps a move of an image that reaches the space by way of another in its own link", async () => {
    const h = host();
    const { w, c } = await opened(
      collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 1000 }], {
        systems: [{ id: "atlas", axes: ["z", "y", "x"].map((name) => ({ name, unit: "micrometer" })) }],
        transforms: [{ type: "translation", translation: [0, 0, 7000], input: { id: "world" }, output: { id: "atlas" } }],
      }),
    );
    await c.choose("atlas");
    expect(w.layer("A").matrix[12]).toBeCloseTo(8, 9);
    w.layer("A").matrix[12] = 10;
    await c.fromView(c.root!.nodes[0]);
    // 1 + 7 was 8 mm; now 10: its own link says 3, the link between the spaces is as it was.
    expect(transformsOf(w).map((t) => (t as { translation: number[] }).translation[2])).toEqual([3000, 7000]);
  });

  it("sets a link's move, turn and size as numbers about the image's middle, and as a matrix", async () => {
    const h = host();
    const { w, panel } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 5000 }]));
    pressBox(panel, "l:0|a|world");
    expect(dom.text(panel)).toContain("A → World Moved 5 mm.");
    expect(["x", "y", "z"].map((a) => input(panel, `Moved, mm, ${a}`).value)).toEqual(["5", "0", "0"]);
    const turn = input(panel, "Turned, °, z");
    dom.type(turn, "90");
    await settle();
    // Turned about the middle (50, 40, 30 mm), which still goes 5 mm along x: 90 - y, x - 10.
    const m = w.layer("A").matrix;
    expect([m[0], m[1], m[4], m[5]].map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, 1, -1, 0]);
    expect([m[12], m[13]].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([95, -10]);
    // The same boxes, brought up to date.
    expect(input(panel, "Turned, °, z")).toBe(turn);
    expect(dom.text(panel)).toContain("Moved 5 mm, turned 90.0°.");
    // A size of 0 would flatten it: refused.
    dom.type(input(panel, "Size, ×, x"), "0");
    expect(w.raw.ui.toast).toHaveBeenLastCalledWith("A size of 0 would flatten the image.", "error");
    const cells = [...panel.querySelector(".cl-matrix")!.querySelectorAll("input")].map((x) => Number((x as HTMLInputElement).value));
    expect(cells).toEqual([0, -1, 0, 95, 1, 0, 0, -10, 0, 0, 1, 0]);
    const paste = input(panel, "Paste twelve numbers");
    dom.type(paste, "1 0 0 1, 0 1 0 2; 0 0 1 3");
    await settle();
    expect(transformsOf(w)).toEqual([{ type: "translation", translation: [3000, 2000, 1000], input: { id: "a" }, output: { id: "world" } }]);
    dom.type(paste, "1 2 3");
    expect(w.raw.ui.toast).toHaveBeenLastCalledWith("Paste twelve numbers: rows x, y and z, each of four, the last in mm.", "error");
    expect(twelveNumbers("[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]")).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    dom.find(panel, "button", "Put it where its file does").click();
    await settle();
    expect((transformsOf(w)[0] as { type: string }).type).toBe("identity");
    dom.find(panel, "button", "Remove the link").click();
    await settle();
    expect(transformsOf(w)).toEqual([]);
    expect(dom.text(panel)).toContain("Not shown: nothing joins it to World.");
  });

  it("writes a link given from the space to the image the same way round", async () => {
    const h = host();
    const { w, panel } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr` }], { transforms: [{ type: "translation", translation: [0, 0, -4000], input: { id: "world" }, output: { id: "a" } }] }));
    expect(w.layer("A").matrix[12]).toBeCloseTo(4, 9);
    pressBox(panel, "l:0|world|a");
    expect(input(panel, "Moved, mm, x").value).toBe("4");
    dom.type(input(panel, "Moved, mm, x"), "6");
    await settle();
    expect(w.layer("A").matrix[12]).toBeCloseTo(6, 9);
    expect(transformsOf(w)[0]).toEqual({ type: "translation", translation: [0, 0, -6000], input: { id: "world" }, output: { id: "a" } });
  });

  it("adds a space and a link, one through a field too, and keeps what is being typed meanwhile", async () => {
    const h = host();
    const { w, panel } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }, { id: "b", path: `${h}/b.zarr`, at: 0 }]));
    const address = input(panel, "Image address");
    address.value = "https://half-typed";
    const remove = dom.find(panel, 'button[aria-label="Take B out of the collection"]');
    expect(remove.className).toBe("btn icon");
    remove.click();
    await settle();
    expect(input(panel, "Image address")).toBe(address);
    expect(address.value).toBe("https://half-typed");
    expect(dom.text(panel)).toContain("Images 1");
    expect(w.layers.map((l) => l.name)).toEqual(["A"]);
    dom.type(dom.find<HTMLInputElement>(panel, 'input[placeholder="Atlas"]'), "Atlas 1");
    dom.find(panel, "button", "Add the space").click();
    await settle();
    // Its editor is shown: nothing is in it yet, and one press joins it to the space shown.
    expect(dom.text(panel)).toContain("Nothing is joined to it.");
    dom.find(panel, "button", "Join it to World").click();
    await settle();
    // The same place, 1 mm being 1000 µm.
    expect(transformsOf(w).at(-1)).toEqual({ type: "scale", scale: [1000, 1000, 1000], input: { id: "atlas-1" }, output: { id: "world" } });
    expect(dom.text(panel)).toContain("1 image is joined to it, straight or by way of another space.");
    dom.type(dom.find<HTMLInputElement>(panel, 'input[placeholder="https://… (leave empty for numbers)"]'), `${h}/warp.zarr`);
    dom.find(panel, "button", "Add the link").click();
    await settle();
    expect(transformsOf(w).at(-1)).toEqual({ type: "displacements", path: `${h}/warp.zarr`, input: { id: "a" }, output: { id: "world" } });
    expect(dom.text(panel)).toContain("A → World Warped by a displacement field.");
  });

  it("adds an image where its own file puts it, and leaves an image the person hid hidden", async () => {
    const h = host();
    table.set(`${h}/new.ome.zarr/zarr.json`, { attributes: { ome: { multiscales: [{ axes: ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "millimeter" })) }] } } });
    const { w, panel } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    dom.find(panel, 'button[aria-label="Hide A"]').click();
    dom.type(input(panel, "Image address"), `${h}/new.ome.zarr`);
    dom.find(panel, "button", "Add").click();
    await settle();
    expect(w.layers.map((l) => [l.name, l.visible])).toEqual([["A", false], ["new", true]]);
    expect(transformsOf(w).at(-1)).toEqual({ type: "scale", scale: [1000, 1000, 1000], input: { id: "new-own" }, output: { id: "world" } });
    expect(w.layer("new").matrix[0]).toBeCloseTo(1, 9);
  });

  it("adds two images asked for one after the other, however slow the first", async () => {
    const h = host();
    const meta = deferred<unknown>();
    table.set(`${h}/one.zarr/zarr.json`, meta.promise);
    const { w, c } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    const first = c.addImage("one", `${h}/one.zarr`);
    await c.addImage("two", `${h}/two.zarr`);
    meta.resolve({});
    await first;
    await settle();
    expect(w.layers.map((l) => l.name)).toEqual(["A", "two", "one"]);
  });

  it("makes every change of the layers part of the person's one undo step", async () => {
    const h = host();
    const { w, c } = await opened(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    await c.edit({ op: "rename", name: "d" });
    expect(w.patches.length).toBeGreaterThan(0);
    expect(w.patches.every(Boolean)).toBe(true);
    expect(w.raw.workspace.renameScene).toHaveBeenCalledWith("s2", "d");
  });

  it("says why an image cannot be read, and reads it again when asked", async () => {
    const h = host();
    table.set(`${h}/a.zarr/zarr.json`, new TypeError("Failed to fetch"));
    table.set(`${h}/a.zarr/.zattrs`, new TypeError("Failed to fetch"));
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    const add = w.raw.workspace.addDataset.getMockImplementation()!;
    w.raw.workspace.addDataset.mockImplementation((spec) => {
      const id = add(spec);
      w.layers.at(-1)!.error = "Error fetching";
      return id;
    });
    await c.openDocument(collection("c", [{ id: "a", path: `${h}/a.zarr`, at: 0 }]));
    await settle();
    expect(dom.text(panel)).toContain("Its image could not be read: it could not be reached, or does not let web pages read it.");
    expect(w.layer("A").visible).toBe(false);
    // It answers now.
    table.set(`${h}/a.zarr/zarr.json`, { attributes: { ome: { multiscales: [] } } });
    w.raw.workspace.addDataset.mockImplementation(add);
    dom.find(panel, "button", "Try again").click();
    await settle();
    expect(dom.text(panel)).not.toContain("could not be read");
    expect(w.layer("A").visible).toBe(true);
    // Another address to Neuroglancer, which keeps that a file was not there; the same to a server, and here.
    expect(w.layer("A").source).toBe(`zarr3://${h}/./a.zarr/`);
    await c.edit({ op: "rename", name: "d" });
    expect(w.added).toHaveLength(2);
  });

  it("saves the JSON with the shared download, its addresses in full", async () => {
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const h = host();
    table.set(`${h}/set/c.json`, collection("My set", [{ id: "a", path: "a.zarr", at: 0 }]));
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openUrl(`${h}/set/c.json`);
    dom.find(panel, "button", "Save as a file").click();
    expect(created).toHaveBeenCalledTimes(1);
    expect(JSON.parse(c.json()).ome.nodes[0].path.path).toBe(`${h}/set/a.zarr`);
    created.mockRestore();
  });

  it("shows a collection that names no space, each image where its file puts it, and its first space takes them all", async () => {
    const h = host();
    const { w, panel } = await opened({ ome: { type: "collection", name: "bare", nodes: ["a", "b"].map((id) => ({ type: "multiscale", id, name: id, path: { type: "zarr", path: `${h}/${id}.zarr` } })) } });
    expect(w.layers.map((l) => l.visible)).toEqual([true, true]);
    expect(dom.text(panel)).toContain("It names no space its images share");
    dom.type(dom.find<HTMLInputElement>(panel, 'input[placeholder="Atlas"]'), "Atlas");
    dom.find(panel, "button", "Add the space").click();
    await settle();
    expect(w.saved().system).toBe("atlas");
    expect(transformsOf(w)).toHaveLength(2);
    expect(w.layers.map((l) => l.visible)).toEqual([true, true]);
  });
});

describe("the graph by keyboard", () => {
  it("takes the focus at one box, moves with the arrow keys, and chooses with Enter, at a hundred members", async () => {
    const h = host();
    const nodes = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, path: `${h}/m${i}.zarr`, at: i }));
    const doc = collection("hundred", nodes, {
      systems: [{ id: "mni", name: "MNI", axes: ["z", "y", "x"].map((name) => ({ name, unit: "millimeter" })) }],
      transforms: [{ type: "scale", scale: [1e-3, 1e-3, 1e-3], input: { id: "world" }, output: { id: "mni" } }],
    });
    const w = fakeContext();
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    await c.openDocument(doc);
    await settle();
    const boxes = () => [...panel.querySelectorAll(".cl-node")] as HTMLElement[];
    const graph = panel.querySelector(".cl-graph")!;
    expect(graph.getAttribute("role")).toBe("group");
    // World's 100 images folded, each with its link; one box in the tab order.
    expect(boxes().length).toBe(2 * (SHOWN - 1) + 1 + 1 + 1 + 1);
    expect(boxes().filter((b) => b.getAttribute("tabindex") === "0").map((b) => b.getAttribute("data-key"))).toEqual(["m:s:world:M0"]);
    expect(boxes()[0].getAttribute("aria-label")).toBe("image M0, in World");
    expect(boxes()[3].getAttribute("aria-label")).toBe("link M1 to World: moved 1 µm");
    boxes()[0].focus();
    dom.fire(document.activeElement!, "keydown", "ArrowRight");
    expect(document.activeElement?.getAttribute("data-key")).toBe("l:0|m0|world");
    dom.fire(document.activeElement!, "keydown", "ArrowRight");
    expect(document.activeElement?.getAttribute("data-key")).toBe("m:s:world:M1");
    // The roving tabindex follows.
    expect(boxes().filter((b) => b.getAttribute("tabindex") === "0").map((b) => b.getAttribute("data-key"))).toEqual(["m:s:world:M1"]);
    // Enter on an image selects its layer, and shows its link's numbers.
    dom.fire(document.activeElement!, "keydown", "Enter");
    await settle();
    expect(w.raw.workspace.selectLayer).toHaveBeenCalledWith("M1");
    expect(dom.text(panel)).toContain("M1 → World Moved 1 µm.");
    expect(document.activeElement?.getAttribute("data-key")).toBe("m:s:world:M1");
    // Enter on "+N more" opens the group; the focus stays on that box.
    dom.fire(document.activeElement!, "keydown", "End");
    for (let i = 0; i < 3; ++i) dom.fire(document.activeElement!, "keydown", "ArrowLeft");
    expect(document.activeElement?.getAttribute("data-key")).toBe("more:s:world");
    expect(dom.text(document.activeElement!)).toContain(`+${100 - (SHOWN - 1)} more`);
    dom.fire(document.activeElement!, "keydown", "Enter");
    await settle();
    expect(boxes().length).toBe(2 * 100 + 1 + 1 + 1 + 1);
    expect(document.activeElement?.getAttribute("data-key")).toBe("more:s:world");
    expect(dom.text(document.activeElement!)).toContain("Show fewer");
    // Enter on a space shows it below, with the button that shows the images in it; the focus stays.
    dom.fire(document.activeElement!, "keydown", "End");
    expect(document.activeElement?.getAttribute("data-key")).toBe("s:mni");
    dom.fire(document.activeElement!, "keydown", "Enter");
    await settle();
    expect(document.activeElement?.getAttribute("data-key")).toBe("s:mni");
    dom.find(panel, "button", "Show the images in it").click();
    for (let i = 0; i < 10; ++i) await settle();
    expect(w.saved().system).toBe("mni");
    expect(boxes().at(-1)!.getAttribute("aria-label")).toContain("space MNI, shown");
  });
});

describe("the Add collection sheet", () => {
  it("says in the panel what a collection of the scene would hold, and makes it as the scene looks", async () => {
    const w = fakeContext();
    const h = host();
    table.set(`${h}/one.ome.zarr/zarr.json`, { attributes: { ome: { multiscales: [{ axes: ["z", "y", "x"].map((name) => ({ name, type: "space", unit: "millimeter" })) }] } } });
    w.raw.workspace.addDataset({ source: `zarr://${h}/one.ome.zarr`, name: "one" });
    w.raw.workspace.addDataset({ source: `zarr://${h}/seg.ome.zarr`, name: "seg", kind: "segmentation" });
    w.raw.workspace.addDataset({ source: "precomputed://https://x.example.org/mesh", name: "mesh", kind: "segmentation" });
    w.added.length = 0;
    w.layer("one").shaderControls = { normalized: { range: [0, 4000] } };
    // Moved 12 mm along x, and mirrored there about its middle.
    w.layer("one").matrix.set([-1], 0);
    w.layer("one").matrix.set([112], 12);
    const c = new Collections(w.ctx);
    const panel = dom.host();
    renderPanel(c, panel);
    const text = dom.text(panel);
    expect(text).toContain("one 100 × 80 × 60 mm, voxels 1 mm Moved 12 mm, mirrored along x");
    expect(text).toContain("seg Labels, 100 × 80 × 60 mm");
    expect(text).toContain("mesh (not an OME-Zarr image)");
    dom.find(panel, "button", "Make the collection").click();
    await settle();
    // Nothing added afresh: the scene's own layers, with their contrast.
    expect(w.added).toEqual([]);
    expect(w.layers.map((l) => [l.name, l.type, l.shaderControls])).toEqual([["one", "image", { normalized: { range: [0, 4000] } }], ["seg", "segmentation", undefined]]);
    const doc = w.saved().doc as ReturnType<typeof collection>;
    // In the images' own unit.
    expect(doc.ome.attributes.scene.coordinateTransformations[0]).toEqual({ type: "sequence", transformations: [{ type: "scale", scale: [1, 1, -1] }, { type: "translation", translation: [0, 0, 112] }], input: { id: "one-own" }, output: { id: "shared-space" } });
    expect(doc.ome.nodes[1].attributes).toEqual({ labels: {} });
  });

  it("makes a collection of the scene's ticked images, its checkboxes the SDK's", async () => {
    const w = fakeContext();
    w.raw.workspace.addDataset({ source: "zarr://https://x.example.org/one.ome.zarr", name: "one" });
    w.raw.workspace.addDataset({ source: "zarr://https://x.example.org/two.ome.zarr", name: "two" });
    w.added.length = 0;
    // Its style goes in the head.
    Object.assign(document, { head: dom.host() });
    plugin.activate(w.ctx);
    w.commands.get(ADD_COLLECTION)!();
    const sheet = w.sheets[0].body;
    const boxes = [...sheet.querySelectorAll('input[type="checkbox"]')];
    expect(boxes.every((b) => (b.parentNode as HTMLElement | null)?.className === "choice")).toBe(true);
    dom.check(boxes[1] as HTMLInputElement, false);
    dom.find(sheet, "button", "Make the collection of 1").click();
    await settle();
    expect(w.sheets[0].closed).toBe(true);
    const doc = w.saved().doc as ReturnType<typeof collection>;
    expect(doc.ome.nodes.map((x) => x.name)).toEqual(["one"]);
    expect(w.panels.has(COLLECTIONS_PANEL)).toBe(true);
  });

  it("says why an address could not be opened, in the sheet", async () => {
    const w = fakeContext();
    const c = new Collections(w.ctx);
    showAddSheet(c);
    const sheet = w.sheets[0].body;
    dom.find(sheet, "button", "Open").click();
    await settle();
    expect(dom.text(sheet)).toContain("Enter a collection's address");
    expect(w.sheets[0].closed).toBe(false);
  });
});
