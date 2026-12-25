/**
 * A label volume as radiotherapy outlines (an RT structure set, PS3.3
 * A.19): round each segment, on each slice of the scan, polygons half-way
 * between the voxels in it and those not, so that filling them gives the
 * same voxels.  A hole is joined to what is round it by a cut of no width,
 * as treatment planning systems expect.
 */
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { type Grid, type MadeFile, madeFrom, placedSlices } from "./made_from.js";
import { allSegments, type Labels, referenced } from "./segmentation_file.js";
import { dicomFile, type Elements, newUid } from "./write.js";

export const OUTLINES_CLASS = "1.2.840.10008.5.1.4.1.1.481.3";

type Point = [x: number, y: number];

/**
 * The closed outlines round the voxels `inside` (voxel middles at whole
 * numbers), points half-way between voxels; voxels that touch at a corner
 * only are apart.  Outer ones turn one way, holes the other.
 */
export function trace(inside: (x: number, y: number) => boolean, x0: number, y0: number, x1: number, y1: number): Point[][] {
  // Each square of four voxels gives a piece from the middle of one side to that of another, the inside on its right.
  const next = new Map<number, number[]>();
  const wide = 2 * (x1 - x0 + 4);
  const key = (x: number, y: number) => (2 * y - 2 * y0 + 4) * wide + 2 * x - 2 * x0 + 4;
  const point = (k: number): Point => [((k % wide) - 4) / 2 + x0, (Math.floor(k / wide) - 4) / 2 + y0];
  for (let y = y0 - 1; y <= y1; ++y) {
    for (let x = x0 - 1; x <= x1; ++x) {
      const [a, b, c, d] = [inside(x, y), inside(x + 1, y), inside(x + 1, y + 1), inside(x, y + 1)];
      const kind = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
      if (kind === 0 || kind === 15) continue;
      const [up, right, below, left] = [key(x + 0.5, y), key(x + 1, y + 0.5), key(x + 0.5, y + 1), key(x, y + 0.5)];
      const add = (from: number, to: number) => {
        const own = next.get(from);
        if (own === undefined) next.set(from, [to]);
        else own.push(to);
      };
      switch (kind) {
        case 1: add(up, left); break;
        case 2: add(right, up); break;
        case 3: add(right, left); break;
        case 4: add(below, right); break;
        case 5: add(up, left); add(below, right); break;
        case 6: add(below, up); break;
        case 7: add(below, left); break;
        case 8: add(left, below); break;
        case 9: add(up, below); break;
        case 10: add(right, up); add(left, below); break;
        case 11: add(right, below); break;
        case 12: add(left, right); break;
        case 13: add(up, right); break;
        case 14: add(left, up); break;
      }
    }
  }
  const out: Point[][] = [];
  for (const start of next.keys()) {
    while ((next.get(start)?.length ?? 0) > 0) {
      const loop: Point[] = [];
      for (let at = start; ; ) {
        const to = next.get(at)!.pop()!;
        const p = point(at);
        // Only where it turns.
        const [q, r] = [loop[loop.length - 1], loop[loop.length - 2]];
        if (r !== undefined && (q[0] - r[0]) * (p[1] - q[1]) === (q[1] - r[1]) * (p[0] - q[0])) loop.pop();
        loop.push(p);
        at = to;
        if (at === start) break;
      }
      out.push(loop);
    }
  }
  return out;
}

const area = (p: Point[]) => p.reduce((n, [x, y], i) => n + p[(i || p.length) - 1][0] * y - x * p[(i || p.length) - 1][1], 0) / 2;

function contains(p: Point[], [x, y]: Point): boolean {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) if (p[i][1] > y !== p[j][1] > y && x < p[i][0] + ((y - p[i][1]) * (p[j][0] - p[i][0])) / (p[j][1] - p[i][1])) inside = !inside;
  return inside;
}

