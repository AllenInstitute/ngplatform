/** Matrices from and to files, the balls and sticks, the panel's own sums, and a volume read once for all its regions. */
import { describe, expect, it } from "vitest";
import { parseTable } from "@ngplatform/sdk/table";
import { displayPerMm, sphere, tube } from "../balls.js";
import { RegionNumbers } from "../connecting.js";
import { along, leastOf, rangeOf } from "../matrix_view.js";
import { links, measures } from "../measures.js";
import { shapesOf } from "../model.js";
import { linksCsv, matchRows, matrixCsv, measuresCsv, readMatrix } from "../network.js";
import { fmt, orderOf, usualColumns } from "../panel.js";

const regions = [{ label: 3n, name: "V1, left" }, { label: 5n, name: "" }, { label: 9n, name: "M1" }];

describe("a matrix in a file", () => {
  it("is read with names or without, by commas, tabs or spaces", () => {
    const square = [1, 2, 0, 2, 1, 5, 0, 5, 1];
    for (const text of ["1,2,0\n2,1,5\n0,5,1\n", "1 2 0\n2 1 5\n0 5 1", "# made up\n1\t2\t0\r\n2\t1\t5\r\n0\t5\t1\r\n"]) {
      const r = readMatrix(text);
      expect([Array.from(r.values), r.names]).toEqual([square, undefined]);
    }
    for (const text of ["A,B,C\n1,2,0\n2,1,5\n0,5,1", ",A,B,C\nA,1,2,0\nB,2,1,5\nC,0,5,1", "A,1,2,0\nB,2,1,5\nC,0,5,1"]) {
      const r = readMatrix(text);
      expect([Array.from(r.values), r.names]).toEqual([square, ["A", "B", "C"]]);
    }
    expect(readMatrix(",3,5,9\n3,1,2,0\n5,2,1,5\n9,0,5,1").names).toEqual(["3", "5", "9"]);
  });

  it("is filled from its one half, and refused when its halves differ", () => {
    expect(Array.from(readMatrix("1,2,3\n0,1,4\n0,0,1").values)).toEqual([1, 2, 3, 2, 1, 4, 3, 4, 1]);
    expect(Array.from(readMatrix("1,0,0\n2,1,0\n3,4,1").values)).toEqual([1, 2, 3, 2, 1, 4, 3, 4, 1]);
    expect(() => readMatrix("1,2,3\n9,1,4\n3,4,1")).toThrow(/differs from the way back/);
    expect(() => readMatrix("1,2,3,4\n2,1,4,4")).toThrow(/not a square/);
    expect(() => readMatrix("1,2,3\n2,1\n3,4,1")).toThrow(/not a square/);
    expect(() => readMatrix("1,2\n2,x")).toThrow();
    expect(() => readMatrix("\n")).toThrow(/empty/);
  });

  it("finds its rows among the layer's regions by name, by number, in order, or by label", () => {
    expect(Array.from(matchRows(3, ["m1", "5", "none"], regions))).toEqual([2, 1, -1]);
    expect(Array.from(matchRows(3, undefined, regions))).toEqual([0, 1, 2]);
    expect(Array.from(matchRows(9, undefined, regions))).toEqual([-1, -1, 0, -1, 1, -1, -1, -1, 2]);
  });

  it("comes back as it was saved", () => {
    const values = Float64Array.of(1, 0.25, NaN, 0.25, 1, -2, NaN, -2, 1);
    const text = matrixCsv(regions, { id: "r", label: "r", values });
    const r = readMatrix(text.replace('"V1, left"', "V1").replace('"V1, left"', "V1"));
    expect(Array.from(r.values)).toEqual(Array.from(values));
    expect(r.names).toEqual(["V1", "5", "M1"]);
  });
});

