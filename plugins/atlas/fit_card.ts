/**
 * The Atlas panel's card "Fit an atlas to a brain": an atlas (one BrainGlobe
 * keeps on this computer, or an image and its regions in the scene) is
 * opened, aligned to the brain by brightness, bent onto it by an installed
 * tool, and its regions are written on the brain's own voxels, as a label
 * image that opens with the atlas's names.
 *
 * The atlas's image moves and the brain stays.  The image and the regions
 * share their file's places, so what moves one moves the other.
 */
import type { InstalledAtlas, InstalledAtlases, InstalledTool, LayerInfo, PlatformContext } from "@ngplatform/sdk";
import { button, card, el, field, region, select, statusLine } from "@ngplatform/sdk/dom";
import { inlineLookupSource, parseLookupTable } from "@ngplatform/sdk/lookup";
import { invert4, type Mat4, multiply4 } from "@ngplatform/sdk/mat4";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { asJob } from "@ngplatform/sdk/work";
import { SaveClient, type SaveWorker, whyNot } from "../registration/save_client.js";
import type { AlignAnswer } from "../registration/save_worker.js";
import { pathOfInput, whyUnread } from "../tools/controls.js";
import { type Busy, ToolList, ToolRun } from "../tools/run_tool.js";
import { storeOf } from "../volume-view/sources.js";
import { moved, movedTo } from "./places.js";

export interface FitHost {
  /** Shows a label layer's regions in the panel. */
  choose(layer: string): void;
}

/** The atlas's two layers in the scene. */
interface Pair {
  image: string;
  regions: string;
}

/** "Its image and regions are in the scene already". */
const IN_SCENE = "scene";
const LOADING_MS = 60_000;
const stem = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.replace(/(\.nii(\.gz)?|\.ome\.zarr|\.zarr)$/i, "");
const folder = (path: string) => path.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");

/** "10 µm", or "10 × 10 × 25 µm". */
export const voxelText = (um: number[]) => `${new Set(um).size === 1 ? um[0] : um.join(" × ")} µm`;

export class FitCard {
  private readonly tools: ToolList;
  private readonly fit: ToolRun<{ lines: string[] }>;
  private readonly busy: Busy = { now: false };
  private list: InstalledAtlases | undefined;
  private asking = false;
  private why: string | undefined;
  private brain = "";
  private chosen = "";
  /** The layers of the atlas, once opened or chosen. */
  private pair: Pair = { image: "", regions: "" };
  /** Which of the brain's levels the regions are written on. */
  private voxels: "atlas" | "finest" = "atlas";
  private working: AbortController | undefined;
  private worker: SaveWorker | undefined;
  private parts: ReturnType<FitCard["build"]> | undefined;
  private off: (() => void) | undefined;
  /** What the last alignment did, by the places it left. */
  private aligned = "";

  constructor(
    private readonly ctx: PlatformContext,
    private readonly host: FitHost,
    private readonly makeWorker: () => SaveWorker = () => new SaveClient(),
  ) {
    this.tools = new ToolList(ctx, ["fit"], "Bending");
    this.fit = new ToolRun(ctx, this.tools, {
      how: "fit",
      go: "Fit it, and write the regions…",
      busy: this.busy,
      hindrance: () => this.hindrance(),
      work: (tool) => this.run(tool),
      said: ({ lines }) => lines.map((l, i) => el("p", { class: i === 0 ? "at-said readout" : "at-said hint" }, l)),
    });
  }

  private layer(name: string): LayerInfo | undefined {
    return this.ctx.viewer.layers().find((l) => l.name === name);
  }
  private source(name: string): string | undefined {
    return layerSourceUrl(this.ctx.viewer.layerSpec(name));
  }
  private place(name: string): Mat4 | undefined {
    const t = this.ctx.viewer.layerTransform(name);
    return t && moved(t);
  }

