/**
 * Images whose files state no unit: what the user says of one is written
 * into the scene as its scales (src/core/image_units.ts), asked for once and
 * remembered (src/platform/image_units.ts), and read by the tools' own
 * readers (plugins/volume-view).
 */
import { describe, expect, it, vi } from "vitest";
import { parseOmeLevels, withStep } from "../plugins/volume-view/ome.js";
import { storeOf, withoutStep } from "../plugins/volume-view/sources.js";
import { distanceMm, globalSpace, spatialMm } from "../plugins/annotations/geometry.js";
import { measure } from "../plugins/annotations/measure.js";
import { GivenUnits, type GivenUnit, giveUnits, imageKey, metresNow, metresOf, noVoxelSize, type SourceSpace, statedVoxel } from "../src/core/image_units.js";
import { ImageUnits, type UnitQuestion } from "../src/platform/image_units.js";
import { askUnit, noteStep } from "../src/sdk/units.js";

type Dims = Record<string, [number, string]>;
type Json = Record<string, unknown>;
interface File {
  url: string;
  scales: number[];
  units: string[];
  /** The file's own offset, in its own steps. */
  offset?: number[];
}

const NAMES = ["x", "y", "z"];
const brain: File = { url: "https://example.org/brain.zarr/|zarr3:", scales: [2, 2, 4], units: ["", "", ""] };
const n5: File = { url: "https://example.org/cells.n5/|n5:", scales: [4e-9, 4e-9, 4e-9], units: ["m", "m", "m"] };
const atlas: File = { url: "https://example.org/atlas.zarr/|zarr3:", scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] };

/** What Neuroglancer makes of a scene: the first layer's scales are the scene's, and a source is the size its file says until the state says another. */
function scene(files: Record<string, File>) {
  const all = Object.values(files);
  const first = all[0];
  const state: Json = {
    dimensions: Object.fromEntries(NAMES.map((n, i) => [n, [first.scales[i], first.units[i]]])),
    layers: Object.entries(files).map(([name, { url }]) => ({ type: "image", name, source: url })),
    position: [10, 10, 10],
  };
  const space = (name: string): SourceSpace => {
    const file = files[name];
    const dims = state.dimensions as Dims;
    const { source } = (state.layers as Json[]).find((l) => l.name === name)!;
    const t = typeof source === "string" ? undefined : (source as { transform?: { matrix: number[][]; inputDimensions: Dims } }).transform;
    const input = t ? NAMES.map((n) => t.inputDimensions[n]) : NAMES.map((_, i): [number, string] => [file.scales[i], file.units[i]]);
    const out = NAMES.map((n) => dims[n][0]);
    const own = new Float64Array(16);
    NAMES.forEach((_, i) => {
      own[5 * i] = 1;
      own[12 + i] = ((file.offset?.[i] ?? 0) * input[i][0]) / file.scales[i] / out[i];
    });
    own[15] = 1;
    const matrix = Float64Array.from(own);
    t?.matrix.forEach((row, r) => row.forEach((v, c) => (matrix[4 * c + r] = v)));
    return {
      index: 0,
      url: file.url,
      transform: { rank: 3, input: { names: NAMES, scales: input.map((v) => v[0]), units: input.map((v) => v[1]) }, output: { names: NAMES, scales: out, units: NAMES.map((n) => dims[n][1]) }, matrix, defaultMatrix: own },
      stated: { scales: file.scales, units: file.units },
      noUnit: file === atlas ? undefined : file === n5 ? 1e-9 : 1,
    };
  };
  return { state, space };
}

/** Where a voxel of a layer is in the scene, in metres. */
function placed({ state, space }: ReturnType<typeof scene>, name: string, voxel: number[]): number[] {
  const { transform: t } = space(name);
  // Neuroglancer's matrices are ratios of lengths, their offsets in the output's steps.
  return NAMES.map((n, r) => voxel.reduce((sum, v, i) => sum + v * t.matrix[4 * i + r] * t.input.scales[i], 0) + t.matrix[12 + r] * (state.dimensions as Dims)[n][0]);
}

const near = (got: number[], want: number[]) => got.forEach((v, i) => expect(v / (want[i] || 1)).toBeCloseTo(want[i] === 0 ? 0 : 1, 9));

