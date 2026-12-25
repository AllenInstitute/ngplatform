/**
 * A path between places on a branch, and a branch's width, read from an
 * image layer: which level to read, what of it, and the answer in nm.  The
 * path is found on a level coarse enough to hold both ends with room about
 * them, then again on a finer one, near the first.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { imagePlacement } from "../annotations/scene.js";
import { type ImageLevel, layerStore, readableImages, Voxels } from "../annotations/voxels.js";
import type { Space } from "./space.js";
import { distance } from "./skeleton.js";
import { type Block, BRICK, bricksNear, type Run, runBox, runsOf, thin, type Vec3 } from "./trace.js";
import type { WayAnswer, WayAsk, WidthAnswer, WidthAsk } from "./trace_worker.js";

export interface TraceSettings {
  /** The image layer; the first that can be read when undefined. */
  image?: string;
  /** Branches darker than what surrounds them; found by itself when undefined. */
  dark?: boolean;
}

export interface TracedNode {
  xyz: Vec3;
  /** nm; undefined where the image shows no edge. */
  radius?: number;
}

export interface Traced {
  /** The whole path, nm. */
  line: Vec3[];
  /** What of it to keep as nodes, without the first place. */
  nodes: TracedNode[];
  length: number;
  /** The branch hardly stands out at one of the places: the path may be a guess. */
  faint: boolean;
}

/** One level of the image as it lies here. */
interface Level {
  index: number;
  size: Vec3;
  /** A voxel's size, nm. */
  step: Vec3;
  toVoxel(nm: ArrayLike<number>): Vec3;
  toNm(voxel: ArrayLike<number>): Vec3;
}

/** Bricks read to begin with (2 million voxels), and the most when the branch is lost at that level. */
const FIRST = 64;
const MOST = 512;
/** The longest path refined, in voxels of the finer level. */
const LONGEST = 600;
/** How far from a node its branch's edge is looked for, in voxels. */
const REACH = 14;
/** How near a place on the way counts as passing it, in voxels. */
const SPARE = 3;
/** Two parts of a path, or its widths in shares, are worked out side by side. */
const WORKERS = 3;
/** Nodes measured in one message. */
const TOGETHER = 16;

interface Leg {
  line: Vec3[];
  step: Vec3;
  clear: number;
  dark: boolean;
}

/** A width, and the middle of the branch there (nm). */
export interface Width {
  radius: number;
  middle: Vec3;
}

export class Tracer {
  private readonly voxels = new Voxels();
  private readonly worker = () => new WorkerRpc(() => new Worker(new URL("./trace_worker.ts", import.meta.url), { type: "module", name: "tracing" }), { stopped: (why) => `finding the path stopped: ${why}`, restart: true });
  private readonly workers = Array.from({ length: WORKERS }, () => ({ asked: 0, rpc: this.worker() }));
  /** Ways found, by their ends: a correction changes two of them only. */
  private readonly legs = new Map<string, Promise<Leg>>();

  constructor(
    private readonly ctx: PlatformContext,
    private readonly space: () => Space | undefined,
    private readonly position: () => number[],
  ) {}

  images(): string[] {
    return readableImages(this.ctx);
  }

  /** Has the image's levels and the workers ready before the first path is asked for. */
  warm(settings: TraceSettings): void {
    void this.open(settings).catch(() => undefined);
    const nothing: WidthAsk = { type: "widths", places: [] };
    for (const w of this.workers) void w.rpc.request(nothing).catch(() => undefined);
  }

  /** Asks the worker with the least to do. */
  private async ask<T>(ask: WayAsk | WidthAsk, transfer: ArrayBuffer[], signal: AbortSignal): Promise<T> {
    const w = this.workers.reduce((a, b) => (b.asked < a.asked ? b : a));
    ++w.asked;
    try {
      return await w.rpc.request<T>(ask, { signal, transfer });
    } finally {
      --w.asked;
    }
  }

