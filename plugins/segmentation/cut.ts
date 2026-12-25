/**
 * A segment cut as with a knife or scissors (pure): by a line drawn over a
 * view, all the way through along the line of sight, or round an outline.
 * Each voxel goes by where its middle shows in that view, so a cut is the
 * same in a section, in the 3-D view, and with its perspective.
 */
import type { Run, Runs } from "./pieces.js";

export type Point = { x: number; y: number };

/** What was drawn, in the view's pixels. */
export type Drawn = { line: [Point, Point] } | { outline: Point[] };

/** Which side of a line a point is on (it goes on past both its ends): more than 0 on one, less on the other. */
const side = (p: Point, [a, b]: [Point, Point]) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);

/** Whether a point is inside an outline, closed back to its start (the even-odd rule). */
export function inside(p: Point, outline: readonly Point[]): boolean {
  let odd = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [a, b] = [outline[i], outline[j]];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) odd = !odd;
  }
  return odd;
}

/**
 * The segment's runs cut: each part's side (0 or 1) and the sides' voxels.
 * Cut by a line, 0 is the larger side; by an outline, what is outside it.
 * `shows`: where a voxel (x, y, z) shows; undefined, behind the camera,
 * is not cut off.
 */
export function cut(runs: Runs, shows: (x: number, y: number, z: number) => Point | undefined, drawn: Drawn): { runs: Run[]; of: Int32Array; sizes: number[] } {
  const [u, v, w] = runs.axes;
  const p = [0, 0, 0];
  let far: (at: Point) => boolean;
  if ("line" in drawn) far = (at) => side(at, drawn.line) > 0;
  else {
    // A quick look first at the box round it.
    const { outline } = drawn;
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const q of outline) [x0, x1, y0, y1] = [Math.min(x0, q.x), Math.max(x1, q.x), Math.min(y0, q.y), Math.max(y1, q.y)];
    far = (at) => at.x >= x0 && at.x <= x1 && at.y >= y0 && at.y <= y1 && inside(at, outline);
  }
  const sideAt = (r: Run, along: number): number => {
    p[u] = along;
    p[v] = r.v;
    p[w] = r.w;
    const at = shows(p[0], p[1], p[2]);
    return at !== undefined && far(at) ? 1 : 0;
  };
  const out: Run[] = [];
  const of: number[] = [];
  const sizes = [0, 0];
  const add = (r: Run, from: number, to: number, s: number) => {
    out.push({ ...r, from, to });
    of.push(s);
    sizes[s] += to - from;
  };
  for (let i = 0; i < runs.count; ++i) {
    const r = runs.run(i);
    const first = sideAt(r, r.from);
    if ("line" in drawn) {
      // A row crosses the plane once at most: found by halving.
      if (sideAt(r, r.to - 1) === first) {
        add(r, r.from, r.to, first);
        continue;
      }
      let [a, b] = [r.from, r.to - 1];
      while (b - a > 1) {
        const m = (a + b) >> 1;
        if (sideAt(r, m) === first) a = m;
        else b = m;
      }
      add(r, r.from, b, first);
      add(r, b, r.to, 1 - first);
      continue;
    }
    for (let from = r.from, s = first; from < r.to; ) {
      let to = from + 1;
      let next = s;
      while (to < r.to && (next = sideAt(r, to)) === s) ++to;
      add(r, from, to, s);
      [from, s] = [to, next];
    }
  }
  if ("line" in drawn && sizes[1] > sizes[0]) {
    sizes.reverse();
    return { runs: out, of: Int32Array.from(of, (s) => 1 - s), sizes };
  }
  return { runs: out, of: Int32Array.from(of), sizes };
}