describe("a unit given to an image", () => {
  it("knows the voxel size a file gives without its unit, and a file that gives none", () => {
    const s = scene({ brain, cells: n5 });
    expect(statedVoxel(s.space("brain"))).toEqual([2, 2, 4]);
    expect(noVoxelSize(s.space("brain"))).toBe(false);
    expect(statedVoxel(s.space("cells"))).toEqual([4, 4, 4]);
    expect(metresNow(s.space("brain"))).toBeUndefined();
    // Neuroglancer's nanometres are not the file's.
    expect(metresNow(s.space("cells"))).toBeUndefined();
    expect(noVoxelSize(scene({ brain: { ...brain, scales: [1, 1, 1] } }).space("brain"))).toBe(true);
  });

  it("makes the scene that long, every coordinate as it was", () => {
    const s = scene({ brain: { ...brain, offset: [5, 0, 0] } });
    giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit: "micrometer" }) }]);
    expect(s.state.dimensions).toEqual({ x: [2e-6, "m"], y: [2e-6, "m"], z: [4e-6, "m"] });
    expect(s.state.position).toEqual([10, 10, 10]);
    near(placed(s, "brain", [0, 0, 0]), [5e-6, 0, 0]);
    near(placed(s, "brain", [1, 1, 1]), [7e-6, 2e-6, 4e-6]);
    near(metresNow(s.space("brain"))!, [1e-6, 1e-6, 1e-6]);
  });

  it("takes the voxel size said for a file that gives none", () => {
    const s = scene({ brain: { ...brain, scales: [1, 1, 1] } });
    giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit: "micrometer", voxel: [10, 10, 25] }) }]);
    near(placed(s, "brain", [1, 1, 1]), [10e-6, 10e-6, 25e-6]);
  });

  it("changes the image alone on another that states its unit, and lets the views find it again", () => {
    const s = scene({ atlas, brain });
    giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit: "millimeter" }) }], new Set(NAMES));
    expect(s.state.dimensions).toEqual({ x: [1e-3, "m"], y: [1e-3, "m"], z: [1e-3, "m"] });
    near(placed(s, "brain", [1, 1, 1]), [2e-3, 2e-3, 4e-3]);
    near(placed(s, "atlas", [1, 1, 1]), [1e-3, 1e-3, 1e-3]);
    expect(s.state.position).toBeUndefined();
  });

  it("makes a scene in no unit one of metres, though another image states its own", () => {
    // (Loaded first, the image without a unit gave the scene its scales.)
    const s = scene({ brain, atlas });
    giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit: "millimeter" }) }], new Set(NAMES));
    expect(s.state.dimensions).toEqual({ x: [2e-3, "m"], y: [2e-3, "m"], z: [4e-3, "m"] });
    near(placed(s, "brain", [1, 1, 1]), [2e-3, 2e-3, 4e-3]);
  });

  it("is given an N5 image in place of Neuroglancer's nanometres", () => {
    const s = scene({ cells: n5 });
    giveUnits(s.state, [{ layer: "cells", space: s.space("cells"), metres: metresOf({ unit: "micrometer" }) }]);
    near(placed(s, "cells", [1, 1, 1]), [4e-6, 4e-6, 4e-6]);
    near(metresNow(s.space("cells"))!, [1e-6, 1e-6, 1e-6]);
  });

  it("can be changed", () => {
    const s = scene({ brain });
    for (const unit of ["micrometer", "millimeter"]) giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit }) }]);
    near(placed(s, "brain", [1, 1, 1]), [2e-3, 2e-3, 4e-3]);
    expect(s.state.position).toEqual([10, 10, 10]);
  });

  it("leaves annotations on the voxels they were drawn on", () => {
    const s = scene({ brain });
    const own = { x: [2, ""], y: [2, ""], z: [4, ""] };
    (s.state.layers as Json[]).push({ type: "annotation", name: "marks", source: { url: "local://annotations", transform: { outputDimensions: { ...own }, inputDimensions: { "0": [2, ""], "1": [2, ""], "2": [4, ""] } } } });
    giveUnits(s.state, [{ layer: "brain", space: s.space("brain"), metres: metresOf({ unit: "micrometer" }) }]);
    const { transform } = (s.state.layers as { source: { transform: { outputDimensions: Dims; inputDimensions: Dims } } }[])[1].source;
    expect(transform.outputDimensions).toEqual(s.state.dimensions);
    expect(Object.values(transform.inputDimensions)).toEqual(Object.values(s.state.dimensions as Dims));
  });
});

