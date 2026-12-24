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
 * @file Worker-side assembly of one spatial chunk for the dense overview:
 * decode it, give every vertex its object's segment id, and bridge its curves
 * into neighbouring chunks.
 *
 * Bridging: a curve crossing a chunk face is stored as a cross-chunk link
 * between its last vertex on one side and its first on the other. The chunk
 * owning the link (holding its first endpoint) appends the far endpoint as a
 * "ghost" vertex and draws the bridging edge, so each bridge is drawn once.
 *
 * Ghost positions come from the neighbour's vertex cell. Cells are shared
 * through one cache, so a neighbour the view also draws is fetched once,
 * whichever needs it first. A neighbour the view does not draw is read by
 * row range instead, when its cell is uncompressed; but for a chunk only
 * slice views draw, such a neighbour lies off the plane (above or below
 * it), and its bridges are left out rather than read.
 */

import type { ZarrVectorsGeometryDescription } from "./base.js";
import type { DecodedChunk } from "./chunk_decode.js";
import { decodeChunk, joinedTangentInto } from "./chunk_decode.js";
import type { ElementType } from "./dtype.js";
import type { FragmentIndex } from "./fragment_index.js";
import {
  attributeDtype,
  decodeFloat32,
  ELEMENT_BYTES,
  isElementType,
} from "./dtype.js";
import type { DrawChunkData, PackObjectValues } from "./dense_pack.js";
import { packForDrawing } from "./dense_pack.js";
import { KIND_CAPABILITIES } from "./geometry_kind.js";
import { LevelCells } from "./level_cells.js";
import { boundaryTriangles, ELEMENT_WIDTH } from "./elements.js";
import { type CrossChunkLinkEndpoint, CrossChunkLinks } from "./links.js";
import {
  BLOCKS_PATH,
  readAllDenseManifests,
  SPANS_PATH,
} from "./dense_manifests.js";
import type { ManifestBlock } from "./object_manifest.js";
import { decodeObjectManifest } from "./object_manifest.js";
import {
  readObjectTable,
  readShaderObjectValues,
  SegmentIdIndex,
} from "./objects.js";
import type {
  ZarrVectorsLevel,
  ZarrVectorsStoreAccess,
} from "./store.js";
import {
  AsyncLru,
  mapConcurrent,
  DECODED_BUDGET,
  retryable,
  SHARED_SIGNAL,
  warnOnce,
} from "./util.js";

/**
 * For a catch that stands in a value for data that is unreadable: a read
 * that may work later (the network) is passed on, so the chunk fails and is
 * read again, instead of being kept without that data.
 */
function unlessRetryable<T>(value: T) {
  return (e: unknown): T => {
    if (retryable(e)) throw e;
    return value;
  };
}

/** One decoded chunk, ready to post to the frontend. */
export interface DenseChunkData {
  /** Vertices including ghosts. */
  numVertices: number;
  /** Vertices that belong to this chunk; only these get node circles. */
  numOwnVertices: number;
  positions: Float32Array;
  /** Two uint32 per vertex: the segment id, low word first. */
  segmentIds: Uint32Array;
  /** Line segments as vertex index pairs, bridges included. */
  edges: Uint32Array;
  /** A mesh's triangles, three vertex indices each (drawn in cross-sections as where they cross the section). */
  faces: Uint32Array;
  /** Per exposed attribute (`components` floats per vertex), then the tangent. */
  attributes: Float32Array[];
  /**
   * Bridges and face corners left out because their neighbour was not at
   * hand (`sliceOnly`); a 3-D view needs them.
   */
  ghostsLeftOut?: number;
  /**
   * For drawing (`forDrawing`), where the chunk's curves are runs of rows:
   * per own vertex, 1 where an edge joins it to the vertex before. `edges`
   * then holds only the bridges (and the joints between a curve's fragments), and `attributes` no tangent; the ghosts'
   * tangents are in `ghostTangents`.
   */
  joinsPrevious?: Uint8Array;
  /** With `joinsPrevious`: three floats per ghost (vertex `numOwnVertices` on). */
  ghostTangents?: Float32Array;
}

/**
 * Raw vertex cells, by pipeline and cell, shared by chunks and ghosts;
 * charged to the worker's one budget for the data it keeps.
 */
const vertexCells = new AsyncLru<Uint8Array | undefined>(
  Infinity,
  Infinity,
  (b) => b?.byteLength ?? 0,
  DECODED_BUDGET,
);
let nextPipelineId = 0;

/**
 * A neighbour's attribute cells, decoded, for the corners of faces reaching
 * into it (read again when that chunk is drawn too, so kept a while);
 * charged to the same budget.
 */
const neighbourAttributes = new AsyncLru<Float32Array | undefined>(
  Infinity,
  Infinity,
  (a) => a?.byteLength ?? 0,
  DECODED_BUDGET,
);

/**
 * Caps the raw vertex cells kept between reads, within the worker's
 * budget (`setDecodedCacheBytes`). A worker that keeps its own decoded copy
 * of what it needs can make this small.
 */
