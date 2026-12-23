import { describe, expect, it } from "vitest";
import type { Volume } from "../hierarchy.js";
import { boxOn, levelForMap, placeOnScale, positionAt, sectionOf, slicePicture, scaleOf, voxelAt, zoomAt, zoomedIn, type Placed, type Space } from "../locator.js";

const mm = 1e-3;
const space: Space = { position: [10, 20, 30], display: [0, 1, 2], scales: [mm, mm, mm] };
/** A section at 0.5 mm a pixel, the position at (200, 150): x to the right, y up the screen, unless turned (radians, about y). */
const panel = (turn = 0) => (p: number[]) => {
  const [x, y, z] = p.map((v, i) => (v - space.position[i]) / 0.5);
  return { x: 200 + x * Math.cos(turn) + z * Math.sin(turn), y: 150 - y };
};
const vol = (name: string, lower: number[], upper: number[], voxel: number): Volume => ({ name, lower, upper, voxelSize: [voxel, voxel, voxel], step: [voxel / mm, voxel / mm, voxel / mm], visible: true });

describe("a section on screen", () => {
  it("is told from where places show, and gives places back", () => {
    const s = sectionOf(panel(), space, 0.01)!;
    expect(s.u.map(Math.round)).toEqual([2000, 0, 0]);
    expect(s.v.map(Math.round)).toEqual([0, -2000, 0]);
    positionAt(s, 220, 130, space).forEach((v, i) => expect(v).toBeCloseTo([20, 30, 30][i], 9));
  });

  it("holds when it is turned: a press stays in its plane", () => {
    const s = sectionOf(panel(0.6), space, 0.01)!;
    const p = positionAt(s, 260, 190, space);
    const q = panel(0.6)(p);
    expect(q.x).toBeCloseTo(260, 6);
    expect(q.y).toBeCloseTo(190, 6);
    // No step along the section's normal.
    expect((p[0] - 10) * -Math.sin(0.6) + (p[2] - 30) * Math.cos(0.6)).toBeCloseTo(0, 6);
  });

  it("is not told from a view that is no section", () => {
    expect(sectionOf((p) => ({ x: p[0], y: 3 * p[1] }), space, 0.01)).toBeUndefined();
    expect(sectionOf(() => undefined, space, 0.01)).toBeUndefined();
  });

  it("places boxes, and says which it cuts", () => {
    const s = sectionOf(panel(), space, 0.01)!;
    const on = boxOn(s, vol("a", [0, 0, 0], [100, 100, 100], mm), space)!;
    expect([on.x0, on.x1, on.y0, on.y1].map(Math.round)).toEqual([180, 380, -10, 190]);
    expect(on.cut).toBe(true);
    expect(boxOn(s, vol("under", [0, 0, 40], [5, 5, 50], mm), space)!.cut).toBe(false);
    expect(boxOn(s, vol("flat", [0, 0, -Infinity], [5, 5, Infinity], mm), space)).toBeUndefined();
    expect(zoomedIn(on, 200, 200)).toBe(false);
    expect(zoomedIn(on, 140, 200)).toBe(true);
  });
});

