/** "To its edge" for Quick select: a structure grown in 3-D from clicks (./edge.ts), in a worker; here, where there are none (tests). */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { growToEdge } from "./edge.js";
import type { Vec3 } from "./label_volume.js";
import type { Mask, QuickSelectMethod, QuickSelectRequest } from "./quick_select.js";

/** How far round the clicks it may grow (voxels each way), and the longest side of what is read for clicks far apart. */
export const EDGE_REACH = 80;
const LONGEST = 256;

export class EdgeSelect implements QuickSelectMethod {
  id = "edge";
  title = "To its edge";
  description = "Grown in 3-D from a click to where the brightness steps; click again to add, Shift+click to cut a part off.";
  prompts: QuickSelectMethod["prompts"] = ["point"];
  refines = true;
  volumetric = true;
  private rpc: WorkerRpc | undefined;

  private grow(values: Float32Array, n: Vec3, wanted: number[], unwanted: number[]): Promise<{ mask: Uint8Array; limited: boolean }> {
    if (typeof Worker === "undefined") return Promise.resolve(growToEdge(values, n, wanted, unwanted));
    this.rpc ??= new WorkerRpc(() => new Worker(new URL("./edge_worker.ts", import.meta.url), { type: "module", name: "segmentation edge" }), {
      stopped: (why) => `Growing stopped (${why}).`,
      restart: true,
    });
    return this.rpc.request({ type: "grow", values, n, wanted, unwanted }, { transfer: [values.buffer as ArrayBuffer] });
  }

  async run(request: QuickSelectRequest, signal: AbortSignal): Promise<Mask> {
    const { source, read, prompt } = request;
    const points = request.prompts?.points ?? (prompt.kind === "point" ? [{ at: prompt.at, positive: true }] : []);
    if (source === undefined || read === undefined || points.length === 0) throw new Error("click the structure in a view of an image");
    const lo = [0, 1, 2].map((k) => Math.max(0, Math.min(...points.map((p) => p.at[k])) - EDGE_REACH)) as Vec3;
    const hi = [0, 1, 2].map((k) => Math.min(source.size[k], Math.max(...points.map((p) => p.at[k])) + EDGE_REACH + 1)) as Vec3;
    const n = hi.map((v, k) => v - lo[k]) as Vec3;
    if (Math.max(...n) > LONGEST) throw new Error("the clicks are too far apart: paint this part first, then click the next");
    request.progress?.("Reading the image round it");
    const image = await read(lo, hi, signal);
    if (image === undefined) throw new Error("no image to read");
    request.progress?.("Finding its edge");
    const at = (p: Vec3) => p[0] - lo[0] + n[0] * (p[1] - lo[1] + n[1] * (p[2] - lo[2]));
    const of = (positive: boolean) => points.filter((p) => p.positive === positive).map((p) => at(p.at));
    // (A copy: what was read may be kept for the next click.)
    const { mask, limited } = await this.grow(image.data.slice(), n, of(true), of(false));
    return { lo, size: n, data: mask, note: limited ? `It reaches the end of the ${n.join(" × ")} voxels round the click that were looked at: paint this, then click further on.` : undefined };
  }

  dispose(): void {
    this.rpc?.dispose();
  }
}