export function setVertexCellCacheBytes(bytes: number): void {
  vertexCells.setMaxSize(bytes);
}

/** What a level's manifests say about one chunk. */
interface ChunkOwners {
  /** Segment id per fragment. */
  ids: BigUint64Array;
  /**
   * Fragments of one curve that follow one another within the chunk, as an
   * edit leaves them: nothing else in the store says they are joined.
   */
  runs: number[][];
}

/**
 * Segment id per fragment of each chunk, by inverting a level's manifests.
 * Needed for stores without `fragment_attributes/segment_id`, which
 * zarr-vectors-py's own writers do not write.
 */
async function fragmentOwners(
  access: ZarrVectorsStoreAccess,
  cells: LevelCells,
  level: ZarrVectorsLevel,
  curves: boolean,
): Promise<Map<string, ChunkOwners> | undefined> {
  const table = await readObjectTable(access, level.path);
  if (table === undefined) return undefined;
  let manifestsByRow: ManifestBlock[][];
  if (table.dense) {
    const [spans, blocks] = await Promise.all([
      cells.reader(SPANS_PATH),
      cells.reader(BLOCKS_PATH),
    ]);
    if (spans === undefined || blocks === undefined) return undefined;
    manifestsByRow = await readAllDenseManifests(spans, blocks, table.numObjects);
  } else {
    const manifests = await cells.reader("object_index/manifests");
    if (manifests === undefined) return undefined;
    const rows = await manifests.readVlenRows(0, table.numObjects);
    manifestsByRow = rows.map((blob) =>
      blob === undefined ? [] : decodeObjectManifest(blob, 3),
    );
  }
  const owners = new Map<string, { ids: bigint[]; runs: number[][] }>();
  manifestsByRow.forEach((manifest, row) => {
    // The curve's fragments since it last came into the chunk it is in.
    let run: number[] = [];
    let runKey: string | undefined;
    for (const { chunkCoords, fragmentRef: ref } of manifest) {
      const key = chunkCoords.join(".");
      let chunk = owners.get(key);
      if (chunk === undefined) owners.set(key, (chunk = { ids: [], runs: [] }));
      const fragments =
        ref.mode === "single"
          ? [ref.fragmentIndex]
          : ref.mode === "range"
            ? Array.from({ length: ref.count }, (_, i) => ref.start + i)
            : Array.from(ref.indices);
      for (const f of fragments) chunk.ids[f] = table.segmentIds[row];
      if (!curves) continue;
      if (key !== runKey) {
        run = [];
        runKey = key;
      }
      const before = run.length;
      for (const f of fragments) run.push(f);
      if (before < 2 && run.length >= 2) chunk.runs.push(run);
    }
  });
  return new Map(
    [...owners].map(([key, { ids, runs }]) => [
      key,
      { ids: BigUint64Array.from(ids, (id) => id ?? 0xffffffffffffffffn), runs },
    ]),
  );
}

/** `edges`, then one from each fragment of a run to the next that has rows. */
function withRunEdges(
  edges: Uint32Array,
  fragments: FragmentIndex,
  runs: readonly number[][],
): Uint32Array {
  const joints: number[] = [];
  for (const run of runs) {
    let last: number | undefined;
    for (const f of run) {
      const count = f < fragments.numFragments ? fragments.rowCount(f) : 0;
      if (count === 0) continue;
      const rows = fragments.isRange(f) ? undefined : fragments.indices(f);
      const start = rows === undefined ? fragments.range(f).start : rows[0];
      if (last !== undefined) joints.push(last, start);
      last = rows === undefined ? start + count - 1 : rows[count - 1];
    }
  }
  if (joints.length === 0) return edges;
  const out = new Uint32Array(edges.length + joints.length);
  out.set(edges);
  out.set(joints, edges.length);
  return out;
}

/**
 * Starts reading the object values {@link fillObjectValues} will put on
 * vertices, so they are at hand when the first object's geometry is.
 */
export function prefetchObjectValues(
  access: ZarrVectorsStoreAccess,
  description: ZarrVectorsGeometryDescription,
) {
  const wanted = description.attributes.flatMap((a) =>
    a.objectValue !== undefined ? [a.objectValue] : [],
  );
  if (wanted.length === 0 || description.objectValuesPath === undefined) return;
  readShaderObjectValues(access, description.objectValuesPath, wanted).catch(
    () => {},
  );
}

/**
 * Sets each vertex's object values (`obj_<name>`, `obj_group`) from the
 * object it belongs to: `segmentIds` holds two uint32 per vertex. Only those
 * in `used` (attribute ids), when given; the others stay as they are (NaN).
 */
