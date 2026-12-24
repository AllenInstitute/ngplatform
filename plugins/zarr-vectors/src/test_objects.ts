/** @file What the readers give for a store's objects, in a form tests can compare. */

import { expect } from "vitest";
import type { LevelPipeline } from "./chunk_pipeline.js";
import type { ObjectReader } from "./object_reader.js";
import type { ExpectedObject } from "./test_fixtures.js";

const signal = new AbortController().signal;

/** A vertex by its position: all are distinct in these stores. */
const at = (positions: ArrayLike<number>, v: number) =>
  [0, 1, 2].map((d) => Math.fround(positions[3 * v + d])).join(",");
/** Lines or faces as their corners, in an order of their own. */
const shape = (corners: string[]) => corners.sort().join(" | ");

/** An object as the tests compare it. */
export interface Seen {
  /** `position: tag`, sorted. */
  vertices: string[];
  edges: string[];
  faces: string[];
}

export function expected({ positions, tag, edges, faces }: ExpectedObject): Seen {
  const flat = positions.flat();
  const shapes = (rows: number[][] = []) => rows.map((r) => shape(r.map((v) => at(flat, v)))).sort();
  return {
    vertices: positions.map((_, v) => `${at(flat, v)}: ${tag[v]}`).sort(),
    edges: shapes(edges),
    faces: shapes(faces),
  };
}

export const allExpected = (objects: Record<string, ExpectedObject>) =>
  Object.fromEntries(Object.entries(objects).map(([id, o]) => [id, expected(o)]));

/** Every object of a level, gathered from the chunks the dense view draws. `tag` is that attribute's place. */
export async function denseObjects(
  pipeline: LevelPipeline,
  chunks: readonly string[],
  tag: number,
): Promise<Record<string, Seen>> {
  const out: Record<string, Seen> = {};
  for (const key of chunks) {
    const chunk = await pipeline.download(key.split(".").map(Number), signal);
    if (chunk === undefined) continue;
    const idOf = (v: number) =>
      String(BigInt(chunk.segmentIds[2 * v]) | (BigInt(chunk.segmentIds[2 * v + 1]) << 32n));
    const seen = (v: number) => (out[idOf(v)] ??= { vertices: [], edges: [], faces: [] });
    for (let v = 0; v < chunk.numOwnVertices; ++v) {
      seen(v).vertices.push(`${at(chunk.positions, v)}: ${chunk.attributes[tag][v]}`);
    }
    for (let e = 0; e < chunk.edges.length; e += 2) {
      const ends = [chunk.edges[e], chunk.edges[e + 1]];
      expect(idOf(ends[0])).toBe(idOf(ends[1]));
      seen(ends[0]).edges.push(shape(ends.map((v) => at(chunk.positions, v))));
    }
    for (let f = 0; f < chunk.faces.length; f += 3) {
      const corners = [...chunk.faces.subarray(f, f + 3)];
      seen(corners[0]).faces.push(shape(corners.map((v) => at(chunk.positions, v))));
    }
  }
  for (const o of Object.values(out)) for (const list of Object.values(o)) list.sort();
  return out;
}

/** Objects read one by one, as Neuroglancer's skeleton and mesh layers do: of a mesh, its faces only. */
export async function objectsAlone(
  reader: ObjectReader,
  ids: readonly string[],
  tag: number,
  mesh: boolean,
): Promise<Record<string, Seen>> {
  const out: Record<string, Seen> = {};
  for (const id of ids) {
    const seen: Seen = { vertices: [], edges: [], faces: [] };
    out[id] = seen;
    if (mesh) {
      for (const chunk of await reader.chunksOf(BigInt(id))) {
        const { positions, indices } = await reader.readMeshNode(BigInt(id), chunk, signal);
        for (let f = 0; f < indices.length; f += 3) {
          seen.faces.push(shape([...indices.subarray(f, f + 3)].map((v) => at(positions, v))));
        }
      }
      seen.faces.sort();
      continue;
    }
    const { positions, edges, attributes } = await reader.readSkeleton(BigInt(id), signal);
    for (let v = 0; v < positions.length / 3; ++v) seen.vertices.push(`${at(positions, v)}: ${attributes[tag][v]}`);
    for (let e = 0; e < edges.length; e += 2) seen.edges.push(shape([at(positions, edges[e]), at(positions, edges[e + 1])]));
    seen.vertices.sort();
    seen.edges.sort();
  }
  return out;
}

/** What the dense view shows: objects with vertices. */
export const drawn = (objects: Record<string, Seen>) =>
  Object.fromEntries(Object.entries(objects).filter(([, o]) => o.vertices.length > 0));

/** What a mesh layer shows. */
export const facesOnly = (objects: Record<string, Seen>) =>
  Object.fromEntries(Object.entries(objects).map(([id, o]) => [id, { ...o, vertices: [] }]));
