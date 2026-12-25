/**
 * The Atlas panel's worker: reads a label volume (OME-Zarr, a NIfTI or MGH
 * read as virtual Zarr, or a precomputed segmentation, through the volume
 * view's reader) off the main thread, and counts its labels or finds a
 * region's voxel nearest a point (see ./labels.ts).
 *
 * In:  { type: "count", id, store, level? }  (level: by default the finest of at most 64 M voxels; one past COUNT_UNASKED is not read, only named)
 *      { type: "look", id, store }  (which values the image has: a small level, or a box in the middle of the smallest)
 *      { type: "nearest", id, store, level, labels, point, lo, hi }
 *      { type: "kind", id, store }  (what a Zarr Vectors store holds)
 *      { type: "cells", id, store, toFile, cells: { store?, kind, points?, toViews }, distance? }  (the region each cell lies in, and whether a border is within
 *        `distance` mm, one voxel by default.  `toFile`: from the views' places to the label image's own; `toViews`: from the cells' own to the views'; RAS mm, row after row.  Cells are the
 *        points of a Zarr Vectors store ("points"), the middles of a segmentation's objects ("objects"), or given ("given"))
 *      { type: "cancel", id }
 * Out: { type: "counted", id, level, size, sizes, voxelToRas, labels, counts, sums, bounds, unread }  (sizes: every level's, finest first; `part` the box's size when a look read only the middle; `unread`: pieces the server refused, counted as empty)
 *      { type: "large", id, level, size }
 *      { type: "nearest", id, voxel }
 *      { type: "kind", id, kind, points }
 *      { type: "cells", id, voxel, distance, places, values, near, total, beyond, empty, emptyNear, labels, counts, nearCounts, unread }  (`places`: x, y, z of each, RAS mm in the views)
 *      { type: "progress", id, done, total, what? }
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { apply4, invert4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";
import { httpAccess, levelPipeline, openZarrVectorsStore } from "neuroglancer-zarr-vectors/reader";
import { chunkRange, chunksIn } from "../luxar/view_math.js";
import { CellCounter, MOST_VOXELS_AWAY } from "./cells.js";
import { readerCache } from "../volume-view/volume_reader.js";
import { COUNT_UNASKED, countingLevel, LabelCounter, LOOK_VOXELS, LOOK_WHOLE, middleBox, NearestVoxel } from "./labels.js";

// zstd and the other codecs decode in the platform's async-computation worker.
setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const controllers = new Map<number, AbortController>();

// The last two stores kept open (their chunks are in the cache all the tools share).
const open = readerCache(2);

/** The most cells counted at once, and pieces of a store of points read at once. */
const MOST_CELLS = 2e7;
const AT_ONCE = 12;
/** The label image is read in blocks of about this many voxels a side, whole chunks where these are larger. */
const BLOCK = 128;

type Told = (what: string) => (done: number, total: number) => void;