  /** Asks which atlases are on this computer: once, and by "Look again". */
  private async ask(fresh = false): Promise<void> {
    if (this.asking || !this.ctx.runner.available() || (this.list !== undefined && !fresh)) return;
    this.asking = true;
    this.why = undefined;
    try {
      this.list = await this.ctx.runner.atlases();
    } catch (e) {
      this.why = (e as Error).message;
      this.list = { atlases: [], old: [] };
    } finally {
      this.asking = false;
      this.sync();
    }
  }

  private get atlas(): InstalledAtlas | undefined {
    return this.list?.atlases.find((a) => a.id === this.chosen);
  }

  /** Why the fit cannot run as things are. */
  private hindrance(): string | undefined {
    if (this.brain === "") return "Open the brain it is fitted to.";
    if (this.working !== undefined) return "";
    if (this.pair.image === "" || this.pair.regions === "") return "Open the atlas first.";
    for (const name of [this.brain, this.pair.image, this.pair.regions]) {
      const [source, layer] = [this.source(name), this.layer(name)];
      if (layer?.bent) return `“${name}” is bent as it is viewed: its file is not.`;
      if (source === undefined || this.ctx.viewer.layerTransform(name) === undefined) return `“${name}” is still loading.`;
      const why = whyUnread(this.ctx, source);
      if (why !== undefined) return `“${name}”: ${why}`;
    }
    return undefined;
  }

  /** The layer a dataset was opened as, once it has loaded. */
  private async loaded(dataset: string): Promise<string> {
    for (const end = Date.now() + LOADING_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const layer = this.ctx.viewer.layers().find((l) => l.dataset === dataset);
      if (layer?.error) throw new Error(`“${layer.name}” could not be read: ${layer.error}`);
      if (layer !== undefined && this.ctx.viewer.layerTransform(layer.name) !== undefined) return layer.name;
    }
    throw new Error("it is still loading after a minute");
  }

  /** One step of the card's own, listed in Activity, with Stop in its line. */
  private async step(doing: string, failed: string, work: (signal: AbortSignal) => Promise<string | undefined>): Promise<void> {
    if (this.working !== undefined || this.busy.now) return;
    const controller = new AbortController();
    this.working = controller;
    this.parts?.line.progress(doing, () => controller.abort());
    this.sync();
    let said: string | undefined;
    try {
      said = await asJob(this.ctx, `${doing.replace(/…$/, "")} for ${this.brain || "the atlas"}`, controller, () => work(controller.signal));
      this.parts?.line.clear();
    } catch (e) {
      if (controller.signal.aborted) this.parts?.line.clear();
      else if (this.parts) this.parts.line.error(`${failed}: ${(e as Error).message}`, { label: "Try again", run: () => void this.step(doing, failed, work) });
      else this.ctx.ui.toast(`${failed}: ${(e as Error).message}`, "error");
    } finally {
      this.working = undefined;
      if (said !== undefined) this.aligned = said;
      this.sync();
    }
  }

  /** Adds the atlas's image and its regions, with their names, to the scene. */
  open(): Promise<void> {
    return this.step("Opening the atlas…", "Not opened", async () => {
      const atlas = this.atlas;
      if (atlas === undefined) return undefined;
      const image = await this.loaded(await this.ctx.runner.open(atlas.image, { name: atlas.title, show: "image" }));
      const regions = await this.loaded(await this.ctx.runner.open(atlas.regions, { name: `${atlas.title} regions`, show: "labels" }));
      if (atlas.names) await this.ctx.viewer.lookupTables.apply(regions, await inlineLookupSource(atlas.title, parseLookupTable(await this.ctx.runner.atlasNames(atlas.id)), { colours: true }));
      this.pair = { image, regions };
      this.chosen = IN_SCENE;
      this.host.choose(regions);
      return "";
    });
  }

