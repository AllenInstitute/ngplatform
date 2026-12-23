/**
 * An image's values at a shape: the value at a point, the profile along a
 * line or polyline, and the count, mean, SD, range and median inside a box
 * or ellipsoid.  The image's level is chosen by size (the finest whose
 * voxels to read are few), or by the person; every reading says which.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { downloadBlob } from "@ngplatform/sdk/dom";
import { csv } from "@ngplatform/sdk/format";
import { invertOr, multiply, type Placement, toVoxel, voxelVolume } from "./geometry.js";
import { type AnnotationJson, measure, measureAll, powerOf, sampleCount, samplePath, sectionAxis } from "./measure.js";
import { annotationFromGlobal, annotationLayers, imagePlacement, rankOf, space, statePart, toGlobalOf } from "./scene.js";
import { corners, levelWithin, type Region, type Summary, voxelBox } from "./statistics.js";
import { fileName, fmt } from "./ui.js";
import { type ImageLevel, layerStore, type Voxels } from "./voxels.js";

/** The most voxels of an image read unasked for a box or ellipsoid (32 MB as read), and samples along a line. */
const AUTO_VOXELS = 8 * 2 ** 20;
const AUTO_SAMPLES = 600;
/** The most read when a level is chosen: 1 GB, at the 8 bytes a voxel takes (its value, and again among those inside). */
export const MAX_VOXELS = 2 ** 27;
export const MAX_SAMPLES = 4096;

export type Method = "nearest" | "linear";

/** A level the reading could be made at, and what that reads. */
export interface LevelChoice {
  level: number;
  voxelSize: number;
  /** Voxels read for a box or ellipsoid; undefined along a line. */
  voxels?: number;
}

interface Read {
  image: string;
  level: number;
  voxelSize: number;
  choices: LevelChoice[];
}
interface PointReading extends Read {
  kind: "point";
  /** NaN outside the image. */
  value: number;
}
interface ProfileReading extends Read {
  kind: "profile";
  distances: number[];
  values: Float64Array;
  /** Where each sample is: global positions, and the image's voxels. */
  positions: number[][];
  voxels: number[][];
}
interface ShapeReading extends Read, Summary {
  kind: "shape";
  /** mm³ of the voxels counted. */
  volume: number;
}
export type Reading = PointReading | ProfileReading | ShapeReading;

export interface Ask {
  image: string;
  /** Undefined: chosen by size. */
  level?: number;
  /** Nobody pressed anything for it: a large reading is not made (`TooMuch`). */
  unasked?: boolean;
  method: Method;
}

/** Not read: more than is read unasked (at `level`, the coarsest, it can be asked for), or than can be read at once. */
export class TooMuch extends Error {
  constructor(
    readonly voxels: number,
    readonly level?: number,
  ) {
    super(level === undefined ? "it takes too much of the image to read at once" : "it takes much of the image even at its coarsest level");
  }
}

const voxelsIn = (b: { lo: number[]; hi: number[] } | undefined) => (b ? (b.hi[0] - b.lo[0]) * (b.hi[1] - b.lo[1]) * (b.hi[2] - b.lo[2]) : 0);

/**
 * A box or ellipsoid as a region of an image's voxels, and the box of
 * voxels it reaches.  One drawn in a section takes the voxels of that
 * section as shown (not Neuroglancer's one coordinate of depth beside it).
 */
export function shapeRegion(a: AnnotationJson, fromGlobal: ArrayLike<number>, placed: Placement, size: number[]): { region: Region; box: { lo: number[]; hi: number[] } | undefined } {
  const affine = multiply(Float64Array.from(fromGlobal), placed.voxelToGlobal);
  const back = invertOr(affine);
  if (a.type === "ellipsoid") {
    const radii = a.radii!.map(Math.abs);
    const [lo, hi] = [-1, 1].map((s) => a.center!.map((c, k) => c + s * radii[k]));
    return { region: { kind: "ellipsoid", affine: Array.from(affine), centre: a.center!, radii }, box: back && voxelBox(corners(lo, hi), back, size) };
  }
  const flat = sectionAxis(a.pointA!, a.pointB!);
  const lo = a.pointA!;
  const hi = a.pointB!.map((v, k) => (k === flat ? lo[k] : v));
  return { region: { kind: "box", affine: Array.from(affine), lo, hi }, box: back && voxelBox(corners(lo, hi), back, size) };
}

const abort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
};

