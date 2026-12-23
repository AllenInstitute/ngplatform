/**
 * An image layer drawn as Gaussian splats in the 3-D view (and, through
 * ./splat_view2d.ts, the 2-D views), made from its voxels as they are read
 * (./splats.ts, ./splat_worker.ts): no file is written, and each level of
 * the image's pyramid (a file read in place included) gives its own splats.
 *
 * Levels of detail as for lines (./chunks.ts): the view reads the finest
 * level whose blocks in view hold about the Detail budget of splats, nearest
 * the view's centre first, the coarsest level's blocks first so something
 * shows at once, and coarser blocks standing in until finer ones arrive.
 * Blocks are chosen in level 0's voxels; splats are drawn in RAS
 * millimetres, placed in the view as the volume view places images.
 *
 * Light (and, for emission and absorption, optical depth) is added up in a
 * float target sharing Neuroglancer's depth buffer (so a solid or mesh in
 * front hides splats behind it) and tone mapped onto the view, as the
 * lines' is.
 */
import type { Disposer, Frame3d, PlatformContext } from "@ngplatform/sdk";
import { displayOfRas } from "../volume-view/solid.js";
import { selectChunks, type Selection } from "./chunks.js";
import type { StoreInfo } from "./luxar_worker.js";
import { Bloom } from "./bloom.js";
import { LightTarget, Renderer } from "./render_gl.js";
import { blendFuncOf } from "./view3d.js";
import { type GpuSplats, SplatRenderer } from "./splat_gl.js";
import { SplatView2d } from "./splat_view2d.js";
import { BLOCK, CELL, type SplatImageInfo } from "./splat_worker.js";
import { colourTable, type LayerStyle, rgbOf, TONE_INDEX } from "./style.js";
import { apply, boxInFrustum, columnMajor, identity, invertAffine, type Mat4, multiply, placementMm } from "./view_math.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";

/** GPU memory for one image's splats. */
const GPU_BYTES = 512 * 1024 * 1024;
/** A block whose read failed is asked for again after this long (ms). */
const RETRY_MS = 15_000;
/** Optical depth of a full-intensity splat of level 0 at Absorption 1 (a coarser level's, by its voxel size). */
const SPLAT_DEPTH = 0.5;
/** In glow, light per splat as a share of that. */
const GLOW = 0.3;
/** Of a level's cells, about this share is taken to hold tissue, for the budget. */
const FILL = 0.3;

export class SplatView {
  private readonly worker: Worker;
  info: SplatImageInfo | undefined;
  private error: string | undefined;
  private readonly blocks = new Map<string, { gpu?: GpuSplats; data?: { centres: Float32Array; covariances: Float32Array; weights: Float32Array }; used: number }>();
  private readonly empty = new Set<string>();
  /** Blocks whose read failed, with when they may be asked for again. */
  private readonly failed = new Map<string, number>();
  private wanted: string[] = [];
  /** Blocks each kind of view wants read, merged for the worker. */
  private readonly wants = new Map<"3d" | "2d", string[]>();
  private readonly view2d: SplatView2d;
  private renderer: SplatRenderer | undefined;
  private composite: Renderer | undefined;
  private target: LightTarget | undefined;
  private bloom: Bloom | undefined;
  private gl: WebGL2RenderingContext | undefined;
  private gpuBytes = 0;
  private frame = 0;
  private selection: Selection | undefined;
  private problem: string | undefined;
  /** The worker failed: no more blocks will come. */
  private stopped = false;
  private readonly handle: { redraw(): void; dispose(): void };
  private readonly offs: Disposer[] = [];
  onStatus: (() => void) | undefined;

