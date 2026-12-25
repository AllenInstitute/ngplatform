/** The surface of a segment: closed, two triangles to every edge, and holding the voxels' volume. */
import { describe, expect, it } from "vitest";
import { LabelVolume } from "../label_volume.js";
import { asXyz } from "../../annotations/geometry.js";
import { gather } from "../segment_surface.js";
import { holding, makeSurface, moved, smoothed, type Surface, surfaceOf, volumeOf } from "../surface.js";

/** Every edge is in one triangle each way: closed, the triangles all turned alike, and no edge shared by more than two. */
function closed({ triangles: t }: Surface): boolean {
  const edges = new Set<string>();
  for (let i = 0; i < t.length; i += 3) {
    for (let c = 0; c < 3; ++c) {
      const key = `${t[i + c]} ${t[i + ((c + 1) % 3)]}`;
      if (edges.has(key) || t[i + c] === t[i + ((c + 1) % 3)]) return false;
      edges.add(key);
    }
  }
  return [...edges].every((e) => edges.has(e.split(" ").reverse().join(" ")));
}

function random(seed: number): () => number {
  let s = seed;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
}

const count = (mask: Uint8Array) => mask.reduce((n, v) => n + v, 0);

function made(size: [number, number, number], inside: (x: number, y: number, z: number) => boolean): Uint8Array {
  const mask = new Uint8Array(size[0] * size[1] * size[2]);
  for (let z = 0, i = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x, ++i) mask[i] = inside(x, y, z) ? 1 : 0;
  return mask;
}

describe("the surface of a segment", () => {
  it("is closed in every one of the 256 cases of eight voxels", () => {
    for (let code = 1; code < 256; ++code) {
      const surface = surfaceOf(Uint8Array.from({ length: 8 }, (_, i) => (code >> i) & 1), [2, 2, 2]);
      expect(closed(surface), String(code)).toBe(true);
      expect(volumeOf(surface), String(code)).toBeGreaterThan(0);
    }
  });

  it("is closed for voxels at random, where every awkward case meets every other", () => {
    for (const [seed, share] of [[1, 0.2], [2, 0.5], [3, 0.8]]) {
      const next = random(seed);
      const mask = Uint8Array.from({ length: 24 * 20 * 16 }, () => (next() < share ? 1 : 0));
      expect(closed(surfaceOf(mask, [24, 20, 16]))).toBe(true);
    }
  });

  it("goes round a hole and a handle: as many as there are", () => {
    // Points - edges + triangles: 2 for a ball, 0 for a ring, 4 for a ball with a bubble in it.
    const euler = (s: Surface) => s.positions.length / 3 - s.triangles.length / 2 + s.triangles.length / 3;
    const ball = made([15, 15, 15], (x, y, z) => Math.hypot(x - 7, y - 7, z - 7) < 6);
    const ring = made([25, 25, 9], (x, y, z) => Math.hypot(Math.hypot(x - 12, y - 12) - 8, z - 4) < 3);
    const bubble = made([15, 15, 15], (x, y, z) => Math.hypot(x - 7, y - 7, z - 7) < 6 && Math.hypot(x - 7, y - 7, z - 7) > 2);
    expect([euler(surfaceOf(ball, [15, 15, 15])), euler(surfaceOf(ring, [25, 25, 9])), euler(surfaceOf(bubble, [15, 15, 15]))]).toEqual([2, 0, 4]);
  });

  it("holds the voxels' volume to a thousandth, whatever the shape, smoothing and voxels, and faces outwards when the image is mirrored", () => {
    const sizes: [number, number, number] = [30, 26, 22];
    const shapes: Record<string, Uint8Array> = {
      ball: made(sizes, (x, y, z) => Math.hypot(x - 14, y - 12, z - 10) < 9),
      "a voxel": made(sizes, (x, y, z) => x === 3 && y === 4 && z === 5),
      sheet: made(sizes, (_x, _y, z) => z === 7),
      touching: made(sizes, (x, y, z) => (x < 8 && y < 8 && z < 8) || (x >= 8 && y >= 8 && z >= 8 && x < 14 && y < 14 && z < 14)),
    };
    const mirrored = Float64Array.of(-0.5, 0, 0, 90, 0, 0.5, 0.2, -120, 0, 0, 2, 10, 0, 0, 0, 1);
    for (const [name, mask] of Object.entries(shapes)) {
      for (const smooth of [0, 10, 40]) {
        const volume = count(mask) * 0.5;
        const surface = makeSurface({ mask, size: sizes, voxelToMm: mirrored, volume, smooth });
        expect(Math.abs(volumeOf(surface) / volume - 1), `${name}, ${smooth}`).toBeLessThan(0.001);
        expect(closed(surface), name).toBe(true);
      }
    }
  });

  it("lies along a ball's true surface once smoothed, twice as near as the steps of its voxels", () => {
    const size: [number, number, number] = [45, 45, 45];
    const mask = made(size, (x, y, z) => Math.hypot(x - 22, y - 22, z - 22) < 18);
    const off = (s: Surface) => {
      let [sum, most] = [0, 0];
      for (let i = 0; i < s.positions.length; i += 3) {
        const d = Math.abs(Math.hypot(s.positions[i] - 22, s.positions[i + 1] - 22, s.positions[i + 2] - 22) - 18);
        sum += d;
        most = Math.max(most, d);
      }
      return { mean: (3 * sum) / s.positions.length, most };
    };
    const raw = surfaceOf(mask, size);
    const smooth = holding(smoothed(raw, 20), count(mask));
    expect(off(smooth).most).toBeLessThan(0.6);
    expect(off(smooth).mean).toBeLessThan(off(raw).mean / 2);
  });

  it("is moved by a matrix", () => {
    const { positions } = moved({ positions: Float32Array.of(1, 2, 3), triangles: new Uint32Array(0) }, Float64Array.of(2, 0, 0, 10, 0, 3, 0, 20, 0, 0, 4, 30, 0, 0, 0, 1));
    expect([...positions]).toEqual([12, 26, 42]);
  });
});

