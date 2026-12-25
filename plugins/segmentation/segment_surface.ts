/**
 * A segment's surface, asked for from the panel: its voxels gathered from
 * the volume's chunks, made into triangles in a worker (./surface.ts), and
 * shown as a layer of its own in the 3-D view, or saved as a mesh file.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { downloadBlob, safeFileName } from "@ngplatform/sdk/dom";
import { multiply4 } from "@ngplatform/sdk/mat4";
import { makeRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { asXyz, type Mat4, voxelVolume } from "../annotations/geometry.js";
import { CHUNK, type LabelVolume } from "./label_volume.js";
import { CowVolume } from "./cow_volume.js";
import type { Session } from "./session.js";

export type MeshFormat = "ply" | "stl" | "obj";
export const MESH_FORMATS: [MeshFormat, string][] = [["ply", "PLY (.ply)"], ["stl", "STL (.stl), for printing"], ["obj", "OBJ (.obj)"]];

/** Rounds of smoothing. */
export const SMOOTHING: [string, string][] = [["0", "None: the voxels' steps"], ["10", "Light"], ["40", "Strong"]];

/** The most voxels a surface is made from at once; a larger segment is made from coarser ones. */
const MOST = 3e8;

export interface Gathered {
  mask: Uint8Array;
  size: [number, number, number];
  /** Voxels of the volume along each edge of one of the mask's. */
  step: number;
  /** The mask's voxels to the volume's. */
  toVolume: Mat4;
  /** Voxels of the segment in the volume. */
  voxels: number;
}

/** A segment's voxels, from the chunks it is in; undefined when it is not painted. */
export async function gather(v: LabelVolume, value: number, most = MOST): Promise<Gathered | undefined> {
  const keys = v instanceof CowVolume ? v.keysWith(value) : v.keys();
  const has: number[] = [];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const visit = async (list: number[], each: (key: number, chunk: ArrayLike<number>, at: number[]) => void) => {
    for (let i = 0; i < list.length; i += 64) {
      const some = list.slice(i, i + 64);
      const release = await v.prepareKeys(some);
      try {
        for (const key of some) {
          const chunk = v.chunk(key);
          if (chunk !== undefined) each(key, chunk, v.coords(key).map((c) => c * CHUNK));
        }
      } finally {
        release();
      }
      if (i % 512 === 448) await new Promise((r) => setTimeout(r, 0));
    }
  };
  let voxels = 0;
  await visit(keys, (key, chunk, at) => {
    const before = voxels;
    for (let i = 0; i < chunk.length; ++i) {
      if (chunk[i] !== value) continue;
      ++voxels;
      const p = [at[0] + (i & 63), at[1] + ((i >> 6) & 63), at[2] + (i >> 12)];
      for (let k = 0; k < 3; ++k) {
        if (p[k] < lo[k]) lo[k] = p[k];
        if (p[k] > hi[k]) hi[k] = p[k];
      }
    }
    if (voxels > before) has.push(key);
  });
  if (voxels === 0) return undefined;
  let step = 1;
  const sizeAt = (s: number) => lo.map((l, k) => Math.ceil((hi[k] + 1 - l) / s)) as [number, number, number];
  while (sizeAt(step).reduce((a, b) => a * b, 1) > most) ++step;
  const size = sizeAt(step);
  const [nx, ny, nz] = size;
  const count = step === 1 ? new Uint8Array(nx * ny * nz) : new Uint16Array(nx * ny * nz);
  await visit(has, (_key, chunk, at) => {
    for (let i = 0; i < chunk.length; ++i) {
      if (chunk[i] !== value) continue;
      const x = Math.floor((at[0] + (i & 63) - lo[0]) / step);
      const y = Math.floor((at[1] + ((i >> 6) & 63) - lo[1]) / step);
      const z = Math.floor((at[2] + (i >> 12) - lo[2]) / step);
      ++count[x + nx * (y + ny * z)];
    }
  });
  // A coarser voxel is in when at least half of what it covers is.
  const mask = step === 1 ? (count as Uint8Array) : Uint8Array.from(count, (n) => (2 * n >= step ** 3 ? 1 : 0));
  const middle = (step - 1) / 2;
  return { mask, size, step, voxels, toVolume: Float64Array.of(step, 0, 0, lo[0] + middle, 0, step, 0, lo[1] + middle, 0, 0, step, lo[2] + middle, 0, 0, 0, 1) };
}

interface Shown {
  layer: string;
  source: string;
  version: number;
  smooth: number;
}

type SavePicker = { showSaveFilePicker?(o?: unknown): Promise<FileSystemFileHandle> };

