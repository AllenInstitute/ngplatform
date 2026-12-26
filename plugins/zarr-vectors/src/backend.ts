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
 * @file Chunk-worker side of the zarr-vectors datasource: spatial chunks for
 * the dense layer, whole objects for Neuroglancer's own skeleton and mesh
 * layers, and the render-layer backend that decides which chunks to load.
 */

import type { Chunk, ChunkSource } from "neuroglancer/unstable/chunk_manager/backend.js";
import {
  WithParameters,
  withChunkManager,
} from "neuroglancer/unstable/chunk_manager/backend.js";
import { ChunkPriorityTier, ChunkState } from "neuroglancer/unstable/chunk_manager/base.js";
import type { ZarrVectorsChunkSpecification } from "./base.js";
import {
  ZARR_VECTORS_DENSE_RENDER_LAYER_RPC_ID,
  ZARR_VECTORS_DENSE_RENDER_LAYER_UPDATE_SOURCES_RPC_ID,
  ZarrVectorsGeometryChunkSourceParameters,
  ZarrVectorsMeshSourceParameters,
  ZarrVectorsObjectSkeletonSourceParameters,
  ZARR_VECTORS_RELOAD_STORE_RPC_ID,
  ZARR_VECTORS_SEED_OBJECT_TABLE_RPC_ID,
  ZARR_VECTORS_SHADER_VALUES_RPC_ID,
  ZARR_VECTORS_WARNING_RPC_ID,
} from "./base.js";
import { LevelPipeline } from "./chunk_pipeline.js";
import type { DrawAttribute, DrawChunkData } from "./dense_pack.js";
import { drawBytesPerVertex, drawChunkBytes, drawLayout } from "./dense_pack.js";
import { KIND_CAPABILITIES } from "./geometry_kind.js";
import {
  dense3dBudget,
  type DenseNode,
  DRAWS_2D,
  DRAWS_3D,
  forEachDenseChunkToLoad,
  nodeKey,
  perChunkLevels,
  regionReads,
  selectDense3dChunks,
  setNodePosition,
} from "./dense_lod.js";
import {
  objectMeshLayout,
  partitionMeshFragment,
  unionMeshNodes,
} from "./mesh_lod.js";
import {
  mergeSkeletons,
  ObjectReader,
} from "./object_reader.js";
import type { ZarrVectorsObjectTable } from "./objects.js";
import { setShaderValueSource } from "./objects.js";
import { MadeFromStore, type OpenStore, OpenStores, type StoreMetadata } from "./open_stores.js";
import { kvStoreAccess, type ZarrVectorsStoreAccess } from "./store.js";
import type { SharedKvStoreContextCounterpart } from "neuroglancer/unstable/kvstore/backend.js";
import { WithSharedKvStoreContextCounterpart } from "neuroglancer/unstable/kvstore/backend.js";
import type {
  MultiscaleFragmentChunk,
  MultiscaleManifestChunk,
} from "neuroglancer/unstable/mesh/backend.js";
import {
  assignMultiscaleMeshFragmentData,
  MultiscaleMeshSource,
} from "neuroglancer/unstable/mesh/backend.js";
import { VertexPositionFormat } from "neuroglancer/unstable/mesh/base.js";
import type { DisplayDimensionRenderInfo } from "neuroglancer/unstable/navigation_state.js";
import { validateDisplayDimensionRenderInfoProperty } from "neuroglancer/unstable/navigation_state.js";
import type {
  RenderedViewBackend,
  RenderLayerBackendAttachment,
} from "neuroglancer/unstable/render_layer_backend.js";
import { RenderLayerBackend } from "neuroglancer/unstable/render_layer_backend.js";
import type { SharedWatchableValue } from "neuroglancer/unstable/shared_watchable_value.js";
import type { SkeletonChunk } from "neuroglancer/unstable/skeleton/backend.js";
import { SkeletonSource } from "neuroglancer/unstable/skeleton/backend.js";
import {
  deserializeTransformedSources,
  SCALE_PRIORITY_MULTIPLIER,
  SliceViewChunk,
  SliceViewChunkSourceBackend,
} from "neuroglancer/unstable/sliceview/backend.js";
import type { TransformedSource } from "neuroglancer/unstable/sliceview/base.js";
import type { RefCounted } from "neuroglancer/unstable/util/disposable.js";
import { vec3 } from "neuroglancer/unstable/util/geom.js";
import {
  getBasePriority,
  getPriorityTier,
} from "neuroglancer/unstable/visibility_priority/backend.js";
import type { RPC } from "neuroglancer/unstable/worker_rpc.js";
import { registerRPC, registerSharedObject } from "neuroglancer/unstable/worker_rpc.js";
import { setWarningSink } from "./util.js";
export { setDamageSink } from "./util.js";
import { ChangedSurfaces, type SurfaceLevel } from "./changed_surfaces.js";
import { fragmentStep } from "./draco_cells.js";

