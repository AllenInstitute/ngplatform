import { describe, expect, it } from "vitest";
import { bendsAbout, Line, straightenAlong, type Vec3 } from "../curve.js";

const place = (s: ReturnType<typeof straightenAlong>, row: number, column: number): Vec3 => Array.from(s.places.subarray(3 * (row * s.columns + column), 3 * (row * s.columns + column) + 3)) as Vec3;
const apart = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe("a section straightened along a line", () => {
  it("is as long as the line, its middle row the line itself", () => {
    const points: Vec3[] = [[0, 0, 0], [10, 0, 0], [10, 7.3, 0], [18, 7.3, 6]];
    const line = new Line(points);
    expect(line.length).toBeCloseTo(27.3, 12);
    const s = straightenAlong(line, { step: 0.5, width: 8, turn: 0, ease: 2 });
    expect(s.along * (s.columns - 1)).toBeCloseTo(27.3, 12);
    const middle = (s.rows - 1) / 2;
    for (let i = 0; i < s.columns; ++i) expect(apart(place(s, middle, i), line.at(i * s.along))).toBeLessThan(1e-12);
    expect(apart(place(s, 0, 5), place(s, s.rows - 1, 5))).toBeCloseTo(8, 10);
  });

  it("lies in the plane the line is drawn in, and square to it when turned a quarter", () => {
    // An arc of 20 mm radius in the plane x = 3.
    const arc: Vec3[] = Array.from({ length: 60 }, (_, i) => [3, 20 * Math.cos(i / 30), 20 * Math.sin(i / 30)]);
    const line = new Line(arc);
    expect(bendsAbout(line).map(Math.abs)).toEqual([expect.closeTo(1, 9), expect.closeTo(0, 9), expect.closeTo(0, 9)]);
    const flat = straightenAlong(line, { step: 0.4, width: 6, turn: 0, ease: 1.6 });
    for (let n = 0; n < flat.places.length; n += 3) expect(flat.places[n]).toBeCloseTo(3, 9);
    // Across is along the arc's radius: 3 mm in is 17 mm from its middle, 3 mm out 23.
    const ends = [0, flat.rows - 1].map((r) => Math.hypot(place(flat, r, 50)[1], place(flat, r, 50)[2])).sort((a, b) => a - b);
    // To the nearest pixel, 7.5 of them each side.
    expect(ends[1] - ends[0]).toBeCloseTo((flat.rows - 1) * 0.4, 2);
    const square = straightenAlong(line, { step: 0.4, width: 6, turn: 90, ease: 1.6 });
    for (let i = 0; i < square.columns; ++i) for (let r = 0; r < square.rows; ++r) expect(Math.hypot(place(square, r, i)[1], place(square, r, i)[2])).toBeCloseTo(Math.hypot(place(square, 0, i)[1], place(square, 0, i)[2]), 9);
  });

  it("does not twist about a line that winds: the way across turns only as the line does", () => {
    const helix: Vec3[] = Array.from({ length: 400 }, (_, i) => [5 * Math.cos(i / 20), 5 * Math.sin(i / 20), i / 10]);
    const s = straightenAlong(new Line(helix), { step: 0.25, width: 2, turn: 0, ease: 0.5 });
    let twist = 0;
    for (let i = 1; i < s.columns; ++i) {
      const over = (c: number) => place(s, 0, c).map((v, k) => v - place(s, s.rows - 1, c)[k]) as Vec3;
      const [a, b] = [over(i - 1), over(i)];
      const way = place(s, (s.rows - 1) / 2, i).map((v, k) => v - place(s, (s.rows - 1) / 2, i - 1)[k]) as Vec3;
      const cross = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const n = Math.hypot(...a) * Math.hypot(...b) * Math.hypot(...way);
      twist = Math.max(twist, Math.abs((cross[0] * way[0] + cross[1] * way[1] + cross[2] * way[2]) / n));
    }
    // Under a twentieth of a degree a step (a plain Frenet frame turns about 0.5).
    expect((twist * 180) / Math.PI).toBeLessThan(0.05);
  });

  it("copes with a straight line, points in one place and a line that turns back", () => {
    const straight = new Line([[0, 0, 0], [0, 0, 5], [0, 0, 5], [0, 0, 9]]);
    expect(straight.points.length).toBe(3);
    const s = straightenAlong(straight, { step: 1, width: 4, turn: 0, ease: 2 });
    expect([s.columns, s.rows, s.along]).toEqual([10, 5, 1]);
    expect(Array.from(s.places).every(Number.isFinite)).toBe(true);
    const back = straightenAlong(new Line([[0, 0, 0], [5, 0, 0], [0, 0, 0]]), { step: 1, width: 4, turn: 30, ease: 2 });
    expect(Array.from(back.places).every(Number.isFinite)).toBe(true);
    expect(() => straightenAlong(new Line([[1, 1, 1], [1, 1, 1]]), { step: 1, width: 4, turn: 0, ease: 2 })).toThrow("no length");
  });
});