export async function fillObjectValues(
  access: ZarrVectorsStoreAccess,
  description: ZarrVectorsGeometryDescription,
  attributes: Float32Array[],
  segmentIds: Uint32Array,
  numVertices: number,
  used?: ReadonlySet<string>,
) {
  const slots = description.attributes.flatMap((a, i) =>
    a.objectValue !== undefined &&
    i < attributes.length &&
    (used === undefined || used.has(a.id))
      ? [i]
      : [],
  );
  if (slots.length === 0 || description.objectValuesPath === undefined) return;
  const objects = await readShaderObjectValues(
    access,
    description.objectValuesPath,
    slots.map((i) => description.attributes[i].objectValue!),
  ).catch((e) => {
    if (retryable(e)) throw e;
    warnOnce(
      "object values could not be read " +
        `(${e instanceof Error ? e.message : e}); shown as no value (NaN)`,
      access.url,
    );
    return undefined;
  });
  if (objects === undefined) {
    // Not 0, which looks like data: no value.
    for (const slot of slots) attributes[slot].fill(NaN, 0, numVertices);
    return;
  }
  let lastLo = -1;
  let lastHi = -1;
  let row: number | undefined;
  for (let v = 0; v < numVertices; ++v) {
    const lo = segmentIds[2 * v];
    const hi = segmentIds[2 * v + 1];
    if (lo !== lastLo || hi !== lastHi) {
      lastLo = lo;
      lastHi = hi;
      row = objects.rowOf(BigInt(lo) | (BigInt(hi) << 32n));
    }
    slots.forEach((slot, k) => {
      attributes[slot][v] = row === undefined ? NaN : objects.values[k][row];
    });
  }
}

/** The id of a fragment no object claims. */
const NO_OBJECT = 0xffffffffffffffffn;

export interface Ghost {
  /** The local vertex the bridge starts from. */
  host: number;
  chunkKey: string;
  vertex: number;
  /** Whether the host comes first in the curve's walk. */
  hostIsPredecessor: boolean;
  /** A corner of a face reaching into another chunk, not the end of a bridge (no edge). */
  corner?: boolean;
}

/** Where a level's fragments say which object they belong to (`LevelPipeline.idMode`). */
interface IdMode {
  mode: "direct" | "object_id" | "manifests";
  /** `object_id`: the segment id a value of that column stands for. */
  idOf?: (value: bigint) => bigint;
}

export class LevelPipeline {
  private cells: LevelCells;
  private links: CrossChunkLinks | undefined;
  private owners: Promise<Map<string, ChunkOwners> | undefined> | undefined;
  private mode: Promise<IdMode> | undefined;
  private id = nextPipelineId++;

  /**
   * `isRequested` says whether the view also wants the chunk at a cell, so a
   * ghost read of it can fetch the whole cell for that chunk to reuse.
   * `objectValues` are the object values (attribute ids) to read and put on
   * vertices, when not all of them: those a shader reads.
   */
  constructor(
    private access: ZarrVectorsStoreAccess,
    private description: ZarrVectorsGeometryDescription,
    private level: ZarrVectorsLevel,
    private isRequested: (chunk: readonly number[]) => boolean = () => false,
    private objectValues?: ReadonlySet<string>,
  ) {
    this.cells = LevelCells.forLevel(access, level, description);
    // Lines bridge to their neighbours' vertices; a mesh's faces reach them.
    if (KIND_CAPABILITIES[description.geometryKind].primitive !== "points") {
      this.links = new CrossChunkLinks({
        cells: this.cells,
        listDirectories: (path) =>
          access.listDirectories(`${level.path}/${path}`),
        warn: (message: string) => warnOnce(message, access.url),
      });
    }
  }

  /**
   * The raw vertex cell at `chunkKey`, fetched once for every reader, and
   * not at all once every reader waiting for it has given up (`signal`).
   */
  private vertexCell(chunkKey: string, signal: AbortSignal | undefined) {
    return vertexCells.getShared(`${this.id}|${chunkKey}`, signal, (shared) =>
      this.cells.readCell("vertices", chunkKey, shared),
    );
  }

  private get vertexType(): ElementType {
    return this.level.arrays.vertices.attributes?.dtype ?? "float32";
  }

