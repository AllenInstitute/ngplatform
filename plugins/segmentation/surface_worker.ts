/**
 * Makes a segment's surface off the main thread (./surface.ts), and writes it as a file.
 *
 * In:  { type: "surface", id, name, format, ...SurfaceRequest }
 * Out: { type: "done", id, bytes, triangles } or { type: "error", id, message }
 */
/// <reference lib="webworker" />
import { objFile, plyFile, stlFile } from "@ngplatform/sdk/mesh_out";
import { makeSurface } from "./surface.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const WRITERS = { ply: plyFile, stl: stlFile, obj: objFile };

scope.onmessage = ({ data }: MessageEvent) => {
  if (data.type !== "surface") return;
  try {
    const surface = makeSurface(data);
    const triangles = surface.triangles.length / 3;
    const bytes = WRITERS[data.format as keyof typeof WRITERS]({ ...surface, triangleObject: new Uint32Array(triangles), objects: [data.name] });
    scope.postMessage({ type: "done", id: data.id, bytes, triangles }, [bytes.buffer as ArrayBuffer]);
  } catch (e) {
    scope.postMessage({ type: "error", id: data.id, message: (e as Error).message });
  }
};
