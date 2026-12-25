import { describe, expect, it } from "vitest";
import { chances, grow, heldBack, likeliest, randomFrom, together } from "../forest.js";

/** Two rings, one in the other, and a third number that says nothing. */
function rings(n: number, seed: number) {
  const random = randomFrom(seed);
  const rows = new Float32Array(n * 3);
  const classes = new Uint8Array(n);
  for (let i = 0; i < n; ++i) {
    classes[i] = i % 2;
    const a = random() * 2 * Math.PI;
    const r = 1 + classes[i] + 0.7 * (random() - 0.5);
    rows.set([r * Math.cos(a), r * Math.sin(a), random()], 3 * i);
  }
  return { rows, classes };
}
const right = (a: Uint8Array, b: Uint8Array) => a.filter((v, i) => v === b[i]).length / a.length;

describe("the forest", () => {
  it("learns what no single cut can tell, and knows how well from the examples kept from each tree", () => {
    const { rows, classes } = rings(600, 1);
    const f = grow(rows, classes, 2, { trees: 60 });
    const test = rings(2000, 2);
    const p = chances(f, test.rows, 2000);
    const score = right(likeliest(p, 2), test.classes);
    expect(score).toBeGreaterThan(0.97);
    const held = heldBack(f, classes);
    expect(held.judged).toBe(600);
    expect(Math.abs(held.right / held.judged - score)).toBeLessThan(0.02);
    expect(held.classes.reduce((s, c) => s + c.right, 0)).toBe(held.right);
    for (let i = 0; i < 2000; ++i) expect(p[2 * i] + p[2 * i + 1]).toBeCloseTo(1, 5);
  });

  it("is the same again, and the same grown in shares", () => {
    const { rows, classes } = rings(200, 3);
    const whole = grow(rows, classes, 2, { trees: 10, seed: 5 });
    const parts = together([grow(rows, classes, 2, { trees: 4, seed: 5 }), grow(rows, classes, 2, { trees: 6, seed: 5, from: 4 })]);
    expect(parts).toEqual(whole);
  });

  it("reads features by thing or by feature alike", () => {
    const { rows, classes } = rings(50, 4);
    const f = grow(rows, classes, 2, { trees: 5 });
    const by = Float32Array.from({ length: 150 }, (_, i) => rows[(i % 50) * 3 + Math.floor(i / 50)]);
    expect(chances(f, by, 50, true)).toEqual(chances(f, rows, 50));
  });

  it("tells apart neighbours in single precision, takes what has no number, and one class alone", () => {
    const a = 1;
    const b = 1 + 2 ** -23;
    const f = grow(Float32Array.of(a, b, a, b, a, b), Uint8Array.of(0, 1, 0, 1, 0, 1), 2, { trees: 30 });
    expect([...likeliest(chances(f, Float32Array.of(a, b), 2), 2)]).toEqual([0, 1]);
    const g = grow(Float32Array.of(NaN, 5, NaN, 5, NaN, 6), Uint8Array.of(0, 1, 0, 1, 0, 1), 2, { trees: 30 });
    expect([...likeliest(chances(g, Float32Array.of(NaN, 7), 2), 2)]).toEqual([0, 1]);
    expect([...chances(grow(Float32Array.of(1, 2, 3), Uint8Array.of(0, 0, 0), 1), Float32Array.of(9), 1)]).toEqual([1]);
  });
});
