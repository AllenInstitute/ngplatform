/**
 * @license
 * Copyright 2026 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @file Decodes one spatial chunk of a level: its vertices, fragments,
 * attributes and per-fragment segment ids, and the edges, faces and tangents
 * they imply.
 *
 * Edges follow the store's `links_convention`, as zarr-vectors-py's readers
 * apply it: `implicit_sequential` joins consecutive rows of each fragment;
 * `implicit_sequential_with_branches` does too, except that a stored
 * `[child, parent]` record REPLACES the parent the row order implies
 * (`read_graph`); `explicit` uses the stored records only.
 */

import { decodeCell, fragmentStep } from "./draco_cells.js";
import type { ZarrVectorsGeometryDescription } from "./base.js";
import type { ElementType } from "./dtype.js";
import {
  attributeDtype,
  decodeFloat32,
  decodeIndices,
  decodeUint64,
  ELEMENT_BYTES,
  isElementType,
} from "./dtype.js";
import type {
  FragmentIndex,
  FragmentRows,
} from "./fragment_index.js";
import { decodeFragments } from "./fragment_index.js";
import { KIND_CAPABILITIES } from "./geometry_kind.js";
import type { LevelCells } from "./level_cells.js";
import { boundaryTriangles } from "./elements.js";
import { intraLinksPath } from "./links.js";
import { tellDamaged, warnOnce } from "./util.js";

export interface DecodedChunk {
  numVertices: number;
  /** x, y, z per vertex. */
  positions: Float32Array;
  fragments: FragmentIndex;
  /** Vertex index pairs. */
  edges: Uint32Array;
  /** Vertex index triples (meshes). */
  faces: Uint32Array;
  /**
   * A volume mesh's cells within the chunk (`description.element`, its width a cell), as stored; `faces` are then
   * their boundary within the chunk (the whole surface when the store is one chunk; the pipeline completes it
   * with the cells that cross into neighbours).
   */
  cells?: Uint32Array;
  /** Unit tangent per vertex, for kinds that have one (not with `joinsPrevious`). */
  tangents: Float32Array | undefined;
  /**
   * For drawing (`DecodeChunkOptions.walkFlags`): per vertex, 1 where an
   * edge joins it to the vertex before it, given in place of `edges` and
   * `tangents` when every fragment is a run of rows in walk order. The
   * shader draws those edges and derives the tangents from it.
   */
  joinsPrevious?: Uint8Array;
  /** One array per exposed attribute, `components` values per vertex. */
  attributes: Float32Array[];
  /**
   * Segment id per vertex (two uint32, low word first) in a store without
   * objects: a synthesised id per point (or per fragment).
   */
  segmentIds: Uint32Array | undefined;
  /**
   * A per-fragment id column (`DecodeChunkOptions.fragmentIdColumn`), one
   * value per fragment; `undefined` where the chunk has none or a short
   * one. What the values mean is the caller's to decide.
   */
  fragmentIds: BigUint64Array | undefined;
}

/** Calls `fn` with each vertex of fragment `f`, in walk order. */
export function forEachFragmentVertex(
  fragments: FragmentRows,
  f: number,
  fn: (vertex: number, i: number) => void,
) {
  if (fragments.isRange(f)) {
    const { start, count } = fragments.range(f);
    for (let i = 0; i < count; ++i) fn(start + i, i);
  } else {
    fragments.indices(f).forEach(fn);
  }
}

/**
 * Edges joining consecutive vertices of each fragment, in fragment order.
 * Counted first, then written into one typed array: a level-0 cell holds
 * millions of vertices.
 */
export function sequentialEdges(fragments: FragmentIndex): Uint32Array {
  const n = fragments.numFragments;
  let count = 0;
  for (let f = 0; f < n; ++f) count += Math.max(0, fragments.rowCount(f) - 1);
  const out = new Uint32Array(2 * count);
  let k = 0;
  for (let f = 0; f < n; ++f) {
    if (fragments.isRange(f)) {
      const { start, count } = fragments.range(f);
      for (let v = start + 1; v < start + count; ++v) {
        out[k++] = v - 1;
        out[k++] = v;
      }
    } else {
      const rows = fragments.indices(f);
      for (let i = 1; i < rows.length; ++i) {
        out[k++] = rows[i - 1];
        out[k++] = rows[i];
      }
    }
  }
  return out;
}

/**
 * Row-order edges, except where a `[child, parent]` record (or a link from
 * another chunk, `relinkedChildren`) names the child's parent.
 */
