/**
 * The path tracer in the page, on this computer's GPU through WebGPU: for
 * a computer with a GPU of its own and no render service.  It reads one
 * level of the image (8-bit, through the volume view's reader), holds it
 * as a 3-D texture and renders the same views, with the same presets and
 * parameters, as the service's CUDA kernels (./pathtrace.wgsl), with the
 * surfaces of the scene's geometry layers (./geometry.wgsl) where it has
 * them.
 */
import presetsJson from "../../../runner/ngplatform_render/presets/brain.json";
import organPresetsJson from "../../../runner/ngplatform_render/presets/hipct-organs.json";
import generalPresetsJson from "../../../runner/ngplatform_render/presets/general.json";
import cinematicPresetsJson from "../../../runner/ngplatform_render/presets/cinematic.json";
import params from "../../../runner/ngplatform_render/params.json";
import { N5, n5Url, PRECOMPUTED, precomputedUrl, storeHttpUrl } from "../../volume-view/sources.js";
import { VolumeClient } from "../../volume-view/volume_client.js";
import type { ViewSpec } from "../client.js";
import shaderSource from "./pathtrace.wgsl?raw";
import geometrySource from "./geometry.wgsl?raw";
import type { LiveGeometryLook } from "../geometry/live_geometry.js";
import type { Surfaces } from "../geometry/surfaces.js";
import { G, geometryBuffer, geometryParams, objectsByteOffset } from "./local_geometry.js";
import { APRON, BRICK_SIDE, MAX_LEVELS, REGION, regionGrid, SLOT } from "../adaptive.js";
import { multiscale, POOL_X, POOL_Y, slotAt } from "../adaptive_bricks.js";
import type { MapInput } from "../surface_map.js";

// WebGPU's types are not in this TypeScript's DOM library (and @webgpu/types is not installed): loose ones here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type GPU = any;
type GPUAdapter = any;
type GPUDevice = any;
type GPUComputePipeline = any;
type GPUBindGroupLayout = any;
type GPUBindGroup = any;
type GPUTexture = any;
type GPUSampler = any;
type GPUBuffer = any;
const webgpu = globalThis as any;
const GPUBufferUsage = new Proxy({}, { get: (_t, k) => webgpu.GPUBufferUsage[k] }) as Record<string, number>;
const GPUTextureUsage = new Proxy({}, { get: (_t, k) => webgpu.GPUTextureUsage[k] }) as Record<string, number>;
const GPUShaderStage = new Proxy({}, { get: (_t, k) => webgpu.GPUShaderStage[k] }) as Record<string, number>;
const GPUMapMode = new Proxy({}, { get: (_t, k) => webgpu.GPUMapMode[k] }) as Record<string, number>;

export const TF_SIZE = 1024;
/** Multiscale's table starts this many entries into its buffer (after the levels' scales and offsets). */
const MS_HEAD = 16;
/** Multiscale: how often the picture starts again with the bricks come since (once it has MS_FOLD_SAMPLES), as live.ts. */
const MS_FOLD_MS = 15000;
const MS_FOLD_SAMPLES = 64;
/** Samples of the preview while Complete mode's bricks come. */
const COMPLETE_PREVIEW = 8;
const BRICK = 4;

export const OFFSETS: Record<string, number> = {};
export const NPARAMS = (() => {
  let o = 0;
  for (const f of params.fields) {
    OFFSETS[f.name] = o;
    o += f.size;
  }
  return o;
})();

export interface PresetStop {
  value: number;
  color: number[];
  opacity: number;
  /** The colour a strong boundary at this value takes (`edge_mix`), when not `color`. */
  edge?: number[] | null;
}
export interface LocalPreset {
  name: string;
  domain: string;
  stops: PresetStop[];
  density: number;
  shade_mix?: number;
  gradient_scale?: number;
  roughness?: number;
  specular?: number;
  surface_inset?: number;
  phase_g?: number;
  albedo?: number;
  exposure?: number;
  /** The tone curve: "aces" (each channel) or "filmic" (hue and saturation kept); as the render service's. */
  tone?: string;
  /** A second colour axis, by the gradient: boundaries go towards the stops' edge colours (presets.Preset.edge_mix). */
  edge_mix?: number;
  /** The gradient (windows a voxel) at which a boundary is 63% of the way to its edge colour. */
  edge_scale?: number;
  light_scale?: number;
  environment?: { top?: number[]; horizon?: number[]; bottom?: number[]; scale?: number };
  modality?: string;
}

/** Every preset the host has: the brain set and the HiP-CT organs (window presets, matched to each scan's histogram). */
export const PRESETS: LocalPreset[] = [...(presetsJson as LocalPreset[]), ...(organPresetsJson as unknown as LocalPreset[]), ...(generalPresetsJson as LocalPreset[]), ...(cinematicPresetsJson as unknown as LocalPreset[])];
const ENV = { top: [0.85, 0.9, 1.0], horizon: [0.55, 0.55, 0.6], bottom: [0.12, 0.11, 0.1], scale: 0.6 };

/** Data values (0..255 here) at percentiles of the tissue: the values above the background's low peak. */
export function tissuePercentiles(data: Uint8Array): Map<number, number> {
  const h = new Float64Array(256);
  for (let i = 0; i < data.length; ++i) h[data[i]]++;
  let peak = 0;
  for (let i = 1; i < 25; ++i) if (h[i] > h[peak]) peak = i;
  let bg = peak;
  while (bg + 1 < 256 && h[bg + 1] <= h[bg]) bg++;
  const t = Float64Array.from(h);
  for (let i = 0; i <= bg; ++i) t[i] = 0;
  let total = t.reduce((a, b) => a + b, 0);
  const use = total > 0 ? t : h;
  if (total === 0) total = h.reduce((a, b) => a + b, 0);
  const out = new Map<number, number>();
  const ps = [0.5, 1, 2, 5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 98, 99, 99.5, 99.9];
  let acc = 0;
  let k = 0;
  for (let i = 0; i < 256 && k < ps.length; ++i) {
    acc += use[i];
    while (k < ps.length && acc / total >= ps[k] / 100) out.set(ps[k++], i);
  }
  while (k < ps.length) out.set(ps[k++], 255);
  out.set(0, bg + 1);
  return out;
}

/**
 * What guessWindow reads, every 2nd voxel: the commonest value bar 0 in a ring about the scan's axis just
 * inside its sides (r 0.75..0.9), `m`, and its band's half-width `w` (to a fifth of its peak); the counts
 * within r 0.9 (bar 0); and the ring's counts (0 too).
 */
function ringMedium(data: Uint8Array, nx: number, ny: number, nz: number): { m: number; w: number; inside: Float64Array; ring: Float64Array } | undefined {
  if (Math.min(nx, ny, nz) < 8) return undefined;
  const ring = new Float64Array(256);
  const inside = new Float64Array(256);
  for (let y = 0; y < ny; y += 2) {
    for (let x = 0; x < nx; x += 2) {
      const r = Math.hypot((y - (ny - 1) / 2) / (ny / 2), (x - (nx - 1) / 2) / (nx / 2));
      if (r >= 0.9) continue;
      const inRing = r > 0.75;
      for (let z = 0; z < nz; z += 2) {
        const v = data[(z * ny + y) * nx + x];
        inside[v]++;
        if (inRing) ring[v]++;
      }
    }
  }
  inside[0] = 0;
  const hs = ring.map((_, i) => {
    let a = 0;
    for (let k = i - 2; k <= i + 2; ++k) if (k >= 1 && k < 256) a += ring[k];
    return a / 5;
  });
  let m = 0;
  for (let i = 1; i < 256; ++i) if (hs[i] > hs[m]) m = i;
  if (hs[m] === 0) return undefined;
  let j0 = m;
  while (j0 > 0 && hs[j0] > 0.2 * hs[m]) j0--;
  let j1 = m;
  while (j1 < 255 && hs[j1] > 0.2 * hs[m]) j1++;
  return { m, w: Math.max(m - j0, j1 - m, 1), inside, ring };
}

/**
 * Whether the specimen lies in a mounting medium, and which side of it the tissue is on
 * (volumes.medium_side): the medium's band (to at least 2 values each side, as the host's on 8-bit
 * data) holds 0.3 of the ring or more, every voxel counted, and its value is 5 half-widths or more
 * above 0 (a material, not a background of air).
 */
