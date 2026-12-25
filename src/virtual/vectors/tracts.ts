/**
 * Tractograms in formats that are read whole: DSI Studio's `.tt` and
 * `.tt.gz`, AFNI's `.niml.tract`, and VTK's lines (./vtk.ts).
 */
import type { TrkBatch } from "./trk.js";

export interface Tract {
  /** RAS+ mm, x y z each, every streamline's in turn. */
  points: Float32Array;
  /** Streamline i's points are [offsets[i], offsets[i + 1]). */
  offsets: Float64Array;
  /** Values at each point, side by side, and their names. */
  scalarNames: string[];
  scalars: Float32Array;
  /** Values of each streamline, side by side, and their names. */
  propertyNames: string[];
  properties: Float32Array;
}

export const TRACT_FILE = /\.(tt(\.gz)?|niml\.tract)$/i;

/** Streamlines handed on at a time. */
const BATCH = 20_000;

/** Hands a tract on in batches, as the readers of `.trk` and `.tck` do. */
export async function handOn(t: Tract, onBatch: (batch: TrkBatch) => void | Promise<void>): Promise<number> {
  const n = t.offsets.length - 1;
  const [ns, np] = [t.scalarNames.length, t.propertyNames.length];
  for (let a = 0; a < n; a += BATCH) {
    const b = Math.min(n, a + BATCH);
    const [p, q] = [t.offsets[a], t.offsets[b]];
    await onBatch({ points: t.points.subarray(3 * p, 3 * q), offsets: Uint32Array.from(t.offsets.subarray(a, b + 1), (o) => o - p), scalars: t.scalars.subarray(ns * p, ns * q), properties: t.properties.subarray(np * a, np * b) });
  }
  return n;
}

/** Whole streamlines by their ids. */
export function pick(t: Tract, ids: Uint32Array): { offsets: Uint32Array; points: Float32Array } {
  const offsets = new Uint32Array(ids.length + 1);
  ids.forEach((id, i) => (offsets[i + 1] = offsets[i] + t.offsets[id + 1] - t.offsets[id]));
  const points = new Float32Array(3 * offsets[ids.length]);
  ids.forEach((id, i) => points.set(t.points.subarray(3 * t.offsets[id], 3 * t.offsets[id + 1]), 3 * offsets[i]));
  return { offsets, points };
}

// ---------------------------------------------------------------- DSI Studio

/** A MATLAB version 4 file's matrices, column by column, as their stored bytes. */
export function parseMat4(bytes: Uint8Array): Map<string, { rows: number; columns: number; type: number; bytes: Uint8Array }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, { rows: number; columns: number; type: number; bytes: Uint8Array }>();
  const width = [8, 4, 4, 2, 2, 1];
  for (let at = 0; at + 20 <= bytes.length; ) {
    const [kind, rows, columns, imaginary, named] = [0, 4, 8, 12, 16].map((o) => view.getUint32(at + o, true));
    const type = Math.floor(kind / 10) % 10;
    if (kind >= 1000 || width[type] === undefined || named === 0 || named > 256 || imaginary !== 0) throw new Error("not a MATLAB version 4 file with bytes in the usual order");
    const name = new TextDecoder("latin1").decode(bytes.subarray(at + 20, at + 20 + named)).replace(/\0.*$/s, "");
    const start = at + 20 + named;
    const size = rows * columns * width[type];
    if (start + size > bytes.length) throw new Error("the file ends before its data does: it was not copied whole");
    out.set(name, { rows, columns, type, bytes: bytes.subarray(start, start + size) });
    at = start + size;
  }
  return out;
}

function matNumbers(m: { type: number; bytes: Uint8Array } | undefined): number[] | undefined {
  if (m === undefined) return undefined;
  const own = m.bytes.slice().buffer;
  return Array.from(new [Float64Array, Float32Array, Int32Array, Int16Array, Uint16Array, Uint8Array][m.type](own));
}

/**
 * DSI Studio's TinyTrack.  Each streamline is the bytes its points would
 * take at one byte a number, its first point as three whole numbers and
 * each next one as three steps of a byte, in 32nds of a voxel.
 */
