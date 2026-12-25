/**
 * Cuts a clump into the objects that touch in it, off the main thread
 * (./split.ts).
 *
 * In:  { type: "split", id, clump, n, spacing, neck }
 * Out: { type: "done", id, labels, count } or { type: "error", id, message }
 */
/// <reference lib="webworker" />
import { split } from "./split.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent) => {
  if (data.type !== "split") return;
  try {
    const { labels, count } = split(data.clump, data.n, data.spacing, data.neck);
    scope.postMessage({ type: "done", id: data.id, labels, count }, [labels.buffer]);
  } catch (e) {
    scope.postMessage({ type: "error", id: data.id, message: (e as Error).message });
  }
};
