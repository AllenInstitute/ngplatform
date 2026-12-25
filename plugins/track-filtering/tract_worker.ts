/**
 * ./tract_maths.ts off the main thread.
 *
 * In:  { id, type: "along" | "measured" | "compared" | "clustered", args }
 * Out: { id, type: "answer", answer } | { id, type: "error", message }
 */
import { along, clustered, compared, measured } from "./tract_maths.js";

const WORK = { along, measured, compared, clustered } as Record<string, (...args: any[]) => unknown>;

self.onmessage = ({ data: { id, type, args } }: MessageEvent) => {
  if (type === "cancel") return;
  try {
    postMessage({ id, type: "answer", answer: WORK[type](...args) });
  } catch (e) {
    postMessage({ id, type: "error", message: (e as Error).message });
  }
};