export function mediumSide(data: Uint8Array, size: readonly number[], range: readonly [number, number], window: readonly [number, number] | undefined): "above" | "below" | undefined {
  const rm = ringMedium(data, size[0], size[1], size[2]);
  if (rm === undefined || window === undefined) return undefined;
  const w = Math.max(rm.w, 2);
  let band = 0, total = 0;
  for (let i = 0; i < 256; ++i) {
    total += rm.ring[i];
    if (i >= Math.max(1, rm.m - w) && i <= rm.m + w) band += rm.ring[i];
  }
  if (band < 0.3 * total || rm.m < 5 * w) return undefined;
  return windowSide(data, size, range, window);
}

/**
 * A window (0..255 here) over the tissue of a specimen in a mounting medium, as the host guesses
 * it (volumes.guess_window): the medium is the commonest value in a ring about the scan's axis,
 * and the window runs from just past it, on the side holding more of what lies inside the ring,
 * to as far again as the tissue's commonest value (which is then at its middle).
 */
export function guessWindow(data: Uint8Array, nx: number, ny: number, nz: number): [number, number] | undefined {
  const rm = ringMedium(data, nx, ny, nz);
  if (rm === undefined) return undefined;
  const { m, w, inside } = rm;
  let above = 0;
  let below = 0;
  for (let i = m + w; i < 256; ++i) above += inside[i];
  for (let i = 0; i < m - w; ++i) below += inside[i];
  // Bins from the window's edge to the tissue's commonest value: the largest peak clear of the edge (the
  // medium's tail falls away from it), smoothed over a 40th of the values' range, or else the 99th percentile.
  const middle = (x: Float64Array): number => {
    let last = -1;
    for (let i = 0; i < x.length; ++i) if (x[i] > 0) last = i;
    if (last < 0) return 1;
    const k = Math.max(5, Math.floor((last + 1) / 40)) | 1;
    const hs = new Float64Array(x.length);
    for (let i = 0; i < x.length; ++i) {
      let a = 0;
      for (let j = i - (k >> 1); j <= i + (k >> 1); ++j) if (j >= 0 && j < x.length) a += x[j];
      hs[i] = a / k;
    }
    const top = Math.max(...hs);
    let best = -1;
    let low = Infinity;
    for (let j = 0; j < k - (k >> 1) - 1; ++j) low = Math.min(low, hs[j]);
    for (let i = k; i < hs.length - 1; ++i) {
      low = Math.min(low, hs[i - (k >> 1) - 1]);
      if (hs[i] >= hs[i - 1] && hs[i] > hs[i + 1] && hs[i] > 1.3 * low && hs[i] > 0.05 * top && (best < 0 || hs[i] > hs[best])) best = i;
    }
    if (best < 0) {
      const total = x.reduce((a, b) => a + b, 0);
      let acc = 0;
      best = x.length - 1;
      for (let i = 0; i < x.length; ++i) if ((acc += x[i]) / total >= 0.99) { best = i; break; }
      best = Math.floor(best / 2);
    }
    return Math.max(best, 1);
  };
  if (above >= below && above > 0) return [m + w, m + w + 2 * middle(inside.slice(m + w))];
  if (below > 0) {
    const edge = Math.max(0, m - w);
    return [edge - 2 * middle(inside.slice(0, edge).reverse()), edge];
  }
  return undefined;
}

function interp(x: number, xs: number[], ys: number[]): number {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; ++i) if (x <= xs[i]) return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1] || 1);
  return ys[ys.length - 1];
}

/** The preset's transfer function at TF_SIZE texture values (0..1 = data 0..255). */
export function transferTable(p: LocalPreset, pct: Map<number, number>, window?: [number, number]): Float32Array {
  const keys = [...pct.keys()].sort((a, b) => a - b);
  const w = window ?? [0, 255];
  const toTex = (v: number) =>
    (p.domain === "percentile" ? interp(v, keys, keys.map((k) => pct.get(k)!)) : p.domain === "window" ? w[0] + v * (w[1] - w[0]) : v) / 255;
  const stops = p.stops.map((s) => ({ x: toTex(s.value), c: s.color, a: s.opacity })).sort((a, b) => a.x - b.x);
  const xs = stops.map((s) => s.x);
  const out = new Float32Array(TF_SIZE * 4);
  for (let i = 0; i < TF_SIZE; ++i) {
    const t = i / (TF_SIZE - 1);
    for (let c = 0; c < 3; ++c) out[4 * i + c] = interp(t, xs, stops.map((s) => s.c[c]));
    out[4 * i + 3] = interp(t, xs, stops.map((s) => s.a));
  }
  return out;
}

/**
 * A preset with the view's overrides: a "window" one may carry its window (data values) and the tissue's
 * histogram on the scan it was made on (its values at percentiles 1..99, as stop values); a "data" one's
 * stops are at data values.
 */
export type LevelPreset = LocalPreset & { window?: [number, number] | null; histogram?: number[] | null; classes?: number; split?: number | number[] | null };

/**
 * Where a tissue's values split into classes (presets.class_splits; 2: grey and white matter, 3: CSF too):
 * Otsu's thresholds on its values at percentiles 1..99, each of the same weight, over the 5th to the 95th,
 * each as the percentile between its two classes' nearest quantiles. The same sums as the host's, in the
 * same order, so the two agree.
 */
export function classSplits(q: readonly number[], classes = 2): number[] {
  const t = q.slice(4, 95);
  const n = t.length;
  const c = [0];
  for (const x of t) c.push(c[c.length - 1] + x);
  const part = (a: number, b: number) => ((c[b] - c[a]) * (c[b] - c[a])) / (b - a);
  let best = -1, out = [3];
  if (classes === 2) {
    for (let i = 3; i < n - 2; ++i) {
      const s = part(0, i) + part(i, n);
      if (s > best) [best, out] = [s, [i]];
    }
  } else {
    for (let i = 3; i < n - 5; ++i)
      for (let j = i + 3; j < n - 2; ++j) {
        const s = part(0, i) + part(i, j) + part(j, n);
        if (s > best) [best, out] = [s, [i, j]];
      }
  }
  return out.map((k) => k + 4.5);
}

/** A percentile on the preset's scan as the same place in its class here (presets.class_rank). */
export function classRank(r: number, design: readonly number[], scan: readonly number[], lo: number, hi: number): number {
  return interp(r, [lo, ...design, hi], [lo, ...scan, hi]);
}

const RANKS = Array.from({ length: 99 }, (_, i) => i + 1);

/**
 * The preset's colours and opacities at TF_SIZE values of the level (0..1
 * for 0..255): stops at data values (a preset as the host resolves it, or
 * as tuned) through the reader's window; a "window" preset through its
 * window at data values, else the window guessed here; percentiles of the
 * tissue here.
 */
export function levelTable(preset: LevelPreset, level: Pick<Level8, "range" | "pct" | "window" | "quantiles" | "medium">): Float32Array {
  const [lo, hi] = level.range;
  const to8 = (v: number) => ((v - lo) / (hi - lo || 1)) * 255;
  const placed = preset.domain === "data" ? preset : levelResolved(preset, level);
  return transferTable({ ...placed, stops: placed.stops.map((s) => ({ ...s, value: to8(s.value) })) }, level.pct);
}

/** The stops' edge colours (their own where they give none) at TF_SIZE values of the level, as `levelTable` places them. */
export function levelEdgeTable(preset: LevelPreset, level: Pick<Level8, "range" | "pct" | "window" | "quantiles" | "medium">): Float32Array {
  return levelTable({ ...preset, stops: preset.stops.map((s) => ({ ...s, color: s.edge ?? s.color, opacity: 1 })) }, level);
}

/** Texture units (0..1 of the level's range) a window spans: `edge_scale` is in windows a voxel (presets.edge_unit). */
export function edgeUnit(preset: LevelPreset, level: Pick<Level8, "range" | "window">): number {
  const [lo, hi] = level.range;
  if (preset.window) return Math.max((preset.window[1] - preset.window[0]) / (hi - lo || 1), 1e-9);
  if (level.window) return Math.max((level.window[1] - level.window[0]) / 255, 1e-9);
  return 1;
}

/**
 * The preset with its stops at the image's data values ("data" domain), as
 * the host's `presets.resolved` places them, from the level held here: what
 * the colourmap editor shows and moves.
 */
