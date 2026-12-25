/** The sums against MRtrix3, nilearn and the Brain Connectivity Toolbox, on a made-up network (./data/network.json). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { invert4 } from "@ngplatform/sdk/mat4";
import { Between, EndFinder, over, perVolume, type RegionVolume } from "../assign.js";
import { answer, placed } from "../connect_worker.js";
import { alike, cleaned, drifts, inverse } from "../correlate.js";
import { groupsOf, links, measures, modularity } from "../measures.js";

const data = JSON.parse(readFileSync(new URL("./data/network.json", import.meta.url), "utf8"));
const flat = (m: number[][]) => m.flat();
const off = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  expect(a.length).toBe(b.length);
  return Array.from(a).reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
};
const courses = data.series.map((s: number[]) => Float64Array.from(s)) as Float64Array[];
const cleaning = { line: true, slower: data.slower, step: data.step, others: data.confounds.map((s: number[]) => Float64Array.from(s)) as Float64Array[] };

describe("time courses", () => {
  it("are cleaned and compared as nilearn does", () => {
    const { courses: c } = cleaned(courses, cleaning);
    expect(off(alike(c, false, false).matrix, flat(data.correlation))).toBeLessThan(1e-9);
    expect(off(alike(c, false, true).matrix, flat(data.shrunk))).toBeLessThan(1e-9);
    expect(off(alike(c, true, true).matrix, flat(data.partial))).toBeLessThan(1e-9);
  });

  it("count what is taken off once, and a course that is taken off twice not at all", () => {
    const line = Float64Array.from({ length: 60 }, (_, t) => 3 * t);
    expect(drifts(60, 60, 2)).toHaveLength(4);
    expect(cleaned(courses, { line: true, slower: 0, step: 2 }).left).toBe(58);
    expect(cleaned(courses, { line: true, slower: 0, step: 2, others: [line] }).left).toBe(58);
  });

  it("leave out regions whose course does not change", () => {
    const { courses: c } = cleaned([...courses.slice(0, 3), new Float64Array(60).fill(7), new Float64Array(60).fill(NaN)], { line: false, slower: 0, step: 2 });
    const { matrix } = alike(c, false, false);
    expect(matrix[5 * 3 + 3]).toBeNaN();
    expect(matrix[4]).toBeNaN();
    expect(matrix[1]).toBeGreaterThan(-1);
  });

  it("say so when there are too few time points for partial correlation, unless shrunk", () => {
    const short = cleaned(courses.map((c) => c.slice(0, 8)), { line: false, slower: 0, step: 2 }).courses;
    expect(() => alike(short, true, false)).toThrow(/too few time points/);
    expect(alike(short, true, true).matrix.every(Number.isFinite)).toBe(true);
    expect(inverse(Float64Array.of(1, 1, 1, 1), 2)).toBeUndefined();
  });
});

describe("measures of a network", () => {
  const w = links(flat(data.shrunk), 12, { share: data.measures.share });

  it("are the Brain Connectivity Toolbox's", () => {
    const m = measures(w, 12);
    for (const k of ["degree", "strength", "clustering", "betweenness", "participation"] as const) expect(off(m.regions[k], data.measures[k])).toBeLessThan(1e-9);
    for (const k of ["density", "transitivity", "efficiency", "path", "modularity"] as const) expect(m.whole[k]).toBeCloseTo(data.measures[k], 9);
  });

  it("find the same groups, the largest first", () => {
    const own = groupsOf(w, 12);
    const pairs = (g: ArrayLike<number>) => Array.from({ length: 144 }, (_, i) => Number(g[Math.floor(i / 12)] === g[i % 12]));
    expect(pairs(own)).toEqual(pairs(data.measures.group));
    expect(modularity(w, 12, own)).toBeCloseTo(data.measures.modularity, 9);
  });

  it("take no link below 0, missing, or of a region with itself", () => {
    const m = [9, 2, -3, NaN, 2, 9, 1, 4, -3, 1, 9, 0, NaN, 4, 0, 9];
    expect(Array.from(links(m, 4, {}))).toEqual([0, 2, 0, 0, 2, 0, 1, 4, 0, 1, 0, 0, 0, 4, 0, 0]);
    expect(links(m, 4, { least: 2 }).filter((v) => v > 0)).toHaveLength(4);
    expect(links(m, 4, { share: 1 / 6 }).filter((v) => v > 0)).toEqual(Float64Array.of(4, 4));
  });

  it("are nothing for regions not linked, and for no links at all", () => {
    const m = measures(new Float64Array(9), 3);
    expect([m.whole.links, m.whole.efficiency, m.whole.modularity, m.whole.alone]).toEqual([0, 0, 0, 3]);
    expect(m.whole.path).toBeNaN();
    expect(Array.from(m.regions.clustering)).toEqual([0, 0, 0]);
  });
});

describe("streamlines between regions", () => {
  const { size, affine, at, lines } = data.tracks;
  const labels = [...new Set(at.map((v: number[]) => v[1]))].sort((a: any, b: any) => a - b);
  const n = labels.length;
  const regions = new Uint16Array(size[0] * size[1] * size[2]);
  for (const [i, v] of at) regions[i] = labels.indexOf(v) + 1;
  const volume: RegionVolume = { regions, size, voxelToMm: affine };
  const offsets = Uint32Array.from(lines.reduce((o: number[], l: number[][]) => [...o, o[o.length - 1] + l.length], [0]));
  const positions = Float32Array.from(lines.flat(2));
  const toVoxel = Array.from(invert4(Float64Array.from([...affine, 0, 0, 0, 1])));
  const count = (radius: number) => {
    const p = placed(offsets, positions, toVoxel, [1, 1, 1]);
    const b = new Between(n);
    b.add({ offsets, positions: p.positions }, new EndFinder(volume, radius), p.lengths);
    return b;
  };

  it("are counted as tck2connectome counts them, however far an end may be", () => {
    const b = count(4);
    expect(Array.from(b.count)).toEqual(flat(data.tracks.count));
    expect(Array.from(count(2).count)).toEqual(flat(data.tracks.near));
    expect(Array.from(count(0).count)).toEqual(flat(data.tracks.inside));
    expect(off(b.inverse, flat(data.tracks.inverse))).toBeLessThan(1e-5);
    expect(off(over(b.length, b.count), flat(data.tracks.length))).toBeLessThan(1e-3);
    // Both halves are filled, a region with itself counted once.
    const once = b.count.reduce((s, v, i) => s + (i % (n + 1) === 0 ? v : v / 2), 0);
    expect(once + b.unassigned).toBe(lines.length);
  });

  it("are counted for the two regions' volume, in cm³ where MRtrix3 counts voxels", () => {
    const voxels = labels.map((_, i) => regions.filter((r) => r === i + 1).length);
    expect(off(perVolume(count(4).count, voxels), flat(data.tracks.volume).map((v) => 1000 * v))).toBeLessThan(1e-2);
  });

  it("give the mean of an image along them, those without a value left out", () => {
    const b = new Between(2);
    const v: RegionVolume = { regions: Uint16Array.of(1, 0, 2), size: [3, 1, 1], voxelToMm: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] };
    b.add({ offsets: [0, 2, 4, 6], positions: [0, 0, 0, 2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0] }, new EndFinder(v, 1), [2, 2, 2], [0.2, 0.4, NaN]);
    expect(b.count[1]).toBe(3);
    expect(over(b.value, b.valued)[2]).toBeCloseTo(0.3, 12);
  });

  it("are the same through the worker's messages, a part at a time", () => {
    answer({ type: "regions", volume, count: n });
    answer({ type: "between", radius: 4 });
    const half = lines.length / 2;
    for (const from of [0, half]) {
      const o = offsets.slice(from, from + half + 1);
      answer({ type: "add", offsets: o.map((v) => v - o[0]), positions: positions.slice(3 * o[0], 3 * o[half]), toVoxel, toMm: [1, 1, 1] });
    }
    const b = answer({ type: "counted" }).answer as Between;
    expect(Array.from(b.count)).toEqual(flat(data.tracks.count));
    expect(b.streamlines).toBe(lines.length);
  });
});