  /** The path through these places (nm), in their order. */
  async trace(places: Vec3[], settings: TraceSettings, signal: AbortSignal): Promise<Traced> {
    const { store, levels } = await this.open(settings);
    signal.throwIfAborted();
    const legs = await Promise.all(places.slice(1).map((b, i) => this.leg(store, levels, places[i], b, settings, signal)));
    const step = Math.max(...legs.flatMap((l) => l.step));
    // A place on the way is seldom in the branch's middle: the way passes it by, and does not go there and back.
    const line = legs.flatMap((leg, i) =>
      leg.line.filter((p, k) => (i === 0 || distance(p, places[i]) > SPARE * step) && (i === legs.length - 1 || distance(p, places[i + 1]) > SPARE * step) && (k > 0 || i === 0)),
    );
    if (line.length < 2) line.splice(0, line.length, places[0], places.at(-1)!);
    const kept = thin(line, [1, 1, 1], 0.75 * step, 25 * step).slice(1).map((i) => line[i]);
    const widths = await this.widths(
      kept.map((xyz, i) => ({ xyz, along: direction(kept[i - 1] ?? places[0], kept[i + 1] ?? xyz) })),
      { ...settings, dark: legs[0].dark },
      signal,
    );
    return {
      line,
      nodes: kept.map((xyz, i) => ({ xyz: widths[i]?.middle ?? xyz, radius: widths[i]?.radius })),
      length: line.reduce((s, p, i) => s + (i === 0 ? 0 : distance(p, line[i - 1])), 0),
      faint: legs.some((l) => l.clear < 1),
    };
  }

  /** Each place's width, `along` the way its branch runs; undefined where the image shows no edge. */
  async widths(places: { xyz: Vec3; along: Vec3 }[], settings: TraceSettings, signal: AbortSignal, progress?: (done: number) => void): Promise<(Width | undefined)[]> {
    const { store, levels } = await this.open(settings);
    const out = new Array<Width | undefined>(places.length);
    let next = 0;
    let done = 0;
    const some = async () => {
      const from = next;
      if (from >= places.length) return;
      next += TOGETHER;
      signal.throwIfAborted();
      const asked = await Promise.all(
        places.slice(from, from + TOGETHER).map(({ xyz, along }) =>
          Promise.all(
            levels.slice(0, 4).map(async (level) => {
              const at = level.toVoxel(xyz);
              const fine = Math.min(...level.step);
              // A voxel longer one way needs fewer of them.
              const r = level.step.map((s) => Math.ceil((REACH * fine) / s) + 1);
              const lo = at.map((v, k) => Math.round(v) - r[k]) as Vec3;
              const size = r.map((v) => 2 * v + 1) as Vec3;
              // In the level's own axes: how far each voxel axis goes with the branch.
              const a = level.toVoxel(xyz.map((v, k) => v + along[k]) as Vec3).map((v, k) => (v - at[k]) * level.step[k]) as Vec3;
              const block: Block = { data: await this.read(store, level, lo, size, signal), size, lo };
              return { block, at, along: a, step: level.step, reach: REACH * fine };
            }),
          ),
        ),
      );
      const ask: WidthAsk = { type: "widths", places: asked, dark: settings.dark };
      const { widths } = await this.ask<WidthAnswer>(ask, asked.flat().map((p) => p.block.data.buffer as ArrayBuffer), signal);
      for (const [i, w] of widths.entries()) if (w !== null) out[from + i] = { radius: w.radius, middle: levels[w.level].toNm(w.centre) };
      done += widths.length;
      progress?.(done);
      await some();
    };
    await Promise.all(this.workers.map(some));
    return out;
  }

  private async open(settings: TraceSettings): Promise<{ store: string; levels: Level[] }> {
    const image = settings.image ?? this.images()[0];
    const store = image === undefined ? undefined : layerStore(this.ctx, image);
    if (image === undefined || store === undefined) throw new Error("There is no image here whose values can be read: add the image the skeletons were traced in.");
    const levels = await this.voxels.levels(store);
    return { store, levels: levels.map((l, i) => this.placed(image, l, i)) };
  }