const openStores = new OpenStores();

// Warnings found here go to the main thread, which shows them to the user
// (once per store); Neuroglancer's chunk worker keeps its RPC on globalThis.
setWarningSink((warning) =>
  (globalThis as { rpc?: RPC }).rpc?.invoke(ZARR_VECTORS_WARNING_RPC_ID, warning),
);

// The object values shaders read come from the main thread, which reads
// the same columns for the Segments tab: each is downloaded once.
setShaderValueSource((access, levelPath, wanted) => {
  const rpc = (globalThis as { rpc?: RPC }).rpc;
  if (rpc === undefined || access.url === undefined) return undefined;
  return rpc
    .promiseInvoke<{
      values?: Float32Array[];
      missing?: boolean;
      error?: string;
      retry?: boolean;
    }>(ZARR_VECTORS_SHADER_VALUES_RPC_ID, {
      storeUrl: access.url,
      levelPath,
      wanted,
    })
    .then((answer) => {
      if (answer.error !== undefined) {
        // A network failure stays one, so the chunk is read again later.
        throw answer.retry ? new TypeError(answer.error) : new Error(answer.error);
      }
      return answer.missing ? undefined : answer.values;
    });
});

registerRPC(ZARR_VECTORS_SEED_OBJECT_TABLE_RPC_ID, function (x) {
  const { storeUrl, levelPath, table } = x as {
    storeUrl: string;
    levelPath: string;
    table: ZarrVectorsObjectTable;
  };
  openStores.seed(storeUrl, levelPath, table);
});

// Sent before the store's sources are told to download their chunks again.
registerRPC(ZARR_VECTORS_RELOAD_STORE_RPC_ID, function (x) {
  openStores.reload((x as { storeUrl: string }).storeUrl);
});

/** The store of a source, shared by its sources while any is alive. */
function storeOf(
  owner: RefCounted & { sharedKvStoreContext: SharedKvStoreContextCounterpart },
  storeUrl: string,
): OpenStore {
  const { kvStoreContext } = owner.sharedKvStoreContext;
  const store = openStores.open(storeUrl, () =>
    kvStoreAccess(kvStoreContext, storeUrl),
  );
  owner.registerDisposer(() => openStores.close(storeUrl, store));
  return store;
}

// ------------------------------------------------------------ dense chunks

export class ZarrVectorsDenseChunk extends SliceViewChunk {
  data: DrawChunkData | undefined;
  /**
   * The chunk manager's priority round in which a 3-D view last asked for
   * the chunk: a chunk no 3-D view asks for is drawn in cross-sections only.
   */
  wanted3d = -1;
  /** Loaded for cross-sections only, without its bridges off the plane. */
  partialBridges = false;

  serialize(msg: any, transfers: any[]) {
    super.serialize(msg, transfers);
    const { data } = this;
    if (data !== undefined) {
      msg.data = data;
      const buffers = new Set<ArrayBufferLike>([
        data.positions.buffer,
        data.vertexObjects.buffer,
        data.objectIds.buffer,
        data.edges.buffer,
        data.faces.buffer,
      ]);
      for (const a of data.attributes) if (a !== undefined) buffers.add(a.buffer);
      for (const b of buffers) if (b.byteLength > 0) transfers.push(b);
    }
    this.data = undefined;
  }

  downloadSucceeded() {
    const { data } = this;
    let bytes = { gpu: 0, cpu: 0 };
    const source = this.source as ZarrVectorsGeometryChunkSourceBackend;
    if (data !== undefined) bytes = drawChunkBytes(data, source.layout);
    // An empty cell (none written) is known too, at no size: a 3-D view refines
    // the region under it, where a sparse coarsest level is mostly such cells.
    source.knownBytes.set(this.key!, bytes.gpu);
    this.systemMemoryBytes = bytes.cpu;
    this.gpuMemoryBytes = bytes.gpu;
    super.downloadSucceeded();
  }

