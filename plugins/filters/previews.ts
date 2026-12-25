/**
 * The previews beside the views: a patch of the image at the views' centre,
 * at the level the sections show, read again as the views move, and that
 * patch filtered (in preview_worker.ts).  Little is read: the patch, one
 * voxel thick, and the few voxels round it a filter needs, through the
 * platform's engine, so any image that can be filtered has previews.
 */
import type { LayerTransform, PlatformContext } from "@ngplatform/sdk";
import { fileAxes } from "@ngplatform/sdk/sources";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { CHUNK, opsOf, type Step } from "./pipeline.js";
import { marginOf, type Place, placePatch, type Three } from "./preview.js";
import type { Opened } from "./region.js";

/** How often the views are looked at while they move, ms. */
const LOOK_EVERY = 400;
/** A move of the centre within the plane that keeps the patch, in its voxels. */
const NEAR = 8;
/** Read round the patch at first: what most filters need as they start. */
const FIRST_MARGIN = 5;

/** A patch of the image as it is. */
export interface Patch {
  /** The image layer it is of. */
  image: string;
  place: Place;
  values: Float32Array;
  /** The value that best splits what was read round it in two. */
  split: number;
  /** The level it is at (0: the finest), and how many there are. */
  level: number;
  levels: number;
  /** A voxel's size along the array's axes (z, y, x) at that level, in the image's unit. */
  voxel: Three;
  /** And as it lies in the views, metres. */
  lengths: Three;
}

/** Where the views are in an image: the level shown, the centre in its voxels, and the patch there. */
interface At {
  level: number;
  place: Place;
  centre: Three;
  lengths: Three;
}

/** `values` (level voxel sizes, finest first): the one nearest `size` times the finest. */
function nearestLevel(levels: Opened["levels"], ratio: number): number {
  const size = (i: number) => Math.cbrt(levels[i].scale[0] * levels[i].scale[1] * levels[i].scale[2]) / Math.cbrt(levels[0].scale[0] * levels[0].scale[1] * levels[0].scale[2]);
  let best = 0;
  for (let i = 1; i < levels.length; i++) if (Math.abs(Math.log(size(i) / ratio)) < Math.abs(Math.log(size(best) / ratio))) best = i;
  return best;
}

/**
 * Which of the served image's levels the sections show: the same one when
 * both count the same levels, else the nearest in size; with none drawn yet
 * (a hidden layer), the coarsest that fills a patch.
 */
export function levelShown(levels: Opened["levels"], shown: { levels: number[]; wanted?: number; drawn?: number } | undefined): number {
  const at = shown?.wanted ?? shown?.drawn;
  if (shown === undefined || at === undefined) return Math.max(0, levels.findLastIndex((l) => l.shape.every((n) => n >= 48)));
  return shown.levels.length === levels.length ? at : nearestLevel(levels, shown.levels[at] / shown.levels[0]);
}

/** A 3 × 3 inverse (rows), or undefined. */
function invert3(m: number[][]): number[][] | undefined {
  const c = (r: number, k: number) => m[(r + 1) % 3][(k + 1) % 3] * m[(r + 2) % 3][(k + 2) % 3] - m[(r + 1) % 3][(k + 2) % 3] * m[(r + 2) % 3][(k + 1) % 3];
  const det = m[0][0] * c(0, 0) + m[0][1] * c(0, 1) + m[0][2] * c(0, 2);
  if (!(Math.abs(det) > 0)) return undefined;
  return [0, 1, 2].map((r) => [0, 1, 2].map((k) => c(k, r) / det));
}

/**
 * Between global positions and an image's array, in the order of the
 * served image's axes (z, y, x): matched to the layer's own by name, or
 * (a file whose axes are i, j, k) as its reverse.  Undefined when the layer
 * has no three axes in the global space.
 */
