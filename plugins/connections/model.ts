/** What the panel and the 3-D view show of a network: which matrix, which links, which region is chosen; and the balls and sticks made of it. */
import type { PlatformContext } from "@ngplatform/sdk";
import { colormapSamples, groupPalette } from "@ngplatform/sdk/colour_by";
import { BallsAndSticks, type Shapes } from "./balls.js";
import type { Connecting } from "./connecting.js";
import type { Kept, Measures } from "./measures.js";
import { COLUMNS, type Matrix, type Network } from "./network.js";

export type RegionColumn = keyof Measures["regions"];

/** Sticks drawn at most: the strongest. */
export const MOST_STICKS = 20_000;
const GREY = [0.62, 0.62, 0.62];
const FADED = [0.3, 0.3, 0.3];

const largest = (v: ArrayLike<number>) => {
  let m = 0;
  for (let i = 0; i < v.length; ++i) if (v[i] > m) m = v[i];
  return m;
};

export interface Look {
  /** Balls and sticks in the 3-D view. */
  show: boolean;
  /** The measure a ball's size is, or all alike. */
  size: RegionColumn | "same";
  colour: RegionColumn | "layer";
  /** Times the size worked out from how far apart the regions are. */
  scale: number;
}

/** Balls and sticks for a network whose regions are at `at` (mm apart by `mm`); regions that are nowhere have none. */
export function shapesOf(
  { regions, place }: Pick<Network, "regions" | "place">,
  links: Float64Array,
  of: Measures["regions"],
  at: (number[] | undefined)[],
  names: string[],
  mm: number[],
  look: Look,
  chosen: number[],
  layerColour: (label: bigint) => number[],
): { shapes: Shapes; index: number[]; left: number } | undefined {
  const n = regions.length;
  if (place === undefined) return undefined;
  const index = at.flatMap((p, i) => (p === undefined ? [] : [i]));
  if (index.length === 0) return undefined;
  const spans = [0, 1, 2].map((k) => {
    const v = index.map((i) => at[i]![k] * mm[k]);
    return Math.max(...v) - Math.min(...v);
  });
  const big = ((0.17 * Math.hypot(...spans)) / Math.cbrt(index.length) || 1) * look.scale;
  const sizes = look.size === "same" ? undefined : of[look.size];
  const most = sizes === undefined ? 0 : largest(sizes);
  const values = look.colour === "layer" ? undefined : of[look.colour];
  const top = values === undefined ? 0 : largest(values);
  const map = colormapSamples("viridis", 64)!;
  const colour = (i: number): number[] => {
    if (values === undefined) return regions[i].label === undefined ? GREY : layerColour(regions[i].label!);
    if (look.colour === "group") return groupPalette(values[i]);
    return map[Math.round(63 * (top > 0 ? values[i] / top : 0))];
  };
  const near = new Set(chosen);
  // With one region chosen, those it is linked to keep their colours too.
  if (chosen.length === 1) for (let j = 0; j < n; ++j) if (links[chosen[0] * n + j] > 0) near.add(j);
  const ball = new Map(index.map((i, k) => [i, k]));
  const balls = index.map((i) => ({
    at: at[i]!,
    radius: big * (sizes === undefined ? 0.6 : 0.3 + 0.7 * Math.sqrt(most > 0 ? Math.max(0, sizes[i]) / most : 0)),
    colour: chosen.length === 0 || near.has(i) ? colour(i) : FADED,
    label: regions[i].label,
  }));
  const strongest = largest(links);
  let sticks: { a: number; b: number; w: number }[] = [];
  for (let i = 0; i < n; ++i) {
    for (let j = i + 1; j < n; ++j) {
      const w = links[i * n + j];
      if (!(w > 0) || !ball.has(i) || !ball.has(j)) continue;
      if (chosen.length === 1 && i !== chosen[0] && j !== chosen[0]) continue;
      if (chosen.length === 2 && !(chosen.includes(i) && chosen.includes(j))) continue;
      sticks.push({ a: i, b: j, w });
    }
  }
  const all = sticks.length;
  if (all > MOST_STICKS) sticks = sticks.sort((a, b) => b.w - a.w).slice(0, MOST_STICKS);
  const same = (a: number, b: number) => (look.colour === "group" && values![a] === values![b] ? colour(a) : GREY);
  return {
    shapes: {
      layer: place.layer,
      names,
      balls,
      sticks: sticks.map(({ a, b, w }) => ({ a: ball.get(a)!, b: ball.get(b)!, radius: big * (0.03 + 0.17 * (w / strongest)), colour: same(a, b) })),
    },
    index,
    left: all - sticks.length,
  };
}

