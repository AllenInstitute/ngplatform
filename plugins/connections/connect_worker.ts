/**
 * Works out matrices and measures off the main thread, by ./assign.ts,
 * ./correlate.ts and ./measures.ts.
 *
 * In:  { type: "regions", id, volume, count }  (the label image to find streamlines' ends in, kept)
 *      { type: "between", id, radius }  (starts counting afresh)
 *      { type: "add", id, offsets, positions, toVoxel, toMm, values? }  (streamlines in their store's coordinates)
 *      { type: "counted", id }
 *      { type: "alike", id, courses, points, cleaning, partial, shrink }
 *      { type: "measured", id, matrix, n, kept }
 * Out: { type: "done", id, answer } or { type: "error", id, message }
 */
import { Between, EndFinder, type RegionVolume } from "./assign.js";
import { alike, cleaned, type Cleaning } from "./correlate.js";
import { type Kept, links, measures } from "./measures.js";

let volume: RegionVolume | undefined;
let regions = 0;
let sums: { between: Between; finder: EndFinder } | undefined;

/** Streamlines in voxels, and how long each is in mm. */
export function placed(offsets: Uint32Array, positions: Float32Array, m: ArrayLike<number>, mm: ArrayLike<number>): { positions: Float64Array; lengths: Float64Array } {
  const out = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) for (let r = 0; r < 3; ++r) out[i + r] = m[4 * r] * positions[i] + m[4 * r + 1] * positions[i + 1] + m[4 * r + 2] * positions[i + 2] + m[4 * r + 3];
  const lengths = new Float64Array(offsets.length - 1);
  for (let t = 0; t < lengths.length; ++t) {
    for (let i = 3 * offsets[t] + 3; i < 3 * offsets[t + 1]; i += 3) lengths[t] += Math.hypot((positions[i] - positions[i - 3]) * mm[0], (positions[i + 1] - positions[i - 2]) * mm[1], (positions[i + 2] - positions[i - 1]) * mm[2]);
  }
  return { positions: out, lengths };
}

/** Answers a message; apart from `onmessage` so that a test can ask. */
export function answer(msg: any): { answer: unknown; transfer: Transferable[] } {
  switch (msg.type) {
    case "regions":
      volume = msg.volume;
      regions = msg.count;
      sums = undefined;
      return { answer: undefined, transfer: [] };
    case "between":
      if (volume === undefined) throw new Error("no regions are read");
      sums = { between: new Between(regions), finder: new EndFinder(volume, msg.radius) };
      return { answer: undefined, transfer: [] };
    case "add": {
      const { positions, lengths } = placed(msg.offsets, msg.positions, msg.toVoxel, msg.toMm);
      sums!.between.add({ offsets: msg.offsets, positions }, sums!.finder, lengths, msg.values);
      return { answer: undefined, transfer: [] };
    }
    case "counted": {
      const { between } = sums!;
      sums = undefined;
      return { answer: { ...between }, transfer: [between.count, between.length, between.inverse, between.value, between.valued].map((a) => a.buffer) };
    }
    case "alike": {
      const { courses, points, cleaning, partial, shrink } = msg as { courses: Float64Array; points: number; cleaning: Cleaning; partial: boolean; shrink: boolean };
      const each = Array.from({ length: courses.length / points }, (_, i) => courses.slice(i * points, (i + 1) * points));
      const c = cleaned(each, cleaning);
      if (c.left < 3) throw new Error("what is taken off leaves nothing of the time courses: take off fewer, or slower, ones");
      const r = alike(c.courses, partial, shrink);
      return { answer: { ...r, left: c.left }, transfer: [r.matrix.buffer] };
    }
    case "measured": {
      const w = links(msg.matrix as Float64Array, msg.n, msg.kept as Kept);
      return { answer: { links: w, measures: measures(w, msg.n) }, transfer: [w.buffer] };
    }
    default:
      throw new Error(`unknown request ${msg.type}`);
  }
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  self.onmessage = (event: MessageEvent) => {
    const { id } = event.data;
    try {
      const { answer: a, transfer } = answer(event.data);
      postMessage({ type: "done", id, answer: a }, { transfer });
    } catch (e) {
      postMessage({ type: "error", id, message: (e as Error).message });
    }
  };
}
