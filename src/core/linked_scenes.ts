/**
 * Scenes side by side in one: a view each, moving together.
 *
 * What is made is an ordinary Neuroglancer state whose layout is rows and
 * columns of views, each with layers of its own and its place, turn and
 * zoom linked to the others', so it opens in standard Neuroglancer too.
 * It is a copy: the scenes it was made from stay as they are.
 */
import { type Json, layerName, layersOf } from "./workspace.js";

/** The most scenes shown side by side. */
export const MOST_VIEWS = 4;

const record = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a layout is of views with layers of their own. */
export function isGrouped(layout: unknown): layout is Json {
  return record(layout) && (layout.type === "row" || layout.type === "column" || layout.type === "viewer");
}

/** The views of a layout, in order. */
export function viewersOf(layout: unknown): Json[] {
  if (!isGrouped(layout)) return [];
  if (layout.type === "viewer") return [layout];
  return (Array.isArray(layout.children) ? layout.children : []).flatMap(viewersOf);
}

/**
 * A layout made right for the layers there are: a name no layer has is
 * taken out (Neuroglancer refuses the layout otherwise), a layer just added
 * goes in every view, and a view left empty goes.  Four panels when no view
 * is left.
 */
export function settleLayout(layout: Json, names: readonly string[], added: readonly string[] = []): unknown {
  const there = new Set(names);
  const shown = new Set(viewersOf(layout).flatMap((v) => (Array.isArray(v.layers) ? (v.layers as string[]) : [])));
  const news = added.filter((n) => there.has(n) && !shown.has(n));
  const settle = (l: Json): Json | undefined => {
    if (l.type === "viewer") {
      const layers = [...(Array.isArray(l.layers) ? (l.layers as string[]) : []).filter((n) => there.has(n)), ...news];
      return layers.length === 0 ? undefined : { ...l, layers };
    }
    const children = (Array.isArray(l.children) ? l.children : []).filter(isGrouped).map(settle).filter((c) => c !== undefined);
    return children.length === 0 ? undefined : { ...l, children };
  };
  return settle(layout) ?? "4panel-alt";
}

export interface LinkOptions {
  /** What each view shows: a layout Neuroglancer names. */
  layout: string;
  /** Each starts at its own scene's place, and they move by the same amount; otherwise all are at the first one's. */
  ownPlaces?: boolean;
}

type Dimensions = Record<string, [number, string]>;
const dimensionsOf = (ng: Json): Dimensions => (record(ng.dimensions) ? (ng.dimensions as Dimensions) : {});

/**
 * One state showing these scenes' layers side by side.  The first scene's
 * place, zoom and layer names are kept; a layer of a later scene whose name
 * is taken has its scene's name after it.  Throws, in words for the user,
 * when the scenes cannot be moved together.
 */
export function linkScenes(scenes: { name: string; ng: Json }[], options: LinkOptions): Json {
  if (scenes.length < 2) throw new Error("Choose two scenes or more.");
  if (scenes.length > MOST_VIEWS) throw new Error(`Choose at most ${MOST_VIEWS} scenes.`);
  const first = scenes[0].ng;
  const dimensions: Dimensions = { ...dimensionsOf(first) };
  for (const { name, ng } of scenes) {
    const own = dimensionsOf(ng);
    for (const [d, [scale, unit]] of Object.entries(own)) {
      const had = dimensions[d];
      if (had === undefined) dimensions[d] = [scale, unit];
      else if (had[1] !== unit) throw new Error(`“${name}” has ${d} in ${unit || "voxels"} and “${scenes[0].name}” in ${had[1] || "voxels"}: give the images a voxel size first.`);
    }
    if (!Object.keys(own).some((d) => dimensionsOf(first)[d] !== undefined)) throw new Error(`“${name}” has no dimension in common with “${scenes[0].name}”.`);
  }
  const taken = new Set<string>();
  const layers: Json[] = [];
  const viewers = scenes.map(({ name, ng }, i) => {
    const renamed = new Map<string, string>();
    const own = layersOf(ng);
    for (const layer of own) {
      const was = layerName(layer);
      let now = taken.has(was) ? `${was} (${name})` : was;
      for (let n = 2; taken.has(now); ++n) now = `${was} (${name} ${n})`;
      taken.add(now);
      renamed.set(was, now);
    }
    for (const layer of own) layers.push(renameReferences({ ...structuredClone(layer), name: renamed.get(layerName(layer))! }, renamed));
    const viewer: Json = { type: "viewer", layers: [...renamed.values()], layout: options.layout };
    if (options.ownPlaces && i > 0) {
      const place = placeIn(dimensions, ng, first);
      if (place !== undefined) viewer.position = { link: "relative", value: place };
    }
    return viewer;
  });
  const { layers: _layers, layout: _layout, selectedLayer: _selected, ...rest } = structuredClone(first);
  return { ...rest, dimensions, layers, layout: arrange(viewers) };
}

/** Two or three in a row; four in two rows of two. */
function arrange(viewers: Json[]): Json {
  if (viewers.length < 4) return { type: "row", children: viewers };
  return { type: "column", children: [0, 2].map((i) => ({ type: "row", children: viewers.slice(i, i + 2) })) };
}

/** A scene's place, in these dimensions; the first scene's in those it has not. */
function placeIn(dimensions: Dimensions, ng: Json, first: Json): number[] | undefined {
  const read = (of: Json, d: string): number | undefined => {
    const own = dimensionsOf(of);
    const value = Array.isArray(of.position) ? (of.position as unknown[])[Object.keys(own).indexOf(d)] : undefined;
    return typeof value === "number" && Number.isFinite(value) ? (value * own[d][0]) / dimensions[d][0] : undefined;
  };
  const place = Object.keys(dimensions).map((d) => read(ng, d) ?? read(first, d));
  return place.every((v) => v !== undefined) ? place : undefined;
}

/** The names of other layers a layer's specification holds: whose segments it shares or follows. */
function renameReferences(layer: Json, renamed: ReadonlyMap<string, string>): Json {
  for (const key of ["linkedSegmentationGroup", "linkedSegmentationColorGroup", "linkedSegmentationLayer"]) {
    const to = layer[key];
    if (typeof to === "string") layer[key] = renamed.get(to) ?? to;
    else if (record(to)) layer[key] = Object.fromEntries(Object.entries(to).map(([k, v]) => [k, typeof v === "string" ? (renamed.get(v) ?? v) : v]));
  }
  return layer;
}
