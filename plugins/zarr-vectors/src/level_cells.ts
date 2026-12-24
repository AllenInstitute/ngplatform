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
 * @file Cell access for one resolution level. Each per-chunk array is opened
 * lazily from its own `zarr.json`, since codecs, sharding and
 * `chunk_grid_origin` differ per array; arrays the store metadata already
 * described are not read again.
 */

import type { ZarrVectorsGeometryDescription } from "./base.js";
import { parseStoreJson } from "./format011.js";
import { isPackedLinks, PackedLinkArray } from "./link_cells.js";
import type { ElementType } from "./dtype.js";
import {
  decodeFloat32,
  ELEMENT_BYTES,
} from "./dtype.js";
import type {
  ZarrVectorsLevel,
  ZarrVectorsStoreAccess,
} from "./store.js";
import {
  parseZarrArrayMetadata,
  ZarrArrayReader,
} from "./zarr_array.js";

function parseChunkKey(chunkKey: string): number[] {
  return chunkKey.split(".").map(Number);
}

/** The array and the offset of a path such as `links/0/0.0.+1`. */
const LINK_SEGMENT = /^((?:links|link_attributes\/.+)\/[^/]+)\/([^/]+)$/;

/** Rows this close together are read together. */
export const ROW_GAP = 4096;
/** Past this many reads, the whole cell is cheaper. */
export const MAX_ROW_READS = 16;

export class LevelCells {
  private readers = new Map<string, Promise<ZarrArrayReader | undefined>>();
  /** Packed links arrays by path; `undefined` where the level stores one array per offset. */
  private packed = new Map<string, Promise<PackedLinkArray | undefined>>();

  constructor(
    private access: Pick<ZarrVectorsStoreAccess, "read" | "shardIndexes" | "url">,
    readonly levelPath: string,
    known: ReadonlyMap<string, any> = new Map(),
  ) {
    for (const [path, json] of known) {
      if (path === "links/0") {
        this.packed.set(path, Promise.resolve(this.makePacked(path, json)));
        continue;
      }
      this.readers.set(
        path,
        Promise.resolve(
          json === undefined ? undefined : this.makeReader(path, json),
        ),
      );
    }
  }

  /** The store's URL, when its access names one (for warnings). */
  get storeUrl(): string | undefined {
    return this.access.url;
  }

  /** The cells of `level`, with the arrays the store metadata described. */
  static forLevel(
    access: Pick<ZarrVectorsStoreAccess, "read" | "shardIndexes" | "url">,
    level: ZarrVectorsLevel,
    description: ZarrVectorsGeometryDescription,
  ) {
    const known = new Map<string, any>([
      ["vertices", level.arrays.vertices],
      ["vertex_fragments", level.arrays.vertexFragments],
      ["links/0", level.arrays.packedLinks],
    ]);
    if (description.hasObjects) {
      known.set(
        "fragment_attributes/segment_id",
        level.arrays.fragmentSegmentIds,
      );
    }
    description.attributes.forEach((a, i) =>
      known.set(`vertex_attributes/${a.name}`, level.arrays.attributes[i]),
    );
    return new LevelCells(access, level.path, known);
  }

  private makeReader(path: string, json: any) {
    return new ZarrArrayReader(
      parseZarrArrayMetadata(`${this.levelPath}/${path}`, json),
      this.access.read,
      this.access.shardIndexes,
    );
  }

  private makePacked(path: string, json: any) {
    return isPackedLinks(json)
      ? new PackedLinkArray(
          parseZarrArrayMetadata(`${this.levelPath}/${path}`, json),
          this.access.read,
          this.access.shardIndexes,
        )
      : undefined;
  }

  /**
   * The links array at `path` (`links/0`) when it holds every offset in one
   * cell (format 0.11), or `undefined` when each has an array of its own.
   */
  packedLinks(path: string): Promise<PackedLinkArray | undefined> {
    let promise = this.packed.get(path);
    if (promise === undefined) {
      const opened = this.readJson(`${path}/zarr.json`).then((json) => this.makePacked(path, json));
      promise = opened;
      this.packed.set(path, opened);
      opened.catch(() => {
        if (this.packed.get(path) === opened) this.packed.delete(path);
      });
    }
    return promise;
  }

  /** A level-relative JSON document, or `undefined` if absent. */
  async readJson(path: string): Promise<any | undefined> {
    const bytes = await this.access.read(`${this.levelPath}/${path}`, {});
    if (bytes === undefined) return undefined;
    return parseStoreJson(bytes);
  }

  /**
   * The reader of a level-relative array, or `undefined` if absent. The
   * links of one offset are an array at `links/0/<offsets>`, whichever way
   * the store keeps them.
   */
  reader(path: string): Promise<ZarrArrayReader | undefined> {
    let promise = this.readers.get(path);
    if (promise === undefined) {
      // Opened without any caller's signal: readers are shared.
      const opened = this.openReader(path);
      promise = opened;
      this.readers.set(path, opened);
      opened.catch(() => {
        if (this.readers.get(path) === opened) this.readers.delete(path);
      });
    }
    return promise;
  }

  private async openReader(path: string): Promise<ZarrArrayReader | undefined> {
    const link = LINK_SEGMENT.exec(path);
    if (link !== null) {
      const packed = await this.packedLinks(link[1]);
      if (packed !== undefined) return packed.segment(link[2]);
    }
    const json = await this.readJson(`${path}/zarr.json`);
    return json?.node_type === "array" ? this.makeReader(path, json) : undefined;
  }