  /** Moves the atlas, image and regions together, to where its image matches the brain best. */
  align(): Promise<void> {
    return this.step("Reading the images…", "Not aligned", async (signal) => {
      const { brain, pair } = this;
      if ((await askUnit(this.ctx.viewer, [brain, pair.image, pair.regions])) === false) throw new Error("a layer has no unit. Give it one under the layer's data source.");
      const [stays, moves] = [this.place(brain), this.place(pair.image)];
      const [fixed, moving] = [storeOf(this.source(brain)), storeOf(this.source(pair.image))];
      if (stays === undefined || moves === undefined || fixed === undefined || moving === undefined) throw new Error("the images cannot be read here: OME-Zarr, NIfTI, N5 and precomputed images can.");
      // Brains differ in size and proportions; the tool bends what is left.
      const answer = await (this.worker ??= this.makeWorker()).request<AlignAnswer>(
        { type: "align", fixed: { store: fixed, move: Array.from(stays) }, moving: { store: moving, move: Array.from(moves) }, model: "affine", near: false },
        (what, done, total) => this.parts?.line.progress(`${what}: ${Math.round((100 * done) / total)} %`),
        signal,
      );
      signal.throwIfAborted();
      const { result } = answer;
      if (!result.ok) throw new Error(`${whyNot(result.failure, answer)}. Place the atlas's image roughly by hand under Registration (with “Apply to all visible volumes”, so that its regions follow), then fit it.`);
      const to = multiply4(Float64Array.from(result.move), moves);
      if (this.place(brain)?.join() !== stays.join() || this.place(pair.image)?.join() !== moves.join()) throw new Error("the images were moved meanwhile. Align again.");
      [pair.image, pair.regions].forEach((name, i) => {
        const matrix = movedTo(this.ctx.viewer.layerTransform(name)!, to);
        if (matrix !== undefined) this.ctx.viewer.setLayerTransform(name, matrix, { quiet: i > 0 });
      });
      const other = result.other === undefined ? "" : ` Another placement, ${result.apart!.toFixed(1)} mm away, matches about as well: look closely.`;
      return `Aligned: turned by ${Math.round(result.turned)}°, moved by ${result.shifted.toFixed(1)} mm, ${result.scale.toFixed(2)} times its size.${other} Look at the two together before fitting.`;
    });
  }

  /** Fits the atlas's image with a tool, and writes its regions on the brain's voxels. */
  private async run(tool: InstalledTool): Promise<void> {
    const { brain, pair } = this;
    const { runner, viewer } = this.ctx;
    if ((await askUnit(viewer, [brain, pair.image, pair.regions])) === false) throw new Error("Not fitted: a layer has no unit. Give it one under the layer's data source.");
    const paths: string[] = [];
    for (const label of [brain, pair.image, pair.regions]) {
      const path = await pathOfInput(this.ctx, { label, source: this.source(label) });
      if (path === undefined) return;
      paths.push(path);
    }
    const [like, image, regions] = paths;
    const ending = /\.nii(\.gz)?$/i.test(like) ? ".nii.gz" : ".ome.zarr";
    const output = await runner.choose({ title: "Where the regions go", mode: "save", suggested: `${folder(like)}/${stem(like)}_${stem(regions)}${ending}`, note: "An image of labels on the brain's own voxels. The warp goes beside it. The brain and the atlas are left as they are." });
    if (output === undefined) return;
    const [M, F] = [this.place(pair.image), this.place(brain)];
    if (M === undefined || F === undefined) throw new Error("Not fitted: the images are no longer in the scene.");
    const warp = `${folder(output)}/${stem(output)}_warp.nii.gz`;
    const fitted = await this.fit.runTool(tool, { moving: image, fixed: like, output: warp, start: Array.from(multiply4(invert4(M), F)) });
    if (fitted === undefined) return;
    const um = this.voxels === "atlas" && ending === ".ome.zarr" ? await this.atlasVoxel(regions) : undefined;
    const written = await this.fit.run("bring", "Writing the regions", { warp, image: regions, like, output, labels: true, ...(um === undefined ? {} : { voxel_um: um }) });
    if (written === undefined) return;
    const layer = await this.loaded(await runner.open(output, { name: stem(output), show: "labels" }));
    const t = viewer.layerTransform(layer)!;
    const matrix = movedTo(t, F);
    if (matrix !== undefined) viewer.setLayerTransform(layer, matrix, { quiet: true });
    const table = viewer.lookupTables.of(pair.regions);
    if (table !== undefined) await viewer.lookupTables.apply(layer, table);
    // The atlas as it was aligned would lie over the regions as fitted.
    for (const name of [pair.image, pair.regions]) if (this.layer(name) !== undefined) viewer.setLayerVisible(name, false);
    this.fit.made = { lines: [`${layer}: ${fitted.message}.`, "Look at its borders on the brain before using it: turn the regions on and off, in several places. An atlas is one brain, or a mean of many, and yours may differ or be damaged.", `The regions: ${output}`, `The warp: ${warp}`] };
    this.host.choose(layer);
    this.ctx.ui.toast(`${tool.title}: added ${layer}`);
  }