  /**
   * How this level's fragments find their objects, decided once for the
   * level rather than guessed per value:
   * - `direct`: the store's ids are its rows (no id column, or one that is
   *   the identity), so a stored `segment_id` is both and is used as is;
   * - `object_id`: the level has `fragment_attributes/object_id`, which maps
   *   through the object table. Preferred to `segment_id` even where both
   *   would do: an edit that gives a fragment to another object rewrites
   *   this column and leaves that one;
   * - `manifests`: neither; a `segment_id` column could hold ids or rows
   *   (zarr-vectors-tools writes rows where a coarsener needs them), so the
   *   manifests, which are never ambiguous, say.
   */
  private idMode(): Promise<IdMode> {
    if (this.mode !== undefined) return this.mode;
    const promise = (async (): Promise<IdMode> => {
      const table = await readObjectTable(this.access, this.level.path).catch(
        unlessRetryable(undefined),
      );
      if (table === undefined) return { mode: "direct" };
      const byObjectId = async (segmentIds?: BigUint64Array): Promise<IdMode | undefined> => {
        const column = await this.cells.reader("fragment_attributes/object_id");
        if (column === undefined) return undefined;
        // zarr-vectors-py writes the object's id (int64), zarr-vectors-tools its row (uint64).
        const index =
          column.array.attributes.dtype === "int64" && table.objectIds !== undefined
            ? new SegmentIdIndex(table.objectIds)
            : undefined;
        const rows = BigInt(table.numObjects);
        const idOf = (value: bigint) => {
          const row = index === undefined ? (value < rows ? Number(value) : undefined) : index.rowOf(value);
          // Not a row: the fragment has no object (-1), or several (-2).
          if (row === undefined) return NO_OBJECT;
          return segmentIds === undefined ? BigInt(row) : segmentIds[row];
        };
        return { mode: "object_id", idOf };
      };
      // Without a `segment_id` column the manifests answer.
      const direct = async (): Promise<IdMode> =>
        (this.level.arrays.fragmentSegmentIds === undefined ? undefined : await byObjectId()) ?? {
          mode: "direct",
        };
      if (table.idSource === "row") return direct();
      const ids = table.segmentIds;
      let identity = true;
      for (let i = 0; i < ids.length && identity; ++i) {
        identity = ids[i] === BigInt(i);
      }
      if (identity) return direct();
      return (await byObjectId(ids)) ?? { mode: "manifests" };
    })();
    // Decided again by the next chunk when the network failed it.
    this.mode = promise;
    promise.catch(() => {
      if (this.mode === promise) this.mode = undefined;
    });
    return promise;
  }

  private fragmentOwners() {
    if (this.owners === undefined) {
      const { geometryKind, linksConvention } = this.description;
      const promise = fragmentOwners(
        this.access,
        this.cells,
        this.level,
        KIND_CAPABILITIES[geometryKind].primitive === "lines" &&
          linksConvention === "implicit_sequential",
      );
      this.owners = promise;
      promise.catch((e) => {
        if (this.owners === promise) this.owners = undefined;
        // A network failure fails the chunk instead (read again later).
        if (retryable(e)) return;
        warnOnce(
          "could not map fragments to objects " +
            `(${e instanceof Error ? e.message : e}); objects are coloured per chunk`,
          this.access.url,
        );
      });
    }
    return this.owners;
  }

  /**
   * The chunk's vertices (rows) that links join to other fragments, here or
   * in a neighbouring chunk, with how many links each: where a line goes on
   * past the end of one of its fragments (a one-vertex fragment can have a
   * link in and one out).
   */
  async linkedVertices(chunk: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (this.links === undefined) return out;
    const local = (coords: readonly number[]) => coords.every((c, d) => c === chunk[d]);
    for (const { endpoints } of await this.links.linksTouching(chunk)) {
      for (const e of endpoints) if (local(e.chunkCoords)) out.set(e.vertexIndex, (out.get(e.vertexIndex) ?? 0) + 1);
    }
    return out;
  }

