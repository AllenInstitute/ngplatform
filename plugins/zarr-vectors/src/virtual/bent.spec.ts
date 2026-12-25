/** Tracts and surfaces moved by a warp as they are read (src/virtual/vectors/bent.ts). */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { bentFile, openBent } from "../../../../src/virtual/vectors/bent.js";
import { StreamlineStore } from "../../../../src/virtual/vectors/streamlines.js";
import { openTractogram } from "../../../../src/virtual/vectors/tractograms.js";
import { PointMover, warpBlob, warpFromPlaces } from "../../../../src/virtual/warp_field.js";
import { ObjectReader, openZarrVectorsStore, readObjectTable, ShardIndexCache } from "../reader.js";

const DIR = path.resolve(import.meta.dirname, "../../testdata/tractograms");
const expected = JSON.parse(fs.readFileSync(path.join(DIR, "expected.json"), "utf8"));
const signal = new AbortController().signal;

const access = (store: StreamlineStore) => ({
  async read(key: string, options: { byteRange?: { offset: number; length: number } | { suffixLength: number } } = {}) {
    const data = await store.get(key);
    const r = options.byteRange;
    if (data === undefined || r === undefined) return data;
    return "suffixLength" in r ? data.subarray(data.length - r.suffixLength) : data.subarray(r.offset, r.offset + r.length);
  },
  listDirectories: async (key: string) => (store.list(`${key}/`) ?? []).filter((n) => n.endsWith("/")).map((n) => n.slice(0, -1)),
  shardIndexes: new ShardIndexCache(),
});

/** A bending over 400 mm, mirrored along x when asked. */
function field(mirror = false) {
  const size: [number, number, number] = [41, 41, 41];
  const grid = Float64Array.from([10, 0, 0, -200, 0, 10, 0, -200, 0, 0, 10, -200, 0, 0, 0, 1]);
  const places = new Float32Array(3 * 41 ** 3);
  for (let k = 0, o = 0; k < 41; ++k)
    for (let j = 0; j < 41; ++j)
      for (let i = 0; i < 41; ++i) {
        const p = [10 * i - 200, 10 * j - 200, 10 * k - 200];
        places[o++] = (mirror ? -1 : 1) * p[0] + 6 * Math.sin(p[1] / 40);
        places[o++] = p[1] + 4 * Math.cos(p[2] / 50);
        places[o++] = p[2] + 9;
      }
  return warpFromPlaces(size, grid, places).field;
}

const SHIFT = Float64Array.from([1, 0, 0, 7, 0, 1, 0, 0, 0, 0, 1, -2, 0, 0, 0, 1]);

it("moves every point of a tractogram, whichever format", async () => {
  const warp = field();
  const mover = new PointMover(warp);
  for (const name of Object.keys(expected)) {
    const own = new File([fs.readFileSync(path.join(DIR, name))], name);
    const { file, move } = await openBent(bentFile(own, {}, warpBlob(warp), { place: SHIFT, unitMm: 1, way: "toFixed" }));
    expect(file.name).toBe(name);
    const a = access(await openTractogram(file, name, undefined, move));
    const zv = await openZarrVectorsStore(a as never, []);
    const table = (await readObjectTable(a as never, zv.levels[0].path))!;
    const reader = new ObjectReader(a as never, zv.description, zv.levels[0]);
    const { offsets, positions } = await reader.readCurves(Array.from(table.segmentIds), signal);
    const lines: number[][][] = expected[name].streamlines;
    const off = zv.coordinateOffset ?? [0, 0, 0];
    expect(offsets.length).toBe(lines.length + 1);
    let furthest = 0;
    lines.forEach((line, i) =>
      line.forEach((p, k) => {
        const want = mover.toFixed([p[0] + 7, p[1], p[2] - 2]);
        for (let c = 0; c < 3; ++c) furthest = Math.max(furthest, Math.abs(positions[3 * (offsets[i] + k) + c] + off[c] - want[c]));
      }),
    );
    expect(furthest, name).toBeLessThan(2e-3);
  }
});

it("keeps the files read beside it, and says when surfaces are turned inside out", async () => {
  const beside = { "lh.thickness": new File(["abc"], "lh.thickness") };
  const plain = await openBent(bentFile(new File(["surface"], "lh.white"), beside, warpBlob(field()), { place: SHIFT, unitMm: 1, way: "toMoving" }));
  expect(await plain.file.text()).toBe("surface");
  expect(await plain.related["lh.thickness"].text()).toBe("abc");
  expect(plain.mirrored).toBe(false);
  expect((await openBent(bentFile(new File(["s"], "a.obj"), {}, warpBlob(field(true)), { place: SHIFT, unitMm: 1, way: "toMoving" }))).mirrored).toBe(true);
});
