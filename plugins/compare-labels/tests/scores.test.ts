/** Scores and combined labels: the same as MONAI's and SimpleITK's on one made-up set (./data, its three people's labels, then ITK's STAPLE and its votes). */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { byVotes, chanceMap, labelMap, pairDice, staple, votesOf } from "../agreement.js";
import { counted, dice, differences, jaccard, measured, quantile } from "../scores.js";

const file = (name: string) => readFileSync(new URL(`./data/${name}`, import.meta.url));
const truth = JSON.parse(file("truth.json").toString()) as { size: [number, number, number]; spacing: number[]; tolerance: number; scores: Record<string, number>[]; binary: { sensitivity: number[]; specificity: number[]; sum: number } };
const all = gunzipSync(file("people.bin.gz"));
const n = truth.size[0] * truth.size[1] * truth.size[2];
const [p0, p1, p2, itk, itkVotes] = [0, 1, 2, 3, 4].map((i) => Uint16Array.from(all.subarray(i * n, (i + 1) * n)));
const people = [p0, p1, p2];
const score = (a: Uint16Array, b: Uint16Array, size = truth.size, spacing = truth.spacing, tolerance = truth.tolerance) => counted(a, b, size).map((f) => measured(f, a, b, size, spacing, tolerance));

describe("scores", () => {
  it("are SimpleITK's overlap and MONAI's distances, voxels of unequal sides", () => {
    const got = score(p0, p1);
    expect(got.map((s) => s.label)).toEqual([1, 2, 3]);
    got.forEach((s, i) => {
      const t = truth.scores[i];
      expect(dice(s)).toBeCloseTo(t.dice, 10);
      expect(jaccard(s)).toBeCloseTo(t.jaccard, 10);
      for (const k of ["mean", "hausdorff", "hausdorff95", "surfaceDice"] as const) expect(s[k], `${k} of ${s.label}`).toBeCloseTo(t[k], 5);
      expect(s.hausdorff).toBeCloseTo(t.itk_hausdorff, 5);
    });
  });

  it("are 1 and 0 for the same labels, and have no distances where one image lacks a label", () => {
    for (const s of score(p0, p0)) expect([dice(s), jaccard(s), s.mean, s.hausdorff, s.hausdorff95, s.surfaceDice]).toEqual([1, 1, 0, 0, 0, 1]);
    const without = p1.map((v) => (v === 2 ? 0 : v));
    const two = score(p0, without)[1];
    expect([two.label, two.b, dice(two), two.mean]).toEqual([2, 0, 0, undefined]);
  });

  it("take a 2-D image's outline for its surface", () => {
    const at = (x0: number) => Uint16Array.from({ length: 100 }, (_, i) => (i % 10 >= x0 && i % 10 < x0 + 4 && i >= 30 && i < 70 ? 1 : 0));
    const [s] = score(at(2), at(3), [10, 10, 1], [1, 1, 5], 0);
    expect([s.a, s.both, s.hausdorff]).toEqual([16, 12, 1]);
    // Twelve of each square's sixteen are its outline, and six of those lie on the other's.
    expect(s.surfaceDice).toBeCloseTo(6 / 12);
  });

  it("interpolate a percentile", () => {
    expect(quantile(Float64Array.of(0, 1, 2, 10), 0.95)).toBeCloseTo(8.8);
    expect(quantile(Float64Array.of(3), 0.95)).toBe(3);
  });

  it("show where two differ, and who has a label there", () => {
    expect([...differences(Uint16Array.of(0, 1, 1, 0, 2), Uint16Array.of(0, 1, 0, 3, 5))]).toEqual([0, 0, 1, 2, 3]);
  });
});

describe("several people's labels", () => {
  const votes = votesOf(people);

  it("make ITK's STAPLE, voxel for voxel", () => {
    const got = labelMap(votes, staple(votes, 4));
    expect(got.reduce((k, v, i) => k + (v === itk[i] ? 0 : 1), 0)).toBe(0);
  });

  it("make ITK's most voted label, none where they tie", () => {
    const got = byVotes(votes, 4);
    const map = labelMap(votes, got);
    expect(map.reduce((k, v, i) => k + (v === itkVotes[i] ? 0 : 1), 0)).toBe(0);
    expect(got.tied).toBe(p0.reduce((k, v, i) => k + (v !== p1[i] && v !== p2[i] && p1[i] !== p2[i] ? 1 : 0), 0));
    expect(got.tied).toBeGreaterThan(0);
  });

  it("for one label are Warfield's STAPLE: its chances, and each person's sensitivity and specificity", () => {
    const one = votesOf(people.map((p) => p.map((v) => (v === 1 ? 1 : 0))));
    const got = staple(one, 2, { settled: 1e-9 });
    got.raters.forEach((r, i) => {
      expect(r.sensitivity[1]).toBeCloseTo(truth.binary.sensitivity[i], 3);
      expect(r.sensitivity[0]).toBeCloseTo(truth.binary.specificity[i], 3);
    });
    const sum = chanceMap(one, got, 1).reduce((a, b) => a + b, 0);
    expect(Math.abs(sum / truth.binary.sum - 1)).toBeLessThan(0.002);
  });

  it("have chances that add up to 1 everywhere, also of a label only one gave", () => {
    const got = staple(votes, 4);
    for (let i = 0; i < votes.patterns.length; ++i) expect([0, 1, 2, 3].reduce((s, k) => s + got.chance[i * 4 + k], 0)).toBeCloseTo(1, 9);
  });

  it("agree by twos as their Dice says", () => {
    const got = pairDice(votes);
    const hits = p0.reduce((k, v, i) => k + (v !== 0 && v === p1[i] ? 1 : 0), 0);
    const own = (p: Uint16Array) => p.reduce((k, v) => k + (v ? 1 : 0), 0);
    expect(got[0][0]).toBe(1);
    expect(got[0][1]).toBeCloseTo((2 * hits) / (own(p0) + own(p1)), 12);
    expect(got[1][0]).toBe(got[0][1]);
  });
});
