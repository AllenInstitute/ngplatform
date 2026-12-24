/**
 * Where chunkmirage's engine places an image it reads from a server, checked against where the viewer and the page's
 * own readers place it.  The engine (vendor/chunkmirage/web/src/placement.ts, another project's) keeps the scales and
 * translations of each level of an OME-Zarr 0.6 image and leaves out the image's own affine or rotation; and it gives
 * every level of an N5 image the finest one's voxel size when the store lists its downsampling factors only at the
 * top.  What it leaves out is found here from the store's metadata and put on its output (`placeOutput`), or the
 * image is refused in words.
 */
import { multiscalesOf, type Placement, placement, placeN5, placeZarr } from "chunkmirage-web/placement";
import { readN5Levels } from "../../plugins/volume-view/n5.js";
import { parseOmeLevels, type VolumeLevel } from "../../plugins/volume-view/ome.js";
import { storeHttpUrl } from "../../plugins/volume-view/sources.js";
import { gcsReadable } from "../sdk/sources.js";
import { UNIT_MM } from "../sdk/units.js";
import { placeLike } from "./computed.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface EnginePlacement {
  /** A group's metadata as `placeLike` takes a source's: the engine's axes, and the affine from its places to the world's. */
  group: unknown;
  /** What each level is first scaled and shifted by along those axes, when the engine has the levels wrong beside each other. */
  levels?: { scale: number[]; shift: number[] }[];
}

/** A store's JSON file; undefined when there is none, or none for this page to read (a server may answer for a file it lacks with a page).  An error's cause says when the server did not answer. */
async function json(url: string): Promise<any | undefined> {
  const response = await fetch(gcsReadable(url)).catch((e: Error) => {
    throw new Error(`${url}: ${e.message}`, { cause: "unread" });
  });
  if (response.status >= 500) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response.ok ? response.json().catch(() => undefined) : undefined;
}

/**
 * What the engine's placement of the image at `source` (as the engine is given it) lacks; undefined when it lacks
 * nothing, and for the formats it places whole (precomputed) or that have no metadata read here.  With `own`, in the
 * image's own coordinate system: an affine from it to another is not counted.  Throws, saying why, for an image whose
 * place cannot be told or put on the output.
 */
export async function enginePlacement(source: string, own = false): Promise<EnginePlacement | undefined> {
  if (/^(precomputed|stack|flip):/.test(source) || /\.tiff?$/i.test(source.split("?")[0])) return undefined;
  const url = storeHttpUrl(source);
  if (url === undefined) return undefined;
  const group = (await json(`${url}zarr.json`)) ?? (await json(`${url}.zattrs`));
  if (group !== undefined) {
    const attributes = group.attributes ?? group;
    const ms = multiscalesOf(attributes)[0];
    if (ms === undefined) return undefined;
    const shared = (ms.coordinateTransformations ?? []).filter((t: any) => !own || (t.input === undefined && t.output === undefined));
    const { levels } = parseOmeLevels(url, { ome: { multiscales: [{ ...ms, coordinateTransformations: shared }] } });
    return lacking(url, levels, levels.map((l) => placement(placeZarr(undefined, attributes, l.path, l.axes.length), l.axes.length)));
  }
  const top = await json(`${url}attributes.json`);
  // (One array on its own, and COSEM's groups, are not what the page's reader reads as N5.)
  if (top === undefined || top.dimensions !== undefined || top.multiscales !== undefined) return undefined;
  const { levels } = await readN5Levels(url);
  const arrays = await Promise.all(levels.map((l) => json(`${url}${l.path}/attributes.json`)));
  // (The engine refuses these itself.)
  if (arrays.some((a) => a.dimensions.length !== 3)) return undefined;
  if (arrays.some((a) => a.compression?.useZlib || (a.compression === undefined && (a.compressionType ?? "raw") !== "raw"))) {
    throw new Error(`${url}: its blocks are compressed in a way that computed images do not read`);
  }
  return lacking(url, levels, levels.map((l, k) => placement(placeN5(arrays[k], top, l.path, 3), 3)));
}

const near = (a: number, b: number, size: number) => Math.abs(a - b) <= 1e-9 * size;

