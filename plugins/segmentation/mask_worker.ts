/**
 * The worker of one masked image (./masks.ts): the image's reader and the mask (./mask_grid.ts), answering the
 * chunks of the image with everything outside the mask hidden. A chunk wholly outside is not read at all.
 *
 * In:  { type: "open", id, store }                       → { levels, range }
 *      { type: "mask", id, size?, chunks }               the mask's chunks (`size`: a new mask)
 *      { type: "side", id, affines }                     → { hidden }  the value for outside, from the image
 *      { type: "chunk", id, level, chunk }               → { data }  (undefined: all hidden)
 * Each answered with its `id`; { type: "error", id, message } for a failure.
 */
/// <reference lib="webworker" />
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { asyncComputationWorker } from "@ngplatform/sdk/workers";
import { ARRAYS, type VoxelType } from "@ngplatform/sdk/volume_out";
import { type LevelInfo, VolumeReader } from "../volume-view/volume_reader.js";
import type { Vec3 } from "./kernels.js";
import { type Coverage, hiddenValue, MASK_CHUNK, type MaskChunk, MaskGrid, middle } from "./mask_grid.js";

setAsyncComputationWorkerFactory(() => asyncComputationWorker(["org.ngplatform.zarr-vectors"]));

const scope = self as unknown as DedicatedWorkerGlobalScope;
const reader = new VolumeReader();
const never = new AbortController().signal;
let levels: LevelInfo[] = [];
let range: [number, number] = [0, 255];
let grid: MaskGrid | undefined;
let affines: Float64Array[] = [];
let hidden = 0;

/** At most this many voxels of the image are looked at to say which side the background is on. */
const SIDE_VOXELS = 4e6;

/** The middle values inside the mask and in the rest of a coarse level. */
async function side(): Promise<void> {
  const fits = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= SIDE_VOXELS);
  const at = fits < 0 ? levels.length - 1 : fits;
  // Of a coarsest level still larger than that, the middle of it.
  const lo = levels[at].size.map((v) => Math.max(0, Math.floor(v / 2) - 80)) as Vec3;
  const whole = fits >= 0;
  const from = whole ? ([0, 0, 0] as Vec3) : lo;
  const n = levels[at].size.map((v, k) => (whole ? v : Math.min(v - lo[k], 160))) as Vec3;
  const { data } = await reader.rawRegion(at, { lo: from, hi: from.map((v, k) => v + n[k]) as Vec3 }, never);
  const cover = grid!.coverage(affines[at], from, n);
  const inside: number[] = [];
  const outside: number[] = [];
  const step = Math.max(1, Math.floor(data.length / 200_000)) | 1;
  for (let i = 0; i < data.length; i += step) (cover === "all" || (cover !== "none" && cover[i]) ? inside : outside).push(data[i]);
  const a = middle(inside);
  const b = middle(outside);
  hidden = hiddenValue(range, a ?? 1, b ?? 0, levels[at].type ?? "");
}

async function chunk(level: number, c: Vec3): Promise<ArrayBuffer | undefined> {
  const info = levels[level];
  const S = MASK_CHUNK;
  const lo = c.map((v) => v * S) as Vec3;
  if (info === undefined || lo.some((v, k) => v < 0 || v >= info.size[k])) return undefined;
  const n = lo.map((v, k) => Math.min(S, info.size[k] - v)) as Vec3;
  const cover: Coverage = grid!.coverage(affines[level], lo, n);
  if (cover === "none") return undefined;
  const { data } = await reader.exactRegion(level, { lo, hi: lo.map((v, k) => v + n[k]) as Vec3 }, never);
  const out = new ARRAYS[info.type as VoxelType](S * S * S).fill(hidden);
  for (let z = 0, i = 0; z < n[2]; ++z)
    for (let y = 0; y < n[1]; ++y) {
      let to = S * (y + S * z);
      for (let x = 0; x < n[0]; ++x, ++i, ++to) if (cover === "all" || cover[i]) out[to] = data[i];
    }
  return out.buffer as ArrayBuffer;
}

async function handle(msg: any): Promise<{ value: object; transfer?: Transferable[] }> {
  if (msg.type === "open") {
    const opened = await reader.open([msg.store], undefined, never, true);
    levels = opened.levels;
    range = opened.window;
    return { value: { levels: levels.map((l) => ({ size: l.size, voxelToRas: l.voxelToRas, type: l.type })), range } };
  }
  if (msg.type === "mask") {
    if (msg.size) grid = new MaskGrid(msg.size);
    for (const [c, data] of msg.chunks as [Vec3, MaskChunk | undefined][]) grid!.set(c, data);
    return { value: {} };
  }
  if (msg.type === "side") {
    affines = msg.affines;
    await side();
    return { value: { hidden } };
  }
  if (msg.type === "chunk") {
    const data = await chunk(msg.level, msg.chunk);
    return { value: { data }, transfer: data ? [data] : [] };
  }
  throw new Error(`unknown request ${msg.type}`);
}

// Added, not set: the shared chunks' port comes as a message too.
scope.addEventListener("message", (e: MessageEvent) => {
  const msg = e.data;
  if (typeof msg?.id !== "number") return;
  handle(msg).then(
    ({ value, transfer }) => scope.postMessage({ id: msg.id, ...value }, transfer ?? []),
    (error) => scope.postMessage({ type: "error", id: msg.id, message: (error as Error).message }),
  );
});
