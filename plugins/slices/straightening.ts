/**
 * A section straightened along a drawn line, read: the lines there are, the
 * level an image is read at, its values at the pixels' places, a piece of
 * the length at a time.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import type { Unread } from "@ngplatform/sdk/pieces";
import { mmOf } from "../annotations/geometry.js";
import { type AnnotationJson, pathLength } from "../annotations/measure.js";
import { annotationLayers, imagePlacement, rankOf, space, statePart, toGlobalOf } from "../annotations/scene.js";
import { layerStore, Voxels } from "../annotations/voxels.js";
import { Line, type Straightened, straightenAlong, type Vec3 } from "./curve.js";

export interface DrawnLine {
  key: string;
  layer: string;
  id: string;
  title: string;
  /** Its points, as global positions. */
  points: number[][];
  /** mm; NaN where no unit is known. */
  length: number;
}

export interface Ask {
  image: string;
  line: DrawnLine;
  /** Millimetres across. */
  width: number;
  /** Degrees about the line. */
  turn: number;
  method: "nearest" | "linear";
  /** The level read; by size when undefined. */
  level?: number;
}

export interface Section extends Straightened {
  ask: Ask;
  /** The line's length, mm (steps, with no unit). */
  length: number;
  values: Float32Array;
  level: number;
  levels: { level: number; voxelSize: number }[];
  unread: number;
  noUnit: boolean;
  /** The global position of a pixel. */
  global(row: number, column: number): number[];
}

/** Pixels read without being asked for a finer level, and the most ever. */
const USUAL = 1.5e6;
const MOST = 1.6e7;
/** Places read at once: a stretch of the line, so that few of the image's pieces are held together. */
const AT_ONCE = 200_000;

export const roughly = (points: number[][], title: string) => title || `Line of ${points.length} points`;

/** Every line and polyline drawn, the last first. */
export function drawnLines(ctx: PlatformContext): DrawnLine[] {
  const global = space(ctx);
  const position = statePart<number[]>(ctx, "position") ?? [];
  return annotationLayers(ctx)
    .flatMap(({ name, annotations }) =>
      annotations
        .filter((a: AnnotationJson) => a.type === "line" || a.type === "polyline")
        .map((a): DrawnLine => {
          const toGlobal = toGlobalOf(ctx, name, rankOf(a));
          const points = (a.points ?? [a.pointA!, a.pointB!]).map((p) => toGlobal(p).map((v, i) => (Number.isFinite(v) ? v : (position[i] ?? 0))));
          return { key: JSON.stringify([name, a.id]), layer: name, id: a.id, title: roughly(points, a.description ?? ""), points, length: global.noUnit ? NaN : pathLength(points, global) };
        }),
    )
    .reverse();
}

export class Straightening {
  private readonly voxels = new Voxels();

  constructor(private readonly ctx: PlatformContext) {}

  async read(ask: Ask, progress: (done: number, total: number) => void, signal: AbortSignal): Promise<Section> {
    const { ctx, voxels } = this;
    const store = layerStore(ctx, ask.image);
    if (store === undefined) throw new Error(`${ask.image} cannot be read voxel by voxel`);
    const levels = await voxels.levels(store);
    signal.throwIfAborted();
    const global = space(ctx);
    const placed = levels.map((l) => {
      const p = imagePlacement(ctx, ask.image, l);
      if (p === undefined) throw new Error(`${ask.image} is not placed in three dimensions here`);
      return p;
    });
    const { dims } = placed[0];
    const per = dims.map((d) => mmOf(global.scales[d], global.units[d]));
    const line = new Line(ask.line.points.map((p) => dims.map((d, r) => p[d] * per[r]) as Vec3));
    const { length } = line;
    const pixels = (l: number) => (length / levels[l].voxelSize + 1) * (ask.width / levels[l].voxelSize + 1);
    let level = ask.level;
    if (level === undefined || level >= levels.length) {
      level = levels.findIndex((_, l) => pixels(l) <= USUAL);
      if (level === -1) level = levels.length - 1;
    }
    if (pixels(level) > MOST) throw new Error(`that is ${Math.round(pixels(level) / 1e6)} million pixels: take a coarser level, or less across`);
    const step = levels[level].voxelSize;
    const s = straightenAlong(line, { step, width: ask.width, turn: ask.turn, ease: Math.max(4 * step, ask.width / 4) });
    const m = placed[level].globalToVoxel;
    const { columns, rows } = s;
    const values = new Float32Array(columns * rows);
    const unread: Unread = { count: 0 };
    const stretch = Math.max(1, Math.floor(AT_ONCE / rows));
    for (let from = 0; from < columns; from += stretch) {
      const to = Math.min(columns, from + stretch);
      const at = new Float64Array(3 * (to - from) * rows);
      let n = 0;
      for (let r = 0; r < rows; ++r) {
        for (let c = from; c < to; ++c) {
          const i = 3 * (r * columns + c);
          const g = [s.places[i] / per[0], s.places[i + 1] / per[1], s.places[i + 2] / per[2]];
          for (let k = 0; k < 3; ++k) at[n++] = m[4 * k] * g[0] + m[4 * k + 1] * g[1] + m[4 * k + 2] * g[2] + m[4 * k + 3];
        }
      }
      const got = await voxels.points(store, level, at, ask.method, signal, unread);
      signal.throwIfAborted();
      n = 0;
      for (let r = 0; r < rows; ++r) for (let c = from; c < to; ++c) values[r * columns + c] = got[n++];
      progress(to, columns);
    }
    const base = ask.line.points[0];
    return {
      ...s,
      ask,
      length,
      values,
      level,
      levels: levels.map((l, i) => ({ level: i, voxelSize: l.voxelSize })).filter((l) => pixels(l.level) <= MOST),
      unread: unread.count,
      noUnit: global.noUnit === true,
      global: (row, column) => {
        const i = 3 * (row * columns + column);
        const out = base.slice();
        dims.forEach((d, r) => (out[d] = s.places[i + r] / per[r]));
        return out;
      },
    };
  }

  dispose(): void {
    this.voxels.dispose();
  }
}