  /**
   * The chunk at spatial cell `chunk`, or `undefined` if it is empty.
   *
   * `bridges: false` leaves out the segments that cross into neighbouring
   * chunks, and so every read of a neighbour's vertices: a tool testing a
   * region against the chunks it touches reads those chunks alone.  Linked
   * skeletons keep their links, which define their segments.
   *
   * `sliceOnly: true` (only cross-sections draw the chunk) keeps the bridges
   * and face corners into neighbours whose vertex cell is cached, being
   * read, or drawn by the view, and leaves out the rest, which lie off the
   * plane: reading them would cost more than the chunk itself.
   *
   * `neighboursAtHand: true` does the same for a chunk a 3-D view draws:
   * there a neighbour no one draws at this level is drawn at a coarser one
   * (or is out of view), and reading the rows its bridges end on can cost
   * most of a big cell, for one segment each.
   *
   * `forDrawing: true` puts no object values on vertices (they go per
   * object, {@link packForDrawing}) and, where the curves are runs of rows,
   * gives `joinsPrevious` in place of their edges and tangents.
   */
  async download(
    chunk: number[],
    signal: AbortSignal,
    options: {
      bridges?: boolean;
      sliceOnly?: boolean;
      neighboursAtHand?: boolean;
      forDrawing?: boolean;
    } = {},
  ): Promise<DenseChunkData | undefined> {
    const { description } = this;
    const chunkKey = chunk.join(".");
    if (!(await this.cells.mayHaveCell("vertices", chunkKey))) return undefined;
    const isLocal = (coords: readonly number[]) =>
      coords.every((c, d) => c === chunk[d]);
    // In "linked" skeletons a cross-chunk link replaces its child's implied
    // parent, so the child's chunk needs the links it does not own.
    const linked = description.skeletonLayout === "linked";
    // A volume mesh's surface here needs every cell with a corner here, wherever the cell is stored.
    const element = description.element;
    const linksPromise =
      this.links === undefined || (options.bridges === false && !linked)
        ? Promise.resolve([])
        : linked || element !== undefined
          ? this.links.linksTouching(chunk)
          : this.links.linksOwnedBy(chunk);
    linksPromise.catch(() => {});
    // Worked out while the chunk's cells are read.
    const relinkedChildren = linked
      ? linksPromise.then((records) => {
          const out = new Set<number>();
          for (const { endpoints } of records) {
            const [child, parent] = endpoints;
            if (isLocal(child.chunkCoords) && !isLocal(parent.chunkCoords)) {
              out.add(child.vertexIndex);
            }
          }
          return out;
        })
      : undefined;
    const { mode, idOf: idOfValue }: IdMode = description.hasObjects
      ? await this.idMode()
      : { mode: "direct" };
    const [decodedHere, links] = await Promise.all([
      decodeChunk(this.cells, description, chunkKey, signal, {
        relinkedChildren,
        // A mesh's faces draw its outline on cross-sections.
        skipFaces: false,
        vertices: this.vertexCell(chunkKey, signal),
        skipSegmentIds: mode === "manifests",
        fragmentIdColumn: mode === "object_id" ? "object_id" : "segment_id",
        walkFlags: options.forDrawing,
        skipObjectValues: options.forDrawing,
      }),
      linksPromise,
    ]);
    if (decodedHere === undefined) return undefined;
    let decoded: DecodedChunk = decodedHere;

    let { segmentIds } = decoded;
    if (segmentIds === undefined) {
      // A row in no fragment belongs to no object.
      const ids = new Uint32Array(decoded.numVertices * 2).fill(0xffffffff);
      const stored = decoded.fragmentIds;
      let idOf: (f: number) => bigint;
      if (stored !== undefined && mode === "direct") {
        idOf = (f) => stored[f];
      } else if (stored !== undefined && idOfValue !== undefined) {
        idOf = (f) => idOfValue(stored[f]);
      } else {
        const owners = await this.fragmentOwners().catch(
          unlessRetryable(undefined),
        );
        const chunkOwners = owners?.get(chunkKey);
        // Without the manifests (warned), colour per fragment in the chunk;
        // a fragment no object claims is no object.
        idOf =
          owners === undefined
            ? (f) => BigInt(f)
            : (f) => chunkOwners?.ids[f] ?? NO_OBJECT;
        if (chunkOwners !== undefined && chunkOwners.runs.length > 0) {
          const edges = withRunEdges(decoded.edges, decoded.fragments, chunkOwners.runs);
          decoded = { ...decoded, edges };
        }
      }
      const { fragments } = decoded;
      for (let f = 0; f < fragments.numFragments; ++f) {
        const id = idOf(f);
        const lo = Number(id & 0xffffffffn);
        const hi = Number(id >> 32n);
        if (fragments.isRange(f)) {
          const { start, count } = fragments.range(f);
          for (let v = start; v < start + count; ++v) {
            ids[2 * v] = lo;
            ids[2 * v + 1] = hi;
          }
        } else {
          for (const v of fragments.indices(f)) {
            ids[2 * v] = lo;
            ids[2 * v + 1] = hi;
          }
        }
      }
      segmentIds = ids;
    }

    const ghosts: Ghost[] = [];
    // Faces with corners in other chunks: those corners as ghosts (one per
    // vertex), placed where the neighbour has them, carrying a local
    // corner's segment and values; ghosts are written as -1 - index.
    let crossFaces: number[] = [];
    const cornerGhosts = new Map<string, number>();
    // A record's corners: local vertices as they are, the others as ghosts (one per vertex, -1 - index), each
    // carrying the segment and values of a local corner (`host`).
    const cornersOf = (endpoints: readonly CrossChunkLinkEndpoint[], host: number) =>
      endpoints.map((e) => {
        if (isLocal(e.chunkCoords)) return e.vertexIndex;
        const chunkKey = e.chunkCoords.join(".");
        const key = `${chunkKey}:${e.vertexIndex}`;
        let g = cornerGhosts.get(key);
        if (g === undefined) {
          g = ghosts.length;
          cornerGhosts.set(key, g);
          ghosts.push({ host, chunkKey, vertex: e.vertexIndex, hostIsPredecessor: true, corner: true });
        }
        return -1 - g;
      });
    // Each record (a face or a cell) with a local corner, as its corners.
    const crossRecords = (width: number) => {
      const out: number[] = [];
      for (const { endpoints } of links) {
        if (endpoints.length !== width) continue;
        const local = endpoints.find((e) => isLocal(e.chunkCoords));
        if (local === undefined || local.vertexIndex >= decoded.numVertices) continue;
        out.push(...cornersOf(endpoints, local.vertexIndex));
      }
      return out;
    };
    if (element === undefined) {
      crossFaces = crossRecords(3);
    } else {
      // A volume mesh: the boundary of the chunk's cells and of those reaching into it, each face drawn by the
      // lowest chunk among its corners, which holds every cell that shares it (two cells share a face only
      // where their corners are), so it is drawn once, and only where no cell is on its other side.
      const across = crossRecords(ELEMENT_WIDTH[element]);
      const cells = decoded.cells === undefined ? across : [...decoded.cells, ...across];
      const ghostAt = (c: number) => ghosts[-1 - c];
      const chunkOf = (c: number): readonly number[] => (c >= 0 ? chunk : ghostAt(c).chunkKey.split(".").map(Number));
      const keyOf = (c: number) => (c >= 0 ? `${chunkKey}:${c}` : `${ghostAt(c).chunkKey}:${ghostAt(c).vertex}`);
      const lower = (a: readonly number[], b: readonly number[]) => {
        for (let d = 0; d < a.length; ++d) if (a[d] !== b[d]) return a[d] < b[d];
        return false;
      };
      // This chunk is the lowest among the face's corners: one of them is here, none lower.
      const drawnHere = (corners: readonly number[]) => corners.some((c) => c >= 0) && !corners.some((c) => lower(chunkOf(c), chunk));
      crossFaces = boundaryTriangles(cells, element, keyOf, drawnHere);
      decoded = { ...decoded, faces: new Uint32Array(0) };
    }
    for (const { endpoints } of links) {
      if (endpoints.length !== 2) continue;
      const [a, b] = endpoints;
      const aLocal = isLocal(a.chunkCoords);
      if (aLocal === isLocal(b.chunkCoords)) continue;
      if (linked && !aLocal) continue; // drawn by the child's chunk
      const [host, far] = aLocal ? [a, b] : [b, a];
      if (host.vertexIndex >= decoded.numVertices) continue;
      ghosts.push({
        host: host.vertexIndex,
        chunkKey: far.chunkCoords.join("."),
        vertex: far.vertexIndex,
        hostIsPredecessor: aLocal,
      });
    }
    // Decided once per neighbour, before any of their reads start.
    const atHand = new Map<string, boolean>();
    const include = options.sliceOnly || options.neighboursAtHand
      ? (key: string) => {
          let ok = atHand.get(key);
          if (ok === undefined) atHand.set(key, (ok = this.atHand(key)));
          return ok;
        }
      : () => true;
    const [ghostPositions, cornerValues] = await Promise.all([
      this.ghostPositions(ghosts, signal, include),
      this.cornerValues(ghosts, include),
    ]);
    if (!options.forDrawing) {
      await fillObjectValues(
        this.access,
        description,
        decoded.attributes,
        segmentIds,
        decoded.numVertices,
        this.objectValues,
      );
    }
    const out = assembleChunk(
      decoded,
      segmentIds,
      ghosts,
      ghostPositions,
      crossFaces,
      cornerValues,
    );
    const leftOut = ghosts.filter((g) => !include(g.chunkKey)).length;
    if (leftOut > 0) out.ghostsLeftOut = leftOut;
    return out;
  }

