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

/** @file Plain data shared by the zarr-vectors frontend and chunk worker. */

import type { ZarrVectorsGeometryKind } from "./geometry_kind.js";
import type {
  ZarrVectorsAttribute,
  ZarrVectorsLevel,
  ZarrVectorsLinksConvention,
} from "./store.js";
import type { VolumeElement } from "./elements.js";
import type { SliceViewChunkSpecification } from "neuroglancer/unstable/sliceview/base.js";

/** What every reader of a store's geometry needs to know about it. */
export interface ZarrVectorsGeometryDescription {
  geometryKind: ZarrVectorsGeometryKind;
  linksConvention: ZarrVectorsLinksConvention;
  /** 2 for edges; 3 or more for faces, or a volume element's vertices. */
  linkWidth: number;
  /** A volume mesh's element (format 0.10's `element` on `links/0`): records are solid cells, drawn as their boundary. */
  element?: VolumeElement;
  /**
   * zarr-vectors-tools' skeleton layout. In `"linked"` stores a cross-chunk
   * `[child, parent]` link replaces the child's implied parent; in `"split"`
   * stores (precomputed ingests) it joins two copies of one vertex.
   */
  skeletonLayout: "linked" | "split" | undefined;
  /** Exposed vertex attributes. */
  attributes: ZarrVectorsAttribute[];
  /** Whether the store has an object index. */
  hasObjects: boolean;
  /**
   * The level whose object table and attributes give the per-object
   * attributes (`ZarrVectorsAttribute.objectValue`): level 0's path.
   */
  objectValuesPath?: string;
  /** A cortical surface store's header (`headers/surface`), when it has one. */
  surface?: ZarrVectorsSurfaceInfo;
  /** Every per-vertex attribute the store holds at level 0, shown or not (`#attributes=` shows others), sorted. */
  available?: string[];
  /** Every per-object attribute (level 0's `object_attributes/`), shown or not (`#attributes=obj:<name>` shows others), sorted. */
  availableObjects?: string[];
  /**
   * Groups the vertices belong to: a taxonomy's tiers (the root's
   * `taxonomy`), each an index attribute with names and perhaps colours and a
   * parent tier, coarsest first.
   */
  groups?: ZarrVectorsGroup[];
}

/** One tier of groups: which group each vertex is in (an index attribute, from 0), their names, colours and parents. */
export interface ZarrVectorsGroup {
  /** The tier's name ("class", "cluster"). */
  name: string;
  /** The attribute holding each vertex's group, an index from 0. */
  attribute: string;
  /** The attribute holding each vertex's group colour (0xRRGGBB), when the store has one. */
  colorAttribute?: string;
  /** How many groups the tier has. */
  count: number;
  /** Each group's name, by index (from the store's headers), when known. */
  names?: string[];
  /** The tier above (coarser), and each group's index in it. */
  parent?: string;
  parentIndex?: number[];
}

/** What a surface store's header says beyond its arrays. */
export interface ZarrVectorsSurfaceInfo {
  /** The surface the geometry is ("white", "midthickness"), or "". */
  geometry: string;
  /** Other surfaces of the same topology stored as vertex attributes: attribute → surface name (`coords_inflated` → inflated). */
  alternates: Record<string, string>;
  /** Sibling stores of the same vertices: surface name → store URL relative to this store ("../lh.pial/"). */
  surfaces: Record<string, string>;
  /** Every per-vertex map the store holds, shown or not (`#attributes=` shows others). */
  maps: string[];
  /** The maps that are parcellations, with their tables. */
  labelTables: Record<string, { code: number; name: string; rgba: number[] }[]>;
}

class ZarrVectorsSourceParameters {
  /** kvstore URL of the store root, ending in `/`. */
  storeUrl!: string;
  description!: ZarrVectorsGeometryDescription;
  level!: ZarrVectorsLevel;
}

/** One level's spatial chunks, for the dense overview. */
export class ZarrVectorsGeometryChunkSourceParameters extends ZarrVectorsSourceParameters {
  static RPC_ID = "zarr-vectors/GeometryChunkSource";
  /**
   * The object values (attribute ids, `obj_<column>`) the layer's shader
   * reads: only these are read and put on vertices, the rest left NaN.
   * `undefined`: all of them.
   */
  objectValues?: string[];
}

/**
 * Whole objects at the finest level, as Neuroglancer skeletons. `levels` is
 * level 0's chain (`levelChain`): in an additive pyramid an object's parts
 * are read from every level of it.
 */
export class ZarrVectorsObjectSkeletonSourceParameters extends ZarrVectorsSourceParameters {
  static RPC_ID = "zarr-vectors/ObjectSkeletonSource";
  levels!: ZarrVectorsLevel[];
}

/**
 * Whole objects as Neuroglancer multiscale meshes: level of detail `i` is
 * `levels[i]`, whose chunks are `2 ** i` times level 0's (`mesh_lod.ts`).
 */
export class ZarrVectorsMeshSourceParameters {
  static RPC_ID = "zarr-vectors/MeshSource";
  storeUrl!: string;
  description!: ZarrVectorsGeometryDescription;
  levels!: ZarrVectorsLevel[];
  /** Base chunks added to every octree coordinate (`meshGridOffset`). */
  gridOffset!: number[];
  /**
   * Additive pyramid: `levels` is level 0's chain, and an object is the
   * union of its parts at every one of them, drawn as one level of detail
   * on the coarsest level's chunk grid.
   */
  union!: boolean;
  /** Address of the project whose edits change these surfaces (`changed_surfaces.ts`). */
  changes?: string;
}

/** A level's chunk grid, as Neuroglancer's slice-view machinery sees it. */
export interface ZarrVectorsChunkSpecification
  extends SliceViewChunkSpecification<Float32Array> {
  levelIndex: number;
}

export const ZARR_VECTORS_DENSE_RENDER_LAYER_RPC_ID =
  "zarr-vectors/DenseRenderLayer";
export const ZARR_VECTORS_DENSE_RENDER_LAYER_UPDATE_SOURCES_RPC_ID =
  "zarr-vectors/DenseRenderLayer.updateSources";
/**
 * Frontend -> worker: a level's object table, already read on the frontend,
 * so the worker's readers need not fetch it again
 * (`{ storeUrl, levelPath, table }`).
 */
export const ZARR_VECTORS_SEED_OBJECT_TABLE_RPC_ID =
  "zarr-vectors/seedObjectTable";
/**
 * Frontend -> worker: a store was edited; nothing kept of it is used again
 * (`{ storeUrl }`).
 */
export const ZARR_VECTORS_RELOAD_STORE_RPC_ID = "zarr-vectors/reloadStore";
/**
 * Worker -> frontend: a warning about a store, for the user
 * (`{ store?, message }`, as util.ts's `StoreWarning`).
 */
export const ZARR_VECTORS_WARNING_RPC_ID = "zarr-vectors/warning";
/**
 * Worker -> frontend: the object values a shader reads, per object row
 * (`{ storeUrl, levelPath, wanted }`), read on the frontend with the
 * Segments tab's columns so each is downloaded once. Answers
 * `{ values }`, `{ missing: true }` (not a store the frontend has open),
 * or `{ error, retry }`.
 */
export const ZARR_VECTORS_SHADER_VALUES_RPC_ID = "zarr-vectors/shaderValues";
