/**
 * Registration: aligning one image to another by their brightness
 * (./align.ts, in ./save_worker.ts) and comparing the two in the views
 * (./compare.ts, ./wipe_line.ts); moving a layer by hand as Freeview's
 * Transform Volume tool does (./manual.ts); landmark pairs (a fixed point in the global space, a
 * moving point in the moving layer's own) fitted to a transform (./fit.ts),
 * applied as the moving layer's source transform; transform files
 * (./formats.ts); and the moved image saved as NIfTI or OME-Zarr
 * (./volume_io.ts, in ./save_worker.ts).
 *
 * Everything is in millimetres: the layer's transform (Neuroglancer keeps
 * it in multiples of each side's scales) is turned into a physical one
 * (moving mm to global mm) and back.  Landmarks show in two annotation
 * layers, the moving ones where the moving layer now puts them, with a line
 * to their fixed partner.
 */
import type { Disposer, Json, LayerTransform, PlatformContext, PluginModule, ViewFrameChange, ViewShape, ViewShapeHandle } from "@ngplatform/sdk";
import {
  type Action,
  button,
  card,
  checkbox,
  downloadBlob,
  el,
  emptyState,
  field,
  icon,
  iconButton,
  info,
  type OnOff,
  readout,
  region,
  roving,
  safeFileName,
  select,
  type Settable,
  type Slider,
  slider,
  type StatusLine,
  statusLine,
  toggle,
} from "@ngplatform/sdk/dom";
import { mmText, UNKNOWN_SIZE } from "@ngplatform/sdk/format";
import { incomplete } from "@ngplatform/sdk/pieces";
import { atLevel, makerText, makeRecord, saveRecord } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { askUnit } from "@ngplatform/sdk/units";
import { storeOf } from "../volume-view/sources.js";
import { Fits } from "./fit_panel.js";
import { Warps } from "./warp_panel.js";
import { neuroglancer } from "../annotations/geometry.js";
import { ALIGN_MODELS, type AlignFailure, type AlignModel, type Placement } from "./align.js";
import { COMPARE_MODES, type CompareMode, compared, DEFAULT_SQUARE, modeOf, SPLIT, SQUARE, uncompared } from "./compare.js";
import { apply4, describe, fit, type Fit, identity4, invert4, type Mat4, MINIMUM, type Model, multiply4, type Vec3 } from "./fit.js";
import { needsGeometry, readTransformFile, type VolumeGeometry, writeItk, writeLta, writePlain } from "./formats.js";
import {
  axisOrder,
  identityManual,
  isIdentityManual,
  type Manual,
  manualMatrix,
  moveManual,
  permute,
  readManual,
  scaleManual,
  shownPivot,
  translationStep,
  turned,
  turnManual,
  unpermute,
} from "./manual.js";
import { REGISTRATION_PANEL } from "./manifest.js";
import type { AlignAnswer, AlignRequest, SaveRequest } from "./save_worker.js";
import { DIRECTIONS, type Direction, straighten } from "./straighten.js";
import { ENLARGE, type Method, zipFiles } from "./volume_io.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import { WipeLine } from "./wipe_line.js";

interface Pair {
  id: string;
  /** Global space, mm, in the moving layer's output dimensions' order. */
  fixed?: Vec3;
  /** The moving layer's own space, mm. */
  moving?: Vec3;
  on: boolean;
}

export interface Saved {
  layer?: string;
  model: Model;
  live: boolean;
  pairs: Pair[];
  /** The layer's transform (Neuroglancer's form) before registering, for Restore. */
  base?: number[];
  /** Moved by hand (Freeview's Transform Volume), from `start`. */
  manual: Manual;
  /** The transform (Neuroglancer's form) the hand-made one is applied to. */
  start?: number[];
  /** Freeview's "Apply to all visible volumes": the other visible 3-D layers follow the moving one. */
  all?: boolean;
  /** Straightening landmarks #1 to #4 (mm along the layer's output dimensions), and where the two lines go. */
  marks?: (number[] | null)[];
  lines?: [Direction, Direction];
  /** The image that stays, which the moving one is aligned to and compared with (else the first other image shown). */
  stays?: string;
  /** A bent image compared with it in place of the one that moves. */
  look?: string;
  /** What aligning by brightness may change, and whether it searches only near the present placement. */
  allow?: AlignModel;
  near?: boolean;
  /**
   * The transform last given by aligning, by going between its placements, by Apply or by a file.  A layer's transform alone is
   * not an edit to the workspace's history (Neuroglancer rewrites it as it loads); this makes each an undo step.
   */
  at?: number[];
  /** The two images compared in the views: how, on which layer (the upper of the two), and that layer's opacity before (null: the default). */
  compare?: { mode: CompareMode; layer: string; opacity: number | null };
}

function readCompare(raw: unknown): Saved["compare"] {
  const c = raw as Partial<NonNullable<Saved["compare"]>> | undefined;
  if (c === undefined || c === null || !COMPARE_MODES.includes(c.mode as CompareMode) || typeof c.layer !== "string") return undefined;
  return { mode: c.mode as CompareMode, layer: c.layer, opacity: typeof c.opacity === "number" ? c.opacity : null };
}

export function readSaved(raw: unknown): Saved {
  const s = (raw ?? {}) as Partial<Saved>;
  return {
    layer: typeof s.layer === "string" ? s.layer : undefined,
    model: (["translation", "rigid", "similarity", "affine"] as Model[]).includes(s.model as Model) ? (s.model as Model) : "rigid",
    live: s.live !== false,
    pairs: Array.isArray(s.pairs) ? s.pairs : [],
    base: Array.isArray(s.base) ? s.base : undefined,
    manual: readManual(s.manual),
    start: Array.isArray(s.start) ? s.start : undefined,
    all: s.all === true,
    marks: Array.isArray(s.marks) ? s.marks : undefined,
    lines: Array.isArray(s.lines) && s.lines.length === 2 && s.lines.every((d) => DIRECTIONS.includes(d)) ? s.lines : undefined,
    stays: typeof s.stays === "string" ? s.stays : undefined,
    look: typeof s.look === "string" ? s.look : undefined,
    allow: ALIGN_MODELS.includes(s.allow as AlignModel) ? s.allow : undefined,
    near: s.near === true ? true : undefined,
    at: Array.isArray(s.at) && s.at.length === 16 && s.at.every(Number.isFinite) ? s.at : undefined,
    compare: readCompare(s.compare),
  };
}

/**
 * The moving layer until one is chosen: with two images or more, the one
 * added last (a scan opened onto a template opened first).
 */
export function defaultMoving(candidates: string[], images: string[]): string | undefined {
  const movable = images.filter((n) => candidates.includes(n));
  return movable.length >= 2 ? movable[movable.length - 1] : undefined;
}

const FIXED_LAYER = "landmarks (fixed)";
/**
 * The landmarks' colours, as their annotation layers draw them:
 * Neuroglancer's own, its default annotation yellow for fixed points and the
 * cyan it highlights with for moving ones.
 */
const FIXED_COLOUR = "#ffff00";
const MOVING_COLOUR = "#00ffff";
const MOVING_LAYER = "landmarks (moving)";

const mm = (scale: number, unit: string) => (unit === "m" ? scale * 1000 : scale);

/**
 * A transform's matrix as moving mm to global mm (row-major 4 × 4);
 * undefined unless it is 3-D.  Neuroglancer keeps the linear part as a
 * ratio of physical lengths and the translation in multiples of the output
 * scales (its coordinate_transform.ts rescales only the translation when an
 * output scale changes).
 */
export function physical(t: LayerTransform, matrix: ArrayLike<number> = t.matrix): Mat4 | undefined {
  if (t.rank !== 3) return undefined;
  const sout = [0, 1, 2].map((r) => mm(t.output.scales[r], t.output.units[r]));
  const p = identity4();
  for (let r = 0; r < 3; ++r) {
    for (let c = 0; c < 3; ++c) p[4 * r + c] = matrix[4 * c + r];
    p[4 * r + 3] = sout[r] * matrix[12 + r];
  }
  return p;
}

const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2));

/**
 * Why the layers that cannot be moved are not offered: those that are not
 * 3-D (a 2-D section, channels, time), as "“movie” is 4-D".  Annotation
 * layers and layers not yet loaded are left out.
 */
export function notOffered(layers: { name: string; type: string; rank?: number }[]): string {
  const skipped = layers.filter((l) => (l.type === "image" || l.type === "segmentation") && l.rank !== undefined && l.rank !== 3);
  return skipped.map((l) => `“${l.name}” is ${l.rank}-D`).join(", ");
}

type Tab = "rotate" | "translate" | "scale" | "flip";
type ImageFormat = SaveRequest["format"];

/** The panel's places for progress and errors. */
type Part = "align" | "straighten" | "warp" | "file" | "image";

/** At most this much memory a save in memory uses (it takes the image's finest level that fits). */
const MAX_BYTES = 512 * 2 ** 20;

/** Where an alignment can put the layer: "plain" turned and shifted only, "sized" with its size (or shear) changed. */
type Shown = "before" | "plain" | "sized";

/** What an alignment did, kept while the panel's session lasts: the placements before and after (two when they differ), to go between. */
interface Aligned {
  layer: string;
  stays: string;
  before: { matrix: Float64Array; manual: Manual; start?: number[] };
  /** What the placement with its size changed is called. */
  sized: string;
  after: { shows: Shown; matrix: Float64Array; found: Placement }[];
  answer: AlignAnswer;
}

/** The same placement, but for rounding (Neuroglancer writes and reads it as text). */
function samePlace(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; ++i) if (Math.abs(a[i] - b[i]) > 1e-6 * Math.max(1, Math.abs(b[i]))) return false;
  return true;
}

/** Why an alignment was not applied, in the panel's words. */
function whyNot(failure: AlignFailure | undefined, { result }: AlignAnswer): string {
  switch (failure) {
    case "blank":
      return "one of the images has the same value everywhere";
    case "little-overlap":
      return `where they match best, only ${Math.round(100 * result.overlap)} % of one lies in the other`;
    case "unrelated":
      return "the brightness of one says almost nothing about the other's, wherever it is put";
    case "unsteady":
      return `two searches ended ${fmt(result.repeat)} mm apart`;
    case "ambiguous":
      return `another place, far from the best, matches ${Math.round(100 * result.rival)} % as well`;
    default:
      return "no better place was found than where it is";
  }
}

/** Two placements that differ: how far apart they are, why the one applied was, and what the images cannot say. */
function whichRight({ apart, within, resized }: AlignAnswer["result"], sized: string): string {
  const first = resized ? sized : "Position, angle";
  const [without, with_] = within === undefined ? [] : (resized ? [within.other, within.applied] : [within.applied, within.other]).map((v) => v.toFixed(2));
  const why =
    within === undefined
      ? "too little overlaps away from the outlines to say that the size changed"
      : `away from the outlines, the new size ${resized ? "improves" : "does not improve"} the match (${without} without, ${with_} with)`;
  return `“Position, angle” and “${sized}” put the image ${fmt(apart!)} mm apart (root mean square over the box it fills). “${first}” was applied first: ${why}. When the images show different parts, they cannot say which is right: look at both.`;
}

/** What Registration asks of its worker (a fake one in the tests). */
export interface SaveWorker {
  request<T>(message: object, progress?: (what: string, done: number, total: number) => void, signal?: AbortSignal): Promise<T>;
  dispose(): void;
}

/** Registration's worker: geometry and saving, as promises with progress and cancel. */
class SaveClient implements SaveWorker {
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./save_worker.ts", import.meta.url), { type: "module", name: "registration" })), {
    stopped: (why) => `the saving worker stopped: ${why}`,
    restart: true,
  });

  request<T>(message: object, progress?: (what: string, done: number, total: number) => void, signal?: AbortSignal): Promise<T> {
    return this.rpc.request<T>(message, { signal, progress: progress && ((msg) => progress(msg.what, msg.done, msg.total)) });
  }

  dispose(): void {
    this.rpc.dispose();
  }
}

/** A file name from a layer's name. */
const fileName = (name: string) => safeFileName(name, "image");

type FilePicker = {
  showSaveFilePicker?(o?: unknown): Promise<FileSystemFileHandle>;
  showDirectoryPicker?(o?: unknown): Promise<FileSystemDirectoryHandle>;
};