export class Model {
  network: Network | undefined;
  matrix: Matrix | undefined;
  kept: Kept = { share: 1 };
  links: Float64Array | undefined;
  measures: Measures | undefined;
  /** The region chosen, or the two of a chosen entry. */
  chosen: number[] = [];
  look: Look = { show: true, size: "strength", colour: "group", scale: 1 };
  /** Why the balls are not there, or are not all. */
  told = "";
  working = false;
  error = "";
  /** Changes when the measures do. */
  version = 0;

  private readonly listeners = new Set<() => void>();
  private readonly drawer = new BallsAndSticks();
  private drawing: { layer: string; redraw(): void; dispose(): void } | undefined;
  /** The regions of the balls drawn, by their place among them. */
  private index: number[] = [];
  private asked = 0;
  private readonly off: (() => void)[];

  constructor(
    private readonly ctx: PlatformContext,
    private readonly connecting: Connecting,
  ) {
    let down: { x: number; y: number } | undefined;
    const press = (e: PointerEvent) => (down = e.button === 0 ? { x: e.clientX, y: e.clientY } : undefined);
    const lift = (e: PointerEvent) => {
      if (down === undefined || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 3) return;
      const hit = this.ballAt(e);
      if (hit !== undefined) this.choose([hit]);
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", lift, true);
    this.off = [ctx.viewer.onLayersChanged(() => void this.follow()), () => document.removeEventListener("pointerdown", press, true), () => document.removeEventListener("pointerup", lift, true)];
  }

  onChanged(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }
  private tell(): void {
    for (const l of [...this.listeners]) l();
  }

  show(network: Network | undefined): void {
    this.network = network;
    this.chosen = [];
    this.matrix = undefined;
    this.links = this.measures = undefined;
    this.error = "";
    if (network === undefined) {
      this.asked++;
      void this.place();
      this.tell();
      return;
    }
    this.useMatrix(network.matrices[0].id);
  }

  useMatrix(id: string): void {
    const next = this.network?.matrices.find((m) => m.id === id);
    if (next === undefined) return;
    // A correlation links every two regions: the strongest tenth to begin with.
    if (this.matrix === undefined || next.signed !== this.matrix.signed || this.kept.least !== undefined) this.kept = { share: next.signed ? 0.1 : 1 };
    this.matrix = next;
    void this.measure();
  }

  keep(kept: Kept): void {
    this.kept = kept;
    void this.measure();
  }

  /** The measures of the links kept now; the last asked for wins. */
  private async measure(): Promise<void> {
    const { network, matrix, kept } = this;
    const asked = ++this.asked;
    if (network === undefined || matrix === undefined) return;
    this.working = true;
    this.error = "";
    this.tell();
    try {
      const r = await this.connecting.measured(matrix.values, network.regions.length, kept);
      if (asked !== this.asked) return;
      this.links = r.links;
      this.measures = r.measures;
      this.version++;
    } catch (e) {
      if (asked !== this.asked) return;
      this.links = this.measures = undefined;
      this.error = (e as Error).message;
    }
    this.working = false;
    await this.place();
    this.tell();
  }

  /** Chooses a region, or two; the same again: none. */
  choose(regions: number[]): void {
    this.chosen = regions.length === this.chosen.length && regions.every((r, i) => r === this.chosen[i]) ? [] : regions;
    void this.place();
    this.tell();
  }

  setLook(look: Partial<Look>): void {
    this.look = { ...this.look, ...look };
    void this.place();
    this.tell();
  }

  private placing = 0;
  /** Where the balls' layer was when they were last put. */
  private where = "";
  /** After a change to the layers: the balls are put again if theirs moved, came or went. */
  private async follow(): Promise<void> {
    const place = this.network?.place;
    if (place === undefined || this.links === undefined) return;
    if ((await this.whereIs(place)) !== this.where) void this.place();
  }
  private async whereIs(place: NonNullable<Network["place"]>): Promise<string> {
    const { viewer } = this.ctx;
    if (!viewer.layers().some((l) => l.name === place.layer)) return "";
    const there = await this.connecting.middles(place).catch(() => undefined);
    return there === undefined ? "" : JSON.stringify([place.layer, Array.from(there.placed.voxelToGlobal), viewer.getState().dimensions]);
  }

  /** Puts the balls where the region layer is now. */
  private async place(): Promise<void> {
    const mine = ++this.placing;
    const { network, links, measures, look, ctx } = this;
    const before = this.told;
    if (network?.place !== undefined) this.where = await this.whereIs(network.place);
    if (mine !== this.placing) return;
    this.told = "";
    let made: ReturnType<typeof shapesOf>;
    if (network !== undefined && links !== undefined && measures !== undefined && look.show) {
      const { place } = network;
      if (place === undefined) this.told = "Choose the layer its regions are in to see it in the 3-D view.";
      else {
        const there = ctx.viewer.layers().some((l) => l.name === place.layer) ? await this.connecting.middles(place).catch(() => undefined) : undefined;
        if (mine !== this.placing) return;
        if (there === undefined) this.told = `${place.layer} is no longer in the scene: it says where the regions are.`;
        else {
          const { placed, at } = there;
          const dims = Object.entries(ctx.viewer.getState().dimensions as Record<string, [number, string]>);
          const mm = placed.dims.map((d) => dims[d][1][0] * (dims[d][1][1] === "m" ? 1000 : 1));
          made = shapesOf(network, links, measures.regions, at, placed.dims.map((d) => dims[d][0]), mm, look, this.chosen, (label) => ctx.viewer.segmentColour(place.layer, label) ?? GREY);
          if (made !== undefined && made.left > 0) this.told = `The strongest ${MOST_STICKS.toLocaleString("en-GB")} links are drawn; ${made.left.toLocaleString("en-GB")} are not.`;
        }
      }
    }
    this.drawer.shapes = made?.shapes;
    this.index = made?.index ?? [];
    if (this.drawing !== undefined && this.drawing.layer !== made?.shapes.layer) {
      this.drawing.dispose();
      this.drawing = undefined;
    }
    if (made !== undefined && this.drawing === undefined) this.drawing = { layer: made.shapes.layer, ...bound(ctx.viewer.draw3d(made.shapes.layer, this.drawer)) };
    this.drawing?.redraw();
    if (this.told !== before) this.tell();
  }

  /** The region whose ball is under the pointer in a 3-D view: the nearest of them to the eye. */
  private ballAt(e: PointerEvent): number | undefined {
    const { shapes } = this.drawer;
    const panel = shapes && this.ctx.viewer.panels().find((p) => p.kind === "3d" && e.target instanceof Node && p.element.contains(e.target));
    if (shapes === undefined || panel === undefined) return undefined;
    const box = panel.element.getBoundingClientRect();
    const [x, y] = [e.clientX - box.left, e.clientY - box.top];
    const state = this.ctx.viewer.getState();
    const dims = Object.entries(state.dimensions as Record<string, [number, string]>);
    const base = (state.position as number[] | undefined) ?? dims.map(() => 0);
    const project = panel.projection?.() ?? ((g: ArrayLike<number>) => panel.project(g));
    const where = shapes.names.map((name) => dims.findIndex(([d]) => d === name));
    const per = where.map((d) => (dims[d][1][1] === "m" ? 1e-3 : 1) / dims[d][1][0]);
    const point = (at: number[]) => {
      const g = [...base];
      where.forEach((d, k) => (g[d] = at[k]));
      return project(g);
    };
    let found: { region: number; depth: number } | undefined;
    shapes.balls.forEach((b, i) => {
      const c = point(b.at);
      if (c === undefined || (found !== undefined && c.depth >= found.depth)) return;
      // Its radius on the screen: along whichever axis lies most across the view, from the three together.
      const across = [0, 1, 2].map((k) => {
        const p = point(b.at.map((v, j) => (j === k ? v + b.radius * per[k] : v)));
        return p === undefined ? 0 : (p.x - c.x) ** 2 + (p.y - c.y) ** 2;
      });
      const radius = Math.sqrt((across[0] + across[1] + across[2]) / 2);
      if (Math.hypot(c.x - x, c.y - y) <= Math.max(3, radius)) found = { region: this.index[i], depth: c.depth };
    });
    return found?.region;
  }

  dispose(): void {
    this.asked++;
    this.placing++;
    for (const off of this.off) off();
    this.drawing?.dispose();
    this.drawer.dispose();
    this.listeners.clear();
  }
}

const bound = (d: { redraw(): void; dispose(): void }) => ({ redraw: () => d.redraw(), dispose: () => d.dispose() });
export const columnTitle = (id: RegionColumn): string => COLUMNS.find((c) => c.id === id)!.title;
