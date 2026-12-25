/**
 * Anatomical rendering: an OME-Zarr image path-traced on a GPU, shown in
 * Neuroglancer's 3-D view.  The rendering runs in the render service
 * (`runner/ngplatform_render`), on this computer or on one reached over
 * SSH, through a runner; this module keeps a session open there for the
 * chosen image, sends the view whenever the camera or the look changes
 * (at half size while the camera moves), and draws the frames it sends
 * back as they refine (./draw.ts).
 */
import type { Disposer, Frame3d, JobControl, LayerInfo, PlatformContext, PluginModule, SharedBox, ViewShape, ViewShapeHandle } from "@ngplatform/sdk";
import { button, card, checkbox, downloadBlob, el, emptyState, field, fold, iconButton, info, numberInput, region, runsOn, safeFileName, select, type Settable, type Slider, slider, statusLine, toggle } from "@ngplatform/sdk/dom";
import { type ColourByLook, colormapSamples, layerColourLook, lookAttributes } from "@ngplatform/sdk/colour_by";
import { mmText } from "@ngplatform/sdk/format";
import { boxBetween, boxPicker, uprightOf } from "@ngplatform/sdk/boxes";
import { type Distance, hostLink, type Link, type MovieInfo, type ObjectsSpec, type PresetInfo, refusal, RenderService, ServiceError, type ServiceInfo, serviceText, type SessionInfo, type ViewSpec, type VolumeMeta } from "./client.js";
import { invert4, PictureDrawer } from "./draw.js";
import { dropJob, finished, type JobKind, type JobRecord, jobProgress, jobText, putJob, readJobs } from "./jobs.js";
import { clampInt, evenSide, LIMITS, movieSettings, retryDelay, stillProblem, windowStep } from "./limits.js";
import { parsePly, parseSplat, showSplats, type SplatCamera } from "./splatview.js";
import { cropToDisplay, cutOffset, cutShape, displayToCrop, levelAxes, planeFromShape, planeShape } from "./handles.js";
import { ColourmapEditor, type DataStop, histogramHandles, shifted, type Tuning, type WarpPoint, warpInverse } from "./editor.js";
import { ENV, LIVE_VOXELS, type LiveLook, LiveVolume, type LivePreset, MAX_CLIPS, MAX_VOLUMES } from "./live.js";
import { identity, placementMm } from "../luxar/view_math.js";
import { stepOf } from "@ngplatform/sdk/units";
import { cameraAxes, type Level8, type LevelPreset, levelHistogram, levelTable, invert, levelResolved, LocalRenderer, mul, PRESETS as LOCAL_PRESETS, rowMajor } from "./local/local.js";
import { RENDER_PANEL } from "./manifest.js";
import { type LevelRow, type ResolutionUse, resolutionShares, resolutionUse } from "./resolution.js";
import { MAX_POOL_LAYERS, multiscale, POOL_LAYER_BYTES, poolLayersFor } from "./adaptive_bricks.js";
import { finerLevels } from "./adaptive.js";
import { CompositeStore } from "./composite.js";
import { originalSource } from "../volume-view/masked.js";
import { servePageStore } from "@ngplatform/sdk/page_store";
import { type MapCost, mapNifti, regionToRas, SHELL, surfaceMap, voxelLevels } from "./surface_map.js";
import { allocateLevels, COARSEST, GEOMETRY_BUDGET, type GeometryRead, groupColours, readGeometry } from "./points.js";
import { layerGeometry } from "./geometry/from_read.js";
import { lodChunks } from "./geometry/lod.js";
import { framesFor, momentsFor, type MovieView, rotationFrames } from "./movie_camera.js";
import { type KeyframeLayer, type SceneMoment, sceneAlong } from "./movie_scene.js";
import { BLENDS, type Blend, isBlend, makePlan, type PlanScene, readPlan, shows } from "./movie_plan.js";
import { canEncodeMp4, encodeMp4 } from "@ngplatform/sdk/video";
import type { BuiltChunk } from "../luxar/chunk_build.js";
import { type Block, buildBlockAsync, packSurfaces } from "./geometry/surfaces.js";
import { DEFAULT_SURFACE, GEO_LAYERS, GEO_MAX, geoBytes, type SurfaceMaterial } from "./geometry/live_geometry.js";
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import { tellFound } from "@ngplatform/sdk/pieces";
import { type ImageUse, makeRecord, pngWithRecord, type ResultRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { meshSourceOf } from "@ngplatform/sdk/sources";
import { meshStoreUrl, parseMeshStoreUrl } from "../luxar/mesh_layers.js";
import { frameBox, type QuickSpec, tissueBox } from "./quick/picture.js";
import { QuickPictures, type SmallCopy, SmallCopies, type Wanted } from "./quick/pictures.js";
import { lookBar, type LookGroup, lookGroups } from "./looks.js";
import { bars, type Tile, tiles } from "./tiles.js";
import { lightBall } from "./light_ball.js";
import { duration, QUALITIES, qualityOf, SIZES, sizeOf, stillSamples, timeLeft } from "./shot.js";
import { axesCheck, type CameraPlane, clipPlanes, type Cut, displayFromPhysical, LIGHTING, lightDirection, omeZarrSource, sceneDirection, sceneAngles, renderSource, planeClip, planeFromView, safeHref, unitMm, viewForward, viewKey } from "./view.js";

/** Where Neuroglancer's 3-D camera was when a keyframe was added: to go back to it. */
export interface KeyframeCamera {
  position: number[];
  orientation: number[];
  scale: number;
}

export interface Keyframe {
  time: number;
  view: ViewSpec;
  camera?: KeyframeCamera;
  /** How each layer was cut and cropped, for a movie made in this browser (`view` has the first image's alone). */
  layers?: Record<string, KeyframeLayer>;
}

/**
 * The keyframes with the one at `i` moved one place earlier (`by` -1) or
 * later (1): the two swap places and keep the times of the places, so the
 * movie passes them in the new order.
 */
export function moveKeyframe(list: readonly Keyframe[], i: number, by: -1 | 1): Keyframe[] {
  const j = i + by;
  if (i < 0 || j < 0 || i >= list.length || j >= list.length) return list.slice();
  const out = list.slice();
  [out[i], out[j]] = [{ ...list[j], time: list[i].time }, { ...list[i], time: list[j].time }];
  return out;
}

export interface Crop {
  name: string;
  on: boolean;
  /** True keeps the inside; false cuts it out. */
  keep: boolean;
  /** A layer's own box: fractions of its volume along its axes. A box for all layers: millimetres (`mm`), else (from before) fractions of the first image rendered. */
  lo: [number, number, number];
  hi: [number, number, number];
  mm?: boolean;
}

/** Crops and cuts: a layer's own, or those for all layers rendered. */
export interface CropSet {
  cuts: Cut[];
  planes: CameraPlane[];
  boxes: Crop[];
}

/** An image layer's own look: whether it is rendered, its preset and density (else the defaults below), and its own crops and cuts. */
export interface LayerLook {
  on?: boolean;
  preset?: string;
  density?: number;
  /** Points' and lines' size in this browser: times their natural radius. */
  size?: number;
  /** A geometry layer's surfaces' material in this browser (else DEFAULT_SURFACE's). */
  surface?: Partial<SurfaceMaterial>;
  /** A geometry layer's cuts in this browser: closed with a face in each object's colour (default), or left open. */
  capCuts?: boolean;
  cuts?: Cut[];
  planes?: CameraPlane[];
  boxes?: Crop[];
}

/** Whose crops: a layer's own (its name), or all layers' (null). */
export type CropScope = string | null;

/** A crop's or cut's shape in the views: `box2`, a layer's own; `boxall2`, all layers'. */
function shapeId(kind: "box" | "plane", scope: CropScope, i: number): string {
  return `${kind}${scope === null ? "all" : ""}${i}`;
}

/** The crops and cuts of a scope, to read. */
export function cropsOf(s: Pick<Saved, "cuts" | "planes" | "boxes" | "looks">, scope: CropScope): CropSet {
  if (scope === null) return s;
  const look = s.looks[scope];
  return { cuts: look?.cuts ?? DEFAULT_CUTS, planes: look?.planes ?? [], boxes: look?.boxes ?? [] };
}

/**
 * Edits the crops and cuts of a scope, as new objects: the state saved before (an undo step) keeps its own.
 */
export function editCrops(s: Saved, scope: CropScope, edit: (c: CropSet) => void): void {
  const from = cropsOf(s, scope);
  const c: CropSet = {
    cuts: from.cuts.map((q) => ({ ...q })),
    planes: from.planes.map((q) => ({ ...q, point: [...q.point] as CameraPlane["point"], normal: [...q.normal] as CameraPlane["normal"] })),
    boxes: from.boxes.map((q) => ({ ...q, lo: [...q.lo] as Crop["lo"], hi: [...q.hi] as Crop["hi"] })),
  };
  edit(c);
  if (scope === null) [s.cuts, s.planes, s.boxes] = [c.cuts, c.planes, c.boxes];
  else s.looks = { ...s.looks, [scope]: { ...s.looks[scope], ...c } };
}

/** A box's corners through a placed level (voxels → millimetres, row-major, and its size): fractions to millimetres, as the box about them. */
export function fractionsToMm(b: { lo: readonly number[]; hi: readonly number[] }, at: { m: readonly number[]; size: readonly number[] }): { lo: [number, number, number]; hi: [number, number, number] } {
  return boxThrough(b, (f) => f.map((x, a) => x * at.size[a] - 0.5), at.m, (v) => v);
}

/** Millimetres to fractions of a placed level, as the box about the corners. */
export function mmToFractions(b: { lo: readonly number[]; hi: readonly number[] }, at: { m: readonly number[]; size: readonly number[] }): { lo: [number, number, number]; hi: [number, number, number] } {
  return boxThrough(b, (v) => v, invert(at.m as number[]), (v) => v.map((x, a) => (x + 0.5) / at.size[a]));
}

function boxThrough(b: { lo: readonly number[]; hi: readonly number[] }, pre: (p: number[]) => number[], m: readonly number[], post: (p: number[]) => number[]) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; ++c) {
    const p = pre([0, 1, 2].map((a) => ((c >> a) & 1 ? b.hi[a] : b.lo[a])));
    const q = post([0, 1, 2].map((r) => m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]));
    for (let a = 0; a < 3; ++a) [lo[a], hi[a]] = [Math.min(lo[a], q[a]), Math.max(hi[a], q[a])];
  }
  return { lo: lo as [number, number, number], hi: hi as [number, number, number] };
}

export interface Saved {
  on: boolean;
  /** Where frames are rendered: the render service on a host (CUDA), or this browser (WebGPU). */
  where: "host" | "browser";
  /** The image whose look the panel shows (Settings for). */
  layer?: string;
  labels?: string;
  /** The preset and density of an image that has none of its own (`looks`). */
  preset: string;
  density?: number;
  /** Each image layer's own look, by layer name: rendered or not, its preset and density, its own crops and cuts. */
  looks: Record<string, LayerLook>;
  exposure: number;
  /** For "window" presets: the data values at the window's ends, per image (its OME-Zarr store); else the host's guess. */
  windows: Record<string, [number, number]>;
  /** The channel and time point rendered (from 0), per image (its OME-Zarr store), for an image with more than one; else the first. */
  volumeAt: Record<string, { channel: number; time: number }>;
  /** The colourmap tuned for an image (its OME-Zarr store): stops edited over its histogram (data values), shift and compression. */
  tunings: Record<string, Tuning>;
  /** Where the key light comes from: in front of the camera, behind the object as the camera sees it (both turning with it), or a direction fixed in the scene. */
  lightFrom: "front" | "back" | "scene";
  /** The key light's direction: around and up from the camera's (front, back), or around z from x and up toward z (scene), in degrees. */
  lightAzimuth: number;
  lightElevation: number;
  /** A light map on the host ("" for the preset's sky colours) and its turn in degrees. */
  lightMap: string;
  lightMapRotation: number;
  /** A lighting style (LIGHTING), or "" for the light map as set; and the light map's and the key light's strength. */
  lightStyle: string;
  envScale: number;
  lightKey: number;
  /** Cuts across the view, each fixed where it was set (`CameraPlane`), for all layers rendered (each layer's own: `looks`). */
  planes: CameraPlane[];
  /** Planes across x, y and z, for all layers rendered. */
  cuts: Cut[];
  regions: boolean;
  labelMix: number;
  keep: number[];
  hidden: number[];
  /** Voxels the GPU holds of the whole volume (one level). */
  budget: number;
  /** Finer detail on a render computer: none, a finer level's region where the view looks (its voxels: detailBudget),
   * or the finer levels streamed in pages within streamGb of GPU memory. */
  detailMode: DetailMode;
  detailBudget: number;
  streamGb: number;
  /** Hide the jar: render only a cylinder about the scan's axis (an organ scanned by HiP-CT in its jar), on the host. */
  jar: boolean;
  maxSamples: number;
  /** Smooth the first frames after the view changes (the host's denoiser). */
  denoise: boolean;
  /** How much of the denoised image the render computer shows at any number of samples, in stills and movies too (0..1). */
  smoothing: number;
  /** The voxels of the image this browser holds and draws as the object (the finest level within them). */
  objectVoxels: number;
  /** The primitives (triangles, spheres, tubes) this browser reads across the geometry layers it traces. */
  geometryBudget: number;
  /** Show the path-traced picture of the view when the camera rests, over the object (else the object alone; the host renders stills, movies and splats). */
  restPicture: boolean;
  /** In this browser, each part of an image drawn at the level its size on screen calls for (plans/adaptive-multiscale.md). */
  multiscale: boolean;
  /** Multiscale's levels chosen from what the camera's rays see (visibility.ts: only the bricks near it), else by size on screen alone. */
  msSurface: boolean;
  /** The most GPU memory Multiscale's bricks may take, in GB (the pool's layers; a view reads READ_PER_GPU_BYTE times it). */
  msGpuGb: number;
  /** Multiscale reads every brick chosen before the light and the path tracer start, then renders once to the end. */
  msComplete: boolean;
  keyframes: Keyframe[];
  /** Crops for all layers rendered: boxes each keeping its inside or cutting it out; what shows is inside any that keeps and in none that cuts out. */
  boxes: Crop[];
  /** Presets loaded from files (as the service takes them). */
  customPresets: Record<string, unknown>[];
  rotation: { axis: "vertical" | "horizontal"; degrees: number; step: number };
  /** `blend`: how layers switched on or off between keyframes change (movie_plan.ts BLENDS; on a render computer). */
  movie: { fps: number; width: number; height: number; samples: number; easing: "smooth" | "linear"; blend: Blend };
  /**
   * Objects (on a render computer): a segmentation layer's chosen segments drawn as their meshes, and the image
   * within them at full resolution where `budget` voxels allow. `surface`: how much the surfaces show (0 clear,
   * 1 opaque); `image`: the image within them is drawn; `mix`: how much the segment's colour tints it.
   */
  objects: { on: boolean; layer: string; surface: number; image: boolean; mix: number; budget: number; inside: "mesh" | "labels" };
  /** Gaussian splats: views path-traced from all round (`cover` degrees about the view's direction; 180: every side), their size (the longer side) and samples, and the fit's steps (0: the views only). */
  splat: { views: number; size: number; samples: number; cover: number; steps: number };
}

/** A Zarr Vectors layer's store (`…|zarr-vectors:`, `zarr-vectors://…`), as the render computer reads it; else undefined. */
export function zarrVectorsStore(source: string | undefined): string | undefined {
  const s = source?.trim() ?? "";
  const m = /^zarr-vectors:\/\/(.+)$/i.exec(s) ?? /^(.+?)\|zarr-vectors:?\s*$/i.exec(s);
  return m ? m[1].replace(/\|.*$/, "") : undefined;
}

/** A volume that names no image: a Zarr Vectors layer's objects alone, the store after it (the render computer's OBJECTS_ONLY). */
export const OBJECTS_ONLY = "objects:";

/** The most segments drawn as objects at once (the render computer takes up to 64). */
const MAX_OBJECTS = 64;

/** What is kept by image (a window, a tuned colourmap) is kept by its store; a masked image's is that of the image under the mask. */
const imageKey = (src: string): string => renderSource(originalSource(src)) ?? src;

/** What "Hide the jar" keeps: a cylinder of this fraction of the scan's half width (a HiP-CT jar's wall is at about 0.95). */
const JAR_FRACTION = 0.9;

type V3 = [number, number, number];

const DEFAULT_CUTS: Cut[] = [
  { axis: "x", keep: -1, offset: 0, on: false },
  { axis: "y", keep: -1, offset: 0, on: false },
  { axis: "z", keep: -1, offset: 0, on: false },
];

/**
 * The camera planes saved; from a state of before, its one cut facing the camera: fixed where it was
 * pinned, and one that turned with the camera set from the next frame's view (a zero normal until then).
 */
function readCuts(v: unknown): Cut[] {
  return Array.isArray(v) && v.length === 3 ? v.map((c, i) => ({ ...DEFAULT_CUTS[i], ...(c as Partial<Cut>) })) : DEFAULT_CUTS.map((c) => ({ ...c }));
}

function readBoxes(v: unknown): Crop[] {
  const tri = (x: unknown): x is [number, number, number] => Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === "number" && Number.isFinite(n));
  return Array.isArray(v)
    ? (v as Partial<Crop>[]).filter((b) => b && tri(b.lo) && tri(b.hi)).map((b, i) => ({ name: String(b.name ?? `Crop ${i + 1}`), on: b.on !== false, keep: b.keep !== false, lo: b.lo!, hi: b.hi!, ...(b.mm === true ? { mm: true } : {}) }))
    : [];
}

/** A lighting style of before as one of now. */
function readLightStyle(v: unknown): string {
  if (v === "hard") return "strong";
  return typeof v === "string" && v in LIGHTING ? v : "";
}

function readPlanes(s: Partial<Saved> & { viewCut?: { on?: boolean; offset?: number; fixed?: number[] | null } }): CameraPlane[] {
  const vec = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x));
  if (Array.isArray(s.planes)) {
    return s.planes
      .filter((p) => p && vec(p.normal) && vec(p.point))
      .map((p, i) => ({ name: String(p.name ?? `Plane ${i + 1}`), on: p.on !== false, normal: p.normal, point: p.point, offset: Number.isFinite(p.offset) ? p.offset : 0 }));
  }
  const v = s.viewCut;
  if (!v?.on) return [];
  const f = v.fixed;
  if (Array.isArray(f) && f.length === 4) return [{ name: "Plane 1", on: true, normal: [f[0], f[1], f[2]], point: [-f[3] * f[0], -f[3] * f[1], -f[3] * f[2]], offset: 0 }];
  return [{ name: "Plane 1", on: true, normal: [0, 0, 0], point: [0, 0, 0], offset: typeof v.offset === "number" ? v.offset : 0 }];
}

export function readSaved(raw: unknown): Saved {
  const s = (raw ?? {}) as Partial<Saved>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const cuts = readCuts(s.cuts);
  return {
    on: s.on === true,
    // This browser (WebGPU, and the object drawn on this computer's GPU) unless a render computer was chosen in Remote.
    where: s.where === "host" ? "host" : "browser",
    layer: typeof s.layer === "string" ? s.layer : undefined,
    labels: typeof s.labels === "string" ? s.labels : undefined,
    preset: typeof s.preset === "string" ? s.preset : "",
    density: typeof s.density === "number" ? s.density : undefined,
    looks: Object.fromEntries(
      Object.entries(s.looks && typeof s.looks === "object" ? s.looks : {})
        .filter((e): e is [string, LayerLook] => !!e[1] && typeof e[1] === "object")
        .map(([k, v]) => [k, {
          ...(typeof v.on === "boolean" ? { on: v.on } : {}),
          ...(typeof v.preset === "string" && v.preset ? { preset: v.preset } : {}),
          ...(typeof v.density === "number" && Number.isFinite(v.density) ? { density: v.density } : {}),
          ...(typeof v.size === "number" && Number.isFinite(v.size) && v.size > 0 ? { size: v.size } : {}),
          ...(v.surface && typeof v.surface === "object" ? { surface: readSurface(v.surface) } : {}),
          ...(typeof v.capCuts === "boolean" ? { capCuts: v.capCuts } : {}),
          ...(Array.isArray(v.cuts) ? { cuts: readCuts(v.cuts) } : {}),
          ...(Array.isArray(v.planes) ? { planes: readPlanes({ planes: v.planes }) } : {}),
          ...(Array.isArray(v.boxes) ? { boxes: readBoxes(v.boxes) } : {}),
        }]),
    ),
    exposure: num(s.exposure, 1),
    windows: Object.fromEntries(
      Object.entries(s.windows && typeof s.windows === "object" ? s.windows : {}).filter(
        (e): e is [string, [number, number]] => Array.isArray(e[1]) && e[1].length === 2 && e[1].every((x) => typeof x === "number" && Number.isFinite(x)) && e[1][1] > e[1][0],
      ),
    ),
    volumeAt: Object.fromEntries(
      Object.entries(s.volumeAt && typeof s.volumeAt === "object" ? s.volumeAt : {})
        .filter((e): e is [string, { channel: number; time: number }] => !!e[1] && typeof e[1] === "object")
        .map(([k, v]) => [k, { channel: Math.max(0, Math.round(num(v.channel, 0))), time: Math.max(0, Math.round(num(v.time, 0))) }]),
    ),
    tunings: Object.fromEntries(
      Object.entries(s.tunings && typeof s.tunings === "object" ? s.tunings : {})
        .filter((e): e is [string, Tuning] => !!e[1] && typeof e[1] === "object")
        .map(([k, t]) => [k, {
          shift: num(t.shift, 0),
          scale: num(t.scale, 1),
          stops: Array.isArray(t.stops) ? t.stops.filter((x) => x && typeof x.value === "number") : undefined,
          warp: Array.isArray(t.warp) ? t.warp.filter((p) => p && Number.isFinite(p.from) && Number.isFinite(p.to)) : undefined,
        }]),
    ),
    lightFrom: s.lightFrom === "back" || s.lightFrom === "scene" ? s.lightFrom : "front",
    lightAzimuth: num(s.lightAzimuth, 30),
    lightElevation: num(s.lightElevation, 40),
    lightMap: typeof s.lightMap === "string" ? s.lightMap : "",
    lightMapRotation: num(s.lightMapRotation, 0),
    lightStyle: readLightStyle(s.lightStyle),
    envScale: num(s.envScale, 1),
    lightKey: num(s.lightKey, 1),
    planes: readPlanes(s),
    cuts,
    regions: s.regions === true,
    labelMix: num(s.labelMix, 0.85),
    keep: Array.isArray(s.keep) ? s.keep.filter((x) => typeof x === "number") : [],
    hidden: Array.isArray(s.hidden) ? s.hidden.filter((x) => typeof x === "number") : [],
    budget: num(s.budget, 4e8),
    // Saved before Streamed was offered: `detail` on or off (on: the box).
    detailMode: isDetailMode(s.detailMode) ? s.detailMode : (s as { detail?: unknown }).detail === false ? "off" : "box",
    detailBudget: num(s.detailBudget, 2e8),
    streamGb: Math.min(Math.max(num(s.streamGb, STREAM_GB), STREAM_GB_MIN), STREAM_GB_MAX),
    jar: s.jar === true,
    maxSamples: num(s.maxSamples, 512),
    denoise: s.denoise !== false,
    smoothing: Math.min(Math.max(num(s.smoothing, 0), 0), 1),
    restPicture: s.restPicture === true,
    multiscale: s.multiscale === true,
    msSurface: s.msSurface !== false,
    // Older settings chose an Effort: its pool, in GB.
    msGpuGb: gpuGb(num(s.msGpuGb, effortGb((s as { msEffort?: unknown }).msEffort))),
    msComplete: s.msComplete === true,
    objectVoxels: num(s.objectVoxels, LIVE_VOXELS),
    geometryBudget: Math.min(Math.max(num(s.geometryBudget, GEOMETRY_BUDGET), 0.25e6), GEO_MAX),
    keyframes: Array.isArray(s.keyframes) ? s.keyframes.filter((k) => k && typeof k.time === "number" && k.view && typeof k.view === "object") : [],
    boxes: Array.isArray(s.boxes)
      ? readBoxes(s.boxes)
      : (s as { box?: { on?: boolean; lo?: [number, number, number]; hi?: [number, number, number] } }).box?.on
        ? [{ name: "Crop 1", on: true, keep: true, lo: (s as { box: { lo?: [number, number, number] } }).box.lo ?? [0, 0, 0], hi: (s as { box: { hi?: [number, number, number] } }).box.hi ?? [1, 1, 1] }]
        : [],
    customPresets: Array.isArray(s.customPresets) ? s.customPresets.filter((p) => p && typeof (p as { name?: unknown }).name === "string") : [],
    rotation: { axis: "vertical", degrees: 360, step: 2, ...(s.rotation ?? {}) },
    movie: { fps: 25, width: 1280, height: 720, samples: 128, easing: "smooth", ...(s.movie ?? {}), blend: isBlend(s.movie?.blend) ? s.movie.blend : "smooth" },
    splat: { views: 256, size: 1024, samples: 512, cover: 180, steps: 30000, ...(s.splat ?? {}) },
    objects: { on: false, layer: "", surface: 0.3, image: true, mix: 0, budget: 3e8, inside: "mesh", ...(s.objects ?? {}) },
  };
}

/** The platform's command that opens Settings at its computers (pairing, SSH). */
const COMPUTE_SETTINGS = { command: "settings.open", args: { section: "compute" } };

/** Label ids as typed (spaces or commas between): the whole numbers among them. */
export function parseIds(text: string): number[] {
  return text.split(/[\s,]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n));
}

/** A text box of label ids; `set` shows ids from the state, unless it is being typed in. */
function idsInput(ids: number[], on: (ids: number[]) => void, label: string): Settable<HTMLInputElement, number[]> {
  const t = el("input", { class: "text-input", type: "text", value: ids.join(", "), placeholder: "label ids", "aria-label": label }) as Settable<HTMLInputElement, number[]>;
  t.onchange = () => on(parseIds(t.value));
  t.set = (v) => {
    if (t.ownerDocument.activeElement !== t && parseIds(t.value).join() !== v.join()) t.value = v.join(", ");
  };
  return t;
}

/** A select whose options follow the scene (images, presets, computers): `update` puts in new options only when they differ, then shows `value`. */
/** A select drawn again only when its options change: [value, text], or [value, text, group] in groups, in their first order. */
type Choices = Settable<HTMLSelectElement, string> & { update(options: [string, string, string?][], value: string): void };
/** A render computer's finer detail: none, a box of a finer level where the view looks, or every finer level in pages. */
type DetailMode = "off" | "box" | "streamed";
function isDetailMode(v: unknown): v is DetailMode {
  return v === "off" || v === "box" || v === "streamed";
}
/** Streamed detail's GPU memory for its pages (GB): by default, and the least and most asked for. */
const STREAM_GB = 0; // 0: as the render computer chooses (a share of its free GPU memory)
const STREAM_GB_MIN = 0;
const STREAM_GB_MAX = 64;

function choices(onchange: (value: string) => void, label: string): Choices {
  const s = select([], "", onchange, label) as Choices;
  let last = "";
  s.update = (options, value) => {
    const key = JSON.stringify(options);
    if (key !== last) {
      last = key;
      const option = ([v, text]: [string, string, string?]) => el("option", { value: v }, text);
      const groups = [...new Set(options.map((o) => o[2]))];
      s.replaceChildren(
        ...(groups.some((g) => g !== undefined)
          ? groups.map((g) => el("optgroup", { label: g ?? "" }, ...options.filter((o) => o[2] === g).map(option)))
          : options.map(option)),
      );
      s.value = value;
    }
    s.set(value);
  };
  return s;
}

/** A number box kept within bounds (`fix`): it shows the value as kept. */
function bounded(value: number, fix: (v: number) => number, on: (v: number) => void, attrs: Record<string, string>): Settable<HTMLInputElement, number> {
  const input = numberInput(fix(value), (v) => {
    const kept = fix(v);
    input.value = String(kept);
    on(kept);
  }, attrs);
  return input;
}

/** The plugin's own layout: the colourmap canvas, crop boxes, the movie preview and the splat viewer. */
const STYLE = `
.ar-grow { flex: 1 1 140px; min-width: 0; }
/* The levels drawn: a column a level, finest on the left, as Neuroglancer's resolution charts. */
.ar-res-chart { display: flex; align-items: stretch; gap: 2px; height: 56px; padding: var(--sp-2); background: var(--ink-0); border: 1px solid var(--line); }
.ar-res-col { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ar-res-track { flex: 1; display: flex; align-items: flex-end; border-bottom: 1px solid var(--line); }
.ar-res-bar { width: 100%; background: var(--line-strong); }
.ar-res-bar.on { background: var(--accent); }
.ar-res-label { font: var(--fs-caption)/1.2 var(--mono); color: var(--faint); text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ar-cut { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: var(--sp-3); }
.ar-cut > .slider { grid-column: 1 / -1; }
.ar-all[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.ar-cut > select { width: auto; }
.ar-editor-box { display: grid; gap: var(--sp-2); min-width: 0; }
.ar-editor { display: block; width: 100%; height: 176px; cursor: grab; border: 1px solid var(--line-strong); touch-action: none; }
.ar-editor:focus-visible { outline: 1px solid var(--line-focus); outline-offset: 1px; }
.ar-editor-hint { color: var(--faint); font-size: var(--fs-caption); line-height: 1.35; }
.ar-box { display: grid; gap: var(--sp-3); padding-left: var(--sp-4); border-left: 2px solid var(--line-strong); }
.ar-box-axes { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(0, 1fr); align-items: center; gap: var(--sp-2) var(--sp-3); }
.ar-box-axes > span { color: var(--muted); font-size: var(--fs-caption); }
.ar-preview { display: grid; gap: var(--sp-3); place-items: center; min-height: 200px; }
.ar-preview > progress { width: 100%; }
.ar-video { width: 100%; max-height: 60vh; background: var(--ink-0); }
.ar-splat { height: min(64vh, 640px); background: var(--ink-0); }
.ar-splat-canvas { display: block; width: 100%; height: 100%; touch-action: none; cursor: grab; }
.ar-splat-canvas.grabbing { cursor: grabbing; }
/* The head stays in reach while the settings scroll, under the dock's own bar (Collapse all, 33 pixels). */
.ar-head { position: sticky; top: 33px; z-index: 2; margin: 0 calc(-1 * var(--sp-5)); padding: var(--sp-3) var(--sp-5); background: var(--ink-2); }
.ar-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-3) var(--sp-2); }
.ar-tiles.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.ar-tile { display: grid; gap: var(--sp-1); padding: 0; border: 0; background: none; color: var(--muted); font: var(--fs-caption)/1.3 var(--ui); text-align: center; cursor: pointer; min-width: 0; }
.ar-tile-picture { display: block; box-sizing: border-box; width: 100%; aspect-ratio: 4 / 3; background: var(--ink-0); border: 1px solid var(--line); }
.ar-tile:hover { color: var(--text); }
.ar-tile:hover > .ar-tile-picture { border-color: var(--line-hover); }
.ar-tile:focus-visible { outline: 1px solid var(--focus); outline-offset: 2px; }
.ar-tile[aria-pressed="true"] { color: var(--text-strong); font-weight: 600; }
.ar-tile[aria-pressed="true"] > .ar-tile-picture { outline: 1px solid var(--text); border-color: var(--text); }
.ar-tiles.plain .ar-tile-picture { display: none; }
.ar-tiles.plain > .ar-tile { padding: var(--sp-2); border: 1px solid var(--line); }
.ar-tiles.plain > .ar-tile[aria-pressed="true"] { border-color: var(--text); }
.ar-tile-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ar-bars { display: grid; gap: 1px; }
.ar-bar-row { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 8fr); align-items: center; gap: var(--sp-3); height: 24px; padding: 0 var(--sp-2); border: 1px solid transparent; background: none; color: var(--muted); font: var(--fs-body)/1 var(--ui); text-align: left; cursor: pointer; }
.ar-bar-row:hover { color: var(--text); background: var(--hover); }
.ar-bar-row:focus-visible { outline: 1px solid var(--focus); outline-offset: -1px; }
.ar-bar-row[aria-pressed="true"] { color: var(--text-strong); font-weight: 600; border-color: var(--text); }
.ar-bar-name { line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ar-bar { display: block; width: 100%; height: 14px; outline: 1px solid var(--line); outline-offset: -1px; }
.ar-density > .slider { flex: 1 1 160px; }
.ar-layers { display: grid; margin: 0 0 var(--sp-3); padding: 0; list-style: none; }
.ar-layers > li { display: flex; align-items: center; gap: var(--sp-3); }
.ar-layer-name { flex: 1; min-width: 0; height: var(--ctl-h); padding: 0 var(--sp-3); border: 1px solid transparent; background: none; color: var(--muted); font-size: var(--fs-body); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.ar-layer-name:hover { color: var(--text); background: var(--hover); }
.ar-layer-name[aria-pressed="true"] { color: var(--text-strong); border-color: var(--text); }
.ar-head ~ .hint { margin: 0 0 var(--sp-3); }
.ar-ball-row { display: flex; align-items: flex-start; gap: var(--sp-5); }
.ar-ball-row > .stack { flex: 1; min-width: 0; }
.ar-ball { width: 72px; height: 72px; flex: none; cursor: crosshair; touch-action: none; border-radius: 50%; }
.ar-ball[hidden] { display: none; }
.ar-shot { display: grid; gap: var(--sp-3); margin: 0 0 var(--sp-4); }
.ar-shot > progress { width: 100%; }
.ar-shot .status-text { flex: 1; min-width: 0; color: var(--muted); }
.ar-shot > img { display: block; width: 100%; max-height: 240px; object-fit: contain; background: var(--ink-0); border: 1px solid var(--line); }
.ar-job { display: flex; align-items: center; gap: var(--sp-3); }
.ar-job > .readout { flex: 1; min-width: 0; }
`;

/** A wait that ends early when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
  });
}

/** How long the camera is still before the full-size view is rendered. */
const SETTLE_MS = 200;
/** Camera changes closer together than this are one motion (momentum, keys held), not jumps. */
const TURNING_MS = 120;

/** Where a camera is: its eye (display coordinates; none for an orthographic one) and the direction it looks. */
function eyeOf(inv: ArrayLike<number>): { eye?: number[]; forward: number[] } {
  const w = inv[11];
  const forward = viewForward(inv);
  return { eye: Math.abs(w) < 1e-12 ? undefined : [inv[8] / w, inv[9] / w, inv[10] / w], forward };
}

/**
 * Whether the camera now has gone far from the one a picture was rendered
 * from: turned more than 20° about the position, twice as near or far, or
 * the position near the picture's edge.  Then the picture, kept in space,
 * shows too little of the view (its back, its edge) and a new one is
 * wanted even while the camera moves.
 */
export function farFrom(picture: ArrayLike<number>, frame: Pick<Frame3d, "invViewProjection" | "position">): boolean {
  const a = eyeOf(picture), b = eyeOf(frame.invViewProjection);
  const dot = a.forward[0] * b.forward[0] + a.forward[1] * b.forward[1] + a.forward[2] * b.forward[2];
  if (dot < Math.cos((20 * Math.PI) / 180)) return true;
  const p = frame.position;
  if (a.eye && b.eye) {
    const da = Math.hypot(a.eye[0] - p[0], a.eye[1] - p[1], a.eye[2] - p[2]), db = Math.hypot(b.eye[0] - p[0], b.eye[1] - p[1], b.eye[2] - p[2]);
    if (db < da / 2 || db > da * 2) return true;
  }
  // The position as the picture's camera saw it.
  const vp = invert4(picture);
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12], y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13], w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  return !(w > 0) || Math.abs(x / w) > 0.8 || Math.abs(y / w) > 0.8;
}

/** A tuning that changes the map (stops edited, shifted, compressed or the histogram warped). */
export function isTuned(t: Tuning | undefined): t is Tuning {
  return t !== undefined && (t.stops !== undefined || t.shift !== 0 || t.scale !== 1 || (t.warp ?? []).some((p) => p.to !== p.from));
}

/**
 * The stops a tuning makes of a preset placed on an image's values (`resolved`): as the editor shows them (on the
 * colourmap's axis: as tuned, or as resolved, then shifted and compressed), the histogram's warp, and the stops at
 * the image's values (through the warp): what is rendered.
 */
export function tuneStops(resolved: DataStop[], t: Tuning | undefined, hist: { lo: number; hi: number; counts: number[] } | undefined): { stops: DataStop[]; base: DataStop[]; centre: number; warp: WarpPoint[]; data: DataStop[] } {
  const stops = t?.stops ?? resolved;
  const vis = resolved.filter((x) => x.opacity > 0.01);
  const centre = vis.length ? (vis[0].value + vis[vis.length - 1].value) / 2 : 0;
  const shown = shifted(stops, t?.shift ?? 0, t?.scale ?? 1, centre);
  // Not warped yet: handles at the histogram's quantiles over the map's visible range, each where it is.
  const warp = t?.warp ?? (hist && vis.length ? histogramHandles(hist, vis[0].value, vis[vis.length - 1].value).map((v) => ({ from: v, to: v })) : []);
  return { stops: shown, base: stops, centre, warp, data: shown.map((x) => ({ ...x, value: warpInverse(x.value, warp) })) };
}

/** Which paired computer (Settings › Compute, ctx.hosts) renders, kept per browser: none named for Compute's choice. */
interface HostSetting {
  name?: string;
}

const HOST_KEY = "host";
/** The stills, movies and splats asked for, kept in this browser (jobs.ts). */
const JOBS_KEY = "jobs";
/** How often the open panel reads the computer's budget and queue again (ms). */
const INFO_EVERY_MS = 15_000;
const NO_FFMPEG = "Movies need ffmpeg on the render computer.";
const NO_HOST = "No paired computer has the render service: pair one (Settings › Compute), or render in this browser.";