export function levelResolved(preset: LevelPreset, level: Pick<Level8, "range" | "pct" | "window" | "quantiles" | "medium">): LevelPreset {
  const [lo, hi] = level.range;
  const from8 = (v: number) => lo + (v / 255) * (hi - lo);
  const keys = [...level.pct.keys()].sort((a, b) => a - b);
  const guess = level.window ?? [0, 255];
  const [w0, w1] = preset.window ?? [from8(guess[0]), from8(guess[1])];
  // Histogram matching (presets._to_texture): the stop's quantile on the preset's scan, then this scan's
  // value there; past either end, the window's scale. Not when the window was set by hand.
  const ref = preset.histogram, mine = level.quantiles;
  const matched = !preset.window && ref && mine && ref.length === mine.length && ref.length > 1 ? { ref, mine } : undefined;
  // Two classes (grey and white matter): each matched to its own, the step between them at each scan's split.
  const pv = keys.map((k) => level.pct.get(k)!);
  const n = preset.classes ?? 1;
  const design = preset.split == null ? undefined : Array.isArray(preset.split) ? preset.split : [preset.split];
  const pctSplit = n > 1 && preset.domain === "percentile" && design ? [design, classSplits(RANKS.map((r) => interp(r, keys, pv)), n)] : undefined;
  const histSplit = n > 1 && matched !== undefined && matched.ref.length === 99 ? [design ?? classSplits(matched.ref, n), classSplits(matched.mine, n)] : undefined;
  // A specimen in a mounting medium (presets._tissue_percentile): percentiles of the tissue alone, its values at
  // 1..99 (the medium left out), past them at their ends' slopes; the medium's cut takes away what lies against it,
  // so a three-class preset's lowest two classes count as one.
  const tissue = preset.domain === "percentile" && level.medium && mine && mine.length === 99 ? mine : undefined;
  const tissueDesign = design && n > 1 ? (n === 3 ? design.slice(1) : design) : undefined;
  const tissueSplit = tissue && tissueDesign ? classSplits(tissue, tissueDesign.length + 1) : undefined;
  const ofTissue = (t: number[], p: number): number => {
    if (tissueDesign && tissueSplit) p = classRank(p, tissueDesign, tissueSplit, 0, 100);
    if (p <= 1) return t[0] - (1 - p) * (t[1] - t[0]);
    if (p >= 99) return t[98] + (p - 99) * (t[98] - t[97]);
    return interp(p, RANKS, t);
  };
  const at = (v: number): number => {
    if (tissue) return ofTissue(tissue, v);
    if (preset.domain === "percentile") return from8(interp(pctSplit ? classRank(v, pctSplit[0], pctSplit[1], 0, 100) : v, keys, pv));
    if (preset.domain !== "window") return v;
    if (matched === undefined) return w0 + v * (w1 - w0);
    const { ref: r, mine: m } = matched;
    if (v <= r[0]) return m[0] + (v - r[0]) * (w1 - w0);
    if (v >= r[r.length - 1]) return m[m.length - 1] + (v - r[r.length - 1]) * (w1 - w0);
    if (histSplit) return interp(classRank(interp(v, r, RANKS), histSplit[0], histSplit[1], 1, 99), RANKS, m);
    return interp(v, r, m);
  };
  const placed = preset.stops.map((s) => ({ ...s, value: at(s.value) }));
  const out = { ...preset, domain: "data", window: null, histogram: null, classes: 1, split: null, stops: placed };
  if (!tissue || placed.length === 0) return out;
  // Clear outside the tissue (presets._placed), as the organ presets are: from the medium's edge of the window to
  // 2.5 windows from it (the jar's wall), closed at each end by a stop of opacity 0 after one holding the map's
  // colour and opacity a tenth of a window (at the medium) or 0.3 (at the far end) inside.
  const sorted = [...placed].sort((a, b) => a.value - b.value);
  const xs = sorted.map((s) => s.value);
  const W = w1 - w0;
  const [[e0, i0], [e1, i1]] = level.medium === "above" ? [[w0, w0 + 0.1 * W], [w0 + 2.5 * W, w0 + 2.2 * W]] : [[w1 - 2.5 * W, w1 - 2.2 * W], [w1, w1 - 0.1 * W]];
  const stop = (x: number, opacity?: number) => {
    const near = sorted.reduce((a, b) => (Math.abs(b.value - x) < Math.abs(a.value - x) ? b : a));
    return { ...near, value: x, color: [0, 1, 2].map((c) => interp(x, xs, sorted.map((s) => s.color[c]))), opacity: opacity ?? interp(x, xs, sorted.map((s) => s.opacity)) };
  };
  return { ...out, stops: [stop(e0, 0), stop(i0), ...sorted.filter((s) => s.value > i0 && s.value < i1), stop(i1), stop(e1, 0)] };
}

/**
 * Which side of the mounting medium the tissue is (volumes.window_side): "above" when the window (data)
 * starts nearer the medium's value, the commonest value bar the lowest bin, every 4th voxel.
 */
export function windowSide(data: Uint8Array, size: readonly number[], range: readonly [number, number], window: readonly [number, number]): "above" | "below" {
  const [lo, hi] = range;
  const [nx, ny, nz] = size;
  const bins = new Float64Array(512);
  for (let z = 0; z < nz; z += 4) for (let y = 0; y < ny; y += 4) for (let x = 0, i = (z * ny + y) * nx; x < nx; x += 4, i += 4) {
    const v = lo + ((hi - lo) * data[i]) / 255;
    bins[Math.min(511, Math.max(0, Math.floor(((v - lo) / (hi - lo || 1)) * 512)))]++;
  }
  let k = 1;
  for (let b = 2; b < 512; ++b) if (bins[b] > bins[k]) k = b;
  const m = lo + ((k + 0.5) / 512) * (hi - lo);
  return Math.abs(m - window[0]) <= Math.abs(m - window[1]) ? "above" : "below";
}

/**
 * The tissue's values (data) at percentiles 1..99 (volumes.tissue_quantiles): every 2nd voxel within a
 * ring about the scan's axis, on the tissue's side of the window's edge at the medium, up to three
 * windows past it; undefined with fewer than 1000 such voxels. The level's values are 8-bit, so it counts
 * them in 256 bins and interpolates between ranks as numpy's percentile does.
 */
export function levelQuantiles(data: Uint8Array, size: readonly number[], range: readonly [number, number], window: readonly [number, number]): number[] | undefined {
  const [nx, ny, nz] = size;
  if (Math.min(nx, ny, nz) < 8) return undefined;
  const [lo, hi] = range;
  const [w0, w1] = window;
  const above = windowSide(data, size, range, window) === "above";
  const value = (b: number) => lo + ((hi - lo) * b) / 255;
  const keep = new Uint8Array(256);
  for (let b = 0; b < 256; ++b) {
    const u = (value(b) - w0) / (w1 - w0 || 1);
    keep[b] = (above ? u > 0.1 && u < 3 : u < 0.9 && u > -2) ? 1 : 0;
  }
  const X = Math.ceil(nx / 2), Y = Math.ceil(ny / 2);
  const counts = new Float64Array(256);
  for (let z = 0; z < nz; z += 2) {
    for (let y = 0; y < ny; y += 2) {
      const ry = (y / 2 - (Y - 1) / 2) / (Y / 2);
      for (let x = 0, i = (z * ny + y) * nx; x < nx; x += 2, i += 2) {
        const rx = (x / 2 - (X - 1) / 2) / (X / 2);
        if (Math.hypot(ry, rx) < 0.9 && keep[data[i]]) counts[data[i]]++;
      }
    }
  }
  const n = counts.reduce((a, b) => a + b, 0);
  if (n < 1000) return undefined;
  // The value at a rank (0-based) of the voxels kept, sorted.
  const cum = new Float64Array(256);
  let acc = 0;
  for (let b = 0; b < 256; ++b) cum[b] = acc += counts[b];
  const atRank = (k: number) => {
    let b = 0;
    while (b < 255 && cum[b] <= k) b++;
    return value(b);
  };
  return Array.from({ length: 99 }, (_, i) => {
    const pos = ((i + 1) / 100) * (n - 1);
    const f = Math.floor(pos);
    return atRank(f) + (atRank(Math.min(n - 1, f + 1)) - atRank(f)) * (pos - f);
  });
}

/**
 * The level's values in 256 bins, one per 8-bit value, every 2nd voxel, as the host's histogram for
 * the editor: `lo` and `hi` the bins' outer edges, half a step past the data values read as 0 and 255,
 * so each bin is centred on its value.
 */
export function levelHistogram(level: Pick<Level8, "data" | "size" | "range">): { lo: number; hi: number; counts: number[] } {
  const counts = new Array<number>(256).fill(0);
  const [nx, ny, nz] = level.size;
  for (let z = 0; z < nz; z += 2) for (let y = 0; y < ny; y += 2) for (let x = 0, i = (z * ny + y) * nx; x < nx; x += 2, i += 2) counts[level.data[i]]++;
  const half = (level.range[1] - level.range[0]) / 255 / 2;
  return { lo: level.range[0] - half, hi: level.range[1] + half, counts };
}

