/**
 * Download region: a box over the views, lined up with a section, saved from
 * an image layer's own store at one of its voxel sizes.  Here: the panel,
 * the box in the views (a `frame`), what each voxel size costs, and the
 * save.  The geometry is in ./box.ts, the reading and writing in
 * ./region_worker.ts.
 *
 * The box is kept in millimetres along x, y and z as the image is shown
 * (its layer's transform included), so it stays where it is when the voxel
 * size changes, and a file lies where the box was seen.
 */
import type { Disposer, LayerTransform, PlatformContext, PluginModule, SharedBox, ViewFrameChange, ViewPanelInfo, ViewShape, ViewShapeHandle } from "@ngplatform/sdk";
import { button, checkbox, clear, downloadBlob, el, emptyState, field, info, numberInput, region, safeFileName, select, slider, type StatusLine, statusLine } from "@ngplatform/sdk/dom";
import { bytesText, mmText } from "@ngplatform/sdk/format";
import { identity4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";
import { incomplete } from "@ngplatform/sdk/pieces";
import { makerText, makeRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { asJob } from "@ngplatform/sdk/work";
import { boxPicker } from "@ngplatform/sdk/boxes";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { globalSpace, mmOf, placement } from "../annotations/geometry.js";
import { axisOrder, eulerOf, rotationOf } from "../registration/manual.js";
import { sectionOf } from "../scale-navigator/locator.js";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import { storeOf } from "../volume-view/sources.js";
import { type Box, edgesOf, gridFor, isStraight, lineUp, type PlacedLevel, type SaveGrid, type Section, shareOutside, straighten, unit, type Values } from "./box.js";
import { type Cost, costly, MAX_FILE, MAX_IN_MEMORY, tooLarge } from "./cost.js";
import { DOWNLOAD_REGION_PANEL } from "./manifest.js";
import type { CostRequest, Format, Opened, SaveRequest } from "./region_worker.js";

export interface Saved {
  layer?: string;
  box?: Box;
  /** The size of a screen pixel when the box was lined up (mm): the voxel size to begin with. */
  pixel?: number;
  slice: boolean;
  values: Values;
  /** The level chosen (0 the finest); none: the one nearest the screen's that is not too large. */
  level?: number;
}

const isVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

export function readSaved(raw: unknown): Saved {
  const s = (raw ?? {}) as Partial<Saved>;
  const b = s.box as Partial<Box> | undefined;
  const box = b && isVec(b.centre) && isVec(b.size) && Array.isArray(b.axes) && b.axes.length === 3 && b.axes.every(isVec) ? (b as Box) : undefined;
  return {
    layer: typeof s.layer === "string" ? s.layer : undefined,
    box,
    pixel: typeof s.pixel === "number" && s.pixel > 0 ? s.pixel : undefined,
    slice: s.slice === true,
    values: s.values === "upright" ? "upright" : "tilted",
    level: Number.isInteger(s.level) ? s.level : undefined,
  };
}

/** What the plugin asks of its worker (a fake one in the tests). */
export interface RegionWorker {
  request<T>(message: object, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<T>;
  dispose(): void;
}

class RegionClient implements RegionWorker {
  private readonly rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./region_worker.ts", import.meta.url), { type: "module", name: "download-region" })), {
    stopped: (why) => `the saving worker stopped: ${why}`,
    restart: true,
  });

  request<T>(message: object, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<T> {
    return this.rpc.request<T>(message, { signal, progress: progress && ((msg) => progress(msg.done, msg.total)) });
  }

  dispose(): void {
    this.rpc.dispose();
  }
}

const FORMATS: Record<Format, { label: string; description: string; mime: string }> = {
  nii: { label: "NIfTI (.nii)", description: "NIfTI", mime: "application/octet-stream" },
  tif: { label: "TIFF stack, for Fiji (.tif)", description: "TIFF stack", mime: "image/tiff" },
  "ome.tif": { label: "OME-TIFF (.ome.tif)", description: "OME-TIFF", mime: "image/tiff" },
};
const VALUES: [Values, string][] = [
  ["tilted", "Tilted (values recalculated)"],
  ["upright", "Upright, original voxels"],
];

/** The chosen image: where it is stored, and how it lies in the views. */
interface Image {
  name: string;
  store: string;
  local: boolean;
  /** Its own millimetres to those shown, x, y, z. */
  ownToShown: Mat4;
  /** The global dimension that is x, y and z, and the millimetres of one of its steps. */
  dims: Vec3;
  step: Vec3;
}

/** A layer's own millimetres (x, y, z, as its reader gives them) to where the views show them, with the global dimensions they lie along. */
function shownAt(t: LayerTransform | undefined, ng: Parameters<typeof globalSpace>[0]): Pick<Image, "ownToShown" | "dims" | "step"> | undefined {
  const space = globalSpace(ng);
  const p = placement(t, identity4(), space);
  if (p === undefined || t === undefined) return undefined;
  const order = axisOrder(t.output.names);
  const ownToShown = new Float64Array(16);
  ownToShown[15] = 1;
  order.forEach((row, k) => ownToShown.set(p.voxelToMm.subarray(4 * row, 4 * row + 4), 4 * k));
  const dims = order.map((row) => p.dims[row]) as Vec3;
  return { ownToShown, dims, step: dims.map((d) => mmOf(space.scales[d], space.units[d])) as Vec3 };
}

/** The sections on screen, by where they are ("Top left"); undefined for the only one. */
export function sectionNames(places: { left: number; top: number }[]): (string | undefined)[] {
  if (places.length < 2) return places.map(() => undefined);
  const word = (values: number[], names: [string, string]) => {
    const all = [...new Set(values.map((v) => Math.round(v / 20)))].sort((a, b) => a - b);
    return values.map((v) => {
      const i = all.indexOf(Math.round(v / 20));
      return all.length === 1 ? "" : i === 0 ? names[0] : i === all.length - 1 ? names[1] : "middle";
    });
  };
  const rows = word(places.map((p) => p.top), ["top", "bottom"]);
  const columns = word(places.map((p) => p.left), ["left", "right"]);
  return rows.map((r, i) => {
    const text = [r, columns[i]].filter(Boolean).join(" ");
    return text.charAt(0).toUpperCase() + text.slice(1);
  });
}

type SavePicker = { showSaveFilePicker?(o?: unknown): Promise<FileSystemFileHandle> };
/** A length for a number box: four figures. */
const figures = (v: number) => Number(v.toPrecision(4));
let groups = 0;

/** One of several choices: a radio button and what it stands for. */
function choice(name: string, value: string, chosen: (value: string) => void, ...content: (Node | string)[]): HTMLLabelElement & { input: HTMLInputElement } {
  const input = el("input", { type: "radio", name, value });
  input.addEventListener("change", () => input.checked && chosen(value));
  return Object.assign(el("label", { class: "choice" }, input, ...content), { input });
}

export class DownloadRegion {
  private saved: Saved;
  private readonly selection: FollowSelection;
  /**
   * The box put where the views are as the panel is first opened: shown, but
   * not in the workspace (nor its link) until the person changes something.
   */
  private proposed: Partial<Saved> | undefined;
  /** The box as it is dragged, before it is let go. */
  private dragged: Box | undefined;
  private frame: { handle: ViewShapeHandle; key: string } | undefined;
  private panel: { sync(): void; status: StatusLine } | undefined;
  private client: RegionWorker | undefined;
  /** The chosen image's levels, once read; or why they cannot be. */
  private image: { store: string; opened?: Opened; error?: string } | undefined;
  /** What each grid costs (or why that is not known), by {@link costKey}. */
  private readonly costs = new Map<string, Cost | { error: string }>();
  private asking: { key: string; controller: AbortController } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving: { controller: AbortController; done: number; total: number } | undefined;
  /** Where a view was last pressed or scrolled: the section the user works in. */
  private used: { x: number; y: number } | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly makeWorker: () => RegionWorker = () => new RegionClient(),
  ) {
    this.saved = readSaved(ctx.state.get());
    // The box stays where it is; the voxel size is chosen afresh for the other image's levels.
    this.selection = new FollowSelection(ctx, (name) => this.layers().includes(name), () => {
      this.saved = { ...this.saved, level: undefined };
      this.changed();
    });
    const note = (e: Event) => {
      const at = { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY };
      if (this.sections().some((p) => within(p, at))) this.used = at;
    };
    document.addEventListener("pointerdown", note, { capture: true, passive: true });
    document.addEventListener("wheel", note, { capture: true, passive: true });
    ctx.subscriptions.push(
      () => this.selection.dispose(),
      ctx.state.onChanged(() => {
        this.saved = readSaved(ctx.state.get());
        if (this.saved.box === undefined) this.saved = { ...this.saved, ...this.proposed };
        this.changed();
      }),
      // The box is the panel's: in the views only while that is on screen.
      ctx.ui.onPanelShown(DOWNLOAD_REGION_PANEL, () => this.changed()),
      ctx.viewer.onLayersChanged(() => this.changed()),
      ctx.views.onSelect(() => this.panel?.sync()),
      () => {
        document.removeEventListener("pointerdown", note, { capture: true });
        document.removeEventListener("wheel", note, { capture: true });
        clearTimeout(this.timer);
        this.asking?.controller.abort();
        this.saving?.controller.abort();
        this.frame?.handle.dispose();
        this.client?.dispose();
      },
    );
  }

  private worker(): RegionWorker {
    return (this.client ??= this.makeWorker());
  }

  private save(change: Partial<Saved>): void {
    if (this.selection.layer() !== undefined && !("layer" in change)) change = { ...change, layer: this.layer() };
    this.proposed = undefined;
    this.saved = { ...this.saved, ...change };
    this.ctx.state.set(this.saved);
    this.changed();
  }

  /** A part of the scene's state, without writing out the rest. */
  private part<T>(key: string): T | undefined {
    const { viewer } = this.ctx;
    return (viewer.statePart ? viewer.statePart(key) : viewer.getState()[key]) as T | undefined;
  }

  // ------------------------------------------------------------ the image

  /** The image layers: the chosen one is the one kept, else the selected, else the first. */
  private layers(): string[] {
    return this.ctx.viewer.layers().flatMap((l) => (l.type === "image" ? [l.name] : []));
  }

  private layer(): string | undefined {
    const all = this.layers();
    const followed = this.selection.layer();
    if (followed !== undefined) return followed;
    if (this.saved.layer !== undefined && all.includes(this.saved.layer)) return this.saved.layer;
    const selected = this.part<{ layer?: string }>("selectedLayer")?.layer;
    return selected !== undefined && all.includes(selected) ? selected : all[0];
  }

  /** The chosen image and its place; a text when it cannot be saved from. */
  private source(): Image | string | undefined {
    const name = this.layer();
    if (name === undefined) return undefined;
    const url = layerSourceUrl(this.ctx.viewer.layerSpec(name));
    const store = storeOf(url);
    if (store === undefined) return "A piece can be saved from OME-Zarr, N5, precomputed and NIfTI images; this one is stored another way.";
    const t = this.ctx.viewer.layerTransform(name);
    if (t === undefined) return "";
    const place = shownAt(t, { dimensions: this.part("dimensions") });
    if (place === undefined) return "A piece can be saved from an image with three dimensions, x, y and z, and no channels or time points.";
    return { name, store, local: this.ctx.workspace.local.locate(store.replace(/^(precomputed|n5):/, "")) !== undefined, ...place };
  }

  /** The image's levels as they are shown, finest first; undefined until they are read. */
  private levels(image: Image): PlacedLevel[] | undefined {
    if (this.image?.store !== image.store) {
      const mine: NonNullable<DownloadRegion["image"]> = (this.image = { store: image.store });
      this.costs.clear();
      this.worker()
        .request<Opened>({ type: "open", store: image.store })
        .then(
          (opened) => (mine.opened = opened),
          (e: Error) => (mine.error = e.message),
        )
        .finally(() => this.image === mine && this.changed());
    }
    return this.image?.opened?.levels.map((l) => ({ size: l.size, voxelToShown: multiply4(image.ownToShown, l.voxelToRas) }));
  }

  // -------------------------------------------------------------- the box

  private sections(): ViewPanelInfo[] {
    return this.ctx.viewer.panels().filter((p) => p.kind === "2d");
  }

  /** The section the user last pressed or scrolled in, else the first. */
  private lastSection(): ViewPanelInfo | undefined {
    const all = this.sections();
    const { used } = this;
    return (used && all.find((p) => within(p, used))) ?? all[0];
  }

  /** What a section shows, in the image's shown mm, and the size of its pixels. */
  private sectionIn(panel: ViewPanelInfo, image: Image): { section: Section; pixel: number } | undefined {
    const position = this.part<number[]>("position") ?? [];
    const space = { position: [...position], display: image.dims as number[], scales: [] as number[] };
    image.dims.forEach((d, k) => (space.scales[d] = image.step[k]));
    const project = (p: number[]) => panel.project(p);
    // The lengths once to see how large a pixel is, then over some hundred pixels, for the directions.
    const rough = sectionOf(project, space, 1);
    const s = rough && sectionOf(project, space, 200 / Math.hypot(...rough.u));
    if (s === undefined) return undefined;
    const perMm = Math.hypot(...s.u);
    const [right, down] = [s.u, s.v].map((d) => d.map((v) => v / Math.hypot(...d)) as Vec3);
    const { width, height } = panel.element.getBoundingClientRect();
    // (A view centred on the position, to the rounding of its projection, is centred there exactly.)
    const [x, y] = [width / 2 - s.at[0], height / 2 - s.at[1]].map((v) => (Math.abs(v) < 0.02 ? 0 : v));
    const centre = image.dims.map((d, k) => position[d] * image.step[k] + (right[k] * x + down[k] * y) / perMm) as Vec3;
    return { section: { centre, right, down, width: width / perMm, height: height / perMm }, pixel: 1 / perMm };
  }

  /** Puts the box where a section is (the last used); false, and said, when it does not show the image. */
  lineUp(panel = this.lastSection(), asked = true): boolean {
    const image = this.source();
    const levels = typeof image === "object" ? this.levels(image) : undefined;
    if (typeof image !== "object" || levels === undefined) return false;
    const seen = panel && this.sectionIn(panel, image);
    let box = seen && lineUp(seen.section, levels[0]);
    if (seen === undefined || box === undefined) {
      const why = panel === undefined ? "No section is on screen to line the box up with. Show one from the layout menu." : "The section does not show this image. Move to the image, then line the box up.";
      if (asked) this.problem(why);
      else this.panel?.status.error(why);
      return false;
    }
    // Along the image's axes but for the view's rounding: exactly along them.
    const straight = straighten(box, levels[0]);
    const along = straight.axes.every((a, k) => a.reduce((s, v, i) => s + v * box!.axes[k][i], 0) > 1 - 1e-9);
    if (along || this.saved.values === "upright") box = straight;
    this.panel?.status.clear();
    const place = { layer: image.name, box, pixel: seen.pixel, level: undefined };
    if (asked) this.save(place);
    else {
      this.proposed = place;
      this.saved = { ...this.saved, ...place };
      this.changed();
    }
    return true;
  }

  private box(): Box | undefined {
    return this.dragged ?? this.saved.box;
  }

  /** Takes a copy of a box drawn elsewhere: turned or not, where it is. */
  private takeBox(taken: SharedBox): void {
    const image = this.source();
    const levels = typeof image === "object" ? this.levels(image) : undefined;
    if (typeof image !== "object" || levels === undefined) return this.problem(typeof image === "string" && image !== "" ? image : "The image is still being read. Try again in a moment.");
    const mm = (g: number[]) => image.dims.map((d, k) => g[d] * image.step[k]) as Vec3;
    const edges = taken.axes.map(mm);
    const size = edges.map((e) => 2 * Math.hypot(...e)) as Vec3;
    if (size.some((v) => !(v > 0))) return this.problem("This box is flat. Give it a depth first.");
    const axes = edges.map(unit) as Box["axes"];
    // Across, down and through in the order a file has them, not mirrored.
    const [a, b, c] = axes;
    if (c[0] * (a[1] * b[2] - a[2] * b[1]) + c[1] * (a[2] * b[0] - a[0] * b[2]) + c[2] * (a[0] * b[1] - a[1] * b[0]) < 0) axes[2] = c.map((v) => -v) as Vec3;
    let box: Box = { centre: mm(taken.centre), axes, size };
    const along = isStraight(box, levels[0]);
    if (along) box = straighten(box, levels[0]);
    this.panel?.status.clear();
    this.save({ layer: image.name, box, level: undefined, slice: false, ...(along ? {} : { values: "tilted" }) });
  }

  /** The box saved, for the other tools. */
  shared(): SharedBox[] {
    const image = this.source();
    // (Not the one only proposed: nobody drew it.)
    const box = this.proposed === undefined ? this.saved.box : undefined;
    if (box === undefined || typeof image !== "object") return [];
    const global = (mm: Vec3, at: number[]) => {
      const out = [...at];
      image.dims.forEach((d, k) => (out[d] = mm[k] / image.step[k]));
      return out;
    };
    const position = this.part<number[]>("position") ?? [];
    return [{ id: "download-region", name: "The part to save", centre: global(box.centre, position), axes: box.axes.map((a, k) => global(a.map((v) => (v * box.size[k]) / 2) as Vec3, position.map(() => 0))) as SharedBox["axes"] }];
  }

  /** The box in the views while the panel is on screen. */
  private syncFrame(): void {
    const image = this.source();
    const box = this.box();
    if (this.panel === undefined || !this.ctx.ui.panelShown(DOWNLOAD_REGION_PANEL) || box === undefined || typeof image !== "object") {
      this.frame?.handle.dispose();
      this.frame = undefined;
      return;
    }
    const position = this.part<number[]>("position") ?? [];
    const global = (mm: Vec3, at: number[]) => {
      const out = [...at];
      image.dims.forEach((d, k) => (out[d] = mm[k] / image.step[k]));
      return out;
    };
    // One slice: as thin as is drawn.
    const size = this.saved.slice ? [box.size[0], box.size[1], Math.min(box.size[0], box.size[1]) / 1000] : box.size;
    const shape: ViewShape = {
      id: "region",
      kind: "frame",
      title: "Download region",
      caption: { text: "Download region", value: (this.saved.slice ? box.size.slice(0, 2) : box.size).map(mmText).join(" × ") },
      centre: global(box.centre, position),
      axes: box.axes.map((a, k) => global(a.map((v) => (v * size[k]) / 2) as Vec3, position.map(() => 0))),
      onChange: (value, done) => this.frameChanged(value, done, image),
    };
    const key = JSON.stringify([shape.caption, box, this.saved.slice, image.dims, image.step]);
    if (this.frame === undefined) this.frame = { handle: this.ctx.views.add(shape), key };
    else if (this.frame.key !== key) {
      this.frame.handle.update(shape);
      this.frame.key = key;
    }
  }

  private frameChanged(value: { centre: number[]; axes: number[][]; change: ViewFrameChange }, done: boolean, image: Image): void {
    const from = this.saved.box;
    if (from === undefined) return;
    const mm = (g: number[]) => image.dims.map((d, k) => g[d] * image.step[k]) as Vec3;
    const edges = value.axes.map(mm);
    const box: Box = { ...from, centre: mm(value.centre) };
    if (value.change.kind === "turn") {
      // Square to one another, whatever the rounding.
      const unit = (v: Vec3) => v.map((x) => x / Math.hypot(...v)) as Vec3;
      const right = unit(edges[0]);
      const along = edges[1].reduce((s, v, k) => s + v * right[k], 0);
      const down = unit(edges[1].map((v, k) => v - along * right[k]) as Vec3);
      box.axes = [right, down, [right[1] * down[2] - right[2] * down[1], right[2] * down[0] - right[0] * down[2], right[0] * down[1] - right[1] * down[0]]];
    } else if (value.change.kind === "scale") {
      const { factors } = value.change;
      box.size = from.size.map((v, k) => (k === 2 && this.saved.slice ? v : v * Math.abs(factors[k]))) as Vec3;
    }
    if (!done) {
      this.dragged = box;
      this.syncFrame();
      return this.panel?.sync();
    }
    this.dragged = undefined;
    // Turned by hand, it is no longer along the image's voxels.
    this.save({ box, ...(value.change.kind === "turn" ? { values: "tilted" as const } : {}) });
  }

  /** Changes the box; with new directions its values are recalculated. */
  private setBox(change: Partial<Box>): void {
    if (this.saved.box !== undefined) this.save({ box: { ...this.saved.box, ...change }, ...(change.axes !== undefined ? { values: "tilted" } : {}) });
  }

  // ------------------------------------------------------------- the cost

  /** The largest file this browser saves. */
  private most(): number {
    return (window as unknown as SavePicker).showSaveFilePicker === undefined ? MAX_IN_MEMORY : MAX_FILE;
  }

  /** What each level would save: its grid, the file's size, and the cost once known. */
  private offers(): { grid: SaveGrid; key: string; file: number; cost?: Cost | { error: string }; reason?: string }[] {
    const image = this.source();
    const levels = typeof image === "object" ? this.levels(image) : undefined;
    const box = this.box();
    if (levels === undefined || box === undefined) return [];
    const { slice, values } = this.saved;
    return levels.map((level, i) => {
      const grid = gridFor(box, level, values, slice);
      const bits = Number(/\d+/.exec(this.image!.opened!.levels[i].type)![0]);
      const file = (grid.size[0] * grid.size[1] * grid.size[2] * bits) / 8 + 352;
      const key = `${i} ${values} ${JSON.stringify(Array.from(grid.toVoxel))} ${grid.size.join()}`;
      const cost = this.costs.get(key);
      const known = cost !== undefined && "file" in cost ? cost : { file, download: 0, held: 0 };
      return { grid, key, file, cost, reason: tooLarge(known, grid.size, this.most(), bytesText) };
    });
  }

  /** The level to save: the one chosen, or the nearest to the screen's resolution that is not too large. */
  private chosen(offers: { grid: SaveGrid; reason?: string }[], levels: PlacedLevel[]): number {
    if (this.saved.level !== undefined && this.saved.level < offers.length) return this.saved.level;
    const pixel = this.saved.pixel ?? 0;
    const off = levels.map((l) => Math.abs(Math.log(Math.min(...edgesOf(l.voxelToShown)) / pixel)));
    const nearest = pixel > 0 ? off.indexOf(Math.min(...off)) : 0;
    const fits = offers.findIndex((o, i) => i >= nearest && o.reason === undefined);
    return fits === -1 ? offers.length - 1 : fits;
  }

  /** Asks what each level costs, once the box rests; the chosen one first. */
  private askCosts(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.readCosts(), 300);
  }

  private async readCosts(): Promise<void> {
    const image = this.source();
    if (this.panel === undefined || this.dragged !== undefined || typeof image !== "object") return;
    const offers = this.offers();
    const levels = this.levels(image);
    if (levels === undefined || offers.length === 0) return;
    const key = offers.map((o) => o.key).join("|");
    if (this.asking?.key === key) return;
    this.asking?.controller.abort();
    const controller = new AbortController();
    this.asking = { key, controller };
    const first = this.chosen(offers, levels);
    // One that is too large a file is not asked about.
    const order = offers.map((_, i) => i).sort((a, b) => Math.abs(a - first) - Math.abs(b - first));
    for (const i of order) {
      const { grid, key: at, file, cost, reason } = offers[i];
      if (cost !== undefined || reason !== undefined) continue;
      const request: CostRequest = { store: image.store, level: i, grid, nearest: this.saved.values === "upright", bytes: file, local: image.local };
      try {
        const answer = await this.worker().request<{ cost: Cost }>({ type: "cost", ...request }, undefined, controller.signal);
        this.costs.set(at, answer.cost);
      } catch (e) {
        if (controller.signal.aborted) return;
        this.costs.set(at, { error: (e as Error).message });
      }
      this.panel?.sync();
    }
    if (this.asking?.controller === controller) this.asking = undefined;
  }

  // ------------------------------------------------------------- the save

  private problem(text: string, action?: { label: string; run: () => void }): void {
    this.panel?.status.clear();
    this.ctx.ui.toast(text, "error", action);
  }

  private async download(): Promise<void> {
    const image = this.source();
    const levels = typeof image === "object" ? this.levels(image) : undefined;
    const { box, slice, values } = this.saved;
    if (typeof image !== "object" || levels === undefined || box === undefined || this.saving !== undefined) return;
    const offers = this.offers();
    const level = this.chosen(offers, levels);
    const { grid } = offers[level];
    const voxel = edgesOf(grid.voxelToShown);
    const format = this.format();
    const micrometres = figures(Math.min(...voxel) * 1000);
    const name = `${safeFileName(image.name, "image")}_region_${micrometres}um.${format}`;
    const outside = shareOutside(grid, levels[level]);
    // Where to, asked first (a picker needs the click that asked for it).
    const picker = window as unknown as SavePicker;
    let file: FileSystemFileHandle | undefined;
    try {
      const { description, mime } = FORMATS[format];
      file = await picker.showSaveFilePicker?.({ id: "ngplatform-save", suggestedName: name, types: [{ description, accept: { [mime]: [`.${format}`] } }] });
    } catch (e) {
      if ((e as DOMException).name !== "AbortError") this.problem(`Could not choose where to save: ${(e as Error).message}`);
      return;
    }
    const saving = (this.saving = { controller: new AbortController(), done: 0, total: 0 });
    const reading = (text: string) => this.panel?.status.progress(text, () => saving.controller.abort());
    reading("Reading…");
    this.panel?.sync();
    const opened = this.image!.opened!;
    const own = opened.levels[level];
    const made = makeRecord(this.ctx, {
      tool: "Download region",
      settings: {
        box: { centre_mm: box.centre, across: box.axes[0], down: box.axes[1], through: box.axes[2], size_mm: slice ? [box.size[0], box.size[1], 0] : box.size },
        values: values === "upright" ? "original voxels, copied" : "recalculated between the image's voxels (trilinear)",
        output_size: grid.size,
        output_voxel_mm: voxel.map((v) => Number(v.toPrecision(6))),
        voxel_to_mm: Array.from(grid.voxelToShown),
        ...(outside > 0 ? { outside_image_percent: Number((100 * outside).toFixed(1)), outside_value: 0 } : {}),
      },
      images: [{ layer: image.name, level, voxelSize: voxelSizeOf(own.voxelToRas) }],
    });
    const request: SaveRequest = { store: image.store, level, grid, nearest: values === "upright", format, name: image.name, voxel, window: opened.window, maker: makerText("Download region"), file };
    try {
      const { unread, bytes } = await asJob(this.ctx, `Saving a region of ${image.name}`, saving.controller, (progress) =>
        this.worker().request<{ unread: boolean; bytes?: Uint8Array }>(
          { type: "save", ...request },
          (done, total) => {
            Object.assign(saving, { done, total });
            progress(done, total);
            reading(`Reading: ${Math.floor((100 * done) / total)}%`);
          },
          saving.controller.signal,
        ),
      );
      if (bytes !== undefined) downloadBlob(new Blob([bytes as BlobPart], { type: FORMATS[format].mime }), name);
      const where = file?.name ?? name;
      this.panel?.status.clear();
      const said = `Saved ${where}: ${grid.size.join(" × ")} voxels of ${voxelText(voxel)}.`;
      if (unread) {
        // Kept in Activity too, for the file outlives the toast.
        this.ctx.ui.toast(`${said} ${incomplete(true)}`, "error");
        this.ctx.log.error(`${said} ${incomplete(true)}`);
      } else {
        this.ctx.ui.toast(said);
        this.ctx.log.info(said);
      }
      void made.then((record) => saveRecord(this.ctx, unread ? { ...record, settings: { ...record.settings, note: incomplete(true) } } : record, where));
    } catch (e) {
      if ((e as DOMException).name === "AbortError") this.panel?.status.clear();
      else this.problem(`Nothing was saved: ${(e as Error).message}`, { label: "Retry", run: () => void this.download() });
    } finally {
      this.saving = undefined;
      this.panel?.sync();
    }
  }

  private format(): Format {
    const saved = this.ctx.settings.get<Format>("format");
    return saved !== undefined && saved in FORMATS ? saved : "nii";
  }

  // ------------------------------------------------------------ the panel

  private changed(): void {
    this.syncFrame();
    this.panel?.sync();
    if (this.panel !== undefined) this.askCosts();
  }

  /** Opens the panel for an image; the box is lined up afresh, when it is another image or there is none. */
  open(layer?: string): void {
    this.selection.chosen();
    if (layer !== undefined && layer !== this.layer()) this.save({ layer, box: undefined, level: undefined });
    this.ctx.ui.showPanel(DOWNLOAD_REGION_PANEL);
  }

  render(host: HTMLElement): Disposer {
    const group = `ngp-region-${++groups}`;
    const status = statusLine();
    const empty = emptyState("No image in this scene.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });
    const cannot = el("p", { class: "empty" });
    const layer = select([], "", (name) => {
      this.selection.chosen();
      this.save({ layer: name, box: undefined, level: undefined });
    });
    const views = region((names: (string | null)[]) =>
      names.map((name, i) => button(name === null ? "Line up with this view" : name, () => this.lineUp(this.sections()[i]), undefined, "btn outline small")),
      { class: "row" },
    );
    const lineUpLabel = el("span", { class: "hint", id: `${group}-views` }, "Line up with the view at the:");
    const taken = boxPicker(this.ctx, (box) => this.takeBox(box));
    const straightenButton = button("Straighten", () => {
      const image = this.source();
      const levels = typeof image === "object" ? this.levels(image) : undefined;
      if (levels && this.saved.box) this.save({ box: straighten(this.saved.box, levels[0]) });
    });
    const edit = button("Edit in views", () => this.ctx.views.select(this.ctx.views.selected() === "region" ? undefined : "region"));
    const sizes = [0, 1, 2].map((k) =>
      numberInput(
        0,
        (v) => {
          const { box } = this.saved;
          if (box !== undefined && v > 0) this.setBox({ size: box.size.map((s, i) => (i === k ? v : s)) as Vec3 });
          else sizes[k].set(figures(box?.size[k] ?? 0));
        },
        { min: 0, step: "any" },
      ),
    );
    const slice = checkbox("One slice", false, (on) => this.save({ slice: on }), { info: "Saves only the box's middle slice: the section it was lined up with." });
    const angles = ([0, 1, 2] as const).map((k) =>
      slider(0, {
        min: -180,
        max: 180,
        step: 0.1,
        unit: "°",
        label: `Angle about ${"xyz"[k]}`,
        onchange: (v) => {
          if (this.saved.box === undefined) return;
          const turned = this.angles(this.saved.box);
          turned[k] = v;
          const r = rotationOf(turned);
          this.setBox({ axes: [0, 1, 2].map((c) => [r[c], r[3 + c], r[6 + c]]) as Box["axes"] });
        },
      }),
    );
    /** The voxel sizes' rows: drawn again for other levels, their figures set in place. */
    let rows: { row: HTMLLabelElement & { input: HTMLInputElement }; voxel: HTMLElement; file: HTMLElement; download: HTMLElement }[] = [];
    const levels = region(
      (count: number) => {
        rows = Array.from({ length: count }, (_, i) => {
          const [voxel, file, download] = ["", "", ""].map(() => el("span", { class: "readout" }));
          return { row: choice(`${group}-level`, String(i), () => this.save({ level: i }), voxel, file, download), voxel, file, download };
        });
        return [el("div", { class: "dr-head", "aria-hidden": "true" }, el("span"), el("span", {}, "Voxel"), el("span", {}, "File"), el("span", {}, "Download")), ...rows.map((r) => r.row)];
      },
      { class: "dr-levels", role: "radiogroup", "aria-label": "Voxel size" },
    );
    const values = VALUES.map(([value, label]) =>
      choice(`${group}-values`, value, () => {
        const image = this.source();
        const all = typeof image === "object" ? this.levels(image) : undefined;
        // The stored voxels can be copied only by a box along them.
        const { box } = this.saved;
        this.save({ values: value, ...(value === "upright" && all && box ? { box: straighten(box, all[0]) } : {}) });
      }, el("span", {}, label)),
    );
    const format = select((Object.keys(FORMATS) as Format[]).map((f) => [f, FORMATS[f].label]), this.format(), (f) => this.ctx.settings.set("format", f));
    const notes = region((texts: string[]) => texts.map((t) => el("p", { class: "hint" }, t)), { class: "stack" });
    const large = region(
      (key: { text: string; use?: number; label?: string } | null) =>
        key && el("div", { class: "stack" }, el("p", { class: "empty error", role: "alert" }, key.text), key.use === undefined ? null : button(`Use ${key.label}`, () => this.save({ level: key.use }))),
    );
    const go = button("Download…", () => void this.download(), undefined, "btn primary");
    const body = el(
      "div",
      { class: "dr-body" },
      el(
        "div",
        { class: "stack" },
        el("div", { class: "section-title" }, "Box", info("The piece to save. Lining it up with a view puts it where that section is: its middle slice is what the view shows. Edit in views (or a click on its outline) gives it handles: drag it to move it, its ring to turn it, its corners to size it.", "About the box")),
        el("div", { class: "dr-views", role: "group", "aria-labelledby": lineUpLabel.id }, lineUpLabel, views),
        taken,
        el("div", { class: "dr-sizes" }, ...["Across, mm", "Down, mm", "Thick, mm"].map((name, k) => field(name, sizes[k]))),
        slice,
        el("div", { class: "row" }, edit, straightenButton),
        el("details", { class: "dr-angles" }, el("summary", {}, "Angles"), ...angles.map((a, k) => el("div", { class: "dr-angle" }, el("span", {}, `About ${"xyz"[k]}`), a))),
      ),
      el("div", { class: "stack" }, el("div", { class: "section-title" }, "Voxel size", info("The resolutions the image is stored at. An image is stored in blocks and every block the box meets is read whole, so the download can be much larger than the file.", "About the voxel size")), levels),
      el(
        "div",
        { class: "stack" },
        el("div", { class: "section-title" }, "Values", info("Tilted: each voxel is worked out from the image's nearest eight, so values are slightly smoothed. Upright: the box is set along the image's own axes and its stored values are copied, nothing recalculated.", "About the values")),
        el("div", { class: "stack", role: "radiogroup", "aria-label": "Values" }, ...values),
      ),
      field("Save as", format),
      notes,
      large,
      el("div", { class: "row" }, go),
    );
    const image = field("Image", layer);
    host.append(el("div", { class: "dr" }, empty, image, cannot, body, status));

    const sync = () => {
      const names = this.layers();
      empty.hidden = names.length > 0;
      image.hidden = names.length === 0;
      if (layer.getAttribute("data-names") !== JSON.stringify(names)) {
        layer.setAttribute("data-names", JSON.stringify(names));
        clear(layer, ...names.map((n) => el("option", { value: n }, n)));
      }
      layer.set(this.layer() ?? "");
      const source = this.source();
      const placed = typeof source === "object" ? this.levels(source) : undefined;
      const why = typeof source === "string" ? source || "Reading the image…" : typeof source === "object" && placed === undefined ? (this.image?.error ?? "Reading the image…") : undefined;
      cannot.hidden = why === undefined;
      cannot.textContent = why ?? "";
      cannot.className = this.image?.error !== undefined && why === this.image.error ? "empty error" : "empty";
      body.hidden = placed === undefined;
      if (typeof source !== "object" || placed === undefined) return;

      const sections = this.sections();
      const where = sectionNames(sections.map((p) => p.element.getBoundingClientRect()));
      lineUpLabel.hidden = where.length < 2;
      views.update(where.map((n) => n ?? null));
      const box = this.box();
      const { slice: one, values: how } = this.saved;
      sizes.forEach((input, k) => {
        input.set(figures(box?.size[k] ?? 0));
        input.disabled = box === undefined || (k === 2 && one);
      });
      slice.set(one);
      edit.disabled = box === undefined;
      edit.setAttribute("aria-pressed", String(this.ctx.views.selected() === "region"));
      straightenButton.disabled = box === undefined || isStraight(box, placed[0]);
      if (box !== undefined) this.angles(box).forEach((a, k) => angles[k].set(Number(a.toFixed(2))));
      VALUES.forEach(([value], i) => (values[i].input.checked = value === how));
      format.set(this.format());

      const offers = this.offers();
      levels.update(offers.length);
      const chosen = offers.length > 0 ? this.chosen(offers, placed) : 0;
      offers.forEach(({ grid, file, cost, reason }, i) => {
        const row = rows[i];
        row.row.input.checked = i === chosen;
        row.voxel.textContent = voxelText(edgesOf(grid.voxelToShown));
        row.file.textContent = bytesText(file);
        row.download.textContent = source.local ? "none" : cost === undefined ? (reason === undefined ? "…" : "–") : "error" in cost ? "not known" : Number.isFinite(cost.download) ? `${cost.upTo ? "up to " : ""}${bytesText(cost.download)}` : "over 2 GB";
        row.row.classList.toggle("too-large", reason !== undefined);
      });
      const offer = offers[chosen];
      const cost = offer?.cost !== undefined && "file" in offer.cost ? offer.cost : undefined;
      const outside = offer === undefined ? 0 : shareOutside(offer.grid, placed[chosen]);
      const own = this.image!.opened!.levels[chosen];
      notes.update(
        offer === undefined
          ? []
          : [
              `${offer.grid.size.join(" × ")} voxels.`,
              ...(outside > 0.0005 ? [`${outside > 0.995 && outside < 1 ? "Over 99" : Math.max(1, Math.round(100 * outside))} % of the box is outside the image: saved as 0.`] : []),
              ...(cost !== undefined && costly(cost) ? [`The download is ${Math.round(cost.download / cost.file)} times the file: the box is thin or small beside the blocks the image is stored in, and each is read whole. A larger voxel size takes less.`] : []),
              ...(own.unitAssumed !== undefined ? ["The image does not state its unit: its voxel size is taken as millimetres."] : []),
            ],
      );
      const fits = offers.findIndex((o, i) => i > chosen && o.reason === undefined);
      const failed = offer?.cost !== undefined && "error" in offer.cost ? offer.cost.error : undefined;
      large.update(
        offer?.reason !== undefined
          ? { text: `Too large at ${voxelText(edgesOf(offer.grid.voxelToShown))}: ${offer.reason}.${fits === -1 ? " Make the box smaller." : ""}`, ...(fits === -1 ? {} : { use: fits, label: voxelText(edgesOf(offers[fits].grid.voxelToShown)) }) }
          : outside === 1 && offer !== undefined
            ? { text: "The box is outside the image." }
            : failed !== undefined
              ? { text: `The size of the download could not be worked out: ${failed}` }
              : null,
      );
      // The sizes are shown before anything can start.
      go.disabled = this.saving !== undefined || cost === undefined || offer.reason !== undefined || outside === 1;
    };
    /** The first box, once the image is read and a section shows it: tried once an image. */
    let tried: string | undefined;
    const first = () => {
      if (this.saved.box !== undefined || this.image?.opened === undefined || this.image.store === tried || this.sections().length === 0) return;
      tried = this.image.store;
      this.lineUp(undefined, false);
    };
    this.panel = { sync: () => (first(), sync()), status };
    const { saving } = this;
    if (saving !== undefined && saving.total > 0) status.progress(`Reading: ${Math.floor((100 * saving.done) / saving.total)}%`, () => saving.controller.abort());
    this.changed();
    // The views change place with the layout, and an image is placed once it has loaded.
    let seen = "";
    const offRendered = this.ctx.viewer.onRendered(() => {
      const now = JSON.stringify([sectionNames(this.sections().map((p) => p.element.getBoundingClientRect())), this.image?.opened !== undefined || this.source()]);
      if (now === seen) return;
      seen = now;
      this.changed();
    });
    return () => {
      offRendered();
      this.panel = undefined;
      this.asking?.controller.abort();
      this.asking = undefined;
      this.syncFrame();
    };
  }

  /** The box's turn as angles about x, y and z (degrees). */
  private angles({ axes }: Box): Vec3 {
    return eulerOf([0, 1, 2].flatMap((r) => axes.map((a) => a[r])));
  }
}

/** Whether a point of the window is in a view. */
function within(panel: ViewPanelInfo, { x, y }: { x: number; y: number }): boolean {
  const r = panel.element.getBoundingClientRect();
  return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
}

/** A voxel's size: one length, or its three when they differ. */
function voxelText(edges: Vec3): string {
  const same = Math.max(...edges) < 1.001 * Math.min(...edges);
  return same ? mmText(edges[0]) : edges.map(mmText).join(" × ");
}

const STYLE = `
.dr, .dr-body { display: grid; gap: var(--sp-6); }
.dr [hidden], .dr-body > div:empty { display: none; }
.dr .section-title { margin: 0; }
.dr p { margin: 0; }
.dr .btn.outline[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.dr-views { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-3); }
.dr-sizes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-3); }
.dr-sizes .num-input { width: 100%; }
.dr-angles > summary { cursor: pointer; color: var(--muted); }
.dr-angle { display: grid; grid-template-columns: 56px minmax(0, 1fr); align-items: center; gap: var(--sp-3); }
.dr-angle > span { color: var(--muted); }
.dr-levels { display: grid; }
.dr-head, .dr-levels > .choice { display: grid; grid-template-columns: 20px minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.2fr); align-items: center; gap: var(--sp-2); min-height: var(--ctl-h); }
.dr-head { color: var(--faint); font-size: var(--fs-caption); min-height: 0; }
.dr-levels > .choice > :nth-child(n + 3), .dr-head > :nth-child(n + 3) { text-align: right; }
.dr-levels > .choice.too-large > .readout { color: var(--faint); }
`;

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = el("style", {}, STYLE);
    document.head.append(style);
    ctx.subscriptions.push(() => style.remove());
    const tool = new DownloadRegion(ctx);
    ctx.subscriptions.push(ctx.boxes.offer(() => tool.shared()));
    ctx.ui.panel(DOWNLOAD_REGION_PANEL, (host) => tool.render(host));
    ctx.commands.register<{ layer?: string } | undefined>("downloadRegion.open", (args) => tool.open(args?.layer));
    ctx.commands.register("downloadRegion.lineUp", () => {
      tool.open();
      tool.lineUp();
    });
  },
};
