/**
 * Reads warp files (./warps.ts), and whole stores of lines and points to be
 * moved by them, off the main thread.
 *
 * In:  { id, type: "read", files, stores: { moving?, fixed? }, place?: { moving, fixed } } (the stores of the images a file
 *        may need; where the views show the two images, for a warp between their files)
 *      { id, type: "points", warp, way, points } (RAS mm, x y z after each other)
 *      { id, type: "store", store, unitMm } (a Zarr Vectors store's address)
 *      { type: "cancel", id }
 * Out: { id, type: "answer", … } | { id, type: "progress", what, done, total }
 *      { id, type: "error", message }
 */
import { httpAccess, ObjectReader, openZarrVectorsStore, readObjectTable } from "neuroglancer-zarr-vectors/reader";
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { graphmlFile } from "@ngplatform/sdk/graph_out";
import { trxFile } from "@ngplatform/sdk/tract_out";
import { placedWarp, PointMover, readWarpBlob, warpBlob } from "@ngplatform/sdk/warps";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { asStored, VolumeReader } from "../volume-view/volume_reader.js";
import { identity4 } from "./fit.js";
import type { CopiedStore, WarpAnswer } from "./warp_layers.js";
import { type NamedFile, NeedsImage, type Placed, readWarp } from "./warps.js";

setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

/** The most points of a store that are read whole: lines, and (kept as text) graphs. */
const MOST_LINES = 8e6;
const MOST_NODES = 1e6;

const running = new Map<number, AbortController>();

async function placed(store: string | undefined, signal: AbortSignal): Promise<Placed | undefined> {
  if (store === undefined) return undefined;
  return asStored((await new VolumeReader().open([store], undefined, signal)).levels[0]);
}

async function read(files: NamedFile[], stores: { moving?: string; fixed?: string }, place: { moving: number[]; fixed: number[] } | undefined, signal: AbortSignal): Promise<WarpAnswer> {
  try {
    const { program, what, field: own, summary } = await readWarp(files, { moving: await placed(stores.moving, signal), fixed: await placed(stores.fixed, signal) });
    const field = place === undefined ? own : placedWarp(own, { moving: Float64Array.from(place.moving), fixed: Float64Array.from(place.fixed) });
    return { program, what, summary, size: field.size, spacing: field.spacing, warp: warpBlob(field) };
  } catch (e) {
    if (e instanceof NeedsImage) return { needs: e.which };
    throw e;
  }
}

/** A store of lines or of a graph as a file in mm, to be read again with its points moved. */
async function copied(id: number, url: string, unitMm: number, signal: AbortSignal): Promise<CopiedStore> {
  const access = httpAccess(url);
  const store = await openZarrVectorsStore(access, undefined);
  const { geometryKind: kind } = store.description;
  const at = store.levels[0];
  const table = await readObjectTable(access, at.path);
  const lines = kind === "streamline" || kind === "polyline";
  if (kind === "mesh") throw new Error("surfaces are moved from their own file: open the surface's file (GIFTI, OBJ, PLY, STL) rather than its store");
  if (table === undefined) throw new Error("the store has no objects, so it cannot be read whole: open the file it was made from");
  const most = lines ? MOST_LINES : MOST_NODES;
  if (at.vertexCount !== undefined && at.vertexCount > most) throw new Error(`it has ${at.vertexCount.toLocaleString("en")} points, and at most ${most.toLocaleString("en")} are moved at once`);
  const reader = new ObjectReader(access, store.description, at);
  const progress = (done: number, total: number) => postMessage({ id, type: "progress", what: "Reading", done, total });
  const ids = Array.from({ length: table.numObjects }, (_, i) => table.segmentIds[i]);
  // (The store's own coordinates, as the layer's transform takes them.)
  const inMm = (positions: Float32Array) => {
    for (let i = 0; i < positions.length; ++i) positions[i] *= unitMm;
    return positions;
  };
  if (lines && store.description.linksConvention === "implicit_sequential") {
    const { offsets, positions } = await reader.readCurves(ids, signal, progress);
    return { bytes: await trxFile({ offsets, positions: inMm(positions) }), extension: ".trx", lost: store.description.attributes.map((a) => a.name) };
  }
  const parts: Awaited<ReturnType<ObjectReader["readSkeleton"]>>[] = new Array(ids.length);
  let [next, done] = [0, 0];
  await Promise.all(
    Array.from({ length: Math.min(8, ids.length) }, async () => {
      while (next < ids.length) {
        const k = next++;
        signal.throwIfAborted();
        parts[k] = await reader.readSkeleton(ids[k], signal);
        if (++done % 50 === 0 || done === ids.length) progress(done, ids.length);
      }
    }),
  );
  const n = parts.reduce((sum, p) => sum + p.positions.length / 3, 0);
  const positions = new Float32Array(3 * n);
  const edges = new Uint32Array(parts.reduce((sum, p) => sum + p.edges.length, 0));
  const kept = store.description.attributes.map((a, k) => ({ name: a.name, k, values: new Float32Array(n), one: a.components === 1 })).filter((a) => a.one);
  let [p, e] = [0, 0];
  for (const part of parts) {
    positions.set(part.positions, 3 * p);
    part.edges.forEach((v, i) => (edges[e + i] = v + p));
    for (const a of kept) a.values.set(part.attributes[a.k], p);
    p += part.positions.length / 3;
    e += part.edges.length;
  }
  return { bytes: graphmlFile(inMm(positions), edges, kept), extension: ".graphml", lost: [] };
}

self.onmessage = async ({ data }: MessageEvent) => {
  const { id, type } = data;
  if (type === "cancel") return running.get(id)?.abort();
  const stop = new AbortController();
  running.set(id, stop);
  try {
    if (type === "read") postMessage({ id, type: "answer", ...(await read(data.files, data.stores, data.place, stop.signal)) });
    else if (type === "points") {
      const points = Float64Array.from(data.points);
      new PointMover(await readWarpBlob(data.warp)).moveAll(points, data.way, identity4(), identity4());
      postMessage({ id, type: "answer", points }, { transfer: [points.buffer] });
    } else {
      const got = await copied(id, data.store, data.unitMm, stop.signal);
      postMessage({ id, type: "answer", ...got }, { transfer: [got.bytes.buffer as ArrayBuffer] });
    }
  } catch (e) {
    postMessage({ id, type: "error", message: (e as Error).message });
  } finally {
    running.delete(id);
  }
};
