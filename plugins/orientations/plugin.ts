/**
 * Orientation glyphs over an image: ODFs from spherical harmonics, tensors
 * as ellipsoids, peaks and vectors as lines, one per voxel of the level
 * that suits each view's zoom, drawn over the 2-D views (./overlay.ts) and
 * on their sections in the 3-D view (draw3d).  Neuroglancer shows the
 * image itself; the plugin reads its pyramid in a worker (./worker.ts),
 * only the voxels on each section and in view, and turns them into glyphs
 * there (./glyphs.ts).  Zooming in brings the next finer level's glyphs;
 * the coarser stay until they arrive.
 *
 * Glyphs come by themselves for an image whose metadata says or suggests
 * that it holds directions (./probe.ts), with a map made from the same data
 * behind them (./shader.ts); a file that does not say how it is to be read
 * is checked against its own voxels (./check.ts).  The panel is ./panel.ts.
 */
import type { Disposer, Frame3d, LayerInfo, PlatformContext, PluginModule, ViewPanelInfo } from "@ngplatform/sdk";
import { mmText } from "@ngplatform/sdk/format";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { omeZarrUrl, withStepOf } from "../volume-view/sources.js";
import type { CheckResult } from "./check.js";
import { OrientationClient } from "./client.js";
import { computeGlyphs, type GlyphOptions, type GlyphSet, voxelFrame, withFlips } from "./glyphs.js";
import { ORIENTATIONS_PANEL } from "./manifest.js";
import { CONTEXT_LOST, GlyphOverlay, scaleBarBox, type PanelDraw, type Rect } from "./overlay.js";
import { type PanelModel, renderPanel, type VoxelView } from "./panel.js";
import type { Look } from "./picture.js";
import { type Probe, probeImage } from "./probe.js";
import type { Opened, OrientationLevel } from "./reader.js";
import { GlyphRenderer } from "./render.js";
import type { ShBasis } from "./sh.js";
import { describeReading, readSaved, resolveBasis, resolveFrame, resolveKind, resolveTensorOrder, type Saved } from "./settings.js";
import { readVoxel } from "./readout.js";
import { gatherLayers, isOneOfMany } from "./split.js";
import { type Background, backgroundOf, backgroundShader } from "./shader.js";
import { TENSOR_ORDERS, type TensorOrder } from "./tensor.js";
import { type Box, chooseLevel, layerMove, type SectionPlan, contains, invert4, planesAround, planSection, type Section, sectionOf, type Vec3, applyAffine, type PlanLevel, thinned } from "./view.js";
import { RAS_SIDES } from "./words.js";

/** A glyph set drawn, and what it was read for. */
interface Shown {
  set: GlyphSet;
  level: number;
  box: Box;
  key: string;
  /** One glyph every so many voxels, drawn that much larger. */
  every: number;
}

/** One view's glyphs: what is shown, and what is being read for it. */
interface Slot {
  shown?: Shown;
  pending?: { key: string; box: Box; level: number; controller: AbortController };
  /** Why nothing is shown, when nothing is (zoom in). */
  note?: string;
  /** The last read failed: why, and what it was for (not read again for that until Retry). */
  error?: { message: string; key: string };
}

/** The reading the plugin does, in a worker (./client.ts); a test gives its own. */
export type Client = Pick<OrientationClient, "open" | "glyphs" | "values" | "strength" | "check" | "dispose">;

/** Opening an image is tried this many times, waiting twice as long each time from the first wait, before Retry is offered. */
export const OPEN_ATTEMPTS = 3;
export const OPEN_WAIT_MS = 2000;

/** A file that does not say how it is read is checked by itself when that decodes no more than this; when asked, more. */
const CHECK_ITSELF_BYTES = 64 * 1024 * 1024;
const CHECK_ASKED_BYTES = 512 * 1024 * 1024;

type Want = SectionPlan;

/** The global coordinate space, as the state has it, cached from state changes. */
interface Space {
  names: string[];
  scales: number[];
  units: string[];
  position: number[];
  projectionScale: number | undefined;
}

export class Orientations {
  private saved: Saved;
  private client: Client | undefined;
  private store: string | undefined;
  /** The store as its reader is given it: with the unit its image was given, when its file states none. */
  private address: string | undefined;
  private opened: Opened | undefined;
  /** The open image's levels, as planning a view's read needs them. */
  private levels: PlanLevel[] = [];
  private openError: string | undefined;
  /** An image that failed to open, not asked for again until then (for ever once the attempts are spent: Retry); and how often it failed. */
  private failed: { url: string; until: number; attempts: number } | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private overlay: { element: HTMLElement; dispose(): void } | undefined;
  private glyphOverlay: GlyphOverlay | undefined;
  private handle: { redraw(): void; dispose(): void } | undefined;
  private handleLayer: string | undefined;
  private renderer3d: GlyphRenderer | undefined;
  private readonly slots = new Map<HTMLElement | "3d", Slot>();
  private space: Space | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queued = false;
  private panelUpdate: (() => void) | undefined;
  /** The panel's readout of one voxel, while the panel shows. */
  private voxelUpdate: (() => void) | undefined;
  private toggle: { set(value: boolean): void; dispose(): void } | undefined;
  private readonly offs: Disposer[] = [];
  /** Image layers' metadata looked at, by URL (undefined: being read; null: no axis of values). */
  private readonly probed = new Map<string, Probe | null | undefined>();