/** Every point of a Zarr Vectors store of points, in the store's own coordinates. */
async function pointsOf(url: string, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<Float64Array> {
  const access = httpAccess(url);
  const store = await openZarrVectorsStore(access, []);
  const { geometryKind: kind } = store.description;
  if (kind !== "point_cloud") throw new Error(`the layer holds ${kind === "mesh" ? "surfaces" : "lines"}, not points`);
  const level = store.levels[0];
  if ((level.vertexCount ?? 0) > MOST_CELLS) throw new Error(`the layer has ${level.vertexCount!.toLocaleString("en")} points, and at most ${MOST_CELLS.toLocaleString("en")} are counted at once`);
  const chunks = chunksIn(chunkRange(Array.from(store.lowerBounds), Array.from(store.upperBounds), Array.from(level.chunkShape)));
  const pipeline = levelPipeline(access, store, level);
  const parts: Float32Array[] = new Array(chunks.length);
  let [next, done, n] = [0, 0, 0];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, chunks.length) }, async () => {
      while (next < chunks.length) {
        const k = next++;
        signal.throwIfAborted();
        const got = await pipeline.download(chunks[k], signal, { bridges: false });
        parts[k] = got === undefined ? new Float32Array(0) : got.positions.subarray(0, 3 * got.numOwnVertices);
        if ((n += parts[k].length / 3) > MOST_CELLS) throw new Error(`the layer has more than ${MOST_CELLS.toLocaleString("en")} points, the most counted at once`);
        progress(++done, chunks.length);
      }
    }),
  );
  const out = new Float64Array(3 * n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The middle of each object of a segmentation, in its file's own RAS mm: every voxel is read. */
async function middlesOf(url: string, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<Float64Array> {
  const { reader, levels } = await open(url);
  const counter = new LabelCounter();
  await reader.eachRawChunk(0, signal, (values, box) => counter.add(values, box), progress);
  const { counts, sums } = counter.result();
  const out = new Float64Array(3 * counts.length);
  counts.forEach((n, i) => out.set(apply4(levels[0].voxelToRas, [sums[3 * i] / n, sums[3 * i + 1] / n, sums[3 * i + 2] / n]), 3 * i));
  return out;
}

/** Points through a matrix, in place. */
function moveAll(points: Float64Array, m: Mat4): Float64Array {
  for (let i = 0; i < points.length; i += 3) {
    const [x, y, z] = [points[i], points[i + 1], points[i + 2]];
    for (let r = 0; r < 3; ++r) points[i + r] = m[4 * r] * x + m[4 * r + 1] * y + m[4 * r + 2] * z + m[4 * r + 3];
  }
  return points;
}

interface CellsAsked {
  store: string;
  toFile: number[];
  cells: { kind: "points" | "objects" | "given"; store?: string; points?: Float64Array; toViews: number[] };
  distance?: number;
}

/** Which region each cell lies in. */
async function countCells(id: number, { store, toFile, cells, distance: asked }: CellsAsked, signal: AbortSignal, told: Told): Promise<void> {
  const own = cells.kind === "given" ? Float64Array.from(cells.points!) : cells.kind === "points" ? await pointsOf(cells.store!, signal, told("Reading the cells")) : await middlesOf(cells.store!, signal, told("Finding each object's middle"));
  const places = moveAll(own, Float64Array.from(cells.toViews));
  const { reader, levels } = await open(store);
  const { size, voxelToRas } = levels[0];
  const voxel = [0, 1, 2].map((c) => Math.hypot(voxelToRas[c], voxelToRas[4 + c], voxelToRas[8 + c])) as Vec3;
  const most = MOST_VOXELS_AWAY * Math.min(...voxel);
  const distance = asked ?? Math.min(Math.max(...voxel), most);
  if (distance > most * (1 + 1e-6)) throw new Error(`with these voxels a border can be looked for up to ${Number((1000 * most).toPrecision(3))} µm away`);
  const counter = new CellCounter(moveAll(places.slice(), multiply4(invert4(voxelToRas), Float64Array.from(toFile))), size, voxel, distance);
  const { chunk } = reader.layout(0);
  // A few whole chunks, or a part of one larger than a block.
  const blocks = counter.blocks(chunk.map((c) => (c >= 2 * BLOCK ? c / Math.round(c / BLOCK) : c * Math.max(1, Math.floor(BLOCK / c)))).map(Math.ceil) as Vec3);
  const unread = { count: 0 };
  const progress = told("Finding the regions");
  for (const [i, { cells: inside, lo, hi }] of blocks.entries()) {
    signal.throwIfAborted();
    counter.add(inside, { lo, ...(await reader.exactRegion(0, { lo, hi }, signal, undefined, unread)) });
    progress(i + 1, blocks.length);
  }
  const { near: nearCounts, ...counts } = counter.result();
  const { values, near } = counter;
  postMessage({ type: "cells", id, voxel, distance, places, values, near, nearCounts, unread: unread.count, ...counts }, { transfer: [places.buffer, values.buffer, near.buffer, nearCounts.buffer, counts.labels.buffer, counts.counts.buffer] });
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
  const work = (async () => {
    if (msg.type === "kind") {
      const store = await openZarrVectorsStore(httpAccess(msg.store), []);
      postMessage({ type: "kind", id: msg.id, kind: store.description.geometryKind, points: store.levels[0]?.vertexCount });
      return;
    }
    if (msg.type === "cells") return await countCells(msg.id, msg, signal, (what) => (done, total) => postMessage({ type: "progress", id: msg.id, done, total, what }));
    const { reader, levels } = await open(msg.store);
    if (msg.type === "count" || msg.type === "look") {
      const sizes = levels.map((l) => l.size);
      const asked = typeof msg.level === "number" && msg.level >= 0 && msg.level < levels.length;
      const level = asked ? msg.level : countingLevel(sizes, msg.type === "look" ? LOOK_VOXELS : undefined);
      const voxels = sizes[level].reduce((a, b) => a * b, 1);
      if (msg.type === "count" && !asked && voxels > COUNT_UNASKED) {
        postMessage({ type: "large", id: msg.id, level, size: sizes[level] });
        return;
      }
      const part = msg.type === "look" && voxels > LOOK_WHOLE ? middleBox(sizes[level]) : undefined;
      const counter = new LabelCounter();
      const unread = { count: 0 };
      await reader.eachRawChunk(level, signal, (values, box) => counter.add(values, box), progress, part, unread);
      const r = counter.result();
      const { size, voxelToRas } = levels[level];
      postMessage({ type: "counted", id: msg.id, level, size, sizes, part: part?.hi.map((h, k) => h - part.lo[k]), voxelToRas: Array.from(voxelToRas), unread: unread.count, ...r }, { transfer: [r.labels.buffer, r.counts.buffer, r.sums.buffer, r.bounds.buffer] });
    } else if (msg.type === "nearest") {
      const nearest = new NearestVoxel(new Set(msg.labels as number[]), msg.point);
      await reader.eachRawChunk(msg.level, signal, (values, box) => nearest.add(values, box), progress, { lo: msg.lo, hi: msg.hi });
      postMessage({ type: "nearest", id: msg.id, voxel: nearest.best ?? null });
    } else {
      throw new Error(`unknown request ${msg.type}`);
    }
  })();
  work
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id: msg.id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(msg.id));
};
