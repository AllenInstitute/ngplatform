/**
 * The scale navigator: moving between image layers that nest in space (a
 * HiP-CT overview and its zooms).  A breadcrumb and the pyramid level in
 * the status line (./status.ts), a box in the views where each finer layer
 * lies (ctx.views), a map of the whole with the zoom scale once the views
 * are zoomed in (./map.ts), commands to step coarser and finer.  Everything
 * is read from the layers as they are in the scene (ViewerApi.layerBounds
 * and renderedLevel), and a small level of the whole image for the map's
 * picture; the logic is pure, in ./hierarchy.ts and ./locator.ts.
 */
import type { Disposer, Json, PlatformContext, PluginModule, ViewShapeHandle } from "@ngplatform/sdk";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { storeOf } from "../volume-view/sources.js";
import { VolumeClient } from "../volume-view/volume_client.js";
import { chainAt, coarser, current, estimateLevel, finer, framing, inside, lengthText, nested, voxelOf, type Volume } from "./hierarchy.js";
import { boxOn, levelForMap, placeOnScale, positionAt, sectionOf, slicePicture, scaleOf, voxelAt, zoomAt, zoomedIn, type Copy, type Section, type Scale, type Space } from "./locator.js";
import { LocatorMap } from "./map.js";
import { Breadcrumb, LevelChip, type LevelShown } from "./status.js";
import { STYLE } from "./style.js";

/** A zoom box smaller than this on screen (px across) is not drawn. */
const MIN_BOX = 12;

/** The map stands this far from the section's edges, px; a section smaller than ROOM has none. */
const EDGE = 8;
const ROOM = { width: 300, height: 260 };

interface Saved {
  boxes: boolean;
  /** The map over the first section (while zoomed in). */
  map: boolean;
}

function readSaved(raw: unknown): Saved {
  const r = (raw ?? {}) as Partial<Saved>;
  return { boxes: r.boxes !== false, map: r.map !== false };
}

/** The global dimensions' names and scales, in the coordinate space's order (the state's `dimensions`). */
function dimensionsOf(raw: unknown): { names: string[]; scales: number[] } {
  const names: string[] = [];
  const scales: number[] = [];
  if (raw !== null && typeof raw === "object") {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      names.push(name);
      scales.push(Array.isArray(value) && typeof value[0] === "number" ? value[0] : NaN);
    }
  }
  return { names, scales };
}

class ScaleNavigator {
  private saved: Saved;
  private volumes: Volume[] = [];
  private levels = new Map<string, number[]>();
  private readonly style = document.createElement("style");
  private readonly crumbs: Breadcrumb;
  private readonly chip = new LevelChip();
  private crumbItem: Disposer | undefined;
  private chipItem: Disposer | undefined;
  private readonly boxes = new Map<string, ViewShapeHandle>();
  private readonly toggle: { set(v: boolean): void; dispose(): void };
  private queued = false;
  private chain: Volume[] = [];
  private readonly offs: Disposer[] = [];
  private resize: ResizeObserver | undefined;
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly map: LocatorMap;
  /** What the map shows now: a press on it is read by the same section. */
  private shown: { section: Section; space: Space; scale: Scale } | undefined;
  /** The whole image's small copy, by store; undefined: being read, or not to be had. */
  private readonly copies = new Map<string, Copy | undefined>();
  private reading: { store: string; client: VolumeClient } | undefined;

