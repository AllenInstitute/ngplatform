/**
 * The view aids, after Siemens' Cinematic Anatomy, for every scene: the
 * orientation cube that turns the 3-D view (./cube.ts), labels with leader
 * lines (./labels.ts), Hide graphics, and views kept as bookmarks and
 * played as a tour (./strip.ts, ./tour.ts).  They lie over Neuroglancer's
 * 3-D view; the bookmarks over a section when no 3-D view is shown, so a
 * tour through layouts always has its controls.  Their three switches are
 * in the View menu in the 3-D view's corner; every action is also a command.
 *
 * Only the labels go into screenshots and captures: the cube and the strip
 * are page elements over the view, which Neuroglancer's canvas does not
 * hold.
 */
import type { Disposer, PlatformContext, PluginModule, ViewPanelInfo } from "@ngplatform/sdk";
import { atCamera, type Camera, CameraMover, cameraNow } from "./camera.js";
import { CUBE_SIZES, OrientationCube } from "./cube.js";
import { type Axes, axesOf, FACES, lookingFrom, nearestStandard, type Quat, quarterTurn, type QuarterTurn, readQuat, targetLetters, targetWords, type Vec3 } from "./geometry.js";
import { PointLabels } from "./labels.js";
import { type Bookmark, graphicsNow, graphicsOff, layersShown, moved, nextName, readSaved, type Saved, showLayers, THUMB } from "./state.js";
import { BookmarkStrip } from "./strip.js";
import { STYLE } from "./style.js";
import { Tour } from "./tour.js";

/** Below Neuroglancer's own buttons in the panel's top right. */
const CUBE_TOP = 28;
const EDGE = 4;
/** A 3-D view smaller than ROOMY has the small cube, than TINY none; one lower than COMPACT the bookmarks' names without pictures. */
const ROOMY = { width: 340, height: 320 };
const TINY = { width: 200, height: 190 };
const COMPACT = 300;
/** The bookmarks' bar with its words is this wide. */
const NARROW = 250;
/** Kept clear at the view's right for what is there: the View menu over a 3-D view, the Scale navigator's map over a section. */
const RIGHT_3D = 144;
const RIGHT_2D = 172;
/** Neuroglancer's scale bar, bottom left of a section (and of a 3-D view without perspective). */
const SCALE_BAR = 36;
/** The bar's height with its gap, and the cards' (pictures, names alone). */
const BAR = 28;
const CARDS = { pictures: 86, names: 30 };
/** No view for this long: none is shown (less, the layout is changing), ms. */
const GONE_MS = 250;
/** Time to turn to a face, and to fly to a bookmark, pressed or in a tour (ms). */
const TURN_MS = 300;
const FLY_MS = 800;
const TOUR_FLY_MS = 1600;

const NONE = "No views kept yet: press Keep this view first.";

class ViewAids {
  private saved: Saved;
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly style = document.createElement("style");
  private readonly cube: OrientationCube;
  private readonly labels: PointLabels;
  private readonly strip: BookmarkStrip;
  private readonly mover: CameraMover;
  private readonly toggles: { cube: { set(v: boolean): void; dispose(): void }; labels: { set(v: boolean): void; dispose(): void }; graphics: { set(v: boolean): void; dispose(): void } };
  private axes: Axes = axesOf(undefined, undefined);
  private axesKey = "";
  private faceCommands: Disposer[] = [];
  private bookmarkCommands: Disposer[] = [];
  private bookmarksKey = "";
  /** The bookmark last gone to. */
  private current: string | undefined;
  /** The bookmark being flown to. */
  private going: { id: string } | undefined;
  private readonly tour: Tour;
  /** The cube's drag, written once a frame. */
  private dragTo: Quat | undefined;
  private panelRect: DOMRect | undefined;
  private layersAt: { generation: number | undefined; any: boolean } = { generation: undefined, any: false };
  private seen = 0;
  private queued = false;
  private disposed = false;
  private readonly offs: Disposer[] = [];