  freeSystemMemory() {
    this.data = undefined;
  }
}

@registerSharedObject()
export class ZarrVectorsGeometryChunkSourceBackend extends WithParameters(
  WithSharedKvStoreContextCounterpart(
    SliceViewChunkSourceBackend<
      ZarrVectorsChunkSpecification,
      ZarrVectorsDenseChunk
    >,
  ),
  ZarrVectorsGeometryChunkSourceParameters,
) {
  private pipeline_: MadeFromStore<LevelPipeline> | undefined;
  private layout_: DrawAttribute[] | undefined;
  /** GPU bytes of each chunk read so far, by key, for the 3-d view's budget. */
  knownBytes = new Map<string, number>();

  /** The values the shader reads per vertex, as chunks carry them. */
  get layout(): DrawAttribute[] {
    return (this.layout_ ??= drawLayout(this.parameters.description));
  }

  get isMesh(): boolean {
    return (
      KIND_CAPABILITIES[this.parameters.description.geometryKind].primitive ===
      "triangles"
    );
  }

  private get pipeline() {
    if (this.pipeline_ === undefined) {
      const { storeUrl, description, level, objectValues } = this.parameters;
      const isRequested = (position: readonly number[]) => {
        const chunk = this.chunks.get(position.join());
        return (
          chunk !== undefined && chunk.priorityTier !== ChunkPriorityTier.RECENT
        );
      };
      this.pipeline_ = new MadeFromStore(
        storeOf(this, storeUrl),
        { description, levels: [level] },
        (access, now) =>
          new LevelPipeline(
            access,
            now.description,
            now.levels[0],
            isRequested,
            objectValues === undefined ? undefined : new Set(objectValues),
          ),
      );
    }
    return this.pipeline_.get();
  }

  async download(chunk: ZarrVectorsDenseChunk, signal: AbortSignal) {
    const round = () => this.chunkManager.recomputeChunkPriorities.count;
    const sliceOnly = chunk.wanted3d !== round();
    const pipeline = await this.pipeline;
    signal.throwIfAborted();
    chunk.data = await pipeline.downloadForDrawing(
      Array.from(chunk.chunkGridPosition, Math.round),
      signal,
      // Bridges only into neighbours at hand (read, or drawn by a view at
      // this level): the far ends of the rest cost most of a big cell.
      { sliceOnly, neighboursAtHand: true },
    );
    // Read for cross-sections, a 3-D view reads it again with the
    // neighbours it draws at hand.
    chunk.partialBridges = sliceOnly && (chunk.data?.ghostsLeftOut ?? 0) > 0;
    // A 3-D view asked for it meanwhile: the next round reads it again.
    if (chunk.partialBridges && chunk.wanted3d === round()) {
      this.chunkManager.scheduleUpdateChunkPriorities();
    }
  }
}
ZarrVectorsGeometryChunkSourceBackend.prototype.chunkConstructor =
  ZarrVectorsDenseChunk;

// ------------------------------------------------------------ objects

function objectReaders(
  access: ZarrVectorsStoreAccess,
  { description, levels }: StoreMetadata,
) {
  return levels.map((level) => new ObjectReader(access, description, level));
}

@registerSharedObject()
export class ZarrVectorsObjectSkeletonSourceBackend extends WithParameters(
  WithSharedKvStoreContextCounterpart(SkeletonSource),
  ZarrVectorsObjectSkeletonSourceParameters,
) {
  private readers_: MadeFromStore<ObjectReader[]> | undefined;
  /** One reader per level of level 0's chain. */
  private get readers() {
    if (this.readers_ === undefined) {
      const { storeUrl, description, level, levels } = this.parameters;
      this.readers_ = new MadeFromStore(
        storeOf(this, storeUrl),
        { description, levels: levels ?? [level] },
        objectReaders,
      );
    }
    return this.readers_.get();
  }

  async download(chunk: SkeletonChunk, signal: AbortSignal) {
    const readers = await this.readers;
    const skeleton = mergeSkeletons(
      await Promise.all(
        readers.map((r) => r.readSkeleton(chunk.objectId, signal)),
      ),
    );
    chunk.vertexPositions = skeleton.positions;
    chunk.indices = skeleton.edges;
    chunk.vertexAttributes = skeleton.attributes;
  }
}

