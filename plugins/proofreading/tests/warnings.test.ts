/** Places worth a look (../warnings.ts), on skeletons made with one mistake each. */
import { describe, expect, it } from "vitest";
import { Skeleton } from "../skeleton.js";
import { warningsOf } from "../warnings.js";
import { skeletonData } from "./fixtures.js";

type Row = [number, number, number, number, number];
/** A cable through these places, each the child of the one before. */
const cable = (places: [number, number, number][], first = 1, parent = 0): Row[] => places.map(([x, y, z], i) => [first + i, i === 0 ? parent : first + i - 1, x, y, z]);
const line = (n: number, at: (i: number) => [number, number, number]) => Array.from({ length: n }, (_, i) => at(i));
const kinds = (rows: Row[], radii?: number[], tags: Record<string, number[]> = {}) => {
  const data = skeletonData("1", rows);
  if (radii !== undefined) data.radii = radii;
  data.tags = tags;
  return warningsOf(new Skeleton(data)).map((w) => [w.kind, w.node]);
};

describe("what is worth a look", () => {
  it("is nothing in a branching, gently winding skeleton", () => {
    const trunk = cable(line(60, (i) => [100 * i, 400 * Math.sin(i / 8), 300 * Math.cos(i / 9)]));
    const side = cable(line(30, (i) => [3000 + 60 * i, 100 * (i + 1) + 400 * Math.sin(30 / 8), 300 * Math.cos(30 / 9)]), 100, 31);
    expect(kinds([...trunk, ...side])).toEqual([]);
  });

  it("is a turn back, once, however finely it is traced", () => {
    // Out 1 µm and back beside itself, 400 nm away.
    expect(kinds(cable([...line(11, (i) => [100 * i, 0, 0]), ...line(10, (i) => [900 - 100 * i, 40 * (i + 1), 0])]))).toContainEqual(["turn", 11]);
    const turns = kinds(cable([...line(11, (i) => [100 * i, 0, 0]), ...line(10, (i) => [900 - 100 * i, 40 * (i + 1), 0])])).filter(([k]) => k === "turn");
    expect(turns).toHaveLength(1);
  });

  it("is cable that comes back beside itself", () => {
    const ring = line(40, (i): [number, number, number] => [1000 * Math.cos((2 * Math.PI * i) / 40), 1000 * Math.sin((2 * Math.PI * i) / 40), 0]);
    expect(kinds(cable([...ring, [1000, -20, 0], [1100, -20, 0]]))).toEqual([["loop", 1]]);
    // A ring left well open is none.
    expect(kinds(cable(ring.slice(0, 34)))).toEqual([]);
  });

  it("is a link far longer than the others", () => {
    expect(kinds(cable([...line(10, (i) => [100 * i, 0, 0]), ...line(10, (i) => [2000 + 100 * i, 0, 0])]))).toEqual([["jump", 11]]);
  });

  it("is a thin stretch between two thick ones, not a branch that thins out", () => {
    const rows = cable(line(21, (i) => [100 * i, 0, 0]));
    const wide = (i: number) => (i >= 9 && i <= 11 ? 40 : 300 + i);
    expect(kinds(rows, rows.map((_, i) => wide(i)))).toEqual([["bridge", 11]]);
    expect(kinds(rows, rows.map((_, i) => 400 - 18 * i))).toEqual([]);
    // One bad measure is no bridge.
    expect(kinds(rows, rows.map((_, i) => (i === 10 ? 20 : 300 + i)))).toEqual([]);
  });

  it("is not what somebody has checked", () => {
    expect(kinds(cable([...line(10, (i) => [100 * i, 0, 0]), ...line(10, (i) => [2000 + 100 * i, 0, 0])]), undefined, { checked: [11] })).toEqual([]);
  });
});
