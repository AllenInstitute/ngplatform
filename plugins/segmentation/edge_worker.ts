/**
 * Grows a structure from clicks to its edge, off the main thread (./edge.ts).
 *
 * In:  { type: "grow", id, values, n, wanted, unwanted }
 * Out: { type: "done", id, mask, limited } or { type: "error", id, message }
 */
/// <reference lib="webworker" />
import { growToEdge } from "./edge.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent) => {
  if (data.type !== "grow") return;
  try {
    const { mask, limited } = growToEdge(data.values, data.n, data.wanted, data.unwanted);
    scope.postMessage({ type: "done", id: data.id, mask, limited }, [mask.buffer]);
  } catch (e) {
    scope.postMessage({ type: "error", id: data.id, message: (e as Error).message });
  }
};
