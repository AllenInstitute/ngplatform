import { describe, expect, it } from "vitest";
import type { Vec3 } from "../kernels.js";
import { boundsOf, count, filled, halved, largest, opened, OrganMask, resampled, type SectionPrompt } from "../organ_mask.js";
import { readingGrid, workerCount } from "../organ_model.js";
import { LOW_RES, MODEL_SIZE } from "../sam.js";

const N: Vec3 = [60, 60, 70];
const SPACING: Vec3 = [1, 1, 1];
const at = (x: number, y: number, z: number, n = N) => x + n[0] * (y + n[1] * z);

/** Which voxels are the organ: an ellipsoid, and (with `lobe`) a dimmer ball joined to its side. */
const body = (x: number, y: number, z: number) => ((x - 29) / 15) ** 2 + ((y - 30) / 18) ** 2 + ((z - 35) / 25) ** 2 < 1;
const lobe = (x: number, y: number, z: number) => Math.hypot(x - 43, y - 30, z - 35) < 6;

function volume(value: (x: number, y: number, z: number) => number, n = N): Float32Array {
  const d = new Float32Array(n[0] * n[1] * n[2]);
  let seed = 1;
  for (let z = 0, i = 0; z < n[2]; ++z)
    for (let y = 0; y < n[1]; ++y)
      for (let x = 0; x < n[0]; ++x, ++i) {
        seed = (seed * 16807) % 2147483647;
        d[i] = value(x, y, z) + 40 * (seed / 2147483647 - 0.5);
      }
  return d;
}
const jar = volume((x, y, z) => (body(x, y, z) ? 1500 : 1000));

/** A decoder that knows the truth: scores ±6 in the section, over the model's square. */
function answer(o: OrganMask, section: number, truth: (x: number, y: number, z: number) => boolean, n = N): Float32Array {
  const { axis, index } = o.sections[section];
  const [u, w] = [0, 1, 2].filter((k) => k !== axis);
  const side = Math.max(n[u], n[w]);
  const out = new Float32Array(LOW_RES * LOW_RES);
  for (let j = 0; j < LOW_RES; ++j)
    for (let i = 0; i < LOW_RES; ++i) {
      const p = [0, 0, 0];
      p[axis] = index;
      p[u] = Math.floor(((i + 0.5) * side) / LOW_RES);
      p[w] = Math.floor(((j + 0.5) * side) / LOW_RES);
      out[i + LOW_RES * j] = p[u] < n[u] && p[w] < n[w] && truth(p[0], p[1], p[2]) ? 6 : -6;
    }
  return out;
}
const pass = (o: OrganMask, truth: (x: number, y: number, z: number, axis: number) => boolean) => {
  const prompts = o.prompts();
  return o.finish(prompts.map((p, k) => p && answer(o, k, (x, y, z) => truth(x, y, z, o.sections[k].axis))));
};
function score(m: Uint8Array, truth: (x: number, y: number, z: number) => boolean) {
  let cut = 0;
  let extra = 0;
  for (let z = 0, i = 0; z < N[2]; ++z)
    for (let y = 0; y < N[1]; ++y)
      for (let x = 0; x < N[0]; ++x, ++i) {
        if (truth(x, y, z) && !m[i]) ++cut;
        if (!truth(x, y, z) && m[i]) ++extra;
      }
  return { cut, extra };
}

describe("volumes", () => {
  it("opens, keeps the largest pieces and fills holes", () => {
    const n: Vec3 = [20, 20, 20];
    const m = new Uint8Array(8000);
    for (let z = 4; z < 14; ++z) for (let y = 4; y < 14; ++y) for (let x = 4; x < 14; ++x) m[at(x, y, z, n)] = 1;
    m[at(8, 8, 8, n)] = 0;
    m[at(17, 17, 17, n)] = 1;
    expect(count(filled(m, n))).toBe(1001);
    expect(count(largest(m, n, 0.05))).toBe(999);
    expect(opened(m, n)[at(17, 17, 17, n)]).toBe(0);
    expect(boundsOf(largest(m, n, 0.05), n)).toEqual({ lo: [4, 4, 4], hi: [14, 14, 14] });
  });

  it("averages 2 × 2 × 2, no value counting as 0", () => {
    const h = halved(Float32Array.from([1, 2, 3, 4, 5, 6, 7, NaN]), [2, 2, 2]);
    expect(h.size).toEqual([1, 1, 1]);
    expect(h.data[0]).toBe(3.5);
  });

  it("resamples a section both ways, filling past its ends", () => {
    const src = new Float32Array(16).fill(2);
    const up = resampled(src, [4, 4], [16, 16], [0.5, 0.5], -8);
    expect(up[0]).toBeCloseTo(2);
    expect(up[7 + 16 * 7]).toBeCloseTo(2);
    expect(up[9]).toBe(-8);
    // Down: every source pixel counts.
    const down = resampled(Float32Array.from([0, 4, 0, 4]), [4, 1], [1, 1], [4, 1], 0);
    expect(down[0]).toBeCloseTo(2);
  });
});

