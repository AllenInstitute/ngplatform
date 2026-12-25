/** The object table: tables from layers, places, colours, what it gives the views, and the panel. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerTransform, PlatformContext, SegmentProperties } from "@ngplatform/sdk";
import { cellText, find, joined, parseQuery, parseTable, tableOf, unknownColumn } from "@ngplatform/sdk/table";
import { type FakeDom, fakeDocument, fakeJobs, fakeSelection } from "@ngplatform/sdk/testing";
import { classed, given as givenTo, learn, LEARNT } from "../classes.js";
import { colouring, NONE, spanOf } from "../colours.js";
import { measuredTable } from "../measuring.js";
import { type Look, Objects } from "../model.js";
import { inSight, renderPanel, scrollFor } from "../panel.js";
import { globalPosition, layerTable } from "../sources.js";

const PROPERTIES: SegmentProperties = {
  ids: BigUint64Array.from([11n, 12n, 13n, 720575940379283651n]),
  numeric: [{ id: "volume", description: "Volume in µm³", values: Float32Array.from([5, 1, NaN, 9]), min: 1, max: 9 }],
  text: [{ id: "label", description: undefined, values: ["a", "b", "", "d"] }],
  tags: { names: ["basket", "L4"], descriptions: ["", ""], values: ["\u0000", "\u0000\u0001", "", "\u0001"] },
};
const DIMENSIONS = { x: [1e-6, "m"], y: [1e-6, "m"], z: [2e-6, "m"], t: [1, "s"] } as Record<string, [number, string]>;
/** A layer of 4 µm voxels put 100 µm along x. */
const TRANSFORM: LayerTransform = {
  rank: 3,
  input: { names: ["x", "y", "z"], scales: [4e-6, 4e-6, 4e-6], units: ["m", "m", "m"] },
  output: { names: ["x", "y", "z"], scales: [1e-6, 1e-6, 2e-6], units: ["m", "m", "m"] },
  matrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]),
  defaultMatrix: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]),
};

describe("a layer's own table", () => {
  it("has its ids, names, tags and numbers", () => {
    const t = layerTable("cells", PROPERTIES);
    expect(t.columns.map((c) => c.title)).toEqual(["Id", "Name", "Tags", "volume"]);
    expect(t.columns.map((c) => cellText(c, 1))).toEqual(["12", "b", "basket, L4", "1"]);
    expect(t.columns.map((c) => cellText(c, 2))).toEqual(["13", "", "", ""]);
    expect(t.ids![3]).toBe(720575940379283651n);
  });
  it("gives its columns to a file's rows, by id", () => {
    const file = parseTable("mine", "segment_id,score,volume\n13,0.5,1.5\n720575940379283651,0.7,2.5\n99,0.9,3.5\n");
    const t = joined(file, layerTable("cells", PROPERTIES));
    expect(t.rows).toBe(3);
    expect(t.columns.map((c) => c.title)).toEqual(["segment_id", "score", "volume", "Name", "Tags", "volume (cells)"]);
    expect(t.columns.map((c) => cellText(c, 1))).toEqual(["720575940379283651", "0.7", "2.5", "d", "L4", "9"]);
    expect(t.columns.map((c) => cellText(c, 2)).slice(3)).toEqual(["", "", ""]);
    const none = parseTable("other", "segment_id,score\n1,2.5\n");
    expect(joined(none, layerTable("cells", PROPERTIES))).toBe(none);
  });
});

