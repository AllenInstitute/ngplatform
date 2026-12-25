/**
 * Compares label images off the main thread: reads each on the first one's
 * grid (the nearest voxel) through the volume view's reader, and works out
 * scores (./scores.ts) or one combined image (./agreement.ts).
 *
 * In:  { type: "score", id, size, images: [{ store, level, affine }] (two), spacing, tolerance, voxelToRas }
 *      { type: "combine", id, size, images, method: "staple" | "votes", voxelToRas }
 *      { type: "chance", id, label }  (of the images combined last: `label` its place in the answer's labels)
 *      { type: "cancel", id }
 * Out: { type: "progress", id, done, total }
 *      { type: "scored", id, labels, scores, differ, map, unread }
 *      { type: "combined", id, labels, map, voxels, raters, pairs, rounds, tied, unread }
 *      { type: "chance", id, map }
 *      { type: "error", id, message }
 * `labels` are the images' own numbers (0 first), which scores and raters
 * give by their place; `map` a NIfTI file.
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import type { Unread } from "@ngplatform/sdk/pieces";
import { niftiFile, type TypedArray, type VoxelType } from "@ngplatform/sdk/volume_out";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { gridBlock } from "../volume-view/grid_block.js";
import { LabelNumbers, VolumeReader } from "../volume-view/volume_reader.js";
import { byVotes, chanceMap, type Combined, labelMap, pairDice, staple, type Votes, votesOf } from "./agreement.js";
import { counted, differences, measured } from "./scores.js";

setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

type Size = [number, number, number];
interface Of {
  store: string;
  level: number;
  affine: number[];
}

const BLOCK = 128;
const controllers = new Map<number, AbortController>();
/** What was combined last, for the maps asked of it after. */
let last: { votes: Votes; combined: Combined; size: Size; voxelToRas: number[] } | undefined;

/** The images' labels as places in one list, in the labels' order, 0 first. */
async function read(images: Of[], size: Size, signal: AbortSignal, unread: Unread, progress: (done: number, total: number) => void): Promise<{ labels: bigint[]; data: Uint16Array[] }> {
  const place = new Map<bigint, number>([[0n, 0]]);
  const across = size.map((n) => Math.ceil(n / BLOCK));
  const total = across[0] * across[1] * across[2] * images.length;
  let done = 0;
  const data: Uint16Array[] = [];
  for (const { store, level, affine } of images) {
    // 64-bit labels come by numbers of this reader's own.
    const numbers = new LabelNumbers();
    const reader = new VolumeReader(undefined, undefined, undefined, numbers);
    await reader.open([store], undefined, signal);
    const out = new Uint16Array(size[0] * size[1] * size[2]);
    const known = new Map<number, number>([[0, 0]]);
    const placeOf = (v: number): number => {
      let p = known.get(v);
      if (p !== undefined) return p;
      if (!(v > 0)) p = 0;
      else {
        const label = numbers.labels.length > 1 ? numbers.labels[v] : BigInt(Math.round(v));
        p = place.get(label);
        if (p === undefined) place.set(label, (p = place.size));
        if (p > 65535) throw new Error("they have more than 65,535 labels: objects, not kinds of tissue, whose numbers do not match from one image to another");
      }
      known.set(v, p);
      return p;
    };
    for (let z = 0; z < size[2]; z += BLOCK) {
      for (let y = 0; y < size[1]; y += BLOCK) {
        for (let x = 0; x < size[0]; x += BLOCK) {
          progress(done++, total);
          const n = [x, y, z].map((v, k) => Math.min(BLOCK, size[k] - v));
          const block = await gridBlock(reader, level, [x, y, z], n, affine, signal, unread, true);
          if (signal.aborted) throw new DOMException("cancelled", "AbortError");
          let [before, now] = [0, 0];
          for (let k = 0, i = 0; k < n[2]; ++k) {
            for (let j = 0; j < n[1]; ++j) {
              for (let h = 0, o = x + size[0] * (y + j + size[1] * (z + k)); h < n[0]; ++h, ++i, ++o) {
                const v = block[i];
                if (v !== before && v === v) [before, now] = [v, placeOf(v)];
                out[o] = v === v ? now : 0;
              }
            }
          }
        }
      }
    }
    data.push(out);
  }
  // In the labels' own order.
  const labels = [...place.keys()].sort((a, b) => (a < b ? -1 : 1));
  const to = new Uint16Array(labels.length);
  labels.forEach((l, i) => (to[place.get(l)!] = i));
  for (const d of data) for (let i = 0; i < d.length; ++i) d[i] = to[d[i]];
  return { labels, data };
}