class AnatomicalRendering {
  private saved: Saved;
  private host: HostSetting;
  private readonly drawer = new PictureDrawer();
  private handle: { redraw(): void; dispose(): void } | undefined;
  private handleLayer: string | undefined;
  private service: RenderService | undefined;
  private serviceInfo: ServiceInfo | undefined;
  private presets: PresetInfo[] = [];
  private session: SessionInfo | undefined;
  /**
   * Which levels of each image rendered are drawn, and how much of it each covers (resolution.ts): in this browser
   * the level read; on a render computer its level and the finer region it holds where the view looks.
   */
  private resolutionUses(): { name: string; use: ResolutionUse }[] {
    if (!this.saved.on) return [];
    const out: { name: string; use: ResolutionUse }[] = [];
    if (this.saved.where === "browser") {
      for (const l of this.renderedLayers()) {
        if (this.isVectors(l)) continue;
        const level = this.live.levelOf(this.sourceOf(l) ?? "");
        if (level === undefined) continue;
        const rows: LevelRow[] = (level.levels ?? []).map((x) => ({ path: x.path, size: x.size, voxelMm: x.voxelMm }));
        const base = rows.find((r) => r.path === level.path) ?? { path: level.path, size: level.size, voxelMm: Math.cbrt(Math.abs(level.voxelToRas[0] * level.voxelToRas[5] * level.voxelToRas[10])) };
        const shares = this.msWanted() ? this.live.levelShares(this.sourceOf(l) ?? "") : undefined;
        out.push({ name: l.name, use: shares ? resolutionShares(rows.length ? rows : [base], shares) : resolutionUse(rows, base) });
      }
      return out;
    }
    const v = this.session?.volume as Partial<VolumeMeta> | undefined;
    if (v === undefined || v.level === undefined) return [];
    const mean = (a: number[] | undefined) => (a && a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const rows: LevelRow[] = (v.levels ?? []).map((x) => ({ path: x.path, size: x.size, voxelMm: mean(x.voxel_mm) }));
    const base = rows.find((r) => r.path === v.level) ?? { path: v.level, size: [...(v.shape ?? [])].reverse(), voxelMm: mean(v.voxel_mm) };
    const held = this.detailHeld;
    const detailLevel = held ? rows.find((r) => r.path === held.path) : undefined;
    const name = this.target()?.name ?? "";
    out.push({ name, use: resolutionUse(rows, base, held && detailLevel ? { level: detailLevel, lo: held.lo, hi: held.hi } : undefined) });
    return out;
  }

  /** The surface map's layers shown now (their names and the files they read), and what it said last. */
  private surfaceMapShown: { layers: string[]; sources: string[] } | undefined;
  private surfaceMapText = "";
  private surfaceMapBusy = false;

  /**
   * The surface map (surface_map.ts) of the first image rendered in this browser, from the level it draws and its
   * look, crop and cuts: opened as two layers beside it, the level each region wants and its optical depth.
   */
  private async showSurfaceMap(): Promise<void> {
    if (this.surfaceMapBusy) return;
    const layer = this.renderedLayers().find((l) => !this.isVectors(l));
    const src = layer && this.sourceOf(layer);
    const level = src !== undefined ? this.live.levelOf(src) : undefined;
    const input = src !== undefined ? this.live.mapInput(src) : undefined;
    if (layer?.dataset === undefined || level === undefined || input === undefined) {
      this.surfaceMapText = "Render an image in this browser first: the map is made from the level drawn.";
      this.update();
      return;
    }
    this.surfaceMapBusy = true;
    this.surfaceMapText = "Making the surface map…";
    this.update();
    try {
      const base = level.levels?.find((l) => l.path === level.path);
      const levels = base && level.levels
        ? finerLevels({ voxelToRas: level.voxelToRas, voxelMm: base.voxelMm }, level.levels.flatMap((l, index) => (l.voxelToRas ? [{ index, path: l.path, size: l.size, voxelMm: l.voxelMm, voxelToRas: l.voxelToRas }] : [])))
        : [];
      const map = await surfaceMap(input, levels, { keepVoxels: true, pause: () => new Promise((r) => setTimeout(r, 0)) });
      if (map === undefined) return;
      // Where the image is drawn: its metadata's place, moved by its layer's own transform.
      const placement = this.placementOf(layer);
      const voxelToRas = placement ? mul(rowMajor(placement), level.voxelToRas) : level.voxelToRas;
      const depth = map.depth.map((d) => (Number.isFinite(d) ? d : -1));
      const files = [
        // The level at each voxel of the base (the fine map's), and each region's depth.
        new File([mapNifti(voxelLevels(input, map), input.size, voxelToRas, "ngplatform surface map: level per voxel")], `${layer.name} surface levels.nii`),
        new File([mapNifti(depth, map.grid, regionToRas(voxelToRas), "ngplatform surface map: optical depth per region")], `${layer.name} surface depth.nii`),
      ];
      const opened = await Promise.all(files.map((f) => this.ctx.workspace.local.open(f, { derived: true })));
      this.hideSurfaceMap();
      const sources = opened.map((o) => o[0]?.source).filter((x): x is string => x !== undefined);
      if (sources.length < 2) throw new Error("the map's files could not be opened");
      const n = levels.length;
      // The image stays the one selected (adding a layer selects it), so this panel stays on its settings.
      const selected = this.ctx.workspace.selectedLayer();
      const layers = [
        this.ctx.workspace.addLayer(layer.dataset, { name: `${layer.name} surface levels`, type: "image", source: sources[0], shader: surfaceLevelShader(n) }),
        this.ctx.workspace.addLayer(layer.dataset, { name: `${layer.name} surface depth`, type: "image", source: sources[1], visible: false, shader: SURFACE_DEPTH_SHADER }),
      ];
      this.ctx.workspace.selectLayer(selected);
      this.surfaceMapShown = { layers, sources };
      this.surfaceMapText = surfaceMapSummary(map.cost, level.path) + (map.fineSkipped ? ` Bricks are not picked within regions here: ${map.fineSkipped}.` : "");
    } catch (e) {
      this.surfaceMapText = `The surface map could not be made: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      this.surfaceMapBusy = false;
      this.update();
    }
  }

  /**
   * What Multiscale is doing for the first image rendered here: casting the camera's rays, what the view's surfaces
   * need at full detail, and what the plan holds and reads within Max GPU usage ("" when off).
   */
  private plannerMapText(): string {
    if (!this.msWanted()) return "";
    const layer = this.renderedLayers().find((l) => !this.isVectors(l));
    const src = layer && this.sourceOf(layer);
    const state = src !== undefined ? multiscale.mapState(src) : undefined;
    if (state === undefined) return "";
    if (state.making) return "Multiscale: casting rays from the camera to find what it sees…";
    const parts: string[] = [];
    if (state.failed !== undefined) parts.push(`The rays could not be cast (${state.failed}); levels by size on screen alone.`);
    else if (state.cost !== undefined) {
      const finest = state.cost.levels[state.cost.levels.length - 1];
      const name = (path: string) => (/^\d+$/.test(path) ? `level ${path}` : path);
      parts.push(`What this view sees needs ${byteText(state.cost.bytes)} at full detail${finest ? ` (${name(finest.path)} whole: ${byteText(state.cost.finestBytes)})` : ""}.`);
    }
    if (state.planned !== undefined) {
      const pool = multiscale.poolLayers * POOL_LAYER_BYTES;
      const made = multiscale.layersWanted * POOL_LAYER_BYTES;
      parts.push(`Within ${byteText(pool)} on the GPU (${multiscale.poolSlots.toLocaleString()} bricks; ${byteText(made)} of it made for this view) and ${byteText(multiscale.downloadBudget)} read: ${state.planned.bricks.toLocaleString()} bricks, ${byteText(state.planned.bytes)} to read.`);
      if (poolLayersFor(this.saved.msGpuGb * 1e9) > multiscale.layerLimit) parts.push(`This GPU could not hold more than ${byteText(pool)} of bricks.`);
    }
    return parts.join(" ");
  }

  /** The composited image served now (composite.ts): its layers, its store, and what stops serving it. */
  private composite: { layers: string[]; store: CompositeStore; close(): void } | undefined;
  private compositeText = "";

  /**
   * The composited image of the first image rendered here, from what the camera's rays saw last (composite.ts),
   * served by this tab and opened as two layers beside it: the composite, and which level each brick truly holds.
   */
  private openComposite(): void {
    const layer = this.renderedLayers().find((l) => !this.isVectors(l));
    const src = layer && this.sourceOf(layer);
    const level = src !== undefined ? this.live.levelOf(src) : undefined;
    if (layer?.dataset === undefined || src === undefined || level === undefined) {
      this.compositeText = "Render an image in this browser first: the composite is made from the level drawn.";
      this.update();
      return;
    }
    const sight = multiscale.sight(src);
    if (sight === undefined || sight.levels.length === 0) {
      this.compositeText = "Switch Multiscale and Refine what the camera sees on, and wait for the rays: the composite is made from what they saw.";
      this.update();
      return;
    }
    // Where the image is drawn: its metadata's place, moved by its layer's own transform.
    const placement = this.placementOf(layer);
    const place = (m: ArrayLike<number>) => (placement ? mul(rowMajor(placement), Array.from(m)) : Array.from(m));
    const byPath = new Map((level.levels ?? []).map((l) => [l.path, l]));
    const levels = sight.levels.map((l) => ({ ...l, voxelToRas: place(byPath.get(l.path)?.voxelToRas ?? []) }));
    const store = new CompositeStore({
      name: `${layer.name} composite`,
      base: { data: level.data, size: level.size, voxelToRas: place(level.voxelToRas), path: level.path },
      levels,
      needed: sight.needed,
      read: (lvl, lo, hi) => multiscale.readBox(src, lvl, lo, hi),
      window: level.range,
    });
    this.closeComposite();
    const served = servePageStore(store);
    // The image stays the one selected (adding a layer selects it), so this panel stays on its settings.
    const selected = this.ctx.workspace.selectedLayer();
    const layers = [
      this.ctx.workspace.addLayer(layer.dataset, { name: `${layer.name} composite`, type: "image", source: `zarr3://${served.url}`, shader: COMPOSITE_SHADER }),
      this.ctx.workspace.addLayer(layer.dataset, { name: `${layer.name} composite levels`, type: "image", source: `zarr3://${served.url}held/`, visible: false, shader: compositeHeldShader(levels.length) }),
    ];
    this.ctx.workspace.selectLayer(selected);
    this.composite = { layers, store, close: served.close };
    // What each brick of the finest level holds.
    const held = store.heldLevels();
    const counts = new Array(levels.length + 1).fill(0);
    for (const v of held) counts[v]++;
    const paths = [...[...levels].reverse().map((l) => l.path), level.path];
    const name = (path: string) => (/^\d+$/.test(path) ? `level ${path}` : path);
    const own = counts.slice(0, levels.length).map((n, p) => (n > 0 ? `${n.toLocaleString()} at ${name(paths[p])}` : "")).filter(Boolean);
    this.compositeText = `The composite of this view: of the finest level's ${held.length.toLocaleString()} bricks, ${own.length ? own.join(", ") : "none"} hold the store's own data; the rest are ${name(level.path)} scaled up. Served at ${served.url}`;
    this.update();
  }

  /** Stops serving the composite and takes its layers away. */
  private closeComposite(): void {
    const c = this.composite;
    this.composite = undefined;
    if (c === undefined) return;
    const present = new Set(this.ctx.viewer.layers().map((l) => l.name));
    for (const name of c.layers) if (present.has(name)) this.ctx.workspace.removeLayer(name);
    c.close();
  }

  /** Takes the surface map's layers away, and lets go of their files. */
  private hideSurfaceMap(): void {
    const shown = this.surfaceMapShown;
    this.surfaceMapShown = undefined;
    if (shown === undefined) return;
    const present = new Set(this.ctx.viewer.layers().map((l) => l.name));
    for (const name of shown.layers) if (present.has(name)) this.ctx.workspace.removeLayer(name);
    for (const source of shown.sources) this.ctx.workspace.local.close(source);
  }

  /** The finer region a render computer holds for the view (from its last frame): its level and box. */
  private detailHeld: { path: string; lo: number[]; hi: number[] } | undefined;
  /** The session open on a host, and the service it was opened through (closed through it, whatever computer is chosen next). */
  private opened: { service: RenderService; id: string } | undefined;
  /** Sessions opened again since the last frame, after the host forgot one (it closes those left idle). */
  private reopened = 0;
  private stillRunning = false;
  /** The jobs asked for (kept in this browser), and those this page is following now. */
  private jobs: JobRecord[];
  private readonly following = new Set<string>();
  private sessionKey = "";
  /** How many channels and time points each image has (by store), as a loaded session said: kept while another session loads. */
  private readonly counts = new Map<string, { channels: number; times: number }>();
  private abort: AbortController | undefined;
  private lastKey = "";
  private lastScale = 1;
  private lastFrame: Frame3d | undefined;
  private lastSpec: ViewSpec | undefined;
  private sending = false;
  /** The last view sent was refused (the GPU busy): Retry sends it again rather than opening the session again. */
  private viewRefused = false;
  /** The view being sent, until the host answers with its version. */
  private pendingView: Promise<void> | undefined;
  private queued: { spec: ViewSpec; look: string } | undefined;
  /** The look (preset, light, cuts…) of the view last sent: a change to it renders at once, moving or not. */
  private lastLook = "";
  /** The camera of the last frame, when it last changed, and whether it was changing frame after frame. */
  private lastCamera = "";
  private cameraChanged = 0;
  private turning = false;
  private settle: ReturnType<typeof setTimeout> | undefined;
  private depth: { version: number; width: number; height: number; data: Float32Array } | undefined;
  private distance: Distance | undefined;
  /** The camera (inverse view-projection, column-major) and look of each view sent, by the version the host gave it. */
  private views = new Map<number, { camera: number[]; look: string }>();
  /** The image as an object in the 3-D view, drawn with each frame's camera. */
  private readonly live = new LiveVolume();
  private levelShown: Level8 | undefined;
  private lastCursor: number[] | undefined;
  /** Crops and cuts as shapes with handles in the views, by id (`box0`, `plane0`, `cut0`), and what each was made from. */
  private readonly shapes = new Map<string, { handle: ViewShapeHandle; key: string }>();
  /** Sets the selected crop's or cut's card in place, as it is dragged. */
  private cardSync: (() => void) | undefined;

  /** Offsets (mm from the position) that put the cuts through the last point the cursor was over; undefined when there is none. */
  private cursorOffsets(): { axis: number[]; view: number } | undefined {
    const f = this.lastFrame, c = this.lastCursor;
    if (!f || !c) return undefined;
    const mm = unitMm(f.dimensions);
    const d = [0, 1, 2].map((i) => c[i] - f.position[i]);
    const fw = viewForward(f.invViewProjection);
    return { axis: d.map((x) => Math.round(x * mm * 10) / 10), view: Math.round((fw[0] * d[0] + fw[1] * d[1] + fw[2] * d[2]) * mm * 10) / 10 };
  }
  private frameText = "";
  private problem = "";
  private local: LocalRenderer | undefined;
  private localKey = "";
  private localText = "";
  /** Why this browser's WebGPU path tracer could not start (the object is drawn without it). */
  private noWebGpu = "";
  private readonly toggle: { set(value: boolean): void; dispose(): void };
  /** Brings the panel up to date (in place); `statusUpdate` only its status line and readouts, as each frame comes. */
  private panelUpdate: (() => void) | undefined;
  private statusUpdate: (() => void) | undefined;
  private readonly offs: Disposer[] = [];

  constructor(private readonly ctx: PlatformContext) {
    this.saved = readSaved(ctx.state.get());
    this.host = { name: ctx.settings.get<HostSetting>(HOST_KEY)?.name || undefined };
    ctx.subscriptions.push(ctx.boxes.offer(() => this.sharedBoxes()));
    this.jobs = readJobs(ctx.settings.get(JOBS_KEY));
    this.drawer.onFrame = (frame) => this.onFrame(frame);
    this.drawer.onFading = () => this.handle?.redraw();
    this.drawer.live = this.live;
    this.live.look = (frame) => this.liveLook(frame);
    this.live.onChange = () => {
      this.handle?.redraw();
      this.statusUpdate?.();
      // A level read (or let go): the colourmap editor can show the edited image's histogram.
      const edited = this.edited();
      const src = edited ? this.sourceOf(edited) : undefined;
      const level = src !== undefined ? this.live.levelOf(src) : undefined;
      if (level !== this.levelShown) {
        this.levelShown = level;
        this.panelUpdate?.();
      }
    };
    this.live.onRedraw = () => this.handle?.redraw();
    this.live.settling = () => this.geometrySettling();
    this.toggle = ctx.ui.viewToggle({ label: "Render", title: "Path-traced rendering (Anatomical rendering)", value: this.saved.on, onChange: (v) => this.setOn(v) });
    this.offs.push(
      ctx.viewer.onLayersChanged(() => this.update()),
      // The Zarr Vectors layer drawn recoloured (its Colour by, or its low and high dragged): the render follows,
      // a new session when it reads another attribute.
      ctx.viewer.onStateChanged(() => {
        const generation = ctx.viewer.layersGeneration?.();
        if (generation !== undefined && generation === this.lookGeneration) return;
        this.lookGeneration = generation;
        // Every Zarr Vectors layer drawn (its points here, or the objects layer on a render computer).
        const layers = [...this.vectorLayers().filter((l) => this.isOn(l)), ...(this.saved.objects.on && this.objectsLayer() ? [this.objectsLayer()!] : [])];
        // (A segmentation's chosen segments: their meshes are read again.)
        const look = JSON.stringify([
          ...layers.filter((l) => zarrVectorsStore(l.sources[0]) !== undefined).map((l) => [l.name, this.lookOf(l) ?? null]),
          ...this.vectorLayers().filter((l) => this.isOn(l)).map((l) => [l.name, this.meshStoreOf(l) ?? null]),
        ]);
        if (look === this.lastLayerLook) return;
        this.lastLayerLook = look;
        this.update();
      }),
      ctx.workspace.onChanged(() => this.followSelection()),
      ctx.viewer.onCursorChanged(() => {
        // The last point the cursor was over (in the 3-D view, on the rendered tissue): where a cut starts.
        const c = ctx.viewer.cursor();
        if (c.active && c.position.length >= 3 && c.position.slice(0, 3).every(Number.isFinite)) this.lastCursor = c.position.slice(0, 3);
      }),
      ctx.state.onChanged(() => {
        this.saved = readSaved(ctx.state.get());
        this.update();
      }),
      ctx.commands.register("anatomicalRendering.toggle", () => this.setOn(!this.saved.on)),
      ctx.ui.panel(RENDER_PANEL, (el) => this.panel(el)),
      this.listen("pagehide", () => this.closeSession(true)),
      this.listen("pageshow", (e) => (e as PageTransitionEvent).persisted && this.update()),
      ctx.hosts.onChanged(() => {
        // A computer with the render service paired or come up, or another chosen in Compute.
        const label = this.link()?.label;
        if (this.connecting === undefined && label !== undefined && (this.serviceInfo === undefined || label !== this.service?.link.label)) void this.connect();
        this.panelUpdate?.();
      }),
      () => clearTimeout(this.settle),
      () => this.live.close(),
    );
    void this.connect();
    // The image selected already: its controls are the ones shown.
    this.followSelection();
    // For measuring (the drawer's stats) from the console or a test.
    try {
      if (localStorage.getItem("ngplatform.debug")) (window as unknown as { anatomicalRendering: unknown }).anatomicalRendering = this;
    } catch {
      // No storage: no debugging handle.
    }
  }

  private listen(type: string, on: (e: Event) => void): Disposer {
    window.addEventListener(type, on);
    return () => window.removeEventListener(type, on);
  }

  // ------------------------------------------------------------------ state
  private save(edit: (s: Saved) => void): void {
    edit(this.saved);
    this.ctx.state.set({ ...this.saved });
    this.handle?.redraw();
  }

  private setOn(on: boolean): void {
    // On with no image switched on (the 3-D view's Render, the command): the image selected is.
    const selected = this.edited();
    if (on && this.renderedLayers().length === 0 && selected !== undefined && (this.isImage(selected) || this.isVectors(selected))) {
      this.saved.looks = { ...this.saved.looks, [selected.name]: { ...this.saved.looks[selected.name], on: true } };
    }
    const target = this.target();
    const problem = target === undefined
      ? this.images().length > 0
        ? "No image is switched on for rendering: select one in Layers and switch Render on."
        : "Anatomical rendering needs an OME-Zarr, N5 or precomputed image in the scene."
      : this.axesOf(target).problem;
    if (on && problem !== undefined) {
      // Nothing it can read (meshes, tractograms, a 2-D image): say so rather than switch on to no effect.
      this.toggle.set(false);
      this.panelUpdate?.();
      this.ctx.ui.toast(problem, "error");
      return;
    }
    this.save((s) => (s.on = on));
    this.toggle.set(on);
    if (on) this.ensure3d();
    this.update();
  }

  private ensure3d(): void {
    const layout = JSON.stringify(this.ctx.viewer.getState().layout ?? "");
    if (!/3d|4panel/.test(layout)) this.ctx.viewer.patchState((ng) => void ((ng as { layout?: unknown }).layout = "xy-3d"));
  }

  private images(): LayerInfo[] {
    return this.ctx.viewer.layers().filter((l) => l.type === "image" && renderSource(l.sources[0]) !== undefined);
  }

  private segmentations(): LayerInfo[] {
    return this.ctx.viewer.layers().filter((l) => l.type === "segmentation" && omeZarrSource(l.sources[0]) !== undefined);
  }

  private lookGeneration: number | undefined;
  private lastLayerLook = "";

  /**
   * The image rendered first: the one whose settings are shown when it is rendered, else the first rendered. The
   * crops are fractions of it, and a render computer renders it alone.
   */
  private target(): LayerInfo | undefined {
    if (this.saved.where === "browser") return this.renderedLayers()[0];
    // On a render computer: the first image; a Zarr Vectors layer alone (its geometry) while switched on.
    if (this.images().length === 0) {
      const v = this.vectorsAlone();
      return v !== undefined && v.visible && this.isOn(v) ? v : undefined;
    }
    return this.renderedLayers()[0];
  }

  /**
   * Geometry layers: Zarr Vectors layers (points, lines, surfaces) and precomputed segmentations (their chosen
   * segments' meshes). This browser draws their points and surfaces; a render computer their geometry as objects.
   */
  private vectorLayers(): LayerInfo[] {
    return this.ctx.viewer.layers().filter((l) => this.isVectors(l));
  }

  private isVectors(layer: LayerInfo): boolean {
    if (zarrVectorsStore(layer.sources[0]) !== undefined) return true;
    const volume = layer.type === "segmentation" ? meshSourceOf(layer.sources[0])?.volume : undefined;
    return volume !== undefined && !volume.startsWith("graphene+");
  }

  /** The layers with a Render switch: the images, then the Zarr Vectors layers. */
  private switchable(): LayerInfo[] {
    return [...this.images(), ...this.vectorLayers()];
  }

  /**
   * The image whose controls the panel shows (its Render switch, preset, window, colourmap, density): the one
   * selected in the Layers panel, else the last image selected, else the one rendered first, else the first.
   * Not saved: it follows the selection, as a layer's own settings in Layers do.
   */
  private editing: string | undefined;
  private edited(): LayerInfo | undefined {
    const imgs = this.switchable();
    return imgs.find((l) => l.name === this.editing) ?? imgs.find((l) => l.name === this.saved.layer) ?? this.images()[0] ?? this.vectorsAlone() ?? imgs[0];
  }

  /** Whether a layer is one of the images (by name: the viewer gives new objects for its layers each time). */
  private isImage(layer: LayerInfo): boolean {
    return this.images().some((l) => l.name === layer.name);
  }

  /** Whether an image is rendered: as its own Render switch says; for a scene of before, the one image it named. */
  private isOn(layer: LayerInfo): boolean {
    const own = this.saved.looks[layer.name]?.on;
    if (own !== undefined) return own;
    return layer.name === this.defaultLayer()?.name;
  }

  /**
   * The layer rendered when none has been switched: the one the scene named, else the first shown in the views (an
   * image, else a segmentation's meshes or a Zarr Vectors layer: not a hidden image before them), else the first image.
   */
  private defaultLayer(): LayerInfo | undefined {
    const named = this.saved.layer !== undefined ? this.switchable().find((l) => l.name === this.saved.layer) : undefined;
    if (named !== undefined) return named;
    const drawable = (l: LayerInfo) => !this.isVectors(l) || this.meshStoreOf(l) !== undefined || zarrVectorsStore(l.sources[0]) !== undefined;
    return this.switchable().find((l) => l.visible && drawable(l)) ?? this.images()[0] ?? this.vectorsAlone();
  }

  /**
   * The images rendered together as one volume, at most MAX_VOLUMES: the image the scene named first (the crops are
   * fractions of it, so selecting another layer does not move them), then the others in the order of the layers.
   */
  private renderedLayers(): LayerInfo[] {
    // In this browser a Zarr Vectors layer's points are drawn with the images; a render computer draws them as objects.
    // (A segmentation with no segment chosen has nothing to draw.)
    // A layer hidden in Layers (its eye off) is not rendered either.
    const on = (this.saved.where === "browser" ? this.switchable() : this.images()).filter((l) => l.visible && this.isOn(l) && (!this.isVectors(l) || this.sourceOf(l) !== undefined));
    const first = on.find((l) => l.name === this.saved.layer);
    return (first ? [first, ...on.filter((l) => l !== first)] : on).slice(0, MAX_VOLUMES);
  }

  /** Switches one image's rendering on or off (its own Render switch): one undo step; the first switched on is the one the crops are of. */
  private setLayerOn(layer: LayerInfo, on: boolean): void {
    const problem = this.axesOf(layer).problem;
    if (on && problem !== undefined) {
      this.ctx.ui.toast(problem, "error");
      this.panelUpdate?.();
      return;
    }
    this.save((x) => {
      // Each image's switch written as it stands (a scene of before renders its one named image by default), so
      // changing which image comes first changes no other image's.
      const looks = { ...x.looks };
      for (const l of this.switchable()) if (looks[l.name]?.on === undefined) looks[l.name] = { ...looks[l.name], on: this.isOn(l) };
      looks[layer.name] = { ...looks[layer.name], on };
      x.looks = looks;
      const still = this.switchable().filter((l) => looks[l.name]?.on === true);
      // The image the crops are of: kept while it is rendered, else this one (switched on) or the first left.
      if (!still.some((l) => l.name === x.layer)) x.layer = on ? layer.name : still[0]?.name ?? x.layer;
      x.on = still.length > 0;
    });
    this.toggle.set(this.saved.on);
    if (on) this.ensure3d();
    this.update();
  }

  /** Switches the image shown in the panel on for rendering (within an edit, so with what else it does: one undo step), where it is not. */
  private switchOn(x: Saved, layer: LayerInfo): void {
    if (x.on && this.isOn(layer)) return;
    const looks = { ...x.looks };
    for (const l of this.switchable()) if (looks[l.name]?.on === undefined) looks[l.name] = { ...looks[l.name], on: x.on && this.isOn(l) };
    looks[layer.name] = { ...looks[layer.name], on: true };
    x.looks = looks;
    if (!this.switchable().some((l) => l.name === x.layer && looks[l.name]?.on)) x.layer = layer.name;
    x.on = true;
  }

  /** A choice made from its picture: kept, and shown at once (Render switched on where it was off), as one undo step. */
  private choose(edit: (s: Saved, layer: LayerInfo) => void): void {
    const layer = this.edited();
    if (layer === undefined) return;
    const problem = this.axesOf(layer).problem;
    if (problem !== undefined) return this.ctx.ui.toast(problem, "error");
    const was = this.saved.on;
    this.save((x) => {
      this.switchOn(x, layer);
      edit(x, layer);
    });
    this.toggle.set(true);
    if (!was) this.ensure3d();
    this.update();
  }

  /**
   * Gives the image a look: its preset, as its own colourmap (one tuned over the look before is let go: undo brings it
   * back). A density or a window set by hand stays, as it did when looks were chosen by name.
   */
  private chooseLook(preset: string): void {
    this.choose((x, layer) => {
      x.looks = { ...x.looks, [layer.name]: { ...x.looks[layer.name], preset } };
      const src = this.sourceOf(layer);
      if (src === undefined || x.tunings[imageKey(src)] === undefined) return;
      x.tunings = { ...x.tunings };
      delete x.tunings[imageKey(src)];
    });
  }

  /** A lighting style with its key light, surroundings and light map; "": the look's own light. */
  private chooseLight(style: string): void {
    this.choose((x) => {
      const l = LIGHTING[style];
      x.lightStyle = l ? style : "";
      [x.lightMap, x.envScale, x.lightKey] = l ? [l.map, l.envScale, l.key] : ["", 1, 1];
    });
  }

  /** The lighting tile that is on: a style, "own" (the look's own light, nothing moved), or "" (set by hand). */
  private lightNow(): string {
    const s = this.saved;
    if (s.lightStyle) return s.lightStyle;
    return s.lightMap === "" && s.envScale === 1 && s.lightKey === 1 ? "own" : "";
  }

  /** The tissue's middle and box (display coordinates), from the image's small copy; undefined until it is read. */
  private tissueNow(layer: LayerInfo): { centre: V3; lo: V3; hi: V3; fractions: { lo: V3; hi: V3 } } | undefined {
    const src = this.sourceOf(layer);
    const copy = src === undefined ? undefined : this.copies.get(src);
    const view = this.viewNow();
    if (copy === undefined || view === undefined) return undefined;
    const level = copy.level;
    const box = this.tissueIn(level);
    const fractions = { lo: box.lo.map((v, a) => (v + 0.5) / level.size[a]) as V3, hi: box.hi.map((v, a) => (v + 0.5) / level.size[a]) as V3 };
    const p = this.placementOf(layer);
    const mm = fractionsToMm(fractions, { m: p ? mul(rowMajor(p), level.voxelToRas) : level.voxelToRas, size: level.size });
    const at = (v: number[]) => view.names.map((n, i) => v["xyz".indexOf(n)] / (view.scales[i] * (view.units[i] === "m" ? 1e3 : 1))) as V3;
    const lo = at(mm.lo), hi = at(mm.hi);
    return { centre: lo.map((v, i) => (v + hi[i]) / 2) as V3, lo, hi, fractions };
  }

  /**
   * The cuts a tile makes: across an axis through the position (through the tissue's middle where the position is off
   * the tissue), the side toward the camera cut away so the cut face shows; or facing the camera, through the middle.
   */
  private tileCut(id: string, layer: LayerInfo): Pick<CropSet, "cuts" | "planes"> {
    const view = this.viewNow(), tissue = this.tissueNow(layer);
    const cuts = DEFAULT_CUTS.map((c) => ({ ...c }));
    const c = cuts.find((q) => q.axis === id);
    if (c !== undefined) c.on = true;
    if (view === undefined) return { cuts, planes: [] };
    if (id === "camera") {
      const at = tissue?.centre ?? view.position;
      return { cuts, planes: [{ name: "Plane 1", on: true, normal: view.back.map((v) => -v + 0) as V3, point: at, offset: 0 }] };
    }
    const i = view.names.indexOf(id);
    if (c !== undefined && i >= 0) {
      const off = tissue !== undefined && !(view.position[i] > tissue.lo[i] && view.position[i] < tissue.hi[i]);
      c.keep = view.back[i] > 0 ? -1 : 1;
      c.offset = off ? Math.round((tissue.centre[i] - view.position[i]) * unitMm(view) * 10) / 10 || 0 : 0;
    }
    return { cuts, planes: [] };
  }

  /** What cuts the image now, its own and all layers', as the cut tiles name them; none: "whole". */
  private cutsNow(): string[] {
    const sets = [cropsOf(this.saved, null), ...(this.ownScope() === null ? [] : [cropsOf(this.saved, this.ownScope())])];
    const on = sets.flatMap((c) => [...(c.planes.some((p) => p.on) ? ["camera"] : []), ...c.cuts.filter((q) => q.on).map((q) => q.axis as string), ...(c.boxes.some((b) => b.on) ? ["box"] : [])]);
    return on.length > 0 ? [...new Set(on)] : ["whole"];
  }

  /** A cut tile pressed: switches that cut on, or off again; "whole" switches every cut off (they are kept, and can be switched on again). */
  private chooseCut(id: string): void {
    const own = this.ownScope();
    const scopes = own === null ? [null] : [own, null];
    const kinds = { camera: "planes", box: "boxes" } as const;
    const off = this.cutsNow().includes(id);
    if (id === "whole" && off) return;
    let made: string | undefined;
    this.choose((x, layer) => {
      if (id === "whole" || off) {
        for (const scope of scopes) {
          editCrops(x, scope, (c) => {
            for (const q of c.cuts) if (id === "whole" || q.axis === id) q.on = false;
            for (const kind of ["camera", "box"] as const) if (id === "whole" || id === kind) for (const q of c[kinds[kind]]) q.on = false;
          });
        }
        return;
      }
      const wanted = this.tileCut(id, layer);
      editCrops(x, own, (c) => {
        if (id === "camera") {
          // The first of the image's own, set to the view now; else a new one.
          const p = wanted.planes[0];
          if (c.planes.length > 0) c.planes[0] = { ...p, name: c.planes[0].name };
          else c.planes.push(p);
          made = shapeId("plane", own, 0);
        } else if (id === "box") {
          if (c.boxes.length > 0) c.boxes[0].on = true;
          else c.boxes.push({ name: "Box 1", on: true, keep: true, ...this.tileBox(layer) });
          made = shapeId("box", own, 0);
        } else {
          const i = c.cuts.findIndex((q) => q.axis === id);
          if (i >= 0) c.cuts[i] = wanted.cuts[i];
        }
      });
    });
    if (made !== undefined) {
      this.syncShapes();
      this.ctx.views.select(made);
    }
  }

  /** The block a new box keeps: the middle half of the tissue along each axis (fractions of the volume). */
  private tileBox(layer: LayerInfo): { lo: V3; hi: V3 } {
    const f = this.tissueNow(layer)?.fractions ?? { lo: [0, 0, 0], hi: [1, 1, 1] };
    const at = (t: number) => f.lo.map((v, a) => Math.round((v + t * (f.hi[a] - v)) * 200) / 200) as V3;
    return { lo: at(0.25), hi: at(0.75) };
  }

  /** An image's preset: its own, else the default. */
  private presetName(layer = this.edited()): string {
    return (layer && this.saved.looks[layer.name]?.preset) || this.saved.preset;
  }

  /** An image's density: its own, else the default (undefined: the preset's). */
  private densityOf(layer = this.edited()): number | undefined {
    return (layer && this.saved.looks[layer.name]?.density) ?? this.saved.density;
  }

  /** Changes an image's own look; `preview`: rendered while a slider is dragged, saved when let go. */
  private setLook(layer: LayerInfo, change: LayerLook, preview = false): void {
    const edit = (x: Saved) => void (x.looks = { ...x.looks, [layer.name]: { ...x.looks[layer.name], ...change } });
    if (preview) this.preview(edit);
    else this.save(edit);
  }

  /** The image selected in the Layers panel becomes the one whose settings are shown (not an undo step). */
  private lastSelected: string | undefined;
  private followSelection(): void {
    const name = this.ctx.workspace.selectedLayer();
    if (name === this.lastSelected) return;
    this.lastSelected = name;
    if (name === undefined || name === this.editing || !this.switchable().some((l) => l.name === name)) return;
    this.editing = name;
    this.update();
  }

  /** Where a layer's own transform moves its image from where the image's metadata puts it (mm, column-major); undefined: nowhere. */
  private placementOf(layer: LayerInfo): Float64Array | undefined {
    try {
      const moved = placementMm(this.ctx.viewer.layerTransform?.(layer.name));
      // Renderers read a file that states no unit by a guess: the unit it was given makes it larger or smaller first.
      const step = stepOf(layer.sources[0]);
      return step === undefined ? moved : (moved ?? identity()).map((v, i) => (i < 12 ? (v * step.mm[i >> 2]) / step.taken : v));
    } catch {
      // A transform it cannot read: the image where its metadata puts it.
      return undefined;
    }
  }

  /**
   * A Zarr Vectors layer rendered alone, when the scene has no image (points,
   * lines or a surface by themselves, on a render computer): its geometry is
   * what the render holds, in an empty volume about it.
   */
  private vectorsAlone(): LayerInfo | undefined {
    if (this.images().length > 0) return undefined;
    const layers = this.objectLayers().filter((l) => zarrVectorsStore(l.sources[0]) !== undefined);
    return layers.find((l) => l.name === this.saved.objects.layer) ?? layers[0];
  }

  /** What a layer renders: an image's store, or a Zarr Vectors layer's objects alone (OBJECTS_ONLY and its store). */
  private sourceOf(layer: LayerInfo): string | undefined {
    // A segmentation's chosen segments' meshes (drawn here as surfaces): their mesh store.
    const meshes = this.meshStoreOf(layer);
    if (meshes !== undefined) return `${OBJECTS_ONLY}${meshes}`;
    const store = renderSource(layer.sources[0]) === undefined ? zarrVectorsStore(layer.sources[0]) : undefined;
    return store !== undefined ? `${OBJECTS_ONLY}${store}` : renderSource(layer.sources[0]);
  }

  /** The most segments whose meshes are drawn here. */
  private static readonly MESH_SEGMENTS = 64;

  /** A precomputed segmentation layer with segments chosen: the mesh store of the first MESH_SEGMENTS (Luxar's reader); else undefined. */
  private meshStoreOf(layer: LayerInfo): string | undefined {
    if (layer.type !== "segmentation" || zarrVectorsStore(layer.sources[0]) !== undefined) return undefined;
    const volume = meshSourceOf(layer.sources[0])?.volume;
    if (volume === undefined || volume.startsWith("graphene+")) return undefined;
    const shown = this.ctx.viewer.visibleSegments(layer.name);
    if (shown === undefined || shown.all || shown.size === 0) return undefined;
    return meshStoreUrl(volume, Array.from(shown.ids()).slice(0, AnatomicalRendering.MESH_SEGMENTS));
  }

  /** A layer's Colour by look (in its card's Rendering tab), as its state has it now. */
  private lookOf(layer: LayerInfo): ColourByLook | undefined {
    return this.ctx.viewer.colourLook?.(layer.name) ?? layerColourLook(this.ctx.viewer.layerSpec?.(layer.name));
  }

  /** What the image's axes allow where it renders (view.ts, axesCheck): a problem that stops it, or a note. */
  private axesOf(layer: LayerInfo): { problem?: string; times?: number; channels?: number } {
    return axesCheck(this.ctx.viewer.layerTransform?.(layer.name)?.input, this.saved.where === "browser");
  }

  /**
   * How many channels and time points the image has, on a computer: as the
   * session says once loaded, else as Neuroglancer reads its axes;
   * undefined when it has one of each (nothing to choose).
   */
  private volumeCounts(layer: LayerInfo): { channels: number; times: number } | undefined {
    if (this.saved.where === "browser") return undefined;
    const axes = this.axesOf(layer);
    const src = this.sourceOf(layer);
    const known = src === undefined ? undefined : this.counts.get(src);
    const counts = known ?? { channels: axes.channels ?? 1, times: axes.times ?? 1 };
    return counts.channels > 1 || counts.times > 1 ? counts : undefined;
  }

  /** The channel and time point to render of the image: as chosen, within what it has. */
  private volumeAt(layer: LayerInfo): { channel: number; time: number } {
    const src = this.sourceOf(layer);
    const at = src === undefined ? undefined : this.saved.volumeAt[src];
    const n = this.volumeCounts(layer);
    if (at === undefined || n === undefined) return { channel: 0, time: 0 };
    return { channel: Math.min(at.channel, n.channels - 1), time: Math.min(at.time, n.times - 1) };
  }

  /** Renders another channel or time point of the image: one undo step, and a new session (the computer loads one of each per session). */
  private setVolumeAt(layer: LayerInfo, change: Partial<{ channel: number; time: number }>): void {
    const src = this.sourceOf(layer);
    if (src === undefined) return;
    const next = { ...this.volumeAt(layer), ...change };
    this.save((x) => (x.volumeAt[src] = next));
    this.update();
  }

  // ------------------------------------------------------------------ service
  /** Paired hosts whose runner runs the render service. */
  private renderHosts() {
    return this.ctx.hosts.list().filter((h) => h.info?.services?.render !== undefined);
  }

  /** The chosen computer, else the one Compute picks with the render service ready; undefined when none is paired. */
  private link(): Link | undefined {
    const h = (this.host.name ? this.ctx.hosts.get(this.host.name) : undefined) ?? this.ctx.hosts.pick({ service: "render" });
    return h === undefined ? undefined : hostLink(h.name, h.address, (path, init) => h.fetch(path, init));
  }

  /** Connects so far; the one under way (an answer to an earlier one, another computer chosen meanwhile, is dropped). */
  private connects = 0;
  private connecting: number | undefined;
  /** Why the chosen computer cannot render ("" when it can), shown while rendering on a computer. */
  private connectProblem = "";

  private async connect(): Promise<void> {
    const n = ++this.connects;
    this.connecting = n;
    // The session on the computer used until now goes first (with its GPU memory), through the service it was opened on.
    this.closeSession();
    const link = this.link();
    const service = link === undefined ? undefined : new RenderService(link);
    this.service = service;
    this.serviceInfo = undefined;
    this.problem = "";
    this.connectProblem = "";
    this.statusUpdate?.();
    let info: ServiceInfo | undefined;
    let presets: PresetInfo[] | undefined;
    let problem = "";
    try {
      if (service === undefined) throw new Error(NO_HOST);
      info = await service.info(AbortSignal.timeout(8000));
      presets = await service.presets();
    } catch (e) {
      problem = service === undefined ? NO_HOST : `No render service on ${service.link.label}: ${(e as Error).message}`;
    }
    if (n !== this.connects || this.disposed) return;
    this.connecting = undefined;
    this.serviceInfo = info;
    this.connectProblem = problem;
    if (presets !== undefined) {
      this.presets = presets;
      if (!this.saved.preset && presets.length > 0) this.saved.preset = presets[0].name;
    }
    this.sessionKey = "";
    this.update();
    this.panelUpdate?.();
    if (service !== undefined && info !== undefined) this.resumeJobs(service);
  }

  /** Reads the computer's /info again, quietly (its budget in use and its queue, for the Remote card); an error leaves what was shown. */
  private async refreshInfo(service = this.service): Promise<void> {
    if (service === undefined || service !== this.service || this.serviceInfo === undefined) return;
    try {
      const info = await service.info(AbortSignal.timeout(8000));
      if (service !== this.service || this.serviceInfo === undefined || this.disposed) return;
      this.serviceInfo = info;
      this.panelUpdate?.();
    } catch {
      // Not answering for a moment: the frame loop and Reconnect say so, not this.
    }
  }

  /** Multiscale switched on here (in this browser, rendering). */
  private msWanted(): boolean {
    return this.saved.on && this.saved.multiscale && this.saved.where === "browser";
  }

  /**
   * Who draws multiscale: WebGPU's picture when it is drawn at rest (it chooses the levels for its view; the object
   * then draws its one level, its pool given back, so the bricks are held on the GPU once), else the object.
   */
  private msRoute(): void {
    const wanted = this.msWanted();
    const webgpu = wanted && this.saved.restPicture && this.local?.ready === true;
    this.live.multiscale = wanted && !webgpu;
    this.live.plansMultiscale = !webgpu;
    this.local?.setMultiscale(webgpu);
    multiscale.surface = this.saved.msSurface;
    multiscale.complete = this.saved.msComplete;
    if (wanted) multiscale.setPoolLayers(poolLayersFor(this.saved.msGpuGb * 1e9));
    // The reads follow the pool held (a GPU that refused the size asked holds less).
    multiscale.downloadBudget = READ_PER_GPU_BYTE * multiscale.poolLayers * POOL_LAYER_BYTES;
    if (!wanted) multiscale.clear();
  }

  private update(): void {
    this.watchObjects();
    this.msRoute();
    const found = this.target();
    const browser = this.saved.where === "browser";
    this.hideTracedDrawing();
    // An image whose axes it cannot render (2-D; time or channels in this browser) is not opened.
    const target = found !== undefined && this.axesOf(found).problem === undefined ? found : undefined;
    if (!this.saved.on || target === undefined || (!browser && this.serviceInfo === undefined)) {
      this.syncShapes();
      this.handle?.dispose();
      this.handle = undefined;
      this.handleLayer = undefined;
      this.drawer.set(undefined);
      if (!this.saved.on || target === undefined) {
        this.closeSession();
        this.closeLocal();
        this.live.close();
        this.surfaceLayout = undefined;
        this.surfacesWanted = "";
      }
      this.panelUpdate?.();
      return;
    }
    // Drawn in the 3-D view with a layer Neuroglancer draws: a hidden layer's drawing (and so the render) is skipped.
    const host = [target, ...this.renderedLayers()].find((l) => l.visible) ?? this.ctx.viewer.layers().find((l) => l.visible) ?? target;
    if (this.handleLayer !== host.name) {
      this.handle?.dispose();
      this.handleLayer = host.name;
      this.handle = this.ctx.viewer.draw3d(host.name, {
        draw: (frame) => this.drawer.draw(frame),
        isReady: () => this.drawer.isReady(),
        dispose: () => undefined,
      });
    }
    if (browser) {
      this.closeSession();
      // Several images, or a Zarr Vectors layer's points (a volume of small spheres): drawn together as one volume,
      // each read here (this browser's path tracer takes one image).
      // (A segmentation with no segment chosen has nothing to draw.)
      const layers = this.renderedLayers().filter((l) => this.axesOf(l).problem === undefined && this.sourceOf(l) !== undefined);
      const clouds = layers.filter((l) => this.isVectors(l));
      for (const name of [...this.points.keys()]) if (!clouds.some((l) => l.name === name)) this.points.delete(name);
      this.rebuildSurfaces(clouds);
      const images = layers.filter((l) => !this.isVectors(l));
      // (Multiscale: WebGPU's picture takes it too; without WebGPU, ensureLocal falls back to the object's reader.)
      if (images.length === 1 && clouds.length > 0) {
        // One image and geometry: the image as the object and in WebGPU's picture at rest, the geometry traced in both.
        void this.ensureLocal(images[0]);
        for (const l of clouds) this.ensurePoints(l, clouds.length);
      } else if (layers.length > 1 || clouds.length > 0) {
        this.closeLocal();
        // The images read as volumes; the geometry layers traced as surfaces.
        void this.live.open(layers.filter((l) => !this.isVectors(l)).map((l) => this.sourceOf(l)!), this.saved.objectVoxels);
        for (const l of clouds) this.ensurePoints(l, clouds.length);
      } else void this.ensureLocal(target);
      // The geometry layers now being read: Neuroglancer's drawing of them hidden at once, so it reads them no more.
      this.hideTracedDrawing();
    } else {
      this.closeLocal();
      void this.ensureSession(target);
      // The live image reads the image in this browser too: one it could render here (one channel and time point).
      // Not while objects are drawn: the computer's picture of them is what the view shows.
      if (this.objectsSpec() !== undefined) this.live.close();
      else if (axesCheck(this.ctx.viewer.layerTransform?.(target.name)?.input, true).problem === undefined) void this.live.open(this.sourceOf(target)!, this.saved.objectVoxels);
      else this.live.close();
    }
    this.handle?.redraw();
    this.panelUpdate?.();
  }

  /** The layers whose own drawing is hidden while their points are drawn here. */
  private pointsHidden = new Set<string>();

  /** Hides Neuroglancer's own drawing of the geometry layers traced in this browser (see `update`). */
  private hideTracedDrawing(): void {
    // Geometry traced here: Neuroglancer's own drawing of each layer hidden from when it is read here (Neuroglancer then
    // reads nothing): drawn by both, the same meshes were downloaded twice at once and each read waited on the other's
    // (MICrONS cells: 300 requests of Neuroglancer's beside these). Shown again where every part of the read failed.
    const drawnPoints = this.saved.on && this.saved.where === "browser"
      ? this.renderedLayers().filter((l) => {
          if (!this.isVectors(l)) return false;
          const entry = this.points.get(l.name);
          return entry !== undefined && entry.parts.size > 0 && [...entry.parts.values()].some((p) => !p.failed);
        })
      : [];
    this.hidePointsDrawing(new Set(drawnPoints.map((l) => l.name)));
  }

  private hidePointsDrawing(names: Set<string>): void {
    for (const name of this.pointsHidden) if (!names.has(name)) this.ctx.viewer.hideLayerDrawing(name, false);
    for (const name of names) if (!this.pointsHidden.has(name)) this.ctx.viewer.hideLayerDrawing(name, true);
    this.pointsHidden = new Set(names);
  }

  /** Geometry layers read in this browser, by layer: their parts (a segment's mesh each, or the layer whole). */
  private readonly points = new Map<string, PointsEntry>();
  /** The surfaces traced now: each layer's objects (from `offset`), their segments or colours. */
  private surfaceLayout: { key: string; layers: { name: string; offset: number; objectCount: number; ids?: bigint[]; colours?: Float32Array; groups?: { group: number; stored?: number }[]; serials: number[] }[] } | undefined;
  private surfacesWanted = "";
  /** A still made in this browser reads the geometry at this budget meanwhile (as a render computer's stills read finer). */
  private stillBudget: number | undefined;
  /** Parts are read one at a time (a reader each, one after another). */
  private reading: Promise<void> = Promise.resolve();

  /**
   * Reads a geometry layer for the path tracer, in parts: a segmentation's chosen segments' meshes each its own (so
   * choosing another reads only it), a Zarr Vectors layer whole. Each part at the finest level within its share of
   * the budget (`layers`: how many layers share it; a layer's share split between its segments).
   */
  private ensurePoints(layer: LayerInfo, layers: number): void {
    const look = this.lookOf(layer);
    // (A still made here reads finer: stillBudget.)
    const budget = (this.stillBudget ?? this.saved.geometryBudget) / Math.max(1, Math.min(layers, GEO_LAYERS));
    let entry = this.points.get(layer.name);
    if (entry === undefined) {
      entry = { parts: new Map(), wanted: [], text: "Object: reading the geometry" };
      this.points.set(layer.name, entry);
    }
    entry.placement = this.placementOf(layer);
    entry.look = look;
    const meshes = parseMeshStoreUrl(this.meshStoreOf(layer) ?? "");
    // Each part: its store, and what it is read for (a mesh's level within its share; a store's colours and budget).
    const wanted: { key: string; store: string; readFor: (part: Part) => string; budget: number; look: ColourByLook | undefined; level?: number; chunks?: string[] }[] = [];
    if (meshes !== undefined) {
      // At first each at its coarsest (a few pieces: its levels and bounds, and a first look); once every segment's
      // levels are known, levels shared out between them (allocateLevels, two triangles a vertex), or with the camera
      // at rest at once its chunks by distance. Each segment's pieces are kept (part.cache), so no stage reads again
      // what one before it read.
      const share = budget / Math.max(1, meshes.ids.length);
      const known = meshes.ids.map((id) => entry!.parts.get(String(id))?.read);
      const levels = known.every((r) => r !== undefined) ? allocateLevels(known as GeometryRead[], budget / 2) : undefined;
      meshes.ids.forEach((id, i) => {
        // A mesh's key: the level it reads (its key once read: the level it read); with its levels shared out and
        // the camera at rest, its chunks by distance within that level's vertices (geometry/lod.ts).
        const level = levels?.[i];
        const r = known[i];
        const eye = r && level !== undefined ? this.eyeInStore(r, entry!.placement) : undefined;
        const chunks = r && eye && level !== undefined ? lodChunks(r.levels, r.bounds.lower, r.bounds.upper, eye, r.levels[level].vertexCount ?? Infinity) : undefined;
        const readFor = () => (chunks ? `lod ${chunks.length} ${hashText(chunks.join(","))}` : level !== undefined ? String(level) : r ? String(r.level) : "coarsest");
        wanted.push({ key: String(id), store: meshStoreUrl(meshes.volume, [id]), readFor, budget: share, look: undefined, level: level ?? (r ? r.level : COARSEST), chunks });
      });
    } else {
      const store = storeUrlOfSource(layer.sources[0] ?? "") ?? zarrVectorsStore(layer.sources[0])!;
      // Read again for another attribute (the groups' or their colours'); not for the groups shown or how coloured.
      const g = look?.by === "group" ? look.group : undefined;
      const base = JSON.stringify([store, g ? [g.attribute, g.colours === "stored" ? (g.colorAttribute ?? null) : null] : null, budget]);
      // A mesh store, once read and with the camera at rest: its chunks by distance across its levels, within the
      // budget's vertices (two triangles a vertex), as a large segment's are. (Not points or lines: mixed levels
      // would change their density, and so their size, across the view.)
      const r = entry.parts.get("")?.read;
      const eye = r?.kind === "meshes" ? this.eyeInStore(r, entry.placement) : undefined;
      const chunks = r && eye ? lodChunks(r.levels, r.bounds.lower, r.bounds.upper, eye, budget / 2) : undefined;
      const readFor = () => (chunks ? `lod ${chunks.length} ${hashText(base + chunks.join(","))}` : base);
      wanted.push({ key: "", store, readFor, budget, look, chunks });
    }
    entry.wanted = wanted.map((w) => w.key);
    for (const k of [...entry.parts.keys()]) if (!entry.wanted.includes(k)) entry.parts.delete(k);
    for (const w of wanted) {
      let part = entry.parts.get(w.key);
      if (part === undefined) {
        part = { readKey: "", wantKey: "" };
        entry.parts.set(w.key, part);
      }
      const want = w.readFor(part);
      if (part.readKey === want || part.wantKey === want) continue;
      part.wantKey = want;
      this.readPart(layer.name, entry, part, w.store, w.look, w.budget, meshes !== undefined || w.chunks !== undefined, w.level, w.chunks);
    }
    this.statusUpdate?.();
  }

  /** Reads one part (after the parts before it), unless it is no longer wanted by then. */
  private readPart(name: string, entry: PointsEntry, part: Part, store: string, look: ColourByLook | undefined, budget: number, mesh: boolean, level?: number, chunks?: string[]): void {
    const key = part.wantKey;
    const stale = () => this.points.get(name) !== entry || ![...entry.parts.values()].includes(part) || part.wantKey !== key;
    this.problem = "";
    this.reading = this.reading.then(async () => {
      if (stale()) return;
      const say = (text: string) => {
        if (stale()) return;
        entry.text = `Object: ${text}`;
        this.statusUpdate?.();
      };
      try {
        // A mesh's chunks kept from read to read: another choice of them reads only those it lacks.
        if (mesh) part.cache ??= new Map();
        const read = await readGeometry(store, look, budget, say, stale, level, part.cache ? { keys: chunks, cache: part.cache } : undefined);
        if (stale()) return;
        part.read = read;
        // A mesh's key is the level it read; a store's, what it was read for.
        part.readKey = mesh && !key.startsWith("lod ") ? String(read.level) : key;
        part.wantKey = part.readKey;
        part.failed = false;
        const done = [...entry.parts.values()].filter((p) => p.read).length;
        entry.text = `Object: level ${read.level}${entry.wanted.length > 1 ? `, ${done} of ${entry.wanted.length} segments read` : `, ${read.count.toLocaleString()} ${read.kind === "meshes" ? "triangles" : read.kind === "lines" ? "segments" : "points"}`}`;
        this.update();
      } catch (e) {
        if (stale() || (e as Error).message === "stale") return;
        part.failed = true;
        part.wantKey = "";
        this.problem = `The geometry of ${name} could not be read: ${(e as Error).message}`;
        this.statusUpdate?.();
      }
    });
  }

  /**
   * Whether the geometry drawn in this browser is still being chosen and read: a part read for something other than
   * it is wanted for, or meshes read before the camera has rested to choose their chunks by distance.
   */
  private geometrySettling(): boolean {
    if (this.saved.where !== "browser") return false;
    let meshes = false;
    for (const entry of this.points.values())
      for (const part of entry.parts.values()) {
        if (part.failed) continue;
        if (part.read === undefined || part.wantKey !== part.readKey) return true;
        if (part.read.kind === "meshes") meshes = true;
      }
    return meshes && this.lodEye === undefined;
  }

  /** The camera where geometry was last chosen by distance (world); a rest far enough from it chooses again. */
  private lodEye: number[] | undefined;

  /** The camera at rest (`frame`) far enough from where meshes' chunks were chosen: choose them again. */
  private lodCheck(frame: Frame3d): void {
    const e = Array.from({ length: 4 }, (_, r) => frame.invViewProjection[8 + r]);
    if (Math.abs(e[3]) < 1e-12) return;
    const eye = [e[0] / e[3], e[1] / e[3], e[2] / e[3]];
    const at = Math.hypot(...eye.map((v, k) => v - frame.position[k]));
    if (this.lodEye !== undefined && Math.hypot(...eye.map((v, k) => v - this.lodEye![k])) < 0.2 * at) return;
    if (![...this.points.values()].some((p) => p.wanted.length > 1 || [...p.parts.values()].some((x) => x.read?.kind === "meshes"))) return;
    this.lodEye = eye;
    this.update();
  }

  /** The camera (lodEye) in a read's store coordinates, as its layer places it. */
  private eyeInStore(read: GeometryRead, placement: ArrayLike<number> | undefined): number[] | undefined {
    const eye = this.lodEye;
    const wfp = this.lastSpec?.world_from_physical;
    if (eye === undefined) return undefined;
    const fromWorld = invert(mul(wfp ? rowMajor(wfp) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], toMmOf(read, placement)));
    return [0, 1, 2].map((r) => fromWorld[4 * r] * eye[0] + fromWorld[4 * r + 1] * eye[1] + fromWorld[4 * r + 2] * eye[2] + fromWorld[4 * r + 3]);
  }

