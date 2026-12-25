/** Points, tracts and surfaces moved by a warp, written out as files: every point where the warp puts it. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { exportKind } from "../src/virtual/out/kinds.js";
import { bentFile } from "../src/virtual/vectors/bent.js";
import { parsePointTable } from "../src/virtual/vectors/point_files.js";
import { PointMover, warpBlob, warpFromPlaces } from "../src/virtual/warp_field.js";

const worker = {} as { onmessage(e: { data: unknown }): void };
let answer: (m: any) => void = () => {};

beforeAll(async () => {
  vi.stubGlobal("self", worker);
  vi.stubGlobal("postMessage", (m: unknown) => answer(m));
  await import("../src/virtual/out/export_worker.js");
});
afterAll(() => vi.unstubAllGlobals());

const written = (file: File, format: string) =>
  new Promise<string>((resolve, reject) => {
    answer = (m) => (m.type === "done" ? resolve(new TextDecoder().decode(m.files[0][1])) : m.type === "error" ? reject(new Error(m.message)) : undefined);
    worker.onmessage({ data: { type: "export", id: 1, file, format } });
  });

/** A bending over 400 mm. */
function field() {
  const n = 41;
  const places = new Float32Array(3 * n ** 3);
  for (let k = 0, o = 0; k < n; ++k)
    for (let j = 0; j < n; ++j)
      for (let i = 0; i < n; ++i) {
        places[o++] = 10 * i - 200 + 6 * Math.sin((10 * j - 200) / 40);
        places[o++] = 10 * j - 200 + 4;
        places[o++] = 10 * k - 200 + 9;
      }
  return warpFromPlaces([n, n, n], Float64Array.from([10, 0, 0, -200, 0, 10, 0, -200, 0, 0, 10, -200, 0, 0, 0, 1]), places).field;
}
const STILL = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

it("writes moved points with their values, and a moved surface", async () => {
  const warp = field();
  const at = Float64Array.from([10, 20, 30, -41, 7, 3]);
  const want = at.slice();
  new PointMover(warp).moveAll(want, "toFixed", STILL, STILL);
  const how = { place: STILL, unitMm: 1, way: "toFixed" as const };
  const cells = bentFile(new File(["x,y,z,size\n10,20,30,5\n-41,7,3,6\n"], "cells.csv"), {}, warpBlob(warp), how);
  expect(exportKind(cells.name)).toBe("points");
  const table = parsePointTable(await written(cells, "csv"));
  Array.from(table.positions).forEach((v, i) => expect(v).toBeCloseTo(want[i], 3));
  expect(Array.from(table.columns.find((c) => c.name === "size")!.values)).toEqual([5, 6]);
  expect(Math.abs(want[0] - at[0])).toBeGreaterThan(1);

  const surface = bentFile(new File(["v 10 20 30\nv -41 7 3\nv 0 0 0\nf 1 2 3\n"], "face.obj"), {}, warpBlob(warp), how);
  const lines = (await written(surface, "obj")).split("\n");
  const first = lines.find((l) => l.startsWith("v "))!.split(" ").slice(1).map(Number);
  first.forEach((v, i) => expect(v).toBeCloseTo(want[i], 3));
  expect(lines).toContain("f 1 2 3");
});