// ------------------------------------------------------------------ 4x4 (row-major) helpers
type M = number[];
export const mul = (a: M, b: M): M => {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; ++r) for (let c = 0; c < 4; ++c) for (let k = 0; k < 4; ++k) o[4 * r + c] += a[4 * r + k] * b[4 * k + c];
  return o;
};
export function invert(m: M): M {
  const a = m.slice();
  const inv = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let c = 0; c < 4; ++c) {
    let p = c;
    for (let r = c + 1; r < 4; ++r) if (Math.abs(a[4 * r + c]) > Math.abs(a[4 * p + c])) p = r;
    for (let k = 0; k < 4; ++k) {
      [a[4 * c + k], a[4 * p + k]] = [a[4 * p + k], a[4 * c + k]];
      [inv[4 * c + k], inv[4 * p + k]] = [inv[4 * p + k], inv[4 * c + k]];
    }
    const d = a[4 * c + c];
    for (let k = 0; k < 4; ++k) {
      a[4 * c + k] /= d;
      inv[4 * c + k] /= d;
    }
    for (let r = 0; r < 4; ++r) {
      if (r === c) continue;
      const f = a[4 * r + c];
      for (let k = 0; k < 4; ++k) {
        a[4 * r + k] -= f * a[4 * c + k];
        inv[4 * r + k] -= f * inv[4 * c + k];
      }
    }
  }
  return inv;
}
export const rowMajor = (cm: ArrayLike<number>): M => {
  const o = new Array(16);
  for (let r = 0; r < 4; ++r) for (let c = 0; c < 4; ++c) o[4 * r + c] = cm[4 * c + r];
  return o;
};

/** Camera right, up and back (world) from a row-major inverse view-projection. */
export function cameraAxes(inv: M): [number[], number[], number[]] {
  const un = (x: number, y: number, z: number) => {
    const p = [0, 1, 2, 3].map((r) => inv[4 * r] * x + inv[4 * r + 1] * y + inv[4 * r + 2] * z + inv[4 * r + 3]);
    return [p[0] / p[3], p[1] / p[3], p[2] / p[3]];
  };
  const sub = (a: number[], b: number[]) => a.map((v, i) => v - b[i]);
  const norm = (a: number[]) => {
    const l = Math.hypot(...a);
    return a.map((v) => v / l);
  };
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const c0 = un(0, 0, -1);
  const fwd = norm(sub(un(0, 0, 1), c0));
  let r = sub(un(1, 0, -1), c0);
  r = norm(r.map((v, i) => v - fwd[i] * dot(r, fwd)));
  const u = [r[1] * fwd[2] - r[2] * fwd[1], r[2] * fwd[0] - r[0] * fwd[2], r[0] * fwd[1] - r[1] * fwd[0]];
  return [r, u, fwd.map((v) => -v)];
}

/** One level of the image at 8 bits, as both renderers in this browser hold it. */
export interface Level8 {
  /** x fastest, then y, then z. */
  data: Uint8Array;
  size: [number, number, number];
  /** Voxel to physical (RAS, mm), row-major. */
  voxelToRas: number[];
  /** The data values 0 and 255 stand for (the reader's window). */
  range: [number, number];
  /** Values (0..255) at percentiles of the tissue, and the window guessed over it, for presets in those domains. */
  pct: Map<number, number>;
  window: [number, number] | undefined;
  /** The tissue's values (data) at percentiles 1..99, for matching a window preset's histogram (`levelQuantiles`). */
  quantiles?: number[];
  /** The specimen lies in a mounting medium, the tissue above or below it (`mediumSide`): percentile presets then take the tissue alone. */
  medium?: "above" | "below";
  /** The level's name in the store. */
  path: string;
  /** Every level of the image, finest first: its name, voxels (x, y, z) and voxel side (mm, the mean): for showing which is drawn. */
  levels?: { path: string; size: [number, number, number]; voxelMm: number; voxelToRas?: number[] }[];
}

/** What the image reader takes for an image's url (precomputed and N5 by their prefixes, a store over http). */
export function readerUrl(url: string): string {
  // A precomputed image (precomputed://…) is read as the volume view reads one: `precomputed:<http url>`.
  const pre = url.startsWith("precomputed://") ? precomputedUrl(url) : undefined;
  // An N5 pyramid (n5://…, as the Human Organ Atlas serves them): `n5:<http url>`.
  const n5 = pre === undefined ? n5Url(url) : undefined;
  const http = pre !== undefined ? PRECOMPUTED + pre : n5 !== undefined ? N5 + n5 : storeHttpUrl(url.replace(/^zarr[23]?:\/\//i, "").replace(/\/?$/, "/"));
  if (http === undefined) throw new Error(`${url}: this browser reads stores over http(s), gs:// and s3:// only (OME-Zarr, N5 and precomputed)`);
  return http;
}

/**
 * The finest level of the image within `budget` voxels and `maxDim` a side (else the coarsest), read at 8 bits.
 * `url` is the store as the host takes it (gs:// and s3:// kept): read here at its http(s) address. An image whose
 * chosen level is more than `most` voxels is refused rather than read.
 */
export async function readLevel(client: VolumeClient, url: string, budget: number, maxDim: number, progress?: (msg: string) => void, most = Infinity): Promise<Level8> {
  // All of the image's values read as 0..255, as the host holds them: the densest tissue not cut off.
  const { levels, window: range, masked } = await client.open([readerUrl(url)], undefined, { full: true });
  const fits = levels.filter((l) => l.size[0] * l.size[1] * l.size[2] <= budget && Math.max(...l.size) <= maxDim);
  const levelIndex = fits.length ? levels.indexOf(fits[0]) : levels.length - 1;
  const level = levels[levelIndex];
  if (level.size[0] * level.size[1] * level.size[2] > most) throw new Error(`its smallest level is ${level.size.join(" × ")}`);
  progress?.(`reading level ${level.path} (${level.size.join(" × ")})`);
  const { data, size } = await client.volume(levelIndex, (d, t) => progress?.(`reading level ${level.path}: ${d}/${t} chunks`));
  const span = range ?? [0, 255];
  // Shown through a mask, the contrast is still the whole image's: what a render finds its tissue and its background by.
  const whole = masked === undefined ? undefined : await contrastOf(masked.of, level.size, progress);
  const seen = whole?.data ?? data;
  const [sx, sy, sz] = whole?.size ?? size;
  const window = guessWindow(seen, sx, sy, sz);
  const from8 = (v: number) => span[0] + (v / 255) * (span[1] - span[0]);
  const quantiles = window && levelQuantiles(seen, [sx, sy, sz], span, [from8(window[0]), from8(window[1])]);
  const medium = quantiles ? mediumSide(seen, [sx, sy, sz], span, [from8(window[0]), from8(window[1])]) : undefined;
  const all = levels.map((l) => ({ path: l.path, size: [...l.size] as [number, number, number], voxelMm: l.voxelSize, voxelToRas: Array.from(l.voxelToRas) }));
  return { data, size, voxelToRas: Array.from(level.voxelToRas), range: span, pct: tissuePercentiles(seen), window, quantiles, medium, path: level.path, levels: all };
}

/** At most this many voxels of the image under a mask are read for its contrast. */
const CONTRAST_VOXELS = 16e6;

/** A level of the image under a mask, no finer than `size`, for its contrast; undefined when it cannot be read (the masked image's own then serves). */
async function contrastOf(store: string, size: readonly number[], progress?: (msg: string) => void): Promise<{ data: Uint8Array; size: [number, number, number] } | undefined> {
  const client = new VolumeClient();
  try {
    const { levels } = await client.open([store], undefined, { full: true });
    const most = Math.min(CONTRAST_VOXELS, size[0] * size[1] * size[2]);
    const at = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= most);
    progress?.("reading the whole image's contrast");
    return await client.volume(at < 0 ? levels.length - 1 : at);
  } catch {
    return undefined;
  } finally {
    client.dispose();
  }
}

export interface LocalFrame {
  bitmap: ImageBitmap;
  /** The camera of the view it is a picture of (inverse view-projection, column-major), and the tag the view was set with. */
  camera: number[];
  tag: string;
  depth?: { width: number; height: number; data: Float32Array; version: number };
  samples: number;
  width: number;
  height: number;
  msPerPass: number;
  version: number;
}

/** Whether this page can render with WebGPU. */
export async function webgpuAdapter(): Promise<GPUAdapter | undefined> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  if (gpu === undefined) return undefined;
  return (await gpu.requestAdapter({ powerPreference: "high-performance" })) ?? undefined;
}

