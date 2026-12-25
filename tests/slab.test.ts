/** The brightest, darkest and mean value through a slab (src/virtual/slab.ts), against the same worked out voxel by voxel. */
import { describe, expect, it } from "vitest";
import { slabChunk, slabReach, type SlabValue } from "../src/virtual/slab.js";

const SHAPE = [23, 9, 11];
let seed = 7;
const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const image = Float32Array.from({ length: SHAPE[0] * SHAPE[1] * SHAPE[2] }, () => Math.round(random() * 200));
const at = (z: number, y: number, x: number) => image[(z * SHAPE[1] + y) * SHAPE[2] + x];

const read = async (lo: number[], hi: number[]) => {
  const out: number[] = [];
  for (let z = lo[0]; z < hi[0]; ++z) for (let y = lo[1]; y < hi[1]; ++y) for (let x = lo[2]; x < hi[2]; ++x) out.push(at(z, y, x));
  return out;
};

/** The slab round a voxel, taken plainly. */
function plainly(v: number[], axis: number, reach: number, how: SlabValue): number {
  const through: number[] = [];
  for (let d = -reach; d <= reach; ++d) {
    const q = v.slice();
    q[axis] += d;
    if (q[axis] >= 0 && q[axis] < SHAPE[axis]) through.push(at(q[0], q[1], q[2]));
  }
  const known = through.filter((x) => !Number.isNaN(x));
  if (known.length === 0) return Number.NaN;
  return how === "max" ? Math.max(...known) : how === "min" ? Math.min(...known) : known.reduce((a, b) => a + b, 0) / known.length;
}

async function compare(axis: number, reach: number, how: SlabValue): Promise<void> {
  const chunk = [8, 5, 4];
  let seen = 0;
  for (let i = 0; i < 3; ++i) for (let j = 0; j < 2; ++j) for (let k = 0; k < 3; ++k) {
    const out = await slabChunk(SHAPE, chunk, [i, j, k], { axis, reach, how }, read, new Float32Array(8 * 5 * 4));
    for (let n = 0; n < out.length; ++n) {
      const v = [i * 8 + Math.floor(n / 20), j * 5 + (Math.floor(n / 4) % 5), k * 4 + (n % 4)];
      if (v.some((c, d) => c >= SHAPE[d])) expect(out[n]).toBe(0);
      else {
        expect(out[n], `${v} ${how} ${axis} ${reach}`).toBe(Math.fround(plainly(v, axis, reach, how)));
        ++seen;
      }
    }
  }
  expect(seen).toBe(SHAPE[0] * SHAPE[1] * SHAPE[2]);
}

describe("a slab", () => {
  for (const how of ["max", "min", "mean"] as const)
    it(`gives the ${how} through it at every voxel, along each axis, across pieces and at the image's ends`, async () => {
      for (const axis of [0, 1, 2]) for (const reach of [0, 1, 4, 30]) await compare(axis, reach, how);
    });

  it("leaves out values that are not numbers", async () => {
    const kept = image.slice();
    for (let n = 0; n < image.length; n += 3) image[n] = Number.NaN;
    for (let y = 0; y < SHAPE[1]; ++y) for (let z = 5; z < 12; ++z) image[(z * SHAPE[1] + y) * SHAPE[2]] = Number.NaN;
    try {
      for (const how of ["max", "min", "mean"] as const) await compare(0, 2, how);
    } finally {
      image.set(kept);
    }
  });

  it("keeps its thickness on coarser levels, as nearly as their voxels allow", () => {
    expect(slabReach(21, 1)).toBe(10);
    expect(slabReach(21, 2)).toBe(5);
    expect(slabReach(21, 4)).toBe(3);
    expect(slabReach(21, 64)).toBe(0);
    expect(slabReach(1, 1)).toBe(0);
  });
});
