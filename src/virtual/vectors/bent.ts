/**
 * Lines, surfaces and points moved by a warp: a file that holds the data's own
 * file beside the warp, read as the data's own file would be, with every point
 * moved on the way in.  So the store made from it is one like any other, its
 * cells and levels laid out where the points have gone.
 */
import { invert4, type Mat4 } from "../../core/mat4.js";
import { PointMover, readWarpBlob } from "../warp_field.js";

export const BENT_FILE = /\.vbent$/i;

export interface Bending {
  /** Points as the file has them to RAS mm in the image they lie in now. */
  place: Mat4;
  /** Millimetres in one unit of the file's points; they stay in that unit. */
  unitMm: number;
  /** From the image that moves to the one that stays, or the other way. */
  way: "toFixed" | "toMoving";
}

/** Moves points in place. */
export type Move = (points: Float32Array | Float64Array) => void;

interface Head {
  place: number[];
  unitMm: number;
  way: Bending["way"];
  warp: number;
  /** The data's file, then those read with it. */
  files: { name: string; size: number }[];
}

/** The data's file, those read with it, and the warp (`warpBlob`), as one file; nothing is read. */
export function bentFile(file: File, related: Record<string, File>, warp: Blob, { place, unitMm, way }: Bending): File {
  const files: [string, File][] = [[file.name, file], ...Object.entries(related)];
  const head: Head = { place: [...place], unitMm, way, warp: warp.size, files: files.map(([name, f]) => ({ name, size: f.size })) };
  const text = new TextEncoder().encode(JSON.stringify(head));
  return new File([Uint32Array.of(text.length), text, warp, ...files.map(([, f]) => f)], `${file.name}.vbent`, { lastModified: file.lastModified });
}

export async function openBent(blob: Blob): Promise<{ file: File; related: Record<string, File>; move: Move; mirrored: boolean }> {
  const length = new DataView(await blob.slice(0, 4).arrayBuffer()).getUint32(0, true);
  const head = JSON.parse(await blob.slice(4, 4 + length).text()) as Head;
  let at = 4 + length;
  const field = await readWarpBlob(blob.slice(at, at + head.warp));
  at += head.warp;
  const files = head.files.map(({ name, size }) => {
    const part = new File([blob.slice(at, at + size)], name);
    at += size;
    return part;
  });
  const mover = new PointMover(field);
  const place = Float64Array.from(head.place);
  const after = invert4(Float64Array.from([head.unitMm, 0, 0, 0, 0, head.unitMm, 0, 0, 0, 0, head.unitMm, 0, 0, 0, 0, 1]));
  const det = (m: Mat4) => m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
  return {
    file: files[0],
    related: Object.fromEntries(files.slice(1).map((f, i) => [head.files[i + 1].name, f])),
    move: (points) => mover.moveAll(points, head.way, place, after),
    // A map that mirrors turns every triangle's front to its back.
    mirrored: det(place) * det(field.fromGrid) * det(field.toGrid) < 0,
  };
}