  constructor(private readonly ctx: PlatformContext) {
    this.saved = readSaved(ctx.state.get());
    this.style.textContent = STYLE;
    document.head.append(this.style);
    this.crumbs = new Breadcrumb((name) => this.frame(name));
    this.toggle = ctx.ui.viewToggle({
      label: "Zoom boxes",
      title: "Boxes where finer image layers lie inside coarser ones; click one to frame it (Scale navigator)",
      value: this.saved.boxes,
      order: 20,
      onChange: (v) => this.write({ boxes: v }),
    });
    this.overlay = ctx.ui.overlay();
    this.map = new LocatorMap({
      go: (x, y) => {
        if (this.shown !== undefined) ctx.viewer.setPosition(positionAt(this.shown.section, x, y, this.shown.space));
      },
      zoom: (place) => {
        if (this.shown !== undefined) this.zoomTo(zoomAt(this.shown.scale, place));
      },
      collapse: (collapsed) => this.write({ map: !collapsed }),
      rest: () => this.schedule(),
    });
    this.overlay.element.append(this.map.element);
    const schedule = () => this.schedule();
    this.offs.push(
      ctx.viewer.onLayersChanged(schedule),
      ctx.viewer.onStateChanged(schedule),
      ctx.workspace.onChanged(schedule),
      ctx.state.onChanged(() => {
        this.saved = readSaved(ctx.state.get());
        this.toggle.set(this.saved.boxes);
        this.schedule();
      }),
      // What Neuroglancer draws changes with each frame (a level loads): the chip follows.
      ctx.viewer.onRendered(() => {
        this.showLevel();
        this.showMap();
      }),
    );
    const onResize = () => {
      this.crumbs.fit();
      this.showMap();
    };
    window.addEventListener("resize", onResize);
    this.offs.push(() => window.removeEventListener("resize", onResize));
    const { commands } = ctx;
    this.offs.push(
      commands.register("scaleNavigator.coarser", () => this.step(-1)),
      commands.register("scaleNavigator.finer", () => this.step(1)),
      commands.register("scaleNavigator.frame", () => {
        const name = ctx.workspace.selectedLayer();
        if (name !== undefined && this.volumes.some((v) => v.name === name)) this.frame(name);
        else ctx.ui.toast("Select an image layer to frame it.");
      }),
      commands.register("scaleNavigator.boxes", () => this.write({ boxes: !this.saved.boxes })),
      commands.register("scaleNavigator.map", () => this.write({ map: !this.saved.map })),
      commands.register("scaleNavigator.full", () => this.fullResolution()),
    );
    this.schedule();
  }

  dispose(): void {
    this.offs.splice(0).forEach((off) => off());
    this.resize?.disconnect();
    this.crumbItem?.();
    this.chipItem?.();
    for (const box of this.boxes.values()) box.dispose();
    this.boxes.clear();
    this.reading?.client.dispose();
    this.overlay.dispose();
    this.toggle.dispose();
    this.style.remove();
  }

  private write(patch: Partial<Saved>): void {
    this.saved = { ...this.saved, ...patch };
    this.ctx.state.set(this.saved);
    this.toggle.set(this.saved.boxes);
    this.schedule();
  }

