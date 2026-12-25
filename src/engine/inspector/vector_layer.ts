/**
 * A Zarr Vectors layer as its card reads it: what the plugin's layer tells
 * (its Colour by view), what its drawing shows now (the kind of geometry,
 * the levels), and the values of an attribute for a range or a histogram.
 */
import { PerspectiveViewRenderLayer, type SegmentationUserLayer } from "../neuroglancer.js";
import { attributeShaderId as safeId } from "../colour_shader.js";
import { surfaceViewOf } from "./surface.js";
import { type LevelFact, type Nouns, nounsOf, type VectorFacts } from "./vector_facts.js";

export interface Group {
  name: string;
  /** The tier above, and each group's index in it. */
  parent?: string;
  parentIndex?: number[];
  attribute: string;
  /** The attribute's shader id, when it is not the name's (an object's group: obj_group). */
  attributeId?: string;
  colorAttribute?: string;
  count: number;
  names?: string[];
}

export interface ColourByView {
  attributes: { id: string; name: string; components: number }[];
  available: string[];
  groups: Group[];
  surface: boolean;
  storeUrl: string;
}

/** What a Zarr Vectors layer can be coloured by, if it is one (see the plugin's layer.ts). */
export function colourByViewOf(layer: unknown): ColourByView | undefined {
  return (layer as { zarrVectorsColourBy?: () => ColourByView | undefined }).zarrVectorsColourBy?.();
}

/** The parts of the plugin's render layer (dense_frontend.ts) the card reads. */
interface DenseChunk {
  source: { spec: { levelIndex: number } };
  objectPerVertex: boolean;
  numOwnVertices: number;
  /** The value of attribute `i` (as the helper lists them) at vertex `v`. */
  valueOf(i: number, v: number): number | undefined;
}
interface DenseLayer {
  drawnChunks: DenseChunk[];
  helper?: { attributes: { id: string }[] };
  redrawNeeded: { dispatch(): void };
  options: {
    source: {
      description: { geometryKind: string; attributes: { id: string; enumLabels?: string[]; objectValue?: { column?: string } }[] };
      levels: { parameters: { level: { index: number; vertexCount?: number } } }[];
      chains: number[][];
    };
  };
}

function denseLayers(l: SegmentationUserLayer): DenseLayer[] {
  return (l.renderLayers as unknown as DenseLayer[]).filter((r) => Array.isArray(r.drawnChunks) && r.options?.source?.description !== undefined);
}

/** Draws the vectors again: the reader does not by itself when only a shader control (the low, the high) changes. */
export function redrawVectors(l: SegmentationUserLayer): void {
  for (const layer of denseLayers(l)) layer.redrawNeeded.dispatch();
}

/** A value the vertices can be coloured by: its shader id, its name, and the name the source asks for it by (`obj:` before an object's). */
export interface ValueChoice {
  id: string;
  name: string;
  attribute: string;
  of: "point" | "object";
}

export interface VectorsView extends ColourByView {
  kind: string;
  nouns: Nouns;
  objectPerPoint: boolean;
  /** Lines have a direction. */
  directed: boolean;
  choices: ValueChoice[];
  /** An attribute's values at the vertices drawn now. */
  values(id: string): number[];
}

/** An object's value, by the name its attribute has in the layer. */
const OBJECT = "obj:";

export function vectorsViewOf(l: SegmentationUserLayer): VectorsView | undefined {
  const view = colourByViewOf(l);
  const [dense] = denseLayers(l);
  if (view === undefined || dense === undefined) return undefined;
  const { geometryKind: kind, attributes } = dense.options.source.description;
  const count = dense.options.source.levels[0]?.parameters.level.vertexCount;
  const objectPerPoint = kind === "point_cloud" && ((count !== undefined && count === objectCount(l)) || dense.drawnChunks.some((c) => c.objectPerVertex));
  // An object's value that is one of a few names (a cell's type) is a group.
  const named = attributes.filter((a) => a.enumLabels !== undefined && a.objectValue?.column !== undefined);
  const groups = [
    ...view.groups,
    ...named.map((a): Group => ({ name: a.objectValue!.column!, attribute: `${OBJECT}${a.objectValue!.column}`, attributeId: a.id, count: a.enumLabels!.length, names: a.enumLabels })),
  ];
  const grouped = new Set(groups.flatMap((g) => [g.attribute, g.colorAttribute]));
  const shown = new Map(view.attributes.map((a) => [a.name, a]));
  const names = [...new Set([...view.attributes.map((a) => a.name), ...view.available])];
  const choices = names
    .filter((n) => !grouped.has(n) && (shown.get(n)?.components ?? 1) === 1)
    // Where each point is an object its values are listed once: as the object's, which are read whole (a table's own come as no number).
    .filter((n) => !(objectPerPoint && !n.startsWith(OBJECT) && names.includes(`${OBJECT}${n}`)))
    .map((n): ValueChoice => ({ id: shown.get(n)?.id ?? safeId(n), attribute: n, name: n.startsWith(OBJECT) ? n.slice(OBJECT.length) : n, of: n.startsWith(OBJECT) ? "object" : "point" }));
  return { ...view, groups, kind, values: (id) => drawnValues(l, id), objectPerPoint, choices, nouns: nounsOf(kind, view.storeUrl, objectPerPoint), directed: kind !== "point_cloud" && kind !== "mesh" };
}