  constructor(private readonly ctx: PlatformContext) {
    this.saved = readSaved(ctx.state.get());
    this.style.textContent = STYLE;
    document.head.append(this.style);
    this.overlay = ctx.ui.overlay();
    this.tour = new Tour({
      ids: () => this.saved.bookmarks.map((b) => b.id),
      current: () => (this.current === undefined ? undefined : { id: this.current, there: this.standsAt(this.current) }),
      go: (id, first) => this.go(id, TOUR_FLY_MS, !first),
      changed: () => this.schedule(),
    });
    this.mover = new CameraMover(ctx, () => this.tour.pause());
    this.cube = new OrientationCube({
      pick: (target) => void this.lookFrom(target),
      realign: () => void this.realign(),
      turn: (how) => void this.turn(how),
      orientation: () => this.orientation(),
      drag: (q) => this.drag(q),
      wheel: (e) => this.wheelBelow(e),
    });
    this.labels = new PointLabels(ctx);
    this.strip = new BookmarkStrip({
      go: (id) => this.press(id),
      rename: (id, name) => this.edit(id, { name }),
      update: (id) => void this.replace(id),
      keepLayers: (id, keep) => this.edit(id, { layers: keep ? layersShown(this.part("layers")) : undefined }),
      move: (id, to) => this.write({ bookmarks: moved(this.saved.bookmarks, id, to) }),
      remove: (id) => this.remove(id),
      keep: () => void this.keep(),
      playPause: () => this.playPause(),
      fold: (folded) => this.write({ folded: folded ? true : undefined }),
    });
    this.overlay.element.append(this.labels.canvas, this.cube.element, this.strip.element);
    this.toggles = {
      cube: ctx.ui.viewToggle({ label: "Orientation cube", title: "The cube in the 3-D view's corner: drag it to turn the view, press a side to look from there (View aids)", value: this.saved.cube, order: 10, onChange: (v) => this.write({ cube: v }) }),
      labels: ctx.ui.viewToggle({ label: "Labels", title: "Point annotations' descriptions, at the sides (View aids)", value: this.saved.labels, order: 11, onChange: (v) => this.write({ labels: v }) }),
      graphics: ctx.ui.viewToggle({
        label: "Graphics",
        title: "Off hides the axis lines, the box, the scale bar, the cube, the bookmarks and every tool's shapes, for a clean view (View aids)",
        value: this.saved.hidden === undefined,
        order: 12,
        onChange: (v) => this.setGraphics(v),
      }),
    };
    // Labels off hides every name drawn in the views: the zoom boxes' and other plugins' shapes' too.
    ctx.views.setLabelsHidden?.(!this.saved.labels);
    this.offs.push(
      ctx.state.onChanged(() => {
        this.saved = readSaved(ctx.state.get());
        this.toggles.cube.set(this.saved.cube);
        this.toggles.labels.set(this.saved.labels);
        this.toggles.graphics.set(this.saved.hidden === undefined);
        this.ctx.views.setAllHidden(this.saved.hidden !== undefined);
        this.ctx.views.setLabelsHidden?.(!this.saved.labels);
        this.schedule();
      }),
      ctx.viewer.onRendered(() => this.schedule()),
      ctx.viewer.onStateChanged(() => this.schedule()),
      ctx.ui.screenshotOverlay((context, canvas) => {
        if (this.panelRect !== undefined) this.labels.paint(context, canvas, this.panelRect);
      }),
    );
    const resize = () => this.schedule();
    window.addEventListener("resize", resize);
    this.offs.push(() => window.removeEventListener("resize", resize));
    this.registerCommands();
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.tour.pause();
    this.mover.dispose();
    this.offs.splice(0).forEach((off) => off());
    this.faceCommands.splice(0).forEach((off) => off());
    this.bookmarkCommands.splice(0).forEach((off) => off());
    for (const toggle of Object.values(this.toggles)) toggle.dispose();
    this.ctx.views.setLabelsHidden?.(false);
    this.strip.dispose();
    this.overlay.dispose();
    this.style.remove();
  }

  // ------------------------------------------------------------- state