/** `levels` as the page places them against the engine's `found`: what takes the engine's places to them. */
function lacking(url: string, levels: VolumeLevel[], found: Placement[]): EnginePlacement | undefined {
  // The engine's three axes are the array's last three.
  const at = levels[0].axes.slice(-3).map((name) => "xyz".indexOf(name));
  if (at.includes(-1)) return undefined;
  const { axes, units } = { axes: found[0].axes.slice(-3), units: found[0].units.slice(-3) };
  // The world's unit: a millimetre, or the one assumed for a store that names none (left unsaid in the output too).
  const assumed = levels[0].unitAssumed;
  const mm = UNIT_MM[assumed ?? "millimeter"];
  // For each level, what a step of one along each of the engine's axes is in the world, and where its zero is.
  const maps = levels.map(({ voxelToRas: m }, k) => {
    const [voxel, origin] = [found[k].voxel.slice(-3), found[k].origin.slice(-3)];
    const columns = at.map((d, i) => [0, 1, 2].map((r) => m[4 * r + d] / mm / voxel[i]));
    const zero = [0, 1, 2].map((r) => m[4 * r + 3] / mm - columns.reduce((s, c, i) => s + c[r] * origin[i], 0));
    // A voxel's size in the world: how closely places are compared.
    return { columns, zero, size: Math.min(...columns.map((c, i) => Math.hypot(...c) * voxel[i])) };
  });
  const placed = maps.every(({ columns, zero, size }) =>
    columns.every((c, i) => {
      const step = units[i] ? (UNIT_MM[units[i]] ?? NaN) / mm : 1;
      return c.every((v, r) => near(v, "xyz"[r] === axes[i] ? step : 0, step));
    }) && zero.every((v) => near(v, 0, 1e6 * size)));
  if (placed) return undefined;
  // Each level against the finest: along the axes, a scale and a shift (all a level's own metadata can say).
  const [first] = maps;
  const inverse = inverted(first.columns);
  const moves = maps.map(({ columns, zero }) => {
    const across = columns.map((c) => inverse.map((row) => dot(row, c)));
    if (across.some((c, i) => c.some((v, r) => r !== i && !near(v, 0, Math.abs(c[i]))))) {
      throw new Error(`${url}: its levels are rotated or sheared against each other, which a computed image cannot be`);
    }
    return { scale: across.map((c, i) => c[i]), shift: inverse.map((row) => dot(row, zero.map((v, r) => v - first.zero[r]))) };
  });
  const same = moves.every(({ scale, shift }, k) => scale.every((s, i) => near(s, 1, 1) && near(shift[i], 0, 1e6 * found[k].voxel.slice(-3)[i])));
  const multiscale = {
    coordinateSystems: [
      { name: "physical", axes: ["x", "y", "z"].map((name) => ({ name, type: "space", ...(assumed === undefined ? { unit: "millimeter" } : {}) })) },
      { name: "array", axes: axes.map((name) => ({ name, type: "space" })) },
    ],
    datasets: [{ path: "0", coordinateTransformations: [{ type: "identity", output: "array" }] }],
    coordinateTransformations: [{ type: "affine", input: "array", output: "physical", affine: [0, 1, 2].map((r) => [...first.columns.map((c) => c[r]), first.zero[r]]) }],
  };
  return { group: { attributes: { ome: { multiscales: [multiscale] } } }, ...(same ? {} : { levels: moves }) };
}

const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The rows of the inverse of a 3 × 3 matrix given by its columns. */
function inverted([a, b, c]: number[][]): number[][] {
  const volume = dot(a, cross(b, c));
  return [cross(b, c), cross(c, a), cross(a, b)].map((row) => row.map((v) => v / volume));
}

/** The engine's group metadata for a view (OME-Zarr 0.5) placed as `placing` says. */
export function placeOutput(output: any, { group, levels }: EnginePlacement): any {
  if (levels === undefined) return placeLike(output, group);
  const ome = output.attributes.ome;
  const [ms] = ome.multiscales;
  if (ms.datasets.length !== levels.length) throw new Error("the computed image has other levels than its source, so they cannot be placed");
  const datasets = ms.datasets.map((d: any, k: number) => {
    const { scale, shift } = levels[k];
    const lead = ms.axes.length - 3;
    const moved = d.coordinateTransformations.map((t: any) =>
      t.type === "scale"
        ? { ...t, scale: t.scale.map((v: number, i: number) => (i < lead ? v : v * scale[i - lead])) }
        : { ...t, translation: t.translation.map((v: number, i: number) => (i < lead ? v : v * scale[i - lead] + shift[i - lead])) },
    );
    return { ...d, coordinateTransformations: moved };
  });
  return placeLike({ ...output, attributes: { ...output.attributes, ome: { ...ome, multiscales: [{ ...ms, datasets }] } } }, group);
}
