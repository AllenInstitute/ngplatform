/** The main thread's side of the time series worker: requests as promises, with progress and cancel. */
import { READ_AGAIN, type Unread } from "@ngplatform/sdk/pieces";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import type { Correlation, LevelCurves } from "./correlate.js";
import type { ReadPlan, SeriesInfo } from "./reader.js";

export type { ReadPlan, SeriesInfo };

export class SeriesClient {
  private readonly rpc = new WorkerRpc(() => new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "time series" }), {
    stopped: (why) => `the time series reader stopped: ${why}. Reload the page to try again`,
  });

  /** Whether the worker was asked for anything. */
  private used = false;
  /** "Try again", on the message about an image's pieces: the worker keeps its own chunks. */
  private readonly again = () => void (this.used && this.request({ type: "again" }).catch(() => undefined));

  constructor() {
    window.addEventListener(READ_AGAIN, this.again);
  }

  private request<T>(message: object, options: { progress?: (done: number, total: number) => void; signal?: AbortSignal; transfer?: Transferable[] } = {}): Promise<T> {
    const { progress, ...rest } = options;
    this.used = true;
    return this.rpc.request<T>(message, { ...rest, progress: progress && ((msg) => progress(msg.done, msg.total)) });
  }

  async open(url: string): Promise<SeriesInfo> {
    return (await this.request<{ info: SeriesInfo }>({ type: "open", url })).info;
  }

  /**
   * The mean time course of some voxels (each one's index along every axis,
   * in turn); `plan` reads a coarser level or fewer time points; `unread`
   * is told the pieces the server refused, taken as empty.
   */
  async mean(url: string, voxels: Int32Array, options: { progress?: (done: number, total: number) => void; signal?: AbortSignal; plan?: ReadPlan; unread?: Unread } = {}): Promise<Float32Array> {
    const { plan, unread, ...rest } = options;
    const answer = await this.request<{ values: Float32Array; unread: number }>({ type: "mean", url, voxels, plan }, { ...rest, transfer: [voxels.buffer] });
    if (unread) unread.count += answer.unread;
    return answer.values;
  }

  /** The finest level's mean time course when the worker has every chunk it needs; else undefined. */
  async meanIfCached(url: string, voxels: Int32Array, signal?: AbortSignal, unread?: Unread): Promise<Float32Array | undefined> {
    const answer = await this.request<{ values: Float32Array | null; unread: number }>({ type: "cached", url, voxels }, { signal, transfer: [voxels.buffer] });
    if (unread) unread.count += answer.unread;
    return answer.values ?? undefined;
  }

  /** Each parcel's mean time course, one after another, in one pass over the image; `parcel` numbers the finest level's voxels from 1 (0: none). */
  async parcels(url: string, what: { parcel: Uint16Array; count: number; at: number[] }, options: { progress?: (done: number, total: number) => void; signal?: AbortSignal; unread?: Unread } = {}): Promise<Float64Array> {
    const { unread, ...rest } = options;
    const answer = await this.request<{ values: Float64Array; unread: number }>({ type: "parcels", url, ...what }, { ...rest, transfer: [what.parcel.buffer] });
    if (unread) unread.count += answer.unread;
    return answer.values;
  }

  /** Reads every voxel's curve at a level and keeps them, prepared, in the worker (in place of any kept before). */
  curves(url: string, what: { level: number; at: number[]; line: boolean }, options: { progress?: (done: number, total: number) => void; signal?: AbortSignal } = {}): Promise<Omit<LevelCurves, "parts">> {
    return this.request({ type: "curves", url, ...what }, options);
  }

  /** r between a curve, or the kept curve of a voxel (its index in the level's volume), and every curve kept. */
  correlate(reference: Float32Array | number): Promise<Correlation> {
    return this.request({ type: "correlate", reference });
  }

  /** Lets go of the curves kept, if the worker is running. */
  forget(): void {
    void this.request({ type: "forget" }).catch(() => undefined);
  }

  dispose(): void {
    window.removeEventListener(READ_AGAIN, this.again);
    this.rpc.dispose();
  }
}