/**
 * Each brick's least and greatest value (0..1), with a voxel of overlap
 * (a brick of `brick`³ voxels and the voxel around it), as pairs in brick
 * order.  It works through the volume a slab of z at a time and lets the
 * page answer between slabs (about 4 M voxels each); `stop` ends it early.
 */
export async function brickBounds(data: Uint8Array, size: readonly number[], brick: number, stop: () => boolean = () => false): Promise<Float32Array> {
  const [nx, ny, nz] = size;
  const g = [Math.ceil(nx / brick), Math.ceil(ny / brick), Math.ceil(nz / brick)];
  const n = g[0] * g[1] * g[2];
  const b = new Float32Array(n * 2);
  for (let i = 0; i < n; ++i) {
    b[2 * i] = 1;
    b[2 * i + 1] = 0;
  }
  const slab = Math.max(1, Math.floor(4e6 / Math.max(1, nx * ny)));
  for (let z0 = 0; z0 < nz; z0 += slab) {
    if (z0 > 0) await new Promise((r) => setTimeout(r, 0));
    if (stop()) return b;
    for (let z = z0; z < Math.min(nz, z0 + slab); ++z) {
      const bz0 = Math.floor(Math.max(0, z - 1) / brick), bz1 = Math.floor(Math.min(nz - 1, z + 1) / brick);
      for (let y = 0; y < ny; ++y) {
        const by0 = Math.floor(Math.max(0, y - 1) / brick), by1 = Math.floor(Math.min(ny - 1, y + 1) / brick);
        const base = (z * ny + y) * nx;
        for (let x = 0; x < nx; ++x) {
          const v = data[base + x] / 255;
          const bx0 = Math.floor(Math.max(0, x - 1) / brick), bx1 = Math.floor(Math.min(nx - 1, x + 1) / brick);
          for (let bz = bz0; bz <= bz1; ++bz)
            for (let by = by0; by <= by1; ++by)
              for (let bx = bx0; bx <= bx1; ++bx) {
                const i = (bz * g[1] + by) * g[0] + bx;
                if (v < b[2 * i]) b[2 * i] = v;
                if (v > b[2 * i + 1]) b[2 * i + 1] = v;
              }
        }
      }
    }
  }
  return b;
}

/** The pool's texture: sampled, written brick by brick, and copied from into a larger one as it grows. */
function poolUsage(): number {
  return GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
}

/** A pool of one voxel, bound until bricks come. */
function placeholderPool(device: GPUDevice): GPUTexture {
  return device.createTexture({ size: [1, 1, 1], dimension: "3d", format: "r8unorm", usage: poolUsage() });
}

export class LocalRenderer {
  onFrame: ((f: LocalFrame) => void) | undefined;
  status = "";
  private device: GPUDevice | undefined;
  private pipelines: Record<string, GPUComputePipeline> = {};
  private layout: GPUBindGroupLayout | undefined;
  private tex: GPUTexture | undefined;
  private sampler: GPUSampler | undefined;
  private bounds: GPUBuffer | undefined;
  private maj: GPUBuffer | undefined;
  private nbricks = 0;
  private grid: [number, number, number] = [1, 1, 1];
  private size: [number, number, number] = [1, 1, 1];
  private voxelToRas: M = [];
  private pct = new Map<number, number>();
  /** The guessed window for "window" presets (0..255); the browser keeps its own, not the page's data values. */
  private window: [number, number] | undefined;
  private params: GPUBuffer | undefined;
  private tf: GPUBuffer | undefined;
  private accum: GPUBuffer | undefined;
  private out: GPUBuffer | undefined;
  private uni: GPUBuffer | undefined;
  /** The surfaces (geometry.wgsl's gdata and G), and what they were made from. */
  private gdata: GPUBuffer | undefined;
  private surfaces: { s: Surfaces | undefined; look: LiveGeometryLook | undefined; key: string; uploaded: Surfaces | undefined } = { s: undefined, look: undefined, key: "", uploaded: undefined };
  private W = 0;
  private H = 0;
  private bind: GPUBindGroup | undefined;
  private view: ViewSpec | undefined;
  private tag = "";
  private appliedView: { camera: number[]; tag: string } = { camera: [], tag: "" };
  private version = 0;
  private applied = -1;
  private samples = 0;
  private frameNo = 0;
  private maxSamples = 256;
  private running = false;
  private disposed = false;
  /** The image is on the GPU and views can be rendered. */
  ready = false;
  private client: VolumeClient | undefined;
  adapterName = "";
  /** The level on the GPU, once loaded. */
  level: Level8 | undefined;
  /** Each region of the image drawn at the level its size on screen calls for (adaptive_bricks.ts): the Multiscale switch. */
  multiscale = false;
  private url = "";
  /** Base bounds (each brick's), as read; the pool, the table's buffer, and what of them is on the GPU. */
  private baseBounds: Float32Array | undefined;
  private pool: GPUTexture | undefined;
  /** The pool's layers (0: a placeholder). */
  private poolLayers = 0;
  /** A pool of a new size, being made: its layers, and the texture once the GPU has made it without an error. */
  private poolMaking: { layers: number; made?: GPUTexture } | undefined;
  private msBuf: GPUBuffer | undefined;
  private poolStamp = 0;
  private msTableVersion = -1;
  /** The bricks' epoch the table was taken in (every brick let go since: taken again at once). */
  private msEpoch = -1;
  private msShownAt = 0;
  private msUnlisten: (() => void) | undefined;