export function branchedEdges(
  fragments: FragmentIndex,
  records: Uint32Array,
  relinkedChildren?: ReadonlySet<number>,
): Uint32Array {
  const replaced = new Set<number>(relinkedChildren);
  for (let i = 0; i < records.length; i += 2) replaced.add(records[i]);
  const implied = sequentialEdges(fragments);
  const out: number[] = [];
  for (let i = 0; i < implied.length; i += 2) {
    if (!replaced.has(implied[i + 1])) out.push(implied[i], implied[i + 1]);
  }
  for (let i = 0; i < records.length; i += 2) {
    out.push(records[i + 1], records[i]);
  }
  return Uint32Array.from(out);
}

function normalizeInto(out: Float32Array, v: number, d: number[]) {
  const norm = Math.hypot(d[0], d[1], d[2]);
  if (norm > 0) {
    out[3 * v] = d[0] / norm;
    out[3 * v + 1] = d[1] / norm;
    out[3 * v + 2] = d[2] / norm;
  }
}

function delta(positions: Float32Array, from: number, to: number) {
  return [0, 1, 2].map((d) => positions[3 * to + d] - positions[3 * from + d]);
}

/**
 * The unit vector from row `a` to row `b`, written at row `v` (left zero
 * where they coincide). The square root of the sum of squares is several
 * times faster than `Math.hypot`, and the same once rounded to float32: the
 * differences are exact, as they are of float32 values.
 */
function unitInto(
  out: Float32Array,
  positions: Float32Array,
  v: number,
  a: number,
  b: number,
) {
  const dx = positions[3 * b] - positions[3 * a];
  const dy = positions[3 * b + 1] - positions[3 * a + 1];
  const dz = positions[3 * b + 2] - positions[3 * a + 2];
  const norm = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (norm > 0) {
    out[3 * v] = dx / norm;
    out[3 * v + 1] = dy / norm;
    out[3 * v + 2] = dz / norm;
  }
}

/**
 * Per vertex, 1 where the vertex before it is the previous vertex of the
 * same fragment's walk; `undefined` unless every fragment is a run of
 * consecutive rows in order (as curve stores are written), when these
 * flags alone give the edges ({@link sequentialEdges}) and the tangents
 * ({@link walkTangents}).
 */
export function walkJoins(
  fragments: FragmentIndex,
  numVertices: number,
): Uint8Array | undefined {
  const out = new Uint8Array(numVertices);
  for (let f = 0; f < fragments.numFragments; ++f) {
    if (fragments.isRange(f)) {
      const { start, count } = fragments.range(f);
      if (start + count > numVertices) return undefined;
      for (let v = start + 1; v < start + count; ++v) out[v] = 1;
      continue;
    }
    const rows = fragments.indices(f);
    for (let i = 1; i < rows.length; ++i) {
      if (rows[i] !== rows[i - 1] + 1 || rows[i] >= numVertices) return undefined;
      out[rows[i]] = 1;
    }
  }
  return out;
}

/**
 * The walk tangent of vertex `v` from {@link walkJoins}' flags, as
 * {@link walkTangents} gives it (of `own` vertices), written at `at`.
 */
export function joinedTangentInto(
  out: Float32Array,
  at: number,
  positions: Float32Array,
  joins: Uint8Array,
  v: number,
) {
  const prev = joins[v] ? v - 1 : v;
  const next = v + 1 < joins.length && joins[v + 1] ? v + 1 : v;
  out[3 * at] = out[3 * at + 1] = out[3 * at + 2] = 0;
  unitInto(out, positions, at, prev, next);
}

/** Tangents along each fragment's walk (central differences, one-sided at ends). */
export function walkTangents(
  positions: Float32Array,
  fragments: FragmentIndex,
): Float32Array {
  const out = new Float32Array(positions.length);
  for (let f = 0; f < fragments.numFragments; ++f) {
    if (fragments.isRange(f)) {
      const { start, count } = fragments.range(f);
      if (count < 2) continue;
      const last = start + count - 1;
      for (let v = start; v <= last; ++v) {
        unitInto(out, positions, v, v > start ? v - 1 : v, v < last ? v + 1 : v);
      }
      continue;
    }
    const walk = fragments.indices(f);
    const n = walk.length;
    if (n < 2) continue;
    for (let i = 0; i < n; ++i) {
      unitInto(
        out,
        positions,
        walk[i],
        walk[i > 0 ? i - 1 : 0],
        walk[i < n - 1 ? i + 1 : n - 1],
      );
    }
  }
  return out;
}

