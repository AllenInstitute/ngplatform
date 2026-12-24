/**
 * Images whose file states no unit of length.  Neuroglancer shows such an
 * image one metre to a step (an N5 one, one nanometre), and the tools here
 * read it in millimetres or micrometres, so no length in it means anything
 * until the user says what its numbers are in.  What they say is written
 * into Neuroglancer's own state, as the scales and units of the layer's
 * source, so the scale bar, the readouts, the tools and a link all have it.
 * Pure functions, and what was said, kept in this browser by address.
 */
import { cleanAddress } from "./clean_address.js";
import { knownUnitMm } from "../sdk/units.js";
import type { LayerTransform } from "../sdk/types.js";

type Json = Record<string, unknown>;
type Three = [number, number, number];

/** What a user said of an image: its unit, and the size of its voxels in it when its file gives none (x, y, z). */
export interface GivenUnit {
  /** As OME-NGFF names it ("micrometer"). */
  unit: string;
  voxel?: Three;
}

/** One source of a layer: where it is put, and what its file says of its own axes. */
export interface SourceSpace {
  /** Which of the layer's sources it is. */
  index: number;
  url: string;
  transform: LayerTransform;
  /** The scales and units of its axes as Neuroglancer reads them from the file, whatever the layer has made of them since. */
  stated: { scales: number[]; units: string[] };
  /** For a file that states no unit for x, y and z: the metres Neuroglancer takes one of its steps for. */
  noUnit?: number;
}

const axisOf = (name: string): number => ["x", "y", "z"].indexOf(name);

/** Where the largest of `n` values is. */
function largest(n: number, value: (i: number) => number): number {
  let at = 0;
  for (let i = 1; i < n; ++i) if (Math.abs(value(i)) > Math.abs(value(at))) at = i;
  return at;
}

/** For each of a source's own axes, which of x, y and z (0, 1, 2) it runs along by its file; -1 for time or channels. */
function axesOf({ transform: t }: SourceSpace): number[] {
  const n = t.rank + 1;
  return t.input.names.map((_, i) => axisOf(t.output.names[largest(t.rank, (r) => t.defaultMatrix[n * i + r])]));
}

