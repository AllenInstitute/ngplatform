/**
 * Measures every object of a segmentation off the main thread: reads it block
 * by block (with the image's voxels, nearest, on its grid) through the volume
 * view's reader, and adds them up (./measure.ts).
 *
 * In:  { type: "open", id, store }
 *      { type: "measure", id, labels: { store, level }, image?: { store, level, affine }, voxel?, thickness }
 *        (`affine`: the labels' voxels to the image's, row by row)
 *      { type: "cancel", id }
 * Out: { type: "opened", id, levels: [{ size, voxelToRas, voxelSize, type }] }
 *      { type: "progress", id, done, total }
 *      { type: "measured", id, ids, columns: [name, values][], step, unread }
 *      { type: "error", id, message }
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import type { Unread } from "@ngplatform/sdk/pieces";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { gridBlock } from "../volume-view/grid_block.js";
import { LabelNumbers, readerCache, VolumeReader } from "../volume-view/volume_reader.js";
import { FINE_STEP, LargerStep, marginOf, type Measured, Measurer } from "./measure.js";

setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const controllers = new Map<number, AbortController>();
const open = readerCache(3);
/** A block's side, in voxels: its sums stay exact, and the two arrays with their margin take about 60 MB. */
const BLOCK = 128;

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

  const measure = async (step: number): Promise<Measured> => {
    // 64-bit labels by numbers of this pass, as many are past what a number holds exactly.
    const numbers = new LabelNumbers();
    const reader = new VolumeReader(undefined, undefined, undefined, numbers);
    const { levels } = await reader.open([msg.labels.store], undefined, signal);
    const image = msg.image && (await open(msg.image.store));
    const size = levels[msg.labels.level].size as number[];
    const type: string | undefined = image?.levels[msg.image.level].type;
    const measurer = new Measurer({ size, voxel: msg.voxel, thickness: msg.thickness, whole: type !== undefined && !type.startsWith("float"), step });
    const margin = marginOf(msg.thickness);
    const across = size.map((n) => Math.ceil(n / BLOCK));
    const total = across[0] * across[1] * across[2];
    let done = 0;
    for (let z = 0; z < size[2]; z += BLOCK) {
      for (let y = 0; y < size[1]; y += BLOCK) {
        for (let x = 0; x < size[0]; x += BLOCK) {
          postMessage({ type: "progress", id: msg.id, done: done++, total });
          const lo = [x, y, z];
          const hi = lo.map((v, k) => Math.min(size[k], v + BLOCK));
          const box = { lo: lo.map((v) => v - margin), hi: hi.map((v) => v + margin) } as { lo: [number, number, number]; hi: [number, number, number] };
          const { data } = await reader.exactRegion(msg.labels.level, box, signal, undefined, unread);
          if (signal.aborted) throw new DOMException("cancelled", "AbortError");
          const values = image && data.some((v) => v > 0) ? await gridBlock(image.reader, msg.image.level, lo, hi.map((v, k) => v - lo[k]), msg.image.affine, signal, unread, true) : undefined;
          measurer.add(lo, hi, data, margin, values);
        }
      }
    }
    return measurer.finish(numbers.labels.length > 1 ? numbers.labels : undefined);
  };

  const work = (async () => {
    if (msg.type === "open") {
      const { levels } = await open(msg.store);
      postMessage({ type: "opened", id: msg.id, levels: levels.map((l) => ({ size: l.size, voxelToRas: Array.from(l.voxelToRas), voxelSize: l.voxelSize, type: l.type ?? "uint8" })) });
    } else if (msg.type === "measure") {
      // Decimal values too large for the job's own step are added up in coarser ones.
      for (let step = FINE_STEP; ; step *= 256) {
        try {
          const { ids, columns } = await measure(step);
          postMessage({ type: "measured", id: msg.id, ids, columns: [...columns], step, unread: unread.count });
          return;
        } catch (e) {
          if (!(e instanceof LargerStep) || step > 2 ** 40) throw e;
          unread.count = 0;
        }
      }
    } else throw new Error(`unknown request ${msg.type}`);
  })();
  work
    .catch((e) => {
      if (!signal.aborted) postMessage({ type: "error", id: msg.id, message: (e as Error).message });
    })
    .finally(() => controllers.delete(msg.id));
};