  /** A geometry layer's kind, as read. */
  private geometryKind(name: string): GeometryRead["kind"] | undefined {
    return [...(this.points.get(name)?.parts.values() ?? [])].find((p) => p.read)?.read?.kind;
  }

  /**
   * The surfaces traced: the parts of the layers drawn (`layers`, in order, at most GEO_LAYERS), each built into its
   * own block (in a worker) when it is read, sized or placed anew; the blocks packed under one tree once every part
   * wanted has one, the surfaces drawn before kept until then. None when no geometry is drawn.
   */
  private rebuildSurfaces(layers: LayerInfo[]): void {
    const drawn: { l: LayerInfo; parts: Part[] }[] = [];
    let ready = true;
    for (const l of layers) {
      const e = this.points.get(l.name);
      if (e === undefined || drawn.length >= GEO_LAYERS) continue;
      const size = this.saved.looks[l.name]?.size ?? 1;
      const parts: Part[] = [];
      for (const k of e.wanted) {
        const part = e.parts.get(k);
        if (part === undefined || part.failed) continue;
        if (part.read) this.buildPart(l.name, e, part, size);
        if (part.done === undefined) ready = false;
        parts.push(part);
      }
      drawn.push({ l, parts });
    }
    if (!ready) return;
    const key = JSON.stringify(drawn.map((x) => [x.l.name, x.parts.map((p) => p.done!.serial)]));
    if (key === this.surfacesWanted) return;
    this.surfacesWanted = key;
    const blocks = drawn.flatMap((x) => x.parts.map((p) => p.done!));
    if (blocks.length === 0) {
      this.surfaceLayout = undefined;
      this.live.putSurfaces(undefined);
      return;
    }
    const total = blocks.reduce((n, b) => n + b.block.n, 0);
    if (total > GEO_MAX) {
      this.problem = `Too much geometry to trace here: ${total.toLocaleString()} primitives (at most ${GEO_MAX.toLocaleString()}).`;
      this.statusUpdate?.();
      return;
    }
    // Each layer's objects after the layers' before; each part's after its layer's parts' before.
    const placed: { block: Block; objectBase: number }[] = [];
    let base = 0;
    const layout = drawn.map(({ l, parts }) => {
      const offset = base;
      const ids: bigint[] = [];
      const colours: number[] = [];
      const groups: { group: number; stored?: number }[] = [];
      let byId = true, byGroup = true;
      for (const p of parts) {
        const d = p.done!;
        placed.push({ block: d.block, objectBase: base });
        base += d.block.objectCount;
        if (d.ids) ids.push(...d.ids);
        else byId = false;
        if (d.groups) groups.push(...d.groups);
        else byGroup = false;
        if (d.colours) colours.push(...d.colours);
      }
      return { name: l.name, offset, objectCount: base - offset, ...(byId ? { ids } : { colours: new Float32Array(colours) }), ...(byGroup && !byId ? { groups } : {}), serials: parts.map((p) => p.done!.serial) };
    });
    const started = performance.now();
    const s = packSurfaces(placed, base);
    const ms = Math.round(performance.now() - started);
    this.surfaceLayout = { key, layers: layout };
    const mb = Math.round(geoBytes(s) / 1e6);
    this.live.putSurfaces(s, `Surfaces: ${total.toLocaleString()} primitives, ${base.toLocaleString()} object${base === 1 ? "" : "s"} in ${blocks.length} block${blocks.length === 1 ? "" : "s"} (${mb} MB; joined in ${ms} ms)`);
    this.update();
  }

  /** A part's primitives (at `size`, placed as its layer is) and their block, built in the background when they change. */
  private buildPart(name: string, entry: PointsEntry, part: Part, size: number): void {
    const read = part.read!;
    const key = JSON.stringify([part.readKey, read.level, size, entry.placement ? Array.from(entry.placement) : null]);
    if (part.building === key || part.done?.key === key) return;
    part.building = key;
    const g = layerGeometry(read, toMmOf(read, entry.placement), entry.look, size, (id) => this.ctx.viewer.segmentColour(name, id));
    if (entry.wanted.length <= 1) entry.text = `Object: level ${read.level}, ${g.text}`;
    void buildBlockAsync({ primitives: g.prims, objectCount: g.objectCount }).then(
      (block) => {
        if (part.building !== key) return;
        part.building = undefined;
        part.done = { key, block, serial: ++geometrySerial, ...(g.ids ? { ids: g.ids } : {}), ...(g.colours ? { colours: g.colours } : {}), ...(g.groups ? { groups: g.groups } : {}) };
        this.update();
      },
      (e: Error) => {
        if (part.building !== key) return;
        part.building = undefined;
        part.failed = true;
        this.problem = `The surfaces could not be built: ${e.message}`;
        this.statusUpdate?.();
      },
    );
  }

  /** The surfaces' look for a frame: each object's colour (its segment's) and layer, each layer's cuts, its segments' picks. */
  private surfacesLook(frame: Frame3d): LiveLook["geometry"] {
    const layout = this.surfaceLayout;
    const s = this.live.heldSurfaces;
    if (layout === undefined || s === undefined) return undefined;
    const colours = new Float32Array(4 * s.objectCount);
    const keyParts: unknown[] = [];
    const picks: { base: number; first: number; count: number }[] = [];
    const layers = layout.layers.map((x, li) => {
      const layer = this.ctx.viewer.layers().find((l) => l.name === x.name);
      // Grouped points and lines: their groups as the layer's Vertex colour has them now (those not shown hidden).
      const look = x.groups && layer ? groupColours(this.lookOf(layer)) : undefined;
      for (let i = 0; i < x.objectCount; ++i) {
        // A mesh's segments as the layer colours them now; points' and lines' groups likewise; else as coloured.
        const g = x.groups?.[i];
        const c = x.ids ? (this.ctx.viewer.segmentColour(x.name, x.ids[i]) ?? [0.8, 0.8, 0.8]) : look && g ? look.colour(g.group, g.stored) : x.colours!.subarray(3 * i, 3 * i + 3);
        const shown = layer !== undefined && (look === undefined || g === undefined || look.shows(g.group));
        colours.set([c[0], c[1], c[2], shown ? li + 1 : 0], 4 * (x.offset + i));
      }
      keyParts.push(x.ids || x.groups ? Array.from(colours.subarray(4 * x.offset, 4 * (x.offset + x.objectCount))) : [x.serials, layer !== undefined]);
      // Segments picked as Neuroglancer's meshes are: under the mouse, and selected by a double-click.
      picks.push({ base: x.ids && layer ? (frame.registerPicks?.(x.name, x.ids) ?? 0) : 0, first: x.offset, count: x.objectCount });
      const { clips } = layer ? this.drawnCuts(layer, frame) : { clips: [] };
      return { clips, crop: null, material: this.surfaceOf(x.name), cap: this.saved.looks[x.name]?.capCuts ?? true };
    });
    return { colours, key: JSON.stringify([layout.key, keyParts]), layers, exposure: this.moment?.exposure ?? this.saved.exposure, picks };
  }

  /** A geometry layer's surfaces' material: its own, else the default's. */
  private surfaceOf(name: string): SurfaceMaterial {
    return { ...DEFAULT_SURFACE, ...(this.saved.looks[name]?.surface ?? {}) };
  }

  /** The layers that can be objects: precomputed segmentations (their chosen segments) and Zarr Vectors stores (their geometry). */
  private objectLayers(): LayerInfo[] {
    return this.ctx.viewer.layers().filter((l) => zarrVectorsStore(l.sources[0]) !== undefined || (l.type === "segmentation" && /^precomputed:\/\//i.test(l.sources[0]?.trim() ?? "")));
  }

  /** The layer whose objects are drawn: the one named, else the first. */
  private objectsLayer(): LayerInfo | undefined {
    const layers = this.objectLayers();
    return layers.find((l) => l.name === this.saved.objects.layer) ?? layers[0];
  }

  /** The objects a session is opened with: the objects layer's chosen segments (the first 64), on a render computer; else undefined. */
  private objectsSpec(): ObjectsSpec | undefined {
    const o = this.saved.objects;
    // A Zarr Vectors layer alone (no image) is always drawn: it is the scene.
    const alone = this.vectorsAlone();
    if ((!o.on && alone === undefined) || this.saved.where !== "host") return undefined;
    const layer = alone ?? this.objectsLayer();
    const store = layer ? zarrVectorsStore(layer.sources[0]) : undefined;
    if (store !== undefined) {
      // The attributes the layer is coloured by, read with its geometry (another attribute opens the session again).
      const attributes = lookAttributes(this.lookOf(layer!));
      return { url: store, store: "zarr-vectors", vertices: Math.round(o.budget / 75), ...(attributes.length > 0 ? { attributes } : {}) };
    }
    const url = layer ? renderSource(layer.sources[0]) : undefined;
    if (layer === undefined || url === undefined || !url.startsWith("precomputed://")) return undefined;
    const seen = this.ctx.viewer.visibleSegments(layer.name);
    if (seen === undefined || seen.all || seen.size === 0) return undefined;
    const ids = Array.from(seen.ids().slice(0, MAX_OBJECTS), (x) => x.toString()).sort();
    // The meshes piece by piece, each at the level the render computer's view needs (as this browser draws them).
    return { url, ids, lod: "auto", budget: o.budget, inside: o.inside };
  }

  /** How the objects are drawn in a view: shown, surfaces, the image within them, its tint, and each segment's colour as Neuroglancer colours it. */
  private objectsView(): ViewSpec["objects"] {
    const spec = this.objectsSpec();
    const layer = this.vectorsAlone() ?? this.objectsLayer();
    if (spec === undefined || layer === undefined) return { show: false };
    const o = this.saved.objects;
    if (spec.store === "zarr-vectors") {
      // Coloured as the layer is: by a group (the groups not chosen hidden) or an attribute through its map and window.
      const look = this.lookOf(layer);
      const colour = look?.by === "group" && look.group !== undefined
        ? { by: "group", group: look.group }
        : look?.by === "attribute" && look.attribute !== undefined
          ? { by: "attribute", attribute: look.attribute, lut: colormapSamples(look.colormap ?? "viridis", 32) ?? colormapSamples("viridis", 32), low: look.low ?? look.range?.[0], high: look.high ?? look.range?.[1], hideOutside: look.hideOutside === true }
          : undefined;
      return { show: true, surface: 1, image: false, mix: 0, ...(colour !== undefined ? { colour } : {}) };
    }
    const colors = Object.fromEntries((spec.ids ?? []).map((id): [string, [number, number, number]] => [id, this.ctx.viewer.segmentColour(layer.name, BigInt(id)) ?? [0.85, 0.6, 0.45]]));
    return { show: true, surface: o.surface, image: o.image, mix: o.mix, colors };
  }

  /** Follows the objects layer's chosen segments: another choice opens the session again with them. */
  private objectsWatch: { layer: string; off: () => void } | undefined;
  private watchObjects(): void {
    const name = this.saved.objects.on ? this.objectsLayer()?.name : undefined;
    if (name === this.objectsWatch?.layer) return;
    this.objectsWatch?.off();
    this.objectsWatch = name === undefined ? undefined : { layer: name, off: this.ctx.viewer.onSegmentsChanged(name, () => this.update()) };
  }

  /** The chosen preset's domain ("percentile", "data" or "window"), as far as the page knows it. */
  private presetDomain(layer = this.edited()): string | undefined {
    const s = this.saved;
    const name = this.presetName(layer);
    const custom = s.customPresets.find((p) => p.name === name) as { domain?: unknown } | undefined;
    const d = custom?.domain ?? (s.where === "browser" ? LOCAL_PRESETS.find((p) => p.name === name)?.domain : this.presets.find((p) => p.name === name)?.domain);
    return typeof d === "string" ? d : undefined;
  }

  /** Where a preset's colours came from: the photographs it lists (with their authors and licences). */
  private references(): { title: string; page?: string; author: string; licence: string }[] {
    const list = (this.saved.where === "browser" ? LOCAL_PRESETS : this.presets) as unknown as Record<string, unknown>[];
    const name = this.presetName();
    const info = list.find((p) => p.name === name);
    const refs = Array.isArray(info?.reference) ? (info!.reference as { title?: string; page?: string; author?: string; licence?: string }[]) : [];
    return refs.map((r) => ({ title: (r.title ?? "a photograph").replace(/^File:/, ""), page: safeHref(r.page), author: r.author ?? "unknown", licence: r.licence ?? "" }));
  }

  /**
   * The chosen preset at this image's data values (its window, percentiles or histogram matching placed):
   * what the editor shows. On a computer, as the host resolves it; in this browser, from the level held here.
   */
  private resolved: { key: string; preset: Record<string, unknown> } | undefined;
  private editor: ColourmapEditor | undefined;

  private presetRequest(): { key: string; preset: string | Record<string, unknown>; overrides: Record<string, unknown> } | undefined {
    const s = this.saved;
    const edited = this.edited();
    const src = edited ? this.sourceOf(edited) : undefined;
    const browser = s.where === "browser";
    const level = src !== undefined ? this.live.levelOf(src) : undefined;
    // On a computer, the session is the first image's: its editor is for that one only.
    if (src === undefined || (browser ? level === undefined : this.session?.status !== "ready" || edited?.name !== this.target()?.name)) return undefined;
    const name = this.presetName(edited);
    const preset = (s.customPresets.find((p) => p.name === name) as Record<string, unknown> | undefined) ?? (name || "HiP-CT brain");
    const overrides: Record<string, unknown> = s.windows[imageKey(src)] && this.presetDomain() === "window" ? { window: s.windows[imageKey(src)] } : {};
    const on = browser ? ["browser", src, level!.path] : [this.session!.id];
    return { key: JSON.stringify([...on, preset, overrides]), preset, overrides };
  }

  /** Places the chosen preset's stops on this image's values (when that may have changed): the host does, or this browser from its level. */
  private async resolvePreset(): Promise<void> {
    const r = this.presetRequest();
    if (r === undefined || this.resolved?.key === r.key) return;
    const edited = this.edited();
    const level = edited ? this.live.levelOf(this.sourceOf(edited) ?? "") : undefined;
    if (this.saved.where === "browser" && level !== undefined) {
      const base = typeof r.preset === "object" ? r.preset : (LOCAL_PRESETS.find((p) => p.name === r.preset) ?? LOCAL_PRESETS[0]);
      this.resolved = { key: r.key, preset: levelResolved({ ...base, ...r.overrides } as unknown as LevelPreset, level) as unknown as Record<string, unknown> };
      this.panelUpdate?.();
      this.lastKey = "";
      this.handle?.redraw();
      return;
    }
    if (!this.service) return;
    try {
      const preset = await this.service.resolve(this.session!.id, r.preset, r.overrides);
      this.resolved = { key: r.key, preset };
      this.panelUpdate?.();
      this.lastKey = "";
      this.handle?.redraw();
    } catch {
      // An older host without /resolve: no editor.
    }
  }

  private currentTuning(): { src: string; tuning: Tuning } | undefined {
    const edited = this.edited();
    const src = edited ? this.sourceOf(edited) : undefined;
    if (src === undefined) return undefined;
    return { src: imageKey(src), tuning: this.saved.tunings[imageKey(src)] ?? { shift: 0, scale: 1 } };
  }

  /** The stops the editor shows (on the colourmap's axis: as tuned for this image, or as resolved, then shifted and
   * compressed), the histogram's warp, and the stops at the image's values (through the warp): what is sent. */
  private editedStops(): { stops: DataStop[]; base: DataStop[]; centre: number; warp: WarpPoint[]; data: DataStop[] } | undefined {
    const r = this.presetRequest();
    if (!this.resolved || r === undefined || this.resolved.key !== r.key) return undefined;
    return tuneStops((this.resolved.preset.stops as DataStop[]) ?? [], this.currentTuning()?.tuning, this.histogram());
  }

  /** The preset as tuned for this image (whole, at data values), when it is tuned; else undefined. */
  private tunedPreset(): Record<string, unknown> | undefined {
    if (!isTuned(this.currentTuning()?.tuning)) return undefined;
    const e = this.editedStops();
    if (!e || !this.resolved) return undefined;
    // Without what only describes it (photographs, measured colours): it goes with every view.
    const { reference: _r, measured: _m, histogram: _h, design_scan: _d, ...rest } = this.resolved.preset;
    return { ...rest, stops: e.data, domain: "data", window: null, histogram: null };
  }

  /** The image's histogram for the editor: the host's, or in this browser the level held here's. */
  private histogram(): { lo: number; hi: number; counts: number[] } | undefined {
    if (this.saved.where !== "browser") return (this.session?.volume as { histogram?: { lo: number; hi: number; counts: number[] } } | undefined)?.histogram;
    const edited = this.edited();
    const level = edited ? this.live.levelOf(this.sourceOf(edited) ?? "") : undefined;
    return level === undefined ? undefined : this.histogramOf(level);
  }

  /** A level's histogram, worked out once. */
  private readonly histograms = new WeakMap<Level8, { lo: number; hi: number; counts: number[] }>();
  private histogramOf(level: Level8): { lo: number; hi: number; counts: number[] } {
    let h = this.histograms.get(level);
    if (h === undefined) this.histograms.set(level, (h = levelHistogram(level)));
    return h;
  }

  /** The editor's canvas and its histogram: shown again from the state (not while a point is dragged). */
  private editorUpdate: (() => void) | undefined;

  /** The colourmap editor for the image now (made once, kept). */
  private colourmapEditor(): ColourmapEditor {
    // Each change shown and rendered while it is made, kept (one undo step) once it is done.
    this.editor ??= new ColourmapEditor({
      // Edits are kept unshifted, so shift and compression stay apart from them.
      stops: (base, final) => this.tune((n) => (n.stops = base), !final),
      map: (shift, scale, final) => this.tune((n) => Object.assign(n, { shift, scale }), !final),
      warp: (warp, final) => this.tune((n) => (n.warp = warp), !final),
    });
    return this.editor;
  }

  /** The width of the colourmap's visible range (data values): what Shift moves it by, as a fraction. */
  private mapWidth(): number {
    const vis = this.editedStops()?.base.filter((x) => x.opacity > 0.01) ?? [];
    return vis.length ? vis[vis.length - 1].value - vis[0].value || 1 : 1;
  }

  /** Changes the tuning of the image now; `preview`: shown and rendered while a slider is dragged, not yet saved. */
  private tune(f: (t: Tuning) => void, preview = false): void {
    const cur = this.currentTuning();
    if (!cur) return;
    const edit = (x: Saved) => {
      const n = { ...(x.tunings[cur.src] ?? { shift: 0, scale: 1 }) };
      f(n);
      x.tunings[cur.src] = n;
    };
    if (preview) this.preview(edit);
    else this.save(edit);
    this.editorUpdate?.();
  }

  /** A change previewed while a slider is dragged: the view renders it, nothing is saved (no undo step) until it is let go. */
  private preview(edit: (s: Saved) => void): void {
    edit(this.saved);
    this.handle?.redraw();
    this.syncShapes();
  }

  // ------------------------------------------------- crops and cuts in the views

  /**
   * A point in display coordinates (the 3-D view's dimensions) in global ones, the other dimensions at
   * the position; or a direction (`vector`), 0 along the others.
   */
  private toGlobal(d: ArrayLike<number>, names: readonly string[], vector = false): number[] {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, unknown>; position?: number[] };
    const global = Object.keys(ng.dimensions ?? {});
    const out = vector ? global.map(() => 0) : (ng.position ?? []).slice();
    names.forEach((n, i) => {
      const k = global.indexOf(n);
      if (k >= 0 && i < 3) out[k] = d[i];
    });
    return out;
  }

  private toDisplay(g: ArrayLike<number>, names: readonly string[]): [number, number, number] {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, unknown> };
    const global = Object.keys(ng.dimensions ?? {});
    return [0, 1, 2].map((i) => g[global.indexOf(names[i])] ?? 0) as [number, number, number];
  }

