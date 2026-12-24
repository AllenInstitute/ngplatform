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
 * @file Segments that are being edited, over a store of surfaces that is
 * not: a service says which pieces a segment has now.  Those the store holds
 * are read there, however many there are; the service gives only the ones
 * that edits changed.
 */

import { decodeBlock } from "./draco_cells.js";
import type { ObjectReader } from "./object_reader.js";
import type { ZarrVectorsStoreAccess } from "./store.js";
import { parseStoreJson } from "./format011.js";
import { AsyncLru, SHARED_SIGNAL } from "./util.js";

/** What a mesh source asks of one level. */
export interface SurfaceLevel {
  chunksOf(segmentId: bigint): Promise<number[][]>;
  readMeshNode(
    segmentId: bigint,
    chunk: readonly number[],
    signal: AbortSignal,
  ): Promise<{ positions: Float32Array; indices: Uint32Array }>;
  meanEdgeLength(): Promise<number | undefined>;
}

interface Pieces {
  chunks: number[][];
  /** By chunk: the piece's name, and its fragment where the store has it. */
  at: Map<string, { name: string; fragment: number | undefined }>;
}

const trimmed = (url: string | null | undefined) => url?.replace(/\/+$/, "");

export class ChangedSurfaces implements SurfaceLevel {
  private segments = new AsyncLru<Pieces>(1024);

  constructor(
    private base: Pick<ObjectReader, "readFragments" | "meanEdgeLength">,
    /** The project's address in the service. */
    private service: Pick<ZarrVectorsStoreAccess, "read">,
    private storeUrl: string,
    private level: number,
    private step: number,
  ) {}

  /** An id always stands for the same supervoxels, so what is read of it is kept. */
  private pieces(segmentId: bigint): Promise<Pieces> {
    return this.segments.get(String(segmentId), async () => {
      const bytes = await this.service.read(
        `object/${segmentId}/surface/${this.level}`,
        { signal: SHARED_SIGNAL },
      );
      const out: Pieces = { chunks: [], at: new Map() };
      // Not one of the project's.
      if (bytes === undefined) return out;
      const { store, pieces, chunks, fragments } = (await parseStoreJson(bytes)) as {
        store: string | null;
        pieces: string[];
        chunks: number[][];
        fragments: (number | null)[];
      };
      // The service may have changed to a store made since this layer was added.
      const same = trimmed(store) === trimmed(this.storeUrl);
      pieces.forEach((name, i) => {
        const fragment = same ? (fragments[i] ?? undefined) : undefined;
        out.chunks.push(chunks[i]);
        out.at.set(chunks[i].join("."), { name, fragment });
      });
      return out;
    });
  }

  async chunksOf(segmentId: bigint) {
    return (await this.pieces(segmentId)).chunks;
  }

  async readMeshNode(
    segmentId: bigint,
    chunk: readonly number[],
    signal: AbortSignal,
  ) {
    const piece = (await this.pieces(segmentId)).at.get(chunk.join("."));
    if (piece === undefined) {
      return { positions: new Float32Array(0), indices: new Uint32Array(0) };
    }
    if (piece.fragment !== undefined) {
      return this.base.readFragments(chunk.join("."), [piece.fragment], signal);
    }
    const block = await this.service.read(`surface/${piece.name}`, { signal });
    const { positions, faces } = await decodeBlock(
      block ?? new Uint8Array(0),
      this.step,
    );
    return { positions, indices: faces };
  }

  meanEdgeLength() {
    return this.base.meanEdgeLength();
  }
}