  constructor(
    readonly ctx: PlatformContext,
    readonly name: string,
    readonly storeUrl: string,
    public style: LayerStyle,
  ) {
    this.worker = withSharedChunks(new Worker(new URL("./splat_worker.ts", import.meta.url), { type: "module", name: "luxar splats" }));
    this.worker.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "opened") this.info = msg.info;
      else if (msg.type === "splats") {
        this.blocks.set(msg.key, { data: msg, used: this.frame });
        // Reads work again: an earlier block's failure is no longer news.
        if (this.failed.size === 0) this.error = undefined;
      }
      else if (msg.type === "empty") this.empty.add(msg.key);
      else if (msg.type === "error") {
        this.error = msg.message;
        // A block that failed counts as read for now (the view can finish: screenshots wait for it), and is asked for again later.
        if (msg.key !== undefined) this.failed.set(msg.key, performance.now() + RETRY_MS);
      }
      this.handle.redraw();
      this.view2d.schedule();
      this.onStatus?.();
    };
    // A worker that fails to start or dies answers nothing: say so (the view counts as drawn, so screenshots do not wait).
    this.worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      this.error = `the splat reader stopped: ${event.message || "it could not start"}`;
      this.stopped = true;
      this.handle?.redraw();
      this.onStatus?.();
    };
    this.worker.postMessage({ type: "open", store: storeUrl });
    this.handle = ctx.viewer.draw3d(name, {
      draw: (frame) => this.draw(frame),
      isReady: () => this.stopped || this.failedIn !== undefined || this.selection === undefined || this.selection.complete,
      afterSections: true,
      dispose: () => this.release(),
    });
    this.view2d = new SplatView2d(this);
  }

  private placementCache: { at: number; value: Mat4 } | undefined;

  /**
   * Splats (in the image's own RAS mm) to where the layer shows it, in mm
   * (column-major): the layer's transform against the source's own, so a
   * source given a transform of its own (a volume of interest placed in an
   * overview) is drawn where Neuroglancer draws it.  Read once per frame.
   */
  placement(): Mat4 {
    const now = performance.now();
    if (this.placementCache === undefined || now - this.placementCache.at > 8) {
      this.placementCache = { at: now, value: placementMm(this.ctx.viewer.layerTransform?.(this.name)) ?? identity() };
    }
    return this.placementCache.value;
  }

  setStyle(style: LayerStyle): void {
    this.style = style;
    this.handle.redraw();
    this.view2d.schedule();
  }

  setVisible(visible: boolean): void {
    this.view2d.setVisible(visible);
  }

  /** Whether a block has been read (splats or none). */
  arrived(key: string): boolean {
    if (this.blocks.has(key) || this.empty.has(key)) return true;
    const retry = this.failed.get(key);
    if (retry === undefined) return false;
    if (performance.now() < retry) return true;
    this.failed.delete(key);
    return false;
  }

  /** A block's splats as read, while kept. */
  blockData(key: string): { centres: Float32Array; covariances: Float32Array; weights: Float32Array } | undefined {
    const b = this.blocks.get(key);
    if (b !== undefined) b.used = this.frame;
    return b?.data;
  }

  /** The blocks a kind of view wants read (those not read yet), merged for the worker, the 3-D view's first. */
  want(kind: "3d" | "2d", keys: string[]): void {
    this.wants.set(kind, keys.filter((k) => !this.arrived(k)));
    const merged = [...new Set([...(this.wants.get("3d") ?? []), ...(this.wants.get("2d") ?? [])])];
    if (merged.join() === this.wanted.join()) return;
    this.wanted = merged;
    this.worker.postMessage({ type: "want", keys: merged });
  }

  /** The image's levels as the lines' chunk choice takes them: blocks in level 0's voxels, splats as vertices. */
  storeInfo(info: SplatImageInfo): StoreInfo {
    const base = info.levels[0];
    const edge = (m: number[], k: number) => Math.hypot(m[k], m[4 + k], m[8 + k]);
    return {
      bounds: { lower: [0, 0, 0], upper: base.size.slice() },
      levels: info.levels.map((l, index) => ({
        index,
        chunkShape: [0, 1, 2].map((k) => BLOCK * (edge(l.voxelToRas, k) / edge(base.voxelToRas, k))),
        vertexCount: Math.round(l.size.reduce((n, s) => n * Math.ceil(s / CELL), 1) * FILL),
      })),
    } as unknown as StoreInfo;
  }

  private release(): void {
    for (const b of this.blocks.values()) if (b.gpu) this.renderer?.release(b.gpu);
    for (const b of this.blocks.values()) b.gpu = undefined;
    this.gpuBytes = 0;
    this.target?.release();
    this.bloom?.release();
    this.renderer?.dispose();
    this.composite?.dispose();
    this.renderer = this.composite = this.target = this.bloom = undefined;
    this.gl = undefined;
  }

  /** Draws, unless drawing has failed in this GL context (a shader this GPU cannot compile, say): then the panel says why, and it is not tried every frame. */
  private draw(frame: Frame3d): void {
    if (this.failedIn === frame.gl) return;
    this.failedIn = undefined;
    try {
      this.drawNow(frame);
    } catch (e) {
      this.failedIn = frame.gl;
      this.problem = `The 3-D view could not draw splats: ${(e as Error).message}`;
      // Built again, whole, in the next context.
      this.release();
    }
  }

  private failedIn: WebGL2RenderingContext | undefined;

  private drawNow(frame: Frame3d): void {
    const { gl } = frame;
    const info = this.info;
    if (info === undefined) return;
    if (this.gl !== gl) {
      this.release();
      this.gl = gl;
      this.renderer = new SplatRenderer(gl);
      this.composite = new Renderer(gl);
      this.target = new LightTarget(gl, this.composite.floatTargets);
      this.bloom = new Bloom(this.composite, this.composite.floatTargets);
    }
    const toDisplay = displayOfRas(frame.dimensions);
    if (toDisplay === undefined) {
      this.problem = `The 3-D view shows ${frame.dimensions.names.join(", ")}; splats need x, y and z.`;
      return;
    }
    this.problem = undefined;
    ++this.frame;
    // The image's RAS mm, placed as the layer's transform places it, to the view's display coordinates.
    const placed = multiply(columnMajor(toDisplay), this.placement());
    const rasToClip = multiply(frame.viewProjection, placed);
    const voxelToClip = multiply(rasToClip, columnMajor(info.levels[0].voxelToRas));
    const toVoxel = invertAffine(multiply(placed, columnMajor(info.levels[0].voxelToRas)));
    const centre = toVoxel ? apply(toVoxel, frame.position).slice(0, 3) : info.levels[0].size.map((s) => s / 2);
    const store = this.storeInfo(info);
    const selection = selectChunks(store, (lo, hi) => boxInFrustum(voxelToClip, lo, hi), centre, this.style.detail * 1e6, (key) => this.arrived(key));
    this.selection = selection;
    this.want("3d", selection.want);
    // By level: a coarser level's splats are larger and fewer along a ray,
    // so each is scaled by its voxels' size against level 0's (coarse blocks
    // standing in for fine ones look about as they will).
    const drawn = new Map<number, GpuSplats[]>();
    for (const key of selection.draw) {
      const b = this.blocks.get(key);
      if (b === undefined) continue;
      b.used = this.frame;
      if (b.gpu === undefined && b.data !== undefined) {
        b.gpu = this.renderer!.upload(b.data.centres, b.data.covariances, b.data.weights);
        this.gpuBytes += b.gpu.bytes;
      }
      if (b.gpu) {
        const level = Number(key.split("|")[0]);
        drawn.set(level, [...(drawn.get(level) ?? []), b.gpu]);
      }
    }
    this.evict();
    this.onStatus?.();
    if (drawn.size === 0) return;

    const saved = {
      framebuffer: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      viewport: gl.getParameter(gl.VIEWPORT) as Int32Array,
      drawBuffers: [0, 1, 2, 3].map((i) => gl.getParameter(gl.DRAW_BUFFER0 + i) as number),
      blend: gl.isEnabled(gl.BLEND),
      blendFunc: blendFuncOf(gl),
      depthTest: gl.isEnabled(gl.DEPTH_TEST),
      depthMask: gl.getParameter(gl.DEPTH_WRITEMASK) as boolean,
      depthFunc: gl.getParameter(gl.DEPTH_FUNC) as number,
      stencil: gl.isEnabled(gl.STENCIL_TEST),
      scissor: gl.isEnabled(gl.SCISSOR_TEST),
    };
    while (saved.drawBuffers.length > 1 && saved.drawBuffers[saved.drawBuffers.length - 1] === gl.NONE) saved.drawBuffers.pop();
    const [x, y, width, height] = saved.viewport;
    try {
      const depth = (gl.getFramebufferAttachmentParameter(gl.DRAW_FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) ?? null) as WebGLRenderbuffer | null;
      if (!this.target!.bind(width, height, depth)) {
        this.problem = "This GPU cannot add light up in a float target here.";
        return;
      }
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.depthMask(false);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      const style = this.style;
      const emission = style.blending === "emission";
      for (const [level, splats] of drawn) {
        this.renderer!.draw(splats, {
          modelToClip: Float32Array.from(rasToClip),
          viewport: [width, height],
          // Emission and absorption: a splat's light is its colour times its optical depth, so where they
          // pile up the composite's (1 - e^-τ) shows the colour, not a blow-out; glow adds light alone.
          gain: 2 ** style.exposure * SPLAT_DEPTH * (info.levels[level].voxelSize / info.levels[0].voxelSize) * (emission ? Math.max(style.absorption, 0.05) : GLOW),
          absorption: emission ? style.absorption * SPLAT_DEPTH * (info.levels[level].voxelSize / info.levels[0].voxelSize) : 0,
          lut: colourTable(style.colormap),
          colour: style.colourBy === "solid" ? rgbOf(style.colour) : undefined,
        });
      }
      // Bloom: the bright light blurred, added by the composite.
      const bloom = style.bloom > 0 ? this.bloom!.run(this.target!.texture!, width, height, emission) : undefined;
      // Tone mapped onto the view's colour only.
      gl.enable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, saved.framebuffer);
      gl.viewport(x, y, width, height);
      gl.drawBuffers(saved.drawBuffers.map((b, i) => (i === frame.outputs.color ? b : gl.NONE)));
      gl.disable(gl.DEPTH_TEST);
      if (emission) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      this.composite!.composite(this.target!.texture!, frame.outputs, { toneMap: TONE_INDEX[style.toneMap], emission, origin: [x, y], bloom: bloom && { textures: bloom, amount: style.bloom } });
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, saved.framebuffer);
      gl.drawBuffers(saved.drawBuffers);
      gl.viewport(x, y, width, height);
      if (saved.blend) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      if (saved.depthTest) gl.enable(gl.DEPTH_TEST);
      else gl.disable(gl.DEPTH_TEST);
      gl.depthMask(saved.depthMask);
      gl.depthFunc(saved.depthFunc);
      if (saved.stencil) gl.enable(gl.STENCIL_TEST);
      if (saved.scissor) gl.enable(gl.SCISSOR_TEST);
      gl.blendFuncSeparate(...saved.blendFunc);
    }
  }

  /** Least recently drawn blocks off the GPU (and their data dropped) past the budget. */
  private evict(): void {
    if (this.gpuBytes <= GPU_BYTES) return;
    const old = [...this.blocks.entries()].filter(([, b]) => b.gpu !== undefined).sort((a, b) => a[1].used - b[1].used);
    for (const [key, b] of old) {
      if (this.gpuBytes <= GPU_BYTES * 0.8 || b.used >= this.frame - 1) break;
      this.renderer!.release(b.gpu!);
      this.gpuBytes -= b.gpu!.bytes;
      this.blocks.delete(key);
    }
  }

  /** For the panel's status line: what is being read, or what went wrong; neither once all it wants is drawn. */
  report(): { progress?: string; error?: string } {
    if (this.error !== undefined && this.info === undefined) return { error: `Could not open the image: ${this.error}` };
    if (this.info === undefined) return { progress: "Opening the image…" };
    const problem = this.problem || this.view2d.problem;
    if (problem) return { error: problem };
    if (this.error) return { error: `Could not read a block: ${this.error}` };
    // The 3-D view's choice, or (with no 3-D view) the first 2-D view's.
    const s = this.selection ?? this.view2d.selections[0];
    if (s !== undefined && !s.complete) return { progress: "Reading…" };
    return {};
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    this.handle.dispose();
    this.view2d.dispose();
    this.worker.terminate();
    this.blocks.clear();
  }
}

