/** Paths and widths (./trace.ts), off the page's own thread. */
import { type Block, Bricks, cheapestWay, type Run, smooth, type Vec3, widthAt } from "./trace.js";

export interface WayAsk {
  type: "way";
  size: Vec3;
  runs: Run[];
  a: Vec3;
  b: Vec3;
  step: Vec3;
  /** Whether the values are too noisy to be taken one by one. */
  calm: boolean;
  /** Only so many voxels from a line. */
  near?: { line: Vec3[]; reach: number };
  /** Whether the branch is darker than what surrounds it; found from the two ends when undefined. */
  dark?: boolean;
}
export interface WayAnswer {
  way?: Vec3[];
  dark: boolean;
  /** How far the fainter end stands out, against how much everything here does. */
  clear: number;
}
export interface WidthAsk {
  type: "widths";
  /** At several levels each, the finest first. */
  places: { block: Block; at: Vec3; along: Vec3; step: Vec3; reach: number }[][];
  dark?: boolean;
}
export type WidthAnswer = { widths: ({ radius: number; level: number; centre: Vec3 } | null)[] };

/** The finest level at which a branch this clear and this wide (in voxels) is believed; else the clearest. */
const CLEAR = 4;
const WIDE = 1.5;

export function findWay({ size, runs, a, b, step, dark, calm, near }: WayAsk): WayAnswer {
  const bricks = new Bricks(size);
  for (const run of runs) bricks.add(run, dark === true, calm);
  const ends = () => Math.min(bricks.brightest(a, 1).value, bricks.brightest(b, 1).value);
  let turned = dark === true;
  let value = ends();
  if (dark === undefined) {
    bricks.flip();
    const other = ends();
    if (other > value) [turned, value] = [true, other];
    else bricks.flip();
  }
  const way = cheapestWay(bricks, a, b, step, near);
  return { way: way && smooth(way), dark: turned, clear: value / (bricks.spread() || 1) };
}

export function findWidths({ places, dark }: WidthAsk): WidthAnswer {
  return {
    widths: places.map((levels) => {
      let best: { radius: number; level: number; centre: Vec3; clear: number } | undefined;
      for (const [level, { block, at, along, step, reach }] of levels.entries()) {
        for (const d of dark === undefined ? [false, true] : [dark]) {
          const found = widthAt(block, at, along, step, d, reach);
          // One that fills what was read is seen better a level up.
          if (found !== undefined && (found.radius < reach / 2 || level === levels.length - 1) && found.clear > (best?.clear ?? 0)) best = { ...found, level };
        }
        // (A speck of noise is about a voxel wide: a level up shows whether it is one.)
        if (best !== undefined && best.clear >= CLEAR && best.radius >= WIDE * Math.min(...levels[best.level].step)) break;
      }
      return best === undefined ? null : { radius: best.radius, level: best.level, centre: best.centre };
    }),
  };
}

// (In a test there is no worker to answer from.)
if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  globalThis.onmessage = ({ data }: MessageEvent<(WayAsk | WidthAsk) & { id: number }>) => {
    if ((data as { type: string }).type === "cancel") return;
    try {
      globalThis.postMessage({ id: data.id, ...(data.type === "way" ? findWay(data) : findWidths(data)) });
    } catch (e) {
      globalThis.postMessage({ id: data.id, type: "error", message: (e as Error).message });
    }
  };
}