  private part(key: string): unknown {
    const viewer = this.ctx.viewer;
    return viewer.statePart ? viewer.statePart(key) : (viewer.getState() as Json)[key];
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.refresh();
    });
  }

  // -------------------------------------------------------------- reading

  /** The image layers with their boxes, in the layer list's order. */
  private read(): Volume[] {
    const viewer = this.ctx.viewer;
    if (viewer.layerBounds === undefined) return [];
    const { scales } = dimensionsOf(this.part("dimensions"));
    const out: Volume[] = [];
    // Each layer's levels, kept while it is there: a layout without sections (the 3-D view alone,
    // volume rendering) reads none, and the chip goes on from those last read.
    const names = new Set(viewer.layers().map((l) => l.name));
    for (const name of [...this.levels.keys()]) if (!names.has(name)) this.levels.delete(name);
    for (const layer of viewer.layers()) {
      if (layer.type !== "image") continue;
      const b = viewer.layerBounds(layer.name);
      if (b === undefined || !Number.isFinite(voxelOf(b))) continue;
      if (b.levels.length > 0) {
        this.levels.set(
          layer.name,
          b.levels.map((l) => l.voxelSize),
        );
      }
      out.push({ name: layer.name, lower: b.lower, upper: b.upper, voxelSize: b.voxelSize, step: b.voxelSize.map((v, g) => v / scales[g]), visible: layer.visible });
    }
    return out;
  }

  private position(): number[] {
    const p = this.part("position");
    return Array.isArray(p) ? p.map(Number) : [];
  }

  private refresh(): void {
    this.volumes = this.read();
    this.chain = chainAt(this.volumes, this.position());
    this.showChain();
    this.showBoxes();
    this.showLevel();
    this.showMap();
  }

  // ----------------------------------------------------------- the status line

  private showChain(): void {
    const chain = this.chain;
    if (chain.length === 0) {
      this.crumbItem?.();
      this.crumbItem = undefined;
      return;
    }
    const here = current(chain, this.ctx.workspace.selectedLayer());
    this.crumbs.set(chain.map((v) => ({ name: v.name, voxel: this.told(voxelOf(v), v.name), current: v === here, visible: v.visible })));
    if (this.crumbItem === undefined) {
      this.crumbItem = this.ctx.ui.statusItem(this.crumbs.element, { order: 50, label: "Scale" });
      // The line's width changes with the window and the left column: fit again then.
      if (this.resize === undefined && typeof ResizeObserver === "function") {
        const line = this.crumbs.element.closest(".dock-head") ?? this.crumbs.element.parentElement?.parentElement;
        if (line) {
          this.resize = new ResizeObserver(() => this.crumbs.fit());
          this.resize.observe(line);
        }
      }
    }
    this.crumbs.fit();
  }

  /** The layer whose level the chip shows: the selected image layer, else the finest shown in the chain. */
  private levelLayer(): Volume | undefined {
    const selected = this.ctx.workspace.selectedLayer();
    return this.volumes.find((v) => v.name === selected) ?? [...this.chain].reverse().find((v) => v.visible);
  }

  /** The chip, in every layout while an image layer is there: its level, or a dash while its levels are not known yet. */
  /** A length (metres) to show, written "–" while the image it is of (or one of those shown) has no unit. */
  private told(metres: number, layer?: string): number {
    return this.ctx.viewer.hasUnit?.(layer === undefined ? undefined : [layer]) === false ? NaN : metres;
  }

  private showLevel(): void {
    const layer = this.levelLayer();
    if (layer === undefined) {
      this.chipItem?.();
      this.chipItem = undefined;
      return;
    }
    const shown = this.level();
    if (shown === undefined) this.chip.unknown(layer.name);
    else this.chip.set({ ...shown, voxel: this.told(shown.voxel, shown.layer) });
    this.chipItem ??= this.ctx.ui.statusItem(this.chip.element, { order: 51, label: "Pyramid level" });
  }

  private level(): LevelShown | undefined {
    const layer = this.levelLayer();
    if (layer === undefined) return undefined;
    const rendered = this.ctx.viewer.renderedLevel?.(layer.name);
    if (rendered !== undefined && rendered.drawn !== undefined) {
      const loading = rendered.wanted !== undefined && rendered.wanted < rendered.drawn ? rendered.wanted : undefined;
      return { index: rendered.drawn, count: rendered.levels.length, voxel: rendered.levels[rendered.drawn], estimated: false, loading, layer: layer.name };
    }
    // Not drawn in a section now: the level Neuroglancer would choose at this zoom.
    const levels = rendered?.levels.length ? rendered.levels : (this.levels.get(layer.name) ?? []);
    const pixelSize = rendered?.pixelSize ?? this.pixelSize();
    const index = estimateLevel(levels, pixelSize, rendered?.renderScaleTarget ?? 1);
    if (index === undefined) return undefined;
    return { index, count: levels.length, voxel: levels[index], estimated: true, layer: layer.name };
  }

  /** A screen pixel in the cross-sections, metres: their zoom times the canonical voxel (the smallest displayed scale). */
  private pixelSize(): number {
    const zoom = Number(this.part("crossSectionScale"));
    const { scales } = dimensionsOf(this.part("dimensions"));
    const shown = this.display().map((d) => scales[d]).filter((s) => s > 0);
    return shown.length === 0 ? NaN : zoom * Math.min(...shown);
  }

  /** The displayed global dimensions (indices): the state's `displayDimensions`, else the first three. */
  private display(): number[] {
    const { names } = dimensionsOf(this.part("dimensions"));
    const raw = this.part("displayDimensions");
    const chosen = Array.isArray(raw) ? raw.map((n) => names.indexOf(String(n))).filter((i) => i !== -1) : [];
    return chosen.length > 0 ? chosen : names.slice(0, 3).map((_, i) => i);
  }

  // ------------------------------------------------------------ zoom boxes

  private showBoxes(): void {
    const wanted = new Map<string, { lower: number[]; upper: number[]; caption: { text: string; value: string } }>();
    if (this.saved.boxes) {
      for (const { volume, within } of nested(this.volumes)) {
        // Over a coarser layer that is shown: where the zoom lies in what is on screen.
        if (!within.some((w) => w.visible)) continue;
        const { value, unit } = lengthText(this.told(voxelOf(volume), volume.name));
        const finite = (x: number) => (Number.isFinite(x) ? x : 0);
        wanted.set(volume.name, { lower: volume.lower.map(finite), upper: volume.upper.map(finite), caption: { text: volume.name, value: `${value}\u2009${unit}` } });
      }
    }
    for (const [name, box] of this.boxes) {
      if (wanted.has(name)) continue;
      box.dispose();
      this.boxes.delete(name);
    }
    for (const [name, spec] of wanted) {
      const box = this.boxes.get(name);
      if (box !== undefined) {
        box.update(spec);
        continue;
      }
      this.boxes.set(
        name,
        this.ctx.views.add({
          id: `zoom:${name}`,
          kind: "box",
          ...spec,
          label: name,
          editable: false,
          minSize: MIN_BOX,
          onClick: () => this.frame(name),
        }),
      );
    }
  }

  // --------------------------------------------------------------- the map

  /** The whole: the coarsest layer holding the position, else (outside them all) the largest. */
  private whole(): Volume | undefined {
    if (this.chain.length > 0) return this.chain[0];
    const size = (v: Volume) => v.lower.reduce((p, lo, g) => (Number.isFinite(v.upper[g] - lo) ? p * (v.upper[g] - lo) : p), 1);
    return [...this.volumes].sort((a, b) => size(b) - size(a))[0];
  }

  private space(): { space: Space; names: string[] } {
    const { names, scales } = dimensionsOf(this.part("dimensions"));
    return { space: { position: this.position(), display: this.display(), scales }, names };
  }

  /** The views' smaller side, px, as `frame` fits a layer to it. */
  private viewSide(): number {
    const panels = this.ctx.viewer.panels();
    const sides = (panels.some((p) => p.kind === "2d") ? panels.filter((p) => p.kind === "2d") : panels).map((p) => {
      const r = p.element.getBoundingClientRect();
      return Math.min(r.width, r.height);
    });
    return sides.length > 0 ? Math.max(160, Math.min(...sides)) : 400;
  }

  /** The map over the first section, while the views show only a part of the whole. */
  private showMap(): void {
    const hide = () => {
      this.shown = undefined;
      this.map.hide();
    };
    const whole = this.whole();
    const panel = this.ctx.viewer.panels().find((p) => p.kind === "2d");
    const rect = panel?.element.getBoundingClientRect();
    // No axis lines and no scale bar: a clean picture is wanted (View aids, Graphics off).
    const clean = this.part("showAxisLines") === false && this.part("showScaleBar") === false;
    if (whole === undefined || panel === undefined || rect === undefined || clean || rect.width < ROOM.width || rect.height < ROOM.height) return hide();
    const { space, names } = this.space();
    const pixel = this.pixelSize();
    const section = sectionOf((p) => panel.project(p), space, 100 * pixel);
    const box = section && boxOn(section, whole, space);
    if (section === undefined || box === undefined || (!this.map.busy && !zoomedIn(box, rect.width, rect.height))) return hide();
    const scale = scaleOf(this.chain.length > 0 ? this.chain : [whole], space, this.viewSide());
    if (scale === undefined) return hide();
    this.shown = { section, space, scale };
    const spec = this.ctx.viewer.layerSpec(whole.name);
    const store = storeOf(layerSourceUrl(spec), spec);
    const copy = store !== undefined && this.saved.map ? this.copyOf(store) : undefined;
    const transform = copy && this.ctx.viewer.layerTransform(whole.name);
    const voxel = transform && voxelAt(transform, copy.size, names, space);
    // The slice changes with the plane, not with a move in it: the voxels at the whole's corners say which.
    const corner = (x: number, y: number) => voxel?.(positionAt(section, x, y, space)).map((v) => v.toFixed(2));
    const base = this.overlay.element.getBoundingClientRect();
    this.map.show(
      {
        whole: box,
        view: { x0: 0, y0: 0, x1: rect.width, y1: rect.height },
        zooms: nested(this.volumes)
          .filter(({ within }) => within.includes(whole))
          .flatMap(({ volume }) => {
            const on = boxOn(section, volume, space);
            return on === undefined ? [] : [{ ...on, name: volume.name }];
          }),
        at: section.at,
        paint: (w, h, place) => (voxel === undefined ? undefined : slicePicture(copy!, (x, y) => voxel(positionAt(section, ...place(x, y), space)), w, h)),
        sliceKey: voxel === undefined ? "" : `${store} ${corner(box.x0, box.y0)} ${corner(box.x1, box.y0)} ${corner(box.x0, box.y1)}`,
        scale: {
          place: placeOnScale(scale, pixel),
          stops: scale.stops.map((s) => ({ place: placeOnScale(scale, s.pixel), title: s.layer !== undefined ? `${s.layer} fills the view` : "a voxel is a pixel" })),
          across: this.told(rect.width * pixel),
          pixel: this.told(pixel),
        },
      },
      !this.saved.map,
      base.right - rect.right + EDGE,
      base.bottom - rect.bottom + EDGE,
    );
  }

  /** A store's small copy, read once, when the map first needs it; the map shows outlines alone until then, and when it cannot be read. */
  private copyOf(store: string): Copy | undefined {
    if (this.copies.has(store) || this.reading?.store === store) return this.copies.get(store);
    this.reading?.client.dispose();
    const client = new VolumeClient();
    const reading = (this.reading = { store, client });
    void (async () => {
      let copy: Copy | undefined;
      try {
        const { levels } = await client.open([store], undefined);
        const level = levelForMap(levels);
        if (level !== undefined) copy = await client.volume(level);
        else this.ctx.log.info(`The map shows outlines only: ${store} has no level small enough for a picture.`);
      } catch (e) {
        if (this.reading === reading) this.ctx.log.info(`The map shows outlines only: ${(e as Error).message}`);
      } finally {
        client.dispose();
      }
      if (this.reading !== reading) return;
      this.reading = undefined;
      this.copies.set(store, copy);
      // The last few only: a copy is up to a few MB.
      for (const old of [...this.copies.keys()].slice(0, -4)) this.copies.delete(old);
      this.showMap();
    })();
    return undefined;
  }

  // --------------------------------------------------------------- moving

  /** Zooms the sections until a voxel of the finest layer here is a pixel, where the views are. */
  private fullResolution(): void {
    const finest = [...this.chain].reverse().find((v) => v.visible) ?? this.chain[this.chain.length - 1];
    if (finest === undefined) {
      this.ctx.ui.toast("No image holds this place.");
      return;
    }
    this.zoomTo(voxelOf(finest));
  }

  /** Zooms the sections to a pixel size (metres), as one undo step. */
  private zoomTo(pixel: number): void {
    const { scales } = dimensionsOf(this.part("dimensions"));
    const canonical = Math.min(...this.display().map((d) => scales[d]).filter((s) => s > 0));
    this.ctx.viewer.patchState((ng) => void (ng.crossSectionScale = pixel / canonical));
  }

  /** Frames a layer: the views centred on it, zoomed to fit it; it is shown and selected. */
  private frame(name: string): void {
    const volume = this.volumes.find((v) => v.name === name);
    if (volume === undefined) return;
    const { scales } = dimensionsOf(this.part("dimensions"));
    const f = framing(volume, scales, this.display(), this.viewSide());
    if (f === undefined) return;
    const position = this.position();
    const next = position.map((x, g) => (Number.isFinite(f.position[g]) ? f.position[g] : x));
    this.ctx.viewer.patchState((ng) => {
      ng.position = next;
      ng.crossSectionScale = f.crossSectionScale;
      ng.projectionScale = f.projectionScale;
    });
    if (!volume.visible) this.ctx.viewer.setLayerVisible(name, true);
    this.ctx.workspace.selectLayer(name);
  }

  /** Frames the next coarser (-1) or finer (1) layer at the position. */
  private step(direction: -1 | 1): void {
    this.volumes = this.read();
    const position = this.position();
    this.chain = chainAt(this.volumes, position);
    const here = current(this.chain, this.ctx.workspace.selectedLayer()) ?? this.volumes.find((v) => v.name === this.ctx.workspace.selectedLayer());
    const to = direction < 0 ? coarser(this.volumes, this.chain, here) : finer(this.volumes, this.chain, here, position);
    if (to === undefined && here !== undefined) {
      // At an end of the layers: out to the whole of the coarsest, in to the voxels of the finest.
      const { scales } = dimensionsOf(this.part("dimensions"));
      const pixel = this.pixelSize();
      const fit = framing(here, scales, this.display(), this.viewSide());
      const now = Number(this.part("crossSectionScale"));
      if (direction < 0 && fit !== undefined && now < 0.9 * fit.crossSectionScale) return this.frame(here.name);
      if (direction > 0 && inside(here, position) && pixel > 1.1 * voxelOf(here)) return this.zoomTo(voxelOf(here));
    }
    if (to === undefined) {
      this.ctx.ui.toast(direction < 0 ? "This is the whole of the coarsest image here." : "This is the full resolution of the finest image here.");
      return;
    }
    this.frame(to.name);
  }
}

let instance: ScaleNavigator | undefined;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    instance = new ScaleNavigator(ctx);
  },
  deactivate() {
    instance?.dispose();
    instance = undefined;
  },
};