describe("an organ's mask", () => {
  it("finds its contrast and start by itself, and looks at 24 sections each way", () => {
    const o = new OrganMask(jar.slice(), N, SPACING);
    expect(o.empty).toBe(false);
    expect(Math.abs(o.window[0] - 1000)).toBeLessThan(15);
    expect(Math.abs(o.window[1] - 1500)).toBeLessThan(25);
    expect([0, 1, 2].map((k) => o.sections.filter((s) => s.axis === k).length)).toEqual([24, 24, 24]);
    const image = o.modelImage(30);
    expect(image.length).toBe(3 * MODEL_SIZE * MODEL_SIZE);
    expect(Math.max(...image.subarray(0, 3000))).toBeLessThanOrEqual(255);
  });

  it("sees the scan's edge: a jar's wall, not an image cropped inside the jar", () => {
    const wall = volume((x, y, z) => (body(x, y, z) ? 1500 : Math.abs(Math.hypot(x - 29.5, y - 29.5) - 28.5) < 1 ? 2000 : 1000));
    expect(new OrganMask(wall, N, SPACING).edge).toBe(true);
    expect(new OrganMask(jar.slice(), N, SPACING).edge).toBe(false);
  });

  it("says so when there is nothing to start from", () => {
    expect(new OrganMask(new Float32Array(27000).fill(5), [30, 30, 30], SPACING).empty).toBe(true);
  });

  it("prompts each section with a box, its deepest point and, from the second pass, the mask before", () => {
    const o = new OrganMask(jar.slice(), N, SPACING);
    const k = o.sections.findIndex((s) => s.axis === 2 && Math.abs(s.index - 35) < 3);
    const p = o.prompts()[k] as SectionPrompt;
    expect([...p.labels]).toEqual([1, 2, 3]);
    expect(p.prior).toBeUndefined();
    // The point near the organ's centre, in the model's pixels.
    expect(Math.abs((p.coords[0] * 60) / MODEL_SIZE - 29.5)).toBeLessThan(3);
    o.finish(o.prompts().map((q, i) => q && answer(o, i, body)));
    const again = o.prompts()[k] as SectionPrompt;
    expect(again.prior?.length).toBe(LOW_RES * LOW_RES);
    expect(again.prior![(LOW_RES / 2) * LOW_RES + LOW_RES / 2]).toBeGreaterThan(2);
  });

  it("puts the sections together, and outvotes a direction that goes wrong", () => {
    const o = new OrganMask(jar.slice(), N, SPACING);
    const good = pass(o, body);
    expect(good.agreement).toBeGreaterThan(0.9);
    const { cut, extra } = score(o.kept("tight"), body);
    expect((cut + extra) / 28000).toBeLessThan(0.06);
    // One direction leaves the lower half out.
    pass(o, (x, y, z, axis) => body(x, y, z) && (axis !== 0 || y < 30));
    expect(score(o.kept("tight"), body).cut / 28000).toBeLessThan(0.08);
  });

  it("does not believe a section that took the medium for the organ", () => {
    const o = new OrganMask(jar.slice(), N, SPACING);
    const r = pass(o, (x, y, z, axis) => (axis === 1 ? !body(x, y, z) : body(x, y, z)));
    expect(r.refused).toBeGreaterThan(15);
    expect(score(o.kept("tight"), body).extra / 28000).toBeLessThan(0.05);
  });

  it("starts from the user's boxes, along their direction alone, then all three", () => {
    const boxes = [12, 35, 58].map((index) => ({ axis: 2, index, lo: [12, 10] as [number, number], hi: [46, 50] as [number, number] }));
    const o = new OrganMask(jar.slice(), N, SPACING, boxes);
    const asked = o.prompts();
    o.sections.forEach((s, k) => expect(asked[k] !== undefined).toBe(s.axis === 2 && s.index >= 12 && s.index <= 58));
    o.finish(asked.map((p, k) => p && answer(o, k, body)));
    expect(o.prompts().filter((p) => p).length).toBeGreaterThan(50);
    pass(o, body);
    expect(score(o.kept("tight"), body).cut / 28000).toBeLessThan(0.05);
  });
});