  async load(url: string, budget: number, progress?: (msg: string) => void): Promise<string> {
    const adapter = await webgpuAdapter();
    if (adapter === undefined) throw new Error("This browser has no WebGPU adapter.");
    const info = (adapter as GPUAdapter & { info?: { vendor?: string; architecture?: string; description?: string } }).info;
    this.adapterName = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(" ") || "WebGPU";
    const lim = adapter.limits;
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBufferBindingSize: Math.min(lim.maxStorageBufferBindingSize, 1 << 30), maxBufferSize: Math.min(lim.maxBufferSize, 1 << 30) },
    });
    this.device = device;
    // Errors WebGPU reports later (a pass that does not validate): in the status, not passed over.
    device.addEventListener?.("uncapturederror", (e: { error?: { message?: string } }) => {
      // The first: those after it follow from it.
      if (!this.status.startsWith("WebGPU")) this.status = `WebGPU: ${e.error?.message ?? "an error"}`;
    });
    this.client?.dispose();
    this.client = new VolumeClient();
    const level = await readLevel(this.client, url, budget, device.limits.maxTextureDimension3D, progress);
    const { data, size } = level;
    this.level = level;
    this.url = url;
    this.size = size;
    this.voxelToRas = level.voxelToRas;
    this.pct = level.pct;
    this.window = level.window;
    // The texture (rows padded to 256 bytes for the copy).
    const [nx, ny, nz] = size;
    this.tex = device.createTexture({ size: [nx, ny, nz], dimension: "3d", format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const row = Math.ceil(nx / 256) * 256;
    if (row === nx) device.queue.writeTexture({ texture: this.tex }, data, { bytesPerRow: nx, rowsPerImage: ny }, [nx, ny, nz]);
    else {
      const padded = new Uint8Array(row * ny * nz);
      for (let z = 0; z < nz; ++z) for (let y = 0; y < ny; ++y) padded.set(data.subarray((z * ny + y) * nx, (z * ny + y + 1) * nx), (z * ny + y) * row);
      device.queue.writeTexture({ texture: this.tex }, padded, { bytesPerRow: row, rowsPerImage: ny }, [nx, ny, nz]);
    }
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", addressModeW: "clamp-to-edge" });
    // Bricks' least and greatest values, with a voxel of overlap: in slabs, so the page goes on answering.
    const g: [number, number, number] = [Math.ceil(nx / BRICK), Math.ceil(ny / BRICK), Math.ceil(nz / BRICK)];
    this.grid = g;
    this.nbricks = g[0] * g[1] * g[2];
    progress?.("finding empty space");
    const b = await brickBounds(data, size, BRICK, () => this.disposed);
    if (this.disposed) throw new Error("closed");
    this.bounds = device.createBuffer({ size: b.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.bounds, 0, b);
    this.baseBounds = b;
    this.pool = placeholderPool(device);
    this.poolLayers = 0;
    multiscale.closePool(this);
    this.msBuf = device.createBuffer({ size: MS_HEAD * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.poolStamp = 0;
    this.msTableVersion = -1;
    this.maj = device.createBuffer({ size: this.nbricks * 4, usage: GPUBufferUsage.STORAGE });
    this.params = device.createBuffer({ size: NPARAMS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.tf = device.createBuffer({ size: TF_SIZE * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.uni = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.gdata = device.createBuffer({ size: G.SIZE * 4 + 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.surfaces.uploaded = undefined;
    this.compile(device);
    this.applied = -1;
    this.ready = true;
    return `level ${level.path} (${size.join(" × ")}) on ${this.adapterName}`;
  }

  private compile(device: GPUDevice): void {
    const consts =
      `const TF_SIZE: u32 = ${TF_SIZE}u;\nconst MS_HEAD: u32 = ${MS_HEAD}u;\nconst MS_REGION: u32 = ${REGION}u;\nconst MS_BRICK: u32 = ${BRICK_SIDE}u;\nconst MS_APRON: u32 = ${APRON}u;\nconst MS_SLOT: u32 = ${SLOT}u;\nconst MS_POOL_X: u32 = ${POOL_X}u;\nconst MS_POOL_Y: u32 = ${POOL_Y}u;\n` + Object.entries(OFFSETS).map(([k, v]) => `const P_${k}: u32 = ${v}u;`).join("\n") + "\n";
    const module = device.createShaderModule({ code: consts + geometrySource + shaderSource });
    const S = GPUShaderStage.COMPUTE;
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: S, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: S, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 2, visibility: S, sampler: { type: "filtering" } },
        { binding: 3, visibility: S, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: S, buffer: { type: "storage" } },
        { binding: 5, visibility: S, buffer: { type: "storage" } },
        { binding: 6, visibility: S, buffer: { type: "storage" } },
        { binding: 7, visibility: S, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: S, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: S, buffer: { type: "uniform" } },
        { binding: 10, visibility: S, buffer: { type: "read-only-storage" } },
        { binding: 11, visibility: S, texture: { sampleType: "float", viewDimension: "3d" } },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    for (const entryPoint of ["trace", "firsthit", "majorant", "tonemap"]) {
      this.pipelines[entryPoint] = device.createComputePipeline({ layout, compute: { module, entryPoint } });
    }
  }

  private resize(W: number, H: number, rebind = false): void {
    const device = this.device!;
    if (W === this.W && H === this.H && this.accum && !rebind) return;
    if (W !== this.W || H !== this.H || !this.accum) {
    this.accum?.destroy();
    this.out?.destroy();
    this.W = W;
    this.H = H;
    this.accum = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    // The picture, then the depth.
    this.out = device.createBuffer({ size: W * H * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    }
    this.bind = device.createBindGroup({
      layout: this.layout!,
      entries: [
        { binding: 0, resource: { buffer: this.params! } },
        { binding: 1, resource: this.tex!.createView({ dimension: "3d" }) },
        { binding: 2, resource: this.sampler! },
        { binding: 3, resource: { buffer: this.tf! } },
        { binding: 4, resource: { buffer: this.maj! } },
        { binding: 5, resource: { buffer: this.accum } },
        { binding: 6, resource: { buffer: this.out } },
        { binding: 7, resource: { buffer: this.msBuf! } },
        { binding: 8, resource: { buffer: this.bounds! } },
        { binding: 9, resource: { buffer: this.uni! } },
        { binding: 10, resource: { buffer: this.gdata! } },
        { binding: 11, resource: this.pool!.createView({ dimension: "3d" }) },
      ],
    });
  }

  /**
   * The surfaces traced with the image (none: the image alone), drawn as `look` says: the next views are rendered
   * with them. Rendering starts again only when what is drawn changes.
   */
  setSurfaces(s: Surfaces | undefined, look: LiveGeometryLook | undefined): void {
    const key = s === undefined || look === undefined ? "" : JSON.stringify([look.key, look.layers]);
    if (s === this.surfaces.s && key === this.surfaces.key) return;
    this.surfaces = { ...this.surfaces, s, look, key };
    this.version++;
    if (this.view !== undefined && !this.running) void this.loop();
  }

  /** The surfaces' buffers as the view needs them: the data once for each set of surfaces, the numbers each view. */
  private putSurfaces(v: ViewSpec, W: number, H: number): void {
    const device = this.device!;
    const { s, look } = this.surfaces;
    const live = s !== undefined && look !== undefined && s.n > 0 ? s : undefined;
    if (live !== undefined && (this.surfaces.uploaded !== live || this.colourKey !== look!.key)) {
      const data = geometryBuffer(live, look!.colours);
      if (this.surfaces.uploaded === live) {
        // The objects' colours alone: their region, at the end.
        const at = objectsByteOffset(live);
        device.queue.writeBuffer(this.gdata!, at, data, at / 4);
      } else {
        if (data.byteLength > this.gdata!.size) {
          this.gdata!.destroy();
          this.gdata = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
          this.resize(W, H, true);
        }
        device.queue.writeBuffer(this.gdata!, 0, data);
      }
      this.surfaces.uploaded = live;
      this.colourKey = look!.key;
    }
    const wfp = v.world_from_physical ? rowMajor(v.world_from_physical) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    // A ray leaving a surface starts 2e-5 of the scene away from it (as the WebGL tracer's).
    const lo = live ? live.lo : [0, 0, 0], hi = live ? live.hi : [0, 0, 0];
    const corner = (p: number[]) => [0, 1, 2].map((r) => wfp[4 * r] * p[0] + wfp[4 * r + 1] * p[1] + wfp[4 * r + 2] * p[2] + wfp[4 * r + 3]);
    const a = corner(lo), b = corner(hi);
    const eps = 2e-5 * Math.max(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), 1e-9);
    // The numbers, at the buffer's start.
    device.queue.writeBuffer(this.gdata!, 0, geometryParams(live, look, invert(wfp), eps));
  }

  private colourKey = "";

  /**
   * Multiscale (adaptive_bricks.ts): levels chosen for the view, the bricks come since put in the pool, and the table
   * and the majorants again when what is drawn finer changed. The picture starts again with it once nothing more is
   * coming, or every MS_FOLD_MS once it has MS_FOLD_SAMPLES (between, its samples mix the two).
   */
  /** Multiscale on or off: the picture starts again. */
  setMultiscale(on: boolean): void {
    if (on === this.multiscale) return;
    this.multiscale = on;
    // Off: its pool let go at once (bricks no other pool has are read again when wanted), its texture at the next pass.
    if (!on) {
      multiscale.closePool(this);
      this.poolStamp = 0;
    }
    this.version++;
    if (this.view !== undefined && !this.running && this.ready) void this.loop();
  }

  private msSync(v: ViewSpec, W: number, H: number): void {
    const device = this.device!;
    const level = this.level;
    if (!this.multiscale || level === undefined || !multiscale.attach(this.url, level)) {
      if (this.msTableVersion !== -1) {
        // Off: the base everywhere.
        this.msTableVersion = -1;
        multiscale.pin(this, undefined);
        device.queue.writeBuffer(this.msBuf!, 0, new Uint32Array(4));
        device.queue.writeBuffer(this.bounds!, 0, this.baseBounds!);
        this.version++;
      }
      // Its memory given back, a placeholder bound in its place.
      multiscale.closePool(this);
      this.poolStamp = 0;
      if (this.poolLayers > 0) {
        this.pool!.destroy();
        this.pool = placeholderPool(device);
        this.poolLayers = 0;
        this.resize(W, H, true);
      }
      return;
    }
    this.msUnlisten ??= multiscale.listenRedraw(() => {
      if (this.view !== undefined && !this.running && !this.disposed) void this.loop();
    });
    // Levels for this view.
    const inv = rowMajor(v.inv_view_projection);
    const vp = invert(inv);
    const cm = (m: M) => [0, 1, 2, 3].flatMap((c) => [0, 1, 2, 3].map((r) => m[4 * r + c]));
    const wfp = v.world_from_physical ? rowMajor(v.world_from_physical) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const wfv = mul(wfp, this.voxelToRas);
    const keepBox = v.boxes?.find((b) => b.keep);
    const crop = v.crop_fraction ?? (keepBox ? ([keepBox.lo, keepBox.hi] as [[number, number, number], [number, number, number]]) : undefined);
    const cropLo = crop ? crop[0].map((f, a) => f * this.size[a] - 0.5) : [-1e9, -1e9, -1e9];
    const cropHi = crop ? crop[1].map((f, a) => f * this.size[a] - 0.5) : [1e9, 1e9, 1e9];
    const key = JSON.stringify([crop, v.clips, wfv, v.preset, v.overrides]);
    const { preset } = this.pack(v, W, H);
    const tf = levelTable(preset, level);
    let clearCells: Uint8Array | undefined;
    const clear = (r: number) => {
      // Clear at the base: every brick (BRICK³) under the region's majorant 0.
      if (clearCells === undefined) {
        const some = new Int32Array(TF_SIZE + 1);
        for (let i = 0; i < TF_SIZE; ++i) some[i + 1] = some[i] + (tf[4 * i + 3] > 0 ? 1 : 0);
        const b = this.baseBounds!;
        clearCells = new Uint8Array(this.nbricks);
        for (let i = 0; i < this.nbricks; ++i) {
          const a = Math.floor(Math.min(1, Math.max(0, b[2 * i])) * (TF_SIZE - 1));
          const e = Math.min(TF_SIZE - 1, Math.ceil(Math.min(1, Math.max(0, b[2 * i + 1])) * (TF_SIZE - 1)));
          clearCells[i] = e < a || some[e + 1] - some[a] === 0 ? 1 : 0;
        }
      }
      const grid = regionGrid(this.size);
      const g = [r % grid[0], Math.floor(r / grid[0]) % grid[1], Math.floor(r / (grid[0] * grid[1]))];
      const per = REGION / BRICK;
      for (let z = g[2] * per; z < Math.min(this.grid[2], (g[2] + 1) * per); ++z)
        for (let y = g[1] * per; y < Math.min(this.grid[1], (g[1] + 1) * per); ++y)
          for (let x = g[0] * per; x < Math.min(this.grid[0], (g[0] + 1) * per); ++x) if (!clearCells[x + this.grid[0] * (y + this.grid[1] * z)]) return false;
      return true;
    };
    // The surface map is made from the base and the look as drawn (surface_map.ts).
    const clips = (v.clips ?? []).slice(0, 6);
    const input: MapInput = { data: level.data, size: this.size, table: tf, density: preset.density * (v.unit_mm ?? 1), worldFromVox: cm(wfv), cropLo, cropHi, clips: clips.flat(), nclip: clips.length };
    multiscale.plan(this.url, { invViewProjection: cm(inv), viewProjection: cm(vp), height: H, width: W, worldFromVox: cm(wfv), cropLo, cropHi, key }, Math.floor(0.9 * multiscale.poolSlots), clear, input);
    // (Once: it takes every slot written; bricks only another pool had are read again.)
    multiscale.openPool(this);
    // The layers in use: grown to those wanted, or made smaller when Max GPU usage is lowered under it. Made aside and
    // taken only once the GPU says it made them, what the pool held then copied in (on the GPU): until then the pool
    // and table drawn stay as they were, and bricks in the new layers wait. Out of memory, or past this device's
    // limits: no more than it has (`poolRefused`), or half as many when it has none.
    const making = this.poolMaking;
    if (making?.made !== undefined) {
      this.poolMaking = undefined;
      if (making.layers > multiscale.poolLayers) making.made.destroy();
      else {
        const keep = Math.min(this.poolLayers, making.layers);
        if (keep > 0) {
          const copy = device.createCommandEncoder();
          copy.copyTextureToTexture({ texture: this.pool! }, { texture: making.made }, [POOL_X * SLOT, POOL_Y * SLOT, keep * SLOT]);
          device.queue.submit([copy.finish()]);
        }
        this.pool!.destroy();
        this.pool = making.made;
        this.poolLayers = making.layers;
        this.resize(W, H, true);
      }
    }
    const wanted = multiscale.layersWanted;
    if (this.poolMaking === undefined && (wanted > this.poolLayers || this.poolLayers > multiscale.poolLayers)) {
      if (wanted === 0) {
        this.pool!.destroy();
        this.pool = placeholderPool(device);
        this.poolLayers = 0;
        this.resize(W, H, true);
      } else {
        const ask = { layers: wanted } as { layers: number; made?: GPUTexture };
        this.poolMaking = ask;
        device.pushErrorScope("validation");
        device.pushErrorScope("out-of-memory");
        const texture = device.createTexture({ size: [POOL_X * SLOT, POOL_Y * SLOT, wanted * SLOT], dimension: "3d", format: "r8unorm", usage: poolUsage() });
        void Promise.all([device.popErrorScope(), device.popErrorScope()]).then((errors: unknown[]) => {
          const refused = errors.some((e) => e);
          if (refused || this.disposed || this.poolMaking !== ask) {
            texture.destroy();
            if (this.poolMaking === ask) this.poolMaking = undefined;
            if (refused && !this.disposed) multiscale.poolRefused(this.poolLayers);
            return;
          }
          ask.made = texture;
        });
      }
    }
    // Bricks in layers it does not have yet: they wait for it.
    if (wanted > this.poolLayers) return;
    const { slots, stamp } = multiscale.written(this.poolStamp);
    for (const slot of slots) {
      const at = slotAt(slot);
      device.queue.writeTexture({ texture: this.pool!, origin: [at[0] * SLOT, at[1] * SLOT, at[2] * SLOT] }, multiscale.slotBytes(slot)!, { bytesPerRow: SLOT, rowsPerImage: SLOT }, [SLOT, SLOT, SLOT]);
    }
    this.poolStamp = stamp;
    // On the GPU now: their bytes let go there.
    multiscale.taken(this, stamp);
    // The table, and the majorants where regions are drawn finer (their bricks' values), taken when the picture starts
    // again: anyway (a new view), once nothing more is coming, or at the fold's time. Between, it draws with the table
    // it took (its slots pinned), so a picture's samples are all of one choice.
    const now = performance.now();
    // (Complete: each change taken while bricks come, the picture a short preview until all are here.)
    if (multiscale.version !== this.msTableVersion && (this.applied !== this.version || this.msTableVersion === -1 || this.msEpoch !== multiscale.epoch || !multiscale.busy() || multiscale.complete || (now - this.msShownAt > MS_FOLD_MS && this.samples >= MS_FOLD_SAMPLES))) {
      this.msTable(W, H);
      this.msShownAt = now;
      this.version++;
    }
  }

  private msTable(W: number, H: number): void {
    const device = this.device!;
    this.msTableVersion = multiscale.version;
    this.msEpoch = multiscale.epoch;
    const t = multiscale.table([this.url]);
    multiscale.pin(this, t.slots);
    const head = new Uint32Array(4 * MS_HEAD);
    head[0] = t.ms[0];
    head.set(Array.from(t.grid.subarray(0, 3), Math.round), 1);
    const f = new Float32Array(head.buffer);
    for (let j = 0; j < MAX_LEVELS; ++j) {
      f.set(t.scale.subarray(3 * j, 3 * j + 3), 4 * (1 + 2 * j));
      f.set(t.off.subarray(3 * j, 3 * j + 3), 4 * (2 + 2 * j));
    }
    const bytes = head.byteLength + t.data.byteLength;
    if (bytes > this.msBuf!.size) {
      this.msBuf!.destroy();
      this.msBuf = device.createBuffer({ size: Math.max(bytes, 2 * this.msBuf!.size), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.resize(W, H, true);
    }
    device.queue.writeBuffer(this.msBuf!, 0, head);
    device.queue.writeBuffer(this.msBuf!, head.byteLength, t.data);
    const bounds = this.baseBounds!.slice();
    for (const [i, [lo, hi]] of multiscale.cellBounds(this.url, BRICK, this.grid) ?? []) {
      bounds[2 * i] = Math.min(bounds[2 * i], lo);
      bounds[2 * i + 1] = Math.max(bounds[2 * i + 1], hi);
    }
    // (The majorants made again from them as the picture starts again.)
    device.queue.writeBuffer(this.bounds!, 0, bounds);
  }

  /** The view to render; `tag` comes back with its frames. */
  setView(view: ViewSpec, tag = ""): void {
    this.view = view;
    this.tag = tag;
    this.version++;
    this.maxSamples = view.max_samples ?? 256;
    if (!this.running) void this.loop();
  }

  /** The parameter block for a view, as the service's `Renderer._pack` makes it. */
  pack(v: ViewSpec, W: number, H: number): { P: Float32Array; preset: LocalPreset } {
    const O = OFFSETS;
    const P = new Float32Array(NPARAMS);
    const inv = rowMajor(v.inv_view_projection);
    const vp = invert(inv);
    const put = (name: string, vals: ArrayLike<number>) => P.set(Array.from(vals), O[name]);
    const cm = (m: M) => {
      const o = new Array(16);
      for (let r = 0; r < 4; ++r) for (let c = 0; c < 4; ++c) o[4 * c + r] = m[4 * r + c];
      return o;
    };
    put("INVVP", cm(inv));
    put("VP", cm(vp));
    const wfp = v.world_from_physical ? rowMajor(v.world_from_physical) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const wfv = mul(wfp, this.voxelToRas);
    const vfw = invert(wfv);
    put("VOX_FROM_WORLD", vfw.slice(0, 12));
    put("WORLD_NORMAL", [vfw[0], vfw[4], vfw[8], vfw[1], vfw[5], vfw[9], vfw[2], vfw[6], vfw[10]]);
    put("DIMS", this.size);
    P[O.BRICK] = BRICK;
    put("MGRID", this.grid);
    const name = typeof v.preset === "string" ? v.preset : String((v.preset as { name?: string }).name ?? "");
    const base = (typeof v.preset === "object" ? (v.preset as unknown as LocalPreset) : PRESETS.find((p) => p.name === name)) ?? PRESETS[0];
    const preset: LocalPreset = { ...base, ...(v.overrides ?? {}) } as LocalPreset;
    P[O.DENSITY] = preset.density * (v.unit_mm ?? 1);
    P[O.SHADE_MIX] = preset.shade_mix ?? 0.8;
    P[O.GRAD_SCALE] = preset.gradient_scale ?? 40;
    P[O.ROUGHNESS] = preset.roughness ?? 0.45;
    P[O.SPECULAR] = preset.specular ?? 0.15;
    P[O.PHASE_G] = preset.phase_g ?? 0;
    P[O.ALBEDO] = preset.albedo ?? 0.9;
    P[O.INSET] = preset.surface_inset ?? 0;
    const [right, up, back] = cameraAxes(inv);
    const ld = v.light?.direction ?? [0.4, 0.7, 0.6];
    let L = v.light?.camera_space === false ? ld : [0, 1, 2].map((i) => ld[0] * right[i] + ld[1] * up[i] + ld[2] * back[i]);
    const ln = Math.hypot(...L);
    L = L.map((x) => x / ln);
    put("LIGHT_DIR", L);
    const ls = preset.light_scale ?? 1;
    put("LIGHT_RGB", (v.light?.rgb ?? [3.2, 3.0, 2.8]).map((x) => x * ls));
    const env = { ...ENV, ...(preset.environment ?? {}) };
    put("ENV_TOP", env.top);
    put("ENV_HORIZON", env.horizon);
    put("ENV_BOTTOM", env.bottom);
    put("ENV_UP", up);
    P[O.ENV_SCALE] = env.scale ?? 1;
    put("BG", v.background ?? [0, 0, 0, 0]);
    P[O.EXPOSURE] = preset.exposure ?? 1;
    P[O.TONE] = preset.tone === "filmic" ? 1 : 0;
    P[O.EDGE_MIX] = preset.edge_mix ?? 0;
    P[O.EDGE_SCALE] = (preset.edge_scale ?? 8) / (this.level ? edgeUnit(preset as LevelPreset, this.level) : 1);
    P[O.MAX_BOUNCES] = v.max_bounces ?? 4;
    const clips = (v.clips ?? []).slice(0, 6);
    P[O.NCLIP] = clips.length;
    clips.forEach((c, i) => P.set(c, O.CLIPS + 4 * i));
    // This browser's renderer takes one box: the first crop that keeps (crops that cut out are the host's).
    const keepBox = v.boxes?.find((b) => b.keep);
    const crop = v.crop_fraction ?? (keepBox ? ([keepBox.lo, keepBox.hi] as [[number, number, number], [number, number, number]]) : undefined);
    put("CROP_LO", crop ? crop[0].map((f, a) => f * this.size[a] - 0.5) : [-1e9, -1e9, -1e9]);
    put("CROP_HI", crop ? crop[1].map((f, a) => f * this.size[a] - 0.5) : [1e9, 1e9, 1e9]);
    P[O.STEP] = 0.5;
    P[O.APERTURE] = v.aperture ?? 0;
    P[O.FOCUS] = v.focus ?? 0;
    P[O.OPAQUE_LIMIT] = 0.5;
    void W;
    void H;
    return { P, preset };
  }

  private async loop(): Promise<void> {
    this.running = true;
    const device = this.device!;
    let lastPublish = 0;
    let depthOut: LocalFrame["depth"];
    try {
      while (!this.disposed) {
        const v = this.view;
        if (v === undefined) break;
        const W = Math.max(8, Math.round(v.width * (v.scale ?? 1)));
        const H = Math.max(8, Math.round(v.height * (v.scale ?? 1)));
        this.msSync(v, W, H);
        // Complete: a preview of a few samples while the bricks chosen come (drawn again as each does), then to the end.
        const max = this.multiscale && multiscale.complete && multiscale.busy() ? Math.min(COMPLETE_PREVIEW, this.maxSamples) : this.maxSamples;
        if (this.applied === this.version && this.samples >= max) break;
        if (this.applied !== this.version) {
          const version = this.version;
          this.resize(W, H);
          this.putSurfaces(v, W, H);
          const { P, preset } = this.pack(v, W, H);
          device.queue.writeBuffer(this.params!, 0, P);
          device.queue.writeBuffer(this.tf!, 0, levelTable(preset, this.level!));
          device.queue.writeBuffer(this.tf!, TF_SIZE * 16, levelEdgeTable(preset, this.level!));
          device.queue.writeBuffer(this.uni!, 0, new Uint32Array([W, H, 0, 0]));
          const enc = device.createCommandEncoder();
          enc.clearBuffer(this.accum!);
          const pass = enc.beginComputePass();
          pass.setBindGroup(0, this.bind!);
          pass.setPipeline(this.pipelines.majorant);
          pass.dispatchWorkgroups(Math.ceil(this.nbricks / 64));
          pass.setPipeline(this.pipelines.firsthit);
          pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8));
          pass.end();
          const read = device.createBuffer({ size: W * H * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          enc.copyBufferToBuffer(this.out!, W * H * 4, read, 0, W * H * 4);
          device.queue.submit([enc.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          depthOut = { width: W, height: H, data: new Float32Array(read.getMappedRange().slice(0)), version };
          read.unmap();
          read.destroy();
          void pass;
          this.applied = version;
          this.appliedView = { camera: v.inv_view_projection, tag: this.tag };
          this.samples = 0;
          lastPublish = 0;
        }
        const t = performance.now();
        const n = 1;
        for (let i = 0; i < n; ++i) {
          this.frameNo++;
          this.samples++;
          device.queue.writeBuffer(this.uni!, 0, new Uint32Array([W, H, this.frameNo, this.samples]));
          const enc = device.createCommandEncoder();
          const pass = enc.beginComputePass();
          pass.setBindGroup(0, this.bind!);
          pass.setPipeline(this.pipelines.trace);
          pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8));
          pass.end();
          device.queue.submit([enc.finish()]);
        }
        await device.queue.onSubmittedWorkDone();
        const ms = (performance.now() - t) / n;
        const s = this.samples;
        if ((s & (s - 1)) === 0 || performance.now() - lastPublish > 250 || s >= this.maxSamples) {
          await this.publish(W, H, ms, depthOut);
          lastPublish = performance.now();
        }
      }
    } catch (e) {
      this.status = `WebGPU: ${(e as Error).message}`;
    } finally {
      this.running = false;
    }
  }

  private async publish(W: number, H: number, ms: number, depth: LocalFrame["depth"]): Promise<void> {
    const device = this.device!;
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setBindGroup(0, this.bind!);
    pass.setPipeline(this.pipelines.tonemap);
    pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8));
    pass.end();
    const read = device.createBuffer({ size: W * H * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    enc.copyBufferToBuffer(this.out!, 0, read, 0, W * H * 4);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const px = new Uint8ClampedArray(read.getMappedRange().slice(0));
    read.unmap();
    read.destroy();
    const bitmap = await createImageBitmap(new ImageData(px, W, H), { premultiplyAlpha: "none" });
    this.onFrame?.({ bitmap, depth, ...this.appliedView, samples: this.samples, width: W, height: H, msPerPass: ms, version: this.applied });
  }

  dispose(): void {
    this.disposed = true;
    this.msUnlisten?.();
    multiscale.pin(this, undefined);
    multiscale.closePool(this);
    if (this.url) multiscale.detach(this.url);
    this.pool?.destroy();
    this.poolMaking?.made?.destroy();
    this.client?.dispose();
    this.tex?.destroy();
    this.gdata?.destroy();
    this.device?.destroy();
  }
}
