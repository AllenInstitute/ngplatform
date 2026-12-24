/**
 * The panel's small pictures: a small copy of the image (read once, or made from the level the live view holds), and
 * the pictures wanted now, drawn one at a time in a worker (./worker.ts) into their canvases. A picture asked for
 * again unchanged is not drawn again; one asked for differently replaces what was asked.
 */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { VolumeClient } from "../../volume-view/volume_client.js";
import { type Level8, readLevel } from "../local/local.js";
import { MAX_SIDE } from "../live.js";
import type { QuickSpec, QuickVolume } from "./picture.js";

/** The voxels a small copy has at most, where the image has a level that small. */
export const SMALL_VOXELS = 2e6;
/** A level larger than this is not read for the pictures: they wait for the live view's. */
const MOST_READ = 32e6;
/** A level read only for its values is at most this many voxels. */
const MOST_VALUES = 16e6;

/** A small copy of an image: a level of 8-bit values as readLevel gives it, no finer than wanted. */
export interface SmallCopy {
  /** What it was made of: the image and its level. */
  key: string;
  level: Level8;
  /** Its values are placed as the live view will place its own: made from the level it reads (or the nearest to it read here). */
  placed: boolean;
}

/** A level averaged down by whole steps along each axis until it is within `voxels`; itself when it is already. */
export function shrink(level: Level8, voxels: number): Level8 {
  const [nx, ny, nz] = level.size;
  const by = Math.ceil(Math.cbrt((nx * ny * nz) / voxels));
  if (by <= 1) return level;
  const f = [nx, ny, nz].map((n) => Math.min(by, n)) as [number, number, number];
  const size = [nx, ny, nz].map((n, a) => Math.max(1, Math.floor(n / f[a]))) as [number, number, number];
  const data = new Uint8Array(size[0] * size[1] * size[2]);
  const count = f[0] * f[1] * f[2];
  for (let z = 0, o = 0; z < size[2]; ++z)
    for (let y = 0; y < size[1]; ++y)
      for (let x = 0; x < size[0]; ++x, ++o) {
        let sum = 0;
        for (let k = 0; k < f[2]; ++k)
          for (let j = 0; j < f[1]; ++j) {
            const i = ((z * f[2] + k) * ny + y * f[1] + j) * nx + x * f[0];
            for (let h = 0; h < f[0]; ++h) sum += level.data[i + h];
          }
        data[o] = Math.round(sum / count);
      }
  // A voxel here is f of the level's, its centre the middle of theirs.
  const m = level.voxelToRas.slice();
  for (let r = 0; r < 3; ++r) {
    m[4 * r + 3] += [0, 1, 2].reduce((s, a) => s + (level.voxelToRas[4 * r + a] * (f[a] - 1)) / 2, 0);
    for (let a = 0; a < 3; ++a) m[4 * r + a] *= f[a];
  }
  return { ...level, data, size, voxelToRas: m };
}

/** Small copies by image, the last few kept. */
export class SmallCopies {
  private readonly held = new Map<string, SmallCopy>();
  private readonly failures = new Map<string, string>();
  private reading: { url: string; client: VolumeClient } | undefined;
  /** Images whose finer level could not be read: the small copy's own values serve. */
  private readonly settled = new Set<string>();
  /** What is being read, for the panel ("" when nothing is). */
  text = "";

  constructor(private readonly changed: () => void) {}

  get(url: string): SmallCopy | undefined {
    return this.held.get(url);
  }

  /** Why an image has no small copy. */
  failure(url: string): string | undefined {
    return this.failures.get(url);
  }

  /** Forgets a failure, so the image is read again when next wanted. */
  retry(url: string): void {
    this.failures.delete(url);
    this.settled.delete(url);
  }

  /**
   * Asks for an image's small copy: made from `level` (what the live view holds of it) when given, else read. A small
   * level comes first, quickly; then, with `finer` (the voxels the live view may read), the level nearest to the live
   * view's: a look finds the tissue by the level's values, and would find other tissue in a coarser one.
   */
  want(url: string, level: Level8 | undefined, finer = 0): void {
    const held = this.held.get(url);
    if (level !== undefined) {
      if (this.reading?.url === url) this.stop();
      if (held === undefined) this.put(url, level, true);
      return;
    }
    if (this.failures.has(url) || this.reading?.url === url || typeof Worker === "undefined") return;
    if (held === undefined) this.read(url, SMALL_VOXELS, false);
    else if (!held.placed && finer > 0 && !this.settled.has(url)) {
      const voxels = Math.min(finer, MOST_VALUES), all = held.level.levels ?? [];
      const level = all.find((l) => l.size[0] * l.size[1] * l.size[2] <= voxels && Math.max(...l.size) <= MAX_SIDE) ?? all.at(-1);
      if (level === undefined || level.path === held.level.path) held.placed = true;
      else this.read(url, voxels, true);
    }
  }