  private placed(image: string, level: ImageLevel, index: number): Level {
    const placement = imagePlacement(this.ctx, image, level);
    const space = this.space();
    if (placement === undefined || space === undefined) throw new Error(`${image} is not placed in x, y and z with a unit of length here.`);
    const base = this.position();
    const { dims, globalToVoxel: m } = placement;
    const toVoxel = (nm: ArrayLike<number>): Vec3 => {
      const g = space.toGlobal(nm, base);
      return [0, 1, 2].map((k) => m[4 * k] * g[dims[0]] + m[4 * k + 1] * g[dims[1]] + m[4 * k + 2] * g[dims[2]] + m[4 * k + 3]) as Vec3;
    };
    // The same the other way, from where a voxel's steps lead.
    const zero = toVoxel([0, 0, 0]);
    const a = [0, 1, 2].map((k) => toVoxel([0, 1, 2].map((j) => (j === k ? 1 : 0))).map((v, j) => v - zero[j]));
    const inverse = invert(a);
    const step = [0, 1, 2].map((k) => Math.hypot(...inverse[k])) as Vec3;
    return {
      index,
      size: [...level.size],
      step,
      toVoxel,
      toNm: (v) => [0, 1, 2].map((j) => [0, 1, 2].reduce((s, k) => s + (v[k] - zero[k]) * inverse[k][j], 0)) as Vec3,
    };
  }

  /** A box of the image; beyond its border, what is at the border. */
  private async read(store: string, level: Level, lo: Vec3, size: Vec3, signal: AbortSignal): Promise<Float32Array> {
    const from = lo.map((v, k) => Math.min(level.size[k] - 1, Math.max(0, v)));
    const to = lo.map((v, k) => Math.min(level.size[k], Math.max(1, v + size[k])));
    const inner = to.map((v, k) => Math.max(1, v - from[k]));
    const data = await this.voxels.block(store, level.index, from, inner, undefined, signal);
    for (let i = 0; i < data.length; ++i) if (!Number.isFinite(data[i])) data[i] = 0;
    if (inner.every((v, k) => v === size[k])) return data;
    const out = new Float32Array(size[0] * size[1] * size[2]);
    const at = [0, 1, 2].map((k) => Int32Array.from({ length: size[k] }, (_, i) => Math.min(inner[k] - 1, Math.max(0, lo[k] + i - from[k]))));
    for (let z = 0, i = 0; z < size[2]; ++z)
      for (let y = 0; y < size[1]; ++y) {
        const row = (at[2][z] * inner[1] + at[1][y]) * inner[0];
        for (let x = 0; x < size[0]; ++x) out[i++] = data[row + at[0][x]];
      }
    return out;
  }

  private leg(store: string, levels: Level[], a: Vec3, b: Vec3, settings: TraceSettings, signal: AbortSignal): Promise<Leg> {
    const key = JSON.stringify([store, settings.dark, a, b]);
    let found = this.legs.get(key);
    if (found === undefined) {
      found = this.findLeg(store, levels, a, b, settings, signal);
      this.legs.set(key, found);
      found.catch(() => this.legs.delete(key));
      if (this.legs.size > 50) this.legs.delete(this.legs.keys().next().value!);
    }
    return found;
  }