describe("Keep tissue", () => {
  it("cuts nothing of a dimmer lobe the model left out, and adds a margin", () => {
    const o = new OrganMask(volume((x, y, z) => (body(x, y, z) ? 1500 : lobe(x, y, z) ? 1250 : 1000)), N, SPACING);
    pass(o, body);
    const both = (x: number, y: number, z: number) => body(x, y, z) || lobe(x, y, z);
    expect(score(o.kept("tight"), both).cut).toBeGreaterThan(150);
    const kept = o.kept("tissue");
    expect(score(kept, both).cut).toBeLessThan(5);
    expect(count(o.kept("extra"))).toBeGreaterThan(count(kept));
  });

  it("where the background was taken away before (exactly 0), keeps the dim rim the model left out", () => {
    const rim = (x: number, y: number, z: number, by: number) => ((x - 29) / (15 + by)) ** 2 + ((y - 30) / (18 + by)) ** 2 + ((z - 35) / (25 + by)) ** 2 < 1;
    const all = (x: number, y: number, z: number) => rim(x, y, z, 2);
    const image = (outside: number) => volume((x, y, z) => (body(x, y, z) ? 1500 : all(x, y, z) ? 300 : outside)).map((v, i) => (all(i % N[0], Math.floor(i / N[0]) % N[1], Math.floor(i / (N[0] * N[1]))) ? v : outside));
    const o = new OrganMask(image(0), N, SPACING);
    pass(o, body);
    expect(score(o.kept("tight"), all).cut).toBeGreaterThan(3000);
    const kept = score(o.kept("tissue"), all);
    expect(kept.cut).toBeLessThan(20);
    // And no more background than the margin.
    expect(kept.extra / 34000).toBeLessThan(0.25);
  });

  it("is written on a finer grid with nothing lost, and refused when too large", () => {
    const o = new OrganMask(jar.slice(), N, SPACING);
    pass(o, body);
    const kept = o.kept("tissue");
    const same = o.onLabels("tissue", N, 1e9);
    expect(count(same.data)).toBe(count(kept));
    const fine = o.onLabels("tissue", N.map((v) => 3 * v) as Vec3, 1e9);
    expect(count(fine.data) / 27 / count(kept)).toBeCloseTo(1, 1);
    let lost = 0;
    for (let z = 0; z < N[2]; ++z)
      for (let y = 0; y < N[1]; ++y)
        for (let x = 0; x < N[0]; ++x) {
          if (!kept[at(x, y, z)]) continue;
          const p = [3 * x + 1, 3 * y + 1, 3 * z + 1].map((v, k) => v - fine.lo[k]);
          if (!fine.data[p[0] + fine.size[0] * (p[1] + fine.size[1] * p[2])]) ++lost;
        }
    expect(lost).toBe(0);
    expect(() => o.onLabels("tissue", [600, 600, 700], 1e6)).toThrow(/coarser/);
  });
});