describe("where a row is", () => {
  const at = (csv: string, unit: string, t?: LayerTransform) => globalPosition(parseTable("t", csv), 0, unit, DIMENSIONS, t);
  it("takes lengths as places in the space", () => {
    expect(at("x,y,z\n150.5,20,30\n", "um")).toEqual([150.5, 20, 15, NaN]);
    expect(at("x,y\n1.5,2\n", "mm")!.map(Math.round)).toEqual([1500, 2000, NaN, NaN]);
    expect(at("x,y,z\n150.5,20,30\n", "um", TRANSFORM)).toEqual([150.5, 20, 15, NaN]);
  });
  it("puts voxels through the layer's transform", () => {
    // The middle of voxel 10 is 10.5 × 4 µm = 42 µm on, from 100.
    expect(at("x,y,z\n10.0,0,1.0\n1.5,1.5,1.5\n", "voxel", TRANSFORM)).toEqual([142, 2, 3, NaN]);
    expect(at("x,y\n1.5,2\n", "voxel")).toBeUndefined();
  });
  it("goes with a layer the user has moved and turned", () => {
    // Turned a quarter about z (x to y), then 7 µm along x.
    const moved = { ...TRANSFORM, matrix: Float64Array.from([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 7, 0, 0, 1]) };
    // 150 µm is 50 µm into the layer along x, which is now along y; 20 along y is now -20 along x.
    const got = at("x,y,z\n150.0,20,30\n1.5,1.5,1.5\n", "um", moved)!;
    [-13, 50, 15].forEach((v, i) => expect(got[i]).toBeCloseTo(v, 9));
  });
  it("says nothing when the table does not", () => {
    expect(at("x,y\n1.5,2\n", "")).toBeUndefined();
    expect(at("volume\n1.5\n", "um")).toBeUndefined();
    expect(at("x,y\n,2.5\n1.5,2.5\n", "um")).toBeUndefined();
  });
});

describe("colours", () => {
  it("run along the colour map, and grey for no value", () => {
    const t = layerTable("cells", PROPERTIES);
    const { ids, rgb } = colouring(t, "number:volume", "grayscale", [1, 9])!;
    expect(ids).toBe(PROPERTIES.ids);
    expect([...rgb]).toEqual([128, 128, 128, 0, 0, 0, ...NONE, 255, 255, 255]);
    expect(spanOf(t.column("number:volume")!)[0]).toBeGreaterThanOrEqual(1);
  });
  it("give each name one, and none to ids", () => {
    const t = layerTable("cells", PROPERTIES);
    const { rgb } = colouring(t, "tags", "viridis")!;
    const of = (i: number) => rgb.slice(3 * i, 3 * i + 3).join();
    expect(new Set([of(0), of(1), of(3)]).size).toBe(3);
    expect(of(2)).toBe(NONE.join());
    expect(colouring(t, "id", "viridis")).toBeUndefined();
    expect(colouring(parseTable("t", "a\n1.5\n"), "a", "viridis")).toBeUndefined();
  });
});

describe("the rows in sight", () => {
  it("are those the scroll bar stands at", () => {
    expect(inSight(1000, 0, 220)).toEqual({ first: 0, shown: 12, above: 0, below: 988 * 22 });
    expect(inSight(1000, 2200, 220)).toMatchObject({ first: 100, above: 2200 });
    expect(inSight(5, 0, 220)).toEqual({ first: 0, shown: 5, above: 0, below: 0 });
    expect(inSight(1000, 1e9, 220).first).toBe(988);
  });
  it("reach the last of ten million, in a page of a height a browser can have", () => {
    const n = 1e7;
    const end = inSight(n, 8e6 - 220, 220);
    expect(end.first + end.shown).toBe(n);
    expect(end.above + end.shown * 22 + end.below).toBeLessThanOrEqual(8e6 + 1);
    for (const at of [0, 123456, n - 1]) {
      const s = inSight(n, scrollFor(n, at, 0, 220), 220);
      expect(at).toBeGreaterThanOrEqual(s.first);
      expect(at).toBeLessThan(s.first + s.shown);
    }
  });
});

