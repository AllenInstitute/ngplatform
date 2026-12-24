/**
 * What changes besides the camera in a movie made in this browser: each layer's cuts, crop and density, the exposure
 * and the light, along the same curves as the camera (movie_motion.ts).
 */
import type { ViewSpec } from "./client.js";
import type { MovieMoment } from "./movie_camera.js";
import { type Clip, Crops, Cuts, Track, type Vec } from "./movie_motion.js";

/** How a keyframe has a layer: its cuts, named, the box its crops keep (fractions of it; null: all of it) and its density when set. */
export interface KeyframeLayer {
  clips: Clip[];
  clip_ids: string[];
  crop: [number[], number[]] | null;
  density?: number;
}

export interface SceneKey {
  time: number;
  view: Pick<ViewSpec, "overrides" | "light" | "environment">;
  layers?: Record<string, KeyframeLayer>;
}

/** The scene in one frame; what is left out stays as it is now. */
export interface SceneMoment {
  layers: Map<string, { clips: Clip[]; crop: [number[], number[]] | null; density?: number }>;
  exposure?: number;
  light?: NonNullable<ViewSpec["light"]>;
  envScale?: number;
}

/**
 * The scene at any moment of these keyframes (in order), its cuts waiting outside each layer's `corners` (in the view's
 * units) where a keyframe has none. Undefined when a keyframe did not keep its layers (made by an earlier version).
 */
export function sceneAlong(keys: readonly SceneKey[], corners: (layer: string) => Vec[] | undefined): ((m: MovieMoment) => SceneMoment) | undefined {
  if (keys.length < 2 || keys.some((k) => k.layers === undefined)) return undefined;
  const t = keys.map((k) => k.time);
  const names = [...new Set(keys.flatMap((k) => Object.keys(k.layers!)))];
  const layers = names.flatMap((name) => {
    const at = corners(name);
    if (at === undefined) return [];
    // A layer a keyframe did not draw: as the nearest that did has it.
    const own = keys.map((k, i) => k.layers![name] ?? keys.map((q, j) => ({ q: q.layers![name], d: Math.abs(i - j) })).filter((x) => x.q !== undefined).sort((a, b) => a.d - b.d)[0].q);
    return [{
      name,
      cuts: new Cuts(t, own.map((l) => l.clips), own.map((l) => l.clip_ids), at),
      crop: new Crops(t, own.map((l) => (l.crop ? [{ id: "crop", lo: l.crop[0], hi: l.crop[1], keep: true }] : []))),
      density: new Track(t, own.map((l) => (l.density === undefined ? undefined : [l.density]))),
    }];
  });
  const number = (get: (v: SceneKey["view"]) => unknown) => new Track(t, keys.map(({ view }) => {
    const x = get(view);
    return typeof x === "number" ? [x] : undefined;
  }));
  const exposure = number((v) => v.overrides?.exposure), envScale = number((v) => v.environment?.scale);
  // A light that turns with the camera in one keyframe and not in another has no way between: as it is now.
  const lights = keys.map((k) => k.view.light), turns = lights[0]?.camera_space;
  const light = lights.every((l) => l !== undefined && l.camera_space === turns)
    ? { direction: new Track(t, lights.map((l) => [...l!.direction]), true), rgb: lights.every((l) => l!.rgb) ? new Track(t, lights.map((l) => [...l!.rgb!])) : undefined }
    : undefined;
  return ({ stretch: k, u }) => {
    const direction = light?.direction.at(k, u);
    const long = direction ? Math.hypot(...direction) : 0;
    const rgb = light?.rgb?.at(k, u);
    return {
      layers: new Map(layers.map((l) => {
        const box = l.crop.at(k, u)[0];
        return [l.name, { clips: l.cuts.at(k, u), crop: box ? [box.lo, box.hi] : null, density: l.density.at(k, u)?.[0] }];
      })),
      exposure: exposure.at(k, u)?.[0],
      envScale: envScale.at(k, u)?.[0],
      ...(direction && long > 0 ? { light: { ...lights[k]!, direction: direction.map((x) => x / long) as [number, number, number], ...(rgb ? { rgb: rgb as [number, number, number] } : {}) } } : {}),
    };
  };
}