export function arrayMap(
  t: LayerTransform,
  axes: string[],
  space: { names: string[]; scales: number[] },
): { toVoxel(global: ArrayLike<number>): Three; step(axis: number): number[]; length(axis: number): number } | undefined {
  const bare = fileAxes(t);
  const extent = (i: number) => (t.input.bounds === undefined ? Number.NaN : t.input.bounds.upper[i] - t.input.bounds.lower[i]);
  let inputs = axes.map((a) => bare.indexOf(a));
  if (inputs.includes(-1)) inputs = bare.map((_, i) => i).filter((i) => /m$/.test(t.input.units[i]) && !(extent(i) <= 1)).slice(0, 3).reverse();
  const outputs = t.output.names.map((n, i) => [space.names.indexOf(n), i]).filter(([g, o]) => g !== -1 && inputs.some((i) => t.matrix[(t.rank + 1) * i + o] !== 0));
  if (inputs.length !== 3 || outputs.length !== 3) return undefined;
  const n = t.rank + 1;
  // Physical lengths: rows the outputs, columns the array's axes.
  const linear = outputs.map(([, o]) => inputs.map((i) => t.matrix[n * i + o] * t.input.scales[i]));
  const inverse = invert3(linear);
  if (inverse === undefined) return undefined;
  const lower = inputs.map((i) => {
    const lo = t.input.bounds?.lower[i];
    return lo !== undefined && Number.isFinite(lo) ? lo : -0.5;
  });
  return {
    toVoxel: (global) => {
      const p = outputs.map(([g, o]) => global[g] * space.scales[g] - t.matrix[n * t.rank + o] * t.output.scales[o]);
      return [0, 1, 2].map((a) => inverse[a][0] * p[0] + inverse[a][1] * p[1] + inverse[a][2] * p[2] - lower[a]) as Three;
    },
    step: (axis) => {
      const out = space.names.map(() => 0);
      outputs.forEach(([g], r) => (out[g] = linear[r][axis] / space.scales[g]));
      return out;
    },
    length: (axis) => Math.hypot(...linear.map((row) => row[axis])),
  };
}

export class Previews {
  patch: Patch | undefined;
  /** Why there are none. */
  problem = "";
  private image: string | undefined;
  private readonly rpc = new WorkerRpc(() => new Worker(new URL("./preview_worker.ts", import.meta.url), { type: "module", name: "filter previews" }), {
    stopped: (why) => `the previews stopped: ${why}`,
    restart: true,
  });
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading: AbortController | undefined;
  /** The box being read or shown, with its image and level. */
  private now: { url: string; level: number; place: Place; centre: Three; key: string; margin: number } | undefined;
  /** What was read further out for a wide filter, shared by those that ask meanwhile. */
  private wider: Promise<void> = Promise.resolve();
  private reads = 0;
  private readonly urls = new Map<string, Promise<{ url: string; opened: Opened }>>();
  private readonly off: () => void;
  private closed = false;

  /** `changed`: another patch (or none, or a problem). */
  constructor(
    private readonly ctx: PlatformContext,
    private readonly changed: () => void,
  ) {
    this.off = ctx.viewer.onRendered(() => this.soon());
  }

  /** Previews of this image layer from now on; none with undefined (the panel is not in sight). */
  watch(image: string | undefined): void {
    if (image === this.image) return;
    this.image = image;
    if (image === undefined) this.stop();
    else void this.look();
  }

  dispose(): void {
    this.closed = true;
    this.off();
    clearTimeout(this.timer);
    this.reading?.abort();
    this.rpc.dispose();
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reading?.abort();
  }

