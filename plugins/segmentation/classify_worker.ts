/**
 * Works out what voxels look like (./features.ts) and to which class a
 * forest (./forest.ts) puts them, off the main thread.  Several of these run
 * side by side (./classifier.ts).
 *
 * In:  { type: "examples", id, block, size, eye, picks }  rows of features of the box's voxels `picks`
 *      { type: "grow", id, rows, classes, count, trees, seed, from }
 *      { type: "forest", id, forest }  the forest `classify` uses from now on
 *      { type: "classify", id, key?, block?, size?, eye?, chances? }  with a key the features are kept, and need no block again
 *      { type: "forget", id, keys }
 * Out: { type: "done", id, … } or { type: "error", id, message }
 */
/// <reference lib="webworker" />
import { featuresOf } from "./features.js";
import { chances, type Forest, grow, likeliest } from "./forest.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const kept = new Map<string, Float32Array>();
let forest: Forest | undefined;

function answer(data: any): [Record<string, unknown>, Transferable[]] {
  switch (data.type) {
    case "examples": {
      const all = featuresOf(data.block, data.size, data.eye);
      const picks = data.picks as Uint32Array;
      const n = data.voxels as number;
      const channels = all.length / n;
      const rows = new Float32Array(picks.length * channels);
      picks.forEach((v, i) => {
        for (let c = 0; c < channels; ++c) rows[i * channels + c] = all[c * n + v];
      });
      return [{ rows }, [rows.buffer]];
    }
    case "grow":
      return [{ grown: grow(data.rows, data.classes, data.count, data) }, []];
    case "forest":
      forest = data.forest;
      return [{}, []];
    case "classify": {
      if (forest === undefined) throw new Error("nothing has been learnt");
      let values = data.key === undefined ? undefined : kept.get(data.key);
      if (values === undefined) {
        if (data.block === undefined) return [{ missing: true }, []];
        values = featuresOf(data.block, data.size, data.eye);
        if (data.key !== undefined) kept.set(data.key, values);
      }
      const p = chances(forest, values, values.length / forest.features, true);
      const classes = likeliest(p, forest.classes);
      return data.chances ? [{ classes, chances: p }, [classes.buffer, p.buffer]] : [{ classes }, [classes.buffer]];
    }
    case "forget":
      for (const key of data.keys as string[]) kept.delete(key);
      return [{}, []];
  }
  throw new Error(`unknown request ${data.type}`);
}

scope.onmessage = ({ data }: MessageEvent) => {
  try {
    const [reply, transfer] = answer(data);
    scope.postMessage({ type: "done", id: data.id, ...reply }, transfer);
  } catch (e) {
    scope.postMessage({ type: "error", id: data.id, message: (e as Error).message });
  }
};
