import { describe, expect, it } from "vitest";
import { momentsFor } from "../movie_camera.js";
import { type KeyframeLayer, type SceneKey, sceneAlong } from "../movie_scene.js";

const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? 100 : 0, i & 2 ? 100 : 0, i & 4 ? 100 : 0]);
const layer = (x: number | undefined, more: Partial<KeyframeLayer> = {}): KeyframeLayer => ({ clips: x === undefined ? [] : [[1, 0, 0, -x]], clip_ids: x === undefined ? [] : ["all/x"], crop: null, ...more });
const key = (time: number, layers: SceneKey["layers"], exposure = 1, direction: [number, number, number] = [0, 0, 1]): SceneKey =>
  ({ time, layers, view: { overrides: { exposure }, light: { direction, rgb: [1, 1, 1], camera_space: true }, environment: { scale: exposure } } });
const frames = (keys: SceneKey[]) => momentsFor(keys.map((k) => k.time), 10, "smooth").map(sceneAlong(keys, () => corners)!);

describe("the scene of a movie made here", () => {
  it("moves each layer's cut through the specimen, in from outside where a keyframe has none", () => {
    const at = frames([key(0, { a: layer(undefined), b: layer(20) }), key(1, { a: layer(50), b: layer(40) }), key(2, { a: layer(80), b: layer(90) })]);
    const x = (name: string) => at.map((m) => m.layers.get(name)!.clips).map((c) => (c.length ? -c[0][3] : undefined));
    expect(x("a")[0]).toBeUndefined();
    const a = x("a").slice(1) as number[], b = x("b") as number[];
    expect(b[0]).toBeCloseTo(20, 9);
    expect(a[9]).toBeCloseTo(50, 9);
    for (const list of [a, b]) {
      const steps = list.slice(1).map((v, i) => v - list[i]);
      expect(Math.min(...steps)).toBeGreaterThan(0);
      // No jump, and no stop at the middle keyframe.
      expect(Math.max(...steps)).toBeLessThan(10);
      expect(steps[list.length === 21 ? 10 : 9]).toBeGreaterThan(2);
    }
  });

  it("moves the crop, the density, the exposure and the light", () => {
    const at = frames([key(0, { a: layer(undefined, { density: 10 }) }, 1), key(1, { a: layer(undefined, { density: 30, crop: [[0.5, 0, 0], [1, 1, 1]] }) }, 3, [1, 0, 0])]);
    expect(at[0].layers.get("a")!.crop).toBeNull();
    expect(at[5].layers.get("a")!.crop![0][0]).toBeCloseTo(0.25, 9);
    expect(at[5].layers.get("a")!.density).toBeCloseTo(20, 9);
    expect(at[5].exposure).toBeCloseTo(2, 9);
    expect(at[5].envScale).toBeCloseTo(2, 9);
    expect(at[5].light!.direction[0]).toBeCloseTo(Math.SQRT1_2, 9);
    expect(Math.hypot(...at[5].light!.direction)).toBeCloseTo(1, 9);
  });

  it("keeps the scene as it is for keyframes of an earlier version", () => {
    expect(sceneAlong([key(0, { a: layer(1) }), key(1, undefined)], () => corners)).toBeUndefined();
  });
});
