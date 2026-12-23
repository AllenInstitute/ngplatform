/**
 * The time series worker: a {@link SeriesReader} per image behind
 * messages, so chunk decoding stays off the main thread.  The images share
 * one chunk cache.
 *
 * In:  { type: "open", id, url }
 *      { type: "mean", id, url, voxels: Int32Array, plan?: ReadPlan }
 *      { type: "cached", id, url, voxels: Int32Array }  (the finest level's mean if no chunk need be read)
 *      { type: "curves", id, url, level, at: number[], line }  (every voxel's curve, prepared and kept until the next)
 *      { type: "correlate", id, reference: Float32Array }  (r of the kept curves with this one)
 *      { type: "forget", id }  (the kept curves)
 *      { type: "cancel", id }
 * Out: { type: "opened", id, info }
 *      { type: "mean", id, values: Float32Array | null }
 *      { type: "curves", id, points, voxels, flat, missing }
 *      { type: "correlation", id, r: Float32Array, strongest }
 *      { type: "progress", id, done, total }
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { correlate, prepare, takenOff } from "./correlate.js";
import { ChunkCache, type LevelCurves, SeriesReader } from "./reader.js";

// zstd, blosc and gzip decode in the platform's async-computation worker.
setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const cache = new ChunkCache();
const readers = new Map<string, Promise<SeriesReader>>();
/** The curves a map is made from: one level of one image. */
let kept: { curves: LevelCurves; line: boolean } | undefined;
const controllers = new Map<number, AbortController>();

function correlation(reference: Float32Array) {
  if (kept === undefined) throw new Error("no curves are read");
  const { curves, line } = kept;
  if (reference.length !== curves.points) throw new Error(`the curve has ${reference.length} time points, the image ${curves.points}`);
  const what = prepare(reference, 0, reference.length, takenOff(reference.length, line));
  if (what === "flat") throw new Error(`the curve it is compared with is flat${line ? " (once its drift is taken off)" : ""}`);
  if (what === "missing") throw new Error("the curve it is compared with has no value at some time points");
  return correlate(curves.parts, reference, curves.voxels);
}

function readerOf(url: string): Promise<SeriesReader> {
  let reader = readers.get(url);
  if (reader === undefined) {
    const r = new SeriesReader(cache);
    readers.set(url, (reader = r.open(url).then(() => r)));
    reader.catch(() => readers.delete(url));
  }
  return reader;
}

self.onmessage = (event: MessageEvent) => {
  const msg = event.data;
  if (msg.type === "cancel") {
    controllers.get(msg.id)?.abort();
    return;
  }
  const controller = new AbortController();
  controllers.set(msg.id, controller);
  const { signal } = controller;
  const progress = (done: number, total: number) => postMessage({ type: "progress", id: msg.id, done, total });
  let work: Promise<void>;
  if (msg.type === "open") {
    work = readerOf(msg.url).then((r) => postMessage({ type: "opened", id: msg.id, info: r.info }));
  } else if (msg.type === "mean") {
    work = readerOf(msg.url)
      .then((r) => r.mean(msg.voxels, signal, progress, msg.plan))
      .then((values) => postMessage({ type: "mean", id: msg.id, values }, { transfer: [values.buffer] }));
  } else if (msg.type === "cached") {
    work = readerOf(msg.url)
      .then((r) => r.meanIfCached(msg.voxels))
      .then((values) => postMessage({ type: "mean", id: msg.id, values: values ?? null }, { transfer: values ? [values.buffer] : [] }));
  } else if (msg.type === "curves") {
    // The last ones go first: two would not fit.
    kept = undefined;
    work = readerOf(msg.url)
      .then((r) => r.curves(msg.level, msg.at, msg.line, signal, progress))
      .then((curves) => {
        signal.throwIfAborted();
        kept = { curves, line: msg.line };
        const { points, voxels, flat, missing } = curves;
        postMessage({ type: "curves", id: msg.id, points, voxels, flat, missing });
      });
  } else if (msg.type === "correlate") {
    work = Promise.resolve().then(() => {
      const { r, strongest } = correlation(msg.reference);
      postMessage({ type: "correlation", id: msg.id, r, strongest }, { transfer: [r.buffer] });
    });
  } else if (msg.type === "forget") {
    kept = undefined;
    work = Promise.resolve(postMessage({ type: "forgotten", id: msg.id }));
  } else {
    work = Promise.reject(new Error(`unknown request ${msg.type}`));
  }
  work
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id: msg.id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(msg.id));
};