  /** The image whose crops the panel and the views show (its own, beside all layers'): the one selected, else the first rendered. */
  private cropLayer(): LayerInfo | undefined {
    const e = this.edited();
    return e !== undefined && this.isImage(e) ? e : this.target();
  }

  /** The scope of the crops a new one is added to: the image's own (all layers' when there is none). */
  private ownScope(): CropScope {
    return this.cropLayer()?.name ?? null;
  }

  /** The planes or boxes the panel and the views show: the image's own, then all layers'. */
  private cropRows(kind: "planes" | "boxes"): { scope: CropScope; i: number }[] {
    const own = this.ownScope();
    const rows: { scope: CropScope; i: number }[] = [];
    if (own !== null) cropsOf(this.saved, own)[kind].forEach((_, i) => rows.push({ scope: own, i }));
    this.saved[kind].forEach((_, i) => rows.push({ scope: null, i }));
    return rows;
  }

  /** An axis plane's scope: all layers' while that is on, else the image's own. */
  private cutScope(i: number): CropScope {
    return this.saved.cuts[i]?.on ? null : this.ownScope();
  }

  /** A box set from fractions of the image shown: its own as they are, all layers' as millimetres; undefined until its level is read. */
  private boxFrom(scope: CropScope, f: { lo: number[]; hi: number[] }): Pick<Crop, "lo" | "hi" | "mm"> | undefined {
    const clamp = (v: number[]) => v.map((x) => Math.min(1, Math.max(0, x))) as [number, number, number];
    if (scope !== null) return { lo: clamp(f.lo), hi: clamp(f.hi) };
    const at = this.placedLevel(this.cropLayer());
    if (at === undefined) return undefined;
    return { ...fractionsToMm(f, at), mm: true };
  }

  /** A box as fractions of the image shown (for its sliders and handles); undefined until the levels are read. */
  private boxShown(scope: CropScope, b: Crop): { lo: number[]; hi: number[] } | undefined {
    const layer = this.cropLayer();
    return layer ? this.boxIn(b, scope, layer) : scope === null ? b : undefined;
  }

  /** Sets a box's ends from fractions of the image shown (a slider, a handle, a card). */
  private setBox(scope: CropScope, i: number, f: { lo: number[]; hi: number[] }, done: boolean): void {
    const patch = this.boxFrom(scope, f);
    if (patch === undefined) return;
    const change = (x: Saved) => editCrops(x, scope, (c) => void (c.boxes[i] = { ...c.boxes[i], ...patch }));
    if (done) this.save(change);
    else this.preview(change);
  }

  /** Takes a copy of a box drawn elsewhere: what is inside it is kept. */
  private takeBox(box: SharedBox): void {
    const frame = this.lastFrame;
    const held = this.saved.on && frame !== undefined ? this.levelFrame(frame) : undefined;
    if (frame === undefined || held === undefined) return void this.ctx.ui.toast("Switch Render on and wait for the image, then use the box.", "error", this.switchOnAction());
    const scope = this.ownScope();
    const list = cropsOf(this.saved, scope).boxes;
    if (list.length >= LIMITS.maxBoxes) return void this.ctx.ui.toast(`An image has ${LIMITS.maxBoxes} boxes at most. Remove one first.`, "error");
    const { lower, upper, turned } = uprightOf(box);
    const [lo, hi] = [lower, upper].map((v) => this.toDisplay(v, frame.dimensions.names));
    const whole = cropToDisplay({ lo: [0, 0, 0], hi: [1, 1, 1] }, held.size, held.axes);
    if (lo.some((v, k) => v >= whole.upper[k] || hi[k] <= whole.lower[k])) return void this.ctx.ui.toast("This box is outside the image. Choose one that overlaps it.", "error");
    const part = displayToCrop(lo, hi, held.size, held.axes);
    this.save((x) => editCrops(x, scope, (c) => void c.boxes.push({ name: box.name, on: true, keep: true, lo: [...part.lo], hi: [...part.hi] })));
    this.syncShapes();
    this.ctx.views.select(shapeId("box", scope, list.length));
    if (turned) this.ctx.ui.toast("The box is turned. A cut lies along the image, so this is the box round it.");
  }

  /** The boxes that cut the image shown, for the other tools. */
  private sharedBoxes(): SharedBox[] {
    const frame = this.lastFrame;
    const held = frame && this.levelFrame(frame);
    if (frame === undefined || held === undefined) return [];
    const { names } = frame.dimensions;
    const global = Object.keys((this.ctx.viewer.getState() as { dimensions?: Record<string, unknown> }).dimensions ?? {});
    return this.cropRows("boxes").flatMap(({ scope, i }) => {
      const b = cropsOf(this.saved, scope).boxes[i];
      const f = this.boxShown(scope, b);
      if (f === undefined) return [];
      const box = cropToDisplay(f, held.size, held.axes);
      return [boxBetween(shapeId("box", scope, i), b.name, this.toGlobal(box.lower, names), this.toGlobal(box.upper, names), names.slice(0, 3).map((n) => global.indexOf(n)))];
    });
  }

  /** Moves a camera plane or box between the image's own and all layers' (each layer rendered is then cut by it). */
  private shareItem(kind: "planes" | "boxes", scope: CropScope, i: number): void {
    const own = this.ownScope();
    if (own === null) return;
    const item = cropsOf(this.saved, scope)[kind][i];
    if (item === undefined) return;
    let moved: CameraPlane | Crop = { ...item };
    if (kind === "boxes") {
      const b = item as Crop;
      const f = scope === null ? this.boxShown(null, b) : b;
      const patch = f && this.boxFrom(scope === null ? own : null, f);
      if (patch === undefined) return void this.ctx.ui.toast("The image is still being read: try again in a moment.", "error");
      const { mm: _mm, ...rest } = b;
      moved = { ...rest, ...patch };
    }
    this.save((x) => {
      editCrops(x, scope, (c) => void c[kind].splice(i, 1));
      editCrops(x, scope === null ? own : null, (c) => void (c[kind] as (CameraPlane | Crop)[]).push(moved));
    });
  }

  /** Moves an axis plane between the image's own and all layers' (each layer's own across that axis turned off). */
  private shareCut(i: number, all: boolean): void {
    const own = this.ownScope();
    if (own === null) return;
    this.save((x) => {
      if (all) {
        const c = cropsOf(x, own).cuts[i];
        editCrops(x, null, (s) => void (s.cuts[i] = { ...c, on: true }));
        for (const name of Object.keys(x.looks)) if (x.looks[name].cuts?.[i]?.on) editCrops(x, name, (s) => void (s.cuts[i].on = false));
      } else {
        const c = x.cuts[i];
        editCrops(x, own, (s) => void (s.cuts[i] = { ...c }));
        editCrops(x, null, (s) => void (s.cuts[i].on = false));
      }
    });
  }

  /** A layer's held level's voxel axes in display coordinates, and its size; undefined without a level, or with turned axes. */
  private levelFrame(frame: Frame3d, layer = this.cropLayer()): { axes: NonNullable<ReturnType<typeof levelAxes>>; size: [number, number, number] } | undefined {
    const src = layer ? this.sourceOf(layer) : undefined;
    const level = src !== undefined ? this.live.levelOf(src) : this.live.heldLevel;
    const d = displayFromPhysical(frame.dimensions);
    const first = layer;
    const placement = first ? this.placementOf(first) : undefined;
    const axes = level && d && levelAxes(d, placement ? mul(rowMajor(placement), level.voxelToRas) : level.voxelToRas);
    return axes && level ? { axes, size: level.size } : undefined;
  }