/**
 * Tangents of a graph or tree: through the first two neighbours (towards the
 * only one at an end), with signs made consistent along each component so
 * interpolation across an edge never passes through zero.
 */
export function edgeTangents(
  positions: Float32Array,
  edges: Uint32Array,
): Float32Array<ArrayBuffer> {
  const n = positions.length / 3;
  const out = new Float32Array(positions.length);
  const neighbours: number[][] = Array.from({ length: n }, () => []);
  for (let e = 0; e < edges.length; e += 2) {
    const [a, b] = [edges[e], edges[e + 1]];
    if (a === b || a >= n || b >= n) continue;
    neighbours[a].push(b);
    neighbours[b].push(a);
  }
  for (let v = 0; v < n; ++v) {
    const nb = neighbours[v];
    if (nb.length === 0) continue;
    normalizeInto(
      out,
      v,
      nb.length === 1
        ? delta(positions, v, nb[0])
        : delta(positions, nb[0], nb[1]),
    );
  }
  const oriented = new Uint8Array(n);
  for (let s = 0; s < n; ++s) {
    if (oriented[s] || neighbours[s].length === 0) continue;
    oriented[s] = 1;
    const stack = [s];
    while (stack.length > 0) {
      const u = stack.pop()!;
      for (const w of neighbours[u]) {
        if (oriented[w]) continue;
        oriented[w] = 1;
        const dot =
          out[3 * w] * out[3 * u] +
          out[3 * w + 1] * out[3 * u + 1] +
          out[3 * w + 2] * out[3 * u + 2];
        if (dot < 0) for (let d = 0; d < 3; ++d) out[3 * w + d] *= -1;
        stack.push(w);
      }
    }
  }
  return out;
}

/** Fans polygons of `arity` vertices into triangles. */
export function triangulate(faces: Uint32Array, arity: number): Uint32Array {
  if (arity === 3) return faces;
  const out: number[] = [];
  for (let f = 0; f + arity <= faces.length; f += arity) {
    for (let i = 1; i < arity - 1; ++i) {
      out.push(faces[f], faces[f + i], faces[f + i + 1]);
    }
  }
  return Uint32Array.from(out);
}

/**
 * Packs a chunk key into a 32-bit word, so synthesised point ids are
 * distinct across chunks: 10 bits per coordinate in [-512, 511], else a hash.
 */
