/**
 * The filters plugin: the Filters panel, which shows an image filtered as
 * it is viewed: a pipeline of steps (pipeline.ts) over an image layer, run by
 * chunkmirage's browser engine (the platform's `workspace.computed`).
 *
 * The panel starts from what a person wants (purposes.ts): a picture for
 * each, of what is at the views' centre (previews.ts).  Pressing one adds
 * the filtered view over the image, and pressing another changes that view;
 * its settings act on it at once.  Before and after are compared in the
 * views (compare.ts).  Own steps has the whole pipeline.  The layer's source
 * carries the pipeline, so its link works in any browser that can read the
 * image.
 *
 * The panel is built the way every panel is (plugins/README.md, "Building a
 * panel"): the SDK's controls, drawn once and then kept up to date in place,
 * so a change of state never closes a select or takes a value from under
 * the person typing it.
 */
import type { Json, LayerTransform, PlatformContext, PluginModule, SharedBox } from "@ngplatform/sdk";
import { button, card, checkbox, el, emptyState, field, icon, iconButton, info, numberInput, region, runsOn, select, slider, statusLine, toggle } from "@ngplatform/sdk/dom";
import { mmText } from "@ngplatform/sdk/format";
import { globalSpace } from "@ngplatform/sdk/space";
import { boxPicker } from "@ngplatform/sdk/boxes";
import { lengthsOf, readWithin, type Within, withinOf } from "./box.js";
import { Compare } from "./compare.js";
import { FILTERS_PANEL } from "./manifest.js";
import {
  blankSetting,
  CHUNK,
  describe,
  LIMITS,
  makesLabels,
  MINIMA,
  newStep,
  opsOf,
  OWN_CODE,
  readSteps,
  type SavedFilters,
  type Step,
  STEP_KINDS,
  type StepKind,
  stepsOf,
} from "./pipeline.js";
import { paint, percentiles, rangeOf } from "./preview.js";
import { type Patch, Previews } from "./previews.js";
import { firstStep, type Purpose, PURPOSES, purposeOf } from "./purposes.js";

/** A layer's source as the engine reads it, for comparing: no scheme prefix, pipeline or trailing slash. */
const bareSource = (s: string) =>
  s
    .replace(/\|.*$/, "")
    .replace(/^(zarr3?|zarr2|n5|ome-zarr):\/\//, "")
    .replace(/\/+$/, "");

/** A layer specification's source URL. */
function urlOf(spec: unknown): string | undefined {
  const s = (spec as { source?: unknown } | undefined)?.source;
  return typeof s === "string" ? s : typeof (s as { url?: unknown })?.url === "string" ? (s as { url: string }).url : undefined;
}

/** Whether a layer's source is an image the platform computes (a filtered view, or a warp). */
const computedSource = (source: string | undefined) => source !== undefined && source.includes("/virtual/ngp/");

/**
 * Why an image layer cannot be filtered, from its source's axes (as
 * `layerTransform` gives them); undefined when it can.  chunkmirage filters
 * a 3-D image: it reads the first channel and time point of anything more,
 * and refuses an image without z, y and x.  An axis one voxel long does not
 * count.
 */
export function unfilterable(t: Pick<LayerTransform, "input"> | undefined): string | undefined {
  if (t === undefined) return "still loading";
  const { names, units, bounds } = t.input;
  const extent = (i: number) => (bounds === undefined ? Number.POSITIVE_INFINITY : Math.round(bounds.upper[i] - bounds.lower[i]));
  const spatial = (i: number) => units[i] === "m" || /^[xyz]$/.test(names[i]);
  for (let i = 0; i < names.length; i++) {
    if (spatial(i) || extent(i) <= 1) continue;
    const n = extent(i);
    const known = Number.isFinite(n);
    if (units[i] === "s" || names[i].replace(/['^]$/, "") === "t") return known ? `a time series of ${n}` : "a time series";
    return known ? `${n} channels` : "channels";
  }
  if (names.filter((_, i) => spatial(i) && extent(i) > 1).length < 3) return "2-D";
  return undefined;
}

/** Which way a pipeline's result is shown: as the image is (its values kept), in a range of its own, or as labels. */
function lookOf(steps: readonly Step[]): "image" | "labels" | "own" {
  if (makesLabels([...steps])) return "labels";
  const last = steps.at(-1);
  if (last?.kind === "python") return "image";
  return steps.every((s) => s.kind === "gaussian" || s.kind === "mean" || s.kind === "median" || s.kind === "sharpen") ? "image" : "own";
}

/**
 * How a filtered layer is first shown, from its steps and the image's
 * layer specification: undefined for labels and masks (segmentations, as
 * Neuroglancer shows them).  Steps that keep the image's values, and Python
 * that returns an image, take its shader and range; vesselness is 0 to 1; a
 * difference of Gaussians is uint8, 128 where nothing changes; edge
 * strength and what is left of the background take `range`, from the
 * preview, or a share of the image's.  (Float32 results would otherwise show in the range 0 to 1:
 * white.)  Opaque: over its image at Neuroglancer's opacity of 0.5, half of
 * what shows would still be the image.
 */
export function displayOf(steps: Step[], image: Record<string, unknown> | undefined, range?: [number, number]): Record<string, unknown> | undefined {
  const look = lookOf(steps);
  if (look === "labels") return undefined;
  if (look === "own") {
    const last = steps.at(-1)?.kind;
    // With no preview to go by, a share of the range the image is shown in.
    const [from, to] = shownRange(image) ?? [Number.NaN, Number.NaN];
    const guess = Number.isFinite(to - from) ? (last === "edges" ? [0, (to - from) / 4] : last === "flatten" ? [(from - to) / 2, (to - from) / 2] : undefined) : undefined;
    const own = last === "frangi" ? [0, 0.3] : last === "dog" ? [64, 192] : (range ?? guess);
    return { opacity: 1, ...(own === undefined ? {} : { shaderControls: { normalized: { range: own } } }) };
  }
  const kept: Record<string, unknown> = { opacity: 1 };
  for (const key of ["shader", "shaderControls"]) if (image?.[key] !== undefined) kept[key] = structuredClone(image[key]);
  return kept;
}

/** The range an image layer shows from black to white (its `normalized` control, else its shader's), when it says. */
export function shownRange(spec: Record<string, unknown> | undefined): [number, number] | undefined {
  const set = (spec?.shaderControls as { normalized?: { range?: unknown } } | undefined)?.normalized?.range;
  const said = Array.isArray(set) ? set : /\brange\s*=\s*\[\s*([^,\]]+),\s*([^\]]+)\]/.exec(String(spec?.shader ?? ""))?.slice(1, 3);
  const [from, to] = (said ?? []).map(Number);
  return Number.isFinite(from) && Number.isFinite(to) && from !== to ? [from, to] : undefined;
}

/** `name`, or "name 2", "name 3"… : the first not in `taken`. */
export function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) if (!taken.includes(`${name} ${n}`)) return `${name} ${n}`;
}

