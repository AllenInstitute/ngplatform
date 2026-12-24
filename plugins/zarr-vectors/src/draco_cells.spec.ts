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
import { LevelPipeline } from "./chunk_pipeline.js";
import { blockSpans, fragmentStep } from "./draco_cells.js";
import { ObjectReader } from "./object_reader.js";
import { openZarrVectorsStore } from "./store.js";
import { dracoStore, fetchFiles } from "./test_fixtures.js";

const signal = new AbortController().signal;
beforeAll(() => vi.stubGlobal("fetch", fetchFiles));
afterAll(() => vi.unstubAllGlobals());

const round = (v: number) => Math.round(v * 1e3) / 1e3 + 0;
/** Triangles as text, each beginning with its smallest corner, sorted. */
const texts = (triangles: readonly (readonly number[])[]) =>
  triangles
    .map((t) => {
      const corners = [0, 3, 6].map((i) => t.slice(i, i + 3).map(round).join(" "));
      const first = corners.indexOf([...corners].sort()[0]);
      return [0, 1, 2].map((i) => corners[(first + i) % 3]).join(" | ");
    })
    .sort();
const triangles = (positions: Float32Array, indices: ArrayLike<number>) =>
  Array.from({ length: indices.length / 3 }, (_, f) =>
    [0, 1, 2].flatMap((k) => [...positions.subarray(3 * indices[3 * f + k], 3 * indices[3 * f + k] + 3)]),
  );

describe("surfaces stored a Draco block for each fragment", () => {
  it("open with every level", async () => {
    const { description, levels, warnings } = await openZarrVectorsStore(dracoStore().access, undefined);
    expect(description.geometryKind).toBe("mesh");
    expect(levels.length).toBe(2);
    expect(warnings).toEqual(["store declares no axis units; it is shown unitless"]);
    expect(fragmentStep(levels[1].arrays.vertices)).toBe(32 / 4096);
  });

  it.each([0, 1])("level %i: each object is as zarr-vectors-py reads it", async (n) => {
    const { access, objects } = dracoStore();
    const { description, levels } = await openZarrVectorsStore(access, undefined);
    const reader = new ObjectReader(access, description, levels[n]);
    for (const [id, want] of Object.entries(objects)) {
      const found: number[][] = [];
      for (const chunk of await reader.chunksOf(BigInt(id))) {
        const { positions, indices } = await reader.readMeshNode(BigInt(id), chunk, signal);
        found.push(...triangles(positions, indices));
      }
      expect(found.length).toBeGreaterThan(100);
      expect(texts(found)).toEqual(texts(want[n].triangles));
    }
  });

  it("the view of everything draws the same triangles", async () => {
    const { access, objects } = dracoStore();
    const { description, levels } = await openZarrVectorsStore(access, undefined);
    const pipeline = new LevelPipeline(access, description, levels[0]);
    const found: Record<string, number[][]> = {};
    for (const key of levels[0].arrays.vertices.attributes.nonempty_chunks as string[]) {
      const chunk = (await pipeline.download(key.split(".").map(Number), signal))!;
      triangles(chunk.positions, chunk.faces).forEach((t, f) => {
        (found[chunk.segmentIds[2 * chunk.faces[3 * f]]] ??= []).push(t);
      });
    }
    expect(Object.keys(found)).toEqual(Object.keys(objects));
    for (const [id, want] of Object.entries(objects)) expect(texts(found[id])).toEqual(texts(want[0].triangles));
  });

  it("reads only an object's own blocks", async () => {
    const { access, reads, files } = dracoStore();
    const { description, levels } = await openZarrVectorsStore(access, undefined);
    const reader = new ObjectReader(access, description, levels[1]);
    const [chunk] = await reader.chunksOf(30n);
    reads.length = 0;
    await reader.readMeshNode(30n, chunk, signal);
    const path = `${levels[1].path}/vertices/c/${chunk.join("/")}`;
    const read = reads.filter((r) => r.path === path).reduce((sum, r) => sum + r.bytes, 0);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(files.get(path)!.length / 2);
    expect(await reader.meanEdgeLength()).toBeGreaterThan(0.5);
  });

  it("says what is wrong with a cell", () => {
    expect(() => blockSpans(Uint8Array.of(1, 0, 0))).toThrow("cut short");
    expect(() => blockSpans(Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0))).toThrow("version 2");
    expect(() => blockSpans(Uint8Array.of(1, 0, 0, 0, 9, 0, 0, 0))).toThrow("directory");
    expect(() => fragmentStep({ attributes: { encoding: "draco_fragments" } })).toThrow("quantization_step");
  });
});