/** Reads `ask.image` at a shape of an annotation layer. */
export async function read(ctx: PlatformContext, voxels: Voxels, layer: string, a: AnnotationJson, ask: Ask, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Reading> {
  const { image } = ask;
  const store = layerStore(ctx, image);
  if (store === undefined) throw new Error(`${image}'s voxels cannot be read`);
  const levels = await voxels.levels(store);
  abort(signal);
  const placedAt = (l: ImageLevel) => {
    const p = imagePlacement(ctx, image, l);
    if (p === undefined) throw new Error(`${image} is not placed in three dimensions here`);
    return p;
  };
  const level = (auto: () => number) => (ask.level !== undefined && ask.level < levels.length ? ask.level : auto());
  const base = (n: number, choices: LevelChoice[]) => ({ image, level: n, voxelSize: levels[n].voxelSize, choices });

  if (a.type === "axis_aligned_bounding_box" || a.type === "ellipsoid") {
    if (rankOf(a) !== 3) throw new Error("only shapes with three coordinates are read");
    const placements = levels.map(placedAt);
    const fromGlobal = annotationFromGlobal(ctx, layer, placements[0].dims);
    if (fromGlobal === undefined) throw new Error(`${layer} and ${image} are not in the same three dimensions`);
    const at = levels.map((l, i) => shapeRegion(a, fromGlobal, placements[i], l.size));
    const counts = at.map((r) => voxelsIn(r.box));
    const n = level(() => levelWithin(levels.length, (i) => counts[i], AUTO_VOXELS));
    const { region, box } = at[n];
    if (box === undefined) throw new Error(`it is outside ${image}`);
    if (counts[n] > MAX_VOXELS) throw new TooMuch(counts[n]);
    if (ask.unasked && ask.level === undefined && counts[n] > AUTO_VOXELS) throw new TooMuch(counts[n], n);
    const summary = await voxels.stats(store, n, box, region, progress, signal);
    const choices = levels.map((l, i) => ({ level: i, voxelSize: l.voxelSize, voxels: counts[i] })).filter((c) => c.voxels <= MAX_VOXELS);
    return { kind: "shape", ...base(n, choices), ...summary, volume: summary.count * voxelVolume(placements[n].voxelToMm) };
  }

  // The view's position along dimensions the shape does not have.
  const position = statePart<number[]>(ctx, "position") ?? [];
  const path = (a.point ? [a.point] : (a.points ?? [a.pointA!, a.pointB!])).map(toGlobalOf(ctx, layer, rankOf(a))).map((p) => p.map((v, i) => (Number.isFinite(v) ? v : (position[i] ?? 0))));
  if (a.type === "point") {
    // One voxel, so of the finest level.
    const n = level(() => 0);
    const values = await voxels.points(store, n, Float64Array.from(toVoxel(placedAt(levels[n]), path[0])), "nearest", signal);
    return { kind: "point", ...base(n, []), value: values[0] };
  }
  const length = measure(a, layer, toGlobalOf(ctx, layer, rankOf(a)), space(ctx))?.value ?? 0;
  // Half a voxel apart where values are taken between voxels.
  const samples = (i: number) => sampleCount(length, levels[i].voxelSize / (ask.method === "linear" ? 2 : 1), Infinity);
  const n = level(() => levelWithin(levels.length, samples, AUTO_SAMPLES));
  const { positions, distances } = samplePath(path, Math.min(MAX_SAMPLES, samples(n)), space(ctx));
  const placed = placedAt(levels[n]);
  const at = positions.map((p) => toVoxel(placed, p));
  const values = await voxels.points(store, n, Float64Array.from(at.flat()), ask.method, signal);
  return { kind: "profile", ...base(n, levels.map((l, i) => ({ level: i, voxelSize: l.voxelSize }))), distances, values, positions, voxels: at };
}

// ---------------------------------------------------------------- files

const save = (rows: (string | number)[][], name: string) => downloadBlob(new Blob([csv(rows)], { type: "text/csv" }), name);

export function saveProfile(ctx: PlatformContext, p: ProfileReading, name: string): void {
  const rows: (string | number)[][] = [["distance_mm", ...space(ctx).names.map((n) => `global_${n}`), "voxel_x", "voxel_y", "voxel_z", "value"]];
  p.distances.forEach((d, i) => rows.push([d, ...p.positions[i], ...p.voxels[i].map((v) => Number(v.toFixed(3))), p.values[i]]));
  save(rows, `${fileName(name)}_profile.csv`);
}

/** Every line, polyline, box and ellipsoid with its length, area or volume. */
export function saveMeasurements(ctx: PlatformContext): void {
  const rows: (string | number)[][] = [["layer", "id", "description", "type", "quantity", "value", "unit", "sides_or_radii_mm"]];
  for (const m of measureAll(annotationLayers(ctx), (layer, rank) => toGlobalOf(ctx, layer, rank), space(ctx))) {
    rows.push([m.layer, m.id, m.description, m.type, m.quantity, m.value, ["mm", "mm2", "mm3"][powerOf(m.quantity) - 1], (m.sides ?? []).map((v) => fmt(v, 6)).join(" ")]);
  }
  save(rows, "measurements.csv");
}

/** Boxes and ellipsoids an image can be read in, by layer. */
export function readableShapes(ctx: PlatformContext): { layer: string; a: AnnotationJson }[] {
  return annotationLayers(ctx).flatMap((l) => l.annotations.filter((a) => a.type === "axis_aligned_bounding_box" || a.type === "ellipsoid").map((a) => ({ layer: l.name, a })));
}

/** The image's statistics inside every box and ellipsoid, one after another, as a CSV; each says the level read, or why it has none. */
export async function saveStatistics(ctx: PlatformContext, voxels: Voxels, image: string, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<void> {
  const rows: (string | number)[][] = [["layer", "id", "description", "type", "image", "level", "voxel_size_mm", "voxels", "volume_mm3", "mean", "sd", "min", "max", "median", "note"]];
  const shapes = readableShapes(ctx);
  for (const [i, { layer, a }] of shapes.entries()) {
    progress(i, shapes.length);
    const head = [layer, a.id, a.description ?? "", a.type, image];
    try {
      const r = (await read(ctx, voxels, layer, a, { image, method: "nearest" }, undefined, signal)) as ShapeReading;
      rows.push([...head, r.level, r.voxelSize, r.count, r.volume, ...[r.mean, r.sd, r.min, r.max, r.median].map((v) => (Number.isFinite(v) ? v : "")), ""]);
    } catch (e) {
      if (signal.aborted) throw e;
      rows.push([...head, "", "", "", "", "", "", "", "", "", (e as Error).message]);
    }
  }
  save(rows, `${fileName(image)}_statistics.csv`);
}
