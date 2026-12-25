/**
 * The time series worker: a {@link SeriesReader} per image behind
 * messages, so chunk decoding stays off the main thread.  The images share
 * one chunk cache.
 *
 * In:  { type: "open", id, url }
 *      { type: "mean", id, url, voxels: Int32Array, plan?: ReadPlan }
 *      { type: "parcels", id, url, parcel: Uint16Array, count, at }  (each parcel's mean course; `parcel` numbers the volume's voxels from 1)
 *      { type: "cached", id, url, voxels: Int32Array }  (the finest level's mean if no chunk need be read)
 *      { type: "curves", id, url, level, at: number[], line }  (every voxel's curve, prepared and kept until the next)
 *      { type: "correlate", id, reference: Float32Array | number }  (r of the kept curves with this one, or with a voxel's of theirs)
 *      { type: "forget", id }  (the kept curves)
 *      { type: "again", id }  (what the server refused is asked for again when next wanted)
 *      { type: "cancel", id }
 * Out: { type: "opened", id, info }
 *      { type: "parcels", id, values: Float64Array, unread }  (one parcel's course after another)
 *      { type: "mean", id, values: Float32Array | null, unread }  (`unread`: pieces the server refused, taken as empty)
 *      { type: "curves", id, points, voxels, flat, missing, unread }
 *      { type: "correlation", id, r: Float32Array, strongest }
 *      { type: "progress", id, done, total }
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { correlateWith, type LevelCurves } from "./correlate.js";
import { ChunkCache, SeriesReader } from "./reader.js";

// zstd, blosc and gzip decode in the platform's async-computation worker.
setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const cache = new ChunkCache();
const readers = new Map<string, Promise<SeriesReader>>();
/** The curves a map is made from: one level of one image. */
let kept: { curves: LevelCurves; line: boolean } | undefined;
const controllers = new Map<number, AbortController>();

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
  const unread = { count: 0 };
  let work: Promise<void>;
  if (msg.type === "open") {
    work = readerOf(msg.url).then((r) => postMessage({ type: "opened", id: msg.id, info: r.info }));
  } else if (msg.type === "mean") {
    work = readerOf(msg.url)
      .then((r) => r.mean(msg.voxels, signal, progress, msg.plan, unread))
      .then((values) => postMessage({ type: "mean", id: msg.id, values, unread: unread.count }, { transfer: [values.buffer] }));
  } else if (msg.type === "cached") {
    work = readerOf(msg.url)
      .then((r) => r.meanIfCached(msg.voxels, unread))
      .then((values) => postMessage({ type: "mean", id: msg.id, values: values ?? null, unread: unread.count }, { transfer: values ? [values.buffer] : [] }));
  } else if (msg.type === "parcels") {
    work = readerOf(msg.url)
      .then((r) => r.parcels(msg.parcel, msg.count, msg.at, signal, progress, unread))
      .then((values) => postMessage({ type: "parcels", id: msg.id, values, unread: unread.count }, { transfer: [values.buffer] }));
  } else if (msg.type === "curves") {
    // The last ones go first: two would not fit.
    kept = undefined;
    work = readerOf(msg.url)
      .then((r) => r.curves(msg.level, msg.at, msg.line, signal, progress))
      .then((curves) => {
        signal.throwIfAborted();
        kept = { curves, line: msg.line };
        const { parts: _parts, ...counts } = curves;
        postMessage({ type: "curves", id: msg.id, ...counts });
      });
  } else if (msg.type === "correlate") {
    work = Promise.resolve().then(() => {
      if (kept === undefined) throw new Error("no curves are read");
      const { r, strongest } = correlateWith(kept.curves, msg.reference, kept.line);
      postMessage({ type: "correlation", id: msg.id, r, strongest }, { transfer: [r.buffer] });
    });
  } else if (msg.type === "again") {
    // The readers too: each remembers the shards it was refused.
    readers.clear();
    work = cache.forgetRefused().then(() => postMessage({ type: "asked", id: msg.id }));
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