  private write(patch: Partial<Saved>): void {
    const next: Saved = { ...this.saved, ...patch };
    if (next.hidden === undefined) delete next.hidden;
    if (next.folded === undefined) delete next.folded;
    this.saved = next;
    this.ctx.state.set(next);
    this.schedule();
  }

  private part(key: string): unknown {
    return this.ctx.viewer.statePart ? this.ctx.viewer.statePart(key) : (this.ctx.viewer.getState() as Record<string, unknown>)[key];
  }

  /** Hides Neuroglancer's graphics and the aids (keeping what was on), or puts them back. */
  private setGraphics(shown: boolean): void {
    if (!shown && this.saved.hidden === undefined) {
      const before = graphicsNow((k) => this.part(k));
      // The state first, then the plugin's record: one undo step.
      this.ctx.viewer.patchState((ng) => void Object.assign(ng, graphicsOff()));
      this.write({ hidden: before });
    } else if (shown && this.saved.hidden !== undefined) {
      const before = this.saved.hidden;
      this.ctx.viewer.patchState((ng) => void Object.assign(ng, before));
      this.write({ hidden: undefined });
    }
    this.toggles.graphics.set(this.saved.hidden === undefined);
    this.ctx.views.setAllHidden(this.saved.hidden !== undefined);
  }

