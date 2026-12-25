/** Which streamlines pass through a region, by the worker the panel asks, against each one measured whole. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { StreamlineStore } from "../../../src/virtual/vectors/streamlines.js";
import type { RoiGeometry } from "../roi.js";

const URL_ = "https://app/local/x/walks.trk/";
const lines: number[][] = [];
let answer: (m: any) => void = () => {};
const worker = {} as { onmessage(e: { data: unknown }): void };

/** Asks the worker; its answer's streamlines, by number. */
const ask = (message: Record<string, unknown>) =>
  new Promise<any>((resolve, reject) => {
    answer = (m) => (m.type === "error" ? reject(new Error(m.message)) : m.type === "progress" ? undefined : resolve(m));
    worker.onmessage({ data: message });
  });

beforeAll(async () => {
  let seed = 11;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  // Steps of 5 mm in cells of 10: many a line has one point in a cell, or passes a corner of one with none.
  for (let i = 0; i < 400; ++i) {
    const p = [0, 1, 2].map(() => random() * 80 - 40);
    const d = [0, 1, 2].map(() => random() - 0.5);
    const line: number[] = [];
    for (let k = 0; k < 12; ++k) {
      for (let a = 0; a < 3; ++a) d[a] += (random() - 0.5) * 0.3;
      const length = Math.hypot(...d) || 1;
      for (let a = 0; a < 3; ++a) p[a] = Math.max(-49, Math.min(49, p[a] + (5 * d[a]) / length));
      line.push(...p.map(Math.fround));
    }
    lines.push(line);
  }
  const store = await StreamlineStore.build({
    scalarNames: [], propertyNames: [], expectedCount: lines.length, extent: 100, name: "walks",
    async read(onBatch: (b: any) => void) {
      const offsets = new Uint32Array(lines.length + 1);
      lines.forEach((l, i) => (offsets[i + 1] = offsets[i] + l.length / 3));
      onBatch({ points: Float32Array.from(lines.flat()), offsets, scalars: new Float32Array(0), properties: new Float32Array(0) });
      return lines.length;
    },
  });
  vi.stubGlobal("self", worker);
  vi.stubGlobal("postMessage", (m: unknown) => answer(m));
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const bytes = await store.get(decodeURIComponent(String(url).slice(URL_.length)));
    if (bytes === undefined) return new Response(null, { status: 404 });
    const range = /bytes=(\d*)-(\d*)/.exec(new Headers(init?.headers).get("range") ?? "");
    if (range === null) return new Response(bytes as BodyInit);
    const from = range[1] === "" ? Math.max(0, bytes.length - Number(range[2])) : Number(range[1]);
    const to = range[1] === "" || range[2] === "" ? bytes.length : Math.min(bytes.length, Number(range[2]) + 1);
    return new Response(bytes.slice(from, to) as BodyInit, { status: 206, headers: { "content-range": `bytes ${from}-${to - 1}/${bytes.length}` } });
  });
  await import("../roi_worker.js");
});
afterAll(() => vi.unstubAllGlobals());

/** How near a line comes to a place, along its whole length. */
function near(line: number[], c: number[]): number {
  let best = Infinity;
  for (let i = 0; i + 5 < line.length; i += 3) {
    const d = [0, 1, 2].map((k) => line[i + 3 + k] - line[i + k]);
    const e = [0, 1, 2].map((k) => c[k] - line[i + k]);
    const t = Math.max(0, Math.min(1, (d[0] * e[0] + d[1] * e[1] + d[2] * e[2]) / (d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1)));
    best = Math.min(best, Math.hypot(...e.map((v, k) => v - t * d[k])));
  }
  return best;
}

describe("the streamlines through a sphere", () => {
  it("are all of them, wherever the cells' borders lie", async () => {
    const { info } = await ask({ type: "open", storeUrl: URL_ });
    const offset: number[] = info.coordinateOffset ?? [0, 0, 0];
    let some = 0;
    for (let k = 0; k < 40; ++k) {
      const at = [((k * 17) % 70) - 35, ((k * 29) % 70) - 35, ((k * 41) % 70) - 35];
      const radius = 4 + 2 * (k % 5);
      const roi: RoiGeometry = { shape: "sphere", center: at.map((v, i) => v - offset[i]) as [number, number, number], radius, size: [0, 0, 0] };
      const got = Array.from((await ask({ type: "evaluate", id: k, level: 0, roi })).ids as BigUint64Array, Number).sort((a, b) => a - b);
      const want = lines.flatMap((l, i) => (near(l, at) <= radius ? [i] : []));
      expect(got, `at ${at}, ${radius} mm`).toEqual(want);
      some += want.length;
    }
    expect(some).toBeGreaterThan(200);
  });
});
