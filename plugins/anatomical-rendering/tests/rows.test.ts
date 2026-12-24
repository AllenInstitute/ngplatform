import { describe, expect, it } from "vitest";
import { nextRow, samplesHad } from "../rows.js";

/** Traces a picture of `h` rows until each has had `samples`, `rows` changing as `pace` says. */
function trace(h: number, samples: number, pace: (pass: number) => number) {
  const counts = new Float32Array(h);
  const had: number[] = [];
  let pass = 0;
  for (; samplesHad(counts) < samples && pass < 10_000; ++pass) {
    const rows = pace(pass);
    for (let y = nextRow(counts, rows); y < h; y += rows) ++counts[y];
    had.push(samplesHad(counts));
  }
  return { counts, had, pass };
}

describe("the rows a pass takes", () => {
  it("are each in turn while the pace holds", () => {
    const { counts, pass } = trace(72, 3, () => 4);
    expect(pass).toBe(12);
    expect(new Set(counts)).toEqual(new Set([3]));
  });

  it("leave none out when the pace changes", () => {
    // Taken by the pass's number, these paces leave rows blank after one sample.
    for (const pace of [(p: number) => [4, 8, 2, 16, 1, 4][p % 6], (p: number) => 2 ** (p % 5), (p: number) => (p < 3 ? 4 : 8)]) {
      for (const samples of [1, 2, 8]) {
        const { counts, had } = trace(72, samples, pace);
        expect(Math.min(...counts)).toBeGreaterThanOrEqual(samples);
        // It only goes up: a progress bar never goes back.
        expect(had).toEqual([...had].sort((a, b) => a - b));
      }
    }
  });

  it("count what every row has had", () => {
    expect(samplesHad([0, 0, 0, 0])).toBe(0);
    expect(samplesHad([1, 0, 1, 0])).toBe(0.5);
    expect(samplesHad([3, 2, 2, 2])).toBe(2.25);
    expect(samplesHad([1, 1])).toBe(1);
    expect(samplesHad([])).toBe(0);
  });
});