export function parseTt(bytes: Uint8Array): Tract {
  const mat = parseMat4(bytes);
  const blocks: Uint8Array[] = [];
  for (const [name, m] of mat) if (/^track\d*$/.test(name)) blocks.push(m.bytes);
  if (blocks.length === 0) throw new Error("not a DSI Studio tract (it holds no track)");
  const to = matNumbers(mat.get("trans_to_mni") ?? mat.get("trans"));
  const voxel = matNumbers(mat.get("voxel_size")) ?? [1, 1, 1];
  const dims = matNumbers(mat.get("dimension")) ?? [0, 0, 0];
  // Without a matrix, DSI Studio's voxels run to the left, back and up.
  const m = to?.length === 16 ? to : [-voxel[0], 0, 0, (dims[0] - 1) * voxel[0], 0, -voxel[1], 0, (dims[1] - 1) * voxel[1], 0, 0, voxel[2], 0, 0, 0, 0, 1];
  let [lines, count] = [0, 0];
  for (const b of blocks) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let at = 0; at + 16 <= b.length; ++lines) {
      const size = view.getUint32(at, true);
      if (size % 3 !== 0 || size === 0 || at + size + 13 > b.length) throw new Error("the DSI Studio tract is damaged");
      count += size / 3;
      at += size + 13;
    }
  }
  const points = new Float32Array(3 * count);
  const offsets = new Float64Array(lines + 1);
  let [n, line] = [0, 0];
  for (const b of blocks) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let at = 0; at + 16 <= b.length; ) {
      const size = view.getUint32(at, true) / 3;
      let [x, y, z] = [view.getInt32(at + 4, true), view.getInt32(at + 8, true), view.getInt32(at + 12, true)];
      at += 16;
      for (let i = 0; i < size; ++i, ++n) {
        if (i > 0) {
          x += view.getInt8(at++);
          y += view.getInt8(at++);
          z += view.getInt8(at++);
        }
        for (let r = 0; r < 3; ++r) points[3 * n + r] = (m[4 * r] * x + m[4 * r + 1] * y + m[4 * r + 2] * z) / 32 + m[4 * r + 3];
      }
      offsets[++line] = n;
    }
  }
  // (A number for each streamline, where it was coloured by bundle.)
  const cluster = matNumbers(mat.get("cluster"));
  const own = cluster?.length === lines;
  return { points, offsets, scalarNames: [], scalars: new Float32Array(0), propertyNames: own ? ["cluster"] : [], properties: own ? Float32Array.from(cluster) : new Float32Array(0) };
}

// ---------------------------------------------------------------- AFNI

/** AFNI's `.niml.tract` (3dTrackID's): bundles of streamlines in LPS millimetres, each its number, how many numbers follow, and those. */
export function parseNimlTract(bytes: Uint8Array): Tract {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("latin1");
  let at = 0;
  const tag = (): string | undefined => {
    const from = bytes.indexOf(60, at);
    if (from === -1) return undefined;
    // (A ">" inside quotes does not end it.)
    let quoted = false;
    for (at = from + 1; at < bytes.length && (quoted || bytes[at] !== 62); ++at) if (bytes[at] === 34) quoted = !quoted;
    ++at;
    return decoder.decode(bytes.subarray(from, at));
  };
  const value = (t: string, key: string) => new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`).exec(t)?.[1];
  const pieces: Float32Array[] = [];
  const bundles: number[] = [];
  let t = tag();
  if (t === undefined || !/^<network\b/.test(t)) throw new Error("not an AFNI .niml.tract file");
  let bundle = 0;
  while ((t = tag()) !== undefined) {
    if (/^<bundle\b/i.test(t)) bundle = Number(value(t, "Bundle_Tag") ?? bundle);
    if (!/^<tracts\b/.test(t) || /\/>$/.test(t)) continue;
    const own = Number(value(t, "Bundle_Tag") ?? bundle);
    const form = value(t, "ni_form") ?? "text";
    const count = Number(value(t, "ni_dimen"));
    if (!/^binary/.test(form)) {
      const end = decoder.decode(bytes.subarray(at)).indexOf("</tracts");
      const words = decoder.decode(bytes.subarray(at, end === -1 ? bytes.length : at + end)).split(/\s+/).filter(Boolean).map(Number);
      for (let i = 0, w = 0; i < count; ++i) {
        const n = words[w + 1];
        pieces.push(Float32Array.from(words.slice(w + 2, w + 2 + n)));
        bundles.push(own);
        w += 2 + n;
      }
      at = end === -1 ? bytes.length : at + end;
      continue;
    }
    const little = form !== "binary.msbfirst";
    for (let i = 0; i < count; ++i) {
      if (at + 8 > bytes.length) throw new Error("the file ends before its tracts do: it was not copied whole");
      const n = view.getInt32(at + 4, little);
      at += 8;
      if (n < 0 || n % 3 !== 0 || at + 4 * n > bytes.length) throw new Error("the .niml.tract file is damaged, or was not copied whole");
      const own3 = new Float32Array(n);
      for (let k = 0; k < n; ++k, at += 4) own3[k] = view.getFloat32(at, little);
      pieces.push(own3);
      bundles.push(own);
    }
  }
  const offsets = new Float64Array(pieces.length + 1);
  pieces.forEach((p, i) => (offsets[i + 1] = offsets[i] + p.length / 3));
  const points = new Float32Array(3 * offsets[pieces.length]);
  pieces.forEach((p, i) => points.set(p, 3 * offsets[i]));
  for (let i = 0; i < points.length; ++i) if (i % 3 !== 2) points[i] = -points[i];
  return { points, offsets, scalarNames: [], scalars: new Float32Array(0), propertyNames: ["bundle"], properties: Float32Array.from(bundles) };
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/** A tract file read whole, by its name (not VTK's, which may hold a surface instead). */
export async function readTract(file: Blob, name: string): Promise<Tract> {
  const bytes = await gunzip(new Uint8Array(await file.arrayBuffer()));
  return /\.tract$/i.test(name) ? parseNimlTract(bytes) : parseTt(bytes);
}
