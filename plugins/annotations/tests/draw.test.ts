import { describe, expect, it } from "vitest";
import { asKept, keepOutOf, mmPerCoordinate, outline, placeReadout, shapeOf, sidesOf, toLayerOf, withSide } from "../draw.js";
import type { GlobalSpace } from "../geometry.js";
import { measure } from "../measure.js";
import { shapeRegion } from "../readings.js";
import { regionTest } from "../statistics.js";

const SPACE: GlobalSpace = { names: ["x", "y", "z"], scales: [1e-3, 1e-3, 2e-3], units: ["m", "m", "m"] };
const same = (p: ArrayLike<number>) => Array.from(p);

describe("shapes from the places clicked", () => {
  it("makes each as Neuroglancer's own tools would", () => {
    expect(shapeOf("point", [[1, 2, 3]], "a")).toEqual({ type: "point", id: "a", point: [1, 2, 3] });
    expect(shapeOf("line", [[1, 2, 3]], "a")).toBeUndefined();
    expect(shapeOf("box", [[1, 2, 3], [4, 0, 3]], "a")).toEqual({ type: "axis_aligned_bounding_box", id: "a", pointA: [1, 2, 3], pointB: [4, 0, 4] });
    expect(shapeOf("ellipsoid", [[1, 2, 3], [4, 0, 3]], "a")).toEqual({ type: "ellipsoid", id: "a", center: [1, 2, 3], radii: [3, 2, 0] });
    // A place clicked twice along a polyline is one.
    expect(shapeOf("polyline", [[0, 0, 0], [1, 0, 0], [1, 0, 0]], "a")).toEqual({ type: "polyline", id: "a", points: [[0, 0, 0], [1, 0, 0]] });
  });

  it("writes a shape as Neuroglancer writes it back, so loading it changes nothing", () => {
    const kept = asKept({ type: "line", id: "a", description: "x", pointA: [0.1, 2, 3], pointB: [4, 5, 6], props: [1] });
    expect(JSON.stringify(kept)).toBe(`{"pointA":[${Math.fround(0.1)},2,3],"pointB":[4,5,6],"type":"line","id":"a","description":"x","props":[1]}`);
    expect(JSON.stringify(asKept({ type: "polyline", id: "a", points: [[1, 2, 3], [4, 5, 6]] }))).toBe('{"points":[[1,2,3],[4,5,6]],"type":"polyline","id":"a"}');
  });

  it("outlines a box by its 12 edges, a flat one by the 4 in its section", () => {
    expect(outline({ type: "axis_aligned_bounding_box", id: "a", pointA: [0, 0, 0], pointB: [2, 3, 4] }).length).toBe(12);
    const flat = outline({ type: "axis_aligned_bounding_box", id: "a", pointA: [0, 0, 5], pointB: [2, 3, 6] });
    expect(flat.length).toBe(4);
    expect(flat.flat().every((p) => p[2] === 5)).toBe(true);
    expect(outline({ type: "ellipsoid", id: "a", center: [0, 0, 0], radii: [1, 2, 3] }).length).toBe(3);
    expect(outline({ type: "ellipsoid", id: "a", center: [0, 0, 0], radii: [1, 2, 0] }).length).toBe(1);
  });

  it("reads and sets sides in mm, whatever a coordinate is", () => {
    const mm = mmPerCoordinate(3, same, SPACE);
    expect(mm).toEqual([1, 1, 2]);
    const box = shapeOf("box", [[0, 0, 10], [4, 6, 10]], "a")!;
    expect(sidesOf(box, mm)).toEqual([4, 6, 0]);
    const deep = withSide(box, 2, 5, mm);
    expect(sidesOf(deep, mm)).toEqual([4, 6, 5]);
    expect(measure(deep, "", same, SPACE)).toMatchObject({ quantity: "volume", value: 120 });
    // A side of just one coordinate is not taken for a section.
    const one = withSide(box, 2, 2, mm);
    expect(sidesOf(one, mm)![2]).toBeCloseTo(2, 3);
    expect(measure(one, "", same, SPACE)!.quantity).toBe("volume");
    // And back to one section.
    expect(measure(withSide(deep, 2, 0, mm), "", same, SPACE)).toMatchObject({ quantity: "area", value: 24 });
    const ball = withSide({ type: "ellipsoid", id: "a", center: [0, 0, 0], radii: [1, 1, 0] }, 2, 8, mm);
    expect(ball.radii).toEqual([1, 1, 2]);
  });

  it("finds a layer's coordinates of a global position through a turn, a scale and a move", () => {
    const [c, s] = [Math.cos(0.3), Math.sin(0.3)];
    const toGlobal = (p: ArrayLike<number>) => [2 * (c * p[0] - s * p[1]) + 5, 2 * (s * p[0] + c * p[1]) - 1, NaN, 3 * p[2]];
    const back = toLayerOf(toGlobal, 3)!;
    back(toGlobal([1.5, -2, 7])).forEach((v, k) => expect(v).toBeCloseTo([1.5, -2, 7][k], 12));
    // A dimension the global space does not reach cannot be drawn in.
    expect(toLayerOf((p) => [p[0], p[1], NaN], 3)).toBeUndefined();
  });

  it("keeps a readout in the view and off Neuroglancer's own parts", () => {
    const size = { width: 60, height: 16 };
    const keep = keepOutOf("2d", 400, 300);
    expect(placeReadout([[100, 100]], size, 400, 300, keep)).toEqual([100, 100]);
    // Under the pointer at the bottom left is the scale bar: above instead.
    expect(placeReadout([[60, 280], [60, 200]], size, 400, 300, keep)).toEqual([60, 200]);
    // Nowhere fits: moved into the view.
    expect(placeReadout([[390, 299]], size, 400, 300, keep)).toEqual([338, 282]);
  });
});

describe("the voxels of a shape drawn in a section", () => {
  const I = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const placed = { dims: [0, 1, 2] as [number, number, number], voxelToGlobal: I, globalToVoxel: I, voxelToMm: I };
  const sections = (z: number, tool: "box" | "ellipsoid") => {
    const { region } = shapeRegion(shapeOf(tool, [[2, 2, z], [6, 6, z]], "a")!, I, placed, [10, 10, 10]);
    const inside = regionTest(region);
    return Array.from({ length: 10 }, (_, k) => k).filter((k) => inside(3, 3, k));
  };
  it("are those of the section shown, though its box is one coordinate deep; half way between two, the farther, as Neuroglancer shows", () => {
    for (const tool of ["box", "ellipsoid"] as const) {
      expect(sections(5, tool)).toEqual([5]);
      expect(sections(5.4, tool)).toEqual([5]);
      expect(sections(5.5, tool)).toEqual([6]);
      expect(sections(5.6, tool)).toEqual([6]);
    }
  });
});
