/**
 * A warp applied to the scene's layers, each as a new layer beside its own:
 *
 * - images, labels, and the meshes, skeletons and annotations that
 *   Neuroglancer reads itself, bent as they are viewed ("transformSource");
 * - tracts, surfaces, neurons and points (Zarr Vectors), as a copy whose
 *   points have been moved;
 * - drawn annotations, as a copy likewise.
 */
import type { LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { bentFile } from "@ngplatform/sdk/bent";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import type { WarpSummary } from "@ngplatform/sdk/warps";
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import { apply4, invert4, type Mat4, multiply4 } from "./fit.js";
import type { Program } from "./warps.js";

export type WarpAnswer =
  | { needs: "moving" | "fixed" }
  | { program: Program; what: string; summary: WarpSummary; size: [number, number, number]; spacing: [number, number, number]; warp: Blob };

/** A store read whole into a file; `lost`: the values that file has no place for. */
export interface CopiedStore {
  bytes: Uint8Array;
  extension: string;
  lost: string[];
}

/** What `warp_worker.ts` is asked. */
export type Ask = <T>(message: object, progress?: (what: string, done: number, total: number) => void) => Promise<T>;

/** The transformation to apply: a warp read from a file, with its address; or an address alone. */
export interface Transformation {
  url: string;
  warp?: Blob;
  /** From the image that stays to the one that moves. */
  inverse: boolean;
}

/** How a layer is bent: as it is viewed, or as a moved copy of its data or of its drawn shapes. */
export type Way = "viewed" | "copy" | "drawn";

type Json = Record<string, any>;

export function wayOf(type: string, spec: unknown): Way | undefined {
  const url = layerSourceUrl(spec);
  if (url === undefined) return undefined;
  if (/\bzarr-vectors:/.test(url)) return "copy";
  if (type === "annotation") return url.startsWith("local://") ? "drawn" : "viewed";
  return type === "image" || type === "segmentation" ? "viewed" : undefined;
}

/** A layer's own coordinates to RAS mm, along x, y and z only, by the names of its axes (`m`: as another transform of it puts them); undefined unless it has the three with a unit. */
export function toRasMm(t: LayerTransform, m: ArrayLike<number> = t.matrix): { matrix: Mat4; axes: [number, number, number]; unitMm: number } | undefined {
  const named = (names: string[]) => ["x", "y", "z"].map((n) => names.indexOf(n));
  const out = named(t.output.names);
  if (out.includes(-1)) return undefined;
  const own = named(t.input.names);
  const axes = (own.includes(-1) ? [0, 1, 2] : own) as [number, number, number];
  if ([...out.map((o) => t.output.units[o]), ...axes.map((a) => t.input.units[a])].some((u) => u !== "m")) return undefined;
  const matrix = new Float64Array(16);
  matrix[15] = 1;
  out.forEach((o, r) => {
    // (The linear part is a ratio of lengths, the shift in steps of the output axis.)
    axes.forEach((a, c) => (matrix[4 * r + c] = m[(t.rank + 1) * a + o] * t.input.scales[a] * 1000));
    matrix[4 * r + 3] = m[(t.rank + 1) * t.rank + o] * t.output.scales[o] * 1000;
  });
  return { matrix, axes, unitMm: t.input.scales[axes[0]] * 1000 };
}

/** The transform a layer's source has now, as its specification writes it. */
export function transformJson(t: LayerTransform): Json {
  const n = t.rank + 1;
  return {
    matrix: Array.from({ length: t.rank }, (_, r) => Array.from({ length: n }, (_, c) => t.matrix[n * c + r])),
    outputDimensions: Object.fromEntries(t.output.names.map((name, i) => [name, [t.output.scales[i], t.output.units[i]]])),
  };
}

/**
 * The places in a layer's file, in the file's unit, to RAS mm where the layer
 * shows them.  A store made from a file may count from a corner of its own,
 * which its default transform takes back to the file's places.
 */
export function fileToRas(t: LayerTransform): Mat4 | undefined {
  const [now, own] = [toRasMm(t), toRasMm(t, t.defaultMatrix)];
  if (now === undefined || own === undefined) return undefined;
  const unit = Float64Array.from([own.unitMm, 0, 0, 0, 0, own.unitMm, 0, 0, 0, 0, own.unitMm, 0, 0, 0, 0, 1]);
  return multiply4(multiply4(now.matrix, invert4(own.matrix)), unit);
}

/** A layer's specification with its sources bent as they are viewed, each from where it is now. */
export function bentSpec(spec: Json, t: LayerTransform, { url, inverse }: Pick<Transformation, "url" | "inverse">): Json {
  const transformSource = inverse ? { url, inverse: true } : url;
  const own = (Array.isArray(spec.source) ? spec.source : [spec.source]).map((s: string | Json) => (typeof s === "string" ? { url: s } : s));
  const sources = own.map((s: Json, i: number) => (String(s.url).startsWith("local://") ? s : { ...s, ...(i === 0 ? { transform: transformJson(t) } : {}), transformSource, prependTransform: true }));
  return { ...structuredClone(spec), source: sources.length === 1 ? sources[0] : sources };
}

const CORNERS = [0, 1, 2, 3, 4, 5, 6, 7];

/** Drawn shapes with their points moved: a box becomes the box round where its corners went, an ellipsoid keeps its size. */
export async function movedShapes(shapes: Json[], t: LayerTransform, move: (points: Float64Array) => Promise<ArrayLike<number>>): Promise<Json[]> {
  const place = toRasMm(t);
  if (place === undefined) throw new Error("it has no x, y and z with a unit of length");
  const { axes } = place;
  // Each shape's points, one after another: its own fields, or for a box its corners.
  const points: number[][] = [];
  const corners = (a: Json) => CORNERS.map((c) => a.pointA.map((v: number, k: number) => (axes.includes(k) && (c >> axes.indexOf(k)) & 1 ? a.pointB[k] : v)));
  const isBox = (a: Json) => a.type === "axis_aligned_bounding_box";
  const fields = ["point", "pointA", "pointB", "center"];
  const take = (a: Json): number[][] => (isBox(a) ? corners(a) : [...fields.filter((f) => Array.isArray(a[f])).map((f) => a[f]), ...(Array.isArray(a.points) ? a.points : [])]);
  for (const a of shapes) points.push(...take(a));
  const flat = new Float64Array(3 * points.length);
  // `matrix` counts in the axes' own units: a coordinate is that many steps of its scale.
  points.forEach((p, i) => flat.set(apply4(place.matrix, axes.map((k) => p[k])), 3 * i));
  const back = invert4(place.matrix);
  const got = await move(flat);
  let next = 0;
  const following = (p: number[]): number[] => {
    const q = apply4(back, [got[3 * next], got[3 * next + 1], got[3 * next + 2]]);
    ++next;
    const out = [...p];
    axes.forEach((k, c) => (out[k] = q[c]));
    return out;
  };
  return shapes.map((a) => {
    const out: Json = { ...a };
    if (isBox(a)) {
      const went = corners(a).map(following);
      out.pointA = a.pointA.map((_: number, k: number) => Math.min(...went.map((p) => p[k])));
      out.pointB = a.pointA.map((_: number, k: number) => (axes.includes(k) ? Math.max(...went.map((p) => p[k])) : a.pointB[k]));
      return out;
    }
    for (const f of fields) if (Array.isArray(a[f])) out[f] = following(a[f]);
    if (Array.isArray(a.points)) out.points = a.points.map(following);
    return out;
  });
}

/** Bends one layer; the new layer's name, and what the copy could not take along. */
export async function bendLayer(ctx: PlatformContext, ask: Ask, name: string, how: Transformation, options: { quiet?: boolean; progress?: (what: string, done: number, total: number) => void } = {}): Promise<{ name: string; note?: string }> {
  const layer = ctx.viewer.layers().find((l) => l.name === name);
  const spec = ctx.viewer.layerSpec(name) as Json | undefined;
  const t = ctx.viewer.layerTransform(name);
  const way = layer && wayOf(layer.type, spec);
  if (layer === undefined || spec === undefined || way === undefined) throw new Error("it is not a layer that can be bent");
  if (t === undefined) throw new Error("it is still loading");
  const place = toRasMm(t);
  if (place === undefined) throw new Error("it has no x, y and z with a unit of length: give it one under the layer's data source");
  const taken = new Set(ctx.viewer.layers().map((l) => l.name));
  let bent = `${name} (warped)`;
  for (let n = 2; taken.has(bent); ++n) bent = `${name} (warped ${n})`;
  const add = (made: Json): string => {
    if (layer.dataset !== undefined) return ctx.workspace.addLayer(layer.dataset, { ...made, name: bent }, { quiet: options.quiet });
    ctx.viewer.patchState((ng) => ((ng.layers = [...((ng.layers as Json[] | undefined) ?? []), { ...made, name: bent }]), undefined), { quiet: options.quiet });
    return bent;
  };
  if (way === "viewed") return { name: add(bentSpec(spec, t, how)) };
  if (how.warp === undefined) throw new Error("tracts, surfaces, points and drawn shapes are moved by a warp file, not by an address");
  // The image that moves has gone to the one that stays, and its shapes with it.
  const move = how.inverse ? "toMoving" : "toFixed";
  if (way === "drawn") {
    const shapes = await movedShapes((spec.annotations as Json[] | undefined) ?? [], t, async (points) => (await ask<{ points: Float64Array }>({ type: "points", warp: how.warp, way: move, points })).points);
    return { name: add({ ...structuredClone(spec), annotations: shapes }) };
  }
  const source = layerSourceUrl(spec)!;
  const own = await ctx.workspace.local.sourceFiles(source);
  let made: File;
  let note: string | undefined;
  if (own !== undefined) made = bentFile(own.file, own.related, how.warp, { place: fileToRas(t)!, unitMm: place.unitMm, way: move });
  else {
    const store = storeUrlOfSource(source);
    if (store === undefined) throw new Error("its data cannot be read again");
    const { bytes, extension, lost } = await ask<CopiedStore>({ type: "store", store, unitMm: place.unitMm }, options.progress);
    if (lost.length > 0) note = `without its values (${lost.join(", ")})`;
    // The copy has the store's own coordinates, in mm.
    made = bentFile(new File([bytes as BlobPart], `store${extension}`), {}, how.warp, { place: place.matrix.map((v, i) => (i % 4 < 3 ? v / place.unitMm : v)), unitMm: 1, way: move });
  }
  const [found] = await ctx.workspace.local.open(made, { derived: true });
  if (found === undefined) throw new Error("the moved copy could not be opened");
  return { name: add({ ...structuredClone(spec), source: found.source }), note };
}