/** A viewer with one segmentation, and what it was given. */
function setUp(look: Look = {}, properties: SegmentProperties | null = PROPERTIES) {
  let state: Look = look;
  const given = { visible: [] as (string[] | undefined)[], colours: [] as (number | undefined)[], shown: [] as bigint[], position: [] as number[][] };
  let cursor: (() => void) | undefined;
  let picked: ((at: number[]) => unknown) | undefined;
  const values: Record<string, unknown> = {};
  const ctx = {
    viewer: {
      layers: () => [{ name: "cells", type: "segmentation", visible: true, sources: [], ready: true }, { name: "image", type: "image", visible: true, sources: [], ready: true }],
      segmentProperties: (l: string) => (l === "cells" ? (properties ?? undefined) : undefined),
      setTemporaryVisibleSegments: (_l: string, ids?: BigUint64Array) => given.visible.push(ids && Array.from(ids, String)),
      setTemporarySegmentColours: (_l: string, c?: { ids: BigUint64Array }) => given.colours.push(c?.ids.length),
      showSegment: (_l: string, id: bigint) => (given.shown.push(id), false),
      setPosition: (p: number[]) => given.position.push(p),
      statePart: () => DIMENSIONS,
      layerTransform: () => TRANSFORM,
      cursor: () => ({ active: true, position: [], names: [], units: [], values }),
      onCursorChanged: (f: () => void) => ((cursor = f), () => {}),
    },
    views: { pick: (f: (at: number[]) => unknown) => ((picked = f), () => void (picked = undefined)) },
    workspace: fakeSelection("cells").workspace,
    state: { get: () => state, set: (v: Look) => void (state = v) },
    ui: { toast: vi.fn() },
    jobs: fakeJobs().jobs,
  } as unknown as PlatformContext;
  const model = new Objects(ctx);
  return { ctx, model, given, look: () => state, hover: (v: unknown) => ((values.cells = v), cursor?.()), click: async (v: unknown) => ((values.cells = v), await picked?.([1, 2])), picks: () => picked !== undefined };
}

describe("what the views are given", () => {
  it("only the objects found, once, and nothing when none is", () => {
    const { model, given } = setUp();
    model.link();
    expect(given.visible).toEqual([]);
    model.set({ query: "volume>4" });
    expect(given.visible).toEqual([]);
    model.set({ only: true });
    model.set({ sort: { key: "id", descending: true } });
    expect(given.visible).toEqual([["11", "720575940379283651"]]);
    model.set({ query: "nothing" });
    // An empty set would show every object.
    expect(given.visible[1]).toEqual(["18446744073709551615"]);
    model.set({ only: false });
    expect(given.visible[2]).toBeUndefined();
  });
  it("the column's colours, once, and the layer's own back", () => {
    const { model, given } = setUp();
    model.set({ colour: { key: "number:volume", map: "viridis" } });
    model.set({ query: "a" });
    expect(given.colours).toEqual([4]);
    model.set({ colour: { key: "number:volume", map: "magma" } });
    model.set({ colour: undefined });
    expect(given.colours).toEqual([4, 4, undefined]);
    model.dispose();
    expect(given.colours.length).toBe(3);
  });
  it("puts all back when it is turned off", () => {
    const { model, given } = setUp({ only: true, colour: { key: "tags", map: "viridis" } });
    model.link();
    model.dispose();
    expect(given.visible.at(-1)).toBeUndefined();
    expect(given.colours.at(-1)).toBeUndefined();
  });
  it("goes to a row's place, or says why not", () => {
    const { model, given } = setUp();
    expect(model.go(1)).toContain("no x, y and z columns");
    model.add(parseTable("mine", "label,x,y,z\n12,150.5,20,30\n13,1.5,2,3\n"));
    expect(model.look).toMatchObject({ file: "mine", layer: "cells" });
    expect(model.go(0)).toContain("Say what the positions count");
    model.set({ unit: "um" });
    expect(model.go(0)).toBeUndefined();
    expect(given.position).toEqual([[150.5, 20, 15, NaN]]);
    expect(given.shown).toEqual([12n, 12n, 12n]);
  });
  it("knows the object under the mouse", () => {
    const { model, hover } = setUp();
    for (const [value, row] of [[{ value: "12" }, 1], [{ value: { key: "720575940379283651", label: "cell 1 #basket" } }, 3], [{ value: { key: "99", value: "13" } }, 2], [{ value: "7" }, undefined], [undefined, undefined], [null, undefined]] as const) {
      hover(value);
      expect(model.underMouse(), String(value)).toBe(row);
    }
  });
});