  /**
   * The chunk at spatial cell `chunk` as the dense layer draws it
   * ({@link packForDrawing}), or `undefined` if it is empty: positions and
   * a word per vertex, its objects' ids and the object values the shader
   * reads once per object.
   */
  async downloadForDrawing(
    chunk: number[],
    signal: AbortSignal,
    options: { sliceOnly?: boolean; neighboursAtHand?: boolean } = {},
  ): Promise<DrawChunkData | undefined> {
    const data = await this.download(chunk, signal, {
      ...options,
      forDrawing: true,
    });
    if (data === undefined) return undefined;
    return packForDrawing(data, this.description, await this.drawnObjectValues());
  }

  /** The object values the shader reads, per object row, as read once per store. */
  private async drawnObjectValues(): Promise<PackObjectValues | undefined> {
    const { description } = this;
    const wanted = description.attributes.filter(
      (a) =>
        a.objectValue !== undefined &&
        (this.objectValues === undefined || this.objectValues.has(a.id)),
    );
    if (wanted.length === 0 || description.objectValuesPath === undefined) {
      return undefined;
    }
    const values = await readShaderObjectValues(
      this.access,
      description.objectValuesPath,
      wanted.map((a) => a.objectValue!),
    ).catch((e) => {
      if (retryable(e)) throw e;
      warnOnce(
        "object values could not be read " +
          `(${e instanceof Error ? e.message : e}); shown as no value (NaN)`,
        this.access.url,
      );
      return undefined;
    });
    return { ids: wanted.map((a) => a.id), values };
  }