describe("what was said", () => {
  it("is kept by address, however it is written, without a signed query, and what cannot be read is let go", () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    new GivenUnits(storage).set("zarr://https://example.org/brain.zarr/", { unit: "micrometer" });
    expect(new GivenUnits(storage).get(brain.url)).toEqual({ unit: "micrometer" });
    expect(imageKey("https://example.org/a.zarr?X-Amz-Signature=secret")).not.toContain("secret");
    kept.set("ngplatform.imageUnits", JSON.stringify({ a: { unit: "parsec-ish" }, b: { unit: "millimeter", voxel: [0, 1, 1] } }));
    expect(new GivenUnits(storage).get("a")).toBeUndefined();
    expect(new GivenUnits(storage).get("b")).toBeUndefined();
    kept.set("ngplatform.imageUnits", "{");
    expect(new GivenUnits(storage).get("a")).toBeUndefined();
    expect(new GivenUnits(undefined).get("a")).toBeUndefined();
  });
});

/** The service over a scene, its question answered by `answer`. */
function open(files: Record<string, File>, answer: (about: UnitQuestion) => GivenUnit | undefined, kept = new Map<string, string>(), hidden: string[] = []) {
  const s = scene(files);
  let changed = () => {};
  const question = vi.fn(async (about: UnitQuestion) => answer(about));
  const patchState = vi.fn((edit: (ng: Json) => void) => {
    edit(s.state);
    changed();
  });
  const engine = {
    layers: () => Object.keys(files).map((name) => ({ name, type: "image", visible: !hidden.includes(name) })),
    sourceSpaces: (name: string) => [s.space(name)],
    onLayersChanged: (l: () => void) => ((changed = l), () => {}),
  };
  const units = new ImageUnits(engine, { patchState }, { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) }, question);
  changed();
  return { ...s, units, question, patchState, kept };
}