@registerSharedObject()
export class ZarrVectorsMeshSourceBackend extends WithParameters(
  WithSharedKvStoreContextCounterpart(MultiscaleMeshSource),
  ZarrVectorsMeshSourceParameters,
) {
  private readers_: MadeFromStore<SurfaceLevel[]> | undefined;
  private scales: Promise<Float32Array> | undefined;

  /** One reader per level of detail. */
  private get readers() {
    if (this.readers_ === undefined) {
      const { storeUrl, description, levels, changes } = this.parameters;
      this.readers_ = new MadeFromStore<SurfaceLevel[]>(
        storeOf(this, storeUrl),
        { description, levels },
        (access, now) => {
          const readers = objectReaders(access, now);
          if (changes === undefined) return readers;
          const service = kvStoreAccess(
            this.sharedKvStoreContext.kvStoreContext,
            changes,
          );
          return readers.map(
            (reader, i) =>
              new ChangedSurfaces(
                reader,
                service,
                storeUrl,
                now.levels[i].index,
                fragmentStep(now.levels[i].arrays.vertices)!,
              ),
          );
        },
      );
    }
    return this.readers_.get();
  }

  /**
   * The octree's level-0 chunk: level 0's, or in an additive pyramid the
   * coarsest level's, whose chunks hold every finer level's.
   */
  private get baseChunk() {
    const { levels, union } = this.parameters;
    return levels[union ? levels.length - 1 : 0].chunkShape;
  }

  /**
   * Each level of detail's typical edge length: Neuroglancer draws the
   * coarsest level whose edges are about a pixel (times the mesh resolution
   * setting). Measured on the coarsest level, whose chunks every view loads
   * first; finer levels scale with the square root of their vertex counts.
   * One level needs no measurement: any positive scale draws it.
   */
  private lodScales() {
    if (this.scales === undefined) {
      let failed = false;
      const promise = (async () => {
        const { levels, union } = this.parameters;
        const top = levels.length - 1;
        if (top === 0 || union) return Float32Array.of(1);
        const measured = await this.readers
          .then((readers) => readers[top].meanEdgeLength())
          .catch(() => {
            failed = true;
            return undefined;
          });
        const topEdge =
          measured !== undefined && Number.isFinite(measured) && measured > 0
            ? measured
            : (Math.min(...this.baseChunk) * 2 ** top) / 64;
        const topCount = levels[top].vertexCount;
        const out = levels.map(({ vertexCount }, lod) =>
          vertexCount && topCount
            ? topEdge * Math.sqrt(topCount / vertexCount)
            : topEdge * 2 ** (lod - top),
        );
        for (let lod = 1; lod < out.length; ++lod) {
          out[lod] = Math.max(out[lod], out[lod - 1]);
        }
        return Float32Array.from(out);
      })();
      this.scales = promise;
      // Not kept when the measurement failed: the next manifest retries.
      const forget = () => {
        if (this.scales === promise) this.scales = undefined;
      };
      promise.then(() => failed && forget(), forget);
    }
    return this.scales;
  }

  async download(chunk: MultiscaleManifestChunk, signal: AbortSignal) {
    const base = this.baseChunk;
    const readers = await this.readers;
    const all = await Promise.all(
      readers.map((r) => r.chunksOf(chunk.objectId)),
    );
    const scales = await this.lodScales();
    signal.throwIfAborted();
    let perLevel = all;
    if (this.parameters.union) {
      const members = unionMeshNodes(
        all,
        this.parameters.levels.map((l) => l.chunkShape),
        base,
      );
      unionMembers.set(chunk, members);
      perLevel = [[...members.keys()].map((k) => k.split(",").map(Number))];
    }
    const layout = objectMeshLayout(
      perLevel,
      base,
      this.parameters.gridOffset,
      scales,
    );
    const { octree, lodScales } = layout;
    // Pieces are named by their row in the octree: where an edit changed
    // it, those read by the one before are read again.
    const before = chunk.manifest?.octree;
    const moved =
      before !== undefined &&
      !(sameNumbers(before, octree) && sameNumbers(gridOffsets.get(chunk) ?? [], layout.gridOffset));
    gridOffsets.set(chunk, layout.gridOffset);
    const [origin, lower, upper] = [
      layout.chunkGridSpatialOrigin,
      layout.clipLowerBound,
      layout.clipUpperBound,
    ];
    chunk.manifest = {
      chunkShape: vec3.fromValues(base[0], base[1], base[2]),
      chunkGridSpatialOrigin: vec3.fromValues(origin[0], origin[1], origin[2]),
      clipLowerBound: vec3.fromValues(lower[0], lower[1], lower[2]),
      clipUpperBound: vec3.fromValues(upper[0], upper[1], upper[2]),
      octree,
      lodScales,
      vertexOffsets: new Float32Array(lodScales.length * 3),
    };
    if (moved) {
      for (const piece of [...this.fragmentSource.chunks.values()]) {
        const { manifestChunk, state } = piece as MultiscaleFragmentChunk;
        if (manifestChunk === chunk && state <= ChunkState.SYSTEM_MEMORY_WORKER) {
          queueAgain(piece);
        }
      }
    }
  }

  async downloadFragment(
    chunk: MultiscaleFragmentChunk,
    signal: AbortSignal,
  ): Promise<void> {
    const readers = await this.readers;
    signal.throwIfAborted();
    const manifestChunk = chunk.manifestChunk!;
    const { octree } = manifestChunk.manifest!;
    const { lod, chunkIndex: row } = chunk;
    const offset = gridOffsets.get(manifestChunk) ?? this.parameters.gridOffset;
    const base = this.baseChunk;
    const grid = [0, 1, 2].map((d) => octree[row * 5 + d]);
    const size = base.map((c) => c * 2 ** lod);
    const node = grid.map((x, d) => x - offset[d] / 2 ** lod);
    const union = unionMembers.get(manifestChunk);
    const { positions, indices } =
      union === undefined
        ? await readers[lod].readMeshNode(
            manifestChunk.objectId,
            node,
            signal,
          )
        : concatenateMeshes(
            await Promise.all(
              (union.get(node.join()) ?? []).map(([level, coords]) =>
                readers[level].readMeshNode(
                  manifestChunk.objectId,
                  coords,
                  signal,
                ),
              ),
            ),
          );
    // The object's octree was read again meanwhile (the store was edited).
    if (manifestChunk.manifest!.octree !== octree) {
      return this.downloadFragment(chunk, signal);
    }
    assignMultiscaleMeshFragmentData(
      chunk,
      partitionMeshFragment(
        positions,
        indices,
        grid.map((x, d) => (x - offset[d] / 2 ** lod) * size[d]),
        size,
        lod > 0,
      ),
      VertexPositionFormat.float32,
    );
  }
}