const file = (data: TypedArray, type: VoxelType, size: Size, voxelToRas: number[], description: string, label: boolean) =>
  niftiFile({ data, type, size, voxelToRas: Float64Array.from(voxelToRas) }, { description, label });

self.onmessage = (event: MessageEvent) => {
  const msg = event.data;
  if (msg.type === "cancel") {
    controllers.get(msg.id)?.abort();
    return;
  }
  const controller = new AbortController();
  controllers.set(msg.id, controller);
  const { signal } = controller;
  const unread: Unread = { count: 0 };
  const progress = (done: number, total: number) => postMessage({ type: "progress", id: msg.id, done, total });
  const work = (async () => {
    if (msg.type === "score") {
      const { labels, data } = await read(msg.images, msg.size, signal, unread, progress);
      const [a, b] = data;
      const found = counted(a, b, msg.size);
      const scores = [];
      for (const [i, f] of found.entries()) {
        progress(i, found.length);
        scores.push(measured(f, a, b, msg.size, msg.spacing, msg.tolerance));
        // (A turn for "cancel".)
        await new Promise((r) => setTimeout(r, 0));
        if (signal.aborted) throw new DOMException("cancelled", "AbortError");
      }
      const where = differences(a, b);
      const differ = [0, 0, 0, 0];
      for (const v of where) ++differ[v];
      const map = file(where, "uint8", msg.size, msg.voxelToRas, "ngplatform Compare labels: where they differ", true);
      postMessage({ type: "scored", id: msg.id, labels, scores, differ: differ.slice(1), map, unread: unread.count }, { transfer: [map.buffer] });
    } else if (msg.type === "combine") {
      last = undefined;
      const { labels, data } = await read(msg.images, msg.size, signal, unread, progress);
      if (labels[labels.length - 1] >= 2n ** 32n) throw new Error("their labels are past 32 bits, more than a NIfTI file holds");
      const votes = votesOf(data);
      if (votes.patterns.length * labels.length > 2 ** 27) throw new Error("they have too many labels to combine here");
      const combined = msg.method === "votes" ? byVotes(votes, labels.length) : staple(votes, labels.length);
      last = { votes, combined, size: msg.size, voxelToRas: msg.voxelToRas };
      const own = Uint32Array.from(labels, Number);
      const voxels = new Float64Array(labels.length);
      const places = labelMap(votes, combined);
      for (const p of places) ++voxels[p];
      const small = own[own.length - 1] < 65536;
      const values = small ? places.map((p) => own[p]) : Uint32Array.from(places, (p) => own[p]);
      const map = file(values, small ? "uint16" : "uint32", msg.size, msg.voxelToRas, "ngplatform Compare labels: combined labels", true);
      postMessage({ type: "combined", id: msg.id, labels, map, voxels, raters: combined.raters, pairs: pairDice(votes), rounds: combined.rounds, tied: combined.tied, unread: unread.count }, { transfer: [map.buffer] });
    } else if (msg.type === "chance") {
      if (last === undefined) throw new Error("combine the labels again first");
      const map = file(chanceMap(last.votes, last.combined, msg.label), "float32", last.size, last.voxelToRas, "ngplatform Compare labels: how likely the label is", false);
      postMessage({ type: "chance", id: msg.id, map }, { transfer: [map.buffer] });
    } else throw new Error(`unknown request ${msg.type}`);
  })();
  work
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id: msg.id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(msg.id));
};