  /** The size of the regions' finest voxel, µm. */
  private async atlasVoxel(path: string): Promise<number | undefined> {
    const own = this.list?.atlases.find((a) => a.regions === path);
    if (own !== undefined) return Math.cbrt(own.voxel_um.reduce((a, b) => a * b, 1));
    const t = this.ctx.viewer.layerTransform(this.pair.regions);
    // (An image's input scales are its finest voxel's, in metres.)
    const um = t && Math.cbrt(t.input.scales.slice(0, 3).reduce((a, b) => a * b, 1)) * 1e6;
    return um !== undefined && um > 0 ? um : undefined;
  }

  private build() {
    const need = this.tools.missing();
    const pick = (label: string, get: () => string, set: (v: string) => void, name = label, about?: string) =>
      region((options: [string, string][]) => (options.length === 0 ? null : field(label, select(options, get(), (v) => (set(v), this.sync()), name), about === undefined ? undefined : { info: about })));
    const brain = pick("Brain, which stays", () => this.brain, (v) => (this.brain = v), "Brain");
    const atlas = pick("Atlas", () => this.chosen, (v) => ((this.chosen = v), (this.aligned = "")), "Atlas to fit");
    const image = pick("Its image", () => this.pair.image, (v) => (this.pair.image = v), "The atlas's image", "The standard brain the regions were drawn on: this is what is matched to your brain.");
    const regions = pick("Its regions", () => this.pair.regions, (v) => (this.pair.regions = v), "The atlas's regions", "The label image made on that standard brain, in the same place in its file.");
    const cite = el("p", { class: "hint" });
    const none = region((key: { why?: string; old: string[]; shown: boolean }) =>
      !key.shown
        ? null
        : [
            el("p", { class: key.why === undefined ? "hint" : "error" }, key.why ?? (key.old.length > 0 ? `The atlases here (${key.old.join(", ")}) are in BrainGlobe's former layout, which is not read. Update BrainGlobe and fetch one again, then look again:` : "No atlas is on this computer. Fetch one at a terminal with BrainGlobe, then look again; or open an atlas's image and its regions here.")),
            key.why === undefined ? el("code", { class: "mono" }, "brainglobe install -a allen_mouse_25um") : null,
            el("div", { class: "row" }, button("Look again", () => void this.ask(true))),
          ],
    );
    const open = button("Open the atlas", () => void this.open());
    const align = button("Align it to the brain", () => void this.align(), "Moves the atlas's image and regions together, to where the image matches the brain best");
    const line = statusLine();
    const said = el("p", { class: "hint" });
    const voxels = field("Regions on", select([["atlas", "voxels about the atlas's size"], ["finest", "the brain's finest voxels"]], this.voxels, (v) => (this.voxels = v as "atlas" | "finest"), "Regions on"), { info: "Regions are no sharper than the atlas they come from: finer voxels make a larger file, not better borders." });
    const fit = this.fit.render();
    const fitting = el("div", { class: "stack" }, ...fit.elements.slice(0, 1), voxels, ...fit.elements.slice(1));
    const body = el("div", { class: "stack" }, brain, atlas, cite, none, image, regions, el("div", { class: "row" }, open, align), line, said, need.element, fitting);
    const element = card("atlas.fit", "Fit an atlas to a brain", { open: false, info: "Brings an atlas's regions onto your own brain image: aligned by brightness, then bent place by place with a tool installed on this computer. The result is a label image on your brain's voxels." }, body);
    return { element, need, brain, atlas, image, regions, cite, none, open, align, line, said, voxels, fit, fitting };
  }

