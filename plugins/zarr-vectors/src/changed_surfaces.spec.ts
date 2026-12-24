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

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChangedSurfaces } from "./changed_surfaces.js";
import { blockSpans, fragmentStep } from "./draco_cells.js";
import { LevelCells } from "./level_cells.js";
import { ObjectReader } from "./object_reader.js";
import { openZarrVectorsStore, splitChanges } from "./store.js";
import { dracoStore, fetchFiles } from "./test_fixtures.js";

const signal = new AbortController().signal;
beforeAll(() => vi.stubGlobal("fetch", fetchFiles));
afterAll(() => vi.unstubAllGlobals());

const STORE = "http://bucket/base/meshes.zv/";

/** The base store's object 7 as segment 90, one of its pieces remade by an edit; `store` is what the service says. */
async function edited(store: string | null) {
  const { access } = dracoStore();
  const { description, levels } = await openZarrVectorsStore(access, undefined);
  const base = new ObjectReader(access, description, levels[0]);
  const chunks = await base.chunksOf(7n);
  const cell = (await LevelCells.forLevel(access, levels[0], description).readCell("vertices", chunks[0].join("."), signal))!;
  const [begin, end] = blockSpans(cell)[0];
  const asked: string[] = [];
  const service = {
    async read(path: string) {
      asked.push(path);
      if (path === "object/90/surface/0") {
        const reply = { store, pieces: chunks.map((_, i) => `n${i}`), chunks, fragments: chunks.map((_, i) => (i === 0 ? null : 0)) };
        return new TextEncoder().encode(JSON.stringify(reply));
      }
      return path.startsWith("surface/n") ? cell.slice(begin, end) : undefined;
    },
  };
  const step = fragmentStep(levels[0].arrays.vertices)!;
  return { base, chunks, asked, surfaces: new ChangedSurfaces(base, service, STORE, 0, step) };
}

describe("a segment being edited, over a store of surfaces", () => {
  it("is read from the store, but for the pieces an edit changed", async () => {
    const { base, chunks, asked, surfaces } = await edited(STORE.slice(0, -1));
    expect(await surfaces.chunksOf(90n)).toEqual(chunks);
    for (const chunk of chunks) {
      const got = await surfaces.readMeshNode(90n, chunk, signal);
      const want = await base.readMeshNode(7n, chunk, signal);
      expect(got.indices.length).toBeGreaterThan(0);
      expect([...got.positions]).toEqual([...want.positions]);
      expect([...got.indices]).toEqual([...want.indices]);
    }
    expect(asked).toEqual(["object/90/surface/0", "surface/n0"]);
  });

  it("is read from the service alone when that has moved on to another store", async () => {
    const { chunks, asked, surfaces } = await edited("http://bucket/base-2/meshes.zv/");
    for (const chunk of chunks) await surfaces.readMeshNode(90n, chunk, signal);
    expect(asked.slice(1)).toEqual(chunks.map((_, i) => `surface/n${i}`));
  });

  it("draws nothing for an id the project does not have", async () => {
    const { surfaces } = await edited(STORE);
    expect(await surfaces.chunksOf(5n)).toEqual([]);
    expect((await surfaces.readMeshNode(5n, [0, 0, 0], signal)).indices.length).toBe(0);
  });

  it("is named in the layer's address", () => {
    expect(splitChanges("changes=https%3A%2F%2Fh%2Fv1%2Fp")).toEqual({ changes: "https://h/v1/p/", rest: undefined });
    expect(splitChanges("attributes=a,b&changes=http://h/v1/p/")).toEqual({ changes: "http://h/v1/p/", rest: "attributes=a,b" });
    expect(splitChanges("attributes=a")).toEqual({ changes: undefined, rest: "attributes=a" });
    expect(() => splitChanges("changes=file:///x")).toThrow("http address");
  });
});