describe("asking for a unit", () => {
  it("asks once, remembers it for the image, and gives it as the image next opens", async () => {
    const f = open({ brain }, () => ({ unit: "micrometer" }));
    expect(f.units.known()).toBe(false);
    expect(await Promise.all([f.units.ask(), f.units.ask()])).toEqual([true, true]);
    expect(f.question).toHaveBeenCalledTimes(1);
    expect(f.question.mock.calls[0][0]).toMatchObject({ layer: "brain", voxel: [2, 2, 4], n5: false, others: [] });
    expect(f.units.known()).toBe(true);
    expect(f.units.about("brain")!.voxel!.map((v) => Number(v.toPrecision(6)))).toEqual([0.002, 0.002, 0.004]);
    // Part of what is shown, not a change of the user's.
    expect(f.patchState.mock.calls.every(([, o]: unknown[]) => (o as { quiet?: boolean }).quiet)).toBe(true);
    const again = open({ brain }, () => undefined, f.kept);
    expect(again.units.known()).toBe(true);
    near(placed(again, "brain", [1, 0, 0]), [2e-6, 0, 0]);
    expect(again.question).not.toHaveBeenCalled();
  });

  it("is not asked again in the visit when it was left, but can be told", async () => {
    const said: GivenUnit[] = [];
    const f = open({ brain }, () => said[0]);
    expect(await f.units.ask()).toBe(false);
    expect(await f.units.ask()).toBe(false);
    expect(f.question).toHaveBeenCalledTimes(1);
    expect(f.units.about("brain")).toEqual({ n5: false });
    expect(f.patchState).not.toHaveBeenCalled();
    said.push({ unit: "nanometer" });
    expect(await f.units.change("brain")).toBe(true);
    expect(f.units.known()).toBe(true);
  });

  it("asks for an N5 image, and once for all that lie on each other", async () => {
    const f = open({ cells: n5, brain }, () => ({ unit: "micrometer" }));
    expect(await f.units.ask()).toBe(true);
    expect(f.question).toHaveBeenCalledTimes(1);
    expect(f.question.mock.calls[0][0]).toMatchObject({ layer: "cells", n5: true, others: ["brain"] });
    near(placed(f, "cells", [1, 1, 1]), [4e-6, 4e-6, 4e-6]);
    near(placed(f, "brain", [1, 1, 1]), [2e-6, 2e-6, 4e-6]);
  });

  it("asks nothing of images that state their unit, nor of one hidden unless it is named", async () => {
    expect(await open({ atlas }, () => undefined).units.ask()).toBe(true);
    const f = open({ atlas, brain }, () => ({ unit: "millimeter" }), new Map(), ["brain"]);
    expect(f.units.known()).toBe(true);
    expect(f.units.known(["brain"])).toBe(false);
    expect(await f.units.ask(["brain"])).toBe(true);
    // The atlas keeps its size.
    near(placed(f, "atlas", [1, 1, 1]), [1e-3, 1e-3, 1e-3]);
    near(placed(f, "brain", [1, 1, 1]), [2e-3, 2e-3, 4e-3]);
  });

  it("holds nothing up when every length can be told", () => {
    const ask = vi.fn(async () => true);
    expect(askUnit({ hasUnit: () => true, askUnit: ask })).toBeUndefined();
    expect(askUnit({})).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("the tools' own readers", () => {
  const group = (unit?: string) => ({
    ome: { version: "0.5", multiscales: [{ axes: ["z", "y", "x"].map((name) => ({ name, type: "space", ...(unit ? { unit } : {}) })), datasets: [{ path: "0", coordinateTransformations: [{ type: "scale", scale: [4, 2, 2] }] }] }] },
  });

  it("read an image in the unit it was given, and one that states its own as it is", () => {
    const [level] = parseOmeLevels("https://example.org/brain.zarr/", group()).levels;
    expect(withStep(level, undefined)).toBe(level);
    const given = withStep(level, [1e-3, 1e-3, 1e-3]);
    expect(given.unitAssumed).toBeUndefined();
    expect([0, 5, 10].map((i) => Number(Math.abs(given.voxelToRas[i]).toPrecision(6)))).toEqual([0.002, 0.002, 0.004]);
    const [stated] = parseOmeLevels("https://example.org/brain.zarr/", group("micrometer")).levels;
    expect(withStep(stated, [1, 1, 1])).toBe(stated);
  });

  it("are given the unit with the store's address, so what is kept by it is read again for another", () => {
    const source = "zarr://https://example.org/told.zarr";
    const plain = storeOf(source)!;
    expect(withoutStep(plain)).toEqual({ store: plain });
    noteStep(source, { mm: [0.001, 0.001, 0.002], taken: 1 });
    expect(withoutStep(storeOf(source)!)).toEqual({ store: plain, step: [0.001, 0.001, 0.002] });
    noteStep(source, undefined);
    expect(storeOf(source)).toBe(plain);
  });
});

describe("measuring where there is no unit", () => {
  const space = globalSpace({ dimensions: { x: [2, ""], y: [2, ""], z: [4, ""] } });

  it("gives no length, and none of 0", () => {
    expect(space.noUnit).toBe(true);
    const line = { type: "line" as const, id: "a", pointA: [0, 0, 0], pointB: [3, 0, 0] };
    const m = measure(line, "marks", (p) => Array.from(p), space)!;
    expect(m.value).toBeNaN();
    expect(m.sides).toBeUndefined();
    // Still told apart, to choose a level or a sample by.
    expect(distanceMm([0, 0, 0], [3, 0, 0], space)).toBe(6);
    expect(spatialMm([1, 1, 1], space)).toEqual([2, 2, 4]);
  });

  it("is as before in a space of lengths", () => {
    const metres = globalSpace({ dimensions: { x: [1e-6, "m"], y: [1e-6, "m"], z: [1e-6, "m"], t: [1, "s"] } });
    expect(metres.noUnit).toBeUndefined();
    expect(distanceMm([0, 0, 0, 0], [1000, 0, 0, 5], metres)).toBeCloseTo(1, 12);
  });
});