  /** The payload of a cell, or `undefined` if it is empty. */
  async readCell(
    path: string,
    chunkKey: string,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const reader = await this.reader(path);
    const payload = await reader?.readCell(parseChunkKey(chunkKey), signal);
    return payload?.byteLength === 0 ? undefined : payload;
  }

  /** See {@link ZarrArrayReader.cellPayloadLength}. */
  async cellPayloadLength(
    path: string,
    chunkKey: string,
    signal: AbortSignal,
  ): Promise<number | null> {
    const reader = await this.reader(path);
    if (reader === undefined) return 0;
    return reader.cellPayloadLength(parseChunkKey(chunkKey), signal);
  }

  /** See {@link ZarrArrayReader.readCellRange}. */
  async readCellRange(
    path: string,
    chunkKey: string,
    offset: number,
    length: number,
    signal: AbortSignal,
    mergeGap?: number,
  ): Promise<Uint8Array | undefined | null> {
    const reader = await this.reader(path);
    if (reader === undefined) return undefined;
    return reader.readCellRange(
      parseChunkKey(chunkKey),
      offset,
      length,
      signal,
      mergeGap,
    );
  }

  /** See {@link ZarrArrayReader.readCellPrefix}. */
  async readCellPrefix(
    path: string,
    chunkKey: string,
    maxLength: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined | null> {
    const reader = await this.reader(path);
    if (reader === undefined) return undefined;
    return reader.readCellPrefix(parseChunkKey(chunkKey), maxLength, signal);
  }

  /** Whether the array's cells can be read in parts, by byte range. */
  async rangeAddressable(path: string): Promise<boolean> {
    return (await this.reader(path))?.rangeAddressable ?? false;
  }

  /**
   * Positions of vertex rows `rows` (sorted, distinct) of a chunk: read by
   * byte range where the cell allows it (uncompressed, one cell per stored
   * chunk), else decoded from `whole()`, the whole cell. Rows the cell does
   * not hold are left out, whichever way it is read.
   */
  async vertexRows(
    chunkKey: string,
    type: ElementType,
    rows: readonly number[],
    signal: AbortSignal,
    whole: () => Promise<Uint8Array | undefined>,
  ): Promise<Map<number, Float32Array>> {
    const found = new Map<number, Float32Array>();
    if (rows.length === 0) return found;
    const rowBytes = 3 * ELEMENT_BYTES[type];
    if (await this.rangeAddressable("vertices")) {
      const spans = rowSpans(rows, ROW_GAP, MAX_ROW_READS);
      try {
        const reads = await Promise.all(
          spans.map(([first, last]) =>
            this.readCellRange(
              "vertices",
              chunkKey,
              first * rowBytes,
              (last - first + 1) * rowBytes,
              signal,
            ),
          ),
        );
        reads.forEach((bytes, s) => {
          if (bytes == null) return;
          const [first, last] = spans[s];
          const values = decodeFloat32(bytes, type, 3 * (last - first + 1));
          for (const v of rows) {
            if (v < first || v > last) continue;
            found.set(v, values.subarray(3 * (v - first), 3 * (v - first) + 3));
          }
        });
        return found;
      } catch {
        // A row past the end of the cell (a link naming a row it does not
        // hold): the whole cell says which rows exist.
        signal.throwIfAborted();
        found.clear();
      }
    }
    const bytes = await whole();
    if (bytes === undefined) return found;
    const all = decodeFloat32(
      bytes,
      type,
      bytes.byteLength / ELEMENT_BYTES[type],
    );
    for (const v of rows) {
      if (3 * v + 3 <= all.length) found.set(v, all.subarray(3 * v, 3 * v + 3));
    }
    return found;
  }

  /** False when the array's `nonempty_chunks` rules the cell out. */
  async mayHaveCell(path: string, chunkKey: string): Promise<boolean> {
    const reader = await this.reader(path);
    return reader?.mayHaveCell(parseChunkKey(chunkKey)) ?? false;
  }
}

/**
 * `rows` (sorted, distinct) as at most `maxSpans` inclusive `[first, last]`
 * spans; see {@link rangeSpans}.
 */
export function rowSpans(
  rows: readonly number[],
  gap: number,
  maxSpans: number,
): [number, number][] {
  return rangeSpans(
    rows.map((v) => [v, v] as const),
    gap,
    maxSpans,
  );
}

/**
 * `ranges` (inclusive `[first, last]`, sorted by first) as at most `maxSpans`
 * inclusive spans: ranges within `gap` of each other share one, then the
 * closest spans are joined until few enough remain. Joining reads rows
 * between that no one asked for, but never more than the cell holds.
 */
export function rangeSpans(
  ranges: readonly (readonly [number, number])[],
  gap: number,
  maxSpans: number,
): [number, number][] {
  const spans: [number, number][] = [];
  for (const [first, last] of ranges) {
    const prev = spans[spans.length - 1];
    if (prev !== undefined && first - prev[1] <= gap) {
      prev[1] = Math.max(prev[1], last);
    } else {
      spans.push([first, last]);
    }
  }
  if (spans.length <= maxSpans) return spans;
  // Join across the largest gaps last: keep the `maxSpans - 1` widest.
  const gaps = spans
    .slice(1)
    .map((s, i) => ({ i, width: s[0] - spans[i][1] }))
    .sort((a, b) => b.width - a.width)
    .slice(0, maxSpans - 1)
    .map((g) => g.i)
    .sort((a, b) => a - b);
  const out: [number, number][] = [];
  let first = 0;
  for (const i of [...gaps, spans.length - 1]) {
    out.push([spans[first][0], spans[i][1]]);
    first = i + 1;
  }
  return out;
}