describe("what is saved and shown", () => {
  const w = links([0, 4, 0, 4, 0, 1, 0, 1, 0], 3, {});
  const m = measures(w, 3);
  const network = { regions, place: { layer: "Map", level: 0, centres: new Float64Array(9) } };
  const look = { show: true, size: "strength", colour: "strength", scale: 1 } as const;
  const names = ["x", "y", "z"];
  const at = [[0, 0, 0], [10, 0, 0], [0, 20, 0]];

  it("lists the links and the measures", () => {
    expect(linksCsv(regions, w)).toBe('from,to,weight\n"V1, left",5,4\n5,M1,1\n');
    const t = parseTable("m", measuresCsv(regions, m));
    expect(t.rows).toBe(3);
    expect(t.columns.map((c) => c.title)).toEqual(["label", "name", "links", "strength", "clustering", "betweenness", "participation", "group"]);
  });

  it("makes a ball a region and a stick a link, the strongest the thickest", () => {
    const { shapes, index, left } = shapesOf(network, w, m.regions, at, names, [1, 1, 1], look, [], () => [1, 0, 0])!;
    expect([index, left, shapes.balls.map((b) => b.label)]).toEqual([[0, 1, 2], 0, [3n, 5n, 9n]]);
    expect(shapes.balls[1].radius).toBeGreaterThan(shapes.balls[0].radius);
    expect(shapes.sticks.map(({ a, b }) => [a, b])).toEqual([[0, 1], [1, 2]]);
    expect(shapes.sticks[0].radius).toBeGreaterThan(shapes.sticks[1].radius);
    expect(shapes.sticks[0].radius).toBeLessThan(shapes.balls[0].radius);
  });

  it("leaves out regions that are nowhere, and with one chosen all but its links", () => {
    const some = shapesOf(network, w, m.regions, [undefined, at[1], at[2]], names, [1, 1, 1], look, [], () => [1, 0, 0])!;
    expect([some.index, some.shapes.sticks.map(({ a, b }) => [a, b])]).toEqual([[1, 2], [[0, 1]]]);
    const one = shapesOf(network, w, m.regions, at, names, [1, 1, 1], look, [2], () => [1, 0, 0])!;
    expect(one.shapes.sticks.map(({ a, b }) => [a, b])).toEqual([[1, 2]]);
    expect(one.shapes.balls[0].colour).not.toEqual(some.shapes.balls[0].colour);
    expect(shapesOf(network, w, m.regions, [undefined, undefined, undefined], names, [1, 1, 1], look, [], () => [1, 0, 0])).toBeUndefined();
  });

  it("draws round shapes, whatever the dimensions' units", () => {
    for (const { points, triangles } of [sphere(8, 6), tube(8)]) {
      expect(Math.max(...triangles)).toBeLessThan(points.length / 3);
      expect(triangles.length % 3).toBe(0);
    }
    const ball = sphere(8, 6).points;
    for (let i = 0; i < ball.length; i += 3) expect(Math.hypot(ball[i], ball[i + 1], ball[i + 2])).toBeCloseTo(1, 6);
    expect(displayPerMm({ names, scales: [1e-3, 5e-4, 2], units: ["m", "m", ""] })).toEqual([1, 2, 0.5]);
  });

  it("colours a matrix from its own range, and a correlation about 0", () => {
    const r = { values: Float64Array.of(1, 0.5, -0.8, 1), signed: true };
    const top = rangeOf({ id: "", label: "", ...r }, 2);
    expect(top).toBe(0.8);
    expect([0, 0.8, -0.8, NaN].map((v) => along(v, top, r))).toEqual([0.5, 1, 0, undefined]);
    expect(along(25, 100, {})).toBe(0.25);
    // Logarithmic from the least there is.
    const least = leastOf({ values: Float64Array.of(0, 1, 10, 100) }, 100);
    expect([least, ...[0, 1, 10, 100].map((v) => along(v, 100, {}, least))]).toEqual([1, undefined, 0, 0.5, 1]);
  });

  it("puts regions in order, and ticks a confounds file's usual columns", () => {
    expect([orderOf(3), orderOf(3, [1, 3, 1]), orderOf(3, [2, 1, 1], true)]).toEqual([[0, 1, 2], [1, 0, 2], [1, 2, 0]]);
    expect(usualColumns(["global_signal", "csf", "white_matter", "trans_x", "trans_x_derivative1", "rot_z"])).toEqual(["csf", "white_matter", "trans_x", "rot_z"]);
    expect(usualColumns(["a", "b"])).toEqual(["a", "b"]);
    expect([fmt(NaN), fmt(0), fmt(1234.6), fmt(0.123456), fmt(0.00001)]).toEqual(["–", "0", "1,235", "0.123", "1.0e-5"]);
  });

  it("numbers the regions wanted as it meets them, and refuses a map of cells", () => {
    const r = new RegionNumbers((label) => label !== 7n);
    expect([5, 0, 7, 9, 5].map((v) => r.of(v))).toEqual([1, 0, 0, 2, 1]);
    expect(r.labels).toEqual([5n, 9n]);
    expect(() => {
      for (let i = 1; i < 3000; ++i) r.of(i + 100);
    }).toThrow(/more than 2,000 regions/);
  });
});