  private soon(): void {
    if (this.image === undefined || this.closed) return;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.look();
    }, LOOK_EVERY);
  }

  private sourceOf(image: string): string | undefined {
    const s = (this.ctx.viewer.layerSpec(image) as { source?: unknown } | undefined)?.source;
    return typeof s === "string" ? s : (s as { url?: string } | undefined)?.url;
  }

  /** The image as the engine serves it with no steps. */
  private served(source: string): Promise<{ url: string; opened: Opened }> {
    let served = this.urls.get(source);
    if (served === undefined) {
      served = (async () => {
        const url = (await this.ctx.workspace.computed.url({ source, ops: [], chunk: CHUNK })).replace(/^zarr3:\/\//, "");
        return { url, opened: (await this.rpc.request<{ opened: Opened }>({ type: "open", url })).opened };
      })();
      this.urls.set(source, served);
      served.catch(() => this.urls.delete(source));
    }
    return served;
  }

  /** Looks at where the views are; reads another patch when they have gone elsewhere. */
  private async look(): Promise<void> {
    const image = this.image;
    if (image === undefined || this.closed) return;
    const source = this.sourceOf(image);
    const t = this.ctx.viewer.layerTransform(image);
    if (source === undefined || t === undefined) return;
    try {
      const { url, opened } = await this.served(source);
      if (image !== this.image || this.closed) return;
      const at = this.where(image, t, opened);
      if (at === undefined) throw new Error("its axes are not the views'");
      const was = this.now;
      const same = was !== undefined && was.url === url && was.level === at.level && this.patch?.image === image;
      if (same && this.near(was, at)) return;
      await this.read(image, url, opened, at);
    } catch (e) {
      if ((e as Error).name === "AbortError" || image !== this.image || this.closed) return;
      const problem = (e as Error).message;
      if (problem === this.problem) return;
      this.problem = problem;
      this.patch = undefined;
      this.now = undefined;
      this.changed();
    }
  }

  private where(image: string, t: LayerTransform, opened: Opened): At | undefined {
    const part = (key: string) => (this.ctx.viewer.statePart !== undefined ? this.ctx.viewer.statePart(key) : this.ctx.viewer.getState()[key]);
    const dims = Object.entries((part("dimensions") ?? {}) as Record<string, [number, string]>);
    const position = ((part("position") ?? []) as number[]).slice();
    while (position.length < dims.length) position.push(0);
    const map = arrayMap(t, opened.axes, { names: dims.map(([n]) => n), scales: dims.map(([, d]) => d[0]) });
    if (map === undefined) return undefined;
    const level = levelShown(opened.levels, this.ctx.viewer.renderedLevel?.(image));
    const { shape, scale } = opened.levels[level];
    const full = opened.levels[0].shape;
    const centre = map.toVoxel(position).map((v, a) => (v * shape[a]) / full[a]) as Three;
    // How each array axis goes on screen, in the first section shown (z towards the viewer when there is none).
    const panel = this.ctx.viewer.panels().find((p) => p.kind === "2d");
    const from = panel?.project(position);
    const screen = [0, 1, 2].map((a): [number, number] => {
      const step = map.step(a);
      const to = from === undefined ? undefined : panel!.project(position.map((p, i) => p + step[i]));
      return from === undefined || to === undefined ? ([[0, 0], [0, 1], [1, 0]] as [number, number][])[a] : [to.x - from.x, to.y - from.y];
    });
    const lengths = [0, 1, 2].map((a) => (map.length(a) * full[a]) / shape[a]) as Three;
    return { level, centre, lengths, place: placePatch(centre, shape, scale, screen) };
  }

  /** Whether a patch still shows what is at the centre: the same plane, the same way up, and not far within it. */
  private near(was: { place: Place; centre: Three }, now: { place: Place; centre: Three }): boolean {
    const [a, b] = [was.place, now.place];
    if (a.across !== b.across || a.down !== b.down || a.flipAcross !== b.flipAcross || a.flipDown !== b.flipDown) return false;
    const along = 3 - a.across - a.down;
    return a.box.lo[along] === b.box.lo[along] && [a.across, a.down].every((k) => Math.abs(was.centre[k] - now.centre[k]) < NEAR);
  }

  private async read(image: string, url: string, opened: Opened, at: At): Promise<void> {
    this.reading?.abort();
    const { signal } = (this.reading = new AbortController());
    const key = `${++this.reads}`;
    this.now = { url, ...at, key, margin: FIRST_MARGIN };
    this.wider = Promise.resolve();
    try {
      const { values, split } = await this.rpc.request<{ values: Float32Array; split: number }>({ type: "read", key, url, level: at.level, box: at.place.box, margin: FIRST_MARGIN }, { signal });
      this.problem = "";
      this.patch = { image, place: at.place, values, split, level: at.level, levels: opened.levels.length, voxel: opened.levels[at.level].scale, lengths: at.lengths };
      this.changed();
    } catch (e) {
      // Not read: looked for again at the next frame.
      if (this.now?.key === key) this.now = undefined;
      throw e;
    }
  }

  /** The patch filtered by `step`; undefined when the views have moved on, or for a step only the engine computes. */
  async filtered(step: Step): Promise<Float32Array | undefined> {
    const { now, patch } = this;
    const margin = marginOf(step);
    if (now === undefined || patch === undefined || margin === undefined || !Number.isFinite(margin)) return undefined;
    // One after another: a filter that reaches further has more read, for it and those after it.
    const ready = (this.wider = this.wider.then(async () => {
      if (now !== this.now || margin <= now.margin) return;
      await this.rpc.request({ type: "read", key: now.key, url: now.url, level: now.level, box: now.place.box, margin }, { signal: this.reading?.signal });
      now.margin = margin;
    }));
    // A failure is this filter's, not those after it.
    this.wider = ready.catch(() => {});
    await ready;
    if (now !== this.now) return undefined;
    const { values } = await this.rpc.request<{ values?: Float32Array }>({ type: "filter", key: now.key, step });
    return now === this.now ? values : undefined;
  }

  /** The same patch from the filtered layer itself, as the engine computes its pieces (which starts it): for steps not computed here. */
  async fromLayer(steps: Step[]): Promise<Float32Array | undefined> {
    const { now, patch } = this;
    const source = patch === undefined ? undefined : this.sourceOf(patch.image);
    if (now === undefined || source === undefined) return undefined;
    const url = (await this.ctx.workspace.computed.url({ source, ops: opsOf(steps), chunk: CHUNK })).replace(/^zarr3:\/\//, "");
    const { values } = await this.rpc.request<{ values: Float32Array }>({ type: "values", url, level: now.level, box: now.place.box }, { signal: this.reading?.signal });
    return now === this.now ? values : undefined;
  }
}