/** Whether the file gives no voxel size either: one step a voxel along each axis, none turned. */
export function noVoxelSize(space: SourceSpace): boolean {
  const { transform: t, stated } = space;
  if (space.noUnit === undefined) return false;
  const n = t.rank + 1;
  return axesOf(space).every((axis, i) => axis === -1 || (near(stated.scales[i], space.noUnit!) && t.output.names.every((name, r) => axisOf(name) === axis || t.defaultMatrix[n * i + r] === 0)));
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.abs(b);

/** The file's own voxel size, in its own steps, along x, y and z (those it has). */
export function statedVoxel(space: SourceSpace): number[] {
  const out: number[] = [];
  axesOf(space).forEach((axis, i) => axis !== -1 && (out[axis] = Number((space.stated.scales[i] / space.noUnit!).toPrecision(6))));
  return out.filter((v) => v !== undefined);
}

/** Metres in one step of the file along x, y and z, by what the user said. */
export function metresOf(given: GivenUnit): Three {
  return (given.voxel ?? [1, 1, 1]).map((v) => (v * knownUnitMm(given.unit)!) / 1000) as Three;
}

/** Metres in one step of the file along x, y and z as the layer has it now; undefined while it has no unit. */
export function metresNow(space: SourceSpace): Three | undefined {
  const { transform: t, stated, noUnit } = space;
  const out: Three = [1, 1, 1];
  let found = false;
  for (const [i, axis] of axesOf(space).entries()) {
    if (axis === -1) continue;
    if (t.input.units[i] !== "m") return undefined;
    out[axis] = (t.input.scales[i] / stated.scales[i]) * noUnit!;
    found = true;
  }
  // (Neuroglancer gives an N5 image a unit of its own: it has the user's once it is another.)
  return found && !(noUnit !== 1 && out.every((v) => near(v, noUnit!))) ? out : undefined;
}

export interface Giving {
  layer: string;
  space: SourceSpace;
  metres: Three;
}

/**
 * Edits a Neuroglancer state so that each source in `giving` has its steps
 * of the length said.  Each keeps its place on the others: the scales of
 * the scene's x, y and z change with the image's, so every coordinate (the
 * position, annotations) stays as it is; unless another source states its
 * unit (`stated`: the names of the dimensions it is in) and the scene's
 * scales are in it, when they are right already and the image alone changes
 * size.
 */
export function giveUnits(ng: Json, giving: Giving[], stated: ReadonlySet<string> = new Set()): void {
  const dims = { ...(ng.dimensions as Record<string, [number, string]> | undefined) };
  const layers = (ng.layers as Json[] | undefined) ?? [];
  /** How much longer each output of a source is now said to be: as the source's axis that runs along it. */
  const longer = ({ space, metres }: Giving) => {
    const { transform: t, stated: own, noUnit } = space;
    const n = t.rank + 1;
    const axes = axesOf(space);
    const scales = t.input.scales.map((s, i) => (axes[i] === -1 ? s : (own.scales[i] / noUnit!) * metres[axes[i]]));
    return { axes, scales, outputs: t.output.names.map((_, r) => ((i) => scales[i] / t.input.scales[i])(largest(t.rank, (i) => t.matrix[n * i + r]))) };
  };
  // The scene's own scales, once a dimension.
  const factor = new Map<string, number>();
  for (const g of giving) {
    const { outputs } = longer(g);
    g.space.transform.output.names.forEach((name, r) => {
      if (axisOf(name) !== -1 && dims[name] !== undefined && !factor.has(name)) factor.set(name, stated.has(name) && dims[name][1] === "m" ? 1 : outputs[r]);
    });
  }
  for (const [name, f] of factor) dims[name] = [dims[name][0] * f, "m"];
  if (ng.dimensions !== undefined) ng.dimensions = dims;
  let resized = false;
  for (const g of giving) {
    const layer = layers.find((l) => l.name === g.layer);
    if (layer === undefined) continue;
    const { transform: t } = g.space;
    const n = t.rank + 1;
    const { axes, scales, outputs } = longer(g);
    const out = t.output.names.map((name, r) => dims[name]?.[0] ?? t.output.scales[r]);
    const pairs = (names: string[], values: number[], unit: (i: number) => string) => Object.fromEntries(names.map((name, i) => [name, [values[i], unit(i)]]));
    const transform = {
      matrix: t.output.names.map((_, r) => [
        ...t.input.names.map((_, i) => t.matrix[n * i + r]),
        // Kept in steps of the output's scale.
        ((t.matrix[n * t.rank + r] * t.output.scales[r]) / out[r]) * (axisOf(t.output.names[r]) === -1 ? 1 : outputs[r]),
      ]),
      inputDimensions: pairs(t.input.names, scales, (i) => (axes[i] === -1 ? t.input.units[i] : "m")),
      outputDimensions: pairs(t.output.names, out, (r) => (axisOf(t.output.names[r]) === -1 ? t.output.units[r] : "m")),
    };
    resized ||= t.output.names.some((name, r) => factor.has(name) && !near(outputs[r], factor.get(name)!));
    editSource(layer, g.space.index, (source) => ({ ...source, transform }));
  }
  // The rest of the scene's sources that write their dimensions out (annotations kept in the state): the same coordinates, in the scene's new scales.
  const given = new Set(giving.map((g) => `${g.space.index}|${g.layer}`));
  for (const layer of layers) {
    const count = Array.isArray(layer.source) ? layer.source.length : 1;
    for (let index = 0; index < count; ++index) {
      if (given.has(`${index}|${String(layer.name)}`)) continue;
      editSource(layer, index, (source) => {
        const t = source.transform as { outputDimensions?: Record<string, [number, string]>; inputDimensions?: Record<string, [number, string]> } | undefined;
        if (t?.outputDimensions === undefined) return undefined;
        const local = String(source.url).startsWith("local://");
        const names = Object.keys(t.outputDimensions);
        const change = (space: Record<string, [number, string]>, name: (key: string, i: number) => string) =>
          Object.fromEntries(Object.entries(space).map(([key, [scale, unit]], i) => {
            const f = factor.get(name(key, i));
            return [key, f === undefined ? [scale, unit] : [scale * f, "m"]];
          }));
        return { ...source, transform: { ...t, outputDimensions: change(t.outputDimensions, (key) => key), ...(local && t.inputDimensions ? { inputDimensions: change(t.inputDimensions, (_, i) => names[i]) } : {}) } };
      });
    }
  }
  // The image is no longer the size it was among the others: the views find it again.
  if (resized) for (const key of ["position", "crossSectionScale", "projectionScale"]) delete ng[key];
}

/** Replaces a layer's `index`-th source, whatever form it is written in; `edit` answers undefined to leave it. */
function editSource(layer: Json, index: number, edit: (source: Json) => Json | undefined): void {
  const { source } = layer;
  const one = Array.isArray(source) ? source[index] : index === 0 ? source : undefined;
  if (one === undefined || one === null) return;
  const next = edit(typeof one === "string" ? { url: one } : (one as Json));
  if (next === undefined) return;
  layer.source = Array.isArray(source) ? source.map((s, i) => (i === index ? next : s)) : next;
}

// ------------------------------------------------------------ what was said

const KEY = "ngplatform.imageUnits";
/** The images kept, the latest used last. */
const MOST = 500;

/** An image by its address, however the address is written; never a sign-in or a signed query. */
export function imageKey(url: string): string {
  return cleanAddress(url)
    .replace(/^(zarr[23]?|n5|nifti):\/\//i, "")
    .replace(/\|[a-z0-9-]*:$/i, "")
    .replace(/\/+$/, "");
}

/** The units given to images in this browser, in this visit alone where nothing can be kept. */
export class GivenUnits {
  private readonly known = new Map<string, GivenUnit>();

  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem"> | undefined) {
    try {
      const saved = JSON.parse(storage?.getItem(KEY) ?? "{}") as Record<string, GivenUnit>;
      for (const [key, given] of Object.entries(saved)) if (isGiven(given)) this.known.set(key, given);
    } catch {
      // Not readable: as if nothing was said.
    }
  }

  get(url: string): GivenUnit | undefined {
    return this.known.get(imageKey(url));
  }

  set(url: string, given: GivenUnit): void {
    const key = imageKey(url);
    this.known.delete(key);
    this.known.set(key, given);
    while (this.known.size > MOST) this.known.delete(this.known.keys().next().value!);
    try {
      this.storage?.setItem(KEY, JSON.stringify(Object.fromEntries(this.known)));
    } catch {
      // Full, or refused: kept for this visit.
    }
  }
}

function isGiven(value: unknown): value is GivenUnit {
  const { unit, voxel } = (value ?? {}) as Partial<GivenUnit>;
  return typeof unit === "string" && knownUnitMm(unit) !== undefined && (voxel === undefined || (Array.isArray(voxel) && voxel.length === 3 && voxel.every((v) => Number.isFinite(v) && v > 0)));
}
