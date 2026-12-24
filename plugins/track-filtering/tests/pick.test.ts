/**
 * Picking a bundle: a click in a view makes the region there, Escape gives
 * it up, the rest of the tractogram steps back once the bundle holds
 * something and comes back when asked, a bundle is shown alone and back,
 * a dragged region's count follows, and lengths are measured where the file
 * has none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Json } from "@ngplatform/sdk";
import { colourLookOf } from "@ngplatform/sdk/colour_by";
import { fakeDocument } from "@ngplatform/sdk/testing";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { OWN_COLOUR_SHADER, TrackGroups } from "../plugin.js";
import { INFO, sphereGroup, world } from "./fake_context.js";

/** Long enough for a count to be asked for. */
const settle = () => vi.advanceTimersByTimeAsync(300);
const ONE_LEVEL = { ...INFO, levels: INFO.levels.slice(0, 1) };

describe("picking a bundle", () => {
  let dom: ReturnType<typeof fakeDocument>;
  beforeEach(() => {
    vi.useFakeTimers();
    dom = fakeDocument();
  });
  afterEach(() => {
    dom.restore();
    vi.useRealTimers();
  });
  async function made(...args: Parameters<typeof world>) {
    const w = world(...args);
    const groups = new TrackGroups(w.ctx, w.engines);
    await settle();
    const spec = (name: string) => (w.ng.layers as Json[]).find((l) => l.name === name)!;
    return { w, groups, spec };
  }

  it("waits for a click; Escape gives it up; pressed again it takes the views' centre", async () => {
    const { w, groups } = await made();
    groups.place("sphere", true);
    dom.fire(window as never, "keydown", "Escape");
    w.views.click([1, 2, 3]);
    expect(w.writes).toHaveLength(0);
    (w.ng.position as number[]).splice(0, 3, 4, 5, 6);
    groups.place("box", true);
    groups.place("box", true);
    expect(w.writes[0].groups[0].rois[0]).toMatchObject({ shape: "box", center: [4, 5, 6] });
    // It waits no more.
    w.views.click([1, 2, 3]);
    expect(groups["groups"]()).toHaveLength(1);
    groups.dispose();
  });

  it("puts the next region in the same bundle, and a fresh pick in a new one", async () => {
    const { w, groups } = await made();
    for (const [what, fresh] of [["sphere", true], ["disk", false], ["sphere", true]] as const) {
      groups.place(what, fresh);
      w.views.click([1, 0, 0]);
    }
    expect(groups["groups"]().map((g) => [g.name, g.rois.map((r) => r.shape)])).toEqual([["Bundle 1", ["sphere", "disk"]], ["Bundle 2", ["sphere"]]]);
    expect(groups["groups"]()[0].colour).not.toBe(groups["groups"]()[1].colour);
    groups.dispose();
  });

  it("places a region over one that is there already, which else is selected by a click", async () => {
    const { w, groups } = await made({ groups: [sphereGroup()], editing: "g1" });
    expect(w.views.shapes.get("g1r")!.onClick).toBeUndefined();
    groups.place("box", false);
    w.ctx.viewer.cursor = () => ({ active: true, position: [1, 2, 0], names: [], units: [], values: {} });
    w.views.shapes.get("g1r")!.onClick!();
    expect(groups["groups"]()[0].rois.map((r) => [r.shape, r.center])).toEqual([["sphere", [0, 0, 0]], ["box", [1, 2, 0]]]);
    expect(w.views.shapes.get("g1r")!.onClick).toBeUndefined();
    groups.dispose();
  });

  it("says when the file cannot be opened, and opens it again when asked", async () => {
    const w = world({ groups: [sphereGroup()], editing: "g1" });
    const roi = w.engines.roi;
    let fail = true;
    w.engines.roi = (url) => {
      const engine = roi(url);
      if (fail) Object.assign(engine, { ready: Promise.reject(new Error("404")) });
      return engine;
    };
    const groups = new TrackGroups(w.ctx, w.engines);
    await settle();
    expect(groups["results"].get("g1")).toMatchObject({ state: "error", detail: expect.stringContaining("The file could not be opened: 404") });
    fail = false;
    groups["retry"]("g1");
    await settle();
    w.readers[1].evaluations.at(-1)!.answer([1n]);
    await settle();
    expect(groups["results"].get("g1")).toMatchObject({ state: "exact", count: 1 });
    groups.dispose();
  });

  it("draws a bundle in its own colour, as Display's Colour by reads it", async () => {
    const { w, groups, spec } = await made();
    groups.place("sphere", true);
    w.views.click([1, 0, 0]);
    expect(spec("Bundle 1").skeletonRendering).toEqual({ shader: OWN_COLOUR_SHADER });
    expect(colourLookOf(OWN_COLOUR_SHADER)).toEqual({ by: "segment" });
    groups.dispose();
  });

  it("fades the rest once the first bundle holds something, and puts it back as it was", async () => {
    const { w, groups, spec } = await made({}, { info: ONE_LEVEL });
    spec("tracts").objectAlpha = 0.8;
    groups.place("sphere", true);
    w.views.click([1, 0, 0]);
    await settle();
    // Empty: nothing fades, or the view would be left with nothing in it.
    w.readers[0].evaluations.at(-1)!.answer([]);
    await settle();
    expect(groups.rest()).toBe("shown");
    groups["evaluateGroup"](groups["groups"]()[0], true);
    await settle();
    w.readers[0].evaluations.at(-1)!.answer([1n, 2n]);
    await settle();
    expect(groups.rest()).toBe("faint");
    expect(spec("tracts").objectAlpha).toBeLessThan(0.8);
    groups.setRest("hidden");
    expect(spec("tracts").visible).toBe(false);
    groups.setRest("shown");
    expect(spec("tracts")).toMatchObject({ objectAlpha: 0.8 });
    expect(spec("tracts").selectedAlpha).toBeUndefined();
    expect(spec("tracts").visible).not.toBe(false);
    // A second bundle leaves the rest as it was put.
    groups.place("sphere", true);
    w.views.click([2, 0, 0]);
    await settle();
    w.readers[0].evaluations.at(-1)!.answer([3n]);
    await settle();
    expect(groups.rest()).toBe("shown");
    groups.dispose();
  });

  it("shows one bundle alone, and everything again", async () => {
    const { groups, spec } = await made({ groups: [sphereGroup("g1", "Group 1"), sphereGroup("g2", "Group 2")], editing: "g1" });
    const shown = () => ["tracts", "Group 1", "Group 2"].filter((n) => spec(n).visible !== false);
    groups.only(groups["groups"]()[1]);
    expect(shown()).toEqual(["Group 2"]);
    groups.only(groups["groups"]()[1]);
    expect(shown()).toEqual(["tracts", "Group 1", "Group 2"]);
    groups.dispose();
  });

  it("counts again as a region is dragged: one count after another, the last place last", async () => {
    const { w, groups } = await made({ groups: [sphereGroup()], editing: "g1" }, { info: ONE_LEVEL });
    const tests = w.readers[0].evaluations;
    tests.at(-1)!.answer([1n]);
    await settle();
    const before = tests.length;
    const move = (x: number, done: boolean) => w.views.drag("g1r", { centre: [x, 0, 0], radii: [5, 5, 5] }, done);
    move(1, false);
    await settle();
    move(2, false);
    move(3, false);
    await settle();
    expect(tests.length).toBe(before + 1);
    tests.at(-1)!.answer([1n, 2n]);
    await settle();
    expect(groups["results"].get("g1")).toMatchObject({ count: 2, state: "exact" });
    // The place it had meanwhile reached is counted next.
    expect(tests.length).toBe(before + 2);
    expect(tests.at(-1)!.geometry.center[0]).toBeCloseTo(3);
    const steps = w.writes.length;
    // Held still for a while on the way: still one step, made when it is let go.
    await vi.advanceTimersByTimeAsync(3000);
    expect(w.writes.length).toBe(steps);
    const layer = () => ((w.ng.layers as Json[]).find((l) => l.name === "tracts regions")!.annotations as Json[])[0].center;
    expect(layer()).toEqual([0, 0, 0]);
    move(4, true);
    expect(layer()).toEqual([4, 0, 0]);
    expect(w.writes.length).toBe(steps + 1);
    await settle();
    tests.at(-1)!.answer([3n]);
    await settle();
    expect(groups["results"].get("g1")).toMatchObject({ count: 1, state: "exact" });
    groups.dispose();
  });

  it("measures the lengths of a bundle drawn from the file itself", async () => {
    const { w, groups } = await made({ groups: [sphereGroup()], editing: "g1" }, { info: ONE_LEVEL });
    w.readers[0].evaluations.at(-1)!.answer([1n, 2n]);
    await vi.advanceTimersByTimeAsync(2000);
    w.readers[0].reads.at(-1)!.answer();
    await settle();
    // Two straight lines, 20 mm each.
    expect(groups["countText"](groups["groups"]()[0])).toBe("2 streamlines · 33% · mean 20 mm");
    expect(w.opened).toHaveLength(0);
    // Another answer: its length is not said before it is measured.
    w.views.drag("g1r", { centre: [9, 0, 0], radii: [5, 5, 5] });
    await settle();
    w.readers[0].evaluations.at(-1)!.answer([1n]);
    await settle();
    expect(groups["countText"](groups["groups"]()[0])).toBe("1 streamline · 17%");
    groups.dispose();
  });
});

it("reads a label image's value under the mouse as a label", () => {
  expect(labelOf({ value: "17" })).toBe(17n);
  expect(labelOf({ value: 17n.toString() })).toBe(17n);
  expect(labelOf(undefined)).toBeUndefined();
  expect(labelOf({ value: null })).toBeUndefined();
});