describe("a segment's voxels, gathered for its surface", () => {
  const RAS = Float64Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  const painted = () => {
    const v = new LabelVolume([200, 150, 140], "uint8", RAS);
    // Over the border of chunks, with another segment beside it.
    v.addBlock([50, 60, 62], [30, 10, 8], new Uint8Array(30 * 10 * 8).fill(3));
    v.addBlock([90, 60, 62], [4, 4, 4], new Uint8Array(64).fill(5));
    return v;
  };

  it("takes the segment alone, over the chunks it is in, and where it is", async () => {
    const got = (await gather(painted(), 3))!;
    expect([got.size, got.step, got.voxels]).toEqual([[30, 10, 8], 1, 2400]);
    expect(got.mask.every((x) => x === 1)).toBe(true);
    expect([3, 7, 11].map((i) => got.toVolume[i])).toEqual([50, 60, 62]);
    expect(await gather(painted(), 4)).toBeUndefined();
  });

  it("is placed by the names of the axes, not their order", () => {
    const zyx = Float64Array.of(0, 0, 3, 30, 0, 2, 0, 20, 1, 0, 0, 10, 0, 0, 0, 1);
    expect([...asXyz(zyx, ["z", "y", "x"])]).toEqual([1, 0, 0, 10, 0, 2, 0, 20, 0, 0, 3, 30, 0, 0, 0, 1]);
  });

  it("makes a large segment's from coarser voxels, in the same place and of the same volume", async () => {
    const got = (await gather(painted(), 3, 400))!;
    expect(got.step).toBe(2);
    expect(got.voxels).toBe(2400);
    const s = makeSurface({ mask: got.mask, size: got.size, voxelToMm: got.toVolume, volume: got.voxels, smooth: 0 });
    expect(volumeOf(s)).toBeCloseTo(2400, 0);
    const middle = [0, 1, 2].map((k) => { let [lo, hi] = [Infinity, -Infinity]; for (let i = k; i < s.positions.length; i += 3) { lo = Math.min(lo, s.positions[i]); hi = Math.max(hi, s.positions[i]); } return (lo + hi) / 2; });
    [64.5, 64.5, 65.5].forEach((c, k) => expect(middle[k]).toBeCloseTo(c, 3));
  });
});