  /** The tissue's centre in display coordinates: the held level's middle, else the host's tissue box's, else undefined. */
  private tissueCentre(frame: Frame3d): number[] | undefined {
    const held = this.levelFrame(frame);
    if (held !== undefined) {
      const box = cropToDisplay({ lo: [0, 0, 0], hi: [1, 1, 1] }, held.size, held.axes);
      return box.lower.map((v, i) => (v + box.upper[i]) / 2);
    }
    const tissue = (this.session?.volume as { tissue_mm?: [number[], number[]] | null } | undefined)?.tissue_mm;
    const m = displayFromPhysical(frame.dimensions);
    if (!tissue || m === undefined) return undefined;
    const toDisplay = (p: number[]) => [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
    const a = toDisplay(tissue[0]);
    const b = toDisplay(tissue[1]);
    return a.map((v, i) => (v + b[i]) / 2);
  }

  /**
   * Puts the crops and cuts that are on in the views as shapes with handles
   * (while rendering, once the 3-D view has drawn): a box's corners and
   * faces, a camera plane's centre (along its normal) and ring (turning
   * it), an axis plane's centre.  Dragging one writes what its sliders do.
   */
  private syncShapes(): void {
    const frame = this.lastFrame;
    const want = new Map<string, { shape: ViewShape; key: string }>();
    if (this.saved.on && this.handle !== undefined && frame !== undefined) {
      const names = frame.dimensions.names;
      const mm = unitMm(frame.dimensions);
      const held = this.levelFrame(frame);
      // The volume's longest side: how large a plane is drawn.
      const whole = held && cropToDisplay({ lo: [0, 0, 0], hi: [1, 1, 1] }, held.size, held.axes);
      const size = whole ? Math.max(...whole.upper.map((v, i) => v - whole.lower[i])) : undefined;
      const g = (d: ArrayLike<number>) => this.toGlobal(d, names);
      const dsp = (v: ArrayLike<number>) => this.toDisplay(v, names);
      if (held !== undefined) {
        for (const { scope, i } of this.cropRows("boxes")) {
          const b = cropsOf(this.saved, scope).boxes[i];
          const f = b.on ? this.boxShown(scope, b) : undefined;
          if (f === undefined) continue;
          const box = cropToDisplay(f, held.size, held.axes);
          const id = shapeId("box", scope, i);
          want.set(id, {
            key: JSON.stringify(["box", f, held.size, held.axes, names, b.name]),
            shape: {
              id,
              kind: "box",
              label: scope === null ? `${b.name} (all layers)` : b.name,
              lower: g(box.lower),
              upper: g(box.upper),
              card: (host) => this.boxCard(host, scope, i),
              onChange: ({ lower, upper }, done) => this.setBox(scope, i, displayToCrop(dsp(lower), dsp(upper), held.size, held.axes), done),
            },
          });
        }
      }
      for (const { scope, i } of this.cropRows("planes")) {
        const p = cropsOf(this.saved, scope).planes[i];
        if (!p.on || p.normal.every((v) => v === 0)) continue;
        const at = planeShape(p, mm);
        const id = shapeId("plane", scope, i);
        want.set(id, {
          key: JSON.stringify(["plane", p, size, names, mm]),
          shape: {
            id,
            kind: "plane",
            label: scope === null ? `${p.name} (all layers)` : p.name,
            point: g(at.point),
            normal: this.toGlobal(at.normal, names, true),
            ...(size !== undefined ? { size } : {}),
            card: (host) => this.planeCard(host, scope, i),
            onChange: ({ point, normal }, done) => {
              const change = (x: Saved) => editCrops(x, scope, (c) => void (c.planes[i] = planeFromShape(c.planes[i], dsp(point), dsp(normal), mm)));
              if (done) this.save(change);
              else this.preview(change);
            },
          },
        });
      }
      [0, 1, 2].forEach((i) => {
        const scope = this.cutScope(i);
        const c = cropsOf(this.saved, scope).cuts[i];
        const k = names.indexOf(c.axis);
        if (!c.on || k < 0 || k > 2) return;
        const at = cutShape(c, k, frame.position, mm);
        const normal = [0, 0, 0];
        normal[k] = c.keep;
        want.set(`cut${i}`, {
          key: JSON.stringify(["cut", c, scope === null, size, names, mm, Array.from(frame.position)]),
          shape: {
            id: `cut${i}`,
            kind: "plane",
            label: scope === null ? `Across ${c.axis} (all layers)` : `Across ${c.axis}`,
            point: g(at.point),
            normal: this.toGlobal(normal, names, true),
            turns: false,
            ...(size !== undefined ? { size } : {}),
            card: (host) => this.cutCard(host, i),
            onChange: ({ point }, done) => {
              const offset = Math.round(cutOffset(dsp(point), k, this.lastFrame?.position ?? frame.position, mm) * 100) / 100;
              const change = (x: Saved) => editCrops(x, scope, (s) => void (s.cuts[i] = { ...s.cuts[i], offset }));
              if (done) this.save(change);
              else this.preview(change);
            },
          },
        });
      });
    }
    for (const [id, { handle }] of this.shapes) {
      if (want.has(id)) continue;
      handle.dispose();
      this.shapes.delete(id);
    }
    for (const [id, { shape, key }] of want) {
      const had = this.shapes.get(id);
      if (had?.key === key) continue;
      if (had !== undefined) {
        had.handle.update(shape);
        had.key = key;
      } else this.shapes.set(id, { handle: this.ctx.views.add(shape), key });
    }
    this.cardSync?.();
  }

  /** A card's number box that sets itself from the state as it changes (a drag). */
  private cardNumber(label: string, get: () => number | undefined, set: (v: number) => void, updates: (() => void)[], attrs: Record<string, string> = {}): HTMLElement[] {
    const round = (v: number) => Math.round(v * 1000) / 1000;
    const input = numberInput(round(get() ?? 0), set, { "aria-label": label, ...attrs });
    updates.push(() => {
      const v = get();
      if (v !== undefined) input.set(round(v));
    });
    return [el("span", { class: "muted" }, label), input];
  }

  private cardDone(updates: (() => void)[]): Disposer {
    const sync = () => updates.forEach((u) => u());
    this.cardSync = sync;
    return () => {
      if (this.cardSync === sync) this.cardSync = undefined;
    };
  }

  /** The All layers switch beside a crop or cut: pressed while it cuts every image rendered. */
  private allButton(pressed: boolean, what: string, onclick: () => void): HTMLButtonElement {
    const b = el("button", {
      class: "btn outline small ar-all",
      type: "button",
      "aria-pressed": String(pressed),
      title: pressed ? `${what} cuts every image rendered: press to keep it for this image alone` : `${what} cuts this image alone: press to cut every image rendered`,
      onclick,
    }, "All layers");
    b.disabled = this.ownScope() === null;
    return b;
  }

  /** A crop box's card: keeps or cuts out, its ends as fractions of the volume, all layers or this one, remove. */
  private boxCard(host: HTMLElement, scope: CropScope, i: number): Disposer {
    const updates: (() => void)[] = [];
    const b = () => cropsOf(this.saved, scope).boxes[i];
    const f = () => {
      const q = b();
      return q ? this.boxShown(scope, q) : undefined;
    };
    const keep = select([["keep", "Keeps its inside"], ["cut", "Cuts its inside out"]], b()?.keep === false ? "cut" : "keep", (v) => this.save((x) => editCrops(x, scope, (c) => void (c.boxes[i].keep = v === "keep"))), "What the box does");
    updates.push(() => keep.set(b()?.keep === false ? "cut" : "keep"));
    const end = (which: "lo" | "hi", k: number) => (v: number) => {
      const q = f();
      if (q === undefined) return;
      const lo = [...q.lo], hi = [...q.hi];
      if (which === "lo") lo[k] = Math.max(0, Math.min(v, hi[k] - 0.005));
      else hi[k] = Math.min(1, Math.max(v, lo[k] + 0.005));
      this.setBox(scope, i, { lo, hi }, true);
    };
    const values = (["x", "y", "z"] as const).flatMap((axis, k) => [
      ...this.cardNumber(`${axis} from`, () => f()?.lo[k], end("lo", k), updates, { step: "0.005", min: "0", max: "1" }),
      ...this.cardNumber("to", () => f()?.hi[k], end("hi", k), updates, { step: "0.005", min: "0", max: "1" }),
    ]);
    host.append(
      keep,
      el("div", { class: "view-card-grid" }, ...values),
      el("p", { class: "hint" }, scope === null ? `Fractions of ${this.cropLayer()?.name ?? "the image"}; it cuts every image rendered.` : "Fractions of the volume along its axes."),
      el("div", { class: "row" },
        this.allButton(scope === null, "This box", () => this.shareItem("boxes", scope, i)),
        el("span", { class: "spacer" }),
        button("Remove", () => this.save((x) => editCrops(x, scope, (c) => void c.boxes.splice(i, 1))), "Remove this box", "btn small danger")),
    );
    return this.cardDone(updates);
  }

  /** A camera plane's card: its offset in mm, set again from the view, all layers or this one, remove. */
  private planeCard(host: HTMLElement, scope: CropScope, i: number): Disposer {
    const updates: (() => void)[] = [];
    const offset = this.cardNumber("Offset (mm)", () => cropsOf(this.saved, scope).planes[i]?.offset, (v) => this.save((x) => editCrops(x, scope, (c) => void (c.planes[i].offset = v))), updates, { step: "0.5" });
    host.append(
      el("div", { class: "view-card-grid" }, ...offset),
      el("p", { class: "hint" }, "Drag its centre along its normal; drag the ring to turn it."),
      el(
        "div",
        { class: "row" },
        button("Face the camera", () => this.setPlaneToView(scope, i), "Set it across the view as it is now"),
        this.allButton(scope === null, "This plane", () => this.shareItem("planes", scope, i)),
        el("span", { class: "spacer" }),
        button("Remove", () => this.save((x) => editCrops(x, scope, (c) => void c.planes.splice(i, 1))), "Remove this plane", "btn small danger"),
      ),
    );
    return this.cardDone(updates);
  }

  /** An axis plane's card: the side it keeps, its offset in mm, all layers or this one, off. */
  private cutCard(host: HTMLElement, i: number): Disposer {
    const updates: (() => void)[] = [];
    const c = () => cropsOf(this.saved, this.cutScope(i)).cuts[i];
    const edit = (f: (q: Cut) => void) => this.save((x) => editCrops(x, this.cutScope(i), (s) => f(s.cuts[i])));
    const side = select([["-1", "Keeps the − side"], ["1", "Keeps the + side"]], String(c()?.keep ?? -1), (v) => edit((q) => (q.keep = Number(v) as 1 | -1)), "Side kept");
    updates.push(() => side.set(String(c()?.keep ?? -1)));
    const offset = this.cardNumber("Offset (mm)", () => c()?.offset, (v) => edit((q) => (q.offset = v)), updates, { step: "0.5" });
    host.append(
      side,
      el("div", { class: "view-card-grid" }, ...offset),
      el("div", { class: "row" },
        this.allButton(this.cutScope(i) === null, "This plane", () => this.shareCut(i, this.cutScope(i) !== null)),
        el("span", { class: "spacer" }),
        button("Turn off", () => edit((q) => (q.on = false)), "Turn this axis plane off")),
    );
    return this.cardDone(updates);
  }

  /** A "window" preset's range for this image: the store, the image's values and the step; undefined otherwise. */
  private windowRange(): { src: string; lo: number; hi: number; step: number; guess?: [number, number] } | undefined {
    if (this.presetDomain() !== "window") return undefined;
    const edited = this.edited();
    const src = edited ? this.sourceOf(edited) : undefined;
    if (src === undefined) return undefined;
    if (this.saved.where === "browser") {
      // The level held here: its values' range, and the window guessed over them.
      const level = this.live.levelOf(src);
      if (level === undefined) return undefined;
      const [lo, hi] = level.range;
      const g = level.window;
      return { src: imageKey(src), lo, hi, step: windowStep(lo, hi), guess: g ? [lo + (g[0] / 255) * (hi - lo), lo + (g[1] / 255) * (hi - lo)] : undefined };
    }
    const vol = this.session?.volume as { window?: [number, number] | null; lo?: number; hi?: number; dtype?: string } | undefined;
    const known = vol?.lo !== undefined && vol.hi !== undefined && vol.hi > vol.lo;
    return {
      src,
      lo: known ? vol!.lo! : 0,
      hi: known ? vol!.hi! : 65535,
      step: known ? windowStep(vol!.lo!, vol!.hi!, vol!.dtype) : 1,
      guess: vol?.window ?? undefined,
    };
  }

  /** Sets one end of the image's window; `preview`: rendered while its slider is dragged, saved when let go. */
  private setWindow(src: string, i: 0 | 1, v: number, guess: [number, number] | undefined, preview = false): void {
    const edit = (x: Saved) => {
      const cur = x.windows[src] ?? guess ?? [v, v + 1];
      const next: [number, number] = [cur[0], cur[1]];
      next[i] = v;
      // A new object, so the state saved before (an undo step) keeps its window.
      if (next[1] > next[0]) x.windows = { ...x.windows, [src]: next };
    };
    if (preview) this.preview(edit);
    else this.save(edit);
  }

  private labelsSource(): string | undefined {
    if (!this.saved.regions) return undefined;
    const segs = this.segmentations();
    const l = segs.find((s) => s.name === this.saved.labels) ?? segs[0];
    return l ? omeZarrSource(l.sources[0]) : undefined;
  }

  private async ensureSession(target: LayerInfo): Promise<void> {
    const service = this.service!;
    const url = this.sourceOf(target)!;
    const labels = this.labelsSource();
    // Streamed pages are read without the jar's cut: with Hide the jar, the box instead.
    const mode = this.saved.detailMode;
    const streamed = mode === "streamed" && !this.saved.jar && !url.startsWith(OBJECTS_ONLY);
    const detailBudget = mode === "box" || (mode === "streamed" && !streamed) ? this.saved.detailBudget : 0;
    // 0 GB: the render computer sizes the pool from its free GPU memory.
    const streamBytes = streamed ? Math.round(this.saved.streamGb * 2 ** 30) : 0;
    // The channel and time point: another of either is another session (the computer cannot change them in place).
    const at = this.volumeAt(target);
    const objects = this.objectsSpec();
    const alone = url.startsWith(OBJECTS_ONLY);
    const key = JSON.stringify([service.link.base, url, labels, this.saved.budget, this.saved.jar, detailBudget, streamed, streamBytes, at.channel, at.time, objects ?? null]);
    if (key === this.sessionKey) return;
    this.closeSession();
    this.sessionKey = key;
    // The mask is made in this page: a computer that reads the image itself cannot have it.
    if (originalSource(url) !== undefined) {
      this.problem = `${target.name} is shown through a mask, which only this browser has: render in this browser, or take the mask off in Segmentation.`;
      this.statusUpdate?.();
      return;
    }
    const abort = new AbortController();
    this.abort = abort;
    try {
      let info = await service.open({
        url,
        budget: this.saved.budget,
        detail_budget: alone ? 0 : detailBudget,
        ...(streamed ? { streaming: streamBytes ? { gpu_bytes: streamBytes } : {} } : {}),
        ...(this.saved.jar && !alone ? { cylinder: JAR_FRACTION } : {}),
        ...(at.channel ? { channel: at.channel } : {}),
        ...(at.time ? { time: at.time } : {}),
      }, labels ? { url: labels } : undefined, objects);
      if (abort.signal.aborted) {
        // Another image (or detail) was asked for while this one was opening: it is not wanted.
        void service.close(info.id).catch(() => undefined);
        return;
      }
      this.opened = { service, id: info.id };
      this.session = info;
      while (info.status === "loading" && !abort.signal.aborted) {
        this.statusUpdate?.();
        await new Promise((r) => setTimeout(r, 400));
        info = await service.session(info.id);
        if (abort.signal.aborted) break;
        this.session = info;
      }
      const v = info.volume as SessionInfo["volume"] & Partial<VolumeMeta>;
      if (info.status === "ready" && v.channels !== undefined && v.times !== undefined && !abort.signal.aborted) {
        this.counts.set(url, { channels: v.channels, times: v.times });
        // More of either than Neuroglancer's axes said, and another chosen before: that one is opened instead.
        const now = this.volumeAt(target);
        if (now.channel !== at.channel || now.time !== at.time) return this.update();
      }
      if (!abort.signal.aborted) this.tellFound(info);
      // Loaded (or failed): the window and the colourmap editor follow the image's values.
      this.panelUpdate?.();
      if (info.status !== "ready" || abort.signal.aborted) return;
      void this.refreshInfo(service);
      await this.resolvePreset();
      this.lastKey = "";
      this.handle?.redraw();
      void this.frameLoop(service, info.id, abort.signal);
    } catch (e) {
      if (abort.signal.aborted) return;
      this.problem = (e as Error).message;
      this.statusUpdate?.();
    }
  }

  private async ensureLocal(target: LayerInfo): Promise<void> {
    const url = this.sourceOf(target)!;
    const key = JSON.stringify([url, this.saved.objectVoxels]);
    if (key === this.localKey) return;
    this.closeLocal();
    this.localKey = key;
    const r = new LocalRenderer();
    this.local = r;
    r.onFrame = (f) => {
      if (this.local !== r) return;
      this.drawer.set({ bitmap: f.bitmap, depth: f.depth, camera: f.camera, look: f.tag });
      this.frameText = `${f.samples} samples, ${f.width}×${f.height}, ${f.msPerPass.toFixed(0)} ms a pass (this browser)`;
      this.handle?.redraw();
      this.statusUpdate?.();
    };
    try {
      this.localText = "Loading in this browser…";
      this.statusUpdate?.();
      this.localText = await r.load(url, this.saved.objectVoxels, (msg) => {
        this.localText = msg;
        this.statusUpdate?.();
      });
      if (r.level !== undefined) this.live.setLevel(r.level, url);
      this.lastKey = "";
      this.handle?.redraw();
    } catch (e) {
      this.localText = "";
      // The object needs no WebGPU (it reads the image itself and draws with WebGL): without it only the
      // path-traced picture at rest is missing, which is an error only when that is asked for.
      this.noWebGpu = (e as Error).message;
      if (this.saved.restPicture) this.problem = `This browser cannot path-trace the picture at rest: ${this.noWebGpu}`;
      void this.live.open(url, this.saved.objectVoxels);
    }
    this.statusUpdate?.();
  }

  private closeLocal(): void {
    this.local?.dispose();
    this.local = undefined;
    this.localKey = "";
    this.localText = "";
    this.noWebGpu = "";
  }

  /** Closes the session on its host (`keepalive`: as the page closes) and forgets what belonged to it. */
  private closeSession(keepalive = false): void {
    this.abort?.abort();
    this.abort = undefined;
    const o = this.opened;
    if (o) void o.service.close(o.id, keepalive).catch(() => undefined);
    this.opened = undefined;
    this.session = undefined;
    this.sessionKey = "";
    // A new session numbers its views from 0 again: no camera, distances or view of this one may place its frames.
    this.views.clear();
    this.distance = undefined;
    this.depth = undefined;
    this.queued = undefined;
    this.viewRefused = false;
    this.lastKey = "";
    this.lastLook = "";
    this.lastScale = 1;
    this.frameText = "";
    clearTimeout(this.settle);
    this.drawer.set(undefined);
  }

  /** A refused job asked for again. */
  private retryJob(): void {
    const r = this.refused;
    this.refused = undefined;
    this.statusUpdate?.();
    r?.retry();
  }

  /** After an error: connect again when the computer did not answer, send the view again when the computer refused it, else open the session (or the browser's renderer) again. */
  private retry(): void {
    this.problem = "";
    this.reopened = 0;
    if (this.viewRefused && this.session?.status === "ready") {
      this.viewRefused = false;
      this.lastKey = "";
      this.lastLook = "";
      this.handle?.redraw();
    } else if (this.saved.where === "browser") {
      this.closeLocal();
      this.update();
    } else if (this.serviceInfo === undefined) {
      void this.connect();
    } else {
      this.closeSession();
      this.update();
    }
    this.statusUpdate?.();
  }

  /** The host no longer knows the session (closed when idle, or the service started again): opened again once, then left to Retry. */
  private sessionLost(): void {
    if (this.reopened >= 1) {
      this.problem = "The render computer closed the session.";
      this.statusUpdate?.();
      return;
    }
    this.reopened += 1;
    this.opened = undefined;
    this.closeSession();
    this.update();
  }

  /** What the render computer found wrong with the images it reads: told of as this page's own finds are. */
  private tellFound(info: SessionInfo): void {
    const urls = new Set(info.problems?.map((p) => p.url));
    for (const url of urls) tellFound(url, info.problems!.filter((p) => p.url === url).map(({ url: _, ...problem }) => problem));
  }

  /** The session failed on the host (out of GPU memory): its error shown, and nothing more asked of it. */
  private async sessionFailed(service: RenderService, id: string, message: string): Promise<void> {
    const info = await service.session(id).catch(() => undefined);
    if (this.opened?.id !== id) return;
    if (info?.status === "failed") this.session = info;
    else this.problem = message;
    this.drawer.set(undefined);
    this.handle?.redraw();
    this.statusUpdate?.();
  }

  private async frameLoop(service: RenderService, id: string, signal: AbortSignal): Promise<void> {
    let after = 0;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const f = await service.frame(id, after, signal, this.distance?.version ?? -1);
        if (failures > 0) {
          failures = 0;
          this.problem = "";
          this.statusUpdate?.();
        }
        if (f === undefined) continue;
        this.reopened = 0;
        // A frame came: an error from before (a view not sent, a poll that failed) is over.
        this.problem = "";
        after = f.number;
        if (f.distance !== undefined) this.distance = f.distance;
        // A frame may come before the answer to the view it was rendered from: wait for that answer.
        let sent = this.views.get(f.version);
        if (sent === undefined && this.pendingView !== undefined) {
          await this.pendingView;
          sent = this.views.get(f.version);
        }
        const cam = sent?.camera;
        if (cam !== undefined && this.distance?.version !== f.version) {
          const dist = await service.distance(id).catch(() => undefined);
          if (dist !== undefined) this.distance = dist;
        }
        // With the camera it was rendered from and each pixel's distance, the frame is a surface in space:
        // it turns and zooms with the view, not only when the next frame comes.
        const view = cam && this.distance && this.distance.version === f.version ? { invViewProjection: cam, distance: this.distance } : undefined;
        if (view === undefined) {
          // Not placed in space: never in place of a picture that is (it would stick to the screen as the
          // camera moves); drawn flat only from a host that gives no distances.  A frame not drawn lets its bitmap go.
          if (this.drawer.placed() !== undefined) {
            f.bitmap.close?.();
            continue;
          }
          if (this.depth === undefined || this.depth.version !== f.version) {
            const d = await service.depth(id);
            if (d !== undefined) this.depth = d;
          }
        }
        this.drawer.set({ bitmap: f.bitmap, alpha: f.alpha ? { width: f.width, height: f.height, data: f.alpha } : undefined, depth: view ? undefined : this.depth, view, camera: cam, look: sent?.look });
        this.frameText = `${f.samples} samples, ${f.width}×${f.height}, ${f.msPerPass.toFixed(0)} ms a pass${f.detail ? `\nDetail: ${f.detail}` : ""}`;
        this.detailHeld = f.detailHeld;
        this.handle?.redraw();
        this.statusUpdate?.();
      } catch (e) {
        if (signal.aborted) return;
        const status = e instanceof ServiceError ? e.status : 0;
        if (status === 404) return this.sessionLost();
        if (status === 410) return void this.sessionFailed(service, id, (e as Error).message);
        // Anything else (the computer not answering): asked again less and less often, then given up and said so.
        const wait = retryDelay(++failures);
        this.problem = wait === undefined
          ? `Lost touch with ${service.link.label ?? "the render computer"}: ${(e as Error).message}`
          : `${(e as Error).message} (trying again in ${Math.round(wait / 1000)} s)`;
        this.statusUpdate?.();
        if (wait === undefined) return;
        await sleep(wait, signal);
      }
    }
  }

  // ------------------------------------------------------------------ views
  private viewSpec(frame: Frame3d, scale: number): ViewSpec | undefined {
    const wfp = displayFromPhysical(frame.dimensions);
    if (wfp === undefined) {
      this.problem = `The 3-D view shows ${frame.dimensions.names.join(", ")}; rendering needs x, y and z.`;
      return undefined;
    }
    const s = this.saved;
    const first = this.target();
    const density = this.densityOf(first);
    const name = this.presetName(first);
    const overrides: Record<string, number | number[]> = { exposure: s.exposure };
    if (density !== undefined) overrides.density = density;
    const src = first ? this.sourceOf(first) : undefined;
    if (src !== undefined && s.windows[imageKey(src)] && this.presetDomain(first) === "window") overrides.window = s.windows[imageKey(src)];
    const tuned = first !== undefined && first.name === this.edited()?.name ? this.tunedPreset() : undefined;
    const cuts = first && this.cropsFor(first, frame);
    return {
      inv_view_projection: Array.from(frame.invViewProjection),
      width: frame.width,
      height: frame.height,
      scale,
      world_from_physical: wfp,
      orbit_center: Array.from(frame.position),
      unit_mm: unitMm(frame.dimensions),
      preset: tuned ?? (s.customPresets.find((p) => p.name === name) as Record<string, unknown> | undefined) ?? (name || "HiP-CT brain"),
      overrides: tuned ? { exposure: s.exposure, ...(density !== undefined ? { density } : {}) } : overrides,
      // The first image's crops and cuts: its own and all layers'.
      boxes: cuts?.boxes ?? [],
      light: this.lightSpec(),
      environment: s.lightMap ? { map: s.lightMap, rotation: s.lightMapRotation, scale: s.envScale } : { scale: s.envScale },
      clips: cuts?.clips ?? [],
      // Which cut each one is, for a movie to follow it from keyframe to keyframe.
      ...(cuts?.ids.length ? { clip_ids: cuts.ids } : {}),
      labels: s.regions ? { show: true, mix: s.labelMix, keep: s.keep, hidden: s.hidden } : { show: false },
      objects: this.objectsView(),
      background: [0, 0, 0, 0],
      max_samples: s.maxSamples,
      denoise: s.denoise,
      denoise_strength: s.smoothing,
      frame_format: "jpeg",
    };
  }

  private onFrame(frame: Frame3d): void {
    this.lastFrame = frame;
    this.syncShapes();
    const look = JSON.stringify([this.objectsView(), this.saved.boxes, this.saved.customPresets.length, this.saved.preset, this.saved.density, this.saved.looks, this.renderedLayers().map((l) => l.name), this.saved.exposure, this.saved.windows, this.saved.tunings, this.resolved?.key, this.saved.lightFrom, this.saved.lightAzimuth, this.saved.lightElevation, this.saved.lightMap, this.saved.lightMapRotation, this.saved.lightStyle, this.saved.envScale, this.saved.lightKey, this.saved.planes, this.saved.cuts, this.saved.regions, this.saved.labelMix, this.saved.keep, this.saved.hidden, this.saved.maxSamples, this.saved.denoise, this.saved.smoothing, frame.position]);
    this.drawer.look = look;
    this.drawer.pictureAtRest = this.saved.restPicture;
    this.msRoute();
    // A camera plane of before that turned with the view: fixed now, as the view is.
    if (this.saved.planes.some((p) => p.normal.every((x) => x === 0))) {
      this.save((x) => (x.planes = x.planes.map((p) => (p.normal.every((v) => v === 0) ? { ...planeFromView(frame.invViewProjection, frame.position, p.name), on: p.on, offset: p.offset } : p))));
    }
    const local = this.saved.where === "browser" ? this.local : undefined;
    // Meshes' detail by distance: chosen again where the camera comes to rest far from where it was chosen.
    if (this.saved.where === "browser" && !frame.moving) this.lodCheck(frame);
    // The scene's surfaces in WebGPU's picture too, as this frame draws them (no picks: that is not a drawing); its
    // picture made again only when they change.
    if (local?.ready) local.setSurfaces(this.live.heldSurfaces, this.surfacesLook({ ...frame, registerPicks: undefined }));
    if (this.saved.where === "browser" && local === undefined && this.live.ready()) {
      // Several images drawn as one: the object is all the view shows.
      const spec = this.viewSpec(frame, 1);
      if (spec !== undefined) this.lastSpec = spec;
      return;
    }
    const sid = local ? "local" : this.session?.status === "ready" ? this.session.id : undefined;
    if (sid === undefined || (local && !local.ready)) return;
    if (this.live.ready() && !this.saved.restPicture) {
      // The object is all the view shows: views go to the host only for stills, movies and splats.
      const spec = this.viewSpec(frame, 1);
      if (spec !== undefined) this.lastSpec = spec;
      return;
    }
    const camera = viewKey(frame.invViewProjection, frame.width, frame.height);
    // Moving: Neuroglancer's drag or wheel, or the camera changing frame after frame without them (the
    // 3-D view's momentum after a drag, keys held down); a single jump (a view button) is not.
    const now = performance.now();
    if (camera !== this.lastCamera) {
      this.turning = now - this.cameraChanged < TURNING_MS;
      this.lastCamera = camera;
      this.cameraChanged = now;
    }
    const moving = frame.moving || (this.turning && now - this.cameraChanged < TURNING_MS);
    const key = camera + look;
    const scale = moving ? 0.5 : 1;
    if (key === this.lastKey && !(this.lastScale < 1 && !moving)) return;
    const sameLook = look === this.lastLook;
    this.lastKey = key;
    this.lastLook = look;
    this.lastScale = scale;
    clearTimeout(this.settle);
    if (scale < 1) {
      // The camera stopped when no frame comes for a moment: the full-size view then.
      this.settle = setTimeout(() => {
        const f = this.lastFrame;
        if (f === undefined || this.lastScale === 1) return;
        const full = this.viewSpec(f, 1);
        if (full === undefined) return;
        this.lastScale = 1;
        this.lastSpec = full;
        this.send(sid, full, this.lastLook);
      }, SETTLE_MS);
    }
    // While the camera moves, the live image follows it and nothing is rendered until it stops. Without
    // one, the picture shown stays in space (a surface drawn with the camera now); only a view gone far
    // from the picture's gets a quick half-size one.
    const placed = this.drawer.placed();
    if (moving && (this.live.ready() || (sameLook && placed !== undefined && !farFrom(placed, frame)))) return;
    const spec = this.viewSpec(frame, scale);
    if (spec === undefined) return;
    if (scale === 1) this.lastSpec = spec;
    this.send(sid, spec, look);
  }

  /** The key light: from the camera (in front, or behind the object as the camera sees it), turning with it; or fixed in the scene. */
  private lightSpec(key = this.saved.lightKey): NonNullable<ViewSpec["light"]> & { rgb: [number, number, number] } {
    const s = this.saved;
    const rgb: [number, number, number] = [3.2 * key, 3.0 * key, 2.8 * key];
    if (s.lightFrom === "scene") return { direction: sceneDirection(s.lightAzimuth, s.lightElevation), camera_space: false, rgb };
    const d = lightDirection(s.lightAzimuth, s.lightElevation);
    return { direction: s.lightFrom === "back" ? [d[0], d[1], -d[2]] : d, camera_space: true, rgb };
  }

  /** The key light fixed in the scene turns with the camera again, from where it is now. */
  private freeLight(): void {
    const view = this.viewNow(), d = this.lightSpec().direction;
    this.save((x) => {
      x.lightFrom = "front";
      if (view === undefined) return;
      const [a, b, c] = [view.right, view.up, view.back].map((v) => v[0] * d[0] + v[1] * d[1] + v[2] * d[2]);
      x.lightAzimuth = Math.round((Math.atan2(a, c) * 180) / Math.PI);
      x.lightElevation = Math.round((Math.asin(Math.max(-1, Math.min(1, b))) * 180) / Math.PI);
    });
  }

  /** The key light from the camera now, fixed in the scene where it is (Light from › Scene). */
  private fixLight(): void {
    const f = this.lastFrame;
    if (f === undefined) return void this.ctx.ui.toast("Look at the image in the 3-D view first.", "error");
    const d = this.lightSpec().direction;
    const [right, up, back] = cameraAxes(rowMajor(f.invViewProjection));
    const w = [0, 1, 2].map((i) => d[0] * right[i] + d[1] * up[i] + d[2] * back[i]);
    const a = sceneAngles(w);
    this.save((x) => ([x.lightFrom, x.lightAzimuth, x.lightElevation] = ["scene", a.around, a.up]));
  }

  // ------------------------------------------------------- crops of each layer

  /** A layer's level held here, placed: voxels to millimetres (row-major) and its size; undefined until it is read. */
  private placedLevel(layer: LayerInfo | undefined): { m: number[]; size: number[] } | undefined {
    const src = layer ? this.sourceOf(layer) : undefined;
    const level = src !== undefined ? this.live.levelOf(src) : undefined;
    if (level === undefined) return undefined;
    const p = this.placementOf(layer!);
    return { m: p ? mul(rowMajor(p), level.voxelToRas) : level.voxelToRas, size: level.size };
  }

  /** A box's millimetres: one for all layers as it is, else (from before) from the first image's fractions; undefined until that is read. */
  private boxMm(b: Crop): { lo: number[]; hi: number[] } | undefined {
    if (b.mm) return b;
    const at = this.placedLevel(this.target());
    return at && fractionsToMm(b, at);
  }

  /** A box as fractions of a layer's volume: its own as they are, else through millimetres; undefined until the levels are read. */
  private boxIn(b: Crop, scope: CropScope, layer: LayerInfo): { lo: number[]; hi: number[] } | undefined {
    if (scope !== null || (!b.mm && layer.name === this.target()?.name)) return b;
    const mm = this.boxMm(b);
    const at = this.placedLevel(layer);
    return mm && at ? mmToFractions(mm, at) : undefined;
  }

  /**
   * What cuts a layer: its own crops and cuts and all layers' (the boxes as fractions of its volume), the crop the
   * boxes that keep make (the box about them, null for none) and its cuts as planes (at most MAX_CLIPS).
   */
  private cropsFor(layer: LayerInfo, frame: Frame3d): { boxes: { id: string; lo: number[]; hi: number[]; keep: boolean }[]; crop: [number[], number[]] | null; clips: [number, number, number, number][]; ids: string[] } {
    const own = cropsOf(this.saved, layer.name);
    const all = cropsOf(this.saved, null);
    const boxes: { id: string; lo: number[]; hi: number[]; keep: boolean }[] = [];
    for (const [scope, set] of [[layer.name, own], [null, all]] as const) {
      for (const b of set.boxes) {
        if (!b.on) continue;
        const f = this.boxIn(b, scope, layer);
        if (f) boxes.push({ id: `${scope === null ? "all" : "own"}/${b.name}`, lo: f.lo, hi: f.hi, keep: b.keep });
      }
    }
    const keep = boxes.filter((b) => b.keep);
    const crop: [number[], number[]] | null = keep.length
      ? [[0, 1, 2].map((a) => Math.min(...keep.map((b) => b.lo[a]))), [0, 1, 2].map((a) => Math.max(...keep.map((b) => b.hi[a])))]
      : null;
    // Each cut with its name, which a movie follows it by.
    const sets = [["all", all], ["own", own]] as const;
    const cuts = [
      ...sets.flatMap(([whose, set]) => set.cuts.flatMap((c) => clipPlanes([c], frame.position, frame.dimensions).map((clip) => ({ id: `${whose}/${c.axis}`, clip })))),
      ...sets.flatMap(([whose, set]) => set.planes.filter((p) => p.on && p.normal.some((x) => x !== 0)).map((p) => ({ id: `${whose}/${p.name}`, clip: planeClip(p, frame.dimensions) }))),
    ].slice(0, MAX_CLIPS);
    return { boxes, crop, clips: cuts.map((c) => c.clip), ids: cuts.map((c) => c.id) };
  }

  /** The scene in the frame of a movie being made here; undefined: as it is set. */
  private moment: SceneMoment | undefined;

  /** A layer's cuts and crop as drawn now: in a movie being made here, the frame's. */
  private drawnCuts(layer: LayerInfo, frame: Frame3d): { clips: [number, number, number, number][]; crop: [number[], number[]] | null } {
    return this.moment?.layers.get(layer.name) ?? this.cropsFor(layer, frame);
  }

  /** The corners of a layer drawn here, in the view's units (a geometry layer's: of all the surfaces). */
  private movieCorners(name: string, frame: Frame3d): number[][] | undefined {
    const layer = this.renderedLayers().find((l) => l.name === name);
    const wfp = displayFromPhysical(frame.dimensions);
    if (layer === undefined || wfp === undefined) return undefined;
    const all = (lo: readonly number[], hi: readonly number[], m: number[]) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
      const p = [0, 1, 2].map((a) => ((i >> a) & 1 ? hi[a] : lo[a]));
      return [0, 1, 2].map((r) => m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]);
    });
    if (this.isVectors(layer)) {
      const held = this.live.heldSurfaces;
      return held && all(Array.from(held.lo), Array.from(held.hi), rowMajor(wfp));
    }
    const at = this.placedLevel(layer);
    return at && all([-0.5, -0.5, -0.5], at.size.map((n) => n - 0.5), mul(rowMajor(wfp), at.m));
  }

  /**
   * The live image's look for a frame: the view the path tracer would be sent, and its preset whole, at
   * the image's data values as the host resolved it when it has (so the two agree), else as named.
   */
  private liveLook(frame: Frame3d): LiveLook | undefined {
    const view = this.viewSpec(frame, 1);
    if (view === undefined) return undefined;
    const first = this.target();
    if (this.saved.where !== "browser") {
      // On a computer: the first image alone, as the computer renders it.
      const r = this.presetRequest();
      const resolved = r !== undefined && this.resolved?.key === r.key ? this.resolved.preset : undefined;
      const named = (name: string) => this.presets.find((p) => p.name === name) ?? LOCAL_PRESETS.find((p) => p.name === name);
      const base = typeof view.preset === "object" ? view.preset : (resolved ?? named(view.preset));
      const preset = { ...(base ?? LOCAL_PRESETS[0]), ...(view.overrides ?? {}) } as unknown as LivePreset;
      const url = first ? this.sourceOf(first) : undefined;
      return Array.isArray(preset.stops) && url !== undefined ? { view, volumes: [{ url, preset, placement: this.placementOf(first!) }], ...this.liveLight() } : undefined;
    }
    const volumes: LiveLook["volumes"] = [];
    // The images switched on (geometry layers are traced as surfaces).
    for (const layer of this.renderedLayers()) {
      // (Geometry layers are traced as surfaces: surfacesLook.)
      if (this.isVectors(layer)) continue;
      const url = this.sourceOf(layer);
      const preset = url !== undefined ? this.layerPreset(layer, url) : undefined;
      if (url === undefined || preset === undefined) continue;
      // Each its own crops and cuts (and all layers'): where one is cut away, the others are still there.
      const { crop, clips } = this.drawnCuts(layer, frame);
      const now = this.moment, density = now?.layers.get(layer.name)?.density;
      volumes.push({ url, preset: { ...preset, ...(now?.exposure !== undefined ? { exposure: now.exposure } : {}), ...(density !== undefined ? { density } : {}) }, placement: this.placementOf(layer), crop, clips });
    }
    const geometry = this.surfacesLook(frame);
    const light = this.liveLight();
    if (this.moment?.envScale !== undefined) light.env = { ...light.env, scale: this.moment.envScale };
    return volumes.length > 0 || geometry !== undefined ? { view: this.moment?.light ? { ...view, light: this.moment.light } : view, volumes, geometry, ...light } : undefined;
  }

  /** The surroundings as the lighting style has them (else the preset's), at the strength set; whether the light turns with the camera. */
  private liveLight(): Pick<LiveLook, "env" | "lightFollows"> {
    const s = this.saved;
    const style = LIGHTING[s.lightStyle];
    return { env: { ...(style?.env ?? {}), scale: s.envScale }, lightFollows: s.lightFrom !== "scene" };
  }

  /** Presets placed on a level's values, by what they were placed from: placing one reads the level's percentiles. */
  private readonly placed = new Map<string, LevelPreset>();

  /**
   * An image's look in this browser, whole: its preset (its own, else the default) placed on its level's values,
   * with its window, tuned as its colourmap was, at its density and the exposure. Undefined until its level is read.
   * For the small pictures: placed on `level` (a small copy).
   */
  private layerPreset(layer: LayerInfo, src: string, level = this.live.levelOf(src)): LivePreset | undefined {
    if (level === undefined) return undefined;
    const s = this.saved;
    const name = this.presetName(layer) || "HiP-CT brain";
    const custom = s.customPresets.find((p) => p.name === name) as unknown as LevelPreset | undefined;
    const given = s.where === "host" ? (this.presets.find((p) => p.name === name && Array.isArray(p.stops)) as unknown as LevelPreset | undefined) : undefined;
    const base = custom ?? given ?? LOCAL_PRESETS.find((p) => p.name === name) ?? LOCAL_PRESETS[0];
    const overrides = s.windows[imageKey(src)] && base.domain === "window" ? { window: s.windows[imageKey(src)] } : {};
    const key = JSON.stringify([src, level.path, level.size, name, overrides, custom ?? null]);
    let resolved = this.placed.get(key);
    if (resolved === undefined) {
      if (this.placed.size > 128) this.placed.clear();
      resolved = levelResolved({ ...base, ...overrides } as LevelPreset, level);
      this.placed.set(key, resolved);
    }
    const t = s.tunings[imageKey(src)];
    const tuned: LevelPreset = isTuned(t) ? { ...resolved, stops: tuneStops(resolved.stops as DataStop[], t, this.histogramOf(level)).data, domain: "data", window: null, histogram: null } : resolved;
    const density = this.densityOf(layer);
    return { ...tuned, exposure: s.exposure, ...(density !== undefined ? { density } : {}) } as LivePreset;
  }

  // ------------------------------------------------------- small pictures to choose by

  private readonly copies = new SmallCopies(() => this.picturesUpdate?.());
  private pictures: QuickPictures | undefined;
  /** Draws the panel's small pictures again where what they show has changed. */
  private picturesUpdate: (() => void) | undefined;

  /**
   * How the 3-D view looks at the scene now: its axes (display coordinates, a millimetre in each: `mm` a unit), the
   * position, and the camera's right, up and back. From the scene's state, so it is known with Render off.
   */
  private viewNow(): { names: string[]; scales: number[]; units: string[]; position: [number, number, number]; right: V3; up: V3; back: V3 } | undefined {
    const part = <T>(key: string) => (this.ctx.viewer.statePart ? this.ctx.viewer.statePart(key) : (this.ctx.viewer.getState() as Record<string, unknown> | undefined)?.[key]) as T | undefined;
    const dims = part<Record<string, [number, string]>>("dimensions");
    const all = dims ? Object.keys(dims) : [];
    const shown = part<string[]>("displayDimensions") ?? all;
    const names = shown.slice(0, 3);
    if (names.length < 3 || names.some((n) => !["x", "y", "z"].includes(n) || dims?.[n] === undefined)) return undefined;
    const at = part<number[]>("position");
    const q = part<number[]>("projectionOrientation") ?? [0, 0, 0, 1];
    const axis = (v: V3): V3 => {
      const [x, y, z, w] = q, [a, b, c] = v;
      const t = [2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)];
      return [a + w * t[0] + y * t[2] - z * t[1], b + w * t[1] + z * t[0] - x * t[2], c + w * t[2] + x * t[1] - y * t[0]];
    };
    const down = axis([0, 1, 0]), forward = axis([0, 0, 1]);
    return {
      names,
      scales: names.map((n) => dims![n][0]),
      units: names.map((n) => dims![n][1]),
      position: names.map((n) => at?.[all.indexOf(n)] ?? this.lastFrame?.position[names.indexOf(n)] ?? NaN) as V3,
      right: axis([1, 0, 0]),
      up: down.map((v) => -v) as V3,
      back: forward.map((v) => -v) as V3,
    };
  }

  /** The tissue's box in a small copy (worked out once): what its pictures are framed on. */
  private readonly tissueBoxes = new WeakMap<Level8, { lo: number[]; hi: number[] }>();
  private tissueIn(level: Level8): { lo: number[]; hi: number[] } {
    let box = this.tissueBoxes.get(level);
    if (box === undefined) this.tissueBoxes.set(level, (box = tissueBox({ data: level.data, size: level.size }, level.pct.get(0) ?? 1)));
    return box;
  }

  /**
   * What a small picture of an image is drawn with: as the live view draws it, from its small copy, turned as the 3-D
   * view is and framed on the tissue; `as` a lighting style or cuts other than those set.
   */
  private quickSpec(layer: LayerInfo, copy: SmallCopy, as: { light?: string; cuts?: CropSet }, width: number, height: number): QuickSpec | undefined {
    const view = this.viewNow();
    const src = this.sourceOf(layer);
    if (view === undefined || src === undefined) return undefined;
    // Placed on the level the live view holds when there is one, so both have the same colours.
    const preset = this.layerPreset(layer, src, this.live.levelOf(src) ?? copy.level);
    if (preset === undefined) return undefined;
    const s = this.saved, level = copy.level;
    // The world here: millimetres along the view's axes.
    const placement = this.placementOf(layer);
    const mm = placement ? mul(rowMajor(placement), level.voxelToRas) : level.voxelToRas;
    const worldFromVox = [0, 1, 2].flatMap((i) => mm.slice(4 * "xyz".indexOf(view.names[i]), 4 * "xyz".indexOf(view.names[i]) + 4)).concat([0, 0, 0, 1]);
    // (The first image's preset gives the light, as in the live view; alone here, its own does.)
    const style = as.light === undefined ? undefined : LIGHTING[as.light];
    const key = as.light === undefined ? s.lightKey : (style?.key ?? 1);
    const env = { ...ENV, ...(preset.environment ?? {}), ...((as.light === undefined ? LIGHTING[s.lightStyle] : style)?.env ?? {}), scale: as.light === undefined ? s.envScale : (style?.envScale ?? 1) };
    const light = this.lightSpec(key);
    let dir = (light.camera_space === false ? light.direction : [0, 1, 2].map((a) => light.direction[0] * view.right[a] + light.direction[1] * view.up[a] + light.direction[2] * view.back[a])) as V3;
    dir = dir.map((x) => x / (Math.hypot(...dir) || 1)) as V3;
    const own = as.cuts ?? cropsOf(s, layer.name), all = cropsOf(s, null);
    // Planes are kept in the view's units; here in millimetres.
    const unit = view.scales.map((x, i) => x * (view.units[i] === "m" ? 1e3 : 1));
    const planes = [...all.planes, ...own.planes].filter((p) => p.on && p.normal.some((x) => x !== 0));
    const clips = [...clipPlanes([...all.cuts, ...own.cuts], view.position, view), ...planes.map((p) => planeClip(p, view))]
      .slice(0, MAX_CLIPS)
      .filter((c) => c.every(Number.isFinite))
      .map((c) => [c[0] / unit[0], c[1] / unit[1], c[2] / unit[2], c[3]] as [number, number, number, number]);
    const at = { m: mm, size: level.size };
    const boxes = [...own.boxes.map((b) => ({ b, f: b as { lo: number[]; hi: number[] } })), ...all.boxes.map((b) => ({ b, f: b.mm ? mmToFractions(b, at) : b }))]
      .filter(({ b }) => b.on && (b.keep || s.where === "host"))
      .map(({ b, f }) => ({ keep: b.keep, lo: f.lo.map((x, a) => x * level.size[a] - 0.5), hi: f.hi.map((x, a) => x * level.size[a] - 0.5) }));
    const box = this.tissueIn(level);
    // The live view's gradient is a voxel of its level's: the same edge across these larger voxels rises more.
    const drawn = level.levels?.find((l) => l.size[0] * l.size[1] * l.size[2] <= s.objectVoxels)?.voxelMm;
    const side = Math.cbrt(Math.abs(mm[0] * (mm[5] * mm[10] - mm[6] * mm[9]) - mm[1] * (mm[4] * mm[10] - mm[6] * mm[8]) + mm[2] * (mm[4] * mm[9] - mm[5] * mm[8])));
    return {
      width,
      height,
      worldFromVox,
      right: view.right,
      up: view.up,
      back: view.back,
      ...frameBox(box, worldFromVox, view.right, view.up, width / height),
      table: levelTable(preset, level),
      density: preset.density,
      shadeMix: preset.shade_mix ?? 0.8,
      gradScale: (preset.gradient_scale ?? 40) * (drawn && side > 0 ? Math.min(1, drawn / side) : 1),
      roughness: preset.roughness ?? 0.45,
      specular: preset.specular ?? 0.15,
      phaseG: preset.phase_g ?? 0,
      albedo: preset.albedo ?? 0.9,
      exposure: preset.exposure ?? 1,
      lightDir: dir,
      lightRgb: light.rgb.map((x) => x * (preset.light_scale ?? 1)) as V3,
      envTop: env.top as V3,
      envHorizon: env.horizon as V3,
      envBottom: env.bottom as V3,
      envScale: env.scale,
      clips,
      boxes,
    };
  }

  /** One request at a time; the latest view waits for it. `look`: what the picture of it is drawn for. */
  private send(sid: string, spec: ViewSpec, look: string): void {
    if (sid === "local") {
      this.local?.setView(spec, look);
      return;
    }
    if (this.sending) {
      this.queued = { spec, look };
      return;
    }
    this.sending = true;
    this.pendingView = this.opened!.service.setView(sid, spec)
      .then((r) => {
        if (this.opened?.id !== sid) return;
        if (this.viewRefused) {
          // A view the computer took after one it refused: the refusal is over.
          this.viewRefused = false;
          this.problem = "";
          this.statusUpdate?.();
        }
        this.views.set(r.version, { camera: spec.inv_view_projection, look });
        for (const k of this.views.keys()) if (k < r.version - 64) this.views.delete(k);
      })
      .catch((e) => {
        if (this.opened?.id !== sid) return;
        // The computer's GPU too busy for a larger view: the session stays, and Retry sends the view again.
        this.viewRefused = refusal(e) !== undefined;
        this.problem = (e as Error).message;
        this.statusUpdate?.();
      })
      .finally(() => {
        this.sending = false;
        this.pendingView = undefined;
        const q = this.queued;
        this.queued = undefined;
        // A view queued since is for the session open now (closing one drops what was queued for it).
        const now = this.session?.status === "ready" ? this.session.id : undefined;
        if (q !== undefined && now !== undefined) this.send(now, q.spec, q.look);
      });
  }

  // ------------------------------------------------------------------ movies
  /** Neuroglancer's 3-D camera now: its position, orientation and zoom. */
  private camera(): KeyframeCamera | undefined {
    const ng = this.ctx.viewer.getState() as { position?: unknown; projectionOrientation?: unknown; projectionScale?: unknown } | undefined;
    if (!Array.isArray(ng?.position)) return undefined;
    return {
      position: ng.position.slice() as number[],
      orientation: Array.isArray(ng.projectionOrientation) ? (ng.projectionOrientation.slice() as number[]) : [0, 0, 0, 1],
      scale: typeof ng.projectionScale === "number" ? ng.projectionScale : 256,
    };
  }

  /** A camera plane through the point the cursor was last over (else the view's position), across the view now. */
  private planeHere(name: string): CameraPlane | undefined {
    const f = this.lastFrame;
    if (f === undefined) {
      this.ctx.ui.toast("Look at the image in the 3-D view first.", "error");
      return undefined;
    }
    return planeFromView(f.invViewProjection, this.lastCursor ?? f.position, name);
  }

  /** A new camera plane of the image's own, through the tissue's centre, facing the camera, selected so its handles can move it at once. */
  private addPlane(): void {
    const scope = this.ownScope();
    const list = cropsOf(this.saved, scope).planes;
    const names = new Set(list.map((p) => p.name));
    let k = list.length + 1;
    while (names.has(`Plane ${k}`)) k++;
    const f = this.lastFrame;
    const centre = f && this.tissueCentre(f);
    const p = f && centre ? planeFromView(f.invViewProjection, centre, `Plane ${k}`) : this.planeHere(`Plane ${k}`);
    if (p === undefined || list.length >= LIMITS.maxClips) return;
    this.save((x) => editCrops(x, scope, (c) => void c.planes.push(p)));
    this.syncShapes();
    this.ctx.views.select(shapeId("plane", scope, list.length));
  }

  /** Sets a camera plane again, from the view now. */
  private setPlaneToView(scope: CropScope, i: number): void {
    const was = cropsOf(this.saved, scope).planes[i];
    const p = was && this.planeHere(was.name);
    if (p !== undefined) this.save((x) => editCrops(x, scope, (c) => void (c.planes[i] = { ...p, on: was.on })));
  }

  /** A keyframe of the view now (and the look), `at` an index to replace, else added two seconds after the last. */
  /** What a message that needs the image drawn offers; nothing when it is switched on already. */
  private switchOnAction(): { label: string; run(): void } | undefined {
    return this.saved.on ? undefined : { label: "Switch Render on", run: () => (this.save((x) => (x.on = true)), this.update()) };
  }

  /** What a message that needs a render computer offers. */
  private pairAction(): { label: string; run(): void } {
    return { label: "Pair a computer…", run: () => void this.ctx.commands.invoke(COMPUTE_SETTINGS.command, COMPUTE_SETTINGS.args) };
  }

  private addKeyframe(at?: number): void {
    // The view on screen, not the last one path-traced: that may be behind it, or not have come yet.
    const spec = this.currentSpec();
    if (spec === undefined) {
      this.ctx.ui.toast("Render a view first: switch Render on and look at the image in 3-D.", "error", this.switchOnAction());
      return;
    }
    const camera = this.camera();
    const f = this.lastFrame;
    const layers = f && Object.fromEntries(this.renderedLayers().map((l) => {
      const { clips, ids, crop } = this.cropsFor(l, f), density = this.densityOf(l);
      return [l.name, { clips, clip_ids: ids, crop, ...(density !== undefined ? { density } : {}) } satisfies KeyframeLayer];
    }));
    const frame = { view: { ...spec, scale: 1 }, ...(camera ? { camera } : {}), ...(layers ? { layers } : {}) };
    if (at !== undefined) return this.save((s) => (s.keyframes[at] = { time: s.keyframes[at].time, ...frame }));
    const last = this.saved.keyframes.at(-1)?.time ?? -2;
    this.save((s) => s.keyframes.push({ time: last + 2, ...frame }));
  }

  /** Moves the 3-D view back to where a keyframe was taken. */
  private goToKeyframe(i: number): void {
    const c = this.saved.keyframes[i]?.camera;
    if (c === undefined) {
      this.ctx.ui.toast("This keyframe was made before keyframes kept their camera: replace it to go back to it.", "error");
      return;
    }
    this.ctx.viewer.patchState((ng) => {
      const s = ng as { position?: number[]; projectionOrientation?: number[]; projectionScale?: number };
      s.position = c.position.slice();
      s.projectionOrientation = c.orientation.slice();
      s.projectionScale = c.scale;
    });
  }

  /** Every geometry part wanted is read and built as asked, and the surfaces packed from them. */
  private geometrySettled(): boolean {
    for (const e of this.points.values()) {
      for (const k of e.wanted) {
        const p = e.parts.get(k);
        if (p === undefined || p.failed) continue;
        if (p.wantKey !== p.readKey || p.building !== undefined || p.done === undefined) return false;
      }
    }
    return true;
  }

  /** The picture being taken, or the last one taken (until it is closed). */
  private shot: Shot | undefined;
  private shotUpdate: (() => void) | undefined;
  /** Shows the shot's progress in the parts already there; false when they are not (it is drawn whole). */
  private shotProgress: (() => boolean) | undefined;

  private setShot(shot: Shot | undefined): void {
    if (this.shot?.url && this.shot.url !== shot?.url) URL.revokeObjectURL(this.shot.url);
    this.shot = shot;
    this.shotUpdate?.();
  }

  private forgetShot(): void {
    if (this.shot?.url) URL.revokeObjectURL(this.shot.url);
    this.shot = undefined;
  }

  /** The picture being taken as a bar, what it is doing and Cancel; once taken, the picture, and what can be done with it. */
  private shotElement(shot: Shot): HTMLElement {
    this.shotProgress = undefined;
    if (shot.state === "running") {
      const bar = el("progress", { max: "1", "aria-label": "Taking the picture" });
      const words = el("span", { class: "status-text", role: "status" });
      const show = () => {
        const now = this.shot;
        if (now?.state !== "running" || !bar.isConnected) return false;
        if (now.fraction === undefined) bar.removeAttribute("value");
        else bar.value = now.fraction;
        if (words.textContent !== now.text) words.textContent = now.text;
        return true;
      };
      words.textContent = shot.text;
      if (shot.fraction !== undefined) bar.value = shot.fraction;
      this.shotProgress = show;
      return el("div", { class: "ar-shot" }, bar, el("div", { class: "row" }, words, button("Stop", () => this.shot?.cancel?.())));
    }
    return el("figure", { class: "ar-shot" },
      el("img", { src: shot.url, alt: `The picture taken: ${shot.name}` }),
      el("figcaption", { class: "hint" }, shot.text),
      el("div", { class: "row" },
        button("Save again", () => shot.blob && downloadBlob(shot.blob, shot.name)),
        button("Copy", () => void this.copyShot(shot)),
        button("Close", () => this.setShot(undefined))));
  }

  private async copyShot(shot: Shot): Promise<void> {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": shot.blob! })]);
      this.ctx.ui.toast("Picture copied.");
    } catch (e) {
      this.ctx.ui.toast(`The picture could not be copied: ${(e as Error).message}`, "error");
    }
  }

  /** The record of a picture, movie or splat of the rendering now: the layers in it, each image at the level drawn, and the view with its look. */
  private record(what: string, settings: Record<string, unknown>): Promise<ResultRecord> {
    const here = this.saved.where === "browser";
    const images: ImageUse[] = this.renderedLayers().map((l, i) => {
      const level = here ? this.live.levelOf(this.sourceOf(l) ?? "") : undefined;
      const remote = here || i > 0 ? undefined : (this.session?.volume as Partial<VolumeMeta> | undefined);
      const path = level?.path ?? remote?.level;
      const at = (level?.levels ?? remote?.levels)?.findIndex((x) => x.path === path) ?? -1;
      // A layer of geometry has no voxels of its own.
      return this.isVectors(l) ? { name: l.name, source: l.sources[0] } : { layer: l.name, ...(at >= 0 ? { level: at } : {}), voxelSize: remote?.voxel_mm ?? (level && voxelSizeOf(level.voxelToRas)) };
    });
    const segs = this.segmentations();
    const labels = this.saved.regions ? (segs.find((l) => l.name === this.saved.labels) ?? segs[0]) : undefined;
    const objects = this.objectsSpec() === undefined ? undefined : (this.vectorsAlone() ?? this.objectsLayer());
    for (const l of [labels, objects]) if (l !== undefined && !images.some((i) => (i.layer ?? i.name) === l.name)) images.push({ name: l.name, source: l.sources[0] });
    return makeRecord(this.ctx, { tool: `Anatomical rendering: ${what}`, settings: { rendered_on: here ? "this browser" : "a render computer", ...settings, view: this.currentSpec() }, images });
  }

  /** The file a picture is saved as: what it is of, and its look. */
  private pictureName(): string {
    const l = this.target();
    return `${safeFileName([l?.name, l && !this.isVectors(l) ? this.presetName(l).replace(/^General: /, "") : undefined].filter(Boolean).join(" "), "anatomical-rendering")}.png`;
  }

  /**
   * The 3-D view as it is, path-traced at the Picture card's size and quality, shown in the panel and saved: made in
   * this browser or on the render computer. With Render off it is switched on first, and the image waited for.
   */
  private async takePicture(): Promise<void> {
    if (this.stillRunning) return this.ctx.ui.toast("A picture is already being taken.", "error");
    const m = movieSettings(this.saved.movie);
    const samples = stillSamples(m.samples);
    const tooLarge = stillProblem(m.width, m.height, samples);
    if (tooLarge) return this.ctx.ui.toast(tooLarge, "error");
    const edited = this.edited();
    if (!this.saved.on || this.target() === undefined) {
      if (edited !== undefined && !this.isOn(edited)) this.setLayerOn(edited, true);
      else this.setOn(true);
      if (!this.saved.on) return;
    }
    this.ensure3d();
    this.stillRunning = true;
    const stop = new AbortController();
    this.setShot({ state: "running", text: "Getting ready", name: "", cancel: () => stop.abort() });
    this.panelUpdate?.();
    const host = this.saved.where === "host";
    const started = performance.now();
    try {
      await this.ctx.jobs.run(`Picture ${m.width} × ${m.height}, ${samples} samples${host ? "" : " (this browser)"}`, async (job) => {
        const control: JobControl = {
          get cancelled() {
            return job.cancelled;
          },
          signal: job.signal,
          progress: (fraction, text = "") => {
            job.progress(fraction, text);
            if (this.shot?.state !== "running") return;
            this.shot = { ...this.shot, fraction, text: text.charAt(0).toUpperCase() + text.slice(1) };
            this.shotUpdate?.();
          },
        };
        await this.readyForPicture(control);
        const record = await this.record("picture", { width: m.width, height: m.height, samples });
        const blob = await pngWithRecord(host ? await this.stillOnHost(control, m, samples, record) : await this.stillHere(control, m, samples), record);
        const name = this.pictureName();
        downloadBlob(blob, name);
        this.setShot({ state: "done", name, blob, url: URL.createObjectURL(blob), text: `${m.width} × ${m.height}, ${samples} light paths a pixel, taken in ${duration((performance.now() - started) / 1000)}. Saved as ${name}.` });
      });
    } catch (e) {
      this.setShot(undefined);
      if ((e as Error).message !== "cancelled") this.jobFailed("Picture", e, () => void this.takePicture());
    } finally {
      this.stillRunning = false;
      if (this.stillBudget !== undefined) {
        this.stillBudget = undefined;
        this.update();
      }
      this.panelUpdate?.();
    }
  }

  /** Waits until the image is read and the 3-D view has drawn it (or the render computer has it open). */
  private async readyForPicture(job: JobControl): Promise<void> {
    const host = this.saved.where === "host";
    const ready = () => (host ? this.session?.status === "ready" && this.opened !== undefined : this.live.ready() && this.live.drawn) && this.currentSpec() !== undefined;
    while (!ready()) {
      if (job.cancelled) throw new Error("cancelled");
      const now = this.status();
      if (now.error !== undefined) throw new Error(now.error);
      if (!host && this.live.failure) throw new Error(this.live.failure);
      if (!this.saved.on || this.target() === undefined) throw new Error("cancelled");
      job.progress(undefined, now.progress ?? "waiting for the 3-D view");
      await sleep(200);
    }
  }

  /**
   * A still of the view made in this browser: the geometry read at four times its budget (at most what can be
   * traced), then the view path-traced at the picture's size.
   */
  private async stillHere(job: JobControl, m: { width: number; height: number }, samples: number): Promise<Blob> {
    await this.finerGeometry(job);
    const frame = this.lastFrame!;
    // The camera now, at the still's shape (its height's view kept).
    const a = frame.width / frame.height / (m.width / m.height);
    const viewProjection = Float32Array.from(frame.viewProjection, (x, i) => (i % 4 === 0 ? x * a : x));
    const invViewProjection = Float32Array.from(frame.invViewProjection, (x, i) => (i < 4 ? x / a : x));
    // The light is held first (a fifth of the bar); the time left is told by the path tracing alone, which takes most of it.
    let since: number | undefined;
    // Looked at as often as frames are drawn, and between them: a slow frame does not hold a cancel back.
    const watch = setInterval(() => job.cancelled && this.live.cancelStill(), 200);
    try {
      const image = await this.live.still({ invViewProjection, viewProjection, width: m.width, height: m.height, samples }, (f) => {
        if (f <= 0.2) return job.progress(f, "working out the light");
        since ??= performance.now();
        const done = (f - 0.2) / 0.8;
        const left = timeLeft(done, (performance.now() - since) / 1000);
        job.progress(f, `path-tracing, ${Math.floor(done * 100)} %${left ? `, ${left}` : ""}`);
      });
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d")!.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      if (blob === null) throw new Error("the picture could not be saved");
      return blob;
    } finally {
      clearInterval(watch);
    }
  }

  /** For a still or a movie made here: the geometry read at four times its budget (at most what can be traced), once read. */
  private async finerGeometry(job: JobControl): Promise<void> {
    if (!this.renderedLayers().some((l) => this.isVectors(l)) || this.saved.geometryBudget >= GEO_MAX) return;
    this.stillBudget = Math.min(GEO_MAX, 4 * this.saved.geometryBudget);
    this.update();
    job.progress(undefined, "reading the geometry finer");
    // (A frame first: the parts asked for again.)
    await sleep(300);
    while (!this.geometrySettled()) {
      if (job.cancelled) throw new Error("cancelled");
      await sleep(300);
    }
  }

  /**
   * A movie made in this browser (the keyframes', or the view now turned as `rotation` says): each frame path-traced
   * as a still is, at the Picture card's size and samples, the geometry read finer for it; encoded as H.264 in an MP4
   * (WebCodecs), as a job; saved as a download. The camera, the cuts and crops, the densities, the exposure and the
   * light move through the keyframes as the render computer's would (movie_camera.ts, movie_scene.ts); the layers drawn
   * and their presets are the view's now throughout.
   */
  private async movieHere(rotation?: Saved["rotation"]): Promise<void> {
    if (this.lastFrame === undefined || !this.live.ready()) return this.ctx.ui.toast("Nothing is drawn here yet. Switch Render on and look at the image in 3-D.", "error", this.switchOnAction());
    if (this.stillRunning) return this.ctx.ui.toast("A still or a movie is already rendering.", "error");
    if (!canEncodeMp4()) return this.ctx.ui.toast("This browser cannot make movies (it has no WebCodecs video encoder); render them on a computer.", "error");
    const m = movieSettings(this.saved.movie);
    const aspect = m.width / m.height;
    let views: MovieView[];
    // How the cuts, the look and the light change from frame to frame, with the camera.
    let scenes: (SceneMoment | undefined)[] = [];
    try {
      if (rotation) {
        const spec = this.currentSpec();
        if (spec === undefined) return this.ctx.ui.toast("Nothing is drawn here yet. Switch Render on and look at the image in 3-D.", "error", this.switchOnAction());
        views = rotationFrames(spec.inv_view_projection, spec.orbit_center, rotation.axis, rotation.degrees, rotation.step, aspect);
      } else {
        if (this.saved.keyframes.length < 2) return this.ctx.ui.toast("Add two keyframes or more first.", "error", { label: "Add this view", run: () => this.addKeyframe() });
        const keys = [...this.saved.keyframes].sort((p, q) => p.time - q.time), frame = this.lastFrame;
        views = framesFor(keys.map((k) => ({ time: k.time, inv: k.view.inv_view_projection, center: k.view.orbit_center })), m.fps, m.easing, aspect);
        const along = sceneAlong(keys, (layer) => this.movieCorners(layer, frame));
        if (along) scenes = momentsFor(keys.map((k) => k.time), m.fps, m.easing).map(along);
      }
    } catch (e) {
      return this.ctx.ui.toast(`Movie: ${(e as Error).message}`, "error");
    }
    const tooLarge = stillProblem(m.width, m.height, m.samples);
    if (tooLarge) return this.ctx.ui.toast(tooLarge, "error");
    this.stillRunning = true;
    this.panelUpdate?.();
    const n = views.length;
    const name = `Movie ${m.width} × ${m.height}, ${n} frames at ${m.samples} samples (this browser)`;
    try {
      await this.ctx.jobs.run(name, async (job) => {
        await this.finerGeometry(job);
        const record = this.record("movie", { width: m.width, height: m.height, samples: m.samples, frames: n, frames_per_second: m.fps, ...(rotation ? { rotation } : { easing: m.easing, keyframes: this.saved.keyframes.map((k) => ({ time: k.time, inv_view_projection: k.view.inv_view_projection })) }) });
        const canvas = document.createElement("canvas");
        canvas.width = m.width;
        canvas.height = m.height;
        const c2 = canvas.getContext("2d")!;
        const started = performance.now();
        const blob = await encodeMp4(m.width, m.height, m.fps, n, async (i) => {
          this.moment = scenes[i];
          const image = await this.live.still({ ...views[i], width: m.width, height: m.height, samples: m.samples }, (f) => {
            if (job.cancelled) this.live.cancelStill();
            const done = (i + f) / n;
            const left = i > 0 || f > 0.5 ? ` (about ${Math.ceil(((performance.now() - started) / done) * (1 - done) / 60000)} min left)` : "";
            job.progress(done, `frame ${i + 1} of ${n}${left}`);
          });
          // Over black (a video has no transparency).
          c2.fillStyle = "#000";
          c2.fillRect(0, 0, m.width, m.height);
          c2.drawImage(await createImageBitmap(new ImageData(image.rgba, image.width, image.height)), 0, 0);
          return canvas;
        }, () => job.cancelled);
        const file = rotation ? `rotation-${rotation.axis}-${rotation.degrees}.mp4` : "anatomical-rendering.mp4";
        downloadBlob(blob, file);
        await saveRecord(this.ctx, record, file);
      });
    } catch (e) {
      if ((e as Error).message !== "cancelled") this.jobFailed("Movie", e, () => void this.movieHere(rotation));
    } finally {
      this.stillRunning = false;
      this.moment = undefined;
      this.live.onRedraw?.();
      if (this.stillBudget !== undefined) {
        this.stillBudget = undefined;
        this.update();
      }
      this.panelUpdate?.();
    }
  }

  /** The view now, full size, for a still, a rotation or a keyframe. */
  private currentSpec(): ViewSpec | undefined {
    const f = this.lastFrame;
    return f ? this.viewSpec(f, 1) : this.lastSpec;
  }

  /** The view now path-traced on the render computer (listed with its jobs, so a reload can still fetch it). */
  private async stillOnHost(job: JobControl, m: { width: number; height: number }, samples: number, made: ResultRecord): Promise<Blob> {
    const service = this.opened!.service, view = this.currentSpec()!;
    const info = await service.still(this.session!.id, { view, width: m.width, height: m.height, samples, name: "anatomical-rendering" });
    const done = await this.follow("still", service, info, `Still ${m.width} × ${m.height}, ${samples} samples`, job, made);
    if (done.status === "cancelled") throw new Error("cancelled");
    if (done.status !== "done") throw new Error(done.error ?? done.status);
    return service.stillFile(info.id);
  }

  // ------------------------------------------------------------------ jobs
  /** A job the computer refused for now (its GPU busy, too many waiting, its disk nearly full): said in the status line, with Retry. */
  private refused: { text: string; retry: () => void } | undefined;

  /** A job that failed to start or ended badly: a refusal that may pass goes to the status line with Retry, anything else to a toast. */
  private jobFailed(what: string, e: unknown, retry: () => void): void {
    const r = refusal(e);
    if (r?.retry) {
      this.refused = { text: `${what}: ${r.text}`, retry };
      this.statusUpdate?.();
    } else this.ctx.ui.toast(`${what}: ${(e as Error).message}`, "error");
  }

  /** Records a job in the list kept in this browser, and shows it. */
  private recordJob(job: JobRecord): void {
    this.jobs = putJob(this.jobs, job);
    this.ctx.settings.set(JOBS_KEY, this.jobs);
    this.jobsUpdate?.();
  }

  private jobsUpdate: (() => void) | undefined;

  /**
   * Follows a job on its computer until it stops: its progress in the list
   * (kept in this browser) and in Activity's `job`, whose Cancel cancels it
   * on the computer.  A job the computer no longer knows is "gone".
   */
  private async follow(kind: JobKind, service: RenderService, first: { id: string; status: string; progress: number; message: string; error: string | null; files?: string[]; jobs_ahead?: number; ahead?: number }, name: string, job?: JobControl, made?: ResultRecord): Promise<JobRecord> {
    const host = service.link.label ?? "";
    const key = `${kind}:${host}:${first.id}`;
    const known = this.jobs.find((j) => j.kind === kind && j.id === first.id && j.host === host);
    made ??= known?.made;
    const started = known?.started ?? Date.now();
    const record = (i: typeof first): JobRecord => ({
      kind,
      id: first.id,
      host,
      name,
      status: i.status as JobRecord["status"],
      progress: i.progress,
      message: i.message,
      ...(i.error ? { error: i.error } : {}),
      ...(i.files ? { files: i.files } : {}),
      ...(i.status === "queued" && (i.jobs_ahead ?? i.ahead) !== undefined ? { ahead: i.jobs_ahead ?? i.ahead } : {}),
      started,
      ...(made ? { made } : {}),
    });
    let rec = record(first);
    this.recordJob(rec);
    void this.refreshInfo(service);
    this.following.add(key);
    let asked = false;
    try {
      while (!finished(rec.status) && !this.disposed) {
        if (job?.cancelled && !asked) {
          asked = true;
          await this.cancelJob(service, rec);
        }
        job?.progress(rec.progress, jobProgress(rec));
        await sleep(kind === "splat" ? 2000 : kind === "movie" ? 1000 : 500);
        try {
          const was = rec.status;
          rec = record(kind === "still" ? await service.stillInfo(first.id) : kind === "movie" ? await service.movieInfo(first.id) : await service.splatInfo(first.id));
          // A job started or ended: the Remote card's queue and budget change.
          if (rec.status !== was) void this.refreshInfo(service);
        } catch (e) {
          if (!(e instanceof ServiceError && e.status === 404)) throw e;
          rec = { ...rec, status: "gone" };
        }
        this.recordJob(rec);
      }
    } finally {
      this.following.delete(key);
    }
    return rec;
  }

  private cancelJob(service: RenderService, j: Pick<JobRecord, "kind" | "id">): Promise<unknown> {
    const cancel = j.kind === "still" ? service.cancelStill(j.id) : j.kind === "movie" ? service.cancelMovie(j.id) : service.cancelSplat(j.id);
    return cancel.catch(() => undefined);
  }

  /** After a reload (or connecting again): follows the jobs still running on this computer, in Activity too. */
  private resumeJobs(service: RenderService): void {
    const host = service.link.label ?? "";
    for (const j of this.jobs) {
      if (finished(j.status) || j.host !== host || this.following.has(`${j.kind}:${host}:${j.id}`)) continue;
      const title = `${j.kind === "still" ? "Still" : j.kind === "movie" ? "Movie" : "Splat"}: ${j.name}`;
      void this.ctx.jobs
        .run(title, (job) => this.follow(j.kind, service, { ...j, error: j.error ?? null }, j.name, job))
        .catch((e) => this.ctx.log.error(`${title}: ${(e as Error).message}`));
    }
  }

  /** The service a job runs on, when this page is connected to its computer. */
  private serviceFor(j: JobRecord): RenderService | undefined {
    return this.service !== undefined && this.serviceInfo !== undefined && (this.service.link.label ?? "") === j.host ? this.service : undefined;
  }

  /** Saves a finished job's file: the still's PNG, the movie's MP4, the splat. */
  private async download(j: JobRecord): Promise<void> {
    const service = this.serviceFor(j);
    if (service === undefined) return this.ctx.ui.toast(`${j.host} does not answer. Start its runner, or pair it again.`, "error", this.pairAction());
    try {
      if (j.kind === "still") {
        const png = await service.stillFile(j.id);
        downloadBlob(j.made ? await pngWithRecord(png, j.made) : png, "anatomical-rendering.png");
        return;
      }
      const name = j.kind === "movie" ? `${j.name}.mp4` : "anatomical-rendering.splat";
      downloadBlob(j.kind === "movie" ? await service.movieFile(j.id) : new Blob([await service.splatFile(j.id, "scene.splat")]), name);
      if (j.made) await saveRecord(this.ctx, j.made, name);
    } catch (e) {
      if (e instanceof ServiceError && e.status === 404) this.recordJob({ ...j, status: "gone" });
      this.ctx.ui.toast(`${j.name}: ${(e as Error).message}`, "error");
    }
  }

  private async renderRotation(): Promise<void> {
    if (this.saved.where === "browser") return this.movieHere(this.saved.rotation);
    const view = this.currentSpec();
    if (view === undefined) return;
    const r = this.saved.rotation;
    this.renderMovie({ keyframes: [{ time: 0, view: { ...view, scale: 1 } }], rotation: r, name: `rotation-${r.axis}-${r.degrees}` });
  }

  /**
   * The scene the render computer opens for the movie, as a session for the view now is opened (`ensureSession`):
   * the image, the labels when a keyframe shows them, the objects when on; and what cannot go in it.
   */
  private planScene(): { scene?: PlanScene; problems: string[] } {
    const target = this.target();
    const url = target ? this.sourceOf(target) : undefined;
    if (target === undefined || url === undefined) return { problems: ["Choose an image to render first."] };
    const problems: string[] = [];
    const alone = url.startsWith(OBJECTS_ONLY);
    const at = this.volumeAt(target);
    const volume = {
      url,
      budget: this.saved.budget,
      ...(this.saved.jar && !alone ? { cylinder: JAR_FRACTION } : {}),
      ...(at.channel ? { channel: at.channel } : {}),
      ...(at.time ? { time: at.time } : {}),
    };
    const keys = this.saved.keyframes;
    // The labels: those chosen, whether shown now or not, when a keyframe shows them.
    const segs = this.segmentations();
    const l = segs.find((s) => s.name === this.saved.labels) ?? segs[0];
    const labels = keys.some((k) => shows(k, "labels")) && l ? omeZarrSource(l.sources[0]) : undefined;
    if (keys.some((k) => shows(k, "labels")) && labels === undefined) problems.push("A keyframe shows labels, but there is no label image to read them from.");
    const objects = this.objectsSpec();
    if (keys.some((k) => shows(k, "objects")) && objects === undefined) problems.push("A keyframe shows objects: switch Objects on (on a render computer) so the plan has them.");
    const remote = (u: string) => /^(https?|gs|s3):\/\//.test(u.replace(/^zarr:\/\//, "")) || u.startsWith(OBJECTS_ONLY);
    for (const u of [url, labels, (objects as { url?: string } | undefined)?.url]) {
      if (u !== undefined && !remote(u)) problems.push(`${u} is on this computer: another computer needs it at the same path.`);
    }
    return { scene: { volume, ...(labels ? { labels: { url: labels } } : {}), ...(objects ? { objects: objects as unknown as Record<string, unknown> } : {}) }, problems };
  }

  /** The keyframes, the movie's settings and the scene, saved as a movie plan (movie_plan.ts) for another computer to render. */
  private savePlan(): void {
    if (this.saved.keyframes.length < 2) return this.ctx.ui.toast("Add two keyframes or more first.", "error", { label: "Add this view", run: () => this.addKeyframe() });
    const { scene, problems } = this.planScene();
    if (scene === undefined) return this.ctx.ui.toast(problems[0], "error");
    const m = movieSettings(this.saved.movie);
    const name = (this.target()?.name ?? "movie").replace(/[^\w.-]+/g, "-").slice(0, 60) || "movie";
    const plan = makePlan(scene, { fps: m.fps, width: m.width, height: m.height, samples: m.samples, easing: m.easing, blend: m.blend, name }, this.saved.keyframes);
    downloadBlob(new Blob([JSON.stringify(plan, null, 1)], { type: "application/json" }), `${name}.movie.json`);
    if (problems.length > 0) this.ctx.ui.toast(`Movie plan saved. ${problems.join(" ")}`, "info");
  }

  /** A movie plan's keyframes and settings taken in place of these (its scene is not opened: that is the layers'). */
  private loadPlan(): void {
    const input = el("input", { type: "file", accept: ".json,application/json" }) as HTMLInputElement;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const plan = readPlan(await file.text());
        this.save((x) => {
          x.keyframes = plan.keyframes;
          const { name: _name, ...movie } = plan.movie;
          x.movie = { ...x.movie, ...movie };
        });
        const target = this.target();
        const here = target ? this.sourceOf(target) : undefined;
        if (here !== plan.scene.volume.url) this.ctx.ui.toast(`Movie plan loaded. Its image is ${plan.scene.volume.url}; the one rendered here is ${here ?? "none"}.`, "info");
        this.panelUpdate?.();
      } catch (e) {
        this.ctx.ui.toast(`Movie plan: ${(e as Error).message}`, "error");
      }
    };
    input.click();
  }

  private loadPresetFile(): void {
    const input = el("input", { type: "file", accept: ".json,application/json" }) as HTMLInputElement;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        const list = (Array.isArray(data) ? data : [data]).filter((p) => p && typeof p.name === "string" && Array.isArray(p.stops));
        if (list.length === 0) throw new Error("no preset in it (a preset has a name and stops)");
        this.save((x) => {
          const names = new Set(list.map((p: { name: string }) => p.name));
          x.customPresets = [...x.customPresets.filter((p) => !names.has(p.name as string)), ...list];
          const edited = this.edited();
          if (edited !== undefined) x.looks = { ...x.looks, [edited.name]: { ...x.looks[edited.name], preset: list[0].name } };
          else x.preset = list[0].name;
        });
        this.panelUpdate?.();
      } catch (e) {
        this.ctx.ui.toast(`Preset file: ${(e as Error).message}`, "error");
      }
    };
    input.click();
  }

  /** The movie's request: the keyframes (or `extra`'s, a rotation), at the movie's size and samples, or `small` for a preview. */
  private movieSpec(extra: Record<string, unknown> | undefined, small: boolean): Record<string, unknown> {
    const m = movieSettings(this.saved.movie);
    const spec: Record<string, unknown> = { keyframes: this.saved.keyframes, fps: m.fps, width: m.width, height: m.height, samples: m.samples, easing: m.easing, blend: m.blend, name: "anatomical-rendering", ...(extra ?? {}) };
    if (!small) return spec;
    // A quick look: about 384 pixels on the longer side, few samples, fewer frames.
    const k = 384 / Math.max(m.width, m.height, 1);
    const even = (v: number) => Math.max(16, 2 * Math.round((v * Math.min(1, k)) / 2));
    const rotation = extra?.rotation as { step?: number } | undefined;
    return {
      ...spec,
      width: even(m.width),
      height: even(m.height),
      samples: Math.min(8, m.samples),
      fps: Math.min(12, m.fps),
      crf: 30,
      name: "preview",
      ...(rotation ? { rotation: { ...rotation, step: Math.max(6, (rotation.step ?? 2) * 3) } } : {}),
    };
  }

  /**
   * A movie (the keyframes', or `extra`'s rotation): first a small, quick
   * preview in a window, played over and over; from there, the movie itself
   * as a job (its progress in the panel and in Activity) while the view stays live.
   */
  private renderMovie(extra?: Record<string, unknown>): void {
    if (extra === undefined && this.saved.where === "browser") return void this.movieHere();
    const sid = this.session?.id;
    const service = this.service;
    if (sid === undefined || service === undefined) return this.ctx.ui.toast("Choose a computer under Runs on and switch Render on first.", "error", this.pairAction());
    if (extra === undefined && this.saved.keyframes.length < 2) return this.ctx.ui.toast("Add two keyframes or more first.", "error", { label: "Add this view", run: () => this.addKeyframe() });
    if (this.serviceInfo?.ffmpeg === false) return this.ctx.ui.toast(NO_FFMPEG, "error");
    const m = movieSettings(this.saved.movie);
    let preview: MovieInfo | undefined;
    let url: string | undefined;
    this.ctx.ui.sheet("Movie preview", (body, close) => {
      const bar = el("progress", { max: "1", value: "0", "aria-label": "Preview" }) as HTMLProgressElement;
      const note = el("span", { class: "muted" }, "Rendering a preview…");
      const stage = el("div", { class: "ar-preview" }, bar, note);
      const go = button(`Render the movie (${m.width}×${m.height}, ${m.samples} samples)`, () => {
        close();
        void this.movieJob(sid, this.movieSpec(extra, false));
      }, undefined, "btn primary");
      body.append(stage, el("div", { class: "row" }, go, info("It renders in the background, its progress under Movie and in Activity; the view stays live.", "About rendering the movie")));
      let open = true;
      void (async () => {
        try {
          preview = await service.movie(sid, this.movieSpec(extra, true));
          while (open && (preview.status === "queued" || preview.status === "running")) {
            bar.value = preview.progress;
            note.textContent = preview.status === "queued" || /^waiting/i.test(preview.message)
              ? `Preview ${jobProgress({ status: preview.status, progress: preview.progress, message: preview.message, ahead: preview.jobs_ahead })}`
              : preview.message || "Rendering a preview…";
            await new Promise((r) => setTimeout(r, 400));
            preview = await service.movieInfo(preview.id);
          }
          if (!open) return;
          if (preview.status !== "done") throw new Error(preview.error ?? preview.status);
          url = URL.createObjectURL(await service.movieFile(preview.id));
          if (!open) return;
          stage.replaceChildren(el("video", { src: url, autoplay: true, loop: true, muted: true, playsinline: true, controls: true, class: "ar-video" }));
        } catch (e) {
          if (!open) return;
          // Refused for now (the GPU busy, too many jobs waiting, the disk nearly full): Retry asks again.
          const r = refusal(e);
          stage.replaceChildren(el("p", { class: "empty error" }, r ? r.text : `The preview failed: ${(e as Error).message}`));
          if (r?.retry) stage.append(el("div", { class: "row" }, button("Retry", () => (close(), this.renderMovie(extra)))));
        }
      })();
      return () => {
        open = false;
        if (preview && (preview.status === "queued" || preview.status === "running")) void service.cancelMovie(preview.id).catch(() => undefined);
        if (url) URL.revokeObjectURL(url);
      };
    }, { wide: true });
  }

  /** The movie as a job: progress and cancel in the panel and in Activity; saved as a download when done. */
  private async movieJob(sid: string, spec: Record<string, unknown>): Promise<void> {
    const service = this.service!;
    const name = String(spec.name ?? "movie");
    try {
      await this.ctx.jobs.run(`Movie: ${name}`, async (job) => {
        const made = await this.record("movie", { movie: spec });
        const info = await service.movie(sid, spec);
        const done = await this.follow("movie", service, info, name, job, made);
        if (done.status !== "done") throw new Error(done.error ?? done.status);
        downloadBlob(await service.movieFile(info.id), `${name}.mp4`);
        await saveRecord(this.ctx, made, `${name}.mp4`);
      });
    } catch (e) {
      this.jobFailed("Movie", e, () => void this.movieJob(this.session?.status === "ready" ? this.session.id : sid, spec));
    }
  }

  // ------------------------------------------------------------------ splats
  /**
   * Gaussian splats of the view on the host: the view's look (preset, colours, light held where it is,
   * cuts, crops) path-traced from all round it, then fitted; a job in the panel and in Activity while it runs.
   */
  private async makeSplat(): Promise<void> {
    const sid = this.session?.id;
    const view = this.currentSpec();
    if (sid === undefined || view === undefined || this.service === undefined) {
      this.ctx.ui.toast("Render a view on a computer first: the splat is made from it.", "error", this.pairAction());
      return;
    }
    const sp = this.saved.splat;
    const fit = this.serviceInfo?.splats;
    if (sp.steps > 0 && fit && !fit.ready) {
      const ok = await this.ctx.ui.confirm(`This computer cannot fit splats (${fit.error ?? "no splat Python"}). Render the ${sp.views} views only? They can be fitted later on a computer that can.`);
      if (!ok) return;
    }
    const service = this.service;
    const name = `Splat of ${this.saved.layer ?? "the view"}`;
    try {
      const done = await this.ctx.jobs.run(name, async (job) => {
        const settings = { views: sp.views, size: sp.size, samples: sp.samples, cover: sp.cover, steps: sp.steps };
        const made = await this.record("splat", settings);
        const info = await service.splat(sid, { view: { ...view, scale: 1 }, ...settings, name: this.saved.layer ?? "view" });
        const rec = await this.follow("splat", service, info, name, job, made);
        if (rec.status !== "done") throw new Error(rec.error ?? rec.status);
        return rec;
      });
      if (done.files?.includes("scene.splat")) this.ctx.ui.toast(`Splat made: ${done.message}`);
    } catch (e) {
      this.jobFailed("Splat", e, () => void this.makeSplat());
    }
  }

  /** A finished splat, in a sheet over the page. */
  private async viewSplat(j: JobRecord): Promise<void> {
    const service = this.serviceFor(j);
    if (service === undefined) return this.ctx.ui.toast(`${j.host} does not answer. Start its runner, or pair it again.`, "error", this.pairAction());
    try {
      const [data, cams] = await Promise.all([service.splatFile(j.id, "scene.splat"), service.splatFile(j.id, "cameras.json")]);
      const meta = JSON.parse(new TextDecoder().decode(cams)) as { centre: number[]; frames: { c2w: number[][]; fovy: number }[] };
      const camera: SplatCamera | undefined = meta.frames[0] ? { c2w: meta.frames[0].c2w, fovy: meta.frames[0].fovy, centre: meta.centre } : undefined;
      const save = (file: string, as: string) => () => void service.splatFile(j.id, file).then((b) => {
        downloadBlob(new Blob([b]), as);
        if (j.made) void saveRecord(this.ctx, j.made, as);
      });
      showSplats(this.ctx.ui.sheet, j.name, parseSplat(data), camera, [
        ["Download .splat", save("scene.splat", "anatomical-rendering.splat")],
        ...(j.files?.includes("splat.ply") ? [["Download .ply", save("splat.ply", "anatomical-rendering.ply")] as [string, () => void]] : []),
      ]);
    } catch (e) {
      this.ctx.ui.toast(`Splat: ${(e as Error).message}`, "error");
    }
  }

  /** A `.splat` or `.ply` splat file from this device, in the viewer. */
  private openSplatFile(): void {
    const input = el("input", { type: "file", accept: ".splat,.ply" }) as HTMLInputElement;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const data = await file.arrayBuffer();
        showSplats(this.ctx.ui.sheet, file.name, file.name.toLowerCase().endsWith(".ply") ? parsePly(data) : parseSplat(data), undefined);
      } catch (e) {
        this.ctx.ui.toast(`Splat file: ${(e as Error).message}`, "error");
      }
    };
    input.click();
  }

  // ------------------------------------------------------------------ panel
  /**
   * What the status line says: an error (with what mends it), else work
   * under way (the image loading); nothing otherwise.  What the panel shows
   * already (the GPU, Render off, the level, samples) is not repeated.
   */
  private status(): { error?: string; action?: "retry" | "pair" | "again"; progress?: string } {
    const host = this.saved.where === "host";
    if (host && this.connectProblem && this.connecting === undefined) return { error: this.connectProblem, action: this.service === undefined ? "pair" : "retry" };
    const s = host ? this.session : undefined;
    if (this.problem) return { error: this.problem, action: "retry" };
    if (s?.status === "failed") return { error: `Failed: ${s.error ?? "unknown error"}`, action: "retry" };
    if (this.refused) return { error: this.refused.text, action: "again" };
    if (!this.saved.on) return {};
    if (host && this.connecting !== undefined) return { progress: `Connecting to ${this.link()?.label ?? "the render computer"}…` };
    if (s?.status === "loading") return { progress: `Loading: ${s.message} (${Math.round(s.progress * 100)}%)` };
    if (!host && this.local && !this.local.ready && this.localText) return { progress: this.localText };
    const reading = host ? undefined : [...this.points.values()].find((e) => e.wanted.some((k) => { const p = e.parts.get(k); return p !== undefined && !p.failed && p.done === undefined; }));
    if (reading !== undefined) return { progress: reading.text.replace(/^Object: /, "") };
    return {};
  }

  /** What is rendered now, for the Quality card: the level held, and the frame's samples, size and speed. */
  private readout(): string {
    const lines: string[] = [];
    const s = this.session;
    if (this.saved.where === "host" && s?.status === "ready") {
      const v = s.volume as SessionInfo["volume"] & { made?: boolean; from_cache?: boolean };
      lines.push(`${s.message}${v.made ? (v.from_cache ? " (made here, from the cache)" : " (made here by downsampling)") : ""}`);
    }
    if (this.saved.where === "browser" && this.local?.ready) lines.push(this.localText);
    if (this.saved.where === "browser" && this.local !== undefined && !this.local.ready && this.noWebGpu) lines.push(`No WebGPU here (${this.noWebGpu}): the object is drawn and path-traced with WebGL.`);
    if (this.live.text) lines.push(this.live.text);
    if (this.frameText) lines.push(this.frameText);
    return lines.join("\n");
  }

  private panel(host: HTMLElement): Disposer {
    const ctx = this.ctx;
    const saved = () => this.saved;
    const openData = { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") };
    const hostOnly: HTMLElement[] = [];
    const onHost = <E extends HTMLElement>(e: E): E => (hostOnly.push(e), e);

    // ---------------------------------------------------------------- head
    // Says what it is: Render on, or Render off.
    // The selected image's own: Render on adds it to the volume rendered, Render off takes it out.
    const layerOn = () => {
      const l = this.edited();
      return l !== undefined && this.saved.on && this.isOn(l);
    };
    const onSwitch = toggle(layerOn() ? "Render on" : "Render off", layerOn(), (v) => {
      const l = this.edited();
      if (l !== undefined && (this.isImage(l) || this.isVectors(l))) this.setLayerOn(l, v);
      else this.setOn(v);
      onSwitch.set(layerOn());
      switchWords(layerOn());
    });
    const switchWords = (on: boolean) => {
      // The switch is its label: its words are its one span.
      const words = onSwitch.querySelector("span");
      if (words && words.textContent !== (on ? "Render on" : "Render off")) words.textContent = on ? "Render on" : "Render off";
    };
    const multiscale = toggle("Multiscale", this.saved.multiscale, (v) => {
      this.save((x) => (x.multiscale = v));
      this.update();
    }, { info: "Each part of the image drawn at the level its size on screen calls for: finer near the camera, coarser far away. In this browser only (a render computer has Finer detail)." });
    // The one main action, always in reach; what it is doing, and the picture it made, under it.
    const take = button("Take a picture", () => void this.takePicture(), "Path-trace the 3-D view as it is now, at the size and quality set under Picture, and save it as a PNG", "btn primary");
    const shotPart = region((shot: Shot | undefined) => (shot === undefined ? null : this.shotElement(shot)));
    this.shotUpdate = () => {
      if (!this.shotProgress?.()) shotPart.update(this.shot && { ...this.shot });
    };
    // What the picture is made of, where there is a choice: each layer that can be rendered, switched on or off here,
    // its name shows its own settings.
    let layerRows: { name: string; on: ReturnType<typeof checkbox>; pick: HTMLButtonElement }[] = [];
    const layerList = region((names: string[]) => {
      layerRows = names.map((name) => ({
        name,
        on: checkbox(`Render ${name}`, false, (v) => {
          const l = this.switchable().find((q) => q.name === name);
          if (l) this.setLayerOn(l, v);
        }, { hideLabel: true }),
        pick: el("button", { class: "ar-layer-name", type: "button", title: `Show ${name}'s own look and cuts`, onclick: () => {
          this.editing = name;
          this.ctx.workspace.selectLayer?.(name);
          this.update();
        } }, name),
      }));
      if (names.length === 1) return el("p", { class: "ar-one" }, names[0]);
      return names.length === 0 ? null : el("ul", { class: "ar-layers", "aria-label": "What is rendered" }, ...layerRows.map((q) => el("li", {}, q.on, q.pick)));
    });
    const status = statusLine();
    const simpleNote = el("p", { class: "hint", hidden: true }, "No graphics card is used here (or the browser may not use it), so the view is drawn simply and a picture can take many minutes. Try Quick first.");
    const empty = emptyState("No OME-Zarr or N5 image in this scene.", openData);

    // -------------------------------------------------------------- Remote
    const where = runsOn((computer) => {
      if (computer !== undefined) {
        this.host = { name: computer };
        ctx.settings.set(HOST_KEY, this.host);
      }
      const place = computer === undefined ? "browser" : "host";
      if (this.saved.where !== place) this.save((x) => (x.where = place));
      this.update();
      if (computer !== undefined) void this.connect();
    }, () => void ctx.commands.invoke(COMPUTE_SETTINGS.command, COMPUTE_SETTINGS.args), "In this browser, on this computer's graphics card (WebGPU); or on a paired computer with an NVIDIA GPU whose runner has the render service, which holds the image at full detail.");
    const gpu = onHost(el("p", { class: "readout" }));
    const reconnect = button("Reconnect", () => void this.connect());
    // Last: this browser (WebGPU) renders unless a render computer is chosen here.
    const remote = card("anatomical.remote", "Runs on", {},
      where,
      gpu,
      onHost(el("div", { class: "row" }, reconnect)),
    );

    // ----------------------------------------------------------- Rendering
    const layersNote = el("p", { class: "hint" });
    const imageNote = el("p", { class: "hint" });
    // An image with several channels or time points: which one is rendered (another opens a new session).
    let channelChoice: Settable<HTMLSelectElement, string> | undefined;
    let timeChoice: Slider | undefined;
    const volumePart = region((n: { channels: number; times: number } | undefined) => {
      channelChoice = timeChoice = undefined;
      if (n === undefined) return null;
      const target = () => this.target();
      const at = target() ? this.volumeAt(target()!) : { channel: 0, time: 0 };
      if (n.channels > 1) {
        channelChoice = select(Array.from({ length: n.channels }, (_, i): [string, string] => [String(i), String(i)]), String(at.channel), (v) => {
          const t = target();
          if (t) this.setVolumeAt(t, { channel: Number(v) });
        }, "Channel");
      }
      if (n.times > 1) {
        timeChoice = slider(at.time, { min: 0, max: n.times - 1, step: 1, label: "Time point", onchange: (v) => {
          const t = target();
          if (t) this.setVolumeAt(t, { time: Math.round(v) });
        } });
      }
      return [
        channelChoice && field("Channel", channelChoice, { info: `This image has ${n.channels} channels, numbered from 0: one is rendered at a time.` }),
        timeChoice && field("Time point", timeChoice, { info: `This image has ${n.times} time points, numbered from 0: one is rendered at a time.` }),
      ];
    }, { class: "stack" });
    // The looks by name, each beside its colourmap: a press applies one. In groups, one shown at a time.
    let groups: LookGroup[] = [];
    let groupShown: string | undefined;
    const lookBars = bars("Looks", (name) => this.chooseLook(name));
    const groupBar = region((list: [string, string][]) =>
      list.length < 2 ? null : el("div", { class: "segmented", role: "group", "aria-label": "Which looks" }, ...list.map(([id, title]) => el("button", { type: "button", "data-group": id, onclick: () => {
        groupShown = id;
        showLooks();
      } }, title))),
    );
    const showLooks = () => {
      const chosen = this.presetName() || "HiP-CT brain";
      if (groupShown === undefined || !groups.some((g) => g.id === groupShown)) groupShown = (groups.find((g) => g.looks.some((l) => l.preset === chosen)) ?? groups[0])?.id;
      groupBar.update(groups.map((g): [string, string] => [g.id, g.title]));
      for (const b of groupBar.querySelectorAll<HTMLElement>("button")) b.setAttribute("aria-pressed", String(b.getAttribute("data-group") === groupShown));
      const looks = groups.find((g) => g.id === groupShown)?.looks ?? [];
      // (The look now with its colours as tuned for this image, once its values are read.)
      const edited = this.edited(), src = edited && this.sourceOf(edited);
      const tuned = src !== undefined && isTuned(this.saved.tunings[imageKey(src)]) ? (this.layerPreset(edited!, src)?.stops as DataStop[] | undefined) : undefined;
      lookBars.set(looks.map((l): Tile => ({ id: l.preset, name: l.name, about: l.about, bar: lookBar((l.preset === chosen ? tuned : undefined) ?? l.stops) })), [chosen]);
      const now = groups.flatMap((g) => g.looks).find((l) => l.preset === chosen);
      lookAbout.textContent = now === undefined ? "" : `${now.name}${now.about ? `: ${now.about}` : ""}`;
      lookAbout.hidden = lookAbout.textContent === "";
    };
    const lookAbout = el("p", { class: "hint" });
    // (Under the cuts' pictures, or the lights' while Cut is folded.)
    const picturesNote = el("p", { class: "hint" });
    /** The image the pictures are drawn from. */
    let picturesOf: string | undefined;
    const picturesRetry = button("Try again", () => {
      if (picturesOf !== undefined) this.copies.retry(picturesOf);
      if (this.pictures) this.pictures.problem = "";
      this.picturesUpdate?.();
    });
    const picturesRow = el("div", { class: "row" }, picturesNote, picturesRetry);
    const cutNote = el("div"), lightNote = el("div");
    let noteIn: HTMLElement | undefined;
    const references = region((refs: ReturnType<AnatomicalRendering["references"]>) =>
      refs.length === 0
        ? null
        : el("p", { class: "hint" },
            "Colours from ",
            ...refs.flatMap((r, i) => [i ? ", " : "", r.page ? el("a", { href: r.page, target: "_blank", rel: "noopener" }, `photo ${i + 1}`) : `photo ${i + 1}`]),
            " ",
            info(refs.map((r) => `${r.title} (${r.author}${r.licence ? `, ${r.licence}` : ""})`).join("; "), "About the photographs")),
    );
    let windowSliders: [Slider, Slider] | undefined;
    const windowPart = region((w: ReturnType<AnatomicalRendering["windowRange"]>) => {
      windowSliders = undefined;
      if (w === undefined) return null;
      const now = this.saved.windows[w.src] ?? w.guess;
      const end = (i: 0 | 1, label: string) => slider(now ? now[i] : i, { min: w.lo, max: w.hi, step: w.step, label, oninput: (v) => this.setWindow(w.src, i, v, w.guess, true), onchange: (v) => this.setWindow(w.src, i, v, w.guess) });
      windowSliders = [end(0, "Window low"), end(1, "Window high")];
      return field("Window", el("div", { class: "stack" },
        windowSliders[0], windowSliders[1],
        el("div", { class: "row" }, button("Guess", () => this.save((x) => delete x.windows[w.src])))),
        { info: "The image values the preset's colours are spread over, low and high. Guess goes back to the computer's guess: from just past the mounting medium, with the commonest tissue value at the middle." });
    });
    const shift = slider(0, { min: -1, max: 1, step: 0.01, label: "Shift", oninput: (v) => this.tune((n) => (n.shift = v * this.mapWidth()), true), onchange: (v) => this.tune((n) => (n.shift = v * this.mapWidth())) });
    const compress = slider(1, { min: 0.2, max: 4, step: 0.01, label: "Compress", oninput: (v) => this.tune((n) => (n.scale = v), true), onchange: (v) => this.tune((n) => (n.scale = v)) });
    const editorPart = region((on: boolean) =>
      on
        ? [
            field("Colourmap", this.colourmapEditor().element, { info: "The image's histogram (grey bars, log counts) with the opacity curve over it; under it, the image's own grey values, black to white; then the colourmap as a bar (a checker where it is clear). Drag the bar to move the map, an end of the bar to compress or stretch it; drag the histogram to slide it under the map, Shift-drag to compress it (the wheel does either once the editor has been clicked); its blue triangles warp it. A point: drag it (left and right moves it, up and down its opacity), double-click to colour it, Ctrl-click to add one, right-click to remove one. Ctrl-wheel zooms the view; double-click on empty space fits it to the map or the whole histogram." }),
            field("Shift", shift, { info: "Moves the whole map along the values (a fraction of its width)." }),
            field("Compress", compress, { info: "Narrows (below 1) or widens (above 1) the map about its middle." }),
            el("div", { class: "row" },
              button("Reset", () => {
                const cur = this.currentTuning();
                if (cur) this.save((x) => delete x.tunings[cur.src]);
                this.editorUpdate?.();
              }),
              button("Save as a preset file", () => {
                const p = this.tunedPreset() ?? this.resolved?.preset;
                if (!p) return;
                const name = `${String(p.name ?? "preset")} (tuned)`;
                downloadBlob(new Blob([JSON.stringify([{ ...p, name }], null, 1)], { type: "application/json" }), "preset.json");
              }),
              info("Reset goes back to the preset as it falls on this image. Save as a preset file writes the map as tuned, at this image's values, to load again with Load…", "About the colourmap's buttons")),
          ]
        : null,
    { class: "stack" });
    const setDensity = (v: number, preview: boolean) => {
      const l = this.edited();
      if (l !== undefined && this.isImage(l)) this.setLook(l, { density: v }, preview);
      else if (preview) this.preview((x) => (x.density = v));
      else this.save((x) => (x.density = v));
    };
    const density = slider(40, { min: 0, max: 200, label: "Density", unit: "/mm", oninput: (v) => setDensity(v, true), onchange: (v) => setDensity(v, false) });
    const exposure = slider(1, { min: 0, max: 5, step: 0.05, label: "Exposure", oninput: (v) => this.preview((x) => (x.exposure = v)), onchange: (v) => this.save((x) => (x.exposure = v)) });
    const jar = onHost(checkbox("Hide the jar", false, (v) => {
      this.save((x) => (x.jar = v));
      this.update();
    }, { info: "Renders only a cylinder about the scan's axis, leaving out the jar's wall (HiP-CT organs in their jars)." }));
    // A Zarr Vectors layer alone has no image to choose, nor its density.
    const ownDensity = button("Look's own", () => {
      const l = this.edited();
      this.save((x) => {
        // Its own; else the one a scene of before set for every image.
        if (l === undefined || x.looks[l.name]?.density === undefined) return void (x.density = undefined);
        const { density: _d, ...rest } = x.looks[l.name];
        x.looks = { ...x.looks, [l.name]: rest };
      });
    }, "Go back to the density the look comes with");
    const densityField = field("Density", el("div", { class: "row ar-density" }, density, ownDensity), { info: "How opaque the tissue is: higher gives crisper surfaces, lower more translucent ones." });
    // Points' and lines' size here: times their natural radius (a quarter of the points' spacing; a sixth of a segment).
    const setSize = (v: number) => {
      const l = this.edited();
      if (l === undefined) return;
      this.setLook(l, { size: v });
      this.update();
    };
    const geometrySize = slider(1, { min: 0.1, max: 5, step: 0.05, label: "Size", unit: "×", onchange: setSize });
    const geometrySizeField = field("Size", geometrySize, { info: "Spheres' and tubes' radius, times their natural one: a quarter of the points' mean spacing, a sixth of a segment's length, or the store's own radii." });
    // A geometry layer's surfaces' material here: redrawn, not built again.
    const setSurface = (k: keyof SurfaceMaterial, v: number, preview: boolean) => {
      const l = this.edited();
      if (l !== undefined) this.setLook(l, { surface: { ...this.saved.looks[l.name]?.surface, [k]: v } }, preview);
    };
    const surfaceSlider = (k: keyof SurfaceMaterial, label: string, max: number, min = 0) =>
      slider(DEFAULT_SURFACE[k], { min, max, step: 0.01, label, oninput: (v) => setSurface(k, v, true), onchange: (v) => setSurface(k, v, false) });
    const surfaceSliders = {
      opacity: surfaceSlider("opacity", "Opacity", 1),
      roughness: surfaceSlider("roughness", "Roughness", 1, 0.02),
      specular: surfaceSlider("specular", "Specular", 1),
      emission: surfaceSlider("emission", "Emission", 5),
    };
    const capCuts = checkbox("Close cut objects", true, (v) => {
      const l = this.edited();
      if (l !== undefined) this.setLook(l, { capCuts: v });
    }, { info: "Where a cut or crop goes through an object, a flat face in its colour closes it, so it looks solid; off, the cut leaves it open and its inside shows. Objects must be closed surfaces: one with holes shows the faces through them." });
    const surfacePart = el("div", { class: "stack" },
      capCuts,
      field("Opacity", surfaceSliders.opacity, { info: "How much of the light the surfaces stop: below 1 they are see-through, blended over what is behind them. Lower takes longer to path-trace, as the light goes on through." }),
      field("Roughness", surfaceSliders.roughness, { info: "How broad their highlights are: low is polished, high is matte." }),
      field("Specular", surfaceSliders.specular, { info: "The share of the light reflected as a highlight rather than in their colour." }),
      field("Emission", surfaceSliders.emission, { info: "Light they give off in their own colour, as if lit from within (the key light is 1)." }),
    );
    const loadLook = el("div", { class: "row" },
      button("Load a look from a file…", () => this.loadPresetFile()),
      info("A preset (or a list of them) as JSON: a name, a domain, stops of value, colour and opacity, and the material. It is kept with the scene.", "About looks from a file"));
    // Which levels are drawn (resolutionUses), drawn again when they change.
    const resolution = el("div", { class: "stack ar-resolution" });
    let resolutionKey = "";
    const drawResolution = () => {
      const uses = this.resolutionUses();
      const key = JSON.stringify(uses);
      if (key === resolutionKey) return;
      resolutionKey = key;
      resolution.hidden = uses.length === 0;
      resolution.replaceChildren(
        ...uses.map(({ name, use }) => field(uses.length > 1 ? `Resolution: ${name}` : "Resolution", resolutionChart(use), { info: "The image's levels, finest on the left: the bar is how much of the image is drawn at that level (the highlighted ones). In this browser one level is drawn for all of it, or with Multiscale each part at the level the view calls for there; a render computer draws one for all of it and, with Finer detail, a finer level where the view looks." })),
      );
    };
    // The surface map (surface_map.ts): where detail is needed, from how deep each part lies below the tissue's surface.
    const surfaceMapText = el("p", { class: "hint" });
    const surfaceMapButton = button("Surface map", () => void this.showSurfaceMap(), "Show, as layers beside the image, the level each part of it needs from how deep it lies below the tissue's surface");
    const surfaceMapHide = button("Hide", () => {
      this.hideSurfaceMap();
      this.surfaceMapText = "";
      this.update();
    });
    const msChanged = () => {
      this.msRoute();
      this.handle?.redraw();
      this.update();
    };
    const fromSurface = checkbox("Refine what the camera sees", this.saved.msSurface, (v) => {
      this.save((x) => (x.msSurface = v));
      msChanged();
    }, { info: "With Multiscale on, rays are cast from the camera through the level drawn (at a quarter of the view's resolution, with the look, crop and cuts) to find the tissue they meet and how far light gets into it. Only what they see is refined, and of each part only the bricks near it are read; what is behind the surface, cut away or off screen stays coarse. Cast again whenever the view, crop or cuts change. Off: each part refined by its size on screen alone, inside and out, for comparison." });
    const gpuInput = numberInput(this.saved.msGpuGb, (v) => {
      const gb = gpuGb(v);
      gpuInput.set(gb);
      this.save((x) => (x.msGpuGb = gb));
      msChanged();
    }, { step: "0.1", min: String(MS_GPU_MIN_GB), max: String(MS_GPU_MAX_GB), "aria-label": "Max GPU usage (GB)" });
    const complete = checkbox("Complete, then render once", this.saved.msComplete, (v) => {
      this.save((x) => (x.msComplete = v));
      msChanged();
    }, { info: "Reads every brick the view needs (within Max GPU usage) before the light and the path tracer start, each part straight at its level; the preview shows them as they come. Then the picture is path-traced once to the end, with no restarts. Off: the picture starts after a few seconds and starts again every 15 seconds as finer bricks come." });
    const plannerText = el("p", { class: "hint" });
    const compositeText = el("p", { class: "hint" });
    const compositeButton = button("Composite", () => void this.openComposite(), "Open the image as Multiscale sees this view, each part at the detail the camera saw there, as an OME-Zarr layer");
    const compositeClose = button("Close", () => {
      this.closeComposite();
      this.compositeText = "";
      this.update();
    });
    const surfaceMapPart = el("div", { class: "stack" },
      fromSurface,
      field("Max GPU usage (GB)", gpuInput, { info: `The most GPU memory Multiscale's bricks (finer levels' 32³ pieces) may take, in GB: decimals allowed, from ${MS_GPU_MIN_GB} to ${MS_GPU_MAX_GB}. The bricks are held in layers of ${byteText(POOL_LAYER_BYTES)}, and only the layers the view needs are made (more as it needs them, up to the whole layers within this); bricks only an earlier view wanted are let go before it grows. The level drawn for the whole image (Object) is held besides. A view also reads at most ${READ_PER_GPU_BYTE} times this from the store (chunks read lately count nothing). More: finer detail over more of what is seen, and a longer wait. If this GPU cannot make the pool larger, it stays at the size it has (half the size asked for when it has none).` }),
      complete,
      plannerText,
      el("div", { class: "row" }, surfaceMapButton, surfaceMapHide, info("Made from the level drawn here and its look, crop and cuts: each 8-voxel region's optical depth below the surface (how much tissue the light crosses to reach it, from any side), and the level it would be drawn at: the finest near the surface, a level coarser each time the depth doubles. Within the regions near the surface, the depth is found voxel by voxel, so only the bricks the shell passes through are read. Two layers: the level at each voxel (blue the base to red the finest) and each region's depth (white at the surface, hidden at first). Multiscale itself reads by what the camera's rays see (Refine what the camera sees); this map is a check of the surface from every side.", "About the surface map")),
      surfaceMapText,
      el("div", { class: "row" }, compositeButton, compositeClose, info("The image as Multiscale sees this view, as an OME-Zarr any viewer reads (served by this tab): its levels from the finest down to the one drawn, each part the store's own detail where the camera's rays saw it, elsewhere the coarser level scaled up (nothing read). Made from what the rays saw when you press it: Composite again after moving the camera. Two layers: the composite, and which level each brick of the finest truly holds (red the finest to blue the level drawn; hidden at first).", "About the composite")),
      compositeText);
    const lookGallery = el("div", { class: "stack" }, groupBar, lookBars.element, lookAbout);
    const coloursPart = fold("anatomical.colours", "Colours and values", references, windowPart, editorPart, loadLook);
    const look = card("anatomical.look", "Look", { open: true },
      imageNote,
      volumePart,
      lookGallery,
      densityField,
      geometrySizeField,
      surfacePart,
      field("Exposure", exposure, { info: "How bright the picture is: 1 is as the look was made." }),
      jar,
      coloursPart,
    );

    // ------------------------------------------------------------- Regions
    const regionsEmpty = emptyState("No OME-Zarr segmentation in this scene.", openData);
    const colourBy = checkbox("Colour by region", false, (v) => this.save((x) => (x.regions = v)));
    const segmentation = choices((v) => this.save((x) => (x.labels = v)), "Segmentation");
    const labelMix = slider(0.85, { min: 0, max: 1, step: 0.05, label: "Region colour", oninput: (v) => this.preview((x) => (x.labelMix = v)), onchange: (v) => this.save((x) => (x.labelMix = v)) });
    const hidden = idsInput([], (v) => this.save((x) => (x.hidden = v)), "Hidden regions");
    const keep = idsInput([], (v) => this.save((x) => (x.keep = v)), "Kept whole");
    const regionsBody = el("div", { class: "stack" },
      field("Segmentation", segmentation),
      colourBy,
      field("Region colour", labelMix, { info: "0 keeps the preset's colours; 1 gives each region its own." }),
      field("Hidden regions", hidden, { info: "Label ids left out, with spaces or commas between." }),
      field("Kept whole", keep, { info: "Label ids that stay whole where the crops cut (vessels through a cut brain)." }),
    );
    const regions = card("anatomical.regions", "Regions", {}, regionsEmpty, regionsBody);

    // ------------------------------------------------------------- Objects
    const objectsEmpty = emptyState("No precomputed segmentation or Zarr Vectors layer in this scene.", openData);
    const objectsOn = toggle("Draw objects", false, (v) => {
      this.save((x) => (x.objects = { ...x.objects, on: v }));
      this.update();
    }, { info: "The segmentation's chosen segments drawn as their meshes, and the image within them at full resolution where the budget allows (no box round them: only what lies inside). On the render computer." });
    const objectsLayer = choices((v) => {
      this.save((x) => (x.objects = { ...x.objects, layer: v }));
      this.update();
    }, "Objects from");
    const objectsLook = (edit: (o: Saved["objects"]) => void) => (x: Saved) => {
      x.objects = { ...x.objects };
      edit(x.objects);
    };
    const objectSurface = slider(0.3, { min: 0, max: 1, step: 0.05, label: "Surfaces", oninput: (v) => this.preview(objectsLook((o) => (o.surface = v))), onchange: (v) => this.save(objectsLook((o) => (o.surface = v))) });
    const objectImage = checkbox("Image within", true, (v) => this.save(objectsLook((o) => (o.image = v))), { info: "The image inside the objects, path-traced as the volume is; off, the surfaces alone." });
    const objectMix = slider(0, { min: 0, max: 1, step: 0.05, label: "Segment colour", oninput: (v) => this.preview(objectsLook((o) => (o.mix = v))), onchange: (v) => this.save(objectsLook((o) => (o.mix = v))) });
    const objectBudget = slider(300, { min: 10, max: 4000, step: 10, unit: "M voxels", label: "Image within", onchange: (v) => {
      this.save(objectsLook((o) => (o.budget = Math.max(1, v) * 1e6)));
      this.update();
    } });
    const objectInside = select([["mesh", "the meshes"], ["labels", "the labels"]], "mesh", (v) => {
      this.save(objectsLook((o) => (o.inside = v === "labels" ? "labels" : "mesh")));
      this.update();
    }, "Inside by");
    const objectsNote = el("p", { class: "hint" });
    const surfaceField = field("Surfaces", objectSurface, { info: "0: clear (the image within them alone); 1: opaque." });
    const insideField = field("Inside by", objectInside, { info: "What a voxel is inside: the segments' meshes, or the segmentation's own labels (exact to its voxels; the meshes are simplified from it)." });
    const objectsBody = el("div", { class: "stack" },
      objectsOn,
      field("Objects from", objectsLayer, { info: "A segmentation with meshes: its chosen segments (up to 64) are the objects." }),
      surfaceField,
      objectImage,
      field("Segment colour", objectMix, { info: "How much each segment's colour tints the image within it." }),
      field("Image within", objectBudget, { info: "The voxels the image within the objects may take on the GPU: the finest stored level within this." }),
      insideField,
      objectsNote,
    );
    const objectsCard = card("anatomical.objects", "Objects", {}, objectsEmpty, objectsBody);

    // ------------------------------------------------------------- Quality
    const budget = slider(400, { min: 10, max: 2000, step: 10, unit: "M voxels", label: "Whole volume", onchange: (v) => this.save((x) => (x.budget = Math.max(1, v) * 1e6)) });
    const detail = select([["off", "Off"], ["box", "Box"], ["streamed", "Streamed"]], "box", (v) => {
      this.save((x) => (x.detailMode = isDetailMode(v) ? v : "box"));
      this.update();
    }, "Finer detail");
    const detailChoice = onHost(field("Finer detail", detail, { info: "The render computer's finer levels, beside the whole volume. Off: the whole volume's level only. Box: where the view comes close, the region in view is read at one finer level; shadows and light from outside it stay at the whole volume's. Streamed: the finer levels are read in pages of 16³ voxels where the view's rays reach them, each sample at the level its size on screen calls for (finer near the camera, coarser far away; shadows and scattered light soon coarser), within the GPU memory set below. A still or movie frame first finds the pages it needs, then renders with them unchanged; the live view asks for pages as it goes and starts again as they come. Only the render computer streams: this browser's own drawing does not. With Hide the jar on, Box is used (pages are read without the jar's cut)." }));
    const streamGb = slider(STREAM_GB, { min: STREAM_GB_MIN, max: STREAM_GB_MAX, step: 0.25, unit: "GB", label: "Pages", onchange: (v) => {
      this.save((x) => (x.streamGb = Math.min(Math.max(v, STREAM_GB_MIN), STREAM_GB_MAX)));
      this.update();
    } });
    const streamField = field("Pages", streamGb, { info: "The render computer's GPU memory for streamed pages (about 11.7 KB a page; 0: the render computer takes a share of its free GPU memory), shared by the views, stills and movies of this image there. Each of them also takes about 0.3 KB a page held and a bit for every page of every level. A view needing more pages than fit reads coarser levels where it lacks them." });
    const detailBudget = slider(200, { min: 10, max: 2000, step: 10, unit: "M voxels", label: "Detail", onchange: (v) => {
      this.save((x) => (x.detailBudget = Math.max(1, v) * 1e6));
      this.update();
    } });
    const detailField = field("Detail", detailBudget, { info: "The voxels the finer region may hold." });
    const denoise = checkbox("Denoise", true, (v) => this.save((x) => (x.denoise = v)), { info: "Smooths the first frames after the view changes (the computer's denoiser), less with each sample and not at all from 12 samples on." });
    const smoothing = slider(0, { min: 0, max: 1, step: 0.05, label: "Smoothing", onchange: (v) => this.save((x) => (x.smoothing = Math.min(Math.max(v, 0), 1))) });
    const smoothingField = onHost(field("Smoothing", smoothing, { info: "How much of the denoised image the render computer shows at any number of samples: in the view at rest, stills and movies. 0 (the default) keeps the image as sampled: a denoiser cannot tell a scan's own grain and fine structure from the path tracer's noise, and takes away some of both. Some images, noisy with little fine structure, look better with a little." }));
    const objectVoxels = slider(64, { min: 8, max: 512, step: 8, unit: "M voxels", label: "Object", onchange: (v) => {
      this.save((x) => (x.objectVoxels = Math.max(1, v) * 1e6));
      this.update();
    } });
    const geometryBudget = slider(GEOMETRY_BUDGET / 1e6, { min: 0.25, max: GEO_MAX / 1e6, step: 0.25, unit: "M", label: "Geometry", onchange: (v) => {
      this.save((x) => (x.geometryBudget = Math.min(Math.max(v, 0.25), GEO_MAX / 1e6) * 1e6));
      this.update();
    } });
    const geometryField = field("Geometry", geometryBudget, { info: "The triangles, spheres and tubes this browser reads and traces, shared by the geometry layers drawn: each layer at its finest level within its share. More is finer, and takes longer to read and build and more GPU memory (about 55 MB a million)." });
    const restPicture = checkbox("Path-traced picture when still", false, (v) => {
      this.lastKey = "";
      this.save((x) => (x.restPicture = v));
    }, { info: "Over the object, the path-traced picture of the view (at the image's full detail) once the camera rests. Off, the view shows the object alone, and the render computer renders only stills, movies and splats." });
    const samples = slider(512, { min: 16, max: 4096, step: 16, label: "Samples per pixel", onchange: (v) => this.save((x) => (x.maxSamples = Math.max(1, Math.round(v)))) });
    const frameReadout = el("p", { class: "readout" });
    const multiscalePart = fold("anatomical.multiscale", "Multiscale's settings and checks", surfaceMapPart);
    const quality = card("anatomical.quality", "Detail", {},
      resolution,
      el("div", { class: "row" }, multiscale),
      multiscalePart,
      field("Whole volume", budget, { info: "One level of the whole image on the GPU: the finest stored level within this, or one made from a finer level." }),
      detailChoice,
      detailField,
      streamField,
      denoise,
      smoothingField,
      field("Object", objectVoxels, { info: "The voxels of the image this browser holds and draws as the object in the 3-D view: the finest level within this. More is sharper, and takes longer to read and more of this computer's GPU memory." }),
      geometryField,
      restPicture,
      field("Samples per pixel", samples, { info: "Where a still view stops refining." }),
      frameReadout,
    );

    // ------------------------------------------------------------ Lighting
    const lightTiles = tiles("Lighting", 4, (id) => this.chooseLight(id === "own" ? "" : id));
    const LIGHT_TILES: Tile[] = [{ id: "own", name: "Look's own", about: "The light the look was made with." }, ...Object.entries(LIGHTING).map(([id, l]) => ({ id, name: l.name, about: l.info }))];
    const styleInfo = el("p", { class: "hint" });
    const lightFrom = choices((v) => this.save((x) => (x.lightFrom = v as Saved["lightFrom"])), "Light from");
    lightFrom.update([["front", "Front (from the camera)"], ["back", "Back (behind the object)"], ["scene", "A direction in the scene"]], saved().lightFrom);
    const around = slider(30, { min: -180, max: 180, step: 5, unit: "°", label: "Around", oninput: (v) => this.preview((x) => (x.lightAzimuth = v)), onchange: (v) => this.save((x) => (x.lightAzimuth = v)) });
    const up = slider(40, { min: -90, max: 90, step: 5, unit: "°", label: "Up", oninput: (v) => this.preview((x) => (x.lightElevation = v)), onchange: (v) => this.save((x) => (x.lightElevation = v)) });
    // Fields whose names say what the angles are about (the camera, or the scene's axes).
    const aroundName = el("span", {}, "Around");
    const upName = el("span", {}, "Up");
    const aroundField = el("label", { class: "field" }, aroundName, around);
    const upField = el("label", { class: "field" }, upName, up);
    const fix = button("Fix it in the scene", () => this.fixLight(), "Keep the light where it is now as the camera turns");
    const key = slider(1, { min: 0, max: 4, step: 0.05, label: "Key light", oninput: (v) => this.preview((x) => (x.lightKey = v)), onchange: (v) => this.save((x) => ((x.lightKey = v), (x.lightStyle = ""))) });
    const surroundings = slider(1, { min: 0, max: 3, step: 0.05, label: "Surroundings", oninput: (v) => this.preview((x) => (x.envScale = v)), onchange: (v) => this.save((x) => ((x.envScale = v), (x.lightStyle = ""))) });
    const lightMap = choices((v) => this.save((x) => (x.lightMap = v)), "Light map");
    const mapTurn = slider(0, { min: -180, max: 180, step: 5, unit: "°", label: "Turn the light map", oninput: (v) => this.preview((x) => (x.lightMapRotation = v)), onchange: (v) => this.save((x) => (x.lightMapRotation = v)) });
    const mapPart = el("div", { class: "stack" }, field("Light map", lightMap, { info: "HDR panoramas (CC0, Poly Haven), or the preset's sky colours." }), field("Turn", mapTurn));
    // The light by hand: from the camera's side or behind, dragged on a ball; fixed in the scene, its angles are below.
    const setLight = (a: { azimuth: number; elevation: number }, done: boolean) => {
      const edit = (x: Saved) => void ([x.lightAzimuth, x.lightElevation] = [a.azimuth, a.elevation]);
      if (done) this.save(edit);
      else {
        this.preview(edit);
        showBall();
      }
    };
    const ball = lightBall(() => ({ azimuth: this.saved.lightAzimuth, elevation: this.saved.lightElevation }), setLight);
    const showBall = () => ball.set(this.lightSpec().direction);
    const behind = checkbox("From behind", false, (v) => this.save((x) => (x.lightFrom = v ? "back" : "front")), { info: "Lights the object from its far side, as the camera sees it: a bright rim, and light through what is thin." });
    const withCamera = button("Turn it with the camera", () => this.freeLight());
    const ballWords = el("p", { class: "hint" });
    const ballRow = el("div", { class: "ar-ball-row" }, ball.element, el("div", { class: "stack" }, ballWords, behind, el("div", { class: "row" }, fix, withCamera)));
    const lighting = card("anatomical.lighting", "Light", { open: true },
      lightTiles.element,
      lightNote,
      styleInfo,
      ballRow,
      fold("anatomical.light", "Exact light",
      field("Light from", lightFrom, { info: "Front: the key light comes from the camera's side and turns with it. Back: from behind the object as the camera sees it (a rim of light), turning with the camera. A direction in the scene: fixed to the object as the camera turns." }),
      aroundField,
      upField,
      field("Key light", key, { info: "The light that makes shadows." }),
      field("Surroundings", surroundings, { info: "Light from all round: the style's colours, or the light map on a render computer." }),
      mapPart),
    );

    // --------------------------------------------------------------- Crops
    // The image selected's own crops and cuts, and all layers' (each with All layers pressed): each image rendered is
    // cut by its own and all layers', so where one is cut away the others are still there.
    const toCursor = button("Move to the cursor", () => {
      const o = this.cursorOffsets();
      if (!o) return ctx.ui.toast("Point at the tissue in the 3-D view first.", "error");
      const names = this.lastFrame!.dimensions.names;
      const cursor = this.lastCursor;
      this.save((x) => {
        for (const scope of new Set([this.ownScope(), null])) {
          editCrops(x, scope, (c) => {
            for (const q of c.cuts) {
              const k = names.indexOf(q.axis);
              if (q.on && k >= 0 && k < 3) q.offset = o.axis[k];
            }
            for (const p of c.planes) {
              if (!p.on || !cursor) continue;
              p.point = [cursor[0], cursor[1], cursor[2]];
              p.offset = 0;
            }
          });
        }
      });
    });
    const cropsNote = el("p", { class: "hint" });
    // Camera planes: each a cut across the view as it was when set, fixed there; set again from the view now.
    type Row = { scope: CropScope; i: number };
    let planeControls: (Row & { on: ReturnType<typeof toggle>; name: Settable<HTMLInputElement, string>; offset: Slider })[] = [];
    const planes = region((rows: Row[]) => {
      planeControls = [];
      return rows.map(({ scope, i }, n) => {
        const p = cropsOf(this.saved, scope).planes[i];
        const edit = (f: (q: CameraPlane) => void) => (x: Saved) => editCrops(x, scope, (c) => f(c.planes[i]));
        const on = toggle(`Plane ${n + 1}`, p.on, (v) => this.save(edit((q) => (q.on = v))), { hideLabel: true });
        const name = el("input", { class: "text-input ar-grow", type: "text", value: p.name, "aria-label": `Name of plane ${n + 1}` }) as Settable<HTMLInputElement, string>;
        name.onchange = () => this.save(edit((q) => (q.name = name.value)));
        name.set = (v) => {
          if (name.ownerDocument.activeElement !== name && name.value !== v) name.value = v;
        };
        const offset = slider(p.offset, { min: -100, max: 100, step: 0.5, unit: "mm", label: `Plane ${n + 1} offset`, unbounded: true, oninput: (v) => this.preview(edit((q) => (q.offset = v))), onchange: (v) => this.save(edit((q) => (q.offset = v))) });
        planeControls.push({ scope, i, on, name, offset });
        return el("div", { class: "ar-box" },
          el("div", { class: "row" }, on, name,
            iconButton("camera", `Set plane ${n + 1} to the view now`, () => this.setPlaneToView(scope, i)),
            iconButton("trash", `Remove plane ${n + 1}`, () => this.save((x) => editCrops(x, scope, (c) => void c.planes.splice(i, 1))))),
          el("div", { class: "row" }, field("Offset", offset, { info: "Along the plane's own direction (away from the camera when it was set), from where it was set." }), this.allButton(scope === null, `Plane ${n + 1}`, () => this.shareItem("planes", scope, i))));
      });
    }, { class: "stack" });
    const addPlane = button("Add a camera plane", () => this.addPlane());
    const clipNote = el("p", { class: "hint" }, `At most ${MAX_CLIPS} cuts apply to an image at once (its own camera and axis planes and all layers' that are on): the first ones.`);
    const cutControls = saved().cuts.map((c0, i) => {
      const edit = (f: (q: Cut) => void) => (x: Saved) => editCrops(x, this.cutScope(i), (s) => f(s.cuts[i]));
      const on = checkbox(`Across ${c0.axis}`, false, (v) =>
        this.save(edit((q) => {
          q.on = v;
          // A cut turned on starts through the point the cursor was last over (the axis's display index).
          const o = v ? this.cursorOffsets() : undefined;
          const k = this.lastFrame?.dimensions.names.indexOf(q.axis) ?? -1;
          if (o && k >= 0 && k < 3) q.offset = o.axis[k];
        })));
      const side = select([["-1", "keep −"], ["1", "keep +"]], String(c0.keep), (v) => this.save(edit((q) => (q.keep = Number(v) as 1 | -1))), `Side kept across ${c0.axis}`);
      const offset = slider(c0.offset, { min: -100, max: 100, step: 0.5, unit: "mm", label: `Offset across ${c0.axis}`, unbounded: true, oninput: (v) => this.preview(edit((q) => (q.offset = v))), onchange: (v) => this.save(edit((q) => (q.offset = v))) });
      const all = this.allButton(false, `The plane across ${c0.axis}`, () => this.shareCut(i, this.cutScope(i) !== null));
      return { on, side, offset, all, row: el("div", { class: "ar-cut" }, on, side, all, offset) };
    });
    let boxControls: (Row & { on: ReturnType<typeof toggle>; name: Settable<HTMLInputElement, string>; keep: Settable<HTMLSelectElement, string>; ends: [Slider, Slider][] })[] = [];
    const boxes = region((rows: Row[]) => {
      boxControls = [];
      return rows.map(({ scope, i }, n) => {
        const b = cropsOf(this.saved, scope).boxes[i];
        const f = this.boxShown(scope, b) ?? { lo: [0, 0, 0], hi: [1, 1, 1] };
        const edit = (g: (q: Crop) => void) => (x: Saved) => editCrops(x, scope, (c) => g(c.boxes[i]));
        const on = toggle(`Box ${n + 1}`, b.on, (v) => this.save(edit((q) => (q.on = v))), { hideLabel: true });
        const name = el("input", { class: "text-input ar-grow", type: "text", value: b.name, "aria-label": `Name of box ${n + 1}` }) as Settable<HTMLInputElement, string>;
        name.onchange = () => this.save(edit((q) => (q.name = name.value)));
        name.set = (v) => {
          if (name.ownerDocument.activeElement !== name && name.value !== v) name.value = v;
        };
        const keepIt = select([["keep", "keep inside"], ["cut", "cut out"]], b.keep ? "keep" : "cut", (v) => this.save(edit((q) => (q.keep = v === "keep"))), `Box ${n + 1} keeps`);
        // One end of the box along an axis (fractions of the image shown), kept 0.005 from the other.
        const boxEnd = (end: "lo" | "hi", k: number, v: number, done: boolean) => {
          const q = cropsOf(this.saved, scope).boxes[i];
          const now = q && this.boxShown(scope, q);
          if (now === undefined) return;
          const lo = [...now.lo], hi = [...now.hi];
          if (end === "lo") lo[k] = Math.min(v, hi[k] - 0.005);
          else hi[k] = Math.max(v, lo[k] + 0.005);
          this.setBox(scope, i, { lo, hi }, done);
        };
        const ends = (["x", "y", "z"] as const).map((axis, k): [Slider, Slider] => [
          slider(f.lo[k], { min: 0, max: 1, step: 0.005, label: `Box ${n + 1} low ${axis}`, oninput: (v) => boxEnd("lo", k, v, false), onchange: (v) => boxEnd("lo", k, v, true) }),
          slider(f.hi[k], { min: 0, max: 1, step: 0.005, label: `Box ${n + 1} high ${axis}`, oninput: (v) => boxEnd("hi", k, v, false), onchange: (v) => boxEnd("hi", k, v, true) }),
        ]);
        boxControls.push({ scope, i, on, name, keep: keepIt, ends });
        return el("div", { class: "ar-box" },
          el("div", { class: "row" }, on, name, keepIt, iconButton("trash", `Remove box ${n + 1}`, () => this.save((x) => editCrops(x, scope, (c) => void c.boxes.splice(i, 1))))),
          el("div", { class: "ar-box-axes" }, ...ends.flatMap(([lo, hi], k) => [el("span", {}, "xyz"[k]), lo, hi])),
          el("div", { class: "row" }, el("span", { class: "spacer" }), this.allButton(scope === null, `Box ${n + 1}`, () => this.shareItem("boxes", scope, i))));
      });
    }, { class: "stack" });
    const addBox = button("Add a box", () => {
      const scope = this.ownScope();
      const list = cropsOf(this.saved, scope).boxes;
      if (list.length >= LIMITS.maxBoxes) return;
      this.save((x) => editCrops(x, scope, (c) => void c.boxes.push({ name: `Box ${c.boxes.length + 1}`, on: true, keep: true, lo: [0, 0, 0], hi: [1, 1, 1] })));
      // Selected, so its handles show at once (when the image's level is held here to place it).
      this.syncShapes();
      this.ctx.views.select(shapeId("box", scope, list.length));
    });
    const cutTiles = tiles("Cuts", 3, (id) => this.chooseCut(id));
    const cutHow = el("p", { class: "hint" });
    // A cut through the position lies on a section, which covers it: said, with the way to see it.
    const hideSections = button("Hide them", () => {
      ctx.viewer.patchState((ng) => void ((ng as Record<string, unknown>).showSlices = false));
      sync();
    }, "Switches Sections off in the 3-D view");
    const sectionsNote = el("div", { class: "row", hidden: true }, el("p", { class: "hint" }, "The sections in the 3-D view can cover a cut. They are never in the picture."), hideSections);
    const sectionsShown = () => {
      const v = ctx.viewer.statePart ? ctx.viewer.statePart("showSlices") : (ctx.viewer.getState() as Record<string, unknown> | undefined)?.showSlices;
      return v !== false;
    };
    const maskNote = el("p", { class: "hint" });
    const crops = card("anatomical.crops", "Cut", { open: true, info: `The image selected in Layers: its own camera planes, axis planes and boxes, and those for all layers (All layers pressed), which cut every image rendered. Each image is cut by its own and all layers': where one is cut away, the others are still there. A camera plane is a cut across the view as it is when the plane is added, through the point the cursor was last over in the 3-D view, keeping what lies beyond; it stays fixed as the camera moves, and the camera button sets it again from the view then. An axis plane turned on starts through the point the cursor was last over; Move to the cursor moves the planes that are on there. Boxes (up to ${LIMITS.maxBoxes}) are fractions of the volume along x, y and z; what shows is inside any box that keeps and in none that cuts out.` },
      cutTiles.element,
      cutNote,
      cutHow,
      sectionsNote,
      ...cutControls.map((c) => c.row),
      planes,
      boxes,
      clipNote,
      maskNote,
      fold("anatomical.cuts", "More planes and boxes",
        cropsNote,
        el("div", { class: "row" }, addPlane, addBox, toCursor),
        boxPicker(ctx, (box) => this.takeBox(box))),
    );

    // -------------------------------------------------------------- Output
    const sizeField = (label: string, get: (m: Saved["movie"]) => number, fix: (v: number) => number, set: (m: Saved["movie"], v: number) => void, attrs: Record<string, string>) => {
      const input = bounded(get(saved().movie), fix, (v) => this.save((x) => set(x.movie, v)), { "aria-label": label, ...attrs });
      return { input, field: field(label, input) };
    };
    const width = sizeField("Width", (m) => m.width, evenSide, (m, v) => (m.width = v), { min: "8", max: "8192", step: "2" });
    const height = sizeField("Height", (m) => m.height, evenSide, (m, v) => (m.height = v), { min: "8", max: "8192", step: "2" });
    const outSamples = sizeField("Samples", (m) => m.samples, (v) => clampInt(v, 1, LIMITS.maxSamples), (m, v) => (m.samples = v), { min: "1", max: String(LIMITS.maxSamples) });
    const size = select([...SIZES.map((q): [string, string] => [q.id, q.name]), ["view", "The 3-D view's shape"], ["", "Set by number"]], "", (id) => {
      const f = this.lastFrame;
      const q = id === "view" && f ? viewShape(f.width, f.height) : SIZES.find((z) => z.id === id);
      if (q) this.save((x) => (x.movie = { ...x.movie, width: q.width, height: q.height }));
      else {
        if (id === "view") ctx.ui.toast("Render the view first: its shape is taken from it.", "error");
        else exactPart.open = true;
        sync();
      }
    }, "Size");
    const qualityBar = el("div", { class: "segmented", role: "group", "aria-label": "Quality" }, ...QUALITIES.map((q) => el("button", { type: "button", title: q.about, "data-quality": q.id, onclick: () => this.save((x) => (x.movie = { ...x.movie, samples: q.samples })) }, q.name)));
    const qualityWords = el("p", { class: "hint" });
    const noFfmpeg = el("p", { class: "hint" }, NO_FFMPEG);
    const jobList = (_kind: JobKind) =>
      region((jobs: JobRecord[]) =>
        jobs.map((j) => {
          const service = this.serviceFor(j);
          const actions: HTMLElement[] = [];
          if (!finished(j.status) && service) actions.push(button("Stop", () => void this.cancelJob(service, j)));
          if (j.status === "done" && j.kind === "splat" && j.files?.includes("scene.splat")) actions.push(button("View", () => void this.viewSplat(j)));
          if (j.status === "done" && (j.kind !== "splat" || j.files?.includes("scene.splat"))) actions.push(button("Download", () => void this.download(j)));
          if (finished(j.status)) actions.push(iconButton("close", `Remove ${j.name} from the list`, () => ((this.jobs = dropJob(this.jobs, j)), ctx.settings.set(JOBS_KEY, this.jobs), this.jobsUpdate?.())));
          return el("li", { class: "ar-job" }, el("span", { class: "readout" }, jobText(j)), ...actions);
        }),
      { class: "list" });
    const stills = jobList("still");
    const exactPart = fold("anatomical.size", "Exact size and samples",
      el("div", { class: "row" }, width.field, height.field, outSamples.field),
      el("p", { class: "hint" }, "Of a picture and of a movie's frames; a picture has twice these samples a pixel."));

    // --------------------------------------------------------------- Movie
    let keyframeTimes: Settable<HTMLInputElement, number>[] = [];
    const keyframes = region((count: number) => {
      keyframeTimes = [];
      return Array.from({ length: count }, (_, i) => {
        const time = numberInput(this.saved.keyframes[i].time, (v) => this.save((x) => (x.keyframes[i].time = v)), { step: "0.5", "aria-label": `Time of keyframe ${i + 1}` });
        keyframeTimes.push(time);
        const moveBy = (by: -1 | 1) => () => this.save((x) => (x.keyframes = moveKeyframe(x.keyframes, i, by)));
        return el("li", { class: "row" },
          el("span", { class: "muted" }, `#${i + 1} at`), time, el("span", { class: "muted" }, "s"),
          button("Go to", () => this.goToKeyframe(i)),
          button("Replace", () => this.addKeyframe(i)),
          iconButton("arrow-up", `Move keyframe ${i + 1} earlier`, moveBy(-1), { disabled: i === 0 }),
          iconButton("arrow-down", `Move keyframe ${i + 1} later`, moveBy(1), { disabled: i === count - 1 }),
          iconButton("trash", `Remove keyframe ${i + 1}`, () => this.save((x) => x.keyframes.splice(i, 1))));
      });
    }, { class: "list" });
    const fps = bounded(saved().movie.fps, (v) => clampInt(v, 1, LIMITS.maxFps), (v) => this.save((x) => (x.movie.fps = v)), { min: "1", max: String(LIMITS.maxFps), "aria-label": "Frames a second" });
    const easing = select([["smooth", "starts and ends gently"], ["linear", "steady throughout"]], saved().movie.easing, (v) => this.save((x) => (x.movie.easing = v as "smooth" | "linear")), "Motion");
    const blend = select(BLENDS.map(([v, label]) => [v, label]), saved().movie.blend, (v) => this.save((x) => (x.movie.blend = v as Blend)), "Layers");
    const rotAxis = select([["vertical", "the vertical"], ["horizontal", "the horizontal"]], saved().rotation.axis, (v) => this.save((x) => (x.rotation.axis = v as "vertical" | "horizontal")), "About");
    const rotTurn = select([["360", "full turn"], ["180", "half turn"]], String(saved().rotation.degrees), (v) => this.save((x) => (x.rotation.degrees = Number(v))), "Turn");
    const rotStep = bounded(saved().rotation.step, (v) => Math.min(90, Math.max(0.25, v)), (v) => this.save((x) => (x.rotation.step = v)), { step: "1", min: "0.25", max: "90", "aria-label": "Step (degrees)" });
    const movies = jobList("movie");
    // On a computer a quick preview first; here the movie itself (no preview: each frame is the cost).
    const movieButton = button("Preview movie…", () => this.renderMovie());
    const rotationButton = button("Preview rotation…", () => void this.renderRotation());
    const movieInfo = info( "Add keyframes as you move, set each one's time, then preview: a small, quick version plays in a window, and from there the movie renders in the background at the Picture card's size and samples. Go to moves the view back to a keyframe; Replace puts the view now in its place. The camera, the cuts and the look move smoothly through the keyframes, without stopping at them. A cut that only some keyframes have drifts in and out from outside the specimen. The camera turns the shorter way: for more than half a turn, add a keyframe between. In this browser there is no preview: Render movie path-traces every frame here, as a still is, and saves an MP4; which layers are drawn, and their presets, stay as they are now.", "About movies");
    const movie = fold("anatomical.movie", "Movie",
      onHost(noFfmpeg),
      keyframes,
      el("div", { class: "row" },
        button("Add keyframe", () => this.addKeyframe()), movieInfo,
        field("fps", fps),
        field("Motion", easing)),
      el("div", { class: "row" }, field("Layers", blend, { info: "What cannot be in between two keyframes (the image, the labels, a region of them or the objects switched on or off, or another look) changes on the way to the next: one picture fading into the other (eased, or evenly; those frames take twice as long), or switching halfway or at the next keyframe. On a render computer; a movie made in this browser keeps these as they are now." })),
      el("div", { class: "row" }, movieButton, button("Save plan…", () => this.savePlan(), "The keyframes, settings and scene as a file another computer renders: python -m ngplatform_render.movie render plan.json"), button("Load plan…", () => this.loadPlan())),
      el("h4", { class: "section-title" }, "Rotation"),
      el("div", { class: "row" }, field("About", rotAxis), field("Turn", rotTurn), field("Step °", rotStep)),
      el("div", { class: "row" }, rotationButton),
      movies,
    );

    // --------------------------------------------------------------- Splat
    const cannotFit = onHost(el("p", { class: "hint" }));
    const splatField = (label: string, get: (s: Saved["splat"]) => number, lo: number, hi: number, set: (s: Saved["splat"], v: number) => void, help?: string) => {
      const input = bounded(get(saved().splat), (v) => clampInt(v, lo, hi), (v) => this.save((x) => set(x.splat, v)), { min: String(lo), max: String(hi), "aria-label": label });
      return { input, field: field(label, input, help ? { info: help } : undefined) };
    };
    const splatViews = splatField("Views", (p) => p.views, 8, 4096, (p, v) => (p.views = v));
    const splatSize = splatField("Size", (p) => p.size, 64, 4096, (p, v) => (p.size = v), "Pixels along the longer side of each view.");
    const splatSamples = splatField("Samples", (p) => p.samples, 1, 8192, (p, v) => (p.samples = v));
    const splatSteps = splatField("Fit steps", (p) => p.steps, 0, 200000, (p, v) => (p.steps = v), "0 renders the views only.");
    const splatCover = select([["180", "every side"], ["90", "this half"], ["50", "near this side"]], String(saved().splat.cover), (v) => this.save((x) => (x.splat.cover = Number(v))), "From");
    const splats = jobList("splat");
    const splat = fold("anatomical.splat", "3-D copy for the web (splat)",
      el("p", { class: "hint" }, "The look now, path-traced from all round and fitted with 3-D Gaussians that any browser, phone or headset draws at full speed."),
      cannotFit,
      el("div", { class: "row" }, splatViews.field, splatSize.field, splatSamples.field, field("From", splatCover), splatSteps.field),
      el("div", { class: "row" },
        button("Make splat", () => void this.makeSplat()),
        button("Open file…", () => this.openSplatFile()),
        info("Make splat runs on the computer that renders. Open file… views a .splat or a 3-D Gaussian splatting .ply from this device.", "About splats")),
      splats,
    );

    const output = card("anatomical.output", "Picture", { open: true, info: "What Take a picture makes: the 3-D view's camera as it is, path-traced at this size, saved as a PNG that is clear where there is no tissue. It holds what is rendered here, not the sections or what other layers draw." },
      field("Size", size),
      el("div", { class: "field" }, el("span", {}, "Quality"), qualityBar),
      qualityWords,
      stills,
      exactPart,
      movie,
      splat,
    );

    host.append(
      el("div", { class: "row ar-head" }, onSwitch, info(`Each image is rendered by its own switch, with its own look and cuts. The images switched on are rendered together as one volume (up to ${MAX_VOLUMES}), each placed by its layer's transform; where they overlap, the finest shows. On a render computer, only the first is rendered.`, "About rendering per image"), el("span", { class: "spacer" }), take),
      layerList,
      layersNote,
      empty,
      status,
      simpleNote,
      shotPart,
      look, crops, lighting, output, regions, objectsCard, quality, remote,
    );

    // --------------------------------------------------------------- sync
    let lastStatus = "";
    this.statusUpdate = () => {
      const st = this.status();
      const key = JSON.stringify(st);
      if (key !== lastStatus) {
        lastStatus = key;
        if (st.error !== undefined) {
          status.error(st.error, st.action === "pair"
            ? { label: "Pair a computer…", run: () => void ctx.commands.invoke(COMPUTE_SETTINGS.command, COMPUTE_SETTINGS.args) }
            : st.action === "again"
              ? { label: "Retry", run: () => this.retryJob() }
              : { label: "Retry", run: () => this.retry() });
        } else if (st.progress !== undefined) status.progress(st.progress);
        else status.clear();
      }
      drawResolution();
      surfaceMapPart.hidden = !(this.saved.on && this.saved.where === "browser");
      surfaceMapButton.disabled = this.surfaceMapBusy;
      fromSurface.set(this.saved.msSurface);
      const planned = this.plannerMapText();
      if (plannerText.textContent !== planned) plannerText.textContent = planned;
      plannerText.hidden = planned === "";
      fromSurface.input.disabled = !this.saved.multiscale;
      gpuInput.set(this.saved.msGpuGb);
      gpuInput.disabled = !this.saved.multiscale;
      complete.set(this.saved.msComplete);
      complete.input.disabled = !this.saved.multiscale;
      surfaceMapHide.hidden = this.surfaceMapShown === undefined;
      compositeButton.disabled = !(this.msWanted() && this.saved.msSurface);
      compositeClose.hidden = this.composite === undefined;
      compositeText.textContent = this.compositeText;
      compositeText.hidden = this.compositeText === "";
      surfaceMapText.textContent = this.surfaceMapText;
      surfaceMapText.hidden = this.surfaceMapText === "";
      simpleNote.hidden = !(this.saved.on && this.saved.where === "browser" && this.live.simple);
      const text = this.readout();
      if (frameReadout.textContent !== text) frameReadout.textContent = text;
      frameReadout.hidden = text === "";
    };
    this.jobsUpdate = () => {
      for (const [kind, list] of [["still", stills], ["movie", movies], ["splat", splats]] as const) list.update(this.jobs.filter((j) => j.kind === kind));
    };
    this.editorUpdate = () => {
      const e = this.editedStops();
      const cur = this.currentTuning();
      if (cur) {
        const width = this.mapWidth();
        shift.set(width ? cur.tuning.shift / width : 0);
        compress.set(cur.tuning.scale);
      }
      if (e && cur && this.editor && !this.editor.dragging) {
        // The view refitted for another image or preset only.
        this.editor.set(this.histogram(), { base: e.base, centre: e.centre, shift: cur.tuning.shift, scale: cur.tuning.scale }, e.warp, `${cur.src} ${this.resolved?.key ?? ""}`);
      }
    };
    let wasConnected = true;
    const sync = () => {
      const s = this.saved;
      const imgs = this.images();
      const target = this.target();
      // A Zarr Vectors layer alone (no image): its geometry is the scene, on a render computer.
      const aloneScene = this.vectorsAlone() !== undefined;
      const scene = imgs.length > 0 || this.vectorLayers().length > 0;
      // The layer selected is a Zarr Vectors layer: it has no image settings (its points are coloured as the layer colours them).
      const edited = this.edited();
      const alone = edited !== undefined && this.isVectors(edited);
      const onHost_ = s.where === "host";
      const axes = target ? this.axesOf(target) : {};
      for (const e of hostOnly) e.hidden = !onHost_;

      // The head: the switch, an empty scene's action, the view buttons.
      onSwitch.set(layerOn());
      multiscale.set(this.saved.multiscale);
      multiscale.input.disabled = this.saved.where !== "browser";
      multiscalePart.hidden = !(s.on && s.multiscale && s.where === "browser") && this.surfaceMapShown === undefined && this.composite === undefined;
      take.disabled = !scene || this.stillRunning;
      layerList.update(this.switchable().map((l) => l.name));
      for (const q of layerRows) {
        const l = this.switchable().find((w) => w.name === q.name);
        q.on.set(l !== undefined && s.on && this.isOn(l));
        q.pick.setAttribute("aria-pressed", String(q.name === edited?.name));
      }
      switchWords(layerOn());
      onSwitch.input.disabled = !scene;
      empty.hidden = scene;

      // Remote: opened when it needs doing (no computer answers).
      const connected = !onHost_ || this.serviceInfo !== undefined;
      if (!connected && wasConnected && this.connecting === undefined) remote.open = true;
      wasConnected = connected || this.connecting !== undefined;
      const hosts = this.renderHosts();
      const using = this.link()?.label;
      // None chosen by name (a link that renders on a computer): the one it found.
      where.update(
        hosts.map((h) => ({ name: h.name, label: `${h.name}${h.info?.hostname && h.info.hostname !== h.name ? ` (${h.info.hostname})` : ""}`, ready: h.available })),
        onHost_ ? (hosts.some((h) => h.name === this.host.name) ? this.host.name! : (using ?? hosts[0]?.name ?? "A render computer")) : undefined,
      );
      const g = this.serviceInfo?.gpu;
      gpu.textContent = this.serviceInfo === undefined ? "" : serviceText(this.serviceInfo);
      gpu.hidden = !onHost_ || g === undefined;
      reconnect.hidden = hosts.length === 0;

      // Rendering.
      look.hidden = !scene;
      const rendered = this.renderedLayers();
      const over = imgs.filter((l) => this.isOn(l)).length - rendered.length;
      layersNote.textContent = imgs.length > 0 && rendered.length === 0
        ? "No image is rendered: select one in Layers and switch Render on."
        : over > 0 ? `Only ${MAX_VOLUMES} images are rendered at once: ${over} more ${over === 1 ? "is" : "are"} switched on.`
        : onHost_ && rendered.length > 1 ? `A render computer renders ${rendered[0].name} alone; the others are drawn in this browser's object.`
        : "";
      layersNote.hidden = layersNote.textContent === "";
      const editedAxes = edited ? this.axesOf(edited) : {};
      imageNote.textContent = editedAxes.problem ?? axes.problem ?? "";
      const counts = target && axes.problem === undefined ? this.volumeCounts(target) : undefined;
      volumePart.update(counts);
      volumePart.hidden = counts === undefined;
      if (target && counts) {
        const at = this.volumeAt(target);
        channelChoice?.set(String(at.channel));
        timeChoice?.set(at.time);
      }
      imageNote.hidden = imageNote.textContent === "";
      imageNote.className = imageNote.textContent ? "hint error" : "hint";
      groups = lookGroups(s.where === "browser" || this.presets.length === 0 ? LOCAL_PRESETS : this.presets, s.customPresets.map((p) => ({ name: String(p.name), description: p.description, stops: p.stops })));
      showLooks();
      references.update(this.references());
      const w = alone ? undefined : this.windowRange();
      windowPart.update(w);
      if (w && windowSliders) {
        const now = s.windows[w.src] ?? w.guess;
        if (now) windowSliders.forEach((sl, i) => sl.set(now[i]));
      }
      // The colourmap editor once the preset is placed on this image's values: by the computer, or here from the level held.
      const editedSrc = edited ? this.sourceOf(edited) : undefined;
      const placeable = onHost_ ? this.session?.status === "ready" && edited?.name === target?.name : editedSrc !== undefined && this.live.levelOf(editedSrc) !== undefined;
      const tuning = placeable && !alone ? this.currentTuning() : undefined;
      editorPart.update(tuning !== undefined);
      if (tuning) {
        this.editorUpdate?.();
        void this.resolvePreset();
      }
      const presetNow = this.presetName(edited);
      density.set(this.densityOf(edited) ?? Number((onHost_ ? this.presets : LOCAL_PRESETS).find((p) => p.name === presetNow)?.density ?? 40));
      exposure.set(s.exposure);
      jar.set(s.jar);

      // Regions (a computer's renderer only: this browser's has no region colours).
      const segs = this.segmentations();
      regions.hidden = !onHost_ || imgs.length === 0;
      jar.hidden = !onHost_ || alone;
      densityField.hidden = alone;
      // Points and lines drawn here: their size.
      const kind = edited ? this.geometryKind(edited.name) : undefined;
      geometrySizeField.hidden = !(alone && !onHost_ && (kind === "points" || kind === "lines"));
      if (edited) geometrySize.set(this.saved.looks[edited.name]?.size ?? 1);
      // Any geometry traced here (meshes too): its surfaces' material.
      surfacePart.hidden = !(alone && !onHost_ && kind !== undefined);
      if (edited) {
        const m = this.surfaceOf(edited.name);
        for (const k of Object.keys(surfaceSliders) as (keyof SurfaceMaterial)[]) surfaceSliders[k].set(m[k]);
        capCuts.set(this.saved.looks[edited.name]?.capCuts ?? true);
      }
      // Geometry drawn here has no preset: it is coloured as the layer colours it.
      lookGallery.hidden = coloursPart.hidden = alone && this.saved.where === "browser";
      ownDensity.hidden = this.densityOf(edited) === undefined;
      regionsEmpty.hidden = segs.length > 0;
      regionsBody.hidden = segs.length === 0;
      segmentation.update(segs.map((l) => [l.name, l.name]), segs.find((x) => x.name === s.labels)?.name ?? segs[0]?.name ?? "");
      colourBy.set(s.regions);
      labelMix.set(s.labelMix);
      hidden.set(s.hidden);
      keep.set(s.keep);

      // Objects (a computer's renderer only).
      const objSegs = this.objectLayers();
      objectsCard.hidden = !onHost_ || !scene;
      objectsOn.hidden = aloneScene;
      objectsEmpty.hidden = objSegs.length > 0;
      objectsBody.hidden = objSegs.length === 0;
      objectsOn.set(s.objects.on);
      objectsLayer.update(objSegs.map((l) => [l.name, l.name]), this.objectsLayer()?.name ?? "");
      objectSurface.set(s.objects.surface);
      objectImage.set(s.objects.image);
      objectMix.set(s.objects.mix);
      objectBudget.set(s.objects.budget / 1e6);
      objectInside.set(s.objects.inside);
      const seen = s.objects.on && this.objectsLayer() ? this.ctx.viewer.visibleSegments(this.objectsLayer()!.name) : undefined;
      const om = this.session?.objects;
      const zvLayer = this.objectsLayer() ? zarrVectorsStore(this.objectsLayer()!.sources[0]) !== undefined : false;
      // A store's surfaces are solid and hold no image: no Surfaces, Inside by or Image within.
      surfaceField.hidden = zvLayer;
      insideField.hidden = zvLayer;
      objectImage.hidden = zvLayer;
      objectsNote.textContent = aloneScene ? (om ? `The store's ${String((om as Record<string, unknown>).kind ?? "geometry")} (level ${String((om as Record<string, unknown>).level ?? "?")}) alone: the scene has no image. Coloured as the layer is (Colour by, in its Rendering tab).` : "The store's geometry alone (the scene has no image): read when the computer opens it.")
        : !s.objects.on ? ""
        : zvLayer ? (om ? `The store's ${String((om as Record<string, unknown>).kind ?? "geometry")} (level ${String((om as Record<string, unknown>).level ?? "?")}) as solid surfaces in the volume.` : "The store's geometry, as solid surfaces in the volume: read when the computer opens it.")
        : seen === undefined || seen.all || seen.size === 0 ? "Choose segments in the layer: they are the objects."
        : om ? `${om.ids.length} segment${om.ids.length === 1 ? "" : "s"}, ${(om.triangles / 1e6).toFixed(1)} M triangles; the image within at ${om.level} (${(om.inside_voxels / 1e6).toFixed(0)} M voxels inside, ${om.bricks} bricks)${seen.size > MAX_OBJECTS ? `; the first ${MAX_OBJECTS} of ${seen.size}` : ""}.`
        : `${Math.min(seen.size, MAX_OBJECTS)} segment${seen.size === 1 ? "" : "s"}${seen.size > MAX_OBJECTS ? ` (the first ${MAX_OBJECTS} of ${seen.size})` : ""}: read when the computer opens them.`;

      // Quality.
      quality.hidden = !scene;
      budget.set(s.budget / 1e6);
      detail.set(s.detailMode);
      detailField.hidden = !onHost_ || !(s.detailMode === "box" || (s.detailMode === "streamed" && s.jar));
      streamField.hidden = !onHost_ || s.detailMode !== "streamed" || s.jar;
      streamGb.set(s.streamGb);
      detailBudget.set(s.detailBudget / 1e6);
      denoise.set(s.denoise);
      smoothing.set(s.smoothing);
      restPicture.set(s.restPicture);
      objectVoxels.set(s.objectVoxels / 1e6);
      geometryBudget.set(s.geometryBudget / 1e6);
      geometryField.hidden = onHost_ || !this.renderedLayers().some((l) => this.isVectors(l));
      samples.set(s.maxSamples);

      // Lighting.
      lighting.hidden = !scene;
      const lit = this.lightNow();
      lightTiles.set(LIGHT_TILES, [lit]);
      styleInfo.textContent = LIGHT_TILES.find((t) => t.id === lit)?.about ?? "The key light and surroundings as set by hand.";
      showBall();
      lightFrom.set(s.lightFrom);
      around.set(s.lightAzimuth);
      up.set(s.lightElevation);
      const inScene = s.lightFrom === "scene";
      aroundName.textContent = inScene ? "Around z" : "Around";
      upName.textContent = inScene ? "Toward z" : "Up";
      around.title = inScene ? "Degrees around the scene's z axis, from +x toward +y" : "0 lights from straight ahead, 90 from the right, -90 from the left";
      up.title = inScene ? "90 lights from +z, -90 from -z" : "90 lights from above, -90 from below";
      fix.hidden = inScene;
      ball.element.hidden = behind.hidden = inScene;
      behind.set(s.lightFrom === "back");
      withCamera.hidden = !inScene;
      ballWords.textContent = inScene ? "The light is fixed in the scene: it stays where it is as the camera turns." : "Drag the light over the ball. It turns with the camera.";
      key.set(s.lightKey);
      surroundings.set(s.envScale);
      const maps = this.serviceInfo?.lightmaps ?? [];
      mapPart.hidden = !onHost_ || maps.length === 0;
      lightMap.update([["", "Sky colours"], ...maps.map((m): [string, string] => [m, m])], s.lightMap);
      mapTurn.set(s.lightMapRotation);

      // Crops.
      crops.hidden = !scene;
      const cropName = this.cropLayer()?.name;
      cropsNote.textContent = cropName ? `${cropName}'s own crops and cuts, and those for all layers.` : "Crops and cuts for all layers.";
      const cutNow = this.cutsNow();
      cutTiles.set([
        { id: "whole", name: "Whole" },
        { id: "camera", name: "Facing you", about: "Cut across the view as it is now, through the tissue's middle: what is nearer than that is taken away." },
        ...(["x", "y", "z"] as const).map((a) => ({ id: a, name: `Across ${a}`, about: `Cut across ${a} through the position (the crosshair), and with it as it moves; the side toward you is taken away.` })),
        { id: "box", name: "Block", about: "Only what is inside a box, which you shape by its handles in the views." },
      ], cutNow);
      cutHow.textContent = cutNow.includes("whole") ? "" : "Drag a cut's handles in the views to move it.";
      cutHow.hidden = cutHow.textContent === "";
      sectionsNote.hidden = !s.on || cutNow.includes("whole") || !sectionsShown();
      const shownSource = edited && edited.sources[0];
      maskNote.textContent = originalSource(shownSource) !== undefined
        ? `${edited!.name} is shown through a mask: only what is inside it is rendered.`
        : "To show only one organ or region: Segmentation, Use as a mask.";
      maskNote.hidden = alone;
      const ownScope = this.ownScope();
      const planeRows = this.cropRows("planes");
      planes.update(planeRows);
      planeControls.forEach((c) => {
        const p = cropsOf(s, c.scope).planes[c.i];
        if (p === undefined) return;
        c.on.set(p.on);
        c.name.set(p.name);
        c.offset.set(p.offset);
      });
      addPlane.disabled = cropsOf(s, ownScope).planes.length >= LIMITS.maxClips;
      const counted = (set: CropSet) => set.planes.filter((p) => p.on).length + set.cuts.filter((c) => c.on).length;
      clipNote.hidden = counted(s) + (ownScope !== null ? counted(cropsOf(s, ownScope)) : 0) <= MAX_CLIPS;
      cutControls.forEach((c, i) => {
        const scope = this.cutScope(i);
        const q = cropsOf(s, scope).cuts[i];
        c.row.hidden = !q.on;
        c.on.set(q.on);
        c.side.set(String(q.keep));
        c.offset.set(q.offset);
        c.all.setAttribute("aria-pressed", String(scope === null));
        c.all.disabled = ownScope === null;
      });
      const boxRows = this.cropRows("boxes");
      boxes.update(boxRows);
      boxControls.forEach((c) => {
        const b = cropsOf(s, c.scope).boxes[c.i];
        if (b === undefined) return;
        const f = this.boxShown(c.scope, b);
        c.on.set(b.on);
        c.name.set(b.name);
        c.keep.set(b.keep ? "keep" : "cut");
        if (f) c.ends.forEach(([lo, hi], k) => (lo.set(f.lo[k]), hi.set(f.hi[k])));
      });
      addBox.disabled = cropsOf(s, ownScope).boxes.length >= LIMITS.maxBoxes;

      // Output, Movie and Splat.
      output.hidden = !scene;
      width.input.set(evenSide(s.movie.width));
      height.input.set(evenSide(s.movie.height));
      outSamples.input.set(clampInt(s.movie.samples, 1, LIMITS.maxSamples));
      const [w0, h0] = [evenSide(s.movie.width), evenSide(s.movie.height)];
      const viewSize = this.lastFrame && viewShape(this.lastFrame.width, this.lastFrame.height);
      size.set(sizeOf(w0, h0) || (viewSize && viewSize.width === w0 && viewSize.height === h0 ? "view" : ""));
      const quality_ = qualityOf(s.movie.samples);
      for (const b of qualityBar.querySelectorAll<HTMLElement>("button")) b.setAttribute("aria-pressed", String(b.getAttribute("data-quality") === quality_));
      qualityWords.textContent = `${QUALITIES.find((q) => q.id === quality_)?.about ?? "Set by number."} ${stillSamples(clampInt(s.movie.samples, 1, LIMITS.maxSamples))} light paths a pixel, ${w0} × ${h0}.`;
      const here = this.saved.where === "browser";
      movieButton.textContent = here ? "Render movie (MP4)" : "Preview movie…";
      rotationButton.textContent = here ? "Render rotation (MP4)" : "Preview rotation…";
      movieButton.disabled = rotationButton.disabled = here && this.stillRunning;
      noFfmpeg.hidden = !onHost_ || this.serviceInfo?.ffmpeg !== false;
      keyframes.update(s.keyframes.length);
      keyframeTimes.forEach((t, i) => t.set(s.keyframes[i].time));
      fps.set(clampInt(s.movie.fps, 1, LIMITS.maxFps));
      easing.set(s.movie.easing);
      blend.set(s.movie.blend);
      rotAxis.set(s.rotation.axis);
      rotTurn.set(String(s.rotation.degrees));
      rotStep.set(s.rotation.step);
      const fit = this.serviceInfo?.splats;
      cannotFit.textContent = fit && !fit.ready ? `Views only: this computer cannot fit (${fit.error ?? "no splat Python"}).` : fit?.warning ? `${fit.warning}.` : "";
      cannotFit.hidden = !onHost_ || cannotFit.textContent === "";
      splatViews.input.set(s.splat.views);
      splatSize.input.set(s.splat.size);
      splatSamples.input.set(s.splat.samples);
      splatSteps.input.set(s.splat.steps);
      splatCover.set(String(s.splat.cover));

      this.jobsUpdate?.();
      this.statusUpdate?.();
      this.shotUpdate?.();
      this.picturesUpdate?.();
    };

    // ------------------------------------------------------ small pictures
    const pictures = new QuickPictures(() => this.picturesUpdate?.());
    this.pictures = pictures;
    /** The pictures shown now, and what each shows: drawn (or drawn again) where that has changed. */
    const drawPictures = () => {
      // (A geometry layer's cuts and light are shown on the scene's first image.)
      const drawable = (l: LayerInfo | undefined) => l !== undefined && !this.isVectors(l) && this.axesOf(l).problem === undefined && this.sourceOf(l) !== undefined;
      const edited = this.edited();
      const layer = drawable(edited) ? edited : edited && this.isVectors(edited) ? this.switchable().find(drawable) : undefined;
      const src = (picturesOf = layer && this.sourceOf(layer));
      for (const t of [cutTiles, lightTiles]) t.pictured(src !== undefined && this.copies.failure(src) === undefined);
      picturesNote.textContent = "";
      picturesRetry.hidden = true;
      const all = [...cutTiles.shown(), ...lightTiles.shown()];
      const slot = cutTiles.shown().length > 0 ? cutNote : lightNote;
      if (slot !== noteIn) (noteIn = slot).append(picturesRow);
      if (layer === undefined || src === undefined || all.length === 0) return void (picturesNote.hidden = true);
      picturesNote.hidden = false;
      // (While the live view reads its own level, that one is waited for rather than read twice.)
      this.copies.want(src, this.live.levelOf(src), this.saved.on && this.saved.where === "browser" && this.isOn(layer) ? 0 : this.saved.objectVoxels);
      const copy = this.copies.get(src);
      const failed = this.copies.failure(src);
      const view = this.viewNow();
      if (copy === undefined) {
        picturesNote.textContent = failed !== undefined ? `No pictures yet: a small copy of ${layer.name} could not be read (${failed}). Cuts and lights work without them.` : `Reading a small copy of ${layer.name} for these pictures…`;
        picturesRetry.hidden = failed === undefined;
        return;
      }
      if (view === undefined) return void (picturesNote.textContent = "No pictures: the 3-D view does not show x, y and z.");
      const s = this.saved, id = imageKey(src);
      const n = (v: readonly number[]) => v.map((x) => x.toFixed(3)).join();
      const own = cropsOf(s, edited!.name), shared = cropsOf(s, null);
      const lightKey = [s.lightFrom, s.lightAzimuth, s.lightElevation], strength = [s.lightStyle, s.envScale, s.lightKey];
      const cutting = (c: Pick<CropSet, "cuts" | "planes">) => (c.cuts.some((q) => q.on) ? n(view.position) : "");
      const base = [copy.key, (this.live.levelOf(src) ?? copy.level).path, n(view.right), n(view.up), this.densityOf(layer), s.exposure, s.windows[id], this.placementOf(layer) && n([...this.placementOf(layer)!]), s.where, lightKey];
      const custom = (name: string) => s.customPresets.findIndex((p) => p.name === name) + (s.where === "host" ? this.presets.length : 0);
      const chosen = this.presetName(layer);
      const now = [chosen, custom(chosen), s.tunings[id]];
      const cuts = [own, shared, cutting(own), cutting(shared)];
      const W = 160, H = 120;
      const wanted: Wanted[] = [];
      const add = (canvas: HTMLCanvasElement, key: unknown[], as: Parameters<AnatomicalRendering["quickSpec"]>[2]) => {
        wanted.push({ canvas, copy, key: JSON.stringify([base, key]), spec: () => this.quickSpec(layer, copy, as, W, H) });
      };
      const whole = { cuts: DEFAULT_CUTS, planes: [], boxes: [] };
      for (const { id: name, canvas } of cutTiles.shown()) {
        const cut: CropSet = name === "whole" ? whole : name === "box" ? { ...whole, boxes: [{ name: "", on: true, keep: true, ...(own.boxes[0] && !own.boxes[0].mm ? { lo: own.boxes[0].lo, hi: own.boxes[0].hi } : this.tileBox(layer)) }] } : { ...whole, ...this.tileCut(name, layer) };
        add(canvas, [now, strength, cut, cutting(cut), shared, cutting(shared)], { cuts: cut });
      }
      for (const { id: name, canvas } of lightTiles.shown()) add(canvas, [now, name, cuts], { light: name === "own" ? "" : name, cuts: own });
      pictures.want(wanted);
      const voxel = copy.level.levels?.find((l) => l.path === copy.level.path)?.voxelMm;
      const by = Math.cbrt(copy.level.size.reduce((a, b) => a / b, (copy.level.levels?.find((l) => l.path === copy.level.path)?.size ?? copy.level.size).reduce((a, b) => a * b, 1)));
      picturesNote.textContent = pictures.problem ? `${pictures.problem}. Cuts and lights work without them.` : `Cuts and light are shown on ${layer.name}${voxel ? ` at ${mmText(voxel * Math.max(1, by))}` : ""}, turned as the 3-D view is. The view shows the real thing.${this.copies.text ? ` ${this.copies.text.charAt(0).toUpperCase()}${this.copies.text.slice(1)}…` : ""}`;
      picturesRetry.hidden = pictures.problem === "";
    };
    let picturesTimer: ReturnType<typeof setTimeout> | undefined;
    const soon = (ms: number) => {
      clearTimeout(picturesTimer);
      picturesTimer = setTimeout(drawPictures, ms);
    };
    this.picturesUpdate = () => soon(60);
    // The camera turned, or the position moved under a cut: again once it rests.
    let cameraWas = "";
    const offCamera = ctx.viewer.onStateChanged(() => {
      const covered = !this.saved.on || this.cutsNow().includes("whole") || !sectionsShown();
      if (sectionsNote.hidden !== covered) sectionsNote.hidden = covered;
      const v = this.viewNow();
      const camera = JSON.stringify([v?.right, v?.up, v?.position]);
      if (camera === cameraWas) return;
      cameraWas = camera;
      soon(300);
    });
    for (const c of [look, crops, lighting]) c.addEventListener("toggle", () => soon(0));
    this.panelUpdate = sync;
    sync();
    // While the panel is open: the computer's budget and queue now and then, for Remote (not while the page is hidden).
    const infoTimer = setInterval(() => {
      if (this.panelUpdate !== sync) return clearInterval(infoTimer);
      if (this.saved.where === "host" && !document.hidden) void this.refreshInfo();
    }, INFO_EVERY_MS);
    return () => {
      clearInterval(infoTimer);
      this.panelUpdate = undefined;
      this.statusUpdate = undefined;
      this.jobsUpdate = undefined;
      this.editorUpdate = undefined;
      this.picturesUpdate = undefined;
      this.shotUpdate = undefined;
      this.shotProgress = undefined;
      clearTimeout(picturesTimer);
      offCamera();
      pictures.dispose();
      this.pictures = undefined;
      this.copies.stop();
      for (const t of [lookBars, cutTiles, lightTiles]) t.dispose();
    };
  }

  /** Switched off: jobs are no longer followed (they go on on their computer, and are followed again next time). */
  private disposed = false;

  dispose(): void {
    this.disposed = true;
    this.hidePointsDrawing(new Set());
    this.hideSurfaceMap();
    this.closeComposite();
    this.objectsWatch?.off();
    this.panelUpdate = this.statusUpdate = this.jobsUpdate = this.editorUpdate = this.picturesUpdate = this.shotUpdate = undefined;
    this.copies.stop();
    this.forgetShot();
    this.closeSession();
    this.closeLocal();
    clearTimeout(this.settle);
    this.handle?.dispose();
    for (const { handle } of this.shapes.values()) handle.dispose();
    this.shapes.clear();
    this.drawer.dispose();
    this.toggle.dispose();
    for (const off of this.offs) off();
  }
}

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    (document.head ?? document.body).append(style);
    ctx.subscriptions.push(() => style.remove());
    const r = new AnatomicalRendering(ctx);
    ctx.subscriptions.push(() => r.dispose());
  },
};

