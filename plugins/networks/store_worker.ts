/**
 * Reads a network from a Zarr Vectors store at one level: every point of
 * every object, their links, and their values.
 *
 * In:  { id, type: "levels", store } | { id, type: "read", store, level }
 *      { type: "cancel", id }
 * Out: { id, type: "answer", … } | { id, type: "progress", done, total }
 *      { id, type: "error", message }
 */
import { httpAccess, ObjectReader, openZarrVectorsStore, readObjectTable, type ZarrVectorsStore, type ZarrVectorsStoreAccess } from "neuroglancer-zarr-vectors/reader";
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import type { StoreLevels, StoreNetwork } from "./store_client.js";

setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const AT_ONCE = 8;
let open: { url: string; access: ZarrVectorsStoreAccess; store: ZarrVectorsStore } | undefined;
const running = new Map<number, AbortController>();

async function opened(url: string) {
  if (open?.url !== url) {
    const access = httpAccess(url);
    open = { url, access, store: await openZarrVectorsStore(access, undefined) };
  }
  return open;
}

async function levels(url: string): Promise<StoreLevels> {
  const { store } = await opened(url);
  return { kind: store.description.geometryKind, objects: store.description.hasObjects, levels: store.levels.map((l) => ({ index: l.index, points: l.vertexCount })) };
}

async function read(id: number, url: string, level: number, signal: AbortSignal): Promise<StoreNetwork> {
  const { access, store } = await opened(url);
  const at = store.levels[level];
  const table = await readObjectTable(access, at.path);
  if (table === undefined) throw new Error("the store has no objects, so its points and links cannot be read one network at a time");
  const reader = new ObjectReader(access, store.description, at);
  const n = table.numObjects;
  const parts: Awaited<ReturnType<ObjectReader["readSkeleton"]>>[] = new Array(n);
  let [next, done] = [0, 0];
  const work = async () => {
    while (next < n) {
      const k = next++;
      signal.throwIfAborted();
      parts[k] = await reader.readSkeleton(table.segmentIds[k], signal);
      if (++done % 50 === 0 || done === n) postMessage({ id, type: "progress", done, total: n });
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, n) }, work));
  const points = parts.reduce((s, p) => s + p.positions.length / 3, 0);
  const positions = new Float32Array(3 * points);
  const edges = new Uint32Array(parts.reduce((s, p) => s + p.edges.length, 0));
  const objects = new BigUint64Array(points);
  const values = store.description.attributes.map((a) => ({ name: a.objectValue?.column ?? a.name, names: a.enumLabels, values: new Float32Array(a.components === 1 ? points : 0) }));
  const offset = store.coordinateOffset ?? [0, 0, 0];
  let [p, e] = [0, 0];
  parts.forEach((part, k) => {
    positions.set(part.positions, 3 * p);
    objects.fill(table.segmentIds[k], p, p + part.positions.length / 3);
    for (let i = 0; i < part.edges.length; ++i) edges[e + i] = part.edges[i] + p;
    values.forEach((v, a) => v.values.length > 0 && v.values.set(part.attributes[a], p));
    p += part.positions.length / 3;
    e += part.edges.length;
  });
  // The store counts from a corner of its own: the places are the layer's.
  for (let i = 0; i < positions.length; ++i) positions[i] += offset[i % 3];
  return { positions, edges, objects, values: values.filter((v) => v.values.length > 0) };
}

self.onmessage = async ({ data }: MessageEvent) => {
  const { id, type } = data;
  if (type === "cancel") return running.get(id)?.abort();
  const stop = new AbortController();
  running.set(id, stop);
  try {
    if (type === "levels") postMessage({ id, type: "answer", ...(await levels(data.store)) });
    else {
      const got = await read(id, data.store, data.level, stop.signal);
      postMessage({ id, type: "answer", ...got }, { transfer: [got.positions.buffer, got.edges.buffer, got.objects.buffer, ...got.values.map((v) => v.values.buffer)] });
    }
  } catch (e) {
    postMessage({ id, type: "error", message: (e as Error).message });
  } finally {
    running.delete(id);
  }
};