  /**
   * The values of the corner ghosts (faces reaching into another chunk) as
   * that chunk stores them, per ghost and attribute (undefined where the
   * host's are kept: bridges, object values, unreadable cells), so another
   * surface kept as an attribute (`coords_inflated`) joins up across chunks.
   */
  private async cornerValues(
    ghosts: readonly Ghost[],
    include: (chunkKey: string) => boolean,
  ): Promise<(Float32Array | undefined)[][]> {
    const out: (Float32Array | undefined)[][] = ghosts.map(() => []);
    const attributes = this.description.attributes;
    if (attributes.length === 0) return out;
    const keys = [
      ...new Set(ghosts.filter((g) => g.corner).map((g) => g.chunkKey)),
    ].filter(include);
    await mapConcurrent(keys, 8, async (key) => {
      await Promise.all(
        attributes.map(async (a, i) => {
          if (a.objectValue !== undefined) return;
          const path = `vertex_attributes/${a.name}`;
          const values = await neighbourAttributes
            .get(`${this.id}|${path}|${key}`, async () => {
              // Shared: the cached cell outlives this request.
              const bytes = await this.cells.readCell(path, key, SHARED_SIGNAL);
              if (bytes === undefined) return undefined;
              const json = (await this.cells.reader(path))?.array.attributes;
              const type = json ? attributeDtype({ attributes: json }) : a.dtype;
              if (!isElementType(type)) return undefined;
              const count = Math.floor(bytes.byteLength / ELEMENT_BYTES[type]);
              return decodeFloat32(bytes, type, count);
            })
            .catch(unlessRetryable(undefined));
          if (values === undefined) return;
          ghosts.forEach((g, gi) => {
            if (!g.corner || g.chunkKey !== key) return;
            const start = g.vertex * a.components;
            if (start + a.components <= values.length) {
              out[gi][i] = values.subarray(start, start + a.components);
            }
          });
        }),
      );
    });
    return out;
  }

  /**
   * Whether the vertex cell at `chunkKey` is at hand: cached, being read, or
   * in a chunk the view draws (so read anyway).
   */
  private atHand(chunkKey: string): boolean {
    return (
      vertexCells.peek(`${this.id}|${chunkKey}`) !== undefined ||
      this.isRequested(chunkKey.split(".").map(Number))
    );
  }

  /**
   * Positions of the requested neighbour vertices (NaN where unreadable, or
   * in a chunk not to `include`).
   */
  private async ghostPositions(
    ghosts: readonly Ghost[],
    signal: AbortSignal,
    include: (chunkKey: string) => boolean,
  ): Promise<Float32Array> {
    const out = new Float32Array(ghosts.length * 3).fill(Number.NaN);
    const byChunk = new Map<string, number[]>();
    ghosts.forEach((g, i) => {
      if (!include(g.chunkKey)) return;
      let list = byChunk.get(g.chunkKey);
      if (list === undefined) byChunk.set(g.chunkKey, (list = []));
      list.push(i);
    });
    const type = this.vertexType;
    await mapConcurrent([...byChunk], 8, async ([key, indices]) => {
      const wanted = [...new Set(indices.map((i) => ghosts[i].vertex))].sort(
        (x, y) => x - y,
      );
      // The whole cell when it is cached or in flight, or when the view will
      // draw that chunk anyway; otherwise only the rows needed, if possible.
      let whole = vertexCells.peek(`${this.id}|${key}`);
      if (whole === undefined && this.isRequested(key.split(".").map(Number))) {
        whole = this.vertexCell(key, signal);
      } else if (whole !== undefined) {
        whole = this.vertexCell(key, signal);
      }
      const found = await this.cells.vertexRows(
        key,
        type,
        whole === undefined ? wanted : [],
        signal,
        () => this.vertexCell(key, signal),
      );
      if (whole !== undefined) {
        const bytes = await whole.catch(unlessRetryable(undefined));
        if (bytes !== undefined) {
          const all = decodeFloat32(
            bytes,
            type,
            bytes.byteLength / ELEMENT_BYTES[type],
          );
          for (const v of wanted) {
            if (3 * v + 3 <= all.length) {
              found.set(v, all.subarray(3 * v, 3 * v + 3));
            }
          }
        }
      }
      for (const i of indices) {
        const p = found.get(ghosts[i].vertex);
        if (p !== undefined) out.set(p, 3 * i);
      }
    });
    return out;
  }
}

/**
 * The final chunk arrays, one allocation each: the decoded vertices, then a
 * ghost per bridge (or corner of a face reaching into another chunk)
 * carrying its host's segment id and attributes, with a tangent along the
 * bridge in the curve's walk direction; the faces, then those reaching
 * across (`crossFaces`, ghosts as -1 - index), where every corner was found.
 *
 * With no ghosts to append, the decoded arrays are used as they are; only
 * the positions are copied, as they view the vertex cell kept for
 * neighbours, and the chunk's arrays are handed over to the frontend.
 */