export class SegmentSurfaces {
  /** Rounds of smoothing, as chosen. */
  smooth = 10;
  format: MeshFormat = "ply";
  busy: string | undefined;
  /** What was made last, or why it could not be. */
  said: { text: string; failed?: boolean } | undefined;
  private readonly shown = new Map<string, Shown>();
  private rpc: WorkerRpc | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly changed: () => void,
  ) {}

  /** Whether a segment's surface is in the scene, and whether the segment was changed since it was made. */
  state(session: Session, value: number): "none" | "shown" | "old" {
    const s = this.shown.get(`${session.id}/${value}`);
    if (s === undefined || !this.ctx.viewer.layers().some((l) => l.name === s.layer)) return "none";
    return s.version === session.volume.version && s.smooth === this.smooth ? "shown" : "old";
  }

  private async make(session: Session, value: number, name: string, format: MeshFormat): Promise<{ bytes: Uint8Array; said: string } | undefined> {
    const found = await gather(session.volume, value);
    if (found === undefined) {
      this.said = { text: `${name} is not drawn yet.`, failed: true };
      return undefined;
    }
    // Where the layer is shown: it may have been moved since it was opened.
    const names = this.ctx.viewer.layerTransform(session.layer)?.output.names;
    const placed = session.placement();
    const voxelToMm = placed !== undefined && names !== undefined ? asXyz(placed.voxelToMm, names) : session.volume.voxelToRas;
    const volume = found.voxels * voxelVolume(voxelToMm);
    this.rpc ??= new WorkerRpc(() => new Worker(new URL("./surface_worker.ts", import.meta.url), { type: "module", name: "segmentation surface" }), {
      stopped: (why) => `Making the surface stopped (${why}): the segment is too large for this browser's memory.`,
      restart: true,
    });
    const { mask, size, step, toVolume } = found;
    const { bytes, triangles } = await this.rpc.request<{ bytes: Uint8Array; triangles: number }>(
      { type: "surface", mask, size, voxelToMm: multiply4(voxelToMm, toVolume), volume, smooth: this.smooth, format, name },
      { transfer: [mask.buffer as ArrayBuffer] },
    );
    return { bytes, said: `${triangles.toLocaleString("en-GB")} triangles, closed${step > 1 ? `, made from voxels ${step} times as coarse, for the segment is large` : ""}.` };
  }

  private async run(what: string, work: () => Promise<void>): Promise<void> {
    if (this.busy !== undefined) return;
    this.busy = what;
    this.said = undefined;
    this.changed();
    try {
      await work();
    } catch (e) {
      this.said = { text: (e as Error).message, failed: true };
    } finally {
      this.busy = undefined;
      this.changed();
    }
  }

  /** The segment's surface in the 3-D view, in the segment's colour: a layer of its own, made again when asked again. */
  show(session: Session, value: number, name: string, colour: string): Promise<void> {
    return this.run("Making the surface…", async () => {
      const { version } = session.volume;
      const { smooth } = this;
      const made = await this.make(session, value, name, "ply");
      if (made === undefined) return;
      const [found] = await this.ctx.workspace.local.open(new File([made.bytes as BlobPart], `${safeFileName(name, "segment")} surface.ply`), { derived: true });
      if (found === undefined) throw new Error("the surface could not be opened");
      const key = `${session.id}/${value}`;
      const before = this.shown.get(key);
      // (In the sections it shows as an outline, over what is painted.)
      const look = { segmentDefaultColor: colour };
      if (before !== undefined && this.state(session, value) !== "none") {
        this.ctx.viewer.patchState((ng) => {
          const layer = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === before.layer);
          if (layer) Object.assign(layer, { source: found.source, ...look });
        }, { quiet: true });
        this.ctx.workspace.local.close(before.source);
        this.shown.set(key, { layer: before.layer, source: found.source, version, smooth });
      } else {
        const dataset = this.ctx.viewer.layers().find((l) => l.name === session.layer)?.dataset;
        if (dataset === undefined) throw new Error(`${session.layer} is not in the scene`);
        const selected = this.ctx.workspace.selectedLayer();
        const layer = this.ctx.workspace.addLayer(dataset, { name: `${name} surface`, type: "segmentation", source: found.source, ...look });
        this.shown.set(key, { layer, source: found.source, version, smooth });
        // The segmentation stays the layer chosen.
        this.ctx.workspace.selectLayer(selected);
      }
      this.said = { text: made.said };
    });
  }

  /** The segment's surface as a mesh file, in RAS millimetres. */
  async save(session: Session, value: number, name: string): Promise<void> {
    const { format } = this;
    const fileName = `${safeFileName(name, "segment")}.${format}`;
    let file: FileSystemFileHandle | undefined;
    // Where to, asked first: a picker needs the click that asked for it.
    try {
      file = await (window as unknown as SavePicker).showSaveFilePicker?.({ id: "ngplatform-save", suggestedName: fileName, types: [{ description: "Mesh", accept: { "application/octet-stream": [`.${format}`] } }] });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return;
      throw e;
    }
    await this.run("Making the surface…", async () => {
      const made = await this.make(session, value, name, format);
      if (made === undefined) return;
      if (file !== undefined) {
        const writable = await file.createWritable();
        await writable.write(made.bytes as unknown as BufferSource);
        await writable.close();
      } else downloadBlob(new Blob([made.bytes as BlobPart]), fileName);
      const where = file?.name ?? fileName;
      const { voxelToRas } = session.volume;
      void saveRecord(this.ctx, await makeRecord(this.ctx, { tool: "Segmentation", settings: { made: "the surface of a segment", segment: value, name, smoothing_rounds: this.smooth, coordinates: "RAS, mm" }, images: [{ layer: session.layer, level: 0, voxelSize: voxelSizeOf(voxelToRas) }] }), where);
      this.said = { text: `Saved ${where}: ${made.said}` };
    });
  }

  dispose(): void {
    this.rpc?.dispose();
  }
}
