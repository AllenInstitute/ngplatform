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
 * @file Test-only access to the stores in testdata/ (this package),
 * which `generate.py` there writes with zarr-vectors-py v0.9.2.
 */

import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { ZarrVectorsStoreAccess } from "./store.js";
import type { ZarrArrayRead } from "./zarr_array.js";
import { ShardIndexCache } from "./zarr_array.js";

export const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "../testdata",
);

export function fixtureExpected(): any {
  return JSON.parse(
    fs.readFileSync(path.join(FIXTURE_DIR, "expected.json"), "utf8"),
  );
}

/** What zarr-vectors-py's reader gives for one object: `edges` and `faces` are rows of `positions`. */
export interface ExpectedObject {
  positions: number[][];
  tag: number[];
  edges?: number[][];
  faces?: number[][];
}

/** `format_0_11.json.gz`, which `generate_011.py` writes with zarr-vectors-py 0.11. */
export interface Format011Fixtures {
  format_version: string;
  stores: Record<string, { files: Record<string, string>; objects: Record<string, ExpectedObject> }>;
  presence: Record<string, { keys: string[]; stored: any }>;
  cells: Record<string, { segments: Record<string, number[]>; packed: string }>;
}

let format011: Format011Fixtures | undefined;
export function format011Fixtures(): Format011Fixtures {
  return (format011 ??= JSON.parse(
    gunzipSync(fs.readFileSync(path.join(FIXTURE_DIR, "format_0_11.json.gz"))).toString("utf8"),
  ));
}

/** A store held in memory, its files by path. */
export function memoryStore(files: Iterable<[string, Uint8Array]>) {
  const map = new Map(files);
  /** Every path read, and the bytes given for it. */
  const reads: { path: string; bytes: number }[] = [];
  const access: ZarrVectorsStoreAccess = {
    async read(key, { byteRange: range }) {
      const data = map.get(key);
      if (data === undefined) return undefined;
      const from =
        range === undefined ? 0 : "suffixLength" in range ? data.length - range.suffixLength : range.offset;
      const bytes = data.slice(from, range === undefined || "suffixLength" in range ? undefined : from + range.length);
      reads.push({ path: key, bytes: bytes.length });
      return bytes;
    },
    async listDirectories(folder) {
      const names = new Set<string>();
      for (const key of map.keys()) {
        if (!key.startsWith(`${folder}/`)) continue;
        const [name, ...rest] = key.slice(folder.length + 1).split("/");
        if (rest.length > 0) names.add(name);
      }
      return [...names];
    },
    shardIndexes: new ShardIndexCache(),
  };
  return { files: map, reads, access };
}

/** A store of `format_0_11.json.gz`, in memory. */
export function format011Store(name: string) {
  const { files, objects } = format011Fixtures().stores[name];
  const store = memoryStore(
    Object.entries(files).map(([key, data]) => [key, new Uint8Array(Buffer.from(data, "base64"))]),
  );
  return { ...store, objects };
}

/** `draco_fragments.json.gz`, which `generate_draco.py` writes: per object and level, its triangles. */
export function dracoStore() {
  const { files, objects } = JSON.parse(
    gunzipSync(fs.readFileSync(path.join(FIXTURE_DIR, "draco_fragments.json.gz"))).toString("utf8"),
  ) as { files: Record<string, string>; objects: Record<string, { triangles: number[][] }[]> };
  const store = memoryStore(
    Object.entries(files).map(([key, data]) => [key, new Uint8Array(Buffer.from(data, "base64"))]),
  );
  return { ...store, objects };
}

/** Lets Neuroglancer's Draco decoder load its module in Node, whose `fetch` takes no file. */
export const fetchFiles = async (url: string | URL) =>
  new Response(fs.readFileSync(new URL(url)), { headers: { "content-type": "application/wasm" } });

/** A `ZarrArrayRead` over a fixture store, honouring byte ranges. */
export function fixtureRead(store: string): ZarrArrayRead {
  const root = path.join(FIXTURE_DIR, `${store}.zarrvectors`);
  return async (relPath, options) => {
    let data: Buffer;
    try {
      data = fs.readFileSync(path.join(root, relPath));
    } catch {
      return undefined;
    }
    let bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const range = options.byteRange;
    if (range !== undefined) {
      if ("suffixLength" in range) {
        bytes = bytes.subarray(bytes.length - range.suffixLength);
      } else {
        bytes = bytes.subarray(range.offset, range.offset + range.length);
      }
    }
    return new Uint8Array(bytes);
  };
}

/** Lists child directories of a store-relative path, like a kvstore listing. */
export function fixtureListDirectories(store: string) {
  const root = path.join(FIXTURE_DIR, `${store}.zarrvectors`);
  return async (relPath: string): Promise<string[]> => {
    const dir = path.join(root, relPath);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  };
}
