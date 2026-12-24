/**
 * A layer drawn in Luxar's style over Neuroglancer's 2-D views: a canvas
 * over the views (the platform's overlay), drawn after each frame of
 * theirs, with each 2-D panel's own camera.
 *
 * A 2-D view shows the lines near its section, as Luxar slices the
 * dimensions it does not show: lines within half the slab's thickness of
 * the section, fading with their distance from it.  A panel's camera is
 * measured through `panels()`' `project` (its map from global positions to
 * pixels and depth is affine), so no more than the SDK gives is needed.
 *
 * Light adds up in a float target over the whole canvas, is tone mapped
 * onto the canvas, and the canvas is blended over the views as light added
 * (CSS `plus-lighter`) for glow, or laid over them for the others.
 *
 * Every layer draws with the 2-D views' one shared WebGL context
 * (./shared2d.ts), and its drawing is copied onto its own canvas, a plain
 * 2-D one: a layer costs no context of its own, and its chunk copies share
 * the context's budget with the other layers'.
 */
import type { ViewPanelInfo } from "@ngplatform/sdk";
import { SAMPLES } from "./chunk_build.js";
import { GpuChunks, selectChunks, type Selection } from "./chunks.js";
import { samplesFor } from "./objects.js";
import type { LayerView } from "./layer_view.js";
import type { GpuChunk } from "./render_gl.js";
import { type Context2d, copyTo, Shared2d } from "./shared2d.js";
import { covers, extentMm, slabOf } from "./style.js";
import { apply, boxInFrustum, coverage, invertAffine, measurePanel, modelToPanel, multiply, pixelsPerUnit, screenArea, shownShare } from "./view_math.js";

const GPU_BYTES = 512 * 1024 * 1024;
const GPU_SET_BYTES = 384 * 1024 * 1024;

export class View2d {
  private readonly overlay: { element: HTMLElement; dispose(): void };
  /** The layer's own canvas over the views (2-D: the shared context's drawing is copied onto it). */
  private readonly canvas: HTMLCanvasElement;
  private readonly shared = Shared2d.acquire();
  /** The shared context's epoch the copies below were made in. */
  private epoch = -1;
  private chunks: GpuChunks | undefined;
  private sets: GpuChunks | undefined;
  private queued = false;
  private visible = true;
  /** Its canvas shows a drawing (for a screenshot). */
  private shows = false;
  private readonly offRendered: () => void;
  private readonly offScreenshot: () => void;
  private readonly offRestored: () => void;
  problem: string | undefined;
  selections: Selection[] = [];
  /** What was last drawn, to skip drawing it again. */
  private signature = "";
  private drawnStyle: unknown;
  /** Chunks were left for the next frame. */
  private more = false;
  private wasFull = false;

  constructor(private readonly view: LayerView) {
    this.overlay = view.ctx.ui.overlay();
    this.canvas = document.createElement("canvas");
    this.canvas.className = "luxar-canvas";
    this.overlay.element.append(this.canvas);
    this.offRendered = view.ctx.viewer.onRendered(() => this.schedule());
    this.offScreenshot = view.ctx.ui.screenshotOverlay((context, canvas) => this.paint(context, canvas));
    // The shared context restored after a loss: drawn again (what the canvas showed stays meanwhile).
    this.offRestored = this.shared.onRestored(() => {
      this.signature = "";
      this.schedule();
    });
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.canvas.style.display = visible ? "" : "none";
    this.schedule();
  }

  schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      // Nothing after dispose (a frame queued before it).
      if (this.disposed) return;
      try {
        this.render();
      } catch (e) {
        this.problem = `2-D views: ${(e as Error).message}`;
      }
    });
  }

  /** The shared context, with this layer's copies in it; undefined while it is lost (waiting quietly) or missing. */
  private context(): Context2d | undefined {
    const c = this.shared.context();
    if (this.epoch !== this.shared.epoch) {
      // Lost since the copies were made: they went with it.
      this.chunks?.forget();
      this.sets?.forget();
      this.chunks = this.sets = undefined;
      this.epoch = this.shared.epoch;
    }
    if (c === undefined) {
      this.problem = this.shared.lost ? undefined : this.shared.problem;
      return undefined;
    }
    this.chunks ??= new GpuChunks(c.renderer, this.view.client, GPU_BYTES, this.shared.pool);
    return c;
  }

  /** Copies refused for want of GPU memory in the 2-D views. */
  get full(): boolean {
    return (this.chunks?.refused ?? false) || (this.sets?.refused ?? false);
  }

  /** Clears its canvas (nothing to draw, or the context is lost). */
  private clear(): void {
    if (!this.shows) return;
    this.canvas.getContext("2d")?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.shows = false;
    this.signature = "";
  }

  /** A 2-D panel's matrices: store coordinates to its clip space, and to mm from its section. */
  private panelMatrices(panel: ViewPanelInfo, globals: { names: string[]; scales: number[]; units: string[]; position: number[] }, width: number, height: number, halfSlab: number) {
    const transform = this.view.transform();
    if (transform === undefined) return undefined;
    const rows = measurePanel((p) => panel.project(p), globals.position);
    if (rows === undefined) return undefined;
    // Millimetres from the section per unit of the view's depth.
    let gradient = 0;
    globals.names.forEach((_, g) => {
      const metres = globals.units[g] === "m" ? globals.scales[g] * 1000 : globals.scales[g];
      gradient += (rows[2][g] / metres) ** 2;
    });
    const mmPerDepth = gradient > 0 ? 1 / Math.sqrt(gradient) : 0;
    const toPanel = modelToPanel(transform, globals.names, rows);
    // Pixels to clip space, and mm from the section to clip depth (the slab spans it).
    const toClip = new Float64Array(16);
    toClip[0] = 2 / width;
    toClip[12] = -1;
    toClip[5] = -2 / height;
    toClip[13] = 1;
    toClip[10] = mmPerDepth > 0 ? (0.999 * mmPerDepth) / halfSlab : 0;
    toClip[15] = 1;
    const modelToClip = multiply(toClip, toPanel);
    const plane: [number, number, number, number] = [toPanel[2] * mmPerDepth, toPanel[6] * mmPerDepth, toPanel[10] * mmPerDepth, toPanel[14] * mmPerDepth];
    const toModel = invertAffine(toPanel);
    const centre = toModel ? apply(toModel, [width / 2, height / 2, 0]) : [0, 0, 0];
    return { modelToClip, plane, centre, slab: mmPerDepth > 0 ? halfSlab : 0 };
  }

  private render(): void {
    const { view } = this;
    const info = view.client.info;
    const panels = this.visible ? view.ctx.viewer.panels().filter((p) => p.kind === "2d") : [];
    const c = panels.length > 0 && info !== undefined ? this.context() : undefined;
    if (c === undefined) {
      this.clear();
      return;
    }
    const base = this.overlay.element.getBoundingClientRect();
    const dpr = globalThis.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(base.width * dpr));
    const height = Math.max(1, Math.round(base.height * dpr));
    const style = view.style;
    this.canvas.style.mixBlendMode = style.blending === "glow" || style.blending === "glow-through" ? "plus-lighter" : "normal";
    this.canvas.style.opacity = String(view.strength.sections);
    const state = view.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]>; position?: number[] };
    const dims = state.dimensions ?? {};
    const names = Object.keys(dims);
    const globals = { names, scales: names.map((n) => dims[n][0]), units: names.map((n) => dims[n][1]), position: names.map((_, i) => state.position?.[i] ?? 0) };
    // The slab in mm, as set or following the store's size (EM in nanometres, a brain in millimetres).
    const halfSlab = info === undefined ? 0 : slabOf(style, extentMm(info)) / 2;
    const layouts = panels.flatMap((panel) => {
      const rect = panel.element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return [];
      const m = this.panelMatrices(panel, globals, rect.width, rect.height, halfSlab);
      return m === undefined ? [] : [{ rect, m }];
    });
    // Neuroglancer draws a frame for many reasons (an image's chunks
    // arriving, say): draw again only when this drawing would change.
    const signature = JSON.stringify([
      width,
      height,
      view.client.arrivals,
      view.client.generation,
      view.client.objects.arrivals,
      view.client.objects.generation,
      view.drawing().version,
      view.held,
      view.budget("2d"),
      info === undefined,
      layouts.map(({ rect, m }) => [rect.left, rect.top, rect.width, rect.height, Array.from(m.modelToClip, (v) => +v.toPrecision(9))]),
    ]);
    if (signature === this.signature && style === this.drawnStyle && !this.more) return;
    this.signature = signature;
    this.drawnStyle = style;
    // This drawing says its own problem, if any: one that has passed does not stay.
    this.problem = undefined;
    // Drawn in the shared context at the canvas's size, then copied onto the layer's canvas.
    if (c.canvas.width !== width || c.canvas.height !== height) {
      c.canvas.width = width;
      c.canvas.height = height;
    }
    try {
      this.draw(c, width, height, base, dpr, layouts);
    } finally {
      copyTo(this.canvas, c.canvas);
      this.shows = true;
    }
  }

  /** The layer's drawing in the shared context (its default framebuffer, cleared first). */
  private draw(c: Context2d, width: number, height: number, base: DOMRect, dpr: number, layouts: { rect: DOMRect; m: NonNullable<ReturnType<View2d["panelMatrices"]>> }[]): void {
    const { view } = this;
    const { gl } = c;
    const info = view.client.info;
    const style = view.style;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (info === undefined || layouts.length === 0) return;
    const solid = style.blending === "solid";
    const { renderer, target, bloom: bloomPass } = c;
    const chunks = this.chunks!;
    if (!solid && !target.bind(width, height, null)) {
      this.problem = "This GPU cannot add light up in a float target here.";
      return;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    if (solid) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    } else {
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
    }
    const selections: Selection[] = [];
    let more = false;
    const want: string[][] = [];
    const budget = view.budget("2d");
    const drawnAll: GpuChunk[] = [];
    const drawing = view.drawing();
    // The chosen objects read whole: the same sets in every panel, each drawing the pieces in its slab.
    let sets: GpuChunk[] = [];
    // The fewest samples of the chosen objects a panel draws, for the panel.
    let fewest = SAMPLES;
    if (drawing.sets !== undefined) {
      this.sets ??= new GpuChunks(renderer, view.client.objects, GPU_SET_BYTES, this.shared.pool);
      const taken = this.sets.take(view.client.objects.drawn(), drawing.sets);
      sets = taken.chunks;
      more ||= taken.more;
    }
    layouts.forEach(({ rect, m }) => {
      let drawn: GpuChunk[] = [];
      let share = 1;
      if (drawing.chunks !== undefined) {
        const selection = selectChunks(info, (lo, hi) => boxInFrustum(m.modelToClip, lo, hi), m.centre, budget, (k) => chunks.arrived(k));
        selections.push(selection);
        want.push(selection.want);
        const taken = chunks.take(selection.draw, drawing.chunks);
        more ||= taken.more;
        drawn = taken.chunks;
        drawnAll.push(...drawn);
        // Of the chunks' lines, about the slab's share of their depth show.
        const shape = info.levels[selection.level].chunkShape;
        share = m.slab > 0 ? Math.min(1, (2 * m.slab) / ((shape[0] + shape[1] + shape[2]) / 3)) : 1;
      }
      // Held: reading, while the view of the layer's previous store draws.
      if (view.held || (drawn.length === 0 && sets.length === 0)) return;
      const x = Math.round((rect.left - base.left) * dpr);
      const y = Math.round((base.bottom - rect.bottom) * dpr);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      gl.viewport(x, y, w, h);
      gl.scissor(x, y, w, h);
      const ppu = pixelsPerUnit(m.modelToClip, m.centre, [w, h]);
      const area = screenArea(m.modelToClip, info.bounds.lower, info.bounds.upper, [w, h]);
      const inSlab = (lo: number[], hi: number[]) => boxInFrustum(m.modelToClip, lo, hi);
      // More of the chosen objects' lines near the section than the Detail: a sample of them,
      // whole.  The pieces in the slab are thicker than it (half a level-0 chunk): about the
      // slab's share of their lines show.
      const piece = Math.min(...info.levels[0].chunkShape) / (2 * (info.levels[0].group ?? 1));
      const slabShare = m.slab > 0 ? Math.min(1, (2 * m.slab) / piece) : 1;
      const samples = sets.length > 0 ? samplesFor(sets, inSlab, (style.detail * 1e6) / slabShare) : SAMPLES;
      fewest = Math.min(fewest, samples);
      // Of a set's lines, about the slab's share of the set's depth show.
      const setCover = sets.reduce((sum, s) => {
        const extent = (s.upper[0] - s.lower[0] + s.upper[1] - s.lower[1] + s.upper[2] - s.lower[2]) / 3;
        const setShare = m.slab > 0 && extent > 0 ? Math.min(1, (2 * m.slab) / extent) : 1;
        return sum + coverage([s], ppu, 2 * view.halfWidth, area, (setShare * samples) / SAMPLES);
      }, 0);
      const chunkCover = coverage(drawn, ppu, 2 * view.halfWidth, area, share);
      const pass = solid ? "solid" : "accumulate";
      const matrix = Float32Array.from(m.modelToClip);
      for (const [list, cover, cull] of [
        [drawn, chunkCover + setCover, undefined],
        [sets, setCover, inSlab],
      ] as const) {
        if (list.length === 0) continue;
        const uniforms = view.uniforms(matrix, [w, h], cover);
        uniforms.plane = m.plane;
        uniforms.slab = m.slab;
        renderer.draw(list as GpuChunk[], pass, { color: 0 }, uniforms, cull, samples);
      }
    });
    view.reportSamples("2d", fewest);
    gl.disable(gl.SCISSOR_TEST);
    // One list for the reader, the panels' in turn.
    const merged: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; want.some((l) => i < l.length); ++i) {
      for (const l of want) {
        const k = l[i];
        if (k !== undefined && !seen.has(k)) {
          seen.add(k);
          merged.push(k);
        }
      }
    }
    view.client.want("2d", merged);
    if (drawnAll.length > 0) view.reportShare("2d", shownShare(drawnAll));
    this.selections = selections;
    if (selections.length > 0) {
      const finest = selections.reduce((a, b) => (a.level <= b.level ? a : b));
      view.reportLevel("2d", { ...finest, complete: selections.every((s) => s.complete) });
    }
    if (!solid) {
      const emission = style.blending === "emission";
      const cover = covers(style.blending);
      // Bloom over the whole canvas (a panel's glow may reach a little into the next).
      const bloom = style.bloom > 0 ? bloomPass.run(target.texture!, width, height, emission || cover) : undefined;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.enable(gl.BLEND);
      if (emission || cover) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFunc(gl.ONE, gl.ONE);
      renderer.composite(target.texture!, { color: 0 }, { toneMap: view.toneIndex, emission, cover, origin: [0, 0], bloom: bloom && { textures: bloom, amount: style.bloom } });
      gl.disable(gl.BLEND);
    }
    this.more = more;
    if (more) this.schedule();
    // Copies refused, or room again: the panel says so.
    if (this.full !== this.wasFull) {
      this.wasFull = this.full;
      view.onStatus?.();
    }
  }

  /** Paints the canvas into a screenshot of Neuroglancer's canvas, blended as it is on screen. */
  paint(context: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    if (!this.visible || !this.shows) return;
    const canvasRect = canvas.getBoundingClientRect();
    const scale = canvas.width / Math.max(1, canvasRect.width);
    const base = this.overlay.element.getBoundingClientRect();
    context.save();
    context.globalCompositeOperation = this.canvas.style.mixBlendMode === "plus-lighter" ? "lighter" : "source-over";
    context.globalAlpha = this.view.strength.sections;
    context.drawImage(this.canvas, (base.left - canvasRect.left) * scale, (base.top - canvasRect.top) * scale, base.width * scale, base.height * scale);
    context.restore();
  }

  private disposed = false;

  dispose(): void {
    this.disposed = true;
    this.offScreenshot();
    this.offRendered();
    this.offRestored();
    // Copies made in a context since lost went with it.
    if (this.epoch === this.shared.epoch && !this.shared.lost) {
      this.chunks?.dispose();
      this.sets?.dispose();
    } else {
      this.chunks?.forget();
      this.sets?.forget();
    }
    this.chunks = this.sets = undefined;
    this.overlay.dispose();
    // The last layer gives the context back.
    this.shared.release();
  }
}