export class Registration {
  private saved: Saved;
  private result: Fit | { error: string } | undefined;
  private panelUpdate: (() => void) | undefined;
  private tab: Tab = "rotate";
  /** The image save's choices (the formats are kept in this browser; the rest this session only). */
  private imageFormat: ImageFormat = "nii.gz";
  private headerOnly = false;
  private method: Method = "linear";
  private grid = "";
  private transformFormat: "lta" | "itk" | "plain" = "lta";
  private saving: AbortController | undefined;
  private aligning: AbortController | undefined;
  private aligned: Aligned | undefined;
  /** The line between two images compared side by side, while they are. */
  private wipe: WipeLine | undefined;
  /** The shown panel's status lines (progress and errors), by part. */
  private lines: Record<Part, StatusLine> | undefined;
  private client: SaveWorker | undefined;
  /** Warp files, and the layers bent with them. */
  private readonly warps: Warps;
  /** Bending one image onto another with the tools of this computer. */
  private readonly fits: Fits;
  /** The landmarks' points (global, as written into their annotation layers) by annotation id, to tell a dragged one. */
  private written = new Map<string, number[]>();
  /** The landmarks as point shapes in the views (`f<id>`, `m<id>`), and what each was made from. */
  private readonly shapes = new Map<string, { handle: ViewShapeHandle; key: string }>();
  /** While on, a click in a view places a landmark: fixed, then its moving partner (Place pairs). */
  private placing: Disposer | undefined;
  /** Sets the selected landmark's card in place. */
  private cardSync: (() => void) | undefined;
  /** The moving layer's box in the 2-D views (`frame`), with handles that move, turn and scale it; and what it was made from. */
  private frame: { handle: ViewShapeHandle; key: string } | undefined;
  /** The hand-made transform when the box's drag began (each step of a drag is from it). */
  private frameBase: Manual | undefined;
  /** Sets the box's card in place. */
  private frameCardSync: (() => void) | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly makeWorker: () => SaveWorker = () => new SaveClient(),
  ) {
    this.saved = readSaved(ctx.state.get());
    this.warps = new Warps(ctx);
    this.fits = new Fits(ctx, this.warps, {
      layer: () => this.layer(),
      stays: () => this.stays(),
      images: () => this.candidates().filter((n) => ctx.viewer.layers().find((l) => l.name === n)?.type === "image"),
      place: (name) => this.relative(name)?.move,
      pairs: () => this.pairsInRas(),
      look: (name) => this.look(name),
    });
    // The file formats chosen last, in this browser.
    const formats = ctx.settings.get<{ transform?: string; image?: string }>("formats") ?? {};
    if (formats.transform === "lta" || formats.transform === "itk" || formats.transform === "plain") this.transformFormat = formats.transform;
    if (["nii.gz", "nii", "mgz", "mgh", "zarr"].includes(formats.image ?? "")) this.imageFormat = formats.image as ImageFormat;
    // The state's notice comes for any plugin's change: only a change of this plugin's state is read again
    // (else a drag's move, kept in memory until it ends, would be read over and applied twice).
    let seen = JSON.stringify(ctx.state.get() ?? null);
    let readBack: ReturnType<typeof setTimeout> | undefined;
    ctx.subscriptions.push(
      ctx.state.onChanged(() => {
        const now = JSON.stringify(ctx.state.get() ?? null);
        if (now === seen) return;
        seen = now;
        this.saved = readSaved(ctx.state.get());
        this.refit(false);
        this.syncWipe();
        this.panelUpdate?.();
      }),
      ctx.views.onSelect(() => this.panelUpdate?.()),
      ctx.viewer.onLayersChanged(() => {
        this.syncFrame();
        this.syncWipe();
        this.panelUpdate?.();
      }),
      // A landmark dragged in its annotation layer is read back into its pair, once the drag rests.
      ctx.viewer.onStateChanged(() => {
        clearTimeout(readBack);
        readBack = setTimeout(() => this.readBack(), 250);
      }),
      () => {
        clearTimeout(readBack);
        this.saving?.abort();
        this.aligning?.abort();
        this.endCompare();
        this.wipe?.dispose();
        this.client?.dispose();
        this.placing?.();
        for (const { handle } of this.shapes.values()) handle.dispose();
        this.frame?.handle.dispose();
      },
    );
    this.refit(false);
    this.syncWipe();
  }

  /** Reports progress in a part of the panel (when shown). */
  private progress(part: Part, text: string): void {
    this.lines?.[part].progress(text);
  }

  /** Reports a failure in a part of the panel; as a toast when the panel is not shown. */
  private problem(part: Part, text: string, action?: Action): void {
    if (this.lines) this.lines[part].error(text, action);
    else this.ctx.ui.toast(text, "error");
  }

  private settle(part: Part): void {
    this.lines?.[part].clear();
  }

  private save(patch: Partial<Saved>): void {
    // The first change made with the default moving layer keeps it chosen, so a layer added later does not take its place.
    if (this.saved.layer === undefined && !("layer" in patch)) patch = { ...patch, layer: this.layer() };
    this.saved = { ...this.saved, ...patch };
    this.ctx.state.set(this.saved);
  }

  private keepFormats(): void {
    this.ctx.settings.set("formats", { transform: this.transformFormat, image: this.imageFormat });
  }

  /** Layers that can be moved: 3-D ones, not the landmarks themselves. */
  candidates(bent = false): string[] {
    // (A bent layer's placement comes before its bending, so it is not one to be moved.)
    return this.ctx.viewer
      .layers()
      .filter((l) => bent || l.bent !== true)
      .map((l) => l.name)
      .filter((name) => name !== FIXED_LAYER && name !== MOVING_LAYER && this.ctx.viewer.layerTransform(name)?.rank === 3);
  }

  private layer(): string | undefined {
    const candidates = this.candidates();
    if (this.saved.layer === undefined) {
      const images = this.ctx.viewer.layers().filter((l) => l.type === "image").map((l) => l.name);
      return defaultMoving(candidates, images);
    }
    return candidates.find((n) => n === this.saved.layer) ?? undefined;
  }

  /** The mouse's (or else the views' centre's) position, in mm along the moving layer's output dimensions. */
  private here(t: LayerTransform, mouse = true): Vec3 | undefined {
    const ng = this.ctx.viewer.getState() as { position?: number[] };
    const cursor = this.ctx.viewer.cursor();
    const position = mouse && cursor.active ? cursor.position : ng.position;
    return position === undefined ? undefined : this.mmAt(t, position);
  }

  /** A global position in mm along the layer's output dimensions. */
  private mmAt(t: LayerTransform, position: ArrayLike<number>): Vec3 | undefined {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]> };
    const dims = Object.entries(ng.dimensions ?? {});
    const out = t.output.names.map((name) => {
      const i = dims.findIndex(([n]) => n === name);
      return i === -1 ? NaN : position[i] * mm(dims[i][1][0], dims[i][1][1]);
    });
    return out.some((v) => !Number.isFinite(v)) ? undefined : (out as Vec3);
  }

  /** Global position of a point in mm along the output dimensions. */
  private toGlobal(t: LayerTransform, p: Vec3): number[] | undefined {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]>; position?: number[] };
    const dims = Object.entries(ng.dimensions ?? {});
    const out = dims.map((_, i) => ng.position?.[i] ?? 0);
    for (let r = 0; r < 3; ++r) {
      const i = dims.findIndex(([n]) => n === t.output.names[r]);
      if (i === -1) return undefined;
      out[i] = p[r] / mm(dims[i][1][0], dims[i][1][1]);
    }
    return out;
  }

  /** A landmark of `role` at the mouse (else the views' centre), or at `position` (global): it completes the first pair without one. */
  mark(role: "fixed" | "moving", position?: number[]): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    if (!name || !t) {
      this.ctx.ui.toast("Choose the moving layer in the Registration panel first.", "error");
      this.ctx.ui.showPanel(REGISTRATION_PANEL);
      return;
    }
    const p = physical(t);
    const at = position === undefined ? this.here(t) : this.mmAt(t, position);
    if (p === undefined || at === undefined) {
      this.ctx.ui.toast("This layer's space is not one Registration can work in (it needs x, y and z).", "error");
      return;
    }
    // A moving point is kept in the moving layer's own space.
    const point = role === "fixed" ? at : apply4(invert4(p), at);
    // A new pair object: the one in the state may be an undo step's too.
    const pairs = [...this.saved.pairs];
    const open = pairs.findIndex((q) => q[role] === undefined);
    if (open !== -1) pairs[open] = { ...pairs[open], [role]: point };
    else pairs.push({ id: crypto.randomUUID().slice(0, 8), [role]: point, on: true });
    this.save({ pairs, base: this.saved.base ?? Array.from(t.matrix) });
    this.refit(true);
  }

  /**
   * The other visible 3-D layers, which follow the moving one with "Apply
   * to all visible volumes" (images and segmentations, not the landmarks).
   */
  private followers(): string[] {
    const moving = this.layer();
    const shown = new Set(this.ctx.viewer.layers().filter((l) => l.visible && (l.type === "image" || l.type === "segmentation")).map((l) => l.name));
    // Volumes only: geometry (tractograms, their track groups, meshes) stays where it is.
    const geometry = (name: string) => JSON.stringify(this.ctx.viewer.layerSpec(name)?.source ?? "").includes("zarr-vectors");
    return this.candidates().filter((name) => name !== moving && shown.has(name) && !geometry(name));
  }

  /**
   * Freeview's "Apply to all visible volumes": each other visible layer is
   * moved as the moving layer is, relative to where its own file puts it
   * (or put back there, when the box is cleared).
   */
  private syncFollowers(all = this.saved.all === true): void {
    const r = this.relative();
    for (const name of this.followers()) {
      const t = this.ctx.viewer.layerTransform(name);
      const d = t && physical(t, t.defaultMatrix);
      if (!t || !d || t.rank !== 3) continue;
      const move = all && r !== undefined ? permute(r.move, axisOrder(t.output.names)) : identity4();
      this.ctx.viewer.setLayerTransform(name, neuroglancer(t, multiply4(move, d)));
    }
  }

  /** A placement made another way (a fit, a file) replaces the hand-made one, which starts again from it. */
  private placed(name: string, matrix: Float64Array): void {
    this.ctx.viewer.setLayerTransform(name, matrix);
    if (this.saved.all) this.syncFollowers();
    if (this.saved.start !== undefined || !isIdentityManual(this.saved.manual)) this.save({ manual: identityManual(this.saved.manual.around), start: undefined });
  }

  /** Fits the pairs; with Live (or `apply`), moves the layer. */
  private refit(apply: boolean): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const pairs = this.saved.pairs.filter((q) => q.on && q.fixed && q.moving);
    if (!name || !t) {
      this.result = undefined;
    } else if (pairs.length < MINIMUM[this.saved.model]) {
      this.result = { error: `${this.saved.model} needs ${MINIMUM[this.saved.model]} complete pair${MINIMUM[this.saved.model] === 1 ? "" : "s"}; there ${pairs.length === 1 ? "is" : "are"} ${pairs.length}.` };
    } else {
      try {
        this.result = fit(this.saved.model, pairs.map((q) => q.moving!), pairs.map((q) => q.fixed!));
        if (apply && this.saved.live) this.placed(name, neuroglancer(t, this.result.matrix));
      } catch (e) {
        this.result = { error: (e as Error).message };
      }
    }
    this.showLandmarks();
    this.panelUpdate?.();
  }

  apply(): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    if (!name || !t || this.result === undefined || "error" in this.result) return;
    const matrix = neuroglancer(t, this.result.matrix);
    this.save({ base: this.saved.base ?? Array.from(t.matrix), at: Array.from(matrix) });
    this.placed(name, matrix);
    this.showLandmarks();
  }

  /** Freeview's Restore to Original: the transform the layer had before registering. */
  restore(): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    if (name && t) this.ctx.viewer.setLayerTransform(name, Float64Array.from(this.saved.base ?? this.saved.start ?? t.matrix));
    this.save({ base: undefined, start: undefined, manual: identityManual(this.saved.manual.around) });
    if (this.saved.all) this.syncFollowers();
    this.showLandmarks();
  }

  // ------------------------------------------------ aligning by brightness

  /** The images that can stay while the moving layer is aligned to them: 3-D ones. */
  private others(): string[] {
    const images = new Set(this.ctx.viewer.layers().filter((l) => l.type === "image").map((l) => l.name));
    const moving = this.layer();
    return moving === undefined ? [] : this.candidates(true).filter((n) => n !== moving && images.has(n));
  }

  /** The image that stays: the one chosen, else the first other image shown. */
  private stays(): string | undefined {
    const others = this.others();
    if (this.saved.stays !== undefined && others.includes(this.saved.stays)) return this.saved.stays;
    const shown = new Set(this.ctx.viewer.layers().filter((l) => l.visible).map((l) => l.name));
    return others.find((n) => shown.has(n)) ?? others[0];
  }

  /** Why the moving layer cannot be aligned by its brightness; undefined when it can. */
  private cannotAlign(): string | undefined {
    const name = this.layer();
    const stays = this.stays();
    const alone = "To align it automatically, open the image it should match.";
    if (name === undefined) return this.candidates().length < 2 ? alone : "Choose the layer that moves.";
    if (this.ctx.viewer.layers().find((l) => l.name === name)?.type !== "image") return "Only images can be aligned by their brightness. Place labels by hand or from landmarks, or align their image with them following it (Exact values).";
    if (stays === undefined) return alone;
    if (this.saved.all && this.followers().includes(stays)) return `“${stays}” moves with it: clear “Apply to all visible volumes” (Exact values) to align to it.`;
    const unread = [name, stays].find((n) => this.storeOf(n) === undefined);
    if (unread !== undefined && this.ctx.viewer.layers().find((l) => l.name === unread)?.bent) return `“${unread}” is bent as it is viewed, so it cannot be aligned to. It can be compared (Check).`;
    return unread === undefined ? undefined : `“${unread}” cannot be read here for aligning: OME-Zarr, NIfTI, N5 and precomputed images can.`;
  }

  /**
   * Finds where the moving image best matches the one that stays, from
   * where it is now, and moves it there: one undo step.  A result not to be
   * trusted (./align.ts) moves nothing, and says why.
   */
  async align(): Promise<void> {
    const name = this.layer();
    const stays = this.stays();
    if (name === undefined || stays === undefined || this.cannotAlign() !== undefined) return;
    const asked = askUnit(this.ctx.viewer, [name, stays]);
    if (asked) await asked;
    const moving = this.relative(name);
    const fixed = this.relative(stays);
    if (moving === undefined || fixed === undefined) return;
    this.aligning?.abort();
    const controller = (this.aligning = new AbortController());
    this.aligned = undefined;
    this.progress("align", "Reading the images…");
    this.panelUpdate?.();
    const request: AlignRequest = {
      fixed: { store: this.storeOf(stays)!, move: Array.from(fixed.move) },
      moving: { store: this.storeOf(name)!, move: Array.from(moving.move) },
      model: this.saved.allow ?? "similarity",
      near: this.saved.near === true,
    };
    try {
      const answer = await this.worker().request<AlignAnswer>(
        { type: "align", ...request },
        (what, done, total) => this.progress("align", `${what}: ${Math.round((100 * done) / total)} %`),
        controller.signal,
      );
      // Stopped (or another two images chosen) as the answer came.
      if (controller.signal.aborted) return this.settle("align");
      const { result } = answer;
      const left = `Not aligned: “${name}” is where it was`;
      const now = this.ctx.viewer.layerTransform(name);
      const place = this.ctx.viewer.layerTransform(stays);
      if (!result.ok) {
        const next = result.failure === "blank" ? "" : ` Put it roughly in place by hand or from a few pairs, then align again${request.near ? ", or search every way round" : ", searching near where it is"}.`;
        this.problem("align", `${left}, because ${whyNot(result.failure, answer)}.${next}`);
      } else if (name !== this.layer() || stays !== this.stays() || now === undefined || place === undefined || !samePlace(now.matrix, moving.t.matrix) || !samePlace(place.matrix, fixed.t.matrix)) {
        this.problem("align", "Not applied: the images, or where they are, changed meanwhile. Align again from where they are.");
      } else {
        const before = { matrix: Float64Array.from(now.matrix), manual: this.saved.manual, start: this.saved.start };
        const after = [result, ...(result.other ? [result.other] : [])].map((found) => ({
          shows: found.resized ? ("sized" as const) : ("plain" as const),
          matrix: neuroglancer(now, multiply4(permute(Float64Array.from(found.move), axisOrder(now.output.names)), physical(now)!)),
          found,
        }));
        this.settle("align");
        this.save({ base: this.saved.base ?? Array.from(now.matrix), at: Array.from(after[0].matrix) });
        this.placed(name, after[0].matrix);
        this.showLandmarks();
        this.aligned = { layer: name, stays, before, after, answer, sized: request.model === "affine" ? "With size, shear" : "With size" };
        this.ctx.log.info(`Aligned ${name} to ${stays}: match ${result.before.toFixed(2)} to ${result.after.toFixed(2)}.`);
      }
    } catch (e) {
      if (this.aligning !== controller) return;
      if ((e as DOMException).name === "AbortError") this.settle("align");
      else this.problem("align", `Could not align: ${(e as Error).message}.`, { label: "Retry", run: () => void this.align() });
    } finally {
      if (this.aligning === controller) this.aligning = undefined;
      this.panelUpdate?.();
    }
  }

  /** The last alignment, while the layer is where it was before it or where it put it. */
  private alignment(): { aligned: Aligned; shows: Shown } | undefined {
    const a = this.aligned;
    if (a === undefined || a.layer !== this.layer() || a.stays !== this.stays()) return undefined;
    const t = this.ctx.viewer.layerTransform(a.layer);
    if (t === undefined) return undefined;
    const shows = a.after.find((p) => samePlace(t.matrix, p.matrix))?.shows ?? (samePlace(t.matrix, a.before.matrix) ? "before" : undefined);
    return shows && { aligned: a, shows };
  }

  /** Puts the layer back where it was before the last alignment, or at a place that found. */
  private showAligned(which: Shown): void {
    const now = this.alignment();
    if (now === undefined || now.shows === which) return;
    const { layer, before, after } = now.aligned;
    const matrix = after.find((p) => p.shows === which)?.matrix ?? before.matrix;
    this.save({ at: Array.from(matrix) });
    this.placed(layer, matrix);
    if (which === "before") this.save({ manual: before.manual, start: before.start });
    this.showLandmarks();
    this.panelUpdate?.();
  }

  /** The pairs in use where the views show them, along x, y and z. */
  private pairsInRas(): { fixed: Vec3; moving: Vec3 }[] {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t ? physical(t) : undefined;
    if (!t || p === undefined) return [];
    const order = axisOrder(t.output.names);
    const along = (v: Vec3) => order.map((k) => v[k]) as Vec3;
    return this.saved.pairs.flatMap((q) => (q.on && q.fixed !== undefined && q.moving !== undefined ? [{ fixed: along(q.fixed), moving: along(apply4(p, q.moving)) }] : []));
  }

  // ------------------------------------------------ comparing in the views

  /** The bent images, which can be looked at in place of the one that moves. */
  private bentImages(): string[] {
    const stays = this.stays();
    return this.ctx.viewer
      .layers()
      .filter((l) => l.type === "image" && l.bent === true && l.name !== stays)
      .map((l) => l.name);
  }

  /** The image compared with the one that stays: the one that moves, or a bent one chosen in its place. */
  private shown(): string | undefined {
    const { look } = this.saved;
    return look !== undefined && this.bentImages().includes(look) ? look : this.layer();
  }

  /** Compares a bent image (or, with the moving layer's own name, that one) with the image that stays, and hides the other. */
  private look(name: string): void {
    const mode = this.comparing()?.mode ?? "blend";
    this.setCompare(undefined);
    const before = this.shown();
    this.save({ look: name === this.layer() ? undefined : name });
    if (before !== undefined && before !== name && before !== this.stays()) this.ctx.viewer.setLayerVisible(before, false);
    this.setCompare(mode);
  }

  /** How the two images are compared now; a comparison whose shader was replaced (by hand, say) is off. */
  private comparing(): NonNullable<Saved["compare"]> | undefined {
    const c = this.saved.compare;
    const spec = c && (this.ctx.viewer.layerSpec(c.layer) as { shader?: string } | undefined);
    if (c === undefined || spec === undefined) return undefined;
    return c.mode === "blend" || modeOf(spec.shader) === c.mode ? c : undefined;
  }

  /** A comparison's number: the moving image's share of a blend, the line's place (both 0 to 1), or a square's side in pixels. */
  private compareAmount(): number {
    const c = this.comparing();
    const spec = c && (this.ctx.viewer.layerSpec(c.layer) as { opacity?: number; shaderControls?: Record<string, unknown> } | undefined);
    if (c === undefined || spec === undefined) return 0.5;
    if (c.mode === "blend") {
      // Neuroglancer's own opacity when the link gives none.
      const opacity = spec.opacity ?? 0.5;
      return c.layer === this.shown() ? opacity : 1 - opacity;
    }
    const v = spec.shaderControls?.[c.mode === "wipe" ? SPLIT : SQUARE];
    return typeof v === "number" ? v : c.mode === "wipe" ? 0.5 : DEFAULT_SQUARE;
  }

  private setCompareAmount(v: number): void {
    const c = this.comparing();
    if (c === undefined) return;
    const look = c.mode === "blend" ? { opacity: c.layer === this.shown() ? v : 1 - v } : { controls: { [c.mode === "wipe" ? SPLIT : SQUARE]: v } };
    // A way of looking, as the view's position is: not an undo step of its own.
    this.ctx.viewer.setImageLook?.(c.layer, look, { quiet: true });
  }

  /** Draws the images as they were as the plugin goes (nothing would be there to do it later): not an undo step of its own. */
  endCompare(): void {
    if (this.saved.compare !== undefined) this.setCompare(undefined, { quiet: true });
  }

  /** Compares the moving image with the one that stays, or (undefined) draws them as they were. */
  setCompare(mode: CompareMode | undefined, options: { quiet?: boolean } = {}): void {
    const was = this.saved.compare;
    if (was !== undefined) {
      const spec = this.ctx.viewer.layerSpec(was.layer) as { shader?: string } | undefined;
      if (spec !== undefined) this.ctx.viewer.setImageLook?.(was.layer, { shader: uncompared(spec.shader), opacity: was.opacity }, options);
    }
    let compare: Saved["compare"];
    const moving = this.shown();
    const stays = this.stays();
    if (mode !== undefined && moving !== undefined && stays !== undefined) {
      const names = this.ctx.viewer.layers().map((l) => l.name);
      // The one drawn over the other.
      const layer = names.indexOf(moving) > names.indexOf(stays) ? moving : stays;
      const spec = this.ctx.viewer.layerSpec(layer) as { shader?: string; opacity?: number } | undefined;
      const shader = mode === "blend" ? undefined : compared(spec?.shader, mode, layer === moving);
      if (mode !== "blend" && shader === undefined) this.ctx.ui.toast(`“${layer}” is drawn by a shader that cannot be divided: use Blend.`, "error");
      else if (this.ctx.viewer.setImageLook?.(layer, mode === "blend" ? { opacity: 0.5 } : { shader, opacity: 1 })) {
        compare = { mode, layer, opacity: was?.layer === layer ? was.opacity : (spec?.opacity ?? null) };
        for (const n of [moving, stays]) if (this.ctx.viewer.layers().find((l) => l.name === n)?.visible === false) this.ctx.viewer.setLayerVisible(n, true);
      }
    }
    if (compare !== undefined || was !== undefined) this.save({ compare });
    this.syncWipe();
    this.panelUpdate?.();
  }

  /** The line over the views, there while the images are compared either side of it. */
  private syncWipe(): void {
    const moving = this.shown();
    const stays = this.stays();
    if (this.comparing()?.mode !== "wipe" || moving === undefined || stays === undefined) {
      this.wipe?.dispose();
      this.wipe = undefined;
      return;
    }
    this.wipe ??= new WipeLine(this.ctx, (at, done) => {
      this.setCompareAmount(at);
      if (done) this.panelUpdate?.();
    });
    this.wipe.set(this.compareAmount(), [moving, stays]);
  }

  // ------------------------------------------------ moving by hand

  /** The layer's bounds' centre (mm along its output dimensions) where `matrix` puts it; else the views' centre. */
  private volumeCentre(t: LayerTransform, matrix: ArrayLike<number>): Vec3 | undefined {
    const b = t.input.bounds;
    const p = physical(t, matrix);
    if (b === undefined || p === undefined) return this.here(t, false);
    const inner = [0, 1, 2].map((k) => ((b.lower[k] + b.upper[k]) / 2) * mm(t.input.scales[k], t.input.units[k]));
    return apply4(p, inner);
  }

  /** The layer's size (mm) along each output dimension where `matrix` puts it; undefined without bounds. */
  private extent(t: LayerTransform, matrix: ArrayLike<number>): Vec3 | undefined {
    const b = t.input.bounds;
    const p = physical(t, matrix);
    if (b === undefined || p === undefined) return undefined;
    const edge = [0, 1, 2].map((k) => (b.upper[k] - b.lower[k]) * mm(t.input.scales[k], t.input.units[k]));
    return [0, 1, 2].map((r) => edge.reduce((s, e, k) => s + Math.abs(p[4 * r + k]) * e, 0)) as Vec3;
  }

  /**
   * Moves the layer by `manual` from its starting transform.  `persist`
   * false (a slider being dragged) moves it only; true saves it too.
   */
  private applyManual(manual: Manual, persist: boolean): Manual | undefined {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    if (!name || !t || t.rank !== 3) return undefined;
    const start = this.saved.start ?? Array.from(t.matrix);
    const p = physical(t, start)!;
    const order = axisOrder(t.output.names);
    const toXyz = (v: Vec3): Vec3 => [v[order[0]], v[order[1]], v[order[2]]];
    const centre = toXyz(this.volumeCentre(t, start) ?? [0, 0, 0]);
    let m = manual;
    if (!turned(m)) m = { ...m, pivot: undefined };
    else if (m.pivot === undefined) m = { ...m, pivot: m.around === "cursor" ? toXyz(this.here(t, false) ?? centre) : centre };
    this.ctx.viewer.setLayerTransform(name, neuroglancer(t, multiply4(permute(manualMatrix(m, centre), order), p)));
    // Kept now, so every step of a drag starts from the same transform.
    this.saved = { ...this.saved, manual: m, start, base: this.saved.base ?? start };
    if (this.saved.all) this.syncFollowers();
    if (persist) {
      this.save({});
      this.showLandmarks();
    } else this.syncFrame();
    this.frameCardSync?.();
    return m;
  }

  /** Marks straightening landmark `i` (0 to 3) at the views' centre. */
  private markHere(i: number): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const here = t && this.here(t, false);
    if (!here) return;
    const marks = [...(this.saved.marks ?? [null, null, null, null])];
    marks[i] = [...here];
    this.save({ marks });
    this.panelUpdate?.();
  }

  /**
   * Freeview's landmark straightening: the line #1 → #2 turned onto one
   * axis, #3 → #4 as nearly as it can onto another, about the volume's
   * centre (./straighten.ts).
   */
  private straightenNow(): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const marks = this.saved.marks;
    if (!name || !t || t.rank !== 3 || !marks || marks.length < 4 || marks.some((m) => !m)) return;
    const order = axisOrder(t.output.names);
    const toXyz = (v: ArrayLike<number>): Vec3 => [v[order[0]], v[order[1]], v[order[2]]];
    const [first, second] = this.saved.lines ?? ["P→A", "I→S"];
    try {
      const centre = toXyz(this.volumeCentre(t, t.matrix) ?? [0, 0, 0]);
      const r = straighten(marks.map((m) => toXyz(m!)) as [Vec3, Vec3, Vec3, Vec3], first, second, centre);
      if (this.saved.base === undefined) this.save({ base: Array.from(t.matrix) });
      this.placed(name, neuroglancer(t, multiply4(permute(r, order), physical(t)!)));
      // The marks were on the image as it was; they no longer are.
      this.save({ marks: undefined });
      this.settle("straighten");
    } catch (e) {
      this.problem("straighten", `Could not straighten: ${(e as Error).message}.`);
    }
    this.panelUpdate?.();
  }

  /**
   * A new layer of the moving image warped by the pairs (a thin-plate
   * spline through them: each fixed point lands on its moving partner,
   * smoothly between), computed as it is viewed by chunkmirage's engine;
   * the moving layer is left as it is.
   */
  private async warp(): Promise<void> {
    const name = this.layer();
    const t = name ? this.ctx.viewer.layerTransform(name) : undefined;
    const source = name ? layerSourceUrl(this.ctx.viewer.layerSpec(name)) : undefined;
    const pairs = this.saved.pairs.filter((q) => q.on && q.fixed && q.moving);
    if (!name || !t) return;
    if (source === undefined) return this.problem("warp", `${name} has no source address that can be read again, so it cannot be warped.`);
    if (pairs.length < 4) return this.problem("warp", `A warp needs four complete pairs or more, not all in one plane; there ${pairs.length === 1 ? "is" : "are"} ${pairs.length}.`);
    // Pairs in x, y, z order: fixed in the layer's output dimensions', moving in its own.
    const order = (names: string[]) => ["x", "y", "z"].map((a) => names.indexOf(a));
    const pick = (v: Vec3, o: number[]) => (o.every((i) => i >= 0) ? o.map((i) => v[i]) : [...v]);
    const fo = order(t.output.names);
    const mo = order(t.input.names);
    this.progress("warp", "Adding the warped layer…");
    try {
      const url = await this.ctx.workspace.computed.url({
        source,
        chunk: [64, 64, 64],
        warp: { kind: "tps", fixed: pairs.map((q) => pick(q.fixed!, fo)), moving: pairs.map((q) => pick(q.moving!, mo)) },
      });
      const warped = `${name} (warped, ${pairs.length} pairs)`;
      this.ctx.workspace.addDataset({ source: url, name: warped, kind: "image" });
      const shader = (this.ctx.viewer.layerSpec(name) as { shader?: unknown } | undefined)?.shader;
      if (typeof shader === "string") {
        this.ctx.viewer.patchState(
          (ng) => {
            const l = ((ng.layers as Json[] | undefined) ?? []).find((x) => x.name === warped);
            if (l !== undefined) l.shader = shader;
          },
          { quiet: true },
        );
      }
      this.settle("warp");
    } catch (e) {
      this.problem("warp", `Could not warp: ${(e as Error).message}`);
    }
  }

  /** Freeview's Move Center to Current Cursor Location: the translation that puts the volume's centre at the views' centre. */
  private centreToCursor(): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    if (!name || !t) return;
    const start = this.saved.start ?? Array.from(t.matrix);
    const order = axisOrder(t.output.names);
    const toXyz = (v: Vec3): Vec3 => [v[order[0]], v[order[1]], v[order[2]]];
    const centre = toXyz(this.volumeCentre(t, start) ?? [0, 0, 0]);
    const cursor = this.here(t, false);
    if (cursor === undefined) return;
    const m = this.saved.manual;
    const unmoved = apply4(manualMatrix({ ...m, translate: [0, 0, 0], pivot: m.pivot ?? (turned(m) ? centre : undefined) }, centre), centre);
    const target = toXyz(cursor);
    this.applyManual({ ...m, translate: [0, 1, 2].map((k) => target[k] - unmoved[k]) as Vec3 }, true);
  }

  // ------------------------------------------------ files

  /** A layer's (the moving one's) placement relative to its own (as its file gives it), RAS mm along x, y, z. */
  private relative(name = this.layer()): { name: string; t: LayerTransform; move: Mat4 } | undefined {
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t && physical(t);
    const d = t && physical(t, t.defaultMatrix);
    if (!name || !t || !p || !d) return undefined;
    return { name, t, move: unpermute(multiply4(p, invert4(d)), axisOrder(t.output.names)) };
  }

  /** The unit written after a length; none while the moving layer, or the one that stays, has none. */
  private get mm(): "mm" | "" {
    return this.ctx.viewer.hasUnit?.([this.layer(), this.stays()].filter((layer) => layer !== undefined)) === false ? "" : "mm";
  }

  private worker(): SaveWorker {
    return (this.client ??= this.makeWorker());
  }

  /** The store an image layer reads (OME-Zarr, NIfTI as virtual Zarr, precomputed), for the worker. */
  private storeOf(layer: string): string | undefined {
    return storeOf(layerSourceUrl(this.ctx.viewer.layerSpec(layer)));
  }

  /** Images in the scene whose grid an image can be resampled onto, and whose geometry an LTA can record. */
  private grids(except: string | undefined): string[] {
    return this.ctx.viewer
      .layers()
      .filter((l) => l.name !== except && l.type === "image" && this.storeOf(l.name) !== undefined)
      .map((l) => l.name);
  }

  private async geometry(layer: string | undefined): Promise<VolumeGeometry | undefined> {
    const store = layer && this.storeOf(layer);
    if (!store) return undefined;
    try {
      const g = await this.worker().request<{ size: [number, number, number]; voxelToRas: number[] }>({ type: "geometry", store });
      return { size: g.size, voxelToRas: Float64Array.from(g.voxelToRas), filename: layer };
    } catch {
      return undefined;
    }
  }

  /** Freeview's Save Reg: the moving layer's placement (relative to its file's) as a transform file. */
  private async exportFile(format: "plain" | "itk" | "lta"): Promise<void> {
    const images = [this.layer(), this.stays()].filter((layer) => layer !== undefined);
    // The file is in millimetres: with no unit it would say something nobody knows.
    if ((await askUnit(this.ctx.viewer, images)) === false) return this.ctx.ui.toast(`Not saved: a transform file is in millimetres, and ${images.length > 1 ? "one of the images" : `“${images[0]}”`} has no unit. Give it under the layer's data source.`, "error");
    const r = this.relative();
    if (!r) return;
    let text: string;
    if (format === "lta") {
      // With the volumes' geometry (moving; fixed: the grid chosen, else the moving one's), as FreeSurfer's tools want.
      const src = await this.geometry(r.name);
      const dst = this.grid && this.grid !== ENLARGE ? await this.geometry(this.grid) : src;
      if (!src || !dst) {
        const which = !src ? r.name : this.grid;
        const go = await this.ctx.ui.confirm(
          `The voxel grid of “${which}” could not be read, so the LTA would be saved without the volumes' geometry: FreeSurfer's tools then need --mov and --targ to use it. Save it anyway?`,
        );
        if (!go) return;
      }
      text = writeLta(r.move, { src, dst });
    } else {
      text = format === "itk" ? writeItk(r.move) : writePlain(r.move);
    }
    const name = `${fileName(r.name)}_reg.${format === "lta" ? "lta" : "txt"}`;
    const fixed = this.grid && this.grid !== ENLARGE ? this.grid : this.stays();
    const record = makeRecord(this.ctx, {
      tool: "Registration: transform",
      settings: { format, moves: r.name, onto: fixed, matrix_ras_mm: r.move, landmarks: this.saved.pairs.filter((p) => p.on && p.fixed && p.moving).length },
      images: [r.name, fixed].filter((layer) => layer !== undefined).map((layer) => ({ layer })),
    });
    downloadBlob(new Blob([text], { type: "text/plain" }), name);
    void saveRecord(this.ctx, record, name);
  }

  private async importFile(file: File): Promise<void> {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const d = t && physical(t, t.defaultMatrix);
    if (!name || !t || !d) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let geometry: { moving?: VolumeGeometry; fixed?: VolumeGeometry } | undefined;
      if (needsGeometry(file.name, bytes)) {
        // register.dat and FSL .mat are relative to both voxel grids: this layer's, and the fixed image's (the one chosen under "Onto the grid of", else the one that stays).
        const other = this.grid && this.grid !== ENLARGE ? this.grid : this.stays();
        if (other === undefined) throw new Error("it is relative to both images; open the image it was made against, and choose it under Stays");
        geometry = { moving: await this.geometry(name), fixed: await this.geometry(other) };
        if (!geometry.moving || !geometry.fixed) throw new Error("the images' voxel grids could not be read");
      }
      const r = permute(readTransformFile(file.name, bytes, geometry), axisOrder(t.output.names));
      const matrix = neuroglancer(t, multiply4(r, d));
      this.save({ base: this.saved.base ?? Array.from(t.matrix), at: Array.from(matrix) });
      this.placed(name, matrix);
      this.ctx.log.info(`Placed ${name} with ${file.name}.`);
      this.showLandmarks();
      this.settle("file");
    } catch (e) {
      this.problem("file", `Could not read ${file.name}: ${(e as Error).message}`);
    }
  }

  /**
   * Freeview's Save Volume As: the moving image, moved, as NIfTI or
   * OME-Zarr on this computer; resampled (onto its own grid or the chosen
   * image's), or its voxels kept with the new placement in the header.
   */
  private async saveImage(): Promise<void> {
    const moves = this.layer();
    const known = moves === undefined || ((await askUnit(this.ctx.viewer, [moves])) ?? true);
    const r = this.relative();
    if (!r) return;
    const store = this.storeOf(r.name);
    if (store === undefined) return this.problem("image", "This layer's data cannot be read for saving: OME-Zarr, NIfTI and precomputed images can be.");
    const format = this.imageFormat;
    const base = `${fileName(r.name)}_registered`;
    const suffix = format === "zarr" ? ".ome.zarr" : `.${format}`;
    const retry = { label: "Retry", run: () => void this.saveImage() };
    // Where to, asked first (a picker needs the click that asked for it).
    const picker = window as unknown as FilePicker;
    let file: FileSystemFileHandle | undefined;
    let folder: FileSystemDirectoryHandle | undefined;
    try {
      if (format === "zarr" && picker.showDirectoryPicker) folder = await picker.showDirectoryPicker({ id: "ngplatform-save", mode: "readwrite" });
      else if (format !== "zarr" && picker.showSaveFilePicker)
        file = await picker.showSaveFilePicker({ id: "ngplatform-save", suggestedName: base + suffix, types: [{ description: /^mg/.test(format) ? "FreeSurfer volume" : "NIfTI", accept: { "application/octet-stream": [suffix] } }] });
    } catch (e) {
      if ((e as DOMException).name !== "AbortError") this.problem("image", `Could not choose where to save: ${(e as Error).message}`);
      return;
    }
    // A store of that name already there (an earlier save) is not removed if this one stops.
    const fresh = folder !== undefined && !(await folder.getDirectoryHandle(base + suffix).then(() => true, () => false));
    this.saving?.abort();
    const controller = (this.saving = new AbortController());
    this.panelUpdate?.();
    const label = this.ctx.viewer.layers().find((l) => l.name === r.name)?.type === "segmentation";
    const onto = this.headerOnly || !this.grid || this.grid === ENLARGE ? undefined : this.grid;
    const made = makeRecord(this.ctx, {
      tool: "Registration: moved image",
      settings: { matrix_ras_mm: r.move, ...(this.headerOnly ? { voxels: "kept, placed by the header" } : { sampled: label ? "nearest" : this.method, onto_grid_of: onto ?? (this.grid === ENLARGE ? "its own, enlarged to hold it" : "its own") }) },
      images: [r.name, onto].filter((layer) => layer !== undefined).map((layer) => ({ layer })),
    });
    const request: SaveRequest = {
      store,
      grid: this.headerOnly || !this.grid ? undefined : this.grid === ENLARGE ? ENLARGE : this.storeOf(this.grid),
      move: Array.from(r.move),
      header: this.headerOnly,
      method: this.method,
      format,
      name: r.name,
      label,
      maker: makerText("Registration"),
      maxBytes: MAX_BYTES,
      // A folder to write into: the full resolution is then saved in blocks if it is larger than fits.
      ...(folder ? { folder, folderName: base + suffix } : {}),
      // A file to write into: likewise, in slabs.
      ...(file ? { file } : {}),
    };
    try {
      this.progress("image", "Reading…");
      const inside = format === "zarr" ? { record: await made } : {};
      controller.signal.throwIfAborted();
      const saved = await this.worker().request<{ files: [string, Uint8Array][]; level: number; voxelSize: number; size: number[]; written?: boolean; unread?: boolean }>(
        { type: "save", ...request, ...inside },
        (what, done, total) => this.progress("image", total > 1 ? `${what}: ${Math.round((100 * done) / total)}%` : `${what}…`),
        controller.signal,
      );
      let where: string;
      if (saved.written) {
        where = folder ? `${folder.name}/${base}${suffix}` : file!.name;
      } else if (format === "zarr") {
        const files = new Map(saved.files);
        if (folder) {
          const root = await folder.getDirectoryHandle(base + suffix, { create: true });
          let n = 0;
          for (const [path, bytes] of files) {
            controller.signal.throwIfAborted();
            const parts = path.split("/");
            let dir = root;
            for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
            const writable = await (await dir.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
            await writable.write(bytes as unknown as BufferSource);
            await writable.close();
            if (++n % 50 === 0) this.progress("image", `Writing: ${n.toLocaleString()} of ${files.size.toLocaleString()} files`);
          }
          where = `${folder.name}/${base}${suffix}`;
        } else {
          // No folder can be written here: the store as a zip.
          const zipped = new Map([...files].map(([path, bytes]) => [`${base}${suffix}/${path}`, bytes]));
          downloadBlob(zipFiles(zipped), `${base}${suffix}.zip`);
          where = `${base}${suffix}.zip`;
        }
      } else {
        const bytes = saved.files[0][1];
        if (file) {
          const writable = await file.createWritable();
          await writable.write(bytes as unknown as BufferSource);
          await writable.close();
          where = file.name;
        } else {
          downloadBlob(new Blob([bytes as BlobPart]), base + suffix);
          where = base + suffix;
        }
      }
      this.settle("image");
      // Said once, as a toast: the status line reports progress and errors only.
      const level = saved.level > 0 ? `, level ${saved.level}${known ? ` (${mmText(saved.voxelSize)})` : ""}: the finest that fits in memory` : "";
      const said = `Saved ${where}: ${saved.size.join(" × ")}${level}.${known ? "" : ` ${UNKNOWN_SIZE}`}`;
      if (saved.unread) {
        // Kept in Activity too, for the file outlives the toast.
        const marked = `${said} ${incomplete(true)}`;
        this.ctx.ui.toast(marked, "error");
        this.ctx.log.error(marked);
      } else {
        this.ctx.ui.toast(said);
        this.ctx.log.info(`Saved ${r.name} as ${where}.`);
      }
      // An OME-Zarr has it inside.
      const written = where;
      const settings = { output_size: saved.size, ...(saved.unread ? { note: incomplete(true) } : {}) };
      if (format !== "zarr") void made.then((record) => saveRecord(this.ctx, atLevel({ ...record, settings: { ...record.settings, ...settings } }, saved.level, saved.voxelSize), written));
    } catch (e) {
      // A cancelled or failed OME-Zarr leaves no partial store behind (a file being written is discarded by its writer).
      if (folder && fresh) await folder.removeEntry(base + suffix, { recursive: true }).catch(() => {});
      if ((e as DOMException).name === "AbortError") this.settle("image");
      else this.problem("image", `Could not save: ${(e as Error).message}`, retry);
    } finally {
      if (this.saving === controller) this.saving = undefined;
      this.panelUpdate?.();
    }
  }

  /** The landmarks in two annotation layers: fixed ones, and moving ones where the layer now puts them, with lines. */
  private showLandmarks(): void {
    this.syncShapes();
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t ? physical(t) : undefined;
    const fixed: Json[] = [];
    const moving: Json[] = [];
    if (t && p) {
      this.saved.pairs.forEach((q, i) => {
        const f = q.fixed && this.toGlobal(t, q.fixed);
        const m = q.moving && this.toGlobal(t, apply4(p, q.moving));
        if (f) fixed.push({ type: "point", id: `f${q.id}`, point: f, description: `${i + 1}` });
        if (m) moving.push({ type: "point", id: `m${q.id}`, point: m, description: `${i + 1}` });
        if (f && m && q.on) moving.push({ type: "line", id: `l${q.id}`, pointA: m, pointB: f });
      });
    }
    this.written = new Map([...fixed, ...moving].filter((a) => a.type === "point").map((a) => [a.id as string, a.point as number[]]));
    const state = this.ctx.viewer.getState() as { layers?: Json[] };
    const current = (n: string) => JSON.stringify((state.layers ?? []).find((l) => l.name === n)?.annotations ?? null);
    const wanted = fixed.length + moving.length > 0;
    if (current(FIXED_LAYER) === JSON.stringify(wanted ? fixed : null) && current(MOVING_LAYER) === JSON.stringify(wanted ? moving : null)) return;
    this.ctx.viewer.patchState((ng) => {
      const layers = ((ng.layers as Json[] | undefined) ?? []).filter((l) => l.name !== FIXED_LAYER && l.name !== MOVING_LAYER);
      if (wanted) {
        layers.push({ type: "annotation", source: "local://annotations", name: FIXED_LAYER, annotationColor: FIXED_COLOUR, annotations: fixed });
        layers.push({ type: "annotation", source: "local://annotations", name: MOVING_LAYER, annotationColor: MOVING_COLOUR, annotations: moving });
      }
      ng.layers = layers;
    });
  }

  /**
   * Landmarks dragged in their annotation layers, read back into their
   * pairs (and the pairs fitted again).  A point counts as dragged when it
   * is not where it was written and not where its pair puts it (so an undo,
   * which puts back both, or Neuroglancer keeping the points as 32-bit
   * floats, changes nothing).
   */
  readBack(): void {
    // The views' centre may have moved: the box's ring (about the cursor) with it.
    this.syncFrame();
    if (this.aligned !== undefined || this.saved.compare !== undefined) {
      this.syncWipe();
      this.panelUpdate?.();
    }
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t ? physical(t) : undefined;
    if (!t || !p) return;
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]>; layers?: Json[] };
    const dims = Object.entries(ng.dimensions ?? {});
    const axes = t.output.names.map((n) => dims.findIndex(([d]) => d === n));
    if (axes.some((i) => i === -1)) return;
    const voxel = axes.map((i) => mm(dims[i][1][0], dims[i][1][1]));
    const points = (layer: string) => {
      const found = new Map<string, number[]>();
      for (const a of ((ng.layers ?? []).find((l) => l.name === layer)?.annotations as Json[] | undefined) ?? []) {
        if (a.type === "point" && typeof a.id === "string" && Array.isArray(a.point)) found.set(a.id, a.point as number[]);
      }
      return found;
    };
    // Apart by more than a thousandth of a voxel of the global space.
    const apart = (a: ArrayLike<number>, b: ArrayLike<number>) => [0, 1, 2].some((r) => Math.abs(a[r] - b[r]) > 1e-3 * voxel[r]);
    const moved = (id: string, at: number[] | undefined) => at !== undefined && JSON.stringify(at) !== JSON.stringify(this.written.get(id));
    const fixed = points(FIXED_LAYER);
    const moving = points(MOVING_LAYER);
    const inverse = invert4(p);
    let changed = false;
    const pairs = this.saved.pairs.map((q) => {
      let next = q;
      const f = fixed.get(`f${q.id}`);
      if (q.fixed && moved(`f${q.id}`, f)) {
        const at = axes.map((i, r) => f![i] * voxel[r]) as Vec3;
        if (apart(at, q.fixed)) next = { ...next, fixed: at };
      }
      const m = moving.get(`m${q.id}`);
      if (q.moving && moved(`m${q.id}`, m)) {
        const at = apply4(inverse, axes.map((i, r) => m![i] * voxel[r]) as Vec3);
        if (apart(apply4(p, at), apply4(p, q.moving))) next = { ...next, moving: at };
      }
      changed ||= next !== q;
      return next;
    });
    for (const [id, at] of [...fixed, ...moving]) this.written.set(id, at);
    if (!changed) return;
    this.save({ pairs });
    this.refit(true);
  }

  /** The role the next click of Place pairs takes: the moving partner of a pair with a fixed point only, else a fixed point. */
  private nextRole(): "fixed" | "moving" {
    const open = this.saved.pairs.find((q) => q.fixed === undefined || q.moving === undefined);
    return open !== undefined && open.fixed !== undefined ? "moving" : "fixed";
  }

  /** Place pairs (as BigWarp's landmark mode): clicks in the views alternate fixed points and their moving partners. */
  setPlacing(on: boolean): void {
    if (on === (this.placing !== undefined)) return;
    if (!on) {
      this.placing?.();
      this.placing = undefined;
    } else {
      this.placing = this.ctx.views.pick((at) => this.mark(this.nextRole(), at));
    }
    // While placing, a click inside the moving layer's box is a landmark: the box is not shown.
    this.syncFrame();
    this.panelUpdate?.();
  }

  /**
   * The landmarks as numbered points in the views, fixed ones in the fixed
   * layer's colour and moving ones where the layer puts them: dragging one
   * moves it (a moving one in the layer's own space), and the pairs are
   * fitted again.
   */
  private syncShapes(): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t ? physical(t) : undefined;
    const want = new Map<string, { shape: ViewShape; key: string }>();
    if (t && p) {
      this.saved.pairs.forEach((q, i) => {
        const point = (role: "fixed" | "moving", mm: Vec3) => {
          const at = this.toGlobal(t, role === "fixed" ? mm : apply4(p, mm));
          if (at === undefined) return;
          const id = `${role === "fixed" ? "f" : "m"}${q.id}`;
          want.set(id, {
            key: JSON.stringify([i, role, at, q.on]),
            shape: {
              id,
              kind: "point",
              at,
              label: String(i + 1),
              title: `Pair ${i + 1}`,
              colour: role === "fixed" ? FIXED_COLOUR : MOVING_COLOUR,
              card: (host) => this.landmarkCard(host, q.id, role),
              onChange: ({ at: moved }, done) => {
                if (!done) return;
                const now = this.mmAt(t, moved);
                if (now === undefined) return;
                const value = role === "fixed" ? now : apply4(invert4(p), now);
                this.save({ pairs: this.saved.pairs.map((x) => (x.id === q.id ? { ...x, [role]: value } : x)) });
                this.refit(true);
              },
            },
          });
        };
        if (q.fixed) point("fixed", q.fixed);
        if (q.moving) point("moving", q.moving);
      });
    }
    for (const [id, { handle }] of this.shapes) {
      if (want.has(id)) continue;
      handle.dispose();
      this.shapes.delete(id);
    }
    for (const [id, { shape, key }] of want) {
      const had = this.shapes.get(id);
      if (had?.key === key) continue;
      if (had !== undefined) {
        had.handle.update(shape);
        had.key = key;
      } else this.shapes.set(id, { handle: this.ctx.views.add(shape), key });
    }
    this.cardSync?.();
    this.syncFrame();
  }

  /** Each pair's distance after the fit (mm), where it is fitted; undefined for the others. */
  private pairErrors(): (number | undefined)[] {
    const r = this.result;
    const residuals = r !== undefined && !("error" in r) ? r.residuals : [];
    let k = 0;
    return this.saved.pairs.map((q) => (q.on && q.fixed && q.moving ? residuals[k++] : undefined));
  }

  /** The moving layer's output dimensions' names in x, y, z order (or their own), and that order. */
  private axisNames(): { names: string[]; order: number[] } {
    const name = this.layer();
    const names = (name && this.ctx.viewer.layerTransform(name)?.output.names) || ["x", "y", "z"];
    return { names, order: [0, 1, 2].sort((a, b) => (names[a] ?? "").localeCompare(names[b] ?? "")) };
  }

  /** A landmark's floating card ("Pair 1"): both its points as readouts, the pair's error after the fit, go to it, remove it. */
  private landmarkCard(host: HTMLElement, id: string, role: "fixed" | "moving"): Disposer {
    const pair = () => this.saved.pairs.find((q) => q.id === id);
    const { names, order } = this.axisNames();
    const values = readoutRows(
      order.map((k) => names[k]),
      [
        { label: "Fixed", unit: this.mm, chosen: role === "fixed" },
        { label: "Moving", unit: this.mm, chosen: role === "moving" },
        { label: "Error", unit: this.mm, wide: true },
      ],
    );
    const sync = () => {
      const q = pair();
      const i = this.saved.pairs.findIndex((x) => x.id === id);
      const at = (v?: Vec3) => (v ? order.map((k) => v[k].toFixed(1)) : ["—", "—", "—"]);
      values.set(0, at(q?.fixed));
      values.set(1, at(q?.moving));
      const error = i === -1 ? undefined : this.pairErrors()[i];
      values.set(2, error === undefined ? undefined : [fmt(error)]);
    };
    sync();
    host.append(
      values.element,
      el(
        "div",
        { class: "row" },
        button("Go to", () => {
          const q = pair();
          if (q) this.goTo(q);
        }, "Move the views to its pair"),
        el("span", { class: "spacer" }),
        button("Remove pair", () => {
          this.save({ pairs: this.saved.pairs.filter((x) => x.id !== id) });
          this.refit(true);
        }, "Remove this pair", "btn small danger"),
      ),
    );
    this.cardSync = sync;
    return () => {
      if (this.cardSync === sync) this.cardSync = undefined;
    };
  }

  // ------------------------------------------------ the box in the views

  /** A vector in mm along the layer's output dimensions as one in global coordinates (all dimensions). */
  private globalVector(t: LayerTransform, v: ArrayLike<number>): number[] | undefined {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]> };
    const dims = Object.entries(ng.dimensions ?? {});
    const out = dims.map(() => 0);
    for (let r = 0; r < 3; ++r) {
      const i = dims.findIndex(([n]) => n === t.output.names[r]);
      if (i === -1) return undefined;
      out[i] = v[r] / mm(dims[i][1][0], dims[i][1][1]);
    }
    return out;
  }

  /** A vector in global coordinates as one in mm along the layer's output dimensions. */
  private mmVector(t: LayerTransform, g: ArrayLike<number>): Vec3 | undefined {
    const ng = this.ctx.viewer.getState() as { dimensions?: Record<string, [number, string]> };
    const dims = Object.entries(ng.dimensions ?? {});
    const out = t.output.names.map((name) => {
      const i = dims.findIndex(([n]) => n === name);
      return i === -1 ? NaN : (g[i] ?? 0) * mm(dims[i][1][0], dims[i][1][1]);
    });
    return out.some((v) => !Number.isFinite(v)) ? undefined : (out as Vec3);
  }

  /** The hand-made transform's centre and the cursor, mm along x, y, z, as applyManual takes them. */
  private manualFrame(t: LayerTransform): { order: [number, number, number]; centre: Vec3; cursor: Vec3; start: number[] } {
    const start = this.saved.start ?? Array.from(t.matrix);
    const order = axisOrder(t.output.names);
    const toXyz = (v: ArrayLike<number>): Vec3 => [v[order[0]], v[order[1]], v[order[2]]];
    const centre = toXyz(this.volumeCentre(t, start) ?? [0, 0, 0]);
    return { order, centre, cursor: toXyz(this.here(t, false) ?? centre), start };
  }

  /**
   * The moving layer's box as it is placed now, for the 2-D views: its
   * outline (drag inside or on it to move the layer in the section's
   * plane), a ring about Rotate around's point (turns it about the
   * section's normal) and its corners (scale it; Shift, alike).  Not while
   * pairs are placed (a click inside it is then a landmark).
   */
  private frameShape(): ViewShape | undefined {
    const name = this.layer();
    const t = name ? this.ctx.viewer.layerTransform(name) : undefined;
    const b = t?.input.bounds;
    const p = t && physical(t);
    if (!name || !t || !b || !p || this.placing !== undefined) return undefined;
    const half = [0, 1, 2].map((k) => ((b.upper[k] - b.lower[k]) / 2) * mm(t.input.scales[k], t.input.units[k]));
    const axes = [0, 1, 2].map((k) => this.globalVector(t, [0, 1, 2].map((r) => p[4 * r + k] * half[k])));
    const centreMm = this.volumeCentre(t, t.matrix);
    const centre = centreMm && this.toGlobal(t, centreMm);
    const { order, centre: c0, cursor } = this.manualFrame(t);
    const v = shownPivot(this.saved.manual, c0, cursor);
    const out: number[] = [];
    order.forEach((r, k) => (out[r] = v[k]));
    const pivot = this.toGlobal(t, out as Vec3);
    if (!centre || !pivot || axes.some((a) => a === undefined)) return undefined;
    return {
      id: "frame",
      kind: "frame",
      views: "2d",
      title: name,
      centre,
      axes: axes as number[][],
      pivot,
      card: (host) => this.frameCard(host),
      onChange: ({ change }, done) => this.frameChanged(change, done),
    };
  }

  /** Keeps the box in the views up to date with the layer's placement. */
  private syncFrame(): void {
    const shape = this.frameShape();
    if (shape === undefined || shape.kind !== "frame") {
      this.frame?.handle.dispose();
      this.frame = undefined;
      return;
    }
    const key = JSON.stringify([shape.title, shape.centre, shape.axes, shape.pivot]);
    if (this.frame?.key === key) return;
    if (this.frame === undefined) this.frame = { handle: this.ctx.views.add(shape), key };
    else {
      this.frame.handle.update(shape);
      this.frame.key = key;
    }
  }

  /**
   * The box dragged: the same hand-made transform the sliders set, from
   * where it was when the drag began, moved while dragging and saved (one
   * undo step) when let go.
   */
  private frameChanged(change: ViewFrameChange, done: boolean): void {
    const name = this.layer();
    const t = name ? this.ctx.viewer.layerTransform(name) : undefined;
    if (!name || !t) return;
    const base = (this.frameBase ??= this.saved.manual);
    const { order, centre, cursor, start } = this.manualFrame(t);
    const toXyz = (v: ArrayLike<number>): Vec3 => [v[order[0]], v[order[1]], v[order[2]]];
    let m: Manual | undefined;
    if (change.kind === "move") {
      const by = this.mmVector(t, change.by);
      m = by && moveManual(base, toXyz(by));
    } else if (change.kind === "turn") {
      const axis = this.mmVector(t, change.axis);
      m = axis && turnManual(base, toXyz(axis), (change.angle * 180) / Math.PI, base.pivot ?? (base.around === "cursor" ? cursor : centre));
    } else {
      // Each of the box's axes (the layer's own) is scaled along the world axis its data lies along as first placed.
      const p = physical(t, start);
      if (p) {
        const factors: Vec3 = [1, 1, 1];
        for (let k = 0; k < 3; ++k) {
          const along = [0, 1, 2].map((j) => Math.abs(p[4 * order[j] + k]));
          factors[along.indexOf(Math.max(...along))] = change.factors[k];
        }
        m = scaleManual(base, factors);
      }
    }
    if (m !== undefined) this.applyManual(m, done);
    if (done) this.frameBase = undefined;
  }

  /** The box's card: the hand-made transform's numbers as readouts, Flip along each axis, Restore. */
  private frameCard(host: HTMLElement): Disposer {
    const name = this.layer();
    const t = name ? this.ctx.viewer.layerTransform(name) : undefined;
    const named = t !== undefined && ["x", "y", "z"].every((n) => t.output.names.includes(n));
    const axes = named ? ["x", "y", "z"] : (t?.output.names ?? ["x", "y", "z"]);
    const values = readoutRows(axes, [
      { label: "Rotation", unit: "°" },
      { label: "Translation", unit: this.mm },
      { label: "Scale", unit: "×" },
    ]);
    const flips = [0, 1, 2].map((k) =>
      el("button", {
        type: "button",
        "aria-pressed": "false",
        "aria-label": `Flip along ${axes[k]}`,
        onclick: () => this.applyManual({ ...this.saved.manual, flip: this.saved.manual.flip.map((f, i) => (i === k ? !f : f)) as Manual["flip"] }, true),
      }, axes[k].toUpperCase()),
    );
    const restore = button("Restore", () => this.restore(), "Put the layer back where it was before registering", "btn small");
    const sync = () => {
      const m = this.saved.manual;
      values.set(0, m.rotate.map((v) => v.toFixed(1)));
      values.set(1, m.translate.map(fmt));
      values.set(2, m.scale.map((v) => v.toFixed(3)));
      flips.forEach((b, k) => b.setAttribute("aria-pressed", String(m.flip[k])));
      restore.disabled = this.saved.base === undefined && this.saved.start === undefined;
    };
    sync();
    host.append(
      values.element,
      el("div", { class: "row" }, el("span", { class: "muted" }, "Flip"), el("div", { class: "segmented", role: "group", "aria-label": "Flip" }, ...flips), el("span", { class: "spacer" }), restore),
    );
    this.frameCardSync = sync;
    return () => {
      if (this.frameCardSync === sync) this.frameCardSync = undefined;
    };
  }

  /** Moves the views to a pair: its fixed point, else where the moving layer puts its moving one. */
  private goTo(q: Pair): void {
    const name = this.layer();
    const t = name && this.ctx.viewer.layerTransform(name);
    const p = t ? physical(t) : undefined;
    if (!t || !p) return;
    const at = q.fixed ?? (q.moving && apply4(p, q.moving));
    const position = at && this.toGlobal(t, at);
    if (position) this.ctx.viewer.setPosition(position);
  }

  // ------------------------------------------------ panel

  /**
   * Draws the panel once into `host` and keeps it up to date in place
   * (plugins/README.md, "Building a panel"): controls are set from the state
   * with `set()`, and what changes shape (the pairs, the axes of a newly
   * chosen layer) is a `region()`, so a change of state never takes a value
   * from under the person typing it, closes a select or ends a drag.
   */
  render(host: HTMLElement): () => void {
    const ctx = this.ctx;
    const lines: Record<Part, StatusLine> = { align: statusLine(), straighten: statusLine(), warp: statusLine(), file: statusLine(), image: statusLine() };
    this.lines = lines;
    const all = () => this.candidates();

    // Nothing to move: only this, and its action.
    const empty = region((text: string) => emptyState(text, { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") }));

    // ---- the two images: the one that moves and the one that stays. Another choice stops an alignment, and compares the new two.
    const choose = (patch: Partial<Saved>) => {
      this.aligning?.abort();
      for (const s of Object.values(lines)) s.clear();
      const compare = this.comparing()?.mode;
      if (compare !== undefined) this.setCompare(undefined);
      this.save(patch);
      if (compare !== undefined) this.setCompare(compare);
    };
    const stays = select([], "", (v) => choose({ stays: v }), "Image that stays");
    const layer = select([], "", (v) => {
      choose({ layer: v || undefined, look: undefined, base: undefined, pairs: [], marks: undefined, start: undefined, manual: identityManual(this.saved.manual.around) });
    }, "Moving layer");
    const skipped = region((text: string) => (text ? el("p", { class: "hint" }, `Only 3-D layers can be moved: ${text}.`) : null), { class: "rg-wide" });

    // ---- Align: by brightness, in the worker.
    const allow = select(
      [
        ["rigid", "Position, angle"],
        ["similarity", "Position, angle, size"],
        ["affine", "All, with shear"],
      ],
      "similarity",
      (v) => this.save({ allow: v as AlignModel }),
      "May change",
    );
    const near = select(
      [
        ["all", "Every way round"],
        ["near", "Near where it is"],
      ],
      "all",
      (v) => this.save({ near: v === "near" ? true : undefined }),
      "Search",
    );
    const align = button("Align", () => void this.align(), undefined, "btn primary small");
    const stopAlign = button("Cancel", () => this.aligning?.abort());
    const cannot = el("p", { class: "hint" });
    const which = (["before", "plain", "sized"] as const).map((w) => el("button", { type: "button", "data-shows": w, onclick: () => this.showAligned(w) }));
    const whichRow = el("div", { class: "segmented", role: "group", "aria-label": "Show the layer before or after aligning" }, ...which);
    const outcome = region((key: { answer: AlignAnswer; found: Placement; sized: string } | null) => {
      if (key === null) return null;
      const { result, levels } = key.answer;
      const { found } = key;
      const level = ({ level, of, voxelSize }: AlignAnswer["levels"]["fixed"]) => readout(fmt(voxelSize), of > 1 ? `${this.mm && `${this.mm}, `}level ${level + 1} of ${of}` : this.mm);
      const row = (label: string, ...values: HTMLElement[]) => [el("span", { class: "rg-label" }, label), el("span", { class: "rg-values" }, ...values)];
      return el(
        "div",
        { class: "stack" },
        result.other && result.apart !== undefined ? el("p", { class: "rg-two", role: "status" }, whichRight(result, key.sized)) : null,
        el(
          "div",
          { class: "rg-lead" },
          ...row("Moved", readout(fmt(found.shifted), this.mm), readout(found.turned.toFixed(1), "°"), readout(found.scale.toFixed(3), "× size")),
          ...row("Match", readout(`${result.before.toFixed(2)} → ${found.after.toFixed(2)}`, "of 1")),
          ...row("Two searches", readout(fmt(found.repeat), `${this.mm} apart`.trim())),
          ...(JSON.stringify(levels.moving) === JSON.stringify(levels.fixed) ? row("Voxels read", level(levels.fixed)) : [...row("Voxels, moves", level(levels.moving)), ...row("Voxels, stays", level(levels.fixed))]),
        ),
        key.answer.unread ? el("p", { class: "hint" }, incomplete(true)) : null,
        el("p", { class: "hint" }, "A better match is not proof of the right place, and gives no error in mm. Check it in the views."),
      );
    });

    // ---- Check: the two images compared in the views.
    const modes = ([undefined, ...COMPARE_MODES] as const).map((mode) =>
      el("button", { type: "button", "data-mode": mode ?? "off", onclick: () => this.setCompare(mode) }, { off: "Off", blend: "Blend", checker: "Squares", wipe: "Wipe" }[mode ?? "off"]),
    );
    const modeRow = el("div", { class: "segmented", role: "group", "aria-label": "Compare in the views" }, ...modes);
    /** The one number a comparison has: drawn again only when the comparison is another. */
    let amount: Slider | undefined;
    const amounts = region((mode: CompareMode | null) => {
      amount = undefined;
      if (mode === null) return null;
      const set = (v: number) => {
        this.setCompareAmount(mode === "checker" ? v : v / 100);
        this.syncWipe();
      };
      const label = { blend: "Moving image", checker: "Square side", wipe: "Line at" }[mode];
      const range = mode === "checker" ? { min: 8, max: 256, step: 1, unit: "px" } : { min: 0, max: 100, step: 1, unit: "%" };
      amount = slider(this.compareAmount() * (mode === "checker" ? 1 : 100), { ...range, label, oninput: set, onchange: set });
      return el("label", { class: "rg-amount" }, el("span", {}, label), amount);
    });

    // ---- Transform: Freeview's Transform Volume, a tab for each of rotate, translate, scale and flip.
    const tabButtons = (
      [
        ["rotate", "Rotate"],
        ["translate", "Translate"],
        ["scale", "Scale"],
        ["flip", "Flip"],
      ] as [Tab, string][]
    ).map(([id, title]) => el("button", { type: "button", role: "tab", "data-tab": id, onclick: () => ((this.tab = id), showTab()) }, title));
    // The arrow keys move between the tabs, one tab stop for the row.
    const tabList = el("div", { class: "segmented", role: "tablist", "aria-label": "Transform" }, ...tabButtons);
    roving(tabList, { items: () => tabButtons, orientation: "horizontal", tabStop: true, onMove: (t) => t.click() });
    let axes: { slider: Slider; get: (m: Manual) => number }[] = [];
    let flips: OnOff[] = [];
    let around: Settable<HTMLSelectElement, string> | undefined;
    let centre: HTMLButtonElement | undefined;
    let bodies: Partial<Record<Tab, HTMLElement>> = {};
    const showTab = () => {
      for (const b of tabButtons) {
        const shown = b.getAttribute("data-tab") === this.tab;
        b.setAttribute("aria-selected", String(shown));
        b.setAttribute("tabindex", shown ? "0" : "-1");
      }
      for (const [id, body] of Object.entries(bodies)) body.hidden = id !== this.tab;
    };
    /** The tabs' controls, for the moving layer: drawn again only when the layer (its axes, its size) changes. */
    const transform = region((key: { enabled: boolean; labels: string[]; mm: string; ranges: { max: number; step: number }[] }) => {
      const disabled = !key.enabled;
      /** One axis: the slider moves the layer as it is dragged; a typed value may go beyond its ends. */
      const axis = (k: number, tab: string, o: { min: number; max: number; step: number; unit: string; get: (m: Manual) => number; set: (m: Manual, v: number) => Manual | undefined }) => {
        const s = slider(o.get(this.saved.manual), {
          min: o.min,
          max: o.max,
          step: o.step,
          unit: o.unit,
          label: `${tab} ${key.labels[k]}`,
          unbounded: true,
          disabled,
          oninput: (v) => {
            const m = o.set(this.saved.manual, v);
            if (m) this.applyManual(m, false);
          },
          onchange: (v) => {
            const m = o.set(this.saved.manual, v);
            if (m) this.applyManual(m, true);
            else s.set(o.get(this.saved.manual));
          },
        });
        axes.push({ slider: s, get: o.get });
        return el("label", { class: "rg-axis" }, el("span", {}, key.labels[k]), s);
      };
      const set = (part: "rotate" | "translate" | "scale", k: number) => (m: Manual, v: number) => ({ ...m, [part]: m[part].map((x, i) => (i === k ? v : x)) as Vec3 });
      axes = [];
      around = select(
        [
          ["centre", "The volume's centre"],
          ["cursor", "The cursor (the views' centre)"],
        ],
        this.saved.manual.around,
        (v) => this.save({ manual: { ...this.saved.manual, around: v === "cursor" ? "cursor" : "centre" } }),
        "Rotate around",
      );
      centre = button("Move centre to cursor", () => this.centreToCursor());
      flips = [0, 1, 2].map((k) =>
        checkbox(`Flip ${key.labels[k]}`, this.saved.manual.flip[k], (on) => this.applyManual({ ...this.saved.manual, flip: this.saved.manual.flip.map((f, i) => (i === k ? on : f)) as Manual["flip"] }, true), { disabled }),
      );
      bodies = {
        rotate: el(
          "div",
          { class: "stack", role: "tabpanel" },
          ...[0, 1, 2].map((k) => axis(k, "Rotate", { min: -180, max: 180, step: 0.5, unit: "°", get: (m) => m.rotate[k], set: set("rotate", k) })),
          field("Rotate around", around, { info: "Chosen before turning: once the volume is turned, it turns about the same point until the angles are back at 0, as in Freeview." }),
        ),
        translate: el(
          "div",
          { class: "stack", role: "tabpanel" },
          ...[0, 1, 2].map((k) => axis(k, "Translate", { min: -key.ranges[k].max, max: key.ranges[k].max, step: key.ranges[k].step, unit: key.mm, get: (m) => m.translate[k], set: set("translate", k) })),
          el("div", { class: "row" }, centre),
        ),
        // Scale: 0.5 to 2 on the slider (Freeview's range), any value above 0 typed.
        scale: el(
          "div",
          { class: "stack", role: "tabpanel" },
          ...[0, 1, 2].map((k) => axis(k, "Scale", { min: 0.5, max: 2, step: 0.001, unit: "×", get: (m) => m.scale[k], set: (m, v) => (v > 0 ? set("scale", k)(m, v) : undefined) })),
        ),
        flip: el("div", { class: "stack", role: "tabpanel" }, ...flips),
      };
      showTab();
      return Object.values(bodies);
    });
    const restore = button("Restore to original", () => this.restore());
    const following = checkbox(
      "Apply to all visible volumes",
      this.saved.all === true,
      (on) => {
        this.save({ all: on });
        this.syncFollowers(on);
      },
      { info: "Every other visible image and segmentation moves as this layer does, as Freeview's Apply to all visible volumes; cleared, they go back where their files put them." },
    );

    // ---- Straighten with four landmarks.
    const marks = [0, 1, 2, 3].map((i) => el("button", { class: "btn outline small", type: "button", "aria-label": `Mark #${i + 1} at the views' centre`, onclick: () => this.markHere(i) }));
    const directions = ([0, 1] as const).map((k) =>
      select(
        DIRECTIONS.map((d): [string, string] => [d, d]),
        (this.saved.lines ?? ["P→A", "I→S"])[k],
        (v) => {
          const lines = [...(this.saved.lines ?? ["P→A", "I→S"])] as [Direction, Direction];
          lines[k] = v as Direction;
          this.save({ lines });
        },
        k === 0 ? "#1 → #2 points" : "#3 → #4 points",
      ),
    );
    const straighten = button("Straighten", () => this.straightenNow(), undefined, "btn small");

    // ---- Landmark pairs.
    const pairCount = readout(0, "pairs");
    const editInViews = button("Edit in views", () => this.ctx.views.select(this.ctx.views.selected() === "frame" ? undefined : "frame"), "The layer's box in the 2-D views: drag it to move the layer, its ring to turn it, its corners to scale it (Shift: alike)");
    const fixedHere = button("Fixed here", () => this.mark("fixed"));
    const movingHere = button("Moving here", () => this.mark("moving"));
    const placePairs = button("Place pairs", () => this.setPlacing(this.placing === undefined), "Clicks in the views place landmarks: a fixed point, then its partner in the moving layer");
    const placeHint = el("p", { class: "hint" });
    const pairs = region((key: { pairs: Pair[]; errors: (number | undefined)[]; names: string[] }) => {
      if (key.pairs.length === 0) return null;
      // In x, y, z order (or the layer's own names'), whatever order the layer keeps its dimensions in.
      const order = [0, 1, 2].sort((a, b) => (key.names[a] ?? "").localeCompare(key.names[b] ?? ""));
      const v = (p?: Vec3) => (p ? order.map((k) => p[k].toFixed(1)).join(", ") : "—");
      const axes = order.map((k) => key.names[k]).join(", ");
      const rows = key.pairs.map((q, i) =>
        el(
          "tr",
          {},
          el("td", {}, String(i + 1)),
          el(
            "td",
            {},
            checkbox(`Use pair ${i + 1}`, q.on, (on) => {
              this.save({ pairs: this.saved.pairs.map((x) => (x.id === q.id ? { ...x, on } : x)) });
              this.refit(true);
            }, { hideLabel: true }),
          ),
          el("td", { class: "readout" }, v(q.fixed)),
          el("td", { class: "readout" }, v(q.moving)),
          el("td", { class: "readout" }, key.errors[i] === undefined ? "" : fmt(key.errors[i]!)),
          el(
            "td",
            { class: "rg-actions" },
            iconButton("target", `Go to pair ${i + 1}`, () => this.goTo(q)),
            iconButton("close", `Remove pair ${i + 1}`, () => {
              this.save({ pairs: this.saved.pairs.filter((x) => x.id !== q.id) });
              this.refit(true);
            }),
          ),
        ),
      );
      return el("table", { class: "rg-pairs" }, el("thead", {}, el("tr", {}, ...["#", "Use", `Fixed ${axes} (mm)`, `Moving ${axes} (mm)`, "Error", ""].map((x) => el("th", {}, x)))), el("tbody", {}, ...rows));
    });
    const model = select(
      (["translation", "rigid", "similarity", "affine"] as Model[]).map((m): [string, string] => [m, `${m[0].toUpperCase()}${m.slice(1)} (${MINIMUM[m]}+ pairs)`]),
      this.saved.model,
      (v) => {
        this.save({ model: v as Model });
        this.refit(true);
      },
      "Model",
    );
    const live = toggle("Live", this.saved.live, (on) => this.save({ live: on }), { info: "Moves the layer with each pair; when off, Apply moves it." });
    const stats = region((key: { text: string; error: boolean }) => (key.text ? el("p", { class: key.error ? "hint" : "readout" }, key.text) : null));
    const apply = button("Apply", () => this.apply(), undefined, "btn small");
    const clearPairs = button("Clear pairs", () => this.save({ pairs: [] }));
    const warp = button("Warp through the pairs", () => void this.warp());

    // ---- Transform file.
    const transformFormat = select(
      [
        ["lta", "FreeSurfer LTA"],
        ["itk", "ITK / ANTs"],
        ["plain", "4 × 4 text"],
      ],
      this.transformFormat,
      (v) => {
        this.transformFormat = v as typeof this.transformFormat;
        this.keepFormats();
      },
      "Format",
    );
    const file = el("input", { type: "file", accept: ".txt,.lta,.mat,.tfm,.xfm,.dat", hidden: true, "aria-label": "Transform file to import" }) as HTMLInputElement;
    file.addEventListener("change", () => {
      const chosen = file.files?.[0];
      // Emptied, so choosing the same file again (after mending it, or the fixed image) reads it again.
      file.value = "";
      if (chosen) void this.importFile(chosen);
    });
    const saveTransform = button("Save transform", () => void this.exportFile(this.transformFormat));
    const importButton = button("Import…", () => file.click());

    // ---- Image.
    const imageFormat = select(
      [
        ["nii.gz", "NIfTI (.nii.gz)"],
        ["nii", "NIfTI (.nii)"],
        ["mgz", "FreeSurfer (.mgz)"],
        ["mgh", "FreeSurfer (.mgh)"],
        ["zarr", "OME-Zarr"],
      ],
      this.imageFormat,
      (v) => {
        this.imageFormat = v as ImageFormat;
        this.keepFormats();
      },
      "Format",
    );
    const voxels = select(
      [
        ["resample", "Resampled"],
        ["header", "Unchanged (new header)"],
      ],
      this.headerOnly ? "header" : "resample",
      (v) => ((this.headerOnly = v === "header"), sync()),
      "Voxels",
    );
    const method = select(
      [
        ["nearest", "Nearest neighbour"],
        ["linear", "Trilinear"],
        ["cubic", "Cubic"],
      ],
      this.method,
      (v) => (this.method = v as Method),
      "Sample method",
    );
    const grid = select([], "", (v) => (this.grid = v), "Onto the grid of");
    const lookAt = select([], "", (v) => this.look(v), "Image compared");
    const lookRow = field("Look at", lookAt, { info: "The image that moves as it is placed, or as it is bent. The other is hidden." });
    const saveImage = button("Save image…", () => void this.saveImage(), undefined, "btn small");
    const cancel = button("Cancel", () => this.saving?.abort());

    const part = (title: string, about: string | undefined, ...children: HTMLElement[]) =>
      el("section", { class: "stack" }, el("h3", { class: "section-title" }, title, about === undefined ? null : info(about, `About ${title}`)), ...children);
    const main = el(
      "div",
      { class: "rg" },
      // In the order of the task: which image moves and which stays; align; check; save.
      el("div", { class: "rg-lead" }, el("span", { class: "rg-label" }, "Moves"), layer, el("span", { class: "rg-label" }, "Stays"), stays, skipped),
      part(
        "Align",
        "Finds where the brightness of one image best predicts the other's (mutual information), so the two may differ in contrast. It searches coarse to fine on small copies, in this browser. When it finds no place it can trust, nothing moves.",
        el(
          "div",
          { class: "grid-2" },
          field("May change", allow, { info: "Position and angle for two scans of one head. Size too for another scanner, or tissue that shrank. When the images show different parts, size and shear can stretch one wrongly." }),
          field("Search", near, { info: "Every way round finds an image lying in any direction. Near where it is trusts the present placement, for an image that shows only a part, or is alike from several sides." }),
        ),
        el("div", { class: "row" }, align, stopAlign),
        cannot,
        lines.align,
        whichRow,
        outcome,
      ),
      part("Check", "Draws the two images together in the sections. Look along edges both show: the brain's outline, the ventricles. Off draws them as before.", lookRow, modeRow, amounts),
      part(
        "By hand",
        "Edit in views: drag the layer's box to move it, its ring to turn it, its corners to scale it. Place pairs: click a feature in the image that stays, then the same one in the image that moves, and so on; the layer is fitted to them.",
        el("div", { class: "row" }, editInViews, placePairs, pairCount),
        placeHint,
        card(
          "registration.transform",
          "Exact values",
          { open: false, info: "The same transform the layer's box in the views moves, turns and scales." },
          tabList,
          transform,
          el("div", { class: "row" }, restore),
          following,
        ),
        card(
          "registration.landmarks",
          "Pairs",
          { info: "Each pair is a point in the image that stays (fixed) and its match in the image that moves. Mark a fixed point at the mouse: Alt+F, its match: Alt+M. Drag a numbered point in a view to move it." },
          el("div", { class: "row" }, fixedHere, movingHere),
          pairs,
          field("Model", model),
          live,
          stats,
          el("div", { class: "row" }, apply, clearPairs),
          el(
            "div",
            { class: "row" },
            warp,
            info("A new layer: the moving image warped so each fixed point lands on its pair, smoothly between (a thin-plate spline; four pairs or more, not all in one plane). It is computed as you view it; the moving layer stays as it is.", "About Warp"),
          ),
          lines.warp,
        ),
        card(
          "registration.straighten",
          "Straighten",
          { info: "As Freeview's landmarks: mark four points at the views' centre; the line #1 → #2 is turned onto one axis and #3 → #4 as near another as it can, about the volume's centre (the AC to the PC onto P → A, say)." },
          el("div", { class: "row" }, ...marks),
          el("div", { class: "grid-2" }, field("#1 → #2 points", directions[0]), field("#3 → #4 points", directions[1])),
          el("div", { class: "row" }, straighten),
          lines.straighten,
        ),
      ),
      part(
        "Save",
        "The transform is the layer's new placement relative to its file's, moving to fixed RAS mm. Imports LTA, ITK / ANTs (.txt, .mat), 4 × 4 text and MNI .xfm; register.dat and FSL .mat are read against the image that stays.",
        field("Format", transformFormat),
        el("div", { class: "row" }, saveTransform, importButton, file),
        lines.file,
        card(
          "registration.image",
          "Moved image",
          {},
          el(
            "div",
            { class: "grid-2" },
            field("Format", imageFormat),
            field("Voxels", voxels, { info: "Resampled: the voxels moved into the grid, as Freeview saves a moved volume. Unchanged: the voxels as they are, with the new placement in the header." }),
            field("Sample method", method, { info: "Labels are always resampled nearest neighbour." }),
            field("Onto the grid of", grid),
          ),
          el("div", { class: "row" }, saveImage, cancel),
          lines.image,
        ),
      ),
    );
    const warps = this.warps.render();
    const fits = this.fits.render();
    // (Where it comes in the task: after Align.)
    main.insertBefore(fits.element, main.children[2]);
    host.append(empty, main, warps.element);

    /** Brings the panel up to date with the state, the layers and the fit. */
    const sync = () => {
      const { saved } = this;
      warps.sync();
      const candidates = all();
      const why = notOffered(ctx.viewer.layers().map((l) => ({ name: l.name, type: l.type, rank: ctx.viewer.layerTransform(l.name)?.rank })));
      if (candidates.length === 0) empty.update(why ? `No 3-D layer to move: ${why}.` : "No 3-D layer to move.");
      empty.hidden = candidates.length > 0;
      main.hidden = candidates.length === 0;
      if (candidates.length === 0) return;
      skipped.update(why);
      fits.sync();
      const bent = this.bentImages();
      const own = this.layer();
      lookRow.hidden = bent.length === 0;
      setOptions(lookAt, [...(own === undefined ? [] : [[own, own] as [string, string]]), ...bent.map((n): [string, string] => [n, n])], this.shown() ?? "");

      const name = this.layer();
      const has = name !== undefined;
      const t = name ? ctx.viewer.layerTransform(name) : undefined;
      setOptions(layer, [["", "Choose…"], ...candidates.map((n): [string, string] => [n, n])], name ?? "");

      // Align.
      const others = this.others();
      const still = this.stays();
      setOptions(stays, still === undefined ? [["", "No other image"]] : others.map((n): [string, string] => [n, n]), still ?? "");
      stays.disabled = still === undefined;
      allow.set(saved.allow ?? "similarity");
      near.set(saved.near ? "near" : "all");
      const running = this.aligning !== undefined;
      const cannotSay = running ? undefined : this.cannotAlign();
      cannot.textContent = cannotSay ?? "";
      cannot.hidden = cannotSay === undefined;
      align.disabled = running || cannotSay !== undefined;
      allow.disabled = near.disabled = running;
      stopAlign.hidden = !running;
      const done = this.alignment();
      const after = done?.aligned.after ?? [];
      const sized = done?.aligned.sized ?? "";
      outcome.update(done === undefined ? null : { answer: done.aligned.answer, found: (after.find((p) => p.shows === done.shows) ?? after[0]).found, sized });
      whichRow.hidden = done === undefined;
      for (const b of which) {
        const w = b.getAttribute("data-shows") as Shown;
        b.hidden = w !== "before" && !after.some((p) => p.shows === w);
        b.textContent = w === "before" ? "Before" : after.length < 2 ? "Aligned" : w === "plain" ? "Position, angle" : sized;
        b.setAttribute("aria-pressed", String(w === done?.shows));
      }

      // Check.
      const comparing = this.comparing();
      for (const b of modes) {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-mode") === (comparing?.mode ?? "off")));
        b.disabled = still === undefined || !has;
      }
      amounts.update(comparing?.mode ?? null);
      amount?.set(this.compareAmount() * (comparing?.mode === "checker" ? 1 : 100));

      // Transform.
      const named = t !== undefined && ["x", "y", "z"].every((n) => t.output.names.includes(n));
      const labels = named ? ["X (L-R)", "Y (P-A)", "Z (I-S)"] : (t?.output.names ?? ["x", "y", "z"]).map((n) => n.toUpperCase());
      const order = t ? axisOrder(t.output.names) : ([0, 1, 2] as const);
      const size = t ? this.extent(t, saved.start ?? Array.from(t.matrix)) : undefined;
      const ranges = [0, 1, 2].map((k) => {
        const extent = size?.[order[k]] ?? 256;
        const step = translationStep(extent);
        return { max: Number((Math.ceil(extent / step) * step).toPrecision(6)), step };
      });
      transform.update({ enabled: t !== undefined, mm: this.mm, labels, ranges });
      for (const a of axes) a.slider.set(a.get(saved.manual));
      flips.forEach((f, k) => f.set(saved.manual.flip[k]));
      around?.set(saved.manual.around);
      if (around) around.disabled = !t || turned(saved.manual);
      if (centre) centre.disabled = !t;
      tabButtons.forEach((b) => (b.disabled = !t));
      restore.disabled = saved.base === undefined && saved.start === undefined;
      following.set(saved.all === true);
      following.input.disabled = !has;

      // Straighten.
      marks.forEach((b, i) => {
        // Marked: the number and a check icon (its accessible name says so); not yet: "here".
        if (saved.marks?.[i]) {
          const mark = icon("check");
          mark.setAttribute("aria-hidden", "true");
          b.replaceChildren(`#${i + 1} `, mark);
          b.setAttribute("aria-label", `#${i + 1}, marked; mark again here`);
        } else {
          b.replaceChildren(`#${i + 1} here`);
          b.removeAttribute("aria-label");
        }
        b.disabled = !has;
      });
      directions.forEach((d, k) => d.set((saved.lines ?? ["P→A", "I→S"])[k]));
      straighten.disabled = !has || !saved.marks || saved.marks.length < 4 || saved.marks.some((m) => !m);

      // Landmarks.
      const r = this.result;
      pairs.update({ pairs: saved.pairs, errors: this.pairErrors(), names: t?.output.names ?? ["x", "y", "z"] });
      pairCount.hidden = saved.pairs.length === 0;
      pairCount.set({ value: saved.pairs.length, unit: saved.pairs.length === 1 ? "pair" : "pairs" });
      fixedHere.disabled = movingHere.disabled = placePairs.disabled = !has;
      editInViews.disabled = !has || this.frame === undefined;
      editInViews.setAttribute("aria-pressed", String(ctx.views.selected() === "frame"));
      if (!has && this.placing !== undefined) this.setPlacing(false);
      placePairs.setAttribute("aria-pressed", String(this.placing !== undefined));
      placePairs.textContent = this.placing !== undefined ? "Stop placing" : "Place pairs";
      placeHint.hidden = this.placing === undefined;
      placeHint.textContent = this.nextRole() === "fixed" ? "Click a feature in the fixed data." : "Click the same feature in the moving layer.";
      model.set(saved.model);
      live.set(saved.live);
      stats.update(
        r === undefined
          ? { text: "", error: false }
          : "error" in r
            ? { text: r.error, error: true }
            : (() => {
                const { determinant, scales } = describe(r.matrix);
                return { text: `RMS ${`${fmt(r.rms)} ${this.mm}`.trim()}, largest ${`${fmt(r.max)} ${this.mm}`.trim()} · scales ${scales.map((s) => s.toFixed(3)).join(", ")}${determinant < 0 ? " · mirrored" : ""}`, error: false };
              })(),
      );
      apply.disabled = !has || saved.live || r === undefined || "error" in r;
      clearPairs.disabled = saved.pairs.length === 0;
      warp.disabled = !has;

      // Transform file and image.
      transformFormat.set(this.transformFormat);
      saveTransform.disabled = importButton.disabled = !has;
      const segmentation = ctx.viewer.layers().find((l) => l.name === name)?.type === "segmentation";
      const grids = this.grids(name);
      if (this.grid && this.grid !== ENLARGE && !grids.includes(this.grid)) this.grid = "";
      imageFormat.set(this.imageFormat);
      voxels.set(this.headerOnly ? "header" : "resample");
      method.set(segmentation ? "nearest" : this.method);
      method.disabled = this.headerOnly || segmentation;
      setOptions(grid, [["", "Its own (cropped to it)"], [ENLARGE, "Its own, enlarged to hold it all"], ...grids.map((g): [string, string] => [g, g])], this.grid);
      grid.disabled = this.headerOnly;
      saveImage.disabled = !has || this.saving !== undefined;
      cancel.hidden = this.saving === undefined;
    };
    this.panelUpdate = sync;
    sync();
    return () => {
      if (this.panelUpdate === sync) this.panelUpdate = undefined;
      if (this.lines === lines) this.lines = undefined;
      this.warps.hide(warps.element);
      this.fits.hide();
    };
  }
}

/**
 * Rows of values shown in a card: a muted label, then x, y and z as
 * readouts under their names, the unit muted after them (`wide`: one value
 * across the three).  `set(row, values)` shows others; undefined hides the row.
 */
function readoutRows(axes: string[], rows: { label: string; unit: string; chosen?: boolean; wide?: boolean }[]): { element: HTMLElement; set(row: number, values: string[] | undefined): void } {
  const element = el("div", { class: "view-card-values" }, el("span"), ...axes.map((a) => el("span", { class: "view-card-axis" }, a)), el("span"));
  const parts = rows.map((r) => {
    const label = el("span", { class: `view-card-label${r.chosen ? " chosen" : ""}` }, r.label);
    const cells = (r.wide ? [0] : [0, 1, 2]).map(() => readout("", undefined, r.wide ? { class: "view-card-wide" } : {}));
    const unit = el("span", { class: "readout-unit" }, r.unit);
    element.append(label, ...cells, unit);
    return { all: [label, ...cells, unit], cells };
  });
  return {
    element,
    set(row, values) {
      const part = parts[row];
      part.all.forEach((e) => (e.hidden = values === undefined));
      part.cells.forEach((c, i) => c.set(values?.[i] ?? ""));
    },
  };
}

/** A select's options, replaced only when they change (so an open select stays open), and its value. */
function setOptions(s: Settable<HTMLSelectElement, string>, options: [string, string][], value: string): void {
  const key = JSON.stringify(options);
  if (s.getAttribute("data-options") !== key) {
    s.setAttribute("data-options", key);
    s.replaceChildren(...options.map(([v, text]) => el("option", { value: v }, text)));
    s.value = value;
  }
  s.set(value);
}

const STYLE = `
.rg { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sp-6); }
.rg-said { overflow-wrap: anywhere; }
.rg .section-title { margin: 0; }
.rg-two { margin: 0; }
.rg-values { display: flex; flex-wrap: wrap; gap: 0 var(--sp-5); }
.rg-amount { display: grid; grid-template-columns: 84px minmax(0, 1fr); align-items: center; gap: var(--sp-3); }
.rg-amount > span:first-child { color: var(--muted); white-space: nowrap; }
.rg-wipe { position: absolute; overflow: hidden; pointer-events: none; }
.rg-wipe-line { position: absolute; top: 0; bottom: 0; left: var(--at); width: 1px; background: var(--view-ink-text); box-shadow: 0 0 0 1px var(--view-ink-keyline); }
.rg-wipe-handle {
  position: absolute; top: 50%; left: var(--at); width: 24px; height: 44px; transform: translate(-50%, -50%);
  pointer-events: auto; cursor: ew-resize; touch-action: none;
}
.rg-wipe-handle::before { content: ""; position: absolute; inset: 8px 9px; background: var(--view-ink-text); outline: 1px solid var(--view-ink-keyline); }
.rg-wipe-handle:hover::before { background: var(--view-ink-hover); }
.rg-wipe-handle:focus-visible { outline: 2px solid var(--view-ink-hover); outline-offset: -2px; }
.rg-wipe-left, .rg-wipe-right {
  position: absolute; bottom: var(--sp-2); max-width: 40%; padding: 0 var(--sp-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--fs-caption); color: var(--view-ink-text); background: var(--view-ink-label);
}
.rg-wipe-left { right: calc(100% - var(--at) + var(--sp-3)); }
.rg-wipe-right { left: calc(var(--at) + var(--sp-3)); }
.rg-lead { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: var(--sp-2) var(--sp-4); }
.rg-label { color: var(--muted); white-space: nowrap; }
.rg-lead > .rg-wide { grid-column: 1 / -1; }
.rg-lead > .rg-wide:empty, .rg-lead > [hidden] { display: none; }
.rg-axis { display: grid; grid-template-columns: 56px minmax(0, 1fr); align-items: center; gap: var(--sp-3); }
.rg-axis > span { color: var(--muted); font-size: var(--fs-body); white-space: nowrap; }
.rg-pairs { width: 100%; border-collapse: collapse; font-size: var(--fs-body); }
.rg-pairs th { text-align: left; color: var(--faint); font-weight: 500; font-size: var(--fs-caption); padding: var(--sp-1) var(--sp-2); }
.rg-pairs td { padding: var(--sp-1) var(--sp-2); border-top: 1px solid var(--line); }
.rg-actions { white-space: nowrap; text-align: right; }
`;

let instance: Registration | undefined;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = el("style", {}, STYLE);
    document.head.append(style);
    ctx.subscriptions.push(() => style.remove());
    const registration = (instance = new Registration(ctx));
    ctx.subscriptions.push(() => {
      if (instance === registration) instance = undefined;
    });
    ctx.ui.panel(REGISTRATION_PANEL, (host) => registration.render(host));
    ctx.commands.register("registration.fixedHere", () => registration.mark("fixed"));
    ctx.commands.register("registration.movingHere", () => registration.mark("moving"));
  },
  turnedOff: () => instance?.endCompare(),
};