export function assembleChunk(
  decoded: DecodedChunk,
  segmentIds: Uint32Array,
  ghosts: readonly Ghost[],
  ghostPositions: Float32Array,
  crossFaces: readonly number[] = [],
  cornerValues: readonly (Float32Array | undefined)[][] = [],
): DenseChunkData {
  const own = decoded.numVertices;
  const kept = ghosts
    .map((g, i) => ({ ...g, i }))
    .filter((g) => !Number.isNaN(ghostPositions[3 * g.i]));
  const { joinsPrevious } = decoded;
  if (kept.length === 0) {
    const attributes = [...decoded.attributes];
    if (decoded.tangents !== undefined) attributes.push(decoded.tangents);
    return {
      numVertices: own,
      numOwnVertices: own,
      positions: decoded.positions.slice(0, own * 3),
      segmentIds:
        segmentIds.length === own * 2 ? segmentIds : segmentIds.slice(0, own * 2),
      edges: decoded.edges,
      faces: withCrossFaces(decoded.faces, crossFaces, new Int32Array(ghosts.length).fill(-1)),
      attributes,
      ...(joinsPrevious === undefined
        ? {}
        : { joinsPrevious, ghostTangents: new Float32Array(0) }),
    };
  }
  const total = own + kept.length;
  const row = new Int32Array(ghosts.length).fill(-1);
  kept.forEach((g, k) => (row[g.i] = own + k));
  const positions = new Float32Array(total * 3);
  positions.set(decoded.positions.subarray(0, own * 3));
  const ids = new Uint32Array(total * 2);
  ids.set(segmentIds.subarray(0, own * 2));
  const bridges = kept.filter((g) => !g.corner).length;
  const edges = new Uint32Array(decoded.edges.length + bridges * 2);
  edges.set(decoded.edges);
  let edgeAt = decoded.edges.length;
  const sources = [...decoded.attributes];
  if (decoded.tangents !== undefined) sources.push(decoded.tangents);
  const widths = sources.map((src) => (own === 0 ? 1 : src.length / own));
  const attributes = sources.map((src, i) => {
    const out = new Float32Array(total * widths[i]);
    out.set(src);
    return out;
  });
  const tangentIndex = decoded.tangents === undefined ? -1 : sources.length - 1;
  const ghostTangents =
    joinsPrevious === undefined ? undefined : new Float32Array(kept.length * 3);
  kept.forEach((g, k) => {
    const v = own + k;
    positions.set(ghostPositions.subarray(3 * g.i, 3 * g.i + 3), 3 * v);
    ids[2 * v] = ids[2 * g.host];
    ids[2 * v + 1] = ids[2 * g.host + 1];
    if (!g.corner) {
      edges[edgeAt++] = g.host;
      edges[edgeAt++] = v;
    }
    if (ghostTangents !== undefined) {
      // As below, the host's own derived from the flags.
      const sign = g.hostIsPredecessor ? 1 : -1;
      const d = [0, 1, 2].map(
        (j) => sign * (positions[3 * v + j] - positions[3 * g.host + j]),
      );
      const norm = Math.hypot(d[0], d[1], d[2]);
      if (norm > 0) {
        for (let j = 0; j < 3; ++j) ghostTangents[3 * k + j] = d[j] / norm;
      } else {
        joinedTangentInto(ghostTangents, k, positions, joinsPrevious!, g.host);
      }
    }
    attributes.forEach((out, i) => {
      const width = widths[i];
      if (i !== tangentIndex) {
        const own = cornerValues[g.i]?.[i];
        if (own !== undefined && own.length === width) out.set(own, v * width);
        else out.copyWithin(v * width, g.host * width, (g.host + 1) * width);
        return;
      }
      // Along the bridge, in walk order, so interpolating from the host's
      // tangent never passes through zero.
      const sign = g.hostIsPredecessor ? 1 : -1;
      const d = [0, 1, 2].map(
        (j) => sign * (positions[3 * v + j] - positions[3 * g.host + j]),
      );
      const norm = Math.hypot(d[0], d[1], d[2]);
      for (let j = 0; j < 3; ++j) {
        out[3 * v + j] = norm > 0 ? d[j] / norm : out[3 * g.host + j];
      }
    });
  });
  return {
    numVertices: total,
    numOwnVertices: own,
    positions,
    segmentIds: ids,
    edges,
    faces: withCrossFaces(decoded.faces, crossFaces, row),
    attributes,
    ...(joinsPrevious === undefined ? {} : { joinsPrevious, ghostTangents }),
  };
}

/**
 * The chunk's faces, then those reaching across (`crossFaces`, ghosts as
 * -1 - index, `row` the vertex each ghost became, -1 if dropped) whose
 * every corner was found.
 */
function withCrossFaces(
  faces: Uint32Array,
  crossFaces: readonly number[],
  row: Int32Array,
): Uint32Array {
  if (crossFaces.length === 0) return faces;
  const across: number[] = [];
  for (let f = 0; f + 3 <= crossFaces.length; f += 3) {
    const corners = [0, 1, 2].map((k) => {
      const c = crossFaces[f + k];
      return c >= 0 ? c : row[-1 - c];
    });
    if (corners.every((c) => c >= 0)) across.push(...corners);
  }
  const out = new Uint32Array(faces.length + across.length);
  out.set(faces);
  out.set(across, faces.length);
  return out;
}