  private read(url: string, voxels: number, placed: boolean): void {
    this.stop();
    const client = new VolumeClient();
    this.reading = { url, client };
    this.text = placed ? "reading its colours more exactly" : "reading a small copy";
    const mine = () => this.reading?.client === client;
    void readLevel(client, url, voxels, MAX_SIDE, undefined, MOST_READ)
      .then((l) => mine() && this.put(url, l, placed))
      .catch((e) => {
        if (!mine()) return;
        if (placed) this.settled.add(url);
        else this.failures.set(url, (e as Error).message);
      })
      .finally(() => {
        client.dispose();
        if (!mine()) return;
        this.reading = undefined;
        this.text = "";
        this.changed();
      });
  }

  private put(url: string, of: Level8, placed: boolean): void {
    const level = shrink(of, SMALL_VOXELS);
    this.failures.delete(url);
    this.held.delete(url);
    this.held.set(url, { key: `${url} ${level.path} ${level.size.join("x")}`, level, placed });
    for (const k of this.held.keys()) if (this.held.size > 4) this.held.delete(k);
    this.changed();
  }

  /** Stops the read under way. */
  stop(): void {
    this.reading?.client.dispose();
    this.reading = undefined;
    this.text = "";
  }
}

/** A picture wanted: where it goes, what it is of (`key`, unchanged: not drawn again), and its spec, made when its turn comes. */
export interface Wanted {
  canvas: HTMLCanvasElement;
  key: string;
  copy: SmallCopy;
  spec: () => QuickSpec | undefined;
}

export class QuickPictures {
  private readonly rpc = new WorkerRpc(() => new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "small pictures" }), {
    stopped: (why) => `the small pictures could not be drawn: ${why}`,
    restart: true,
    onStopped: () => (this.sent = ""),
  });
  /** What each canvas shows. */
  private readonly shown = new WeakMap<HTMLCanvasElement, string>();
  private wanted: Wanted[] = [];
  private running = false;
  /** The copy the worker holds. */
  private sent = "";
  private disposed = false;
  /** Why they could not be drawn ("" when they can); cleared to try again. */
  problem = "";

  constructor(private readonly changed: () => void) {}

  /** The pictures wanted now, first first: those no longer among them are not drawn. */
  want(list: Wanted[]): void {
    this.wanted = list.filter((w) => this.shown.get(w.canvas) !== w.key);
    // (After a failure, not again until it is asked for: `problem` cleared.)
    if (!this.running && this.problem === "" && this.wanted.length > 0 && typeof Worker !== "undefined") void this.run();
  }

  get busy(): boolean {
    return this.running;
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      while (this.wanted.length > 0 && !this.disposed) {
        const w = this.wanted.shift()!;
        // (Asked for again while it was being drawn.)
        if (this.shown.get(w.canvas) === w.key) continue;
        const spec = w.spec();
        if (spec === undefined) {
          this.shown.set(w.canvas, w.key);
          continue;
        }
        if (this.sent !== w.copy.key) {
          const { data, size } = w.copy.level;
          await this.rpc.request({ type: "volume", volume: { data, size } satisfies QuickVolume });
          this.sent = w.copy.key;
        }
        const { rgba } = await this.rpc.request<{ rgba: Uint8ClampedArray<ArrayBuffer> }>({ type: "draw", spec });
        if (this.disposed) return;
        // Another picture is wanted there by now: this one is of what was asked before, still the nearest there is.
        w.canvas.width = spec.width;
        w.canvas.height = spec.height;
        w.canvas.getContext("2d")?.putImageData(new ImageData(rgba, spec.width, spec.height), 0, 0);
        w.canvas.dataset.drawn = "";
        this.shown.set(w.canvas, w.key);
      }
    } catch (e) {
      if (!this.disposed) this.problem = (e as Error).message;
      this.wanted = [];
    } finally {
      this.running = false;
      if (!this.disposed) this.changed();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.wanted = [];
    this.rpc.dispose();
  }
}