/** Outlines with their holes joined in: from a hole's point farthest across, straight on to what is round it, and back. */
export function withoutHoles(loops: Point[][]): Point[][] {
  const outer = loops.filter((l) => area(l) > 0).map((l) => [...l]);
  const size = new Map(outer.map((l) => [l, area(l)]));
  const far = (l: Point[]) => l.reduce((m, p, i) => (p[0] > l[m][0] ? i : m), 0);
  const holes = loops.filter((l) => area(l) < 0).map((l) => ({ l, i: far(l) })).sort((a, b) => b.l[b.i][0] - a.l[a.i][0]);
  for (const { l, i } of holes) {
    const from = l[i];
    // Its own outline: the smallest one round it.  (Just inside, so that touching corners do not matter.)
    const round = outer.filter((o) => contains(o, [from[0] + 0.01, from[1] + 0.003])).sort((a, b) => size.get(a)! - size.get(b)!)[0];
    if (round === undefined) continue;
    let best: { at: number; x: number } | undefined;
    for (let k = 0, j = round.length - 1; k < round.length; j = k++) {
      const [a, b] = [round[j], round[k]];
      if (a[1] > from[1] === b[1] > from[1]) continue;
      const x = a[0] + ((from[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (x >= from[0] && (best === undefined || x < best.x)) best = { at: k, x };
    }
    if (best === undefined) continue;
    const bridge: Point = [best.x, from[1]];
    round.splice(best.at, 0, bridge, ...l.slice(i), ...l.slice(0, i + 1), bridge);
  }
  return outer;
}

export function outlinesFile(source: DicomSource, grid: Grid, volumes: Labels[], description: string): MadeFile & { outlines: number } {
  const segments = allSegments(volumes);
  const [cols, rows] = grid.size;
  const slices = placedSlices(grid, source);
  const [u, w] = grid.steps;
  const round = (v: number) => Number(v.toFixed(4));
  const contours: Elements[][] = segments.map(() => []);
  let first = 0;
  for (const { segments: own, slice } of volumes) {
    const order = new Map(own.map((s, i) => [s.value, first + i]));
    first += own.length;
    for (const s of slices) {
      const values = slice(s.k);
      const boxes = new Map<number, [number, number, number, number]>();
      for (let y = 0, i = 0; y < rows; ++y) {
        for (let x = 0; x < cols; ++x, ++i) {
          const v = values[i];
          if (v === 0) continue;
          const b = boxes.get(v);
          if (b === undefined) boxes.set(v, [x, y, x, y]);
          else [b[0], b[2], b[3]] = [Math.min(b[0], x), Math.max(b[2], x), y];
        }
      }
      for (const [v, [x0, y0, x1, y1]] of boxes) {
        const at = order.get(v);
        if (at === undefined) continue;
        const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < cols && y < rows && values[y * cols + x] === v;
        for (const p of withoutHoles(trace(inside, x0, y0, x1, y1))) {
          contours[at].push([
            [0x30060016, "SQ", s.image === undefined ? undefined : referenced([s.image])],
            [0x30060042, "CS", "CLOSED_PLANAR"], [0x30060046, "IS", p.length], [0x30060048, "IS", contours[at].length + 1],
            [0x30060050, "DS", p.flatMap(([x, y]) => [0, 1, 2].map((i) => round(s.position[i] + x * u[i] + y * w[i])))],
          ]);
        }
      }
    }
  }
  const count = contours.reduce((n, c) => n + c.length, 0);
  if (count === 0) throw new Error("nothing is painted on the scan's slices");
  const kept = segments.map((s, i) => ({ s, i, number: i + 1 })).filter(({ i }) => contours[i].length > 0);
  const { elements, sopInstance, series } = madeFrom(source, OUTLINES_CLASS, "RTSTRUCT", description, 301);
  const frame = source.frameOfReference || newUid();
  const images = slices.flatMap((s) => (s.image === undefined ? [] : [s.image]));
  const [date, time] = [0x00080023, 0x00080033].map((t) => elements.find((e) => e[0] === t)![2]);
  const file = dicomFile([
    ...elements.filter((e) => e[0] !== 0x00080023 && e[0] !== 0x00080033),
    [0x00081070, "PN", ""], [0x30060002, "SH", description.slice(0, 16)], [0x30060004, "LO", description], [0x30060008, "DA", date], [0x30060009, "TM", time],
    [0x00200052, "UI", frame], [0x00201040, "LO", source.about.find((a) => a.tag === 0x00201040)?.text ?? ""],
    [0x30060010, "SQ", [[
      [0x00200052, "UI", frame],
      [0x30060012, "SQ", images.length === 0 ? undefined : [[
        [0x00081150, "UI", "1.2.840.10008.3.1.2.3.1"], [0x00081155, "UI", source.about.find((a) => a.tag === 0x0020000d)?.text],
        [0x30060014, "SQ", [[[0x0020000e, "UI", source.series], [0x30060016, "SQ", referenced(images)]]]],
      ]]],
    ]]],
    [0x30060020, "SQ", kept.map(({ s, number }): Elements => [[0x30060022, "IS", number], [0x30060024, "UI", frame], [0x30060026, "LO", s.name || `Segment ${s.value}`], [0x30060036, "CS", "SEMIAUTOMATIC"]])],
    [0x30060039, "SQ", kept.map(({ s, i, number }): Elements => [
      [0x3006002a, "IS", s.colour === undefined ? undefined : [1, 3, 5].map((k) => parseInt(s.colour!.slice(k, k + 2), 16))],
      [0x30060040, "SQ", contours[i]], [0x30060084, "IS", number],
    ])],
    [0x30060080, "SQ", kept.map(({ number }): Elements => [[0x30060082, "IS", number], [0x30060084, "IS", number], [0x300600a4, "CS", ""], [0x300600a6, "PN", ""]])],
  ].map((e) => e as Elements[number]));
  return { sopClass: OUTLINES_CLASS, sopInstance, series, file, outlines: count };
}
