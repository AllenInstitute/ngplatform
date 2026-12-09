import { describe, expect, it } from "vitest";
import { isBlend, makePlan, PLAN_FORMAT, readPlan, shows } from "../movie_plan.js";
import type { Keyframe } from "../plugin.js";

const view = (extra: Record<string, unknown> = {}) => ({ inv_view_projection: [1], width: 64, height: 48, ...extra }) as unknown as Keyframe["view"];
const keys: Keyframe[] = [
  { time: 0, view: view({ labels: { show: true }, objects: { show: false } }), camera: { position: [1, 2, 3], orientation: [0, 0, 0, 1], scale: 2 } },
  { time: 2, view: view({ labels: { show: false } }) },
];
const movie = { fps: 25, width: 1280, height: 720, samples: 64, easing: "smooth" as const, blend: "midpoint" as const, name: "heart" };

describe("movie plans", () => {
  it("are read back as they were saved, keyframes' cameras with them", () => {
    const plan = makePlan({ volume: { url: "gs://b/heart.ome.zarr", budget: 4e8 } }, movie, keys);
    expect(plan.format).toBe(PLAN_FORMAT);
    const back = readPlan(JSON.stringify(plan));
    expect(back.movie).toEqual(movie);
    expect(back.keyframes).toEqual(keys);
    expect(back.scene.volume.url).toBe("gs://b/heart.ome.zarr");
  });

  it("say what is wrong with a file that is not one, and fill in settings left out", () => {
    expect(() => readPlan("{")).toThrow("not JSON");
    expect(() => readPlan(JSON.stringify({ format: "x" }))).toThrow("not a movie plan");
    expect(() => readPlan(JSON.stringify({ format: PLAN_FORMAT, version: 99 }))).toThrow("newer");
    expect(() => readPlan(JSON.stringify({ format: PLAN_FORMAT, version: 1, scene: {} }))).toThrow("no scene");
    expect(() => readPlan(JSON.stringify({ format: PLAN_FORMAT, version: 1, scene: { volume: { url: "u" } }, keyframes: [] }))).toThrow("no keyframes");
    const bare = readPlan(JSON.stringify({ format: PLAN_FORMAT, version: 1, scene: { volume: { url: "u" } }, keyframes: keys, movie: { blend: "wipe", fps: 12 } }));
    expect(bare.movie).toMatchObject({ fps: 12, blend: "smooth", easing: "smooth", width: 1280 });
  });

  it("know which keyframes show labels and objects", () => {
    expect(keys.map((k) => shows(k, "labels"))).toEqual([true, false]);
    expect(keys.map((k) => shows(k, "objects"))).toEqual([false, false]);
    expect(isBlend("cut") && !isBlend("fade")).toBe(true);
  });
});