  render(): HTMLElement {
    this.parts = this.build();
    this.tools.update = () => this.sync();
    this.off = this.ctx.runner.onChanged(() => this.sync());
    this.parts.element.addEventListener("toggle", () => this.sync());
    return this.parts.element;
  }

  hide(): void {
    this.off?.();
    this.fit.hide();
    this.off = this.parts = this.tools.update = undefined;
  }

  dispose(): void {
    this.working?.abort();
    this.worker?.dispose();
  }

  sync(): void {
    const p = this.parts;
    if (p === undefined) return;
    p.element.hidden = !this.ctx.viewer.layers().some((l) => l.type === "image");
    // (Nothing is asked of the runner until the card is opened.)
    if (!p.element.open) return;
    const paired = this.ctx.runner.available();
    if (paired) void this.ask();
    const layers = this.ctx.viewer.layers();
    const images = layers.filter((l) => l.type === "image" && !l.bent).map((l) => l.name);
    const labels = layers.filter((l) => l.type === "segmentation" && !l.bent).map((l) => l.name);
    if (!images.includes(this.pair.image)) this.pair.image = "";
    if (!labels.includes(this.pair.regions)) this.pair.regions = "";
    const same = (names: string[]) => names.map((n): [string, string] => [n, n]);
    const own = (this.pair.image !== "" && this.pair.regions !== "") || (images.length > 1 && labels.length > 0);
    const atlases = this.list?.atlases ?? [];
    const options: [string, string][] = [...atlases.map((a): [string, string] => [a.id, `${a.title}, ${voxelText(a.voxel_um)}`]), ...(own ? [[IN_SCENE, "In this scene"] as [string, string]] : [])];
    if (!options.some(([v]) => v === this.chosen)) this.chosen = options[0]?.[0] ?? "";
    const scene = this.chosen === IN_SCENE;
    if (scene) {
      if (this.pair.regions === "") this.pair.regions = labels[0];
      if (this.pair.image === "") this.pair.image = images.find((n) => n !== this.brain) ?? "";
    }
    if (!images.includes(this.brain) || (this.brain === this.pair.image && images.length > 1)) this.brain = images.find((n) => n !== this.pair.image) ?? "";
    p.brain.update(same(images));
    p.atlas.update(options);
    p.image.update(scene ? same(images.filter((n) => n !== this.brain)) : []);
    p.regions.update(scene ? same(labels) : []);
    const atlas = this.atlas;
    p.cite.hidden = atlas === undefined;
    p.cite.textContent = atlas === undefined ? "" : `${atlas.species}. Cite: ${atlas.cite}`;
    p.none.update({ why: this.why, old: this.list?.old ?? [], shown: paired && this.list !== undefined && atlases.length === 0 && !own });
    const running = this.working !== undefined || this.busy.now;
    p.open.hidden = atlas === undefined;
    p.open.disabled = running;
    p.align.hidden = !scene;
    p.align.disabled = running || this.brain === "" || this.pair.image === "";
    p.said.hidden = this.aligned === "" || !scene;
    p.said.textContent = this.aligned;
    p.need.sync();
    p.fitting.hidden = !paired || this.tools.of("fit").length === 0 || !scene;
    p.voxels.hidden = this.brain === "" || /\.nii(\.gz)?(?:$|[/|#])/i.test(this.source(this.brain) ?? "");
    p.fit.sync();
  }
}