function sameNumbers(a: ArrayLike<number>, b: ArrayLike<number>) {
  return a.length === b.length && Array.from(a).every((x, i) => x === b[i]);
}

/** Lets a loaded chunk go so that it is read again, as the chunk queue does when it evicts one for room. */
function queueAgain(chunk: Chunk) {
  const queue = (chunk.source as ChunkSource).chunkManager.queueManager;
  if (chunk.state === ChunkState.GPU_MEMORY) queue.freeChunkGPUMemory(chunk);
  queue.freeChunkSystemMemory(chunk);
  queue.updateChunkState(chunk, ChunkState.QUEUED);
}

/** The grid offset each object's manifest was built with. */
const gridOffsets = new WeakMap<MultiscaleManifestChunk, number[]>();

/**
 * Additive pyramids: per object, the (level, chunk) parts each node of its
 * single level of detail holds.
 */
const unionMembers = new WeakMap<
  MultiscaleManifestChunk,
  Map<string, [number, number[]][]>
>();

function concatenateMeshes(
  parts: readonly { positions: Float32Array; indices: Uint32Array }[],
) {
  const positions = new Float32Array(
    parts.reduce((n, p) => n + p.positions.length, 0),
  );
  const indices = new Uint32Array(
    parts.reduce((n, p) => n + p.indices.length, 0),
  );
  let vertexAt = 0;
  let indexAt = 0;
  for (const p of parts) {
    positions.set(p.positions, 3 * vertexAt);
    for (let i = 0; i < p.indices.length; ++i) {
      indices[indexAt + i] = p.indices[i] + vertexAt;
    }
    indexAt += p.indices.length;
    vertexAt += p.positions.length / 3;
  }
  return { positions, indices };
}