/** The steps a panel shows: settings that sliders set filled in (an older link may have left them empty). */
function filled(steps: Step[]): Step[] {
  return steps.map((s) => {
    const d = newStep(s.kind);
    const or = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
    return { ...s, sigma: or(s.sigma, d.sigma), radius: or(s.radius, d.radius), sigmaLow: or(s.sigmaLow, d.sigmaLow), sigmaHigh: or(s.sigmaHigh, d.sigmaHigh) };
  });
}

/** A filtered layer of the scene that this panel can edit. */
interface FilteredView {
  name: string;
  /** Its source's address, which changes with its steps. */
  url: string;
  visible: boolean;
  labels: boolean;
  steps: Step[];
  /** The part of the image it is kept to; none: all of it. */
  within?: Within;
  /** The image layer it filters, while that is in the scene. */
  image?: string;
}

/**
 * The outline grey the platform gives a layer it adds once that has loaded
 * (src/core/view_defaults.ts).  Given at once here: a filtered layer takes
 * a while to load, and the colour coming late would be an undo step of its own.
 */
const OUTLINE = "#666666";

const STYLE = `
.filters-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-3); }
.filters-tile { display: grid; grid-template-rows: auto 1fr; padding: 0; border: 1px solid var(--line); border-radius: var(--r); background: var(--ink-0); color: var(--text); font: var(--fs-caption)/1.25 var(--ui); cursor: pointer; text-align: center; }
.filters-tile:hover { border-color: var(--line-hover); }
.filters-tile > .filters-pic { display: grid; place-items: center; aspect-ratio: 1; overflow: hidden; color: var(--faint); }
.filters-tile canvas { display: block; width: 100%; height: 100%; object-fit: contain; }
.filters-tile canvas[hidden] { display: none; }
.filters-note { display: grid; padding: var(--sp-2); }
.filters-note svg { width: var(--icon); height: var(--icon); }
.filters-tile > .filters-label { display: grid; place-items: center; min-height: 24px; padding: 0 var(--sp-1); border-top: 1px solid var(--line); }
.filters-tile[aria-pressed="true"] { border-color: var(--text); outline: 1px solid var(--text); }
.filters-tile[aria-pressed="true"] > .filters-label { background: var(--accent); color: var(--accent-ink); }
.filters-tile:focus-visible { outline: 1px solid var(--focus); outline-offset: 2px; }
.filters-says { display: grid; align-items: center; min-height: var(--ctl-h); }
.filters-where { display: flex; align-items: center; gap: var(--sp-1); }
`;

/** A picture of the panel: the image as it is, a purpose, or one's own steps. */
interface Tile {
  element: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  note: HTMLElement;
  /** What its picture was made from (the patch and the step), so nothing is made twice. */
  made: string;
}

/** Whether the panel is in sight, told as it changes; always, where the browser cannot say. */
function watchSight(host: HTMLElement, tell: (seen: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    tell(true);
    return () => {};
  }
  const observer = new IntersectionObserver((entries) => tell(entries.at(-1)!.isIntersecting));
  observer.observe(host);
  return () => observer.disconnect();
}

/** What the engine says it is doing, in the panel's words. */
const plainStatus = (s: string) => (/^(Loading Python|Opening the data, and loading Python)/.test(s) ? "Loading Python (once a visit)…" : s);

/** Why a piece failed: of a Python traceback, the error and the line of one's own code it is at. */
export function plainFailure(message: string): string {
  const text = message.trim();
  if (!text.includes("Traceback (most recent call last)")) return text;
  const line = [...text.matchAll(/File "<python op>", line (\d+)/g)].at(-1)?.[1];
  const error = text.split("\n").at(-1)!.trim();
  return line === undefined ? error : `${error} (line ${line} of the code)`;
}

class Filters {
  /** The image filtered: the one chosen while it can be, else the first that can. */
  image = "";
  /** The image chosen (here, in the workspace, or by the layer selected), kept while it loads or is away. */
  private chosen = "";
  steps: Step[] = [newStep()];
  /** Each purpose's step as last set here, for when it is pressed again. */
  private readonly tuned = new Map<string, Step>();
  /** Own steps was pressed: the pipeline is shown as steps. */
  private ownSteps = false;
  /** What went wrong with the last change, until the steps change. */
  private problem = "";
  /** The image layers that can be filtered, and those that cannot with why. */
  private images: string[] = [];
  private skipped: [string, string][] = [];
  /** The filtered layers of the scene, as last looked at. */
  private views: FilteredView[] = [];
  /** The filtered layer the panel shows and changes. */
  target: string | undefined;
  /** The part of the image filtered: a box's; none: all of it. */
  within: Within | undefined;
  /** The address of the layer whose steps the panel shows. */
  private shownUrl: string | undefined;
  private selected: string | undefined;
  /** An image was chosen in the panel since: the layer selected does not say what is shown. */
  private chosenHere = false;
  private tracing = 0;
  private readonly pipelines = new Map<string, Promise<{ steps: Step[]; source: string; within?: Within } | undefined>>();
  private sync?: () => void;
  /** A setting being tried (a slider dragged): its picture only. */
  private tryOut: (step: Step) => void = () => {};
  /** The patch now shown: where a mask starts, and the ranges of what does not keep the image's values. */
  private patch: () => Patch | undefined = () => undefined;
  private rangeFor: (image: string, step: Step) => Promise<[number, number] | undefined> = async () => undefined;
  /** The range last given to a filtered layer from its preview: replaced with the next, unless the person changed it. */
  private given: string | undefined;
  /** What was last kept in the workspace, as JSON. */
  private kept = "";
  /** Adds and updates under way, one after another, for tests to wait on. */
  pending: Promise<void> = Promise.resolve();
  private asked = 0;
  private working = 0;

