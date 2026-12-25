/** Probability maps kept with segments: they move with the labels, set the border, and are saved beside them. */
import type { LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { physical } from "../../annotations/geometry.js";
import type { Voxels } from "../../annotations/voxels.js";
import { movedWith, ProbabilityMaps, savedMaps } from "../maps.js";
import type { Session } from "../session.js";

/** A layer's transform: metres (Neuroglancer's own), each output axis' voxel, and where it begins in voxels. */
const transform = (names: string[], scales: number[], at = [0, 0, 0]): LayerTransform => {
  const matrix = Float64Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...at, 1);
  const space = { names, scales, units: ["m", "m", "m"] };
  return { rank: 3, input: space, output: space, matrix, defaultMatrix: matrix.slice() };
};
/** Where a transform puts a point given in mm along x, y, z of its layer. */
const put = (t: LayerTransform, m: Float64Array, xyz: number[]) => {
  const p = physical(t, m)!;
  const at = ["x", "y", "z"].map((a) => t.output.names.indexOf(a));
  const own = [0, 0, 0];
  at.forEach((k, i) => (own[k] = xyz[i]));
  const to = [0, 1, 2].map((r) => p[4 * r] * own[0] + p[4 * r + 1] * own[1] + p[4 * r + 2] * own[2] + p[4 * r + 3]);
  return at.map((k) => +to[k].toFixed(6));
};

describe("a segment's probability map", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is moved as its labels are, whatever each one's axes and voxels", () => {
    const labels = transform(["z", "y", "x"], [2e-3, 1e-3, 5e-4]);
    // 3 mm along x (six voxels), and a quarter turn from x to y.
    const now: LayerTransform = { ...labels, matrix: Float64Array.of(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 6, 1) };
    const map = transform(["x", "y", "z"], [1e-3, 1e-3, 1e-3], [10, 0, 0]);
    const to = movedWith(labels, now, map)!;
    for (const point of [[0, 0, 0], [4, 5, 6]]) {
      // A point of the map lies on what it lay on.
      const was = put(map, map.matrix, point);
      expect(put(map, to, point)).toEqual(put(now, now.matrix, was));
    }
  });

  const scene = () => {
    let state: unknown = { maps: { "7": { "3": "chance" } } };
    const at: Record<string, LayerTransform> = { labels: transform(["x", "y", "z"], [1e-3, 1e-3, 1e-3]), chance: transform(["x", "y", "z"], [1e-3, 1e-3, 1e-3]) };
    const heard: (() => void)[] = [];
    const moved = vi.fn((layer: string, matrix: Float64Array, _options?: { quiet?: boolean }) => void (at[layer] = { ...at[layer], matrix }));
    const ctx = {
      state: { get: () => state, set: (s: unknown) => (state = s) },
      viewer: { layers: () => Object.keys(at).map((name) => ({ name, type: "image" })), layerTransform: (l: string) => at[l], setLayerTransform: moved, onStateChanged: (f: () => void) => (heard.push(f), () => {}), onLayersChanged: () => () => {}, getState: () => ({}) },
    } as unknown as PlatformContext;
    const session = { id: "7", layer: "labels" } as unknown as Session;
    const maps = new ProbabilityMaps(ctx, {} as Voxels, () => [session]);
    maps.follow();
    const move = (layer: string, x: number) => (at[layer] = transform(["x", "y", "z"], [1e-3, 1e-3, 1e-3], [x, 0, 0]));
    return { at, maps, session, move, moved, tell: () => (heard.forEach((f) => f()), vi.runAllTimers()), state: () => state };
  };

  it("follows its labels, once; and stays where it is when it was moved in the same step, as an undo does", () => {
    const s = scene();
    s.move("labels", 5);
    s.tell();
    s.tell();
    // As part of the step that moved the labels.
    expect(s.moved.mock.calls[0][2]).toEqual({ quiet: true });
    expect(s.moved).toHaveBeenCalledTimes(1);
    expect(s.at.chance.matrix[12]).toBeCloseTo(5);
    s.move("labels", 0);
    s.move("chance", 0);
    s.tell();
    expect(s.moved).toHaveBeenCalledTimes(1);
    // Moved by itself, it is let be.
    s.move("chance", 2);
    s.tell();
    expect(s.moved).toHaveBeenCalledTimes(1);
  });

  it("is kept by segment, and let go", () => {
    const { maps, session, state } = scene();
    expect(maps.of(session, 3)).toEqual({ layer: "chance", gone: false });
    maps.set(session, 4, "away");
    expect(maps.of(session, 4)).toEqual({ layer: "away", gone: true });
    expect(maps.saving(session, [10, 10, 10])).toEqual({ maps: [{ value: 3, name: "chance", path: "maps/3" }], left: ["away"] });
    expect(maps.saving(session, [1000, 1000, 1000])).toEqual({ maps: [], left: ["chance", "away"] });
    maps.set(session, 3, undefined);
    maps.set(session, 4, undefined);
    expect(state()).toEqual({ maps: {} });
  });

  it("is taken from a store only from the folder it is saved in", () => {
    expect(savedMaps([{ value: 3, name: "a", path: "maps/3" }, { value: 3, name: "a", path: "../../elsewhere" }, { value: 0, name: "a", path: "maps/0" }, null])).toEqual([{ value: 3, name: "a", path: "maps/3" }]);
    expect(savedMaps(undefined)).toEqual([]);
  });
});