  // ---------------------------------------------------------- per frame

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      if (!this.disposed) this.place();
    });
  }

  /** The data's voxels along each global dimension, over all layers (none before one has loaded). */
  private sizes(): number[] {
    const { viewer } = this.ctx;
    const all = viewer.layers().map((l) => viewer.layerBounds?.(l.name)).filter((b) => b !== undefined);
    if (all.length === 0) return [];
    return all[0].lower.map((_v, i) => {
      const has = all.filter((b) => Number.isFinite(b.lower[i]) && Number.isFinite(b.upper[i]));
      return has.length === 0 ? Infinity : Math.max(...has.map((b) => b.upper[i])) - Math.min(...has.map((b) => b.lower[i]));
    });
  }

  /** Places and draws the aids over the 3-D view (the first, when there are several); the bookmarks over the last section when there is none. */
  private place(): void {
    const panels = this.ctx.viewer.panels();
    // A change of layout takes the views away for a moment: the aids stay as they are, and keep the focus.
    if (panels.length > 0) this.seen = performance.now();
    else if (performance.now() - this.seen < GONE_MS) return void setTimeout(() => this.schedule(), GONE_MS);
    const panel = panels.find((p) => p.kind === "3d");
    const axes = axesOf(this.part("dimensions"), this.part("displayDimensions"), () => this.sizes());
    this.setAxes(axes);
    this.syncBookmarkCommands();
    const base = this.overlay.element.getBoundingClientRect();
    const rect = panel?.element.getBoundingClientRect();
    const clean = this.saved.hidden !== undefined;
    this.placeStrip(clean ? undefined : (panel ?? panels[panels.length - 1]), base);
    if (panel === undefined || rect === undefined || clean) {
      this.panelRect = undefined;
      this.cube.element.hidden = true;
      this.labels.canvas.hidden = true;
      this.labels.clear();
      return;
    }
    this.panelRect = rect;
    const left = rect.left - base.left;
    const top = rect.top - base.top;
    // The cube: under Neuroglancer's buttons, when the view has room for it.
    const showCube = this.saved.cube && rect.width >= TINY.width && rect.height >= TINY.height;
    const size = rect.width >= ROOMY.width && rect.height >= ROOMY.height ? "large" : "small";
    const { block } = CUBE_SIZES[size];
    this.cube.element.hidden = !showCube;
    if (showCube) {
      this.cube.resize(size);
      this.cube.element.style.left = `${left + rect.width - EDGE - block}px`;
      this.cube.element.style.top = `${top + CUBE_TOP}px`;
      this.cube.update(this.orientation(), axes);
    }
    // The labels: over the whole panel.
    const canvas = this.labels.canvas;
    canvas.hidden = !this.saved.labels;
    if (this.saved.labels) {
      canvas.style.left = `${left}px`;
      canvas.style.top = `${top}px`;
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
      const cards = this.saved.bookmarks.length === 0 || this.saved.folded ? 0 : rect.height < COMPACT ? CARDS.names : CARDS.pictures;
      this.labels.update((p) => panel.project(p), rect.width, rect.height, {
        top: 64,
        rightTop: showCube ? CUBE_TOP + block + 8 : 64,
        bottom: BAR + 8 + cards,
      });
    } else this.labels.clear();
  }

  /** Whether the scene shows anything (asked for every frame: looked up when a layer changes). */
  private hasLayers(): boolean {
    const generation = this.ctx.viewer.layersGeneration?.();
    if (generation === undefined || generation !== this.layersAt.generation) this.layersAt = { generation, any: this.ctx.viewer.layers().length > 0 };
    return this.layersAt.any;
  }

  /** The bookmarks along a view's bottom left, or nowhere: with no view, or nothing in the scene to keep. */
  private placeStrip(panel: ViewPanelInfo | undefined, base: DOMRect): void {
    const { bookmarks, folded } = this.saved;
    const element = this.strip.element;
    const rect = panel?.element.getBoundingClientRect();
    const show = panel !== undefined && rect !== undefined && rect.width >= TINY.width && (bookmarks.length > 0 || this.hasLayers());
    element.hidden = !show;
    if (!show) return;
    const flat = panel.kind === "2d";
    element.classList.toggle("over-3d", !flat);
    const layout = this.part("layout") as { orthographicProjection?: boolean } | string | undefined;
    const scaleBar = this.part("showScaleBar") !== false && (flat || (typeof layout === "object" && layout.orthographicProjection === true));
    element.style.left = `${rect.left - base.left + EDGE}px`;
    element.style.bottom = `${base.bottom - rect.bottom + EDGE + (scaleBar ? SCALE_BAR : 0)}px`;
    const width = Math.max(0, rect.width - EDGE - (flat ? RIGHT_2D : RIGHT_3D));
    element.style.width = `${width}px`;
    this.strip.update({
      bookmarks,
      current: this.current === undefined ? undefined : { id: this.current, there: this.going?.id === this.current || this.standsAt(this.current) },
      playing: this.tour.playing,
      folded: folded === true,
      compact: rect.height < COMPACT,
      narrow: width < NARROW,
    });
  }

  // ------------------------------------------------------------- the cube

  private orientation() {
    return readQuat(this.part("projectionOrientation"));
  }

  /** The view turned with the cube as it is dragged, once a frame. */
  private drag(q: Quat): void {
    const first = this.dragTo === undefined;
    this.dragTo = q;
    if (!first) return;
    this.tour.pause();
    this.mover.stop();
    requestAnimationFrame(() => {
      const to = this.dragTo;
      this.dragTo = undefined;
      if (to !== undefined) this.ctx.viewer.patchState((ng) => void (ng.projectionOrientation = to));
    });
  }

  /** A scroll over the cube (with Ctrl, a zoom) does what it does anywhere else on the view. */
  private wheelBelow(e: WheelEvent): void {
    const panel = this.ctx.viewer.panels().find((p) => p.kind === "3d");
    panel?.element.dispatchEvent(new WheelEvent("wheel", e));
  }

  private lookFrom(target: Vec3): Promise<boolean> {
    this.tour.pause();
    return this.mover.to({ projectionOrientation: lookingFrom(target, this.axes) }, TURN_MS);
  }

  /** A quarter turn of the object as seen, from where the view is turning to (else is). */
  private turn(how: QuarterTurn): Promise<boolean> {
    // Clicked again while turning: on from where the turn was going, so turns add up to whole quarters.
    const going = this.mover.target?.projectionOrientation;
    const from = going !== undefined ? readQuat(going) : this.orientation();
    this.tour.pause();
    return this.mover.to({ projectionOrientation: quarterTurn(from, how) }, TURN_MS);
  }

  private realign(): Promise<boolean> {
    this.tour.pause();
    const view = nearestStandard(this.orientation(), this.axes);
    return this.mover.to({ projectionOrientation: view.orientation }, TURN_MS);
  }

  /** Keeps the axes, and the commands that look from each face (named by them). */
  private setAxes(axes: Axes): void {
    this.axes = axes;
    const key = JSON.stringify(axes.words);
    if (key === this.axesKey) return;
    this.axesKey = key;
    this.faceCommands.splice(0).forEach((off) => off());
    FACES.forEach((face, i) => {
      this.faceCommands.push(
        this.ctx.commands.register(`viewAids.from.${i}`, () => this.lookFrom(face), {
          title: `3-D view: look from ${targetWords(face, axes)} (${targetLetters(face, axes)})`,
          group: "View",
        }),
      );
    });
  }

  // ---------------------------------------------------------- bookmarks

  /** Changes a bookmark; with `quiet`, as part of the undo step before (its picture, when that arrives). */
  private edit(id: string, patch: Partial<Bookmark>, quiet = false): void {
    if (!this.saved.bookmarks.some((b) => b.id === id)) return;
    const position = this.part("position");
    if (quiet && Array.isArray(position)) this.ctx.viewer.setPosition(position as number[], { quiet: true });
    this.write({
      bookmarks: this.saved.bookmarks.map((b) => {
        if (b.id !== id) return b;
        const next = { ...b, ...patch };
        if (next.layers === undefined) delete next.layers;
        if (next.thumbnail === undefined) delete next.thumbnail;
        return next;
      }),
    });
  }

  /** Keeps the view as it is: at once, its picture when what it shows has loaded. */
  private async keep(): Promise<void> {
    // Where the views are now, not where a move under way was taking them.
    this.tour.pause();
    this.mover.stop();
    const camera = cameraNow(this.ctx);
    const bookmark: Bookmark = { id: crypto.randomUUID().slice(0, 8), name: nextName(this.saved.bookmarks), camera };
    this.current = bookmark.id;
    this.write({ bookmarks: [...this.saved.bookmarks, bookmark] });
    if (this.strip.element.hidden) this.ctx.ui.toast(`Kept as “${bookmark.name}”.`);
    await this.picture(bookmark.id, camera);
  }

  private async replace(id: string): Promise<void> {
    this.tour.pause();
    this.mover.stop();
    const camera = cameraNow(this.ctx);
    const layers = this.saved.bookmarks.find((b) => b.id === id)?.layers;
    this.current = id;
    this.edit(id, { camera, thumbnail: undefined, ...(layers ? { layers: layersShown(this.part("layers")) } : {}) });
    await this.picture(id, camera);
  }

  /** Takes a bookmark's picture, unless the views have moved from it before it could be taken. */
  private async picture(id: string, camera: Camera): Promise<void> {
    const thumbnail = await this.ctx.viewer.thumbnail?.(THUMB.width, THUMB.height, "any").catch(() => undefined);
    const b = this.saved.bookmarks.find((x) => x.id === id);
    if (this.disposed || thumbnail === undefined || b === undefined || b.thumbnail !== undefined || !atCamera(cameraNow(this.ctx), camera) || !atCamera(b.camera, camera)) return;
    this.edit(id, { thumbnail }, true);
  }

  private remove(id: string): void {
    if (this.current === id) this.current = undefined;
    this.write({ bookmarks: this.saved.bookmarks.filter((b) => b.id !== id) });
  }

  /** Whether the views stand at a bookmark. */
  private standsAt(id: string): boolean {
    const b = this.saved.bookmarks.find((x) => x.id === id);
    return b !== undefined && atCamera(cameraNow(this.ctx), b.camera);
  }

  /** Goes to a bookmark; `quiet`: as part of the undo step before (a tour's moves after its first). */
  private async go(id: string, ms: number, quiet = false): Promise<boolean> {
    const b = this.saved.bookmarks.find((x) => x.id === id);
    if (b === undefined) return false;
    this.current = id;
    const going = (this.going = { id });
    this.schedule();
    const { layers } = b;
    const arrived = await this.mover.to(b.camera, ms, { quiet, withState: layers && ((ng) => showLayers(ng.layers, layers)) });
    if (this.going === going) this.going = undefined;
    this.schedule();
    // One kept without a picture (the views moved on before it was drawn) gets it now.
    if (arrived && b.thumbnail === undefined) void this.picture(id, b.camera);
    return arrived;
  }

  private press(id: string): Promise<boolean> {
    this.tour.pause();
    return this.go(id, FLY_MS);
  }

  private step(by: number): void {
    const list = this.saved.bookmarks;
    if (list.length === 0) return this.ctx.ui.toast(NONE);
    const at = list.findIndex((b) => b.id === this.current);
    const next = at < 0 ? (by > 0 ? 0 : list.length - 1) : (at + by + list.length) % list.length;
    void this.press(list[next].id);
  }

  /** Plays the bookmarks from where the views are, or pauses. */
  private playPause(): void {
    if (this.tour.playing) {
      this.tour.pause();
      return this.mover.stop();
    }
    if (this.saved.bookmarks.length < 2) return this.ctx.ui.toast("Keep two views or more to play them.");
    void this.tour.play();
  }

  /** A command to go to each bookmark, by name. */
  private syncBookmarkCommands(): void {
    const key = JSON.stringify(this.saved.bookmarks.map((b) => [b.id, b.name]));
    if (key === this.bookmarksKey) return;
    this.bookmarksKey = key;
    this.bookmarkCommands.splice(0).forEach((off) => off());
    this.saved.bookmarks.forEach((b, i) => {
      this.bookmarkCommands.push(this.ctx.commands.register(`viewAids.go.${b.id}`, () => this.press(b.id), { title: `Go to bookmark ${i + 1}: ${b.name}`, group: "Bookmarks" }));
    });
  }

  /** Asks which bookmark (by name) for a command; undefined when there are none or it was cancelled. */
  private async chooseBookmark(title: string, extra: Record<string, { type: "string"; title: string }> = {}): Promise<{ bookmark: Bookmark; answer: Record<string, string> } | undefined> {
    const list = this.saved.bookmarks;
    if (list.length === 0) {
      this.ctx.ui.toast(NONE);
      return undefined;
    }
    const names = list.map((b, i) => `${i + 1}: ${b.name}`);
    const current = list.findIndex((b) => b.id === this.current);
    const answer = await this.ctx.ui.form<Record<string, string>>(
      title,
      { type: "object", properties: { bookmark: { type: "string", title: "Bookmark", enum: names }, ...extra }, required: ["bookmark", ...Object.keys(extra)] },
      { bookmark: names[Math.max(0, current)] },
    );
    const index = answer === undefined ? -1 : names.indexOf(answer.bookmark);
    return index < 0 ? undefined : { bookmark: list[index], answer: answer! };
  }

  // ----------------------------------------------------------- commands

  private registerCommands(): void {
    const { commands } = this.ctx;
    this.offs.push(
      commands.register("viewAids.realign", () => this.realign()),
      commands.register("viewAids.cube", () => this.write({ cube: !this.saved.cube })),
      commands.register("viewAids.labels", () => this.write({ labels: !this.saved.labels })),
      commands.register("viewAids.graphics", () => this.setGraphics(this.saved.hidden !== undefined)),
      commands.register("viewAids.bookmark", () => this.keep()),
      commands.register("viewAids.play", () => this.playPause()),
      commands.register("viewAids.next", () => this.step(1)),
      commands.register("viewAids.previous", () => this.step(-1)),
      commands.register("viewAids.rename", async () => {
        const chosen = await this.chooseBookmark("Rename a bookmark", { name: { type: "string", title: "New name" } });
        const name = chosen?.answer.name?.trim();
        if (chosen && name) this.edit(chosen.bookmark.id, { name });
      }),
      commands.register("viewAids.delete", async () => {
        const chosen = await this.chooseBookmark("Delete a bookmark");
        if (chosen) this.remove(chosen.bookmark.id);
      }),
    );
  }
}

let aids: ViewAids | undefined;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    aids = new ViewAids(ctx);
  },
  deactivate() {
    aids?.dispose();
    aids = undefined;
  },
};