  constructor(private readonly ctx: PlatformContext) {
    ctx.subscriptions.push(ctx.viewer.onLayersChanged(() => this.refresh()));
    ctx.subscriptions.push(ctx.workspace.onChanged(() => this.follow()));
    // The engine's status changes with every chunk: only the status line follows it.
    ctx.subscriptions.push(ctx.workspace.computed.onChanged(() => this.sync?.()));
    // The steps are kept in the workspace (and its link); undo, redo or another link brings others.
    ctx.subscriptions.push(ctx.state.onChanged(() => this.load()));
    this.load();
    this.follow();
    this.refresh();
  }

  /** The image and steps kept in the workspace, if they differ from the panel's. */
  private load(): void {
    const saved = this.ctx.state.get<SavedFilters>();
    const json = JSON.stringify(saved ?? null);
    if (json === this.kept) return;
    this.kept = json;
    const steps = readSteps(saved?.steps);
    if (steps === undefined) return;
    this.show(steps);
    if (typeof saved?.image === "string") this.chosen = saved.image;
    // A filtered layer's own steps come before those kept beside it.
    this.shownUrl = undefined;
    this.pick();
    this.within = readWithin(saved?.within);
    this.aim();
  }

  /** Keeps the panel's image and steps in the workspace, after a change. */
  private save(image = this.image, steps = this.steps, within = this.within): void {
    const saved: SavedFilters = { image, steps: steps.map((s) => ({ ...s })), ...(within ? { within } : {}) };
    // NaN (an empty setting) is kept as null, which JSON can hold.
    const json = JSON.stringify(saved, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? null : v));
    if (json === this.kept) return;
    this.kept = json;
    this.ctx.state.set(JSON.parse(json));
  }

  /** Steps read from the workspace or a filtered layer, in the panel; written nowhere. */
  private show(steps: Step[]): void {
    this.steps = filled(steps);
    this.remember();
  }

  /** Keeps the filter to a box drawn in the scene (a copy of it), or takes it to the whole image again. */
  keepTo(box: SharedBox | undefined): void {
    if (box === undefined) this.within = undefined;
    else {
      const found = withinOf(box, this.ctx.viewer.layerTransform(this.image), globalSpace({ dimensions: (this.ctx.viewer.getState() as Json).dimensions } as Json));
      if (typeof found === "string") return void this.ctx.ui.toast(found, "error");
      this.within = found.within;
      if (found.turned) this.ctx.ui.toast("The box is turned. A filter is kept to a box along the image, so this is the box round it.");
    }
    this.changed();
  }

  /** Keeps a purpose's settings for when it is pressed again. */
  private remember(): void {
    const purpose = purposeOf(this.steps);
    if (purpose !== undefined && !blankSetting(this.steps[0])) this.tuned.set(purpose.id, { ...this.steps[0] });
  }

  /** After an edit of the steps: the view follows, or with none yet the steps are kept. */
  changed(): void {
    this.problem = "";
    this.remember();
    if (this.target === undefined) this.save();
    else void this.run();
    this.sync?.();
  }

  /** The image layers, those that can be filtered offered; viewing writes nothing. */
  private refresh(): void {
    const images: string[] = [];
    const skipped: [string, string][] = [];
    for (const l of this.ctx.viewer.layers()) {
      if (l.type !== "image" || this.sourceOf(l.name) === undefined) continue;
      const t = this.ctx.viewer.layerTransform(l.name);
      const why = unfilterable(t);
      if (why === undefined) images.push(l.name);
      // One still loading is offered once it has loaded, not listed meanwhile.
      else if (t !== undefined) skipped.push([l.name, why]);
    }
    this.images = images;
    this.skipped = skipped;
    this.pick();
    void this.trace();
    this.sync?.();
  }

  private pick(): void {
    const before = this.image;
    this.image = this.images.includes(this.chosen) ? this.chosen : (this.images[0] ?? "");
    // A box is a part of one image.
    if (before !== "" && this.image !== before) this.within = undefined;
  }

  /** The layer whose source a filtered pipeline reads. */
  private imageOf(source: string): string | undefined {
    return this.ctx.viewer
      .layers()
      .map((l) => l.name)
      .find((l) => {
        const s = this.sourceOf(l);
        return s !== undefined && bareSource(s) === bareSource(source);
      });
  }

  /** The steps a filtered layer's address carries, and the image's; undefined when it is not one this panel makes. */
  private pipelineAt(url: string): Promise<{ steps: Step[]; source: string; within?: Within } | undefined> {
    let found = this.pipelines.get(url);
    if (found === undefined) {
      found = this.ctx.workspace.computed.pipelineOf(url).then(
        (spec) => {
          const steps = stepsOf(spec?.ops);
          return spec === undefined || steps === undefined ? undefined : { steps, source: spec.source, within: readWithin(spec.within) };
        },
        () => undefined,
      );
      this.pipelines.set(url, found);
      // Every setting tried has its own address: the last ones are enough.
      while (this.pipelines.size > 32) this.pipelines.delete(this.pipelines.keys().next().value!);
    }
    return found;
  }

  /** Finds the scene's filtered layers and their steps, then which of them the panel shows. */
  private async trace(): Promise<void> {
    const asked = ++this.tracing;
    const layers = this.ctx.viewer.layers().map((l) => ({ ...l, url: this.sourceOf(l.name) }));
    const found = await Promise.all(
      layers.map(async ({ name, type, visible, url }): Promise<FilteredView | undefined> => {
        if (url === undefined || !computedSource(url)) return undefined;
        const p = await this.pipelineAt(url);
        return p && { name, url, visible, labels: type === "segmentation", steps: p.steps, within: p.within, image: this.imageOf(p.source) };
      }),
    );
    if (asked !== this.tracing) return;
    this.views = found.filter((v) => v !== undefined);
    this.aim();
  }

  /**
   * The filtered layer the panel shows: the one selected, else the last one
   * showing over the image chosen.  Its steps are read into the panel (and
   * written nowhere) when it is another one, or was changed elsewhere (an
   * undo), but not over a change made here that is still being applied.
   */
  private aim(): void {
    if (this.working === 0) {
      const chosen = this.chosenHere ? undefined : this.views.find((v) => v.name === this.selected);
      if (chosen?.image !== undefined) this.chosen = chosen.image;
      this.pick();
      const view = chosen ?? this.views.findLast((v) => v.visible && v.image === this.image);
      this.target = view?.name;
      if (view !== undefined && view.url !== this.shownUrl) {
        this.show(view.steps);
        this.within = view.within;
        this.problem = "";
      }
      if (view?.url !== this.shownUrl) this.ownSteps = false;
      this.shownUrl = view?.url;
    }
    this.sync?.();
  }

  /** Follows the selected layer: a filtered one is shown and changed here, an image is the one filtered. */
  private follow(): void {
    const name = this.ctx.workspace.selectedLayer();
    if (name === this.selected) return;
    const first = this.selected === undefined;
    this.selected = name;
    this.chosenHere = false;
    const image = name !== undefined && !computedSource(this.sourceOf(name)) && this.ctx.viewer.layers().some((l) => l.name === name && l.type === "image");
    // As a scene opens, the image its link names comes before the layer it has selected.
    if (image && !(first && this.chosen !== "")) this.chosen = name;
    this.pick();
    this.aim();
  }

  private sourceOf(layer: string): string | undefined {
    return urlOf(this.ctx.viewer.layerSpec(layer));
  }

  /** The filtered layers showing over the image, for before and after. */
  private overImage(): string[] {
    return this.views.filter((v) => v.visible && v.image === this.image).map((v) => v.name);
  }

  // --------------------------------------------------------- what is done

  /** A purpose's picture pressed: its filter over the image, in the view there is or a new one. */
  choose(purpose: Purpose): void {
    this.ownSteps = false;
    if (this.target !== undefined && purposeOf(this.steps) === purpose) return void this.sync?.();
    const tuned = this.tuned.get(purpose.id);
    this.steps = [tuned === undefined ? firstStep(purpose, this.patch()?.split) : { ...tuned }];
    this.problem = "";
    void this.run();
    this.sync?.();
  }

  /** The image as it is again: the filtered layer taken away (one step to undo). */
  clear(): void {
    this.ownSteps = false;
    this.problem = "";
    // An update still waiting is not wanted any more.
    this.asked++;
    const name = this.target;
    if (name !== undefined) {
      const image = this.image;
      this.target = undefined;
      this.ctx.workspace.removeLayer(name);
      this.ctx.workspace.selectLayer(image);
    }
    this.sync?.();
  }

  /**
   * Shows the steps in the views: in the filtered layer the panel shows, as
   * one undo step, or as a new layer (`add`, or when there is none).  The
   * image and steps are taken when it is asked, so a change made while the
   * address is worked out does not name or show the layer from another
   * image; of several changes waiting only the last is made.
   */
  run(add = false): Promise<void> {
    const image = this.image;
    const steps = this.steps.map((s) => ({ ...s }));
    const { within } = this;
    const source = this.sourceOf(image);
    if (source === undefined || steps.length === 0) return this.pending;
    const missing = steps.findIndex((s) => blankSetting(s));
    if (missing !== -1) {
      this.problem = steps.length === 1 ? "A setting is empty." : `Step ${missing + 1} has an empty setting.`;
      this.sync?.();
      return this.pending;
    }
    const original = this.ctx.viewer.layerSpec(image) as Record<string, unknown> | undefined;
    const asked = ++this.asked;
    this.working++;
    this.pending = this.pending.then(async () => {
      try {
        if (!add && asked !== this.asked) return;
        const range = steps.length === 1 ? await this.rangeFor(image, steps[0]) : undefined;
        const url = await this.ctx.workspace.computed.url({ source, ops: opsOf(steps), chunk: CHUNK, ...(within ? { within } : {}) });
        const name = `${image} (${steps.map(describe).join(", ")}${within ? ", in a box" : ""})`;
        // The layer as it is now: it may have been taken away meanwhile.
        const into = add || this.target === undefined || this.ctx.viewer.layerSpec(this.target) === undefined ? undefined : this.target;
        this.target = this.place(into, { url, name, image, steps, look: displayOf(steps, original, range) });
        this.shownUrl = this.sourceOf(this.target);
        this.selected = this.ctx.workspace.selectedLayer();
        this.chosenHere = false;
        // With the layer: one undo step for both.
        this.save(image, steps, within);
        this.problem = "";
      } catch (e) {
        this.problem = `Could not filter ${image}: ${(e as Error).message}`;
      } finally {
        this.working--;
      }
      await this.trace();
    });
    return this.pending;
  }

  /**
   * Puts the filtered image in the scene, in layer `into` or a new one, and
   * returns its name.  An image goes right over the one it filters (under
   * what lies over that one), and other filtered images of it are hidden:
   * each would cover the last.  A layer changed in place keeps how it is
   * shown when the result is of the same kind.
   */
  private place(into: string | undefined, what: { url: string; name: string; image: string; steps: Step[]; look: Record<string, unknown> | undefined }): string {
    const { workspace, viewer } = this.ctx;
    const labels = what.look === undefined;
    let layer = into;
    if (into === undefined) {
      const id = workspace.addDataset({ source: what.url, name: what.name, kind: labels ? "segmentation" : "image" });
      // The name may have been made unique ("… 2"): the layer just added, not an older one.
      layer = workspace.sceneDatasets().find((d) => d.id === id)?.layers.at(-1)?.name ?? what.name;
    }
    const others = viewer
      .layers()
      .map((l) => l.name)
      .filter((n) => n !== layer);
    const name = into === undefined ? layer! : uniqueName(what.name, others);
    const siblings = this.views.filter((v) => v.image === what.image && v.name !== layer);
    const before = this.views.find((v) => v.name === into);
    viewer.patchState(
      (ng) => {
        const state = ng as { layers?: Record<string, unknown>[]; selectedLayer?: { layer?: string } };
        const layers = state.layers ?? [];
        const at = layers.findIndex((l) => l.name === layer);
        if (at === -1) return;
        const spec = layers[at];
        if (into !== undefined) {
          const { source } = spec;
          spec.source = source !== null && typeof source === "object" && !Array.isArray(source) ? { ...(source as object), url: what.url } : what.url;
          spec.type = labels ? "segmentation" : "image";
          spec.name = name;
          if (state.selectedLayer?.layer === into) state.selectedLayer.layer = name;
        }
        delete spec.visible;
        spec.annotationColor ??= OUTLINE;
        const range = JSON.stringify((spec.shaderControls as { normalized?: { range?: unknown } } | undefined)?.normalized?.range);
        const same = before !== undefined && lookOf(before.steps) === lookOf(what.steps) && (lookOf(what.steps) !== "own" || (before.steps.at(-1)!.kind === what.steps.at(-1)!.kind && range !== this.given));
        if (!same) {
          for (const key of ["shader", "shaderControls", "opacity", "blend"]) delete spec[key];
          if (what.look !== undefined) Object.assign(spec, structuredClone(what.look));
          this.given = JSON.stringify((what.look?.shaderControls as { normalized?: { range?: unknown } } | undefined)?.normalized?.range);
        }
        if (labels) return;
        for (const s of siblings) {
          const other = layers.find((l) => l.name === s.name);
          if (!s.labels && other !== undefined) other.visible = false;
        }
        layers.splice(at, 1);
        const under = Math.max(...[what.image, ...siblings.filter((s) => !s.labels).map((s) => s.name)].map((n) => layers.findIndex((l) => l.name === n)));
        layers.splice(under === -1 ? layers.length : under + 1, 0, spec);
      },
      { quiet: into === undefined },
    );
    return name;
  }

  /** Shows the panel's filtered layer again, hidden in the Layers panel or by another. */
  private reveal(): void {
    const view = this.views.find((v) => v.name === this.target);
    if (view === undefined) return;
    const covers = this.views.filter((v) => v !== view && v.image === view.image && !v.labels && !view.labels).map((v) => v.name);
    this.ctx.viewer.patchState((ng) => {
      for (const l of (ng as { layers?: Record<string, unknown>[] }).layers ?? []) {
        if (l.name === view.name) delete l.visible;
        else if (covers.includes(String(l.name))) l.visible = false;
      }
    });
  }

  // ----------------------------------------------------------- the panel

  /** A step's card: its filter, a remove button, and its settings, drawn again only when its filter changes. */
  private stepCard(i: number): { element: HTMLElement; sync(): void } {
    const step = () => this.steps[i];
    const badge = el("span");
    const kind = select(STEP_KINDS, step().kind, (v) => ((this.steps[i] = newStep(v as StepKind)), this.changed()), "Filter");
    const remove = iconButton("close", "Remove this step", () => {
      this.steps.splice(i, 1);
      this.changed();
    });
    const setters: (() => void)[] = [];
    const settings = region((k: StepKind) => {
      setters.length = 0;
      return this.settings(k, step, setters);
    });
    const element = card(`filters.step.${i}`, `Step ${i + 1}`, { open: true, badge }, el("div", { class: "row" }, field("Filter", kind), remove), settings);
    return {
      element,
      sync: () => {
        const s = step();
        badge.textContent = describe(s);
        kind.set(s.kind);
        remove.disabled = this.steps.length === 1;
        settings.update(s.kind);
        setters.forEach((set) => set());
      },
    };
  }

  /** The settings of a step of kind `k`; each control's way to show the step's value goes in `setters`. */
  private settings(k: StepKind, step: () => Step, setters: (() => void)[]): HTMLElement[] {
    const size = (label: string, key: "sigma" | "radius" | "sigmaLow" | "sigmaHigh" | "amount", min: number, max: number, stepBy: number, unit: string | undefined = "voxels") => {
      const control = slider(step()[key], {
        min,
        max,
        step: stepBy,
        unit,
        label,
        // Its picture follows the slider; the view, once it is let go.
        oninput: (v) => this.tryOut({ ...step(), [key]: v }),
        onchange: (v) => ((step()[key] = v), this.changed()),
      });
      setters.push(() => control.set(step()[key]));
      return field(label, control);
    };
    switch (k) {
      case "sharpen":
        return [size("Strength", "amount", MINIMA.amount, LIMITS.amount, 0.1, "times"), size("Size of the detail (sigma)", "sigma", MINIMA.sigma, LIMITS.sigma, 0.1)];
      case "edges":
        return [size("Smoothing first (sigma)", "sigma", MINIMA.sigma, LIMITS.sigma, 0.1)];
      case "flatten":
        return [size("Size of the surroundings (sigma)", "sigma", MINIMA.sigma, LIMITS.sigma, 0.1)];
      case "gaussian":
        return [size("Smoothing (sigma)", "sigma", MINIMA.sigma, LIMITS.sigma, 0.1)];
      case "dog":
        return [size("Sigma", "sigma", MINIMA.sigma, LIMITS.dogSigma, 0.1)];
      case "mean":
      case "median":
        return [size("Radius", "radius", MINIMA.radius, LIMITS.radius, 1)];
      case "morphology": {
        const operation = select(
          [
            ["open", "Open (removes small objects)"],
            ["close", "Close (fills small gaps)"],
          ],
          step().operation,
          (v) => ((step().operation = v === "close" ? "close" : "open"), this.changed()),
          "Operation",
        );
        setters.push(() => operation.set(step().operation));
        return [field("Operation", operation), size("Radius", "radius", MINIMA.radius, LIMITS.radius, 1)];
      }
      case "frangi": {
        const bright = checkbox("Bright tubes", step().bright, (on) => ((step().bright = on), this.changed()), { info: "Clear it for tubes darker than around them." });
        setters.push(() => bright.set(step().bright));
        return [size("Thinnest (sigma)", "sigmaLow", MINIMA.frangiSigma, LIMITS.frangiSigma, 0.5), size("Thickest (sigma)", "sigmaHigh", MINIMA.frangiSigma, LIMITS.frangiSigma, 0.5), bright];
      }
      case "threshold": {
        const low = numberInput(step().low, (v) => ((step().low = v), this.changed()), { step: "any", "aria-label": "From" });
        // "Below" may be left empty: no upper end.
        const high = numberInput(step().high, () => {}, { step: "any", "aria-label": "Below" });
        high.addEventListener("change", () => {
          const v = high.value.trim() === "" ? Number.NaN : Number(high.value);
          if (high.value.trim() === "" || Number.isFinite(v)) ((step().high = v), this.changed());
        });
        const showHigh = () => {
          if (high.ownerDocument.activeElement === high) return;
          high.value = Number.isFinite(step().high) ? String(step().high) : "";
        };
        showHigh();
        setters.push(() => low.set(step().low), showHigh);
        return [el("div", { class: "grid-2" }, field("From", low, "Image units"), field("Below", high, "Optional"))];
      }
      case "python": {
        const code = el("textarea", { class: "text-input mono", spellcheck: "false", wrap: "off", rows: "10", "aria-label": "Python code" });
        code.value = step().code;
        code.addEventListener("input", () => (step().code = code.value));
        code.addEventListener("change", () => this.changed());
        setters.push(() => {
          if (code.ownerDocument.activeElement !== code && code.value !== step().code) code.value = step().code;
        });
        return [
          field("Python code", code, {
            info: "apply(block) runs on each block (a NumPy array, z, y, x). The first lines say what it needs: #halo 2 (voxels of context on each side) and #output float32 image (a dtype, then image, label or mask).",
          }),
        ];
      }
    }
  }

  render(host: HTMLElement): () => void {
    const { viewer, workspace } = this.ctx;
    const style = el("style");
    style.textContent = STYLE;
    const status = statusLine();
    const empty = emptyState("No 3-D image to filter.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });

    // The image, and where its filters are computed (offered once a computer with the filter service is paired).
    const image = select(
      [],
      this.image,
      (v) => {
        this.chosen = v;
        // Its own filtered layer, if it has one; not the one selected, which may be another's.
        this.chosenHere = true;
        this.aim();
        if (this.target === undefined) this.save();
      },
      "Image",
    );
    let offered = "";
    const skipped = region((rows: [string, string][]) => (rows.length === 0 ? [] : [el("p", { class: "hint" }, `Not offered: ${rows.map(([n, why]) => `${n} (${why})`).join(", ")}.`)]));
    const imageField = field("Image", image);
    const computed = workspace.computed;
    const placeField = runsOn(
      (computer) => computed.setComputeOn(computer),
      () => void this.ctx.commands.invoke("settings.open", { section: "compute" }),
      "Where the pieces of filtered views are computed, for every filtered view: in this browser, or on a computer you are paired with whose runner has the filter service. The result and the link are the same.",
    );
    const placeWhy = el("p", { class: "hint" });
    const boxed = region((says: string | null) =>
      says === null ? boxPicker(this.ctx, (box) => this.keepTo(box)) : el("div", { class: "row" }, el("span", {}, says), el("span", { class: "spacer" }), button("Whole image", () => this.keepTo(undefined))),
    );
    let placeAsked = 0;

    // A picture for each purpose, of what is at the views' centre.
    const tile = (label: string, press: () => void, note: string | Node = ""): Tile => {
      const canvas = el("canvas", { hidden: true, "aria-hidden": "true" });
      const noted = el("span", { class: "filters-note" }, note);
      const element = el("button", { class: "filters-tile", type: "button", "aria-pressed": "false", onclick: press }, el("span", { class: "filters-pic" }, canvas, noted), el("span", { class: "filters-label" }, label));
      return { element, canvas, note: noted, made: "" };
    };
    const asIs = tile("As it is", () => this.clear());
    const tiles = new Map(PURPOSES.map((p) => [p.id, tile(p.label, () => this.choose(p), p.kind === "frangi" ? "Pictured after the first filter" : "")]));
    const own = tile("Own steps", () => ((this.ownSteps = true), this.sync?.()), icon("plus"));
    const grid = el("div", { class: "filters-grid", role: "group", "aria-label": "What to do to the image" }, asIs.element, ...[...tiles.values()].map((t) => t.element), own.element);
    const whereText = el("span");
    const where = el(
      "p",
      { class: "hint filters-where" },
      whereText,
      info("The pictures are the filters themselves on the image's voxels at the views' centre, at the level on screen. Settings are in voxels of that level: zoomed out, where voxels are larger, the same setting covers more of the image, so set it at the zoom you read it at.", "About the pictures and sizes"),
    );

    // The filter's own settings; one's own steps, a card each, added and taken away at the end.
    const badge = el("span");
    const title = el("p", { class: "hint" });
    const setters: (() => void)[] = [];
    const settings = region((k: StepKind) => {
      setters.length = 0;
      return this.settings(k, () => this.steps[0], setters);
    });
    const settingsCard = card("filters.settings", "Settings", { open: true, badge }, title, settings);
    const steps: { element: HTMLElement; sync(): void }[] = [];
    const stepCards = el("div");

    // Before and after, in the views.
    const compare = new Compare(this.ctx);
    const wantsLine = () => this.ctx.settings.get<boolean>("compare") ?? true;
    const line = toggle("Before and after line", wantsLine(), (on) => {
      this.ctx.settings.set("compare", on);
      sync();
    });
    const hold = button("Hold for before", () => {}, "The image as it was, in every view, while pressed");
    const holding = (on: boolean) => {
      compare.hold(on);
      hold.setAttribute("aria-pressed", String(on));
    };
    holding(false);
    hold.addEventListener("pointerdown", (e) => e.button === 0 && holding(true));
    for (const type of ["pointerup", "pointercancel", "pointerleave", "blur"]) hold.addEventListener(type, () => holding(false));
    hold.addEventListener("keydown", (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      holding(true);
    });
    hold.addEventListener("keyup", () => holding(false));
    const compareRow = el("div", { class: "row" }, line, hold);
    line.hidden = !compare.possible;

    const hidden = el("div", { class: "row" }, el("span", { class: "hint" }, "This filtered view is hidden."), button("Show it", () => this.reveal()));
    const addStep = button("Add step", () => {
      this.ownSteps = true;
      this.steps.push(newStep(this.steps.at(-1)?.kind === "threshold" ? "morphology" : "gaussian"));
      this.changed();
    });
    const apply = button("Add filtered view", () => void this.run(), undefined, "btn primary small");
    const addNew = button("Add as a new view", () => void this.run(true), "Keep this filtered view, and change a copy of it from now on");
    const actions = el("div", { class: "row" }, addStep, apply, addNew);
    const body = el("div", { class: "stack" }, imageField, boxed, placeField, placeWhy, grid, el("div", { class: "filters-says" }, where, status), settingsCard, stepCards, hidden, compareRow, actions);
    host.append(style, empty, body, skipped);

    // ------------------------------------------------------ the pictures
    let seen = false;
    const previews = new Previews(this.ctx, () => {
      pictures();
      sync();
    });
    const imageRange = (patch: Patch): [number, number] => {
      const said = shownRange(viewer.layerSpec(patch.image) as Record<string, unknown> | undefined);
      if (said !== undefined) return said;
      const [from, to] = percentiles(patch.values, [0.01, 0.99]);
      return [from, to > from ? to : from + 1];
    };
    const draw = (t: Tile, patch: Patch, values: Float32Array | undefined, range: [number, number]) => {
      t.canvas.hidden = values === undefined;
      t.note.hidden = values !== undefined;
      const context = t.canvas.getContext?.("2d");
      if (values === undefined || !context) return;
      const { pixels, width, height } = paint(values, patch.place, range);
      // As long and as wide as it is in space, two pixels for its finest voxel.
      const { across, down } = patch.place;
      const finest = Math.min(patch.voxel[across], patch.voxel[down]);
      t.canvas.width = Math.round((2 * width * patch.voxel[across]) / finest);
      t.canvas.height = Math.round((2 * height * patch.voxel[down]) / finest);
      const small = el("canvas", { width, height });
      small.getContext("2d")!.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
      context.imageSmoothingEnabled = false;
      context.drawImage(small, 0, 0, t.canvas.width, t.canvas.height);
    };
    /** The step a purpose's picture shows: as it is set now, as last set, or as it would start. */
    const stepOf = (p: Purpose): Step => (this.target !== undefined && purposeOf(this.steps) === p ? this.steps[0] : (this.tuned.get(p.id) ?? firstStep(p, previews.patch?.split)));
    const picture = async (p: Purpose, step: Step): Promise<void> => {
      const patch = previews.patch;
      const t = tiles.get(p.id)!;
      if (patch === undefined) return;
      const range = imageRange(patch);
      const key = JSON.stringify([patches, step, range]);
      if (t.made === key) return;
      let values: Float32Array | undefined;
      if (p.kind !== "frangi") values = await previews.filtered(step);
      // Computed by the engine, piece by piece: once its Python runs, not a reason to load it.
      else if (running) values = await previews.fromLayer([step]);
      if (patch !== previews.patch || values === undefined) return;
      t.made = key;
      draw(t, patch, values, rangeOf(step, values) ?? range);
    };
    /** Counts the patches, to tell one's pictures from the next's. */
    let patches = 0;
    let last: Patch | undefined;
    let filling = 0;
    /** A filtered view has been drawn, so what computes it is there. */
    let running = false;
    const pictures = () => {
      const patch = previews.patch;
      if (patch !== last) {
        last = patch;
        patches++;
        if (patch !== undefined) draw(asIs, patch, patch.values, imageRange(patch));
        else for (const t of [asIs, ...tiles.values()]) ((t.made = ""), (t.canvas.hidden = true), (t.note.hidden = false));
      }
      const turn = ++filling;
      void (async () => {
        // What reads furthest last, so the others are not kept waiting for it.
        for (const p of [...PURPOSES].sort((a, b) => Number(a.kind === "flatten") + 2 * Number(a.kind === "frangi") - Number(b.kind === "flatten") - 2 * Number(b.kind === "frangi"))) {
          if (turn !== filling || !seen) return;
          // One that fails keeps its last picture; the views say what is wrong with the image.
          await picture(p, stepOf(p)).catch(() => {});
        }
      })();
    };
    // While a slider moves: the latest value once the one before is drawn.
    let trying: Step | undefined;
    let drawing = false;
    this.tryOut = (step) => {
      const purpose = this.steps.length === 1 && this.target !== undefined ? purposeOf([step]) : undefined;
      if (purpose === undefined || purpose.kind === "frangi") return;
      trying = step;
      if (drawing) return;
      drawing = true;
      void (async () => {
        while (trying !== undefined) {
          const now = trying;
          trying = undefined;
          await picture(purpose, now).catch(() => {});
        }
        drawing = false;
      })();
    };
    this.patch = () => (previews.patch?.image === this.image ? previews.patch : undefined);
    this.rangeFor = async (of, step) => {
      if ((step.kind !== "edges" && step.kind !== "flatten") || previews.patch?.image !== of) return undefined;
      return rangeOf(step, await previews.filtered(step).catch(() => undefined));
    };

    // ------------------------------------------------- kept up to date
    let computing: ReturnType<typeof setTimeout> | undefined;
    // The engine keeps its last failure: said only for the filtered image shown when it came, while pieces of that are missing.
    let failed: { why: unknown; url?: string } = { why: null };
    const sync = () => {
      const none = this.images.length === 0;
      empty.hidden = !none;
      body.hidden = none;
      // The options drawn again only when the images change, so an open select stays open.
      if (this.images.join("\n") !== offered) {
        offered = this.images.join("\n");
        image.replaceChildren(...this.images.map((n) => el("option", { value: n }, n)));
      }
      image.set(this.image);
      const computers = computed.computers();
      const on = computed.computeOn();
      placeField.update(computers, on);
      const lengths = this.within && lengthsOf(this.within, this.ctx.viewer.layerTransform(this.image));
      boxed.update(this.within === undefined ? null : `Only in a box${lengths && this.ctx.viewer.hasUnit?.([this.image]) !== false ? `, ${lengths.map(mmText).join(" × ")}` : ""}`);
      // Chosen, but not for this view: said, since the browser then does the work.
      const source = this.sourceOf(this.image);
      const asked = ++placeAsked;
      if (on === undefined || source === undefined) placeWhy.hidden = true;
      else
        void computed.placeOf({ source, ops: opsOf(this.steps), chunk: CHUNK, ...(this.within ? { within: this.within } : {}) }).then(({ why }) => {
          if (asked !== placeAsked) return;
          placeWhy.hidden = why === undefined;
          placeWhy.textContent = why === undefined ? "" : `This view is computed in this browser: ${why}.`;
        });
      skipped.update(this.skipped);

      const view = this.views.find((v) => v.name === this.target);
      const shown = this.target !== undefined;
      const purpose = shown ? purposeOf(this.steps) : undefined;
      const stepwise = this.ownSteps || (shown && purpose === undefined);
      const press = (t: Tile, now: boolean) => t.element.setAttribute("aria-pressed", String(now));
      press(asIs, !shown && !stepwise);
      for (const p of PURPOSES) press(tiles.get(p.id)!, p === purpose && !stepwise);
      press(own, stepwise);
      const patch = previews.patch;
      whereText.textContent =
        patch !== undefined
          ? `${this.ctx.viewer.hasUnit?.() === false ? "Level" : `Voxels of ${sizeText(patch.lengths)}, level`} ${patch.level + 1} of ${patch.levels}.`
          : `No pictures: ${previews.problem}.`;

      settingsCard.hidden = !shown || stepwise || purpose === undefined;
      if (purpose !== undefined && !stepwise) {
        settingsCard.querySelector(".card-title")!.textContent = purpose.label;
        badge.textContent = describe(this.steps[0]);
        title.textContent = purpose.what;
        settings.update(this.steps[0].kind);
        setters.forEach((set) => set());
      }
      stepCards.hidden = !stepwise;
      const cards = stepwise ? this.steps.length : 0;
      while (steps.length < cards) {
        const added = this.stepCard(steps.length);
        steps.push(added);
        stepCards.append(added.element);
      }
      while (steps.length > cards) steps.pop()!.element.remove();
      steps.forEach((s) => s.sync());

      hidden.hidden = view === undefined || view.visible;
      compareRow.hidden = !shown || view?.visible === false;
      line.set(wantsLine());
      compare.set(seen ? this.overImage() : [], wantsLine());
      actions.hidden = !shown && !stepwise;
      apply.hidden = shown;
      addNew.hidden = !shown;

      previews.watch(seen && !none ? this.image : undefined);
      const engine = computed.status();
      const level = shown && view?.visible !== false ? viewer.renderedLevel?.(this.target!) : undefined;
      // The view is drawn, so Python runs: now the picture only it can make.
      if (!running && level?.drawn !== undefined) {
        running = true;
        pictures();
      }
      clearTimeout(computing);
      if (engine.failure !== failed.why) failed = { why: engine.failure, url: this.shownUrl };
      if (this.problem) status.error(this.problem);
      else if (engine.failure && failed.url === this.shownUrl && level?.missing) status.error(`A piece of the view could not be computed: ${plainFailure(engine.failure.message)}`);
      else if (engine.status) status.progress(plainStatus(engine.status));
      else if (level?.missing) {
        status.progress(`Computing the filtered view: ${level.missing} ${level.missing === 1 ? "piece" : "pieces"} left…`);
        // Drawn with no word from the engine: looked at again.
        computing = setTimeout(sync, 500);
      } else status.clear();
      // One or the other, in the same place: the settings under them stay where they are.
      where.hidden = !status.hidden || (patch === undefined && previews.problem === "");
    };
    this.sync = sync;
    const unwatch = watchSight(host, (now) => {
      if (seen === now) return;
      seen = now;
      sync();
      if (now) pictures();
    });
    sync();
    return () => {
      this.sync = undefined;
      this.tryOut = () => {};
      this.patch = () => undefined;
      this.rangeFor = async () => undefined;
      clearTimeout(computing);
      unwatch();
      compare.dispose();
      previews.dispose();
    };
  }
}

/** A voxel's three lengths, metres, as text: one when they are alike. */
export function sizeText(lengths: readonly number[]): string {
  const text = [...lengths].reverse().map((m) => (m >= 1e-6 ? mmText(m * 1000) : `${Number((m * 1e9).toPrecision(3))} nm`));
  return text.every((t) => t === text[0]) ? text[0] : text.join(" × ");
}

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    // The plugin's Python runs from a link without asking.
    for (const code of OWN_CODE) ctx.workspace.computed.ownPython(code);
    const filters = new Filters(ctx);
    ctx.ui.panel(FILTERS_PANEL, (host) => filters.render(host));
  },
};

export { Filters };
