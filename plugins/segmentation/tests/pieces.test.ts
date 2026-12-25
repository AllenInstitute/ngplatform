/** A segment's pieces and holes: SciPy's, in 3-D and in a section, across chunk borders. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LabelVolume, type Vec3 } from "../label_volume.js";
import { Runs } from "../pieces.js";

interface Case {
  shape: number[];
  bits: number[];
  views: { axis: number | null; index: number | null; sizes: number[]; hole_voxels: number; holes: number; hole_at: number }[];
}
const CASES = JSON.parse(readFileSync(new URL("../../../tests/testdata/pieces/expected.json", import.meta.url)).toString()) as Case[];
const IDENTITY = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function volumeOf(size: Vec3, on: (x: number, y: number, z: number) => boolean, value = 3): LabelVolume {
  const v = new LabelVolume(size, "uint8", IDENTITY);
  for (let z = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x) if (on(x, y, z)) v.chunk(v.key(x >> 6, y >> 6, z >> 6), true)![LabelVolume.offset(x, y, z)] = value;
  return v;
}

describe("a segment's pieces and holes", () => {
  CASES.forEach((c, n) => {
    const size = [...c.shape].reverse() as Vec3;
    const volume = volumeOf(size, (x, y, z) => {
      const i = x + size[0] * (y + size[1] * z);
      return ((c.bits[i >> 3] >> (i & 7)) & 1) === 1;
    });
    for (const view of c.views) {
      it(`are SciPy's: mask ${n}, ${view.axis === null ? "3-D" : `across ${"xyz"[view.axis]}`}`, async () => {
        const section = view.axis === null ? undefined : { axis: view.axis, index: view.index! };
        const runs = await Runs.read(volume, 3, volume.keys(), section);
        const { sizes, of } = runs.pieces();
        expect(sizes).toEqual(view.sizes);
        expect(of.length).toBe(runs.count);
        const holes = runs.holes();
        expect(holes.count).toBe(view.holes);
        expect(holes.runs.reduce((s, r) => s + r.to - r.from, 0)).toBe(view.hole_voxels);
        // Where they are: their places in the array SciPy was given, added up.
        const kept = [0, 1, 2].filter((k) => k !== section?.axis);
        const strides = [0, 0, 0];
        kept.reduce((s, k) => ((strides[k] = s), s * size[k]), 1);
        let at = 0;
        for (const r of holes.runs) for (let u = r.from; u < r.to; ++u) at += 1 + u * strides[runs.axes[0]] + r.v * strides[runs.axes[1]] + r.w * strides[runs.axes[2]];
        expect(at).toBe(view.hole_at);
      });
    }
  });

  it("asks for each row of chunks, and lets it go", async () => {
    const volume = volumeOf([200, 70, 1], () => true);
    let [held, most] = [0, 0];
    const runs = await Runs.read(volume, 3, volume.keys(), undefined, async (keys) => {
      most = Math.max(most, (held += keys.length));
      return () => void (held -= keys.length);
    });
    expect([held, most, runs.count, runs.pieces().sizes]).toEqual([0, 4, 70, [14000]]);
  });
});

describe("labels on a slide, one voxel thick", () => {
  it("have their coarsest level at once, looking nowhere outside the slide", () => {
    const v = new LabelVolume([23021, 23162, 1], "uint8", Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), "slide");
    const chunk = new Uint8Array(64 ** 3).fill(3, 0, 64 * 64);
    v.putChunk(v.key(100, 200, 0), chunk);
    const top = v.levels.length - 1;
    expect(v.levelChunk(top, 0, 0, 0)![(100 >> top) + 0]).toBeDefined();
    expect(v.levelChunk(top, 0, 0, 0)!.some((x) => x === 3)).toBe(true);
    const looked = (v as unknown as { coarse: Map<string, unknown>[] }).coarse;
    looked.forEach((level, k) => expect(level.size).toBeLessThanOrEqual(k === 0 ? 0 : v.levels[k].size.reduce((n, s) => n * Math.ceil(s / 64), 1)));
  });
});