describe("a mark", () => {
  // The organ, and a ball beside it, apart from it.
  const ball = (x: number, y: number, z: number) => Math.hypot(x - 51, y - 30, z - 35) < 6;
  const beside = volume((x, y, z) => (body(x, y, z) || ball(x, y, z) ? 1500 : 1000));
  const both = (x: number, y: number, z: number) => body(x, y, z) || ball(x, y, z);
  const place = [51, 30, 35];

  /** Takes a mark through with a model that outlines what is at the point asked (or in the box). */
  const run = (o: OrganMask, mark: Parameters<OrganMask["mark"]>[0]) => {
    const g = o.mark(mark);
    let encoded = 0;
    let s = g.next();
    while (!s.done) {
      encoded += s.value.encode.length;
      s = g.next(
        s.value.ask.map(({ section, prompt }) => {
          const { axis } = o.sections[section];
          const [u, w] = [0, 1, 2].filter((k) => k !== axis);
          const side = Math.max(N[u], N[w]);
          const box = prompt.labels.indexOf(2);
          const i = box >= 0 && prompt.labels[0] !== 1 ? [(prompt.coords[2 * box] + prompt.coords[2 * box + 2]) / 2, (prompt.coords[2 * box + 1] + prompt.coords[2 * box + 3]) / 2] : [prompt.coords[0], prompt.coords[1]];
          const p = [0, 0, 0];
          p[axis] = o.sections[section].index;
          p[u] = Math.floor((i[0] * side) / MODEL_SIZE);
          p[w] = Math.floor((i[1] * side) / MODEL_SIZE);
          return answer(o, section, body(p[0], p[1], p[2]) ? body : ball(p[0], p[1], p[2]) ? ball : (x, y, z) => !both(x, y, z));
        }),
      );
    }
    return { ...s.value, encoded };
  };
  const inBall = (m: Uint8Array) => {
    let c = 0;
    for (let z = 28; z < 43; ++z) for (let y = 23; y < 38; ++y) for (let x = 45; x < 58; ++x) if (ball(x, y, z) && m[at(x, y, z)]) ++c;
    return c;
  };
  const without = () => {
    const o = new OrganMask(beside.slice(), N, SPACING);
    pass(o, body);
    return o;
  };

  it("takes away the piece clicked, whole, and Keep tissue does not put it back", () => {
    const o = new OrganMask(beside.slice(), N, SPACING);
    pass(o, both);
    expect(inBall(o.kept("tight"))).toBeGreaterThan(250);
    const cut = score(o.kept("tight"), body).cut;
    const r = run(o, { axis: 2, index: place[2], wanted: false, point: { u: place[0], w: place[1] } });
    expect(r.refused).toBeUndefined();
    for (const keep of ["tight", "tissue", "extra"] as const) expect(inBall(o.kept(keep))).toBe(0);
    // The organ itself is as it was.
    expect(score(o.kept("tight"), body).cut).toBe(cut);
    expect(o.undoMark()).toBe(true);
    expect(inBall(o.kept("tight"))).toBeGreaterThan(250);
    expect(o.undoMark()).toBe(false);
  });

  for (const axis of [0, 1, 2]) {
    it(`adds the piece ${axis === 1 ? "in a box" : "clicked"} in 3-D, in a section across axis ${axis}`, () => {
      const o = without();
      expect(inBall(o.kept("tight"))).toBe(0);
      const [u, w] = [0, 1, 2].filter((k) => k !== axis);
      const r = axis === 1 ? run(o, { axis, index: place[axis], wanted: true, box: { lo: [place[u] - 6, place[w] - 6], hi: [place[u] + 7, place[w] + 7] } }) : run(o, { axis, index: place[axis], wanted: true, point: { u: place[u], w: place[w] } });
      expect(r.refused).toBeUndefined();
      expect(inBall(o.kept("tight"))).toBeGreaterThan(400);
      // Nothing changes in the organ's far end.
      const was = without().kept("tight");
      const now = o.kept("tight");
      expect(now.subarray(0, 60 * 60 * 25)).toEqual(was.subarray(0, 60 * 60 * 25));
    });
  }

  it("stopped part way leaves the mask, its sections and undo as they were", () => {
    const o = without();
    const [mask, sections] = [o.kept("tight").slice(), o.sections.length];
    const g = o.mark({ axis: 2, index: place[2], wanted: true, point: { u: place[0], w: place[1] } });
    g.next();
    expect(o.sections.length).toBeGreaterThan(sections);
    o.stopMark(sections);
    expect(o.sections.length).toBe(sections);
    expect(o.kept("tight")).toEqual(mask);
    expect(o.undoMark()).toBe(false);
    // And the same mark can be made again.
    run(o, { axis: 2, index: place[2], wanted: true, point: { u: place[0], w: place[1] } });
    expect(inBall(o.kept("tight"))).toBeGreaterThan(400);
  });

  it("refuses the background, and to take away most of the organ", () => {
    const o = without();
    const before = o.kept("tight").slice();
    expect(run(o, { axis: 2, index: 35, wanted: true, point: { u: 5, w: 5 } }).refused).toMatch(/background/);
    expect(run(o, { axis: 2, index: 35, wanted: false, point: { u: 29, w: 30 } }).refused).toMatch(/most of the organ/);
    expect(o.kept("tight")).toEqual(before);
    expect(o.undoMark()).toBe(false);
  });
});

describe("the run", () => {
  it("reads the finest level of at most 30 M voxels, or the smallest in steps", () => {
    expect(readingGrid([[1000, 1000, 1000], [500, 500, 500], [250, 250, 250], [125, 125, 125]])).toEqual({ level: 2, size: [250, 250, 250] });
    const one = readingGrid([[600, 600, 600]])!;
    expect(one.level).toBe(0);
    expect(one.size[0] ** 3).toBeLessThanOrEqual(3e7);
    expect(readingGrid([[2000, 2000, 2000]])).toBeUndefined();
  });

  it("shares the sections among workers only where the model has one thread", () => {
    expect(workerCount("webgpu", 1, 32)).toBe(1);
    expect(workerCount("wasm", 8, 32)).toBe(1);
    expect(workerCount("wasm", 1, 8)).toBe(4);
    expect(workerCount("wasm", 1, 64)).toBe(6);
    expect(workerCount("wasm", 1, 1)).toBe(1);
  });
});