  private async findLeg(store: string, levels: Level[], a: Vec3, b: Vec3, settings: TraceSettings, signal: AbortSignal): Promise<Leg> {
    /** Both ends with room about them, in bricks of a level. */
    const room = (level: Level) => {
      const [p, q] = [level.toVoxel(a), level.toVoxel(b)];
      const apart = distance(a, b);
      const lo = [0, 1, 2].map((k) => Math.max(0, Math.floor((Math.min(p[k], q[k]) - Math.max(12, (0.3 * apart) / level.step[k])) / BRICK))) as Vec3;
      const hi = [0, 1, 2].map((k) => Math.min(Math.ceil(level.size[k] / BRICK) - 1, Math.floor((Math.max(p[k], q[k]) + Math.max(12, (0.3 * apart) / level.step[k])) / BRICK)));
      return { lo, count: lo.map((v, k) => Math.max(1, hi[k] - v + 1)) as Vec3 };
    };
    const bricks = (level: Level) => room(level).count.reduce((s, v) => s * v, 1);
    for (const p of [a, b]) {
      const v = levels[0].toVoxel(p);
      if (v.some((c, k) => c < -1 || c > levels[0].size[k])) throw new Error("That place is outside the image.");
    }
    let at = levels.findIndex((l) => bricks(l) <= FIRST);
    if (at === -1) at = levels.length - 1;
    if (bricks(levels[at]) > MOST) throw new Error("Those places are too far apart to look between: click one nearer.");
    let first = await this.way(store, levels[at], [room(levels[at])], a, b, settings.dark, signal);
    // The branch is lost at this level: a finer one, while that is little enough.
    while (first.clear < 1.5 && at > 0 && bricks(levels[at - 1]) <= MOST) {
      const finer = await this.way(store, levels[at - 1], [room(levels[at - 1])], a, b, settings.dark, signal);
      if (finer.clear <= first.clear) break;
      first = finer;
      --at;
    }
    if (first.way === undefined) throw new Error("No way was found between those places.");
    const coarse = levels[at];
    let line = first.way.map(coarse.toNm);
    let step = coarse.step;
    let { clear } = first;
    const longest = (l: Level) => line.length * (Math.max(...coarse.step) / Math.max(...l.step));
    const finer = levels.slice(0, at).find((l) => longest(l) <= LONGEST);
    if (finer !== undefined) {
      const near = line.map(finer.toVoxel);
      // Where the coarse path's voxels are larger than a brick is wide, those between them too.
      const dense = near.flatMap((p, i) => (i === 0 ? [p] : [p.map((v, k) => (v + near[i - 1][k]) / 2) as Vec3, p]));
      const reach = Math.ceil((1.5 * Math.max(...coarse.step)) / Math.min(...finer.step)) + 4;
      const second = await this.way(store, finer, runsOf(bricksNear(dense, reach, finer.size)), a, b, first.dark, signal, { line: dense, reach });
      if (second.way !== undefined) [line, step, clear] = [second.way.map(finer.toNm), finer.step, Math.max(clear, second.clear)];
    }
    // From the very places asked for.
    line[0] = a;
    line[line.length - 1] = b;
    return { line, step, clear, dark: first.dark };
  }

  private async way(store: string, level: Level, boxes: { lo: Vec3; count: Vec3 }[], a: Vec3, b: Vec3, dark: boolean | undefined, signal: AbortSignal, near?: WayAsk["near"]): Promise<WayAnswer> {
    const runs: Run[] = await Promise.all(
      boxes.map(async ({ lo, count }) => {
        const box = runBox(lo, count);
        return { lo, count, block: await this.read(store, level, box.lo, box.size, signal) };
      }),
    );
    const inside = (p: Vec3) => level.toVoxel(p).map((v, k) => Math.min(level.size[k] - 1, Math.max(0, Math.round(v)))) as Vec3;
    const ask: WayAsk = { type: "way", size: level.size, runs, a: inside(a), b: inside(b), step: level.step, dark, near, calm: level.index === 0 };
    return this.ask<WayAnswer>(ask, runs.map((r) => r.block.buffer as ArrayBuffer), signal);
  }

  dispose(): void {
    this.voxels.dispose();
    for (const w of this.workers) w.rpc.dispose();
  }
}

const direction = (a: Vec3, b: Vec3): Vec3 => {
  const d = b.map((v, k) => v - a[k]) as Vec3;
  const n = Math.hypot(...d);
  return n === 0 ? [1, 0, 0] : (d.map((v) => v / n) as Vec3);
};

/** Of three rows (where x, y and z each lead), the rows that lead back. */
function invert(a: number[][]): number[][] {
  const c = (i: number, j: number) => a[(i + 1) % 3][(j + 1) % 3] * a[(i + 2) % 3][(j + 2) % 3] - a[(i + 1) % 3][(j + 2) % 3] * a[(i + 2) % 3][(j + 1) % 3];
  const det = a[0][0] * c(0, 0) + a[0][1] * c(0, 1) + a[0][2] * c(0, 2);
  return [0, 1, 2].map((j) => [0, 1, 2].map((i) => c(i, j) / det));
}