// ------------------------------------------------------------ render layer

interface DenseAttachmentState {
  displayDimensionRenderInfo: DisplayDimensionRenderInfo;
  /** A cross-section panel, as the frontend says (it draws with the same). */
  isSliceView: boolean;
  transformedSources: TransformedSource<
    ZarrVectorsDenseRenderLayerBackend,
    ZarrVectorsGeometryChunkSourceBackend
  >[][];
}

@registerSharedObject(ZARR_VECTORS_DENSE_RENDER_LAYER_RPC_ID)
export class ZarrVectorsDenseRenderLayerBackend extends withChunkManager(
  RenderLayerBackend,
) {
  localPosition: SharedWatchableValue<Float32Array>;
  renderScaleTarget2d: SharedWatchableValue<number>;
  renderScaleTarget3d: SharedWatchableValue<number>;
  /** `DRAWS_3D` | `DRAWS_2D`: the views the layer shows anything in. */
  drawMask: SharedWatchableValue<number>;
  densities: number[];
  chains: number[][];

  /** The 3-D target, for code that treats this as a volumetric render layer. */
  get renderScaleTarget() {
    return this.renderScaleTarget3d;
  }

  constructor(rpc: RPC, options: any) {
    super(rpc, options);
    this.localPosition = rpc.get(options.localPosition);
    this.renderScaleTarget2d = rpc.get(options.renderScaleTarget2d);
    this.renderScaleTarget3d = rpc.get(options.renderScaleTarget3d);
    this.drawMask = rpc.get(options.drawMask);
    this.densities = options.densities;
    this.chains = options.chains;
    const schedule = () => this.chunkManager.scheduleUpdateChunkPriorities();
    for (const value of [
      this.localPosition,
      this.renderScaleTarget2d,
      this.renderScaleTarget3d,
      this.drawMask,
    ]) {
      this.registerDisposer(value.changed.add(schedule));
    }
    this.registerDisposer(
      this.chunkManager.recomputeChunkPriorities.add(() =>
        this.recomputeChunkPriorities(),
      ),
    );
  }

  attach(
    attachment: RenderLayerBackendAttachment<
      RenderedViewBackend,
      DenseAttachmentState
    >,
  ) {
    const schedule = () => this.chunkManager.scheduleUpdateChunkPriorities();
    const { view } = attachment;
    attachment.registerDisposer(schedule);
    attachment.registerDisposer(
      view.projectionParameters.changed.add(schedule),
    );
    attachment.registerDisposer(view.visibility.changed.add(schedule));
    attachment.state = {
      displayDimensionRenderInfo:
        view.projectionParameters.value.displayDimensionRenderInfo,
      isSliceView: false,
      transformedSources: [],
    };
  }

  /** Has a loaded chunk read again. */
  private reloadChunk(chunk: ZarrVectorsDenseChunk) {
    // A chunk no view held last round would be dropped from its source by
    // this; it is let go in the next round instead, once it is held.
    if (chunk.priorityTier === ChunkPriorityTier.RECENT) {
      this.chunkManager.scheduleUpdateChunkPriorities();
      return;
    }
    chunk.partialBridges = false;
    queueAgain(chunk);
  }

  private recomputeChunkPriorities() {
    this.chunkManager.registerLayer(this);
    for (const attachment of this.attachments.values()) {
      const { view } = attachment;
      const visibility = view.visibility.value;
      if (visibility === Number.NEGATIVE_INFINITY) continue;
      const state = attachment.state as DenseAttachmentState;
      const { transformedSources } = state;
      const projectionParameters = view.projectionParameters.value;
      if (
        transformedSources.length === 0 ||
        !validateDisplayDimensionRenderInfoProperty(
          state,
          projectionParameters.displayDimensionRenderInfo,
        )
      ) {
        continue;
      }
      const { isSliceView } = state;
      // A layer that would draw nothing in this view loads nothing for it.
      if ((this.drawMask.value & (isSliceView ? DRAWS_2D : DRAWS_3D)) === 0) {
        continue;
      }
      const priorityTier = getPriorityTier(visibility);
      const basePriority = getBasePriority(visibility);
      const renderScaleTarget = (
        isSliceView ? this.renderScaleTarget2d : this.renderScaleTarget3d
      ).value;
      const visit = (
        tsource: TransformedSource<any, any>,
        isTarget: boolean,
        priority?: number,
      ) => {
        const chunk = (
          tsource.source as ZarrVectorsGeometryChunkSourceBackend
        ).getChunk(tsource.curPositionInChunks);
        if (!isSliceView) {
          chunk.wanted3d = this.chunkManager.recomputeChunkPriorities.count;
          if (chunk.partialBridges && chunk.state <= ChunkState.SYSTEM_MEMORY) {
            // Loaded for cross-sections without its bridges off the
            // plane, which a 3-D view shows: read it again, whole.
            this.reloadChunk(chunk);
          }
        }
        if (isTarget) {
          ++this.numVisibleChunksNeeded;
          if (chunk.state === ChunkState.GPU_MEMORY) {
            ++this.numVisibleChunksAvailable;
          }
        }
        // The coarse stand-in loads first: it is small and fills the view.
        this.chunkManager.requestChunk(
          chunk,
          priorityTier,
          priority ?? basePriority + (isTarget ? 0 : SCALE_PRIORITY_MULTIPLIER),
        );
      };
      const sources = transformedSources[0];
      if (!isSliceView && perChunkLevels(sources, this.chains)) {
        // A level per chunk, nearest detail first, within a GPU budget.
        const roots = selectDense3dChunks(
          projectionParameters,
          this.localPosition.value,
          sources,
          this.densities,
          renderScaleTarget,
          dense3dBudget(
            this.chunkManager.queueManager.gpuMemoryCapacity.sizeLimit.value,
          ),
          drawBytesPerVertex(
            (sources[0].source as ZarrVectorsGeometryChunkSourceBackend)
              .parameters.description,
          ),
          (level, position) => {
            const tsource = sources[level];
            setNodePosition(tsource, position);
            return (
              tsource.source as ZarrVectorsGeometryChunkSourceBackend
            ).knownBytes.get(tsource.curPositionInChunks.join());
          },
        );
        // Every chunk of each region's tree, from its coarsest chunk down to those
        // chosen: the coarser ones stand in while the finer load. Read coarsest
        // level first and, within a level, nearest first, as Neuroglancer's own
        // views read their scales, so detail fills in from the top down and
        // from the camera out, not in the queue's own order.
        const chunkSizes = sources.map((t) => t.chunkLayout.size);
        const reads: { node: DenseNode; target: boolean }[] = [];
        for (const region of roots) {
          const chosen = new Set(region.leaves.map(nodeKey));
          for (const node of regionReads(region, chunkSizes)) {
            reads.push({ node, target: chosen.has(nodeKey(node)) });
          }
        }
        reads.sort((a, b) => b.node.level - a.node.level || (a.node.pixel ?? 0) - (b.node.pixel ?? 0));
        reads.forEach(({ node, target }, rank) => {
          const tsource = sources[node.level];
          setNodePosition(tsource, node.position);
          visit(tsource, target, basePriority + SCALE_PRIORITY_MULTIPLIER * node.level - rank);
        });
        continue;
      }
      forEachDenseChunkToLoad(
        projectionParameters,
        this.localPosition.value,
        sources,
        this.densities,
        this.chains,
        renderScaleTarget,
        isSliceView,
        (tsource, _levelIndex, isTarget) => visit(tsource, isTarget),
      );
    }
  }
}

registerRPC(
  ZARR_VECTORS_DENSE_RENDER_LAYER_UPDATE_SOURCES_RPC_ID,
  function (x) {
    const view = this.get(x.view) as RenderedViewBackend;
    const layer = this.get(x.layer) as ZarrVectorsDenseRenderLayerBackend;
    const attachment = layer.attachments.get(
      view,
    )! as RenderLayerBackendAttachment<
      RenderedViewBackend,
      DenseAttachmentState
    >;
    attachment.state!.transformedSources = deserializeTransformedSources<
      ZarrVectorsGeometryChunkSourceBackend,
      ZarrVectorsDenseRenderLayerBackend
    >(this, x.sources, layer);
    attachment.state!.displayDimensionRenderInfo = x.displayDimensionRenderInfo;
    attachment.state!.isSliceView = x.isSliceView;
    layer.chunkManager.scheduleUpdateChunkPriorities();
  },
);