export function chunkKeyWord(chunkKey: string): number {
  const parts = chunkKey.split(".").map(Number);
  if (
    parts.length <= 3 &&
    parts.every((c) => Number.isInteger(c) && c >= -512 && c < 512)
  ) {
    return parts.reduce((word, c) => (word << 10) | (c + 512), 0) >>> 0;
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < chunkKey.length; ++i) {
    hash = Math.imul(hash ^ chunkKey.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
}

export interface DecodeChunkOptions {
  /**
   * Children whose parent lies in another chunk (linked skeleton layout).
   * May still be loading: it is needed only once the cells are read.
   */
  relinkedChildren?: ReadonlySet<number> | Promise<ReadonlySet<number>>;
  /** Skip the per-fragment id column (per-object reads know the object). */
  skipSegmentIds?: boolean;
  /**
   * Which per-fragment id column to read: `fragment_attributes/segment_id`
   * (the default) or `fragment_attributes/object_id` (always a dense row).
   */
  fragmentIdColumn?: "segment_id" | "object_id";
  /** Skip a mesh's faces (the dense overview draws its vertices only). */
  skipFaces?: boolean;
  /** Skip per-vertex tangents (a caller that assembles objects makes its own). */
  skipTangents?: boolean;
  /** Skip vertex attributes (mesh nodes carry positions only). */
  skipAttributes?: boolean;
  /** The `vertices` cell, when the caller has it (or its read) already. */
  vertices?: Promise<Uint8Array | undefined>;
  /**
   * For drawing: where every fragment is a run of rows in walk order, give
   * {@link DecodedChunk.joinsPrevious} instead of edges and walk tangents.
   */
  walkFlags?: boolean;
  /**
   * Leave the object values' slots empty (zero length) rather than NaN per
   * vertex: the caller gives them per object.
   */
  skipObjectValues?: boolean;
}

/**
 * Decodes the chunk at `chunkKey`, or `undefined` if it is empty. One whose
 * files are damaged fails, and is told of (`tellDamaged`); so is one the
 * store lists and does not have, which reads as empty.
 */
export async function decodeChunk(
  ...args: Parameters<typeof decodeCells>
): Promise<DecodedChunk | undefined> {
  const [cells, , cell, signal] = args;
  const tell = (gone: boolean) => {
    if (cells.storeUrl !== undefined) {
      tellDamaged({ store: cells.storeUrl, level: cells.levelPath, cell, gone });
    }
  };
  try {
    const decoded = await decodeCells(...args);
    if (decoded === undefined) {
      const reader = await cells.reader("vertices");
      const at = cell.split(".").map(Number);
      if (
        reader?.array.nonemptyCells?.has(cell) &&
        !(await reader.isStored(at, signal))
      ) {
        tell(true);
      }
    }
    return decoded;
  } catch (e) {
    // (A read that failed has the server's status, or 0 for the network.)
    const read = typeof (e as { status?: unknown } | null)?.status === "number";
    if (!read && !signal.aborted) tell(false);
    throw e;
  }
}

async function decodeCells(
  cells: LevelCells,
  description: ZarrVectorsGeometryDescription,
  chunkKey: string,
  signal: AbortSignal,
  options: DecodeChunkOptions = {},
): Promise<DecodedChunk | undefined> {
  const { primitive, tangent } = KIND_CAPABILITIES[description.geometryKind];
  const { linksConvention, linkWidth, attributes } = description;
  const read = (path: string) => cells.readCell(path, chunkKey, signal);
  const vertexJson = (await cells.reader("vertices"))?.array.attributes;
  const step = fragmentStep({ attributes: vertexJson });
  const linksPath =
    primitive !== "points" &&
    linksConvention !== "implicit_sequential" &&
    // Its faces are with its vertices.
    step === undefined &&
    !(primitive === "triangles" && options.skipFaces)
      ? intraLinksPath(linkWidth)
      : undefined;
  // Every array is requested in one wave; nothing's address depends on another.
  const reads = {
    vertices: options.vertices ?? read("vertices"),
    fragments: read("vertex_fragments"),
    links: linksPath === undefined ? undefined : read(linksPath),
    attributes: options.skipAttributes
      ? Promise.resolve([])
      : Promise.all(
          attributes.map((a) =>
            a.objectValue !== undefined
              ? undefined
              : read(`vertex_attributes/${a.name}`),
          ),
        ),
    fragmentIds:
      description.hasObjects && !options.skipSegmentIds
        ? read(
            `fragment_attributes/${options.fragmentIdColumn ?? "segment_id"}`,
          )
        : undefined,
  };
  for (const p of Object.values(reads)) p?.catch(() => {});

  const vertexBytes = await reads.vertices;
  if (vertexBytes === undefined || vertexBytes.byteLength === 0)
    return undefined;
  const surface =
    step === undefined ? undefined : await decodeCell(vertexBytes, step);
  const vertexType = vertexJson!.dtype ?? "float32";
  const numVertices =
    surface !== undefined
      ? surface.positions.length / 3
      : vertexBytes.byteLength / (3 * ELEMENT_BYTES[vertexType as ElementType]);
  if (!Number.isInteger(numVertices)) {
    throw new Error(
      `vertices/${chunkKey} is not a whole number of ${vertexType} xyz rows`,
    );
  }
  const positions =
    surface?.positions ??
    decodeFloat32(vertexBytes, vertexType, numVertices * 3);
  const fragmentBytes = await reads.fragments;
  if (fragmentBytes === undefined) {
    throw new Error(`chunk ${chunkKey} has vertices but no vertex_fragments`);
  }
  const fragments = decodeFragments(fragmentBytes);

  let records: Uint32Array = new Uint32Array(0);
  if (linksPath !== undefined) {
    const bytes = await reads.links;
    if (bytes !== undefined && bytes.byteLength > 0) {
      const json = (await cells.reader(linksPath))!.array.attributes;
      const type = (json.dtype ?? "int64") as ElementType;
      const width = primitive === "triangles" ? linkWidth : 2;
      const count = bytes.byteLength / ELEMENT_BYTES[type];
      if (count % width !== 0) {
        throw new Error(
          `${linksPath}/${chunkKey} is not a whole number of records`,
        );
      }
      records = decodeIndices(bytes, type, count);
    }
  }

  let edges: Uint32Array = new Uint32Array(0);
  let faces: Uint32Array = new Uint32Array(0);
  let volumeCells: Uint32Array | undefined;
  const joinsPrevious =
    options.walkFlags &&
    primitive === "lines" &&
    tangent === "walk" &&
    linksConvention === "implicit_sequential"
      ? walkJoins(fragments, numVertices)
      : undefined;
  if (joinsPrevious !== undefined) {
    // Edges and tangents follow from the flags.
  } else if (primitive === "triangles" && description.element !== undefined) {
    volumeCells = records;
    faces = Uint32Array.from(boundaryTriangles(records, description.element));
  } else if (surface !== undefined) {
    if (!options.skipFaces) faces = surface.faces;
  } else if (primitive === "triangles") {
    faces = triangulate(records, linkWidth);
  } else if (primitive === "lines") {
    edges =
      linksConvention === "implicit_sequential"
        ? sequentialEdges(fragments)
        : linksConvention === "implicit_sequential_with_branches"
          ? branchedEdges(fragments, records, await options.relinkedChildren)
          : records;
  }
  const tangents = options.skipTangents || joinsPrevious !== undefined
    ? undefined
    : tangent === "walk"
      ? walkTangents(positions, fragments)
      : tangent === "edges"
        ? edgeTangents(positions, edges)
        : undefined;

  const attributeBytes = await reads.attributes;
  const decodedAttributes = await Promise.all(
    (options.skipAttributes ? [] : attributes).map(async (a, i) => {
      const bytes = attributeBytes[i];
      const count = numVertices * a.components;
      const path = `vertex_attributes/${a.name}`;
      // An object's value: filled in by whoever knows the objects.
      if (a.objectValue !== undefined) {
        return options.skipObjectValues
          ? new Float32Array(0)
          : new Float32Array(count).fill(NaN);
      }
      if (bytes === undefined) {
        // Not stored here: unknown, not zero (0 can be a real value or code).
        if ((await cells.reader(path)) === undefined) {
          warnOnce(
            `${cells.levelPath} has no vertex attribute ${a.name}; it reads ` +
              "as NaN there",
            cells.storeUrl,
          );
        }
        return new Float32Array(count).fill(NaN);
      }
      // Each level's own element type; a level may store it differently.
      const json = (await cells.reader(path))?.array.attributes;
      const type = (json ? attributeDtype({ attributes: json }) : a.dtype) as
        | ElementType
        | string;
      const width = isElementType(type)
        ? bytes.byteLength / (numVertices * ELEMENT_BYTES[type])
        : NaN;
      if (width !== a.components) {
        warnOnce(
          `${cells.levelPath}/${path} stores ${type} x${width} per vertex, ` +
            `not x${a.components}; it reads as NaN there`,
          cells.storeUrl,
        );
        return new Float32Array(count).fill(NaN);
      }
      return decodeFloat32(bytes, type as ElementType, count);
    }),
  );

  let segmentIds: Uint32Array | undefined;
  let fragmentIds: BigUint64Array | undefined;
  const idBytes = await reads.fragmentIds;
  if (idBytes !== undefined) {
    const column = `fragment_attributes/${options.fragmentIdColumn ?? "segment_id"}`;
    const json = (await cells.reader(column))?.array.attributes;
    const type = json?.dtype ?? "uint64";
    const count = isElementType(type)
      ? idBytes.byteLength / ELEMENT_BYTES[type]
      : NaN;
    // One value per fragment; a short column (an edit added fragments
    // without extending it) is left to the manifests.
    if (Number.isInteger(count) && count >= fragments.numFragments) {
      fragmentIds = decodeUint64(idBytes, type as ElementType, count).subarray(
        0,
        fragments.numFragments,
      );
    } else {
      warnOnce(
        `${cells.levelPath}/${column}: ${chunkKey} does not hold one ` +
          `${type} per fragment; objects there are found from the manifests`,
        cells.storeUrl,
      );
    }
  } else if (!description.hasObjects) {
    // No objects. A point is its own segment, so a pick selects one point; a
    // curve or surface fragment is one, at least within its chunk.
    segmentIds = new Uint32Array(numVertices * 2);
    const word = chunkKeyWord(chunkKey);
    if (primitive === "points") {
      for (let v = 0; v < numVertices; ++v) {
        segmentIds[2 * v] = v;
        segmentIds[2 * v + 1] = word;
      }
    } else {
      for (let f = 0; f < fragments.numFragments; ++f) {
        forEachFragmentVertex(fragments, f, (v) => {
          segmentIds![2 * v] = f;
          segmentIds![2 * v + 1] = word;
        });
      }
    }
  }

  return {
    numVertices,
    positions,
    fragments,
    edges,
    faces,
    ...(volumeCells !== undefined ? { cells: volumeCells } : {}),
    tangents,
    joinsPrevious,
    attributes: decodedAttributes,
    segmentIds,
    fragmentIds,
  };
}