/** A geometry layer read for this browser's renderer: its parts (by segment, or "" for the layer whole), those wanted in order. */
interface PointsEntry {
  parts: Map<string, Part>;
  wanted: string[];
  /** Where the layer is placed and how it is coloured now (its parts are built so). */
  placement?: ArrayLike<number>;
  look?: ColourByLook;
  text: string;
}

/** A part of a geometry layer: what it was read for and is wanted for, what it read, and its block once built. */
interface Part {
  readKey: string;
  wantKey: string;
  read?: GeometryRead;
  failed?: boolean;
  /** A mesh's chunks read, kept for its next choice of them (detail by distance). */
  cache?: Map<string, BuiltChunk | null>;
  /** The block being built (its key), and the last built: its primitives' objects' segments or colours. */
  building?: string;
  done?: { key: string; block: Block; serial: number; ids?: bigint[]; colours?: Float32Array; groups?: { group: number; stored?: number }[] };
}

/** The picture being taken (how far, what it is doing), or the last one taken. */
interface Shot {
  state: "running" | "done";
  /** 0 to 1; undefined while it cannot be said. */
  fraction?: number;
  text: string;
  /** The file it is saved as. */
  name: string;
  cancel?: () => void;
  blob?: Blob;
  url?: string;
}

/** A picture of the 3-D view's own shape: 1920 pixels along its longer side. */
function viewShape(width: number, height: number): { width: number; height: number } {
  const k = 1920 / Math.max(width, height, 1);
  return { width: evenSide(width * k), height: evenSide(height * k) };
}