describe("the panel", () => {
  let dom: FakeDom;
  beforeEach(() => void (dom = fakeDocument()));
  afterEach(() => dom.restore());
  const open = (s: ReturnType<typeof setUp>) => {
    const host = dom.host();
    const off = renderPanel(s.ctx, s.model, host);
    return { host, off, rows: () => Array.from(host.querySelectorAll<HTMLElement>("tr")).filter((r) => r.getAttribute("data-row") !== null).map((r) => dom.text(r)) };
  };

  it("lists the objects, sorts them by a title and finds them by a query", () => {
    vi.useFakeTimers();
    const s = setUp();
    const { host, rows } = open(s);
    expect(dom.text(host)).toContain("4 objects");
    expect(rows()[1]).toBe("12 b basket, L4 1");
    dom.find(host, "th", "volume").click();
    expect(rows().map((r) => r.split(" ")[0])).toEqual(["12", "11", "720575940379283651", "13"]);
    dom.type(host.querySelector(".ob-search")!, "tags:basket");
    expect(s.look().query).toBe("tags:basket");
    expect(dom.text(host)).toContain("2 of 4");
    expect(rows().length).toBe(2);
    // Typed, and a switch pressed before the table has looked: nothing typed is lost.
    const box = host.querySelector<HTMLInputElement>(".ob-search")!;
    box.value = "tags:L4";
    dom.fire(box, "input");
    s.model.set({ only: true });
    expect(box.value).toBe("tags:L4");
    vi.advanceTimersByTime(200);
    expect(s.look()).toMatchObject({ query: "tags:L4", only: true });
    vi.useRealTimers();
  });

  it("keeps the names clicked in the plot, and lets them go", () => {
    const s = setUp({ plot: { kind: "values", x: "tags" } });
    const { host, rows } = open(s);
    const name = Array.from(host.querySelectorAll<HTMLElement>(".ob-name")).find((b) => dom.text(b).startsWith("L4"))!;
    name.click();
    expect(s.look().picks).toEqual({ tags: ["L4"] });
    expect(rows().length).toBe(1);
    // The others are still there to be picked.
    expect(host.querySelectorAll(".ob-name").length).toBe(4);
    dom.find(host, "button", "Tags: L4 ×").click();
    expect(s.look().picks).toBeUndefined();
    expect(rows().length).toBe(4);
  });

  describe("measuring", () => {
    const LEVELS = [[4096, 4096, 4096], [512, 256, 128]].map((size, i) => ({ size, voxelSize: i + 1, voxelToRas: new Float64Array(16), type: "uint32" }));
    /** The panel with a measurer that answers when told. */
    const measuring = (s: ReturnType<typeof setUp>) => {
      const asked: { ask: unknown; signal: AbortSignal; done: () => void; fail: (e: Error) => void }[] = [];
      const host = dom.host();
      const off = renderPanel(s.ctx, s.model, host, {
        layers: () => ["cells"],
        images: () => ["image"],
        levels: async () => LEVELS as never,
        measure: (ask, progress, signal) =>
          new Promise((done, fail) => {
            progress(1, 4);
            const table = measuredTable("cells measured", BigUint64Array.of(11n, 13n), [["voxels", Float64Array.of(30, 40)], ["y", Float64Array.of(1, 2)], ["x", Float64Array.of(3, 4)]]);
            asked.push({ ask, signal, done: () => done({ table, level: 1, imageLevel: 0, unread: 0 }), fail });
            signal.addEventListener("abort", () => fail(new DOMException("cancelled", "AbortError")));
          }),
      });
      const settle = async () => void (await new Promise((r) => setTimeout(r, 0)));
      return { host, off, asked, settle, press: (name: string) => dom.find(host, "button", name).click() };
    };

    it("makes a table of the layer's objects, beside the layer's own columns", async () => {
      const s = setUp();
      const { host, asked, settle, press } = measuring(s);
      press("Measure…");
      await settle();
      // The finest level is too large for the page, and it says what to do.
      expect(dom.text(host)).toContain("The block runner measures it whole");
      expect(dom.text(host)).toContain("1: 512 × 256 × 128 voxels");
      expect(dom.text(host)).not.toContain("0: 4,096");
      const deep = Array.from(host.querySelectorAll<HTMLSelectElement>("select")).find((e) => e.getAttribute("aria-label")?.startsWith("The thickest"))!;
      deep.value = "8";
      dom.fire(deep, "change");
      press("Measure");
      expect(asked[0].ask).toMatchObject({ layer: "cells", image: "image", thickness: 8 });
      expect(dom.text(host)).toContain("25 %");
      asked[0].done();
      await settle();
      expect(s.look()).toMatchObject({ file: "cells measured", layer: "cells", unit: "voxel", measured: { image: "image", level: 1, imageLevel: 0, thickness: 8 } });
      expect(s.model.table()!.columns.map((c) => c.title)).toEqual(["Id", "voxels", "y", "x", "Name", "Tags", "volume"]);
      expect(host.querySelector(".ob-measure")).toBeNull();
      s.model.choose({ layer: "cells" });
      expect(s.look().measured).toBeUndefined();
      s.model.choose({ file: "cells measured", layer: "cells" });
      expect(s.look().measured).toMatchObject({ level: 1 });
    });

    it("stops when told, and says what went wrong", async () => {
      const s = setUp();
      const { host, asked, settle, press } = measuring(s);
      press("Measure…");
      press("Measure");
      press("Stop");
      await settle();
      expect(asked[0].signal.aborted).toBe(true);
      expect(dom.text(host)).not.toContain("Could not");
      press("Measure");
      asked[1].fail(new Error("no such level"));
      await settle();
      expect(dom.text(host)).toContain("Could not measure cells: no such level");
      expect(s.look().file).toBeUndefined();
    });

    it("measures again what a link says, keeping what was asked of it", async () => {
      const look: Look = { file: "cells measured", layer: "cells", unit: "voxel", query: "voxels>35", colour: { key: "measured:voxels", map: "viridis" }, measured: { level: 1, thickness: 8 } };
      const s = setUp(look);
      const { host, asked, settle, press } = measuring(s);
      expect(dom.text(host)).toContain("measure them again to see the rows");
      press("Measure");
      expect(asked[0].ask).toEqual({ layer: "cells", image: undefined, level: 1, thickness: 8 });
      asked[0].done();
      await settle();
      await settle();
      expect(s.look()).toMatchObject(look);
      expect(s.model.rows().rows.length).toBe(1);
    });
  });

  it("goes to a clicked row and marks it", () => {
    const s = setUp();
    const { host } = open(s);
    const row = Array.from(host.querySelectorAll<HTMLElement>("tr")).filter((r) => r.getAttribute("data-row") !== null)[2];
    row.click();
    expect(s.given.shown).toEqual([13n]);
    expect(dom.text(host)).toContain("Where this object is, is not known");
    expect(host.querySelector(".ob-current")?.getAttribute("data-row")).toBe("2");
  });

  it("says what to do without a table, or without the file a link was made with", () => {
    expect(dom.text(open(setUp({}, null)).host)).toContain("No layer here comes with a table");
    expect(dom.text(open(setUp({ file: "mine", layer: "cells" })).host)).toContain("made with the table mine");
  });

  it("draws every plot, coloured or not", () => {
    for (const colour of [undefined, { key: "number:volume", map: "viridis" }, { key: "tags", map: "viridis" }]) {
      for (const plot of [{ kind: "values" }, { kind: "scatter" }, { kind: "boxes" }, { kind: "values", x: "tags" }] as Look["plot"][]) {
        const s = setUp({ plot, colour });
        const { model } = s;
        model.add(tableOf("more", 3, [{ title: "label", values: [11n, 12n, 13n] }, { title: "score", values: [0.5, 1.5, 2.5] }]));
        model.set({ plot, colour });
        const { host, off } = open(s);
        expect(dom.text(host)).toContain("3 objects");
        off();
      }
    }
  });
});