describe("the map's picture", () => {
  // Input axes z, y, x; mirrored along x, and moved.
  const placed: Placed = {
    rank: 3,
    input: { names: ["z", "y", "x"], scales: [2 * mm, 2 * mm, 2 * mm], units: ["m", "m", "m"], bounds: { lower: [0, 0, 0], upper: [20, 20, 20] } },
    output: { names: ["x", "y", "z"], scales: [mm, mm, mm], units: ["m", "m", "m"] },
    // Column-major, homogeneous: z → z, y → y, x → −x; moved to (30, 0, 10).
    matrix: [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 30, 0, 10, 1],
  };
  const names = ["x", "y", "z"];

  it("finds the voxel at a place, mirrored and moved as the layer is", () => {
    const voxel = voxelAt(placed, [10, 10, 10], names, space)!;
    // The layer is 40 mm across from x = 30 down to −10; a voxel of the copy is 4 mm.
    voxel([30, 0, 10]).forEach((v) => expect(v).toBeCloseTo(-0.5, 9));
    voxel([10, 20, 30]).forEach((v) => expect(v).toBeCloseTo(4.5, 9));
    expect(voxelAt({ ...placed, input: { ...placed.input, names: ["c", "y", "x"] } }, [10, 10, 10], names, space)).toBeUndefined();
    expect(voxelAt({ ...placed, matrix: new Array(16).fill(0) }, [10, 10, 10], names, space)).toBeUndefined();
  });

  it("draws the slice, between voxels, and nothing outside", () => {
    // Values that rise evenly along each axis are drawn exactly.
    const [nx, ny, nz] = [5, 4, 3];
    const data = new Uint8Array(nx * ny * nz);
    for (let k = 0; k < nz; ++k) for (let j = 0; j < ny; ++j) for (let i = 0; i < nx; ++i) data[i + nx * (j + ny * k)] = 10 * i + 20 * j + 40 * k;
    const out = slicePicture({ data, size: [nx, ny, nz] }, (x, y) => [x - 1, (y - 0.5) / 2, 1.5], 7, 5);
    for (let y = 0; y < 5; ++y) {
      for (let x = 0; x < 7; ++x) {
        const i = x - 0.5;
        const o = 4 * (y * 7 + x);
        const inside = i <= nx - 0.5;
        expect(out[o + 3]).toBe(inside ? 255 : 0);
        if (inside) expect(Math.abs(out[o] - (10 * Math.min(4, Math.max(0, i)) + 20 * Math.min(3, y / 2) + 60))).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it("reads the largest small level, whatever their order, and not a large image without one", () => {
    const cube = (n: number) => ({ size: [n, n, n] });
    expect(levelForMap([cube(8000), cube(200), cube(100), cube(50)])).toBe(2);
    expect(levelForMap([cube(50), cube(100), cube(200)])).toBe(1);
    expect(levelForMap([cube(8000), cube(300)])).toBe(1);
    expect(levelForMap([cube(8000)])).toBeUndefined();
    expect(levelForMap([])).toBeUndefined();
  });
});

describe("the zoom scale", () => {
  const organ = vol("organ", [0, 0, 0], [100, 100, 100], 20e-6);
  const zoom = vol("zoom", [0, 0, 20], [30, 30, 40], 2e-6);
  const scale = scaleOf([organ, zoom], space, 400)!;
  const { stops } = scale;

  it("goes from the whole to the finest voxel, each layer marked", () => {
    expect(stops.map((s) => s.layer)).toEqual(["organ", "zoom", undefined]);
    expect(stops[0].pixel).toBeCloseTo((0.1 * 1.1) / 400, 12);
    expect(stops[2].pixel).toBeCloseTo(2e-6, 12);
    expect(placeOnScale(scale, stops[0].pixel)).toBe(0);
    expect(placeOnScale(scale, 0.5e-6)).toBeCloseTo(1, 9);
    expect(placeOnScale(scale, 1)).toBe(0);
  });

  it("gives the zoom at a place on it back", () => {
    for (const s of stops) expect(zoomAt(scale, placeOnScale(scale, s.pixel))).toBeCloseTo(s.pixel, 12);
  });

  it("starts at the whole for an image with fewer voxels than the view has pixels", () => {
    const small = scaleOf([vol("small", [0, 0, 0], [180, 218, 180], 1e-3)], space, 400)!;
    expect(small.stops.map((s) => s.layer)).toEqual(["small"]);
    expect(zoomAt(small, 0)).toBeCloseTo((0.218 * 1.1) / 400, 9);
    expect(small.to).toBeLessThan(small.from);
    expect(scaleOf([], space, 400)).toBeUndefined();
  });
});
