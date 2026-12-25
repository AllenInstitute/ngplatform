/**
 * The main thread's side of Registration's worker (./save_worker.ts), which
 * aligns and saves; also used by the Atlas, to align an atlas to a brain.
 */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import type { AlignFailure } from "./align.js";
import type { AlignAnswer } from "./save_worker.js";

const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2));

/** Why an alignment was not applied, in the panel's words. */
export function whyNot(failure: AlignFailure | undefined, { result }: AlignAnswer): string {
  switch (failure) {
    case "blank":
      return "one of the images has the same value everywhere";
    case "little-overlap":
      return `where they match best, only ${Math.round(100 * result.overlap)} % of one lies in the other`;
    case "unrelated":
      return "the brightness of one says almost nothing about the other's, wherever it is put";
    case "unsteady":
      return `two searches ended ${fmt(result.repeat)} mm apart`;
    case "ambiguous":
      return `another place, far from the best, matches ${Math.round(100 * result.rival)} % as well`;
    default:
      return "no better place was found than where it is";
  }
}

/** What Registration asks of its worker (a fake one in the tests). */
export interface SaveWorker {
  request<T>(message: object, progress?: (what: string, done: number, total: number) => void, signal?: AbortSignal): Promise<T>;
  dispose(): void;
}

/** Registration's worker: geometry and saving, as promises with progress and cancel. */
export class SaveClient implements SaveWorker {
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./save_worker.ts", import.meta.url), { type: "module", name: "registration" })), {
    stopped: (why) => `the saving worker stopped: ${why}`,
    restart: true,
  });

  request<T>(message: object, progress?: (what: string, done: number, total: number) => void, signal?: AbortSignal): Promise<T> {
    return this.rpc.request<T>(message, { signal, progress: progress && ((msg) => progress(msg.what, msg.done, msg.total)) });
  }

  dispose(): void {
    this.rpc.dispose();
  }
}