let geometrySerial = 0;

/** A short hash of a text (a choice of chunks, as a key). */
function hashText(t: string): string {
  let h = 5381;
  for (let i = 0; i < t.length; ++i) h = (Math.imul(h, 33) ^ t.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** A saved surface material's fields that are numbers in range. */
function readSurface(v: Record<string, unknown>): Partial<SurfaceMaterial> {
  const out: Partial<SurfaceMaterial> = {};
  const ranges: Record<keyof SurfaceMaterial, [number, number]> = { opacity: [0, 1], roughness: [0.02, 1], specular: [0, 1], emission: [0, 10] };
  for (const [k, [lo, hi]] of Object.entries(ranges) as [keyof SurfaceMaterial, [number, number]][]) {
    const x = v[k];
    if (typeof x === "number" && Number.isFinite(x)) out[k] = Math.min(Math.max(x, lo), hi);
  }
  return out;
}

/** Store coordinates to physical millimetres, placed by `placement` (column-major; undefined: where they are). */
function toMmOf(read: GeometryRead, placement: ArrayLike<number> | undefined): number[] {
  const scale = [read.mm[0], 0, 0, 0, 0, read.mm[1], 0, 0, 0, 0, read.mm[2], 0, 0, 0, 0, 1];
  return placement ? mul(rowMajor(placement), scale) : scale;
}

/**
 * An image's levels as a bar chart (as Neuroglancer's resolution charts): a column a level, finest on the left, its
 * bar as high as the share of the image drawn at it (the drawn ones in the accent), its voxel side beneath; the
 * levels drawn in words above.
 */
function resolutionChart(use: ResolutionUse): HTMLElement {
  const columns = use.levels.map((l, i) => {
    const share = use.shares[i];
    const bar = el("div", { class: `ar-res-bar${share > 0 ? " on" : ""}`, style: `height: ${share > 0 ? Math.max(3, Math.round(share * 100)) : 0}%` });
    return el(
      "div",
      { class: "ar-res-col", title: `${l.path}: ${mmText(l.voxelMm)} voxels, ${l.size.join(" × ")}${share > 0 ? `; drawn over ${share >= 0.995 ? "all" : `${Math.round(share * 1000) / 10} %`} of the image` : "; not drawn"}` },
      el("div", { class: "ar-res-track" }, bar),
      el("span", { class: "ar-res-label" }, mmText(l.voxelMm)),
    );
  });
  return el("div", { class: "stack" }, el("p", { class: "hint" }, use.text), el("div", { class: "ar-res-chart", role: "img", "aria-label": `Levels drawn: ${use.text}` }, ...columns));
}

/**
 * The surface map's level layer (values: 0 clear, 1 the base, 2 … the finer levels, coarsest first; `finer` of them):
 * clear left out, the base blue through to the finest red, the finer the more opaque.
 */
function surfaceLevelShader(finer: number): string {
  return `void main() {
  float v = float(toRaw(getDataValue()));
  if (v < 0.5) { emitTransparent(); return; }
  float t = clamp((v - 1.0) / ${Math.max(1, finer).toFixed(1)}, 0.0, 1.0);
  emitRGBA(vec4(mix(vec3(0.15, 0.35, 0.95), vec3(1.0, 0.25, 0.1), t), 0.3 + 0.6 * t));
}
`;
}

/** The surface map's depth layer: optical depth 0 (the surface) white to 8 black; -1 (never reached) left out. */
const SURFACE_DEPTH_SHADER = `#uicontrol invlerp depth(range=[0, 8], clamp=true)
void main() {
  float d = float(toRaw(getDataValue()));
  if (d < 0.0) { emitTransparent(); return; }
  emitGrayscale(1.0 - depth());
}
`;

/** The composite as an image: its values 0…255 (the renderer's), grey. */
const COMPOSITE_SHADER = `#uicontrol invlerp normalized(range=[0, 255])
void main() {
  emitGrayscale(normalized());
}
`;

/** The composite's held/ layer: each brick's level (0: the finest, red, … `levels`: the level drawn, blue). */
function compositeHeldShader(levels: number): string {
  return `void main() {
  float v = float(toRaw(getDataValue()));
  float t = clamp(1.0 - v / ${Math.max(1, levels).toFixed(1)}, 0.0, 1.0);
  emitRGBA(vec4(mix(vec3(0.15, 0.35, 0.95), vec3(1.0, 0.25, 0.1), t), 0.25 + 0.6 * t));
}
`;
}

/** Max GPU usage by default, in GB: one pool layer (POOL_LAYER_BYTES). */
const MS_GPU_GB = 0.1;
/** Its least and most (GB): one layer, and MAX_POOL_LAYERS layers (rounded up to a tenth, so the last layer fits). */
const MS_GPU_MIN_GB = 0.1;
const MS_GPU_MAX_GB = Math.ceil((MAX_POOL_LAYERS * POOL_LAYER_BYTES) / 1e8) / 10;
/** The bytes of the store's chunks a view may read for each byte of bricks the pool holds. */
const READ_PER_GPU_BYTE = 10;
/** Older settings' Effort as GB (each one's pool). */
const EFFORT_GB = { draft: 0.1, normal: 0.1, high: 0.3, max: 0.6 };

/** An older setting's Effort as GB, else the default. */
function effortGb(effort: unknown): number {
  return typeof effort === "string" && effort in EFFORT_GB ? EFFORT_GB[effort as keyof typeof EFFORT_GB] : MS_GPU_GB;
}

/** Max GPU usage within its range, to a hundredth of a GB. */
function gpuGb(v: number): number {
  return Math.min(MS_GPU_MAX_GB, Math.max(MS_GPU_MIN_GB, Math.round(v * 100) / 100));
}

/** Bytes as people read them. */
function byteText(n: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    ++i;
  }
  return `${i === 0 ? n : n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/** What the surface map chose: each finer level's share of the regions, finest first, and what reading them costs. */
function surfaceMapSummary(cost: MapCost, basePath: string): string {
  if (cost.levels.length === 0) return `The image has no finer level than the one drawn (${basePath}): the map has nothing to refine.`;
  const pct = (k: number) => `${((100 * k) / Math.max(1, cost.regions)).toFixed(k > 0 && k < cost.regions / 1000 ? 2 : 1)} %`;
  const name = (path: string) => (/^\d+$/.test(path) ? `level ${path}` : path);
  const finer = [...cost.levels].reverse().map((l) => `${name(l.path)} ${pct(l.regions)} (${l.bricks.toLocaleString()} of its ${l.whole.toLocaleString()} bricks)`);
  const finest = cost.levels[cost.levels.length - 1];
  return `Finest within optical depth ${SHELL} of the surface, a level coarser each time the depth doubles; of a region's bricks, only those the surface passes through. Regions: ${finer.join(", ")}; the rest at ${name(basePath)}. Reads ${byteText(cost.bytes)}, where ${name(finest.path)} whole is ${byteText(cost.finestBytes)}.`;
}