/** The layer's object properties (the Segments tab's), once read. */
const propertiesOf = (l: SegmentationUserLayer) => (l.displayState as any).segmentPropertyMap?.value as
  | { segmentPropertyMap: { inlineProperties?: { ids: ArrayLike<bigint> } }; numericalProperties: { id: string; values: ArrayLike<number> }[] }
  | undefined;

export function objectCount(l: SegmentationUserLayer): number | undefined {
  return propertiesOf(l)?.segmentPropertyMap.inlineProperties?.ids.length;
}

/** As many vertices as a range or a histogram is made from. */
const ENOUGH = 500_000;

/** An attribute's values at the vertices drawn now, in the 3-D view or in a section (the plugin's own list has the 3-D view's alone). */
function drawnValues(l: SegmentationUserLayer, id: string): number[] {
  const out: number[] = [];
  const read = new Set<DenseChunk>();
  for (const layer of denseLayers(l)) {
    const i = layer.helper?.attributes.findIndex((a) => a.id === id) ?? -1;
    if (i === -1) continue;
    for (const chunk of layer.drawnChunks) {
      if (read.has(chunk) || out.length > ENOUGH) continue;
      read.add(chunk);
      for (let v = 0; v < chunk.numOwnVertices; ++v) {
        const value = chunk.valueOf(i, v);
        if (value === undefined) break;
        out.push(value);
      }
    }
  }
  return out;
}

/** A value's numbers: every object's for an object's value, else those of the vertices drawn now; empty while there are none. */
export function valuesOf(l: SegmentationUserLayer, choice: Pick<ValueChoice, "id" | "name" | "of">): ArrayLike<number> {
  if (choice.of === "object") {
    const property = propertiesOf(l)?.numericalProperties.find((p) => p.id === choice.name || safeId(p.id) === safeId(choice.name));
    if (property !== undefined) return property.values;
  }
  // What is no number says nothing of the range: as if not read.
  return drawnValues(l, choice.id).filter(Number.isFinite);
}

export function factsOf(l: SegmentationUserLayer, view: VectorsView): VectorFacts {
  const dense = denseLayers(l);
  const source = dense[0]?.options.source;
  const own = source?.levels.map((v) => v.parameters.level) ?? [];
  const levels = own.map((level, i): LevelFact => {
    // A level that adds to coarser ones draws them too.
    const points = (source.chains[i] ?? [i]).map((k) => own[k]?.vertexCount);
    return { index: level.index, ...(points.every((n) => n !== undefined) ? { points: points.reduce((a, b) => a + b, 0) } : {}) };
  });
  const levelsDrawn = (in3d: boolean) => [...new Set(dense.filter((d) => (d as unknown) instanceof PerspectiveViewRenderLayer === in3d).flatMap((d) => d.drawnChunks.map((c) => c.source.spec.levelIndex)))];
  const objects = objectCount(l);
  return {
    nouns: view.nouns,
    ...(objects !== undefined ? { objects } : {}),
    objectPerPoint: view.objectPerPoint,
    // The groups a store names (cell types, genes) before the numbers.
    pointValues: [...(colourByViewOf(l)?.groups ?? []).filter((g) => !g.attribute.startsWith("obj:")).map((g) => g.name), ...view.choices.filter((c) => c.of === "point").map((c) => c.name)],
    objectValues: view.choices.filter((c) => c.of === "object").map((c) => c.name),
    levels,
    drawn: { sections: levelsDrawn(false), view3d: levelsDrawn(true) },
  };
}

/**
 * What the layer's card shows: a card of vectors; the card of a layer of
 * labels ("other": labels, a surface, or a mesh with values on its points,
 * which has the Surface controls); or, until the store is read, which it is
 * not known.
 */
export type VectorState = "vectors" | "reading" | "failed" | "other";

export function vectorState(l: SegmentationUserLayer): VectorState {
  const sources = l.dataSources.filter((s) => s.spec.url !== "");
  const loaded = sources.map((s) => s.loadState as { error?: unknown; subsources?: { subsourceEntry: { subsource: { volume?: unknown } } }[] } | undefined);
  if (loaded.some((s) => s?.subsources?.some((sub) => sub.subsourceEntry.subsource.volume !== undefined))) return "other";
  const view = colourByViewOf(l);
  if (view !== undefined) return view.surface || (surfaceViewOf(l)?.attributes.length ?? 0) > 0 ? "other" : "vectors";
  if (sources.length !== 1 || !/zarr-?vectors/i.test(sources[0].spec.url)) return "other";
  return loaded[0] === undefined ? "reading" : loaded[0].error !== undefined ? "failed" : "other";
}