  private readonly selection: FollowSelection;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly makeClient: () => Client = () => new OrientationClient(),
  ) {
    this.saved = readSaved(ctx.state.get());
    // (An image without directions, selected to look at it, leaves the glyphs on the one drawn.)
    this.selection = new FollowSelection(ctx, (name) => this.candidates().some((l) => l.name === name && this.probe(omeZarrUrl(l.sources[0])!)?.directions === true), () => this.update());
    this.offs.push(
      () => this.selection.dispose(),
      ctx.state.onChanged(() => {
        const next = readSaved(ctx.state.get());
        if (JSON.stringify(next) === JSON.stringify(this.saved)) return;
        const read = this.readKey();
        this.saved = next;
        this.settingsChanged();
        if (this.readKey() !== read) this.checkAgain();
      }),
      ctx.viewer.onLayersChanged(() => this.update()),
      ctx.viewer.onStateChanged(() => {
        const before = JSON.stringify(this.space?.position);
        this.readSpace();
        this.schedule();
        if (JSON.stringify(this.space?.position) !== before) this.readVoxelSoon();
      }),
      ctx.viewer.onRendered(() => this.schedule()),
      ctx.viewer.onCursorChanged(() => this.readVoxelSoon()),
      ctx.ui.screenshotOverlay((context, canvas) => this.paintScreenshot(context, canvas)),
      () => clearTimeout(this.timer),
      () => clearTimeout(this.retryTimer),
    );
    this.readSpace();
    this.update();
  }

  set(patch: Partial<Saved>): void {
    const read = this.readKey();
    this.saved = { ...this.saved, ...patch };
    this.ctx.state.set(this.saved);
    this.settingsChanged();
    if (this.readKey() === read) return;
    // The map behind the glyphs is written for how the image is read: it follows, in the same undo step.
    void this.followBackground();
    this.checkAgain();
  }

  /** What the person set about how the image is read: when it changes, its map and its check are of another reading. */
  private readKey(): string {
    const s = this.saved;
    return JSON.stringify([s.kind, s.basis, s.tensorOrder, s.frame, s.flips]);
  }

  /** Whether glyphs are drawn now, kept from the last update: frames are many. */
  private drawing = false;
  /** The layers or settings changed: the next frame looks whether the image is several layers. */
  private lookForSplit = false;

  /** Whether glyphs are drawn: as set, else where an image plausibly holds directions. */
  private isOn(): boolean {
    return this.saved.on ?? this.target() !== undefined;
  }

  /** Settings that change the glyphs: read again (and the store's coarser levels made anew, when they should be). */
  private settingsChanged(tell = true): void {
    for (const slot of this.slots.values()) {
      slot.pending?.controller.abort();
      slot.pending = undefined;
      if (slot.shown) slot.shown.key = "";
    }
    this.update();
    this.readVoxelSoon();
    if (tell) void this.retellStore().catch((e: Error) => {
      if (this.disposed) return;
      this.openError = `Could not remake the image's coarser levels: ${e.message}`;
      this.panelUpdate?.();
    });
  }

  private readSpace(): void {
    const state = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]>; position?: number[]; projectionScale?: number };
    const dims = state.dimensions ?? {};
    const names = Object.keys(dims);
    this.space = {
      names,
      scales: names.map((n) => dims[n][0]),
      units: names.map((n) => dims[n][1]),
      position: state.position ?? names.map(() => 0),
      projectionScale: state.projectionScale,
    };
    const t = this.layerName === undefined ? undefined : this.ctx.viewer.layerTransform(this.layerName);
    const move = t === undefined ? undefined : layerMove(t);
    if (JSON.stringify(move) !== JSON.stringify(this.move)) {
      this.move = move;
      // Moved: what each view shows of the store has changed.
      for (const slot of this.slots.values()) if (slot.shown) slot.shown.key = "";
    }
  }

  /** A global position for a RAS point (mm), the other dimensions where the view is. */
  private globalOf(ras: ArrayLike<number>): number[] | undefined {
    const space = this.space;
    if (space === undefined) return undefined;
    if (this.move !== undefined) ras = applyAffine(this.move, ras);
    const out = [...space.position];
    let found = 0;
    space.names.forEach((name, i) => {
      const axis = ["x", "y", "z"].indexOf(name);
      if (axis === -1) return;
      found++;
      out[i] = space.units[i] === "m" ? (ras[axis] * 1e-3) / space.scales[i] : ras[axis] / space.scales[i];
    });
    return found === 3 ? out : undefined;
  }

  /** The view's position in RAS mm. */
  private originRas(): Vec3 | undefined {
    const space = this.space;
    if (space === undefined) return undefined;
    const out: number[] = [NaN, NaN, NaN];
    space.names.forEach((name, i) => {
      const axis = ["x", "y", "z"].indexOf(name);
      if (axis === -1) return;
      out[axis] = space.units[i] === "m" ? space.position[i] * space.scales[i] * 1e3 : space.position[i] * space.scales[i];
    });
    if (!out.every(Number.isFinite)) return undefined;
    return this.move === undefined ? (out as Vec3) : applyAffine(invert4(this.move), out);
  }

  /**
   * The layer's move from where its store places it (Registration), RAS mm
   * to RAS mm; glyphs are placed from the store and drawn moved by it.
   */
  private move: number[] | undefined;

  /** Image layers it can read: OME-Zarr (a NIfTI read in place is one); of an image opened as one layer per value, the first. */
  candidates(): LayerInfo[] {
    const split = new Set<string>();
    return this.ctx.viewer.layers().filter((l) => {
      const url = l.type === "image" ? omeZarrUrl(l.sources[0]) : undefined;
      if (url === undefined) return false;
      if (!isOneOfMany(this.ctx.viewer.layerSpec(l.name))) return true;
      return !split.has(url) && split.add(url) !== undefined;
    });
  }

  /** An image's metadata, read once; undefined while it is being read, null when it has no axis of values. */
  private probe(url: string): Probe | null | undefined {
    if (!this.probed.has(url)) {
      this.probed.set(url, undefined);
      void this.lookAt(url, 1);
    }
    return this.probed.get(url);
  }

  private async lookAt(url: string, attempt: number): Promise<void> {
    let found: Probe | null;
    try {
      found = (await probeImage(url)) ?? null;
    } catch {
      // The network failed (not "no such file"): taken as a plain image, and looked at again a little later.
      found = null;
      if (attempt < OPEN_ATTEMPTS && !this.disposed) {
        const timer = setTimeout(() => {
          this.probeTimers.delete(timer);
          void this.lookAt(url, attempt + 1);
        }, OPEN_WAIT_MS * attempt);
        this.probeTimers.add(timer);
      }
    }
    if (this.disposed) return;
    this.probed.set(url, found);
    this.update();
  }
  private readonly probeTimers = new Set<ReturnType<typeof setTimeout>>();

  private chosen: string | undefined;

  /**
   * The layer drawn: the one selected since (when it holds directions), the one chosen in the panel, else the first whose
   * image plausibly holds directions; and when glyphs were switched on by
   * hand, failing that, the first with an axis of values at all.
   */
  private target(): LayerInfo | undefined {
    const candidates = this.candidates();
    const selected = candidates.find((l) => l.name === this.selection.layer());
    if (selected !== undefined) return selected;
    const named = candidates.find((l) => l.name === this.saved.layer);
    if (named !== undefined) return named;
    const kept = candidates.find((l) => l.name === this.chosen);
    if (kept !== undefined && (this.saved.on === true || this.probe(omeZarrUrl(kept.sources[0])!)?.directions)) return kept;
    const probes = candidates.map((l) => this.probe(omeZarrUrl(l.sources[0])!));
    let k = probes.findIndex((p) => p?.directions);
    if (k === -1 && this.saved.on === true && !probes.includes(undefined)) k = probes.findIndex((p) => p !== null);
    this.chosen = candidates[k]?.name;
    return candidates[k];
  }

  private updating = false;

  private update(): void {
    // Attaching to a layer changes the layers, which calls this again.
    if (this.updating) return;
    this.updating = true;
    try {
      this.updateNow();
    } finally {
      this.updating = false;
    }
  }

  private updateNow(): void {
    const target = this.target();
    const on = target !== undefined && this.isOn();
    this.drawing = on;
    this.lookForSplit = on;
    // The switch beside Sections, while there is something for it to switch.
    if (target === undefined) {
      this.toggle?.dispose();
      this.toggle = undefined;
    } else if (this.toggle === undefined) {
      this.toggle = this.ctx.ui.viewToggle({
        label: "Glyphs",
        title: "Direction glyphs over the image; the Orientations panel has their settings",
        value: on,
        onChange: (v) => this.set({ on: v }),
      });
    } else this.toggle.set(on);
    if (!on) {
      this.handle?.dispose();
      this.handle = undefined;
      this.handleLayer = undefined;
      this.clearSlots();
      this.glyphOverlay?.draw([], 1);
      this.drawn = "";
    }
    if (target === undefined) {
      this.store = undefined;
      this.opened = undefined;
      this.failed = undefined;
      this.openError = undefined;
      this.setVoxel(undefined);
      this.panelUpdate?.();
      return;
    }
    if (on && this.overlay === undefined) {
      this.overlay = this.ctx.ui.overlay();
      this.newGlyphOverlay();
    }
    const url = omeZarrUrl(target.sources[0])!;
    // One whose file states no unit is read again once it is given one, or another.
    const address = withStepOf(url, target.sources[0]);
    if ((url !== this.store || address !== this.address) && !(url === this.failed?.url && Date.now() < this.failed.until)) {
      this.store = url;
      this.address = address;
      if (this.failed?.url !== url) {
        this.failed = undefined;
        this.openError = undefined;
      }
      this.opened = undefined;
      this.checked = undefined;
      this.mapDue = undefined;
      this.clearSlots();
      this.setVoxel(undefined);
      void this.open(url);
    }
    this.layerName = target.name;
    if (on && this.handleLayer !== target.name) {
      this.handle?.dispose();
      this.handleLayer = target.name;
      this.handle = this.ctx.viewer.draw3d(target.name, {
        draw: (frame) => this.draw3d(frame),
        dispose: () => {
          this.renderer3d?.dispose();
          this.renderer3d = undefined;
        },
      });
    }
    this.schedule();
    this.panelUpdate?.();
  }

  /** The layer of the image read, its glyphs drawn or not. */
  private layerName: string | undefined;

  /** The 2-D views' glyph canvas (anew: a new canvas asks for a new context); drawn again when its context is lost or given back. */
  private newGlyphOverlay(): void {
    if (this.overlay === undefined) return;
    this.glyphOverlay?.dispose();
    this.glyphOverlay = new GlyphOverlay(this.overlay.element, () => {
      this.drawn = "";
      this.schedule();
      this.panelUpdate?.();
    });
    this.drawn = "";
    this.schedule();
    this.panelUpdate?.();
  }

  private clearSlots(): void {
    for (const slot of this.slots.values()) slot.pending?.controller.abort();
    this.slots.clear();
  }

  private async open(url: string): Promise<void> {
    this.client ??= this.makeClient();
    try {
      let opened = await this.client.open(this.address!);
      if (this.store !== url) return;
      if (opened.levels.length === 0) throw new Error("it has no levels");
      if (await this.tellStore(url, opened)) {
        // Its coarser levels are made anew: Neuroglancer's too.
        opened = await this.client.open(this.address!);
        this.ctx.viewer.reloadData(url);
        if (this.store !== url) return;
      }
      this.opened = opened;
      this.failed = undefined;
      this.openError = undefined;
      this.levels = opened.levels.map((l) => ({
        voxelSize: l.voxelSize,
        voxelToRas: l.voxelToRas,
        size: l.size,
        chunk: [0, 1, 2].map((k) => l.chunk[l.axes.indexOf("xyz"[k])]) as Vec3,
        voxelBytes: 4 * l.components,
      }));
      this.schedule();
      this.readVoxelSoon();
      void this.backgroundByItself();
      if (describeReading(this.saved, opened, opened.levels[0].components).assumed.length > 0) void this.check(CHECK_ITSELF_BYTES);
    } catch (e) {
      if (this.store === url && !this.disposed) {
        // Not kept as open (a network blip need not stick): opened afresh a few
        // times, waiting longer each time, then left until Retry.
        const attempts = (this.failed?.url === url ? this.failed.attempts : 0) + 1;
        const wait = attempts < OPEN_ATTEMPTS ? OPEN_WAIT_MS * 2 ** (attempts - 1) : Infinity;
        this.openError = `Could not read the image: ${(e as Error).message}`;
        this.store = undefined;
        this.probed.delete(url);
        this.failed = { url, until: Date.now() + wait, attempts };
        clearTimeout(this.retryTimer);
        if (Number.isFinite(wait))
          this.retryTimer = setTimeout(() => {
            if (this.disposed || this.failed?.url !== url) return;
            this.failed.until = 0;
            this.update();
          }, wait);
      }
    }
    this.panelUpdate?.();
  }

  /** Opens the image again now, its attempts counted afresh. */
  retryOpen(): void {
    clearTimeout(this.retryTimer);
    this.failed = undefined;
    this.openError = undefined;
    this.store = undefined;
    this.update();
  }

  /** Whether the image is being read again after failing, or has been given up on until Retry. */
  private openState(): "reading" | "retrying" | "failed" | undefined {
    if (this.failed !== undefined) return Number.isFinite(this.failed.until) ? "retrying" : "failed";
    if (this.store !== undefined && this.opened === undefined) return "reading";
    return undefined;
  }

  /**
   * The tensor order a NIfTI read in place has its coarser levels averaged
   * in (null: plain means), as the store last said; by store URL.
   */
  private coarsened: { url: string; tensor: string | null } | undefined;

  /**
   * For a NIfTI read in place (whose coarser levels the app makes): tells
   * its store to make them log-Euclidean means when the image is drawn as
   * tensors, and plain means when not.  True when that changed them.
   */
  private async tellStore(url: string, opened: Opened): Promise<boolean> {
    if (opened.nifti === undefined || opened.levels.length < 2 || opened.levels[0].components !== 6) return false;
    const options = this.optionsFor(opened, 2);
    const wanted = options.kind === "tensor" ? options.tensorOrder : null;
    const current = this.coarsened?.url === url ? this.coarsened.tensor : (opened.nifti.tensorOrder ?? null);
    if (wanted === current) {
      this.coarsened = { url, tensor: current };
      return false;
    }
    try {
      const answer = (await this.ctx.workspace.local.send(url, { tensor: wanted })) as { tensor: string | null; changed: boolean };
      this.coarsened = { url, tensor: answer.tensor };
      return answer.changed;
    } catch {
      // Not a file on this computer (or a store that takes no messages): its levels are as they are.
      this.coarsened = { url, tensor: current };
      return false;
    }
  }

  /** After a change of settings: the store's coarser levels made anew when they should be, and read again. */
  private async retellStore(): Promise<void> {
    const url = this.store;
    const opened = this.opened;
    if (url === undefined || opened === undefined || this.client === undefined) return;
    if (!(await this.tellStore(url, opened)) || this.store !== url) return;
    // The worker's chunks are of the old levels: opened again, they are forgotten.
    await this.client.open(this.address!);
    if (this.store !== url) return;
    this.ctx.viewer.reloadData(url);
    this.settingsChanged(false);
  }

  /** The glyph settings for the open image. */
  private options(subdivisions: number): GlyphOptions | undefined {
    return this.opened === undefined ? undefined : this.optionsFor(this.opened, subdivisions);
  }

  private optionsFor(opened: Opened, subdivisions: number): GlyphOptions {
    const level0 = opened.levels[0];
    const kind = resolveKind(this.saved, opened, level0.components);
    const basis = resolveBasis(this.saved, opened);
    const frame = resolveFrame(this.saved, opened, basis, kind);
    const tensorOrder = resolveTensorOrder(this.saved, opened);
    const toData = withFlips(frame === "voxel" ? voxelFrame(level0.voxelToRas) : [1, 0, 0, 0, 1, 0, 0, 0, 1], this.saved.flips);
    return { kind, basis, tensorOrder, toData, normalise: this.saved.normalise, tensorGlyph: this.saved.tensorGlyph, shGlyph: this.saved.shGlyph, subdivisions, minAnisotropy: this.saved.minAnisotropy };
  }

  // ------------------------------------------------------------- frames

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      // A frame queued before the plugin was switched off draws nothing.
      if (!this.disposed) this.frame();
    });
  }

  /** The 2-D views, with their sections now. */
  private sections(): { panel: ViewPanelInfo; section: Section }[] {
    const origin = this.originRas();
    if (origin === undefined) return [];
    const out: { panel: ViewPanelInfo; section: Section }[] = [];
    for (const panel of this.ctx.viewer.panels()) {
      if (panel.kind !== "2d") continue;
      const rect = panel.element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      const section = sectionOf(
        (ras) => {
          const g = this.globalOf(ras);
          return g === undefined ? undefined : panel.project(g);
        },
        origin,
        rect.width,
        rect.height,
      );
      if (section !== undefined) out.push({ panel, section });
    }
    return out;
  }

  /** What a 2-D view wants read. */
  private want2d(section: Section): Want | { note: string } {
    return planSection(this.levels, section, this.saved);
  }

  /** What the 3-D view wants read when there are no 2-D views: three planes through the position. */
  private want3d(): Want | { note: string } {
    const levels = this.opened!.levels;
    const origin = this.originRas();
    const space = this.space;
    const panel = this.ctx.viewer.panels().find((p) => p.kind === "3d");
    if (origin === undefined || space === undefined || panel === undefined) return { note: "" };
    const metres = space.scales.filter((_, i) => space.units[i] === "m");
    const height = (space.projectionScale ?? 256) * Math.min(...metres) * 1000;
    const pxPerMm = panel.element.clientHeight / Math.max(1e-9, height);
    const half = Math.max(2, Math.floor(Math.sqrt(this.saved.maxGlyphs / 3) / 2));
    let level = chooseLevel(
      levels.map((l) => l.voxelSize),
      pxPerMm,
      this.saved.spacing,
    );
    // No finer than three planes of the cap can reach across most of the view.
    while (level < levels.length - 1 && 2 * half * levels[level].voxelSize * pxPerMm < 0.6 * panel.element.clientHeight) ++level;
    const info = levels[level];
    const voxel = applyAffine(invert4(info.voxelToRas), origin);
    // With no coarser level, every second, third … voxel, as in the 2-D views.
    const every = Math.max(1, Math.ceil((this.saved.spacing * 0.98) / (info.voxelSize * pxPerMm)));
    const planes = planesAround(voxel, info.size, half * every);
    if (planes === undefined) return { note: "" };
    const slabs = planes.slabs.map((s) => thinned(s, every));
    const key = `3d|${level}|${slabs.map((s) => s.d).join(",")}|${planes.box.lo.join(",")}|${every}`;
    return { level, box: planes.box, visible: planes.box, slabs, key, subdivisions: 2, every };
  }

  private frame(force = false): void {
    const opened = this.opened;
    this.stats.frames++;
    if (this.lookForSplit && this.opened !== undefined) this.gatherByItself();
    if (this.mapDue !== undefined) this.applyDueMap();
    if (!this.drawing || opened === undefined || this.glyphOverlay === undefined) {
      if (this.drawn !== "") this.glyphOverlay?.draw([], 1);
      this.drawn = "";
      return;
    }
    this.channelise();
    const layerShown = this.ctx.viewer.layers().find((l) => l.name === this.handleLayer)?.visible !== false;
    const sections = this.sections();
    const seen = new Set<HTMLElement | "3d">();
    const draws: PanelDraw[] = [];
    const base = this.overlay!.element.getBoundingClientRect();
    for (const { panel, section } of sections) {
      seen.add(panel.element);
      let slot = this.slots.get(panel.element);
      if (slot === undefined) this.slots.set(panel.element, (slot = {}));
      const want = this.want2d(section);
      this.follow(slot, want);
      if (this.saved.show2d && layerShown && slot.shown !== undefined) {
        const rect = panel.element.getBoundingClientRect();
        const voxel = opened.levels[slot.shown.level].voxelSize * slot.shown.every;
        const view = { left: rect.left - base.left, top: rect.top - base.top, width: rect.width, height: rect.height };
        draws.push({
          ...view,
          section,
          clear: this.furniture(panel.element, view, base, draws.length === 0),
          sets: [{ set: slot.shown.set, scale: (voxel * this.saved.size) / 2, depthRange: 4 * voxel * Math.max(1, this.saved.size) }],
        });
      }
    }
    if (sections.length === 0 && this.saved.show3d) {
      seen.add("3d");
      let slot = this.slots.get("3d");
      if (slot === undefined) this.slots.set("3d", (slot = {}));
      this.follow(slot, this.want3d());
    }
    for (const [key, slot] of this.slots) {
      if (seen.has(key)) continue;
      slot.pending?.controller.abort();
      this.slots.delete(key);
    }
    // Only when something moved or arrived: Neuroglancer draws many frames
    // while chunks load, and glyphs are many triangles.
    const signature = draws
      .map((d) => [d.left, d.top, d.width, d.height, ...(d.clear ?? []).flatMap((r) => [r.left, r.top, r.width, r.height]), ...d.section.toScreen.map((v) => v.toPrecision(7)), ...d.sets.map((s) => `${this.idOf(s.set)}:${s.scale}`)].join(","))
      .join("|");
    if (!force && signature === this.drawn) return;
    this.drawn = signature;
    const started = performance.now();
    this.glyphOverlay.draw(draws, 2);
    this.stats.draws++;
    this.stats.drawMs += performance.now() - started;
  }

  /** What of a view stays readable over the glyphs: its layout buttons and axes, and the scale bar (Neuroglancer draws it in the first section only). */
  private furniture(panel: HTMLElement, view: Rect, base: DOMRect, first: boolean): Rect[] {
    const out: Rect[] = [];
    for (const e of panel.querySelectorAll?.(".neuroglancer-data-panel-layout-controls > button, .neuroglancer-display-dimensions-widget") ?? []) {
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push({ left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height });
    }
    if (first && this.ctx.viewer.statePart?.("showScaleBar") !== false) out.push(scaleBarBox(view));
    return out;
  }

  private drawn = "";
  private ids = new WeakMap<GlyphSet, number>();
  private nextId = 1;
  readonly stats = { frames: 0, draws: 0, drawMs: 0, reads: 0, readMs: 0 };

  private idOf(set: GlyphSet): number {
    let id = this.ids.get(set);
    if (id === undefined) this.ids.set(set, (id = this.nextId++));
    return id;
  }

  /** Reads what a view wants when what it shows (or is reading) does not cover it. */
  private follow(slot: Slot, want: Want | { note: string }): void {
    if ("note" in want) {
      slot.pending?.controller.abort();
      slot.pending = undefined;
      if ((want.note || undefined) !== slot.note) {
        slot.note = want.note || undefined;
        this.panelUpdate?.();
      }
      // Too many to draw: nothing rather than the wrong level.
      if (want.note) slot.shown = undefined;
      return;
    }
    if (slot.note !== undefined) {
      slot.note = undefined;
      this.panelUpdate?.();
    }
    const covered = (s: { key: string; box: Box } | undefined) => s !== undefined && s.key === want.key && contains(s.box, want.visible);
    if (covered(slot.shown) || covered(slot.pending)) return;
    // What failed is not read again until Retry (or the view wants something else).
    if (slot.error?.key === want.key) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.schedule(), 120);
    if (slot.pending !== undefined && slot.pending.key === want.key) return;
    // Wait for the view to settle a moment before reading.
    if (this.settling(slot, want)) return;
    this.read(slot, want);
  }

  private wanted = new WeakMap<Slot, { key: string; since: number }>();

  /** True until a view has wanted the same thing for a short while. */
  private settling(slot: Slot, want: Want): boolean {
    const now = performance.now();
    const last = this.wanted.get(slot);
    const key = `${want.key}|${want.visible.lo.join(",")}|${want.visible.hi.join(",")}`;
    if (last === undefined || last.key !== key) {
      this.wanted.set(slot, { key, since: now });
      return true;
    }
    return now - last.since < 100;
  }

  private read(slot: Slot, want: Want): void {
    const client = this.client;
    const options = this.options(want.subdivisions);
    if (client === undefined || options === undefined) return;
    slot.pending?.controller.abort();
    const controller = new AbortController();
    slot.pending = { key: want.key, box: want.box, level: want.level, controller };
    // The panel says so while a view has none to show yet.
    const first = slot.shown === undefined;
    if (first) this.panelUpdate?.();
    const started = performance.now();
    client.glyphs(want.level, { lo: want.box.lo, hi: want.box.hi, slabs: want.slabs }, options, controller.signal).then(
      ({ set }) => {
        if (slot.pending?.controller !== controller) return;
        slot.pending = undefined;
        const level = this.shownLevel();
        slot.shown = { set, level: want.level, box: want.box, key: want.key, every: want.every };
        if (this.shownLevel() !== level) this.readVoxelSoon();
        this.stats.reads++;
        this.stats.readMs += performance.now() - started;
        this.schedule();
        this.handle?.redraw();
        if (first || slot.error !== undefined) {
          slot.error = undefined;
          this.panelUpdate?.();
        }
      },
      (e: Error) => {
        if (controller.signal.aborted || slot.pending?.controller !== controller) return;
        slot.pending = undefined;
        slot.error = { message: e.message, key: want.key };
        this.panelUpdate?.();
      },
    );
  }

  // ------------------------------------------------------------- one voxel

  private voxelTimer: ReturnType<typeof setTimeout> | undefined;
  private voxelRead: AbortController | undefined;
  private voxel: VoxelView | undefined;

  private readVoxelSoon(): void {
    if (this.voxelUpdate === undefined || this.disposed) return;
    clearTimeout(this.voxelTimer);
    this.voxelTimer = setTimeout(() => this.readVoxel(), 80);
  }

  private setVoxel(voxel: VoxelView | undefined): void {
    this.voxel = voxel;
    this.voxelUpdate?.();
  }

  /** The finest level glyphs are drawn from now; the finest there is when none are. */
  private shownLevel(): number {
    const levels = [...this.slots.values()].flatMap((slot) => (slot.shown === undefined ? [] : [slot.shown.level]));
    return levels.length === 0 ? 0 : Math.min(...levels);
  }

  /** The pointer's place in the views, RAS mm where the store puts it; undefined when it is not over them. */
  private pointerRas(): Vec3 | undefined {
    const cursor = this.ctx.viewer.cursor();
    const space = this.space;
    if (!cursor.active || space === undefined) return undefined;
    const ras: number[] = [NaN, NaN, NaN];
    cursor.names.forEach((name, i) => {
      const axis = ["x", "y", "z"].indexOf(name);
      const k = space.names.indexOf(name);
      if (axis === -1 || k === -1) return;
      ras[axis] = space.units[k] === "m" ? cursor.position[i] * space.scales[k] * 1e3 : cursor.position[i] * space.scales[k];
    });
    if (!ras.every(Number.isFinite)) return undefined;
    return this.move === undefined ? (ras as Vec3) : applyAffine(invert4(this.move), ras);
  }

  /** How the view under the pointer is looked at (the first section otherwise; from above with none), for a glyph drawn as it looks there. */
  private look(): Look {
    const sections = this.sections();
    const s = (sections.find(({ panel }) => panel.element.matches?.(":hover")) ?? sections[0])?.section;
    if (s === undefined) return { right: [1, 0, 0], down: [0, -1, 0], into: [0, 0, -1] };
    const unit = (v: number[]) => v.map((x) => x / (Math.hypot(...v) || 1));
    return { right: unit(s.toScreen.slice(0, 3)), down: unit(s.toScreen.slice(4, 7)), into: s.normal };
  }

  /** Reads the voxel under the pointer, else at the crosshair, for the panel; at the level the glyphs come from. */
  private readVoxel(): void {
    const { opened, client } = this;
    if (opened === undefined || client === undefined || this.voxelUpdate === undefined) return;
    const pointer = this.pointerRas();
    const at = pointer ?? this.originRas();
    if (at === undefined) return;
    const index = this.shownLevel();
    const level = opened.levels[index];
    const voxel = applyAffine(invert4(level.voxelToRas), at).map(Math.round) as Vec3;
    this.voxelRead?.abort();
    const base = { where: pointer === undefined ? ("crosshair" as const) : ("pointer" as const), voxel, voxelSize: this.told(level.voxelSize) };
    if (!voxel.every((v, k) => v >= 0 && v < level.size[k])) return this.setVoxel({ ...base, outside: true });
    const controller = (this.voxelRead = new AbortController());
    const options: GlyphOptions = { ...this.options(2)!, minAnisotropy: 0 };
    client.values(index, { lo: voxel, hi: voxel.map((v) => v + 1) as Vec3 }, controller.signal).then(
      (voxels) => {
        if (controller.signal.aborted || voxels.count === 0) return;
        const values = voxels.values.subarray(0, level.components);
        const reading = readVoxel(values, level.components, options);
        const set = reading === undefined ? undefined : computeGlyphs(voxels.indices.subarray(0, 3), values, level.components, level.voxelToRas, options);
        this.setVoxel({ ...base, reading, set, look: this.look() });
      },
      (e: Error) => {
        if (!controller.signal.aborted) this.setVoxel({ ...base, error: e.message });
      },
    );
  }

  /** Reads again what failed for each view. */
  retryGlyphs(): void {
    for (const slot of this.slots.values()) slot.error = undefined;
    this.drawn = "";
    this.schedule();
    this.panelUpdate?.();
  }

  // ------------------------------------------------------------- 3-D view

  private draw3d(frame: Frame3d): void {
    if (!this.drawing || !this.saved.show3d || this.opened === undefined) return;
    const toDisplay = displayOfRasMatrix(frame.dimensions);
    if (toDisplay === undefined) return;
    const { gl } = frame;
    if (this.renderer3d?.gl !== gl) {
      this.renderer3d?.dispose();
      this.renderer3d = new GlyphRenderer(gl, frame.outputs);
    }
    // RAS mm to clip: the frame's view-projection after RAS to display (after the layer's move).
    const vp = frame.viewProjection;
    const placed = new Float32Array(16);
    const move = this.move;
    for (let c = 0; c < 4; ++c) {
      for (let r = 0; r < 4; ++r) {
        let s = 0;
        for (let k = 0; k < 4; ++k) s += toDisplay[4 * k + r] * (move === undefined ? (k === c ? 1 : 0) : move[4 * k + c]);
        placed[4 * c + r] = s;
      }
    }
    const matrix = new Float32Array(16);
    for (let c = 0; c < 4; ++c) {
      for (let r = 0; r < 4; ++r) {
        let s = 0;
        for (let k = 0; k < 4; ++k) s += vp[4 * k + r] * placed[4 * c + k];
        matrix[4 * c + r] = s;
      }
    }
    // The view's direction, from the near plane's centre to the far one's, in RAS.
    const inv = frame.invViewProjection;
    const at = (z: number) => {
      const w = inv[11] * z + inv[15];
      return [0, 1, 2].map((r) => (inv[8 + r] * z + inv[12 + r]) / w);
    };
    const near = at(-1);
    const far = at(1);
    // Display axis k is RAS axis a with display = factor × ras: undo it.
    let viewRas = [0, 0, 0];
    for (let k = 0; k < 3; ++k) for (let a = 0; a < 3; ++a) if (toDisplay[4 * a + k] !== 0) viewRas[a] = (far[k] - near[k]) / toDisplay[4 * a + k];
    // Back into the store's frame, before the layer's move.
    if (move !== undefined) {
      const back = invert4(move);
      viewRas = [0, 1, 2].map((r) => back[4 * r] * viewRas[0] + back[4 * r + 1] * viewRas[1] + back[4 * r + 2] * viewRas[2]);
    }
    const n = Math.hypot(viewRas[0], viewRas[1], viewRas[2]) || 1;
    const viewDir = viewRas.map((v) => v / n) as Vec3;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    const used: GlyphSet[] = [];
    for (const slot of this.slots.values()) {
      const shown = slot.shown;
      if (shown === undefined) continue;
      const voxel = this.opened.levels[shown.level].voxelSize * shown.every;
      const scale = (voxel * this.saved.size) / 2;
      used.push(shown.set);
      this.renderer3d.draw(shown.set, { matrix, viewDir, scale, viewport: [frame.width, frame.height], lineWidth: 2, lift: scale * 1.05 });
    }
    this.renderer3d.keepOnly(used);
  }

  // ------------------------------------------------------------- screenshots

  private paintScreenshot(context: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    if (!this.drawing || !this.saved.show2d || this.glyphOverlay === undefined || this.overlay === undefined) return;
    // Drawn again now, so the canvas holds this frame when it is copied.
    this.frame(true);
    const glyphs = this.glyphOverlay.canvas;
    const canvasRect = canvas.getBoundingClientRect();
    const scale = canvas.width / Math.max(1, canvasRect.width);
    const base = this.overlay.element.getBoundingClientRect();
    context.drawImage(glyphs, (base.left - canvasRect.left) * scale, (base.top - canvasRect.top) * scale, base.width * scale, base.height * scale);
  }

  // ------------------------------------------------------------- one image, not one per value

  /**
   * The layers of the image read that Neuroglancer made of it, one per
   * value: it opens an image with channels as a coloured layer for each,
   * as for dyes, which says nothing of directions.  None when it is one.
   */
  private split(): string[] {
    const url = this.store;
    if (url === undefined || this.opened === undefined) return [];
    const names = this.ctx.viewer.layers().filter((l) => l.type === "image" && omeZarrUrl(l.sources[0]) === url && isOneOfMany(this.ctx.viewer.layerSpec(l.name))).map((l) => l.name);
    return names.length > 1 ? names : [];
  }

  /** Makes those layers one again: its own undo step when asked for, else part of the opening. */
  gather(quiet = false): void {
    const { store } = this;
    const names = this.split();
    if (store === undefined || names.length === 0) return;
    this.ctx.viewer.patchState((ng) => gatherLayers(ng, names), { quiet });
    this.update();
    this.given.delete(store);
    void this.backgroundByItself(true);
  }

  /** While glyphs are on: also when an undo passes through the layers on its way back, so that it can go on. */
  private gatherByItself(): void {
    this.lookForSplit = false;
    const { opened, store } = this;
    if (opened === undefined || store === undefined || !this.saved.autoBackground) return;
    const probe = this.probed.get(store);
    // Six or nine values could also be dyes, when the file does not say: the panel offers it instead.
    if (!probe?.directions || !(probe.said || probe.components >= 15)) return;
    if (this.split().length === opened.levels[0].components) this.gather(true);
  }

  // ------------------------------------------------------------- behind the glyphs

  /** What the image's layer shows (its shader); undefined with no layer. */
  private background(): Background | "own" | undefined {
    const spec = this.layerName === undefined ? undefined : this.ctx.viewer.layerSpec(this.layerName);
    return spec === undefined ? undefined : backgroundOf(spec.shader);
  }

  /** Why the image cannot be shown as a map of its directions, if it cannot. */
  private noMap(): string | undefined {
    const level0 = this.opened?.levels[0];
    if (level0 === undefined || level0.componentChunk >= level0.components) return undefined;
    // Neuroglancer's shaders see a channel dimension only whole in one chunk.
    return `The file keeps each voxel's ${level0.components} values in separate chunks (${level0.componentChunk} in each), so Neuroglancer cannot make a map from them.`;
  }

  /** The strongest value of the open image as it is read now, for its map: asked of the worker once a reading. */
  private strengths = new Map<string, Promise<{ low: number; high: number }>>();
  private strength(options: GlyphOptions): Promise<{ low: number; high: number }> {
    // A tensor's FA is 0 to 1 by itself.
    if (options.kind === "tensor") return Promise.resolve({ low: 0, high: 1 });
    const key = `${this.store}|${options.kind}|${options.basis}`;
    let known = this.strengths.get(key);
    if (known === undefined) {
      known = this.client!.strength(options).then(({ low, high }) => ({ low, high: high > 0 ? high : 1 }));
      known.catch(() => this.strengths.delete(key));
      this.strengths.set(key, known);
    }
    return known;
  }

  /** Whether the image is the only one in view, so that it need not let another through. */
  private alone(name: string): boolean {
    return !this.ctx.viewer.layers().some((l) => l.name !== name && l.visible !== false && (l.type === "image" || l.type === "segmentation"));
  }

  /** Writes a background into the image's layer; false while the layer has not loaded (its axis cannot be renamed yet). */
  private writeBackground(shader: string, map: boolean, quiet: boolean): boolean {
    const name = this.layerName;
    if (name === undefined) return false;
    const edit = map ? this.channelEdit(name, "^") : undefined;
    if (edit === "loading") return false;
    const alone = this.alone(name);
    this.ctx.viewer.patchState(
      (ng) => {
        const layer = ((ng.layers ?? []) as Record<string, unknown>[]).find((l) => l.name === name);
        if (layer === undefined) return;
        layer.shader = shader;
        // Neuroglancer's half opacity is for one image over another.
        if (map && alone && layer.opacity === undefined) layer.opacity = 1;
        edit?.(layer);
      },
      { quiet },
    );
    this.panelUpdate?.();
    return true;
  }

  /** Shows the image as `background` behind the glyphs, as one undo step. */
  async setBackground(background: Background, quiet = false): Promise<void> {
    const { opened, store } = this;
    if (opened === undefined) return;
    const map = background === "strength" || background === "direction";
    try {
      const options = this.options(2)!;
      const { high } = map ? await this.strength(options) : { high: 1 };
      if (this.store !== store || this.disposed) return;
      const shader = backgroundShader(background, options, opened.levels[0].components, high);
      if (shader === undefined) return;
      this.mapDue = undefined;
      if (!this.writeBackground(shader, map, quiet)) this.ctx.ui.toast("The image has not loaded yet; try again in a moment.");
    } catch (e) {
      this.ctx.ui.toast(`Could not measure the image: ${(e as Error).message}`, "error", { label: "Try again", run: () => void this.setBackground(background, quiet) });
    }
    this.panelUpdate?.();
  }

  /** A map of the image written for how it was read before: written again for how it is read now. */
  private async followBackground(): Promise<void> {
    const background = this.background();
    if (background === "strength" || background === "direction") await this.setBackground(background, true);
  }

  /** The map waiting for the image's layer to load, and the images given one by themselves (once each: undone, it stays undone). */
  private mapDue: { store: string; shader: string; map: boolean } | undefined;
  private readonly given = new Set<string>();

  /**
   * An image with no colours of its own shows its first component, which
   * says little: it is given a map of how directional it is; its directions
   * in colour when that is the same everywhere (unit vectors); or nothing
   * where another image is there to be seen beneath the glyphs.
   */
  private async backgroundByItself(asked = false): Promise<void> {
    const { opened, store, layerName } = this;
    if (opened === undefined || store === undefined || layerName === undefined || !(this.saved.autoBackground || asked) || this.given.has(store)) return;
    if (this.ctx.viewer.layerSpec(layerName)?.shader !== undefined) return;
    const options = this.options(2)!;
    let background: Background = "none";
    let high = 1;
    if (this.alone(layerName)) {
      if (this.noMap() !== undefined) return;
      try {
        const s = await this.strength(options);
        high = s.high;
        background = options.kind !== "tensor" && options.kind !== "sh" && s.low > 0.9 * s.high ? "direction" : "strength";
      } catch {
        // The glyphs' own read says what is wrong.
        return;
      }
      if (this.store !== store || this.disposed) return;
    }
    const shader = backgroundShader(background, options, opened.levels[0].components, high);
    if (shader === undefined) return;
    this.mapDue = { store, shader, map: background !== "none" };
    this.schedule();
  }

  private applyDueMap(): void {
    const due = this.mapDue;
    if (due === undefined || due.store !== this.store || this.layerName === undefined) return void (this.mapDue = undefined);
    // Coloured meanwhile (by hand, or with the workspace): left as it is.
    if (this.ctx.viewer.layerSpec(this.layerName)?.shader !== undefined) return void (this.mapDue = undefined);
    this.mapDue = undefined;
    if (this.writeBackground(due.shader, due.map, true)) this.given.add(due.store);
    else this.mapDue = due;
  }

  // ------------------------------------------------------------- is it read the right way

  private checked: PanelModel["check"];
  private checkRun: AbortController | undefined;

  /** Looks at a block of the image about the position for whether it is read the right way (./check.ts), decoding at most `most` bytes. */
  async check(most = CHECK_ASKED_BYTES): Promise<void> {
    const { store, client } = this;
    const options = this.options(2);
    if (client === undefined || options === undefined) return;
    this.checkRun?.abort();
    const controller = (this.checkRun = new AbortController());
    this.checked = { state: "running" };
    this.panelUpdate?.();
    try {
      const { result, voxelSize, bytes } = await client.check(options, this.originRas(), most, controller.signal);
      if (controller.signal.aborted || this.store !== store) return;
      this.checked = result === null ? { state: "large", bytes } : { state: "done", result, voxelSize: this.told(voxelSize) };
    } catch (e) {
      if (controller.signal.aborted || this.store !== store) return;
      this.checked = { state: "failed", message: (e as Error).message };
    }
    this.panelUpdate?.();
  }

  /** After a change to how the image is read: a check that was made is made again. */
  private checkAgain(): void {
    if (this.checked !== undefined && this.checked.state !== "large") void this.check();
  }

  /** Reads the image the way the check found better. */
  readAsChecked(result: CheckResult): void {
    const patch: Partial<Saved> = {};
    if (result.better !== undefined) {
      if (TENSOR_ORDERS.some(([o]) => o === result.better)) patch.tensorOrder = result.better as TensorOrder;
      else patch.basis = result.better as ShBasis;
    }
    // Another basis may bring other axes with it (MRtrix's are the scanner's): the check that follows says which way they lie.
    if (result.mirror !== undefined && patch.basis === undefined) patch.flips = this.saved.flips.map((v, k) => (k === "xyz".indexOf(result.mirror!) ? !v : v)) as Saved["flips"];
    this.set(patch);
  }

  /**
   * An edit renaming a layer's component axis: to a channel dimension
   * (`c^`), so a shader sees every component at once, or to a local one
   * (`t'`), out of the global dimensions; the layer's output dimensions as
   * they are, that one renamed.  Undefined when it is so already (a channel
   * dimension stays one); "loading" until the layer's source has loaded.
   */
  private channelEdit(layerName: string, suffix: "^" | "'"): ((layer: Record<string, unknown>) => void) | undefined | "loading" {
    const transform = this.ctx.viewer.layerTransform(layerName);
    const axis = this.opened?.componentAxis;
    const names = transform?.output.names ?? [];
    const current = names.find((n) => n === `${axis}'` || n === axis || n === `${axis}^`);
    if (transform === undefined || axis === undefined || current === undefined) return "loading";
    if (current === `${axis}${suffix}` || current === `${axis}^`) return undefined;
    return (layer) => {
      const source: Record<string, unknown> = typeof layer.source === "string" ? { url: layer.source } : { ...(layer.source as Record<string, unknown>) };
      const outputDimensions: Record<string, [number, string]> = {};
      names.forEach((n, i) => (outputDimensions[n === current ? `${axis}${suffix}` : n] = [transform.output.scales[i], transform.output.units[i]]));
      source.transform = { ...((source.transform as Record<string, unknown>) ?? {}), outputDimensions };
      layer.source = source;
      // The local position along it no longer applies.
      delete layer.localDimensions;
      delete layer.localPosition;
    };
  }

  /** The store whose component axis was taken out of the global dimensions. */
  private channelised: string | undefined;

  /**
   * A component axis among the global dimensions (a 4-D NIfTI's t) makes
   * every view step through components and upsets the 2-D views' zoom; it
   * becomes a local dimension of the layer instead (`t'`), once per image,
   * on the user's behalf (the layer still shows the first component).
   */
  private channelise(): void {
    const opened = this.opened;
    const layer = this.handleLayer;
    if (opened === undefined || layer === undefined || this.channelised === this.store) return;
    if (!(this.space?.names ?? []).includes(opened.componentAxis)) {
      this.channelised = this.store;
      return;
    }
    const edit = this.channelEdit(layer, "'");
    if (edit === "loading") return;
    this.channelised = this.store;
    if (edit === undefined) return;
    this.ctx.viewer.patchState(
      (ng) => {
        const spec = ((ng.layers ?? []) as Record<string, unknown>[]).find((l) => l.name === layer);
        if (spec !== undefined) edit(spec);
      },
      { quiet: true },
    );
  }

  // ------------------------------------------------------------- panel

  /** A length (mm) as its reader has it; none while the image has no unit. */
  private told(mm: number): number {
    return this.layerName !== undefined && this.ctx.viewer.hasUnit?.([this.layerName]) === false ? NaN : mm;
  }

  /** What the open image holds, its levels and how they were made, in words. */
  summary(): string | undefined {
    const opened = this.opened;
    if (opened === undefined) return undefined;
    const { what, how } = describeReading(this.saved, opened, opened.levels[0].components);
    const levels = `${opened.levels.length} level${opened.levels.length === 1 ? "" : "s"}, ${opened.levels.map((l) => mmText(this.told(l.voxelSize))).join(", ")}`;
    const coarsened = this.coarsened;
    const made =
      opened.nifti !== undefined && opened.levels.length > 1 && coarsened !== undefined && coarsened.url === this.store
        ? coarsened.tensor !== null
          ? "; coarser levels: log-Euclidean means"
          : "; coarser levels: means"
        : "";
    return `${what}, ${how} · ${levels}${made}`;
  }

  /** What the image is and what each view shows, in lines: for the `orientations.status` service, not the panel. */
  describe(): string[] {
    const lines: string[] = [];
    const opened = this.opened;
    if (opened === undefined) return lines;
    lines.push(`${opened.name}: ${this.summary()}.`);
    let index = 0;
    for (const [key, slot] of this.slots) {
      index++;
      const name = key === "3d" ? "3-D view" : `View ${index}`;
      const shown = slot.shown;
      const parts: string[] = [];
      if (shown) parts.push(`${shown.set.count} glyphs at ${mmText(this.told(opened.levels[shown.level].voxelSize))}`);
      if (slot.pending) parts.push(`reading ${mmText(this.told(opened.levels[slot.pending.level].voxelSize))}…`);
      if (slot.note) parts.push(slot.note);
      if (slot.error) parts.push(`could not read glyphs: ${slot.error.message}`);
      if (parts.length > 0) lines.push(`${name}: ${parts.join("; ")}`);
    }
    return lines;
  }

  /** What the panel shows (./panel.ts). */
  model(): PanelModel {
    const { opened, saved } = this;
    const candidates = this.candidates();
    const target = this.target();
    const probes = candidates.map((l) => this.probe(omeZarrUrl(l.sources[0])!));
    const other = candidates.findIndex((_, k) => probes[k] !== undefined && probes[k] !== null);
    const components = opened?.levels[0].components ?? 0;
    // Errors first, then what is being read.
    const slotError = [...this.slots.values()].find((slot) => slot.error !== undefined)?.error;
    const problem = this.glyphOverlay?.problem;
    const open = this.openState();
    let status: PanelModel["status"];
    if (problem !== undefined) status = { error: problem, retry: problem === CONTEXT_LOST ? () => this.newGlyphOverlay() : undefined };
    else if (open === "failed") status = { error: this.openError ?? "Could not read the image.", retry: () => this.retryOpen() };
    else if (open === "retrying") status = { progress: `${this.openError ?? "Could not read the image"}. Trying again…` };
    else if (this.openError !== undefined) status = { error: this.openError };
    else if (slotError !== undefined) status = { error: `Could not read glyphs: ${slotError.message}`, retry: () => this.retryGlyphs() };
    else if (open === "reading") status = { progress: "Reading the image…" };
    else if ([...this.slots.values()].some((slot) => slot.pending !== undefined && slot.shown === undefined)) status = { progress: "Reading the directions…" };
    return {
      saved,
      on: target !== undefined && this.isOn(),
      images: candidates.map((l) => l.name),
      image: target?.name,
      looking: target === undefined && probes.includes(undefined),
      other: target === undefined && other !== -1 ? { name: candidates[other].name, components: probes[other]!.components } : undefined,
      kind: opened === undefined ? undefined : resolveKind(saved, opened, components),
      reading: opened === undefined ? undefined : describeReading(saved, opened, components),
      summary: this.summary(),
      split: this.split().length,
      background: opened === undefined ? undefined : this.background(),
      noMap: this.noMap(),
      check: this.checked,
      notes: [...new Set([...this.slots.values()].flatMap((slot) => (slot.note ? [slot.note] : [])))],
      sides: opened?.sides ?? RAS_SIDES,
      sidesSaid: opened?.sides !== undefined,
      voxel: this.voxel,
      status,
    };
  }

  render(host: HTMLElement): Disposer {
    const { sync, syncVoxel } = renderPanel(host, {
      model: () => this.model(),
      set: (patch) => this.set(patch),
      setBackground: (b) => void this.setBackground(b),
      gather: () => this.gather(),
      check: () => void this.check(),
      readAsChecked: (r) => this.readAsChecked(r),
      addData: () => void this.ctx.commands.invoke("dataset.add"),
    });
    this.panelUpdate = sync;
    this.voxelUpdate = syncVoxel;
    this.readVoxelSoon();
    return () => {
      if (this.panelUpdate === sync) this.panelUpdate = undefined;
      if (this.voxelUpdate === syncVoxel) {
        this.voxelUpdate = undefined;
        clearTimeout(this.voxelTimer);
        this.voxelRead?.abort();
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    this.voxelRead?.abort();
    this.checkRun?.abort();
    clearTimeout(this.voxelTimer);
    for (const timer of this.probeTimers) clearTimeout(timer);
    clearTimeout(this.retryTimer);
    this.offs.forEach((off) => off());
    this.clearSlots();
    this.handle?.dispose();
    this.toggle?.dispose();
    this.glyphOverlay?.dispose();
    this.overlay?.dispose();
    this.client?.dispose();
  }
}

/**
 * RAS mm to the 3-D view's display coordinates, column-major (display axis
 * k is the global dimension named x, y or z, in its own units).
 */
function displayOfRasMatrix(dimensions: Frame3d["dimensions"]): Float32Array | undefined {
  const m = new Float32Array(16);
  m[15] = 1;
  for (let i = 0; i < 3; ++i) {
    const axis = ["x", "y", "z"].indexOf(dimensions.names[i]);
    if (axis === -1) return undefined;
    const factor = dimensions.units[i] === "m" ? 1e-3 / dimensions.scales[i] : 1 / dimensions.scales[i];
    m[4 * axis + i] = factor;
  }
  return m;
}

let instance: Orientations | undefined;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    instance = new Orientations(ctx);
    const own = instance;
    ctx.subscriptions.push(() => {
      own.dispose();
      if (instance === own) instance = undefined;
    });
    ctx.ui.panel(ORIENTATIONS_PANEL, (host) => own.render(host));
    // What is shown, for other plugins and for checking the plugin in a browser.
    ctx.services.provide("orientations.status", { lines: () => own.describe(), stats: own.stats });
    ctx.commands.register("orientations.toggle", () => own.set({ on: !own.model().on }));
  },
};

export type { OrientationLevel };
