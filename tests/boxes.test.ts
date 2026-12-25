/** The scene's boxes, for every tool: those in annotation layers, how a tool reads one, and the control it takes one with. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { annotationBoxes, boxBetween, boxPicker, uprightOf } from "../src/sdk/boxes.js";
import { type FakeDom, fakeBoxes, fakeDocument } from "../src/sdk/testing.js";
import type { LayerTransform } from "../src/sdk/types.js";

const MM = 1e-3;
const dimensions = { x: [MM, "m"], y: [MM, "m"], z: [MM, "m"] };
const box = (id: string, pointA: number[], pointB: number[], more = {}) => ({ type: "axis_aligned_bounding_box", id, pointA, pointB, ...more });

describe("boxes in annotation layers", () => {
  it("are listed by their description or number, where the layer puts them", () => {
    const layers = [
      { name: "marks", annotations: [{ type: "point", id: "p", point: [1, 1, 1] }, box("a", [0, 0, 0], [2, 4, 6]), box("b", [5, 5, 5], [3, 3, 3], { description: "Tumour" })] },
      { name: "image" },
    ];
    // The layer is turned a quarter about z, moved 10 along x, and its steps are 2 mm.
    const space = { names: ["x", "y", "z"], units: ["m", "m", "m"] };
    const t = { rank: 3, input: { ...space, scales: [2 * MM, 2 * MM, 2 * MM] }, output: { ...space, scales: [MM, MM, MM] }, matrix: Float64Array.from([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]) } as unknown as LayerTransform;
    const [a, b] = annotationBoxes({ dimensions, layers, position: [0, 0, 0] } as never, () => undefined);
    expect(a).toEqual({ id: "a", name: "Box 1", from: "marks", centre: [1, 2, 3], axes: [[1, 0, 0], [0, 2, 0], [0, 0, 3]] });
    expect(b).toMatchObject({ name: "Tumour", centre: [4, 4, 4], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] });
    const [turned] = annotationBoxes({ dimensions, layers } as never, () => t);
    expect(turned.centre).toEqual([6, 2, 6]);
    expect(turned.axes.map((v) => v.map((x) => x + 0))).toEqual([[0, 2, 0], [-4, 0, 0], [0, 0, 6]]);
    // A quarter turn still lies along the scene's axes.
    expect(uprightOf(turned)).toEqual({ lower: [2, 0, 0], upper: [10, 4, 12], turned: false });
  });

  it("in a scene with time keep their place and say where they are now", () => {
    const layers = [{ name: "marks", annotations: [box("a", [0, 0, 0, 5], [2, 4, 6, 5])] }];
    const [a] = annotationBoxes({ dimensions: { ...dimensions, t: [1, "s"] }, layers } as never, () => undefined);
    expect(a.centre).toEqual([1, 2, 3, 5]);
    expect(a.axes).toEqual([[1, 0, 0, 0], [0, 2, 0, 0], [0, 0, 3, 0]]);
  });
});

describe("a turned box", () => {
  it("is read as the upright one round it, and said to be turned", () => {
    const s = Math.SQRT1_2;
    const { lower, upper, turned } = uprightOf({ id: "a", name: "A", centre: [0, 0, 0], axes: [[s, s, 0], [-s, s, 0], [0, 0, 1]] });
    expect(turned).toBe(true);
    expect([...lower, ...upper].map((v) => Number(v.toFixed(6)))).toEqual([-1.414214, -1.414214, -1, 1.414214, 1.414214, 1]);
  });
});

describe("Use a box…", () => {
  let dom: FakeDom;
  beforeEach(() => void (dom = fakeDocument()));
  afterEach(() => dom.restore());

  it("lists the boxes when pressed, gives the one chosen and closes; with none, says where to draw one", () => {
    const boxes = fakeBoxes();
    const take = vi.fn();
    const e = boxPicker({ boxes: boxes.boxes, viewer: { getState: () => ({ dimensions }) } }, take);
    const press = e.querySelector("button")!;
    expect(e.querySelector("li")).toBeNull();
    press.click();
    expect(dom.text(e)).toContain("No box is drawn in this scene. Draw one with Annotations");
    press.click();
    expect(dom.text(e)).not.toContain("No box");
    boxes.there.push({ ...boxBetween("a", "Tumour", [0, 0, 0], [2, 4, 6]), from: "marks" });
    press.click();
    expect(press.getAttribute("aria-expanded")).toBe("true");
    expect(dom.text(e.querySelector("li")!)).toContain("2 mm × 4 mm × 6 mm");
    (e.querySelector("button.box-pick") as HTMLButtonElement).click();
    expect(take).toHaveBeenCalledWith(boxes.there[0]);
    expect(e.querySelector("li")).toBeNull();
    expect(press.getAttribute("aria-expanded")).toBe("false");
  });
});