describe("classes by example", () => {
  /** Two sorts of object: by size, and by a column of no use. */
  const made = (n: number, of = (i: number) => i % 3 === 0) => {
    const r = (i: number) => ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
    const rows = Array.from({ length: n }, (_v, i) => [i + 1, (of(i) ? 30 : 10) + 8 * r(i), r(i + 1000), i, i].join(","));
    return parseTable("made", `label,size,noise,x,y\n${rows.join("\n")}\n`);
  };
  const settled = async (m: Objects) => {
    for (let i = 0; i < 50 && (m.learnt === undefined || m.learnt.key !== JSON.stringify([m.look.classes!.names.length, m.look.classes!.examples, m.look.classes!.without])); ++i) await new Promise((r) => setTimeout(r, 5));
  };

  it("learns the others from a few, keeps what was given, and does not learn from places", async () => {
    const t = made(300);
    const examples = Object.fromEntries(Array.from({ length: 12 }, (_v, i) => [String(i + 1), i % 3 === 0 ? 1 : 0]));
    const classes = { names: ["small", "large"], examples };
    const l = (await learn(t, classes, () => false))!;
    // One column of two is noise, so a few of 300 go wrong.
    expect([...l.codes].filter((k, i) => k !== (i % 3 === 0 ? 1 : 0)).length).toBeLessThan(15);
    expect(l.held.judged).toBe(12);
    expect(l.held.right).toBeGreaterThanOrEqual(10);
    const shown = classed(t, { ...classes, examples: { ...examples, 2: 1 } }, l);
    expect(shown.columns.slice(0, 5).map((c) => c.title)).toEqual(["label", "Class", "Sure", "Example", "size"]);
    expect(cellText(shown.columns[1], 1)).toBe("large");
    expect(cellText(shown.columns[1], 4)).toBe("small");
    expect(cellText(shown.columns[3], 50)).toBe("");
    expect(shown.ids![7]).toBe(8n);
    expect(await learn(t, { ...classes, examples: { 1: 1, 4: 1 } }, () => false)).toBeUndefined();
    expect(await learn(t, { ...classes, without: ["size", "noise"].map((n) => t.columns.find((c) => c.title === n)!.key) }, () => false)).toBeUndefined();
    expect(await learn(t, classes, () => true)).toBeUndefined();
  });

  it("goes on past values that are missing", async () => {
    const t = parseTable("gaps", `label,size\n${Array.from({ length: 40 }, (_v, i) => `${i + 1},${i % 2 ? "" : i + 5}`).join("\n")}\n`);
    const l = (await learn(t, { names: ["none", "some"], examples: { 2: 0, 4: 0, 6: 0, 1: 1, 3: 1, 39: 1 } }, () => false))!;
    expect([...l.codes].every((k, i) => k === (i % 2 ? 0 : 1))).toBe(true);
  });

  it("are given by clicks in the views, coloured, saved, and go when removed", async () => {
    const s = setUp();
    const dom = fakeDocument();
    try {
      s.model.add(made(60), { layer: "cells", measured: undefined });
      const host = dom.host();
      const off = renderPanel(s.ctx, s.model, host);
      dom.find(host, "button", "Class by example…").click();
      expect(s.look().classes!.names).toEqual(["Class 1", "Class 2"]);
      expect(dom.text(host)).toContain("Two classes with an example each are needed");
      for (const id of [2, 3, 5, 6]) await s.click({ value: String(id) });
      // A click on nothing, and one taken back.
      await s.click(undefined);
      await s.click({ value: "6" });
      host.querySelectorAll<HTMLInputElement>("input").forEach((e) => e.getAttribute("aria-label") === "Clicks give Class 2" && dom.fire(e, "change"));
      for (const id of [1, 4, 7]) await s.click({ value: String(id) });
      expect(s.look().classes!.examples).toEqual({ 2: 0, 3: 0, 5: 0, 1: 1, 4: 1, 7: 1 });
      await settled(s.model);
      expect(s.look().colour).toEqual({ key: LEARNT, map: "viridis" });
      expect(s.given.colours.at(-1)).toBe(60);
      const c = s.model.table()!.column(LEARNT)!;
      expect(Array.from({ length: 60 }, (_v, i) => cellText(c, i) === (i % 3 === 0 ? "Class 2" : "Class 1")).filter(Boolean).length).toBeGreaterThan(50);
      expect(dom.text(host)).toMatch(/Learnt from 6 examples\. Each judged by the trees that had not seen it: \d of 6 right/);
      expect(await s.model.csv()!.text()).toMatch(/^label,Class,Sure,Example,size/);
      // In the rows: the example's own cell, and a key.
      host.querySelectorAll<HTMLElement>(".ob-give")[9].querySelector<HTMLElement>("button")!.click();
      expect(s.look().classes!.examples[10]).toBe(1);
      dom.fire(host.querySelector(".ob-rows")!, "keydown", "1");
      expect(s.look().classes!.examples[10]).toBe(0);
      // The same objects measured again keep their examples; another layer's do not have them.
      s.model.add(made(60), { layer: "cells", measured: undefined });
      expect(Object.keys(s.look().classes!.examples).length).toBe(7);
      expect(s.picks()).toBe(true);
      s.model.dropClass(0);
      expect(s.look().classes).toEqual({ names: ["Class 2"], examples: { 1: 0, 4: 0, 7: 0 } });
      s.model.set({ colour: { key: LEARNT, map: "viridis" }, picks: { [LEARNT]: ["Class 2"] } });
      dom.find(host, "button", "Remove the classes").click();
      expect(s.look()).not.toHaveProperty("classes");
      expect(s.look()).not.toHaveProperty("colour");
      expect(s.look()).not.toHaveProperty("picks");
      expect(s.picks()).toBe(false);
      off();
    } finally {
      dom.restore();
    }
  });

  it("a click waits for the value of the place clicked", async () => {
    const s = setUp();
    const cursor = { active: true, position: [5, 5], names: [], units: [], values: { cells: { value: "12" } } as Record<string, unknown> };
    s.ctx.viewer.cursor = () => cursor as never;
    // The mouse has just come from object 12 to object 13.
    const row = s.model.clicked([40, 5]);
    await new Promise((r) => setTimeout(r, 30));
    Object.assign(cursor, { position: [40.1, 5], values: { cells: { value: "13" } } });
    expect(await row).toBe(2);
  });

  it("does as well on real nuclei as it says of itself, from 50 clicks", async () => {
    // Measures of 569 nuclei images and what each was found to be (Wisconsin, 1995; CC BY 4.0), every third column.
    const { titles, rows, benign } = JSON.parse(readFileSync(new URL("./data/wisconsin_nuclei.json", import.meta.url), "utf8")) as { titles: string[]; rows: number[][]; benign: number[] };
    const t = parseTable("nuclei", `label,${titles.join(",")}\n${rows.map((r, i) => `${i + 1},${r.join(",")}`).join("\n")}\n`);
    // Eleven different fifties: one alone judges itself to within some 4 in a hundred.
    let [said, was] = [0, 0];
    for (let first = 0; first < 11; ++first) {
      const examples = Object.fromEntries(Array.from({ length: 50 }, (_v, i) => i * 11 + first).map((i) => [String(i + 1), benign[i]]));
      const classes = { names: ["malignant", "benign"], examples };
      const l = (await learn(t, classes, () => false))!;
      const by = givenTo(t, classes);
      const others = benign.map((b, i) => (by[i] < 0 ? Number(l.codes[i] === b) : -1)).filter((v) => v >= 0);
      const right = others.reduce((a, b) => a + b, 0) / others.length;
      expect(others.length).toBe(519);
      expect(right).toBeGreaterThan(0.88);
      said += l.held.right / l.held.judged / 11;
      was += right / 11;
    }
    expect(was).toBeGreaterThan(0.92);
    expect(Math.abs(said - was)).toBeLessThan(0.02);
  });
});

describe("measurements of large structures", () => {
  it("are told in millimetres, and found by a title without its unit", () => {
    const ids = BigUint64Array.of(1n, 2n);
    const of = (size: number[]) => measuredTable("m", ids, [["size_um3", Float64Array.from(size)], ["surface_um2", Float64Array.of(5e6, 1e6)], ["x", Float64Array.of(1, 2)], ["y", Float64Array.of(1, 2)]]);
    const large = of([10.345e12, 9.212e12]);
    expect(large.columns.map((c) => c.title)).toEqual(["Id", "size (mm³)", "surface (mm²)", "x", "y"]);
    expect(cellText(large.columns[1], 0, 5)).toBe("10345");
    expect(cellText(large.columns[2], 0, 5)).toBe("5");
    expect(of([1640.9, 200]).columns[1].title).toBe("size (µm³)");
    expect(Array.from(find(large, { terms: parseQuery("size>10000") }))).toEqual([0]);
    expect(unknownColumn(large, parseQuery("volume>200"))).toBe("volume");
    expect(unknownColumn(large, parseQuery("size>200 thalamus x:3"))).toBeUndefined();
  });
});
