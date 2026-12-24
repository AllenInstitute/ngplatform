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
 * @file A `vertices` cell with one Draco bitstream for each fragment
 * (`encoding: "draco_fragments"`): a directory of block lengths, then the
 * blocks, each a fragment's vertices and its faces.  An object's surface in a
 * chunk is read with two byte ranges: the directory, then its block.
 */

import { decodeDraco } from "neuroglancer/unstable/mesh/draco/index.js";

const VERSION = 1;
const HEAD_BYTES = 8;

/** Rows of a chunk with their faces, which name rows of the chunk. */
export interface SurfaceRows {
  positions: Float32Array;
  faces: Uint32Array;
}

/** The grid a level's positions are on, where its vertices are stored this way. */
export function fragmentStep(vertices: any): number | undefined {
  if (vertices?.attributes?.encoding !== "draco_fragments") return undefined;
  const step = Number(vertices.attributes.quantization_step);
  if (!(step > 0)) {
    throw new Error("draco_fragments vertices without a quantization_step");
  }
  return step;
}

/** How long the directory of a cell with this many fragments is. */
export function directoryBytes(fragments: number) {
  return HEAD_BYTES + 4 * fragments;
}

/** Begin and end of each block, from a cell or only its directory. */
export function blockSpans(cell: Uint8Array): [number, number][] {
  const view = new DataView(cell.buffer, cell.byteOffset, cell.byteLength);
  if (cell.byteLength < HEAD_BYTES) {
    throw new Error("a draco_fragments cell is cut short");
  }
  if (view.getUint8(0) !== VERSION) {
    throw new Error(
      `draco_fragments cell version ${view.getUint8(0)} is not supported`,
    );
  }
  const n = view.getUint32(4, true);
  if (cell.byteLength < directoryBytes(n)) {
    throw new Error("a draco_fragments cell is cut short in its directory");
  }
  let at = directoryBytes(n);
  return Array.from({ length: n }, (_, k) => {
    const begin = at;
    at += view.getUint32(HEAD_BYTES + 4 * k, true);
    return [begin, at];
  });
}

/** One block: its positions on the level's grid, and faces of its own rows. */
export async function decodeBlock(
  block: Uint8Array,
  step: number,
): Promise<SurfaceRows> {
  if (block.byteLength === 0) {
    return { positions: new Float32Array(0), faces: new Uint32Array(0) };
  }
  const { vertexPositions, indices } = await decodeDraco(block);
  const positions = vertexPositions as Float32Array;
  // Pieces that meet at a chunk's face give the same numbers there.
  for (let i = 0; i < positions.length; ++i) {
    positions[i] = Math.round(positions[i] / step) * step;
  }
  return { positions, faces: Uint32Array.from(indices) };
}

/** A whole cell, its fragments one after the other. */
export async function decodeCell(
  cell: Uint8Array,
  step: number,
): Promise<SurfaceRows> {
  const blocks: SurfaceRows[] = [];
  for (const [begin, end] of blockSpans(cell)) {
    if (end > cell.byteLength) {
      throw new Error("a draco_fragments cell's blocks go past its end");
    }
    blocks.push(await decodeBlock(cell.subarray(begin, end), step));
  }
  const positions = new Float32Array(
    blocks.reduce((n, b) => n + b.positions.length, 0),
  );
  const faces = new Uint32Array(blocks.reduce((n, b) => n + b.faces.length, 0));
  let row = 0;
  let face = 0;
  for (const b of blocks) {
    positions.set(b.positions, 3 * row);
    for (let i = 0; i < b.faces.length; ++i) faces[face + i] = b.faces[i] + row;
    row += b.positions.length / 3;
    face += b.faces.length;
  }
  return { positions, faces };
}
