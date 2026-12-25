/** Scenes side by side (src/core/linked_scenes.ts): one state of several, and a layout kept right as layers come and go. */
import { describe, expect, it } from "vitest";
import { isGrouped, linkScenes, settleLayout, viewersOf } from "../src/core/linked_scenes.js";
import { addScene, emptyPlatform, type Json, readPlatform } from "../src/core/workspace.js";

const mm = 1e-3;
const scene = (name: string, position: number[], layers: Json[], scale = mm): { name: string; ng: Json } => ({
  name,
  ng: { dimensions: { x: [scale, "m"], y: [scale, "m"], z: [scale, "m"] }, position, crossSectionScale: 2, layers, layout: "4panel-alt", selectedLayer: { layer: "brain" } },
});
const brain = { name: "brain", type: "image", source: "zarr://a" };

describe("scenes side by side", () => {
  it("have a view each with layers of its own, linked; the first one's place and names are kept", () => {
    const a = scene("One", [1, 2, 3], [brain]);
    const b = scene("Two", [4, 5, 6], [{ ...brain, source: "zarr://b" }, { name: "cells", type: "segmentation" }, { name: "dots", type: "annotation", linkedSegmentationLayer: { segments: "brain" } }]);
    const was = JSON.stringify([a, b]);
    const ng = linkScenes([a, b], { layout: "xy" });
    expect(JSON.stringify([a, b])).toBe(was);
    expect((ng.layers as Json[]).map((l) => l.name)).toEqual(["brain", "brain (Two)", "cells", "dots"]);
    expect((ng.layers as Json[])[3].linkedSegmentationLayer).toEqual({ segments: "brain (Two)" });
    expect(ng.position).toEqual([1, 2, 3]);
    expect(ng.selectedLayer).toBeUndefined();
    expect(ng.layout).toEqual({ type: "row", children: [{ type: "viewer", layers: ["brain"], layout: "xy" }, { type: "viewer", layers: ["brain (Two)", "cells", "dots"], layout: "xy" }] });
  });

  it("are in two rows when there are four", () => {
    const ng = linkScenes(["a", "b", "c", "d"].map((n) => scene(n, [0, 0, 0], [brain])), { layout: "3d" });
    expect((ng.layout as Json).type).toBe("column");
    expect(viewersOf(ng.layout).map((v) => (v.layers as string[])[0])).toEqual(["brain", "brain (b)", "brain (c)", "brain (d)"]);
  });

  it("can each start at its own place, in the first one's units", () => {
    const ng = linkScenes([scene("a", [1, 1, 1], [brain]), scene("b", [2000, 3000, 4000], [brain], 1e-6)], { layout: "xy", ownPlaces: true });
    const [one, two] = viewersOf(ng.layout);
    expect(one.position).toBeUndefined();
    const { link, value } = two.position as { link: string; value: number[] };
    expect(link).toBe("relative");
    value.forEach((v, i) => expect(v).toBeCloseTo([2, 3, 4][i], 9));
  });

  it("are refused, in words, when they cannot move together", () => {
    const voxels = { name: "raw", ng: { dimensions: { x: [1, ""], y: [1, ""] }, layers: [brain] } };
    expect(() => linkScenes([scene("a", [0, 0, 0], [brain]), voxels], { layout: "xy" })).toThrow("“raw” has x in voxels and “a” in m");
    expect(() => linkScenes([scene("a", [0, 0, 0], [brain]), { name: "t", ng: { dimensions: { t: [1, "s"] }, layers: [brain] } }], { layout: "xy" })).toThrow("no dimension in common");
    expect(() => linkScenes([scene("a", [0, 0, 0], [brain])], { layout: "xy" })).toThrow("two scenes");
  });

  it("keep the names of the scenes they show in a link", () => {
    const { platform } = addScene(emptyPlatform(), {}, { name: "Both", ng: { layout: "xy" }, views: ["a", "b"] });
    const read = readPlatform({ platform });
    expect(read.scenes.find((s) => s.name === "Both")?.views).toEqual(["a", "b"]);
  });
});

describe("a layout of views", () => {
  const layout = { type: "row", children: [{ type: "viewer", layers: ["a", "x"], layout: "xy" }, { type: "viewer", layers: ["b"], layout: "xy" }] };
  it("shows a layer just added in every view, and one left out on purpose in none", () => {
    expect(viewersOf(settleLayout(layout, ["a", "x", "b", "new", "out"], ["new"])).map((v) => v.layers)).toEqual([["a", "x", "new"], ["b", "new"]]);
  });
  it("loses the names of layers gone, and a view with none left", () => {
    expect(viewersOf(settleLayout(layout, ["a"])).map((v) => v.layers)).toEqual([["a"]]);
    expect(settleLayout(layout, [])).toBe("4panel-alt");
    expect(isGrouped("4panel")).toBe(false);
  });
});
