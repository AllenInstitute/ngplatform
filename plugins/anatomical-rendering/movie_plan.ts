/**
 * Movie plans: a movie's keyframes and settings with the scene the render computer opens for them, in one JSON file,
 * so another computer can render it (`python -m ngplatform_render.movie render plan.json`; runner/README.md). The
 * same form as runner/ngplatform_render/movie.py reads (PLAN_FORMAT).
 */
import type { Keyframe } from "./plugin.js";

export const PLAN_FORMAT = "ngplatform-movie";
export const PLAN_VERSION = 1;

/**
 * How layers switched on or off between keyframes (the image, the labels and their regions, the objects), and their
 * settings, change on the way to the next keyframe, with what the panel calls each.
 */
export const BLENDS = [
  ["smooth", "fade, eased"],
  ["linear", "fade, even"],
  ["midpoint", "switch halfway"],
  ["cut", "switch at the next keyframe"],
] as const;
export type Blend = (typeof BLENDS)[number][0];

export function isBlend(v: unknown): v is Blend {
  return BLENDS.some(([b]) => b === v);
}

/** The scene, as the render computer opens a session (POST /sessions). */
export interface PlanScene {
  volume: Record<string, unknown> & { url: string };
  labels?: Record<string, unknown> & { url: string };
  objects?: Record<string, unknown>;
}

/** The movie's settings, as the render computer takes a movie (POST …/movies). */
export interface PlanMovie {
  fps: number;
  width: number;
  height: number;
  samples: number;
  easing: "smooth" | "linear";
  blend: Blend;
  name: string;
}

export interface MoviePlan {
  format: typeof PLAN_FORMAT;
  version: number;
  scene: PlanScene;
  movie: PlanMovie;
  keyframes: Keyframe[];
}

/** A plan of these keyframes: their views (what is rendered), and their cameras (so Go to works when it is loaded again). */
export function makePlan(scene: PlanScene, movie: PlanMovie, keyframes: readonly Keyframe[]): MoviePlan {
  return { format: PLAN_FORMAT, version: PLAN_VERSION, scene, movie, keyframes: keyframes.map((k) => ({ time: k.time, view: k.view, ...(k.camera ? { camera: k.camera } : {}) })) };
}

/** Whether a keyframe's view shows the labels, or the objects (as the render computer reads a view). */
export function shows(k: Keyframe, layer: "labels" | "objects"): boolean {
  const part = (k.view as unknown as Record<string, { show?: boolean } | undefined>)[layer];
  return part !== undefined && part.show !== false;
}

/** A plan read from a file's text: an error saying what is wrong when it is not one. */
export function readPlan(text: string): MoviePlan {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("not JSON");
  }
  const p = data as Partial<MoviePlan> | null;
  if (p === null || typeof p !== "object" || p.format !== PLAN_FORMAT) throw new Error("not a movie plan");
  if (typeof p.version !== "number" || p.version > PLAN_VERSION) throw new Error(`a movie plan of version ${String(p.version)}, newer than this page reads`);
  if (typeof p.scene?.volume?.url !== "string") throw new Error("it has no scene (scene.volume.url)");
  const keyframes = Array.isArray(p.keyframes) ? p.keyframes.filter((k) => k && typeof k.time === "number" && k.view && typeof k.view === "object") : [];
  if (keyframes.length === 0) throw new Error("it has no keyframes");
  const m = (p.movie ?? {}) as Partial<PlanMovie>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const movie: PlanMovie = {
    fps: num(m.fps, 25),
    width: num(m.width, 1280),
    height: num(m.height, 720),
    samples: num(m.samples, 128),
    easing: m.easing === "linear" ? "linear" : "smooth",
    blend: isBlend(m.blend) ? m.blend : "smooth",
    name: typeof m.name === "string" && m.name ? m.name : "anatomical-rendering",
  };
  return { format: PLAN_FORMAT, version: p.version, scene: p.scene as PlanScene, movie, keyframes };
}
