/**
 * The card "An image inside a label", as Freeview's label statistics: the
 * voxel count, volume, mean, SD, minimum, maximum and median of an image
 * inside a label of a label volume drawn in the Segmentation panel, or of
 * a segmentation layer (an atlas).  The image is read at its finest level
 * whose box around the label fits the memory chosen (as Registration's save
 * chooses a level); each result is a card, all saved as CSV.  Boxes and
 * ellipsoids are read where they are listed (./panel.ts, ./readings.ts).
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, downloadBlob, el, emptyState, field, iconButton, numberInput, region, select, statusLine } from "@ngplatform/sdk/dom";
import { csv } from "@ngplatform/sdk/format";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { incomplete } from "@ngplatform/sdk/pieces";
import { type ImageUse, makeRecord, saveRecord, uniqueUses } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { asJob } from "@ngplatform/sdk/work";
import { apply, between, invertOr, toVoxel, voxelVolume } from "./geometry.js";
import { blank, known } from "./readings.js";
import { imagePlacement, onSceneChanged, space, statePart } from "./scene.js";
import type { LabelVolumes } from "../segmentation/editor.js";
import { corners, levelWithin, type Region, type Summary, voxelBox } from "./statistics.js";
import { fmt, physical } from "./ui.js";
import { layerStore, readableImages, type Voxels } from "./voxels.js";

interface Row extends Summary {
  image: string;
  region: string;
  level: number;
  voxelSize: number;
  volume: number;
  /** The image and the label volume, as they were read (the layers may be others by the time it is saved). */
  used: ImageUse[];
}

const BUDGETS: [string, string][] = [
  ["64", "64 MB"],
  ["256", "256 MB"],
  ["1024", "1 GB"],
];

export class Statistics {
  private rows: Row[] = [];
  private image = "";
  private region = "";
  /** The label asked for in a segmentation layer (not one drawn here). */
  private segValue = 1;
  private budget = "256";
  /** A computation under way (how far), or why the last one failed; undefined when there is nothing to report. */
  private report: { kind: "progress" | "error"; text: string } | undefined;
  private running: AbortController | undefined;
  private update: (() => void) | undefined;
  private readonly selection: FollowSelection;
  /** Label volumes drawn in the Segmentation plugin (none while it is off). */
  private volumes: LabelVolumes = { sessions: [] };

  constructor(
    private readonly ctx: PlatformContext,
    private readonly voxels: Voxels,
  ) {
    this.selection = new FollowSelection(ctx, (name) => readableImages(ctx).includes(name), () => this.update?.());
    void ctx.services.get<LabelVolumes>("segmentation.labelVolumes").then((volumes) => {
      this.volumes = volumes;
      this.update?.();
    });
  }

  dispose(): void {
    this.selection.dispose();
    this.running?.abort();
  }

  /** Stops the computation under way at once (nothing is added; what it was reading is let go). */
  cancel(): void {
    this.running?.abort();
    this.running = undefined;
    this.report = undefined;
    this.update?.();
  }

  /** Whether the scene has a label volume or a segmentation to read an image in. */
  offered(): boolean {
    return this.regions().length > 0;
  }

  /** Regions to choose from: [key, title]. */
  private regions(): [string, string][] {
    const out: [string, string][] = [];
    for (const s of this.volumes.sessions) {
      for (const value of [...s.counts.keys()].sort((a, b) => a - b)) {
        out.push([`l|${s.fileName}|${value}`, `Label ${value}${s.labels.get(value)?.name ? ` ${s.labels.get(value)!.name}` : ""} (${s.layer})`]);
      }
    }
    // Other segmentations whose voxels can be read (an atlas in NIfTI, say): a label chosen by number.
    const drawn = new Set(this.volumes.sessions.map((s) => s.layer));
    for (const layer of readableImages(this.ctx, ["segmentation"])) {
      if (!drawn.has(layer)) out.push([`s|${layer}|`, `A label of ${layer}`]);
    }
    return out;
  }

  private async compute(): Promise<void> {
    const image = this.image;
    const [kind, owner, id] = this.region.split("|");
    if (layerStore(this.ctx, image) === undefined || !owner) return;
    // A new request replaces the one under way.
    this.running?.abort();
    const controller = (this.running = new AbortController());
    // Bytes the worker holds a voxel: the image (float32) and the values inside (float32); an atlas label adds its labels read exactly (float64) and the segmentation read.
    const perVoxel = kind === "s" ? 20 : 8;
    const imageSource = layerSourceUrl(this.ctx.viewer.layerSpec(image));
    const maxVoxels = (Number(this.budget) * 2 ** 20) / perVoxel;
    const asked = askUnit(this.ctx.viewer, [image, ...(kind === "s" ? [owner] : [])]);
    if (asked) await asked;
    if (this.running !== controller || controller.signal.aborted) return;
    const store = layerStore(this.ctx, image);
    if (store === undefined) return void (this.running = undefined);
    this.setReport("progress", "Reading…");
    try {
      const levels = await this.voxels.levels(store);
      const placements = levels.map((l) => imagePlacement(this.ctx, image, l));
      if (placements[0] === undefined) throw new Error(`${image} is not placed in 3-D here`);
      let title = "";
      const sourceOf = (layer: string) => layerSourceUrl(this.ctx.viewer.layerSpec(layer));
      const labelled: ImageUse = { layer: owner };
      // For each level: the region's test in its voxels, and the box of voxels it reaches.
      let regionAt: (level: number) => { region: Region; box: { lo: number[]; hi: number[] } | undefined };
      if (kind === "s") {
        const segStore = layerStore(this.ctx, owner);
        if (segStore === undefined) throw new Error(`${owner}'s voxels cannot be read`);
        const segLevels = await this.voxels.levels(segStore);
        const value = this.segValue;
        title = `Label ${value} (${owner})`;
        labelled.source = sourceOf(owner);
        regionAt = (level) => {
          // The segmentation's level nearest the image's in voxel size.
          let sl = 0;
          segLevels.forEach((l, i) => {
            if (Math.abs(Math.log(l.voxelSize / levels[level].voxelSize)) < Math.abs(Math.log(segLevels[sl].voxelSize / levels[level].voxelSize))) sl = i;
          });
          const segPlaced = imagePlacement(this.ctx, owner, segLevels[sl]);
          const affine = segPlaced && between(placements[level]!, segPlaced);
          if (affine === undefined) throw new Error(`${owner} and ${image} are not in the same three dimensions`);
          // All of the segmentation that overlaps the image.
          const toImage = invertOr(affine)!;
          const edges = corners([-0.5, -0.5, -0.5], segLevels[sl].size.map((n) => n - 0.5)).map((p) => apply(toImage, p));
          return {
            region: { kind: "segmentation", affine: Array.from(affine), store: segStore, level: sl, value },
            box: voxelBox(edges, Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), levels[level].size),
          };
        };
      } else {
        const session = this.volumes.sessions.find((s) => s.fileName === owner);
        const value = Number(id);
        const placed = session?.placement();
        if (session === undefined || placed === undefined) throw new Error("the label volume is gone");
        const box = session.volume.paintedBox(value);
        if (box === undefined) throw new Error(`label ${value} is not painted`);
        const labels = session.volume.dense(box);
        labelled.layer = session.layer;
        labelled.source = sourceOf(session.layer);
        title = `Label ${value}${session.labels.get(value)?.name ? ` ${session.labels.get(value)!.name}` : ""} (${session.layer})`;
        regionAt = (level) => {
          const affine = between(placements[level]!, placed);
          if (affine === undefined) throw new Error(`${session.layer} and ${image} are not in the same three dimensions`);
          // The label box's corners (voxel edges) in the image's voxels.
          const toImage = invertOr(affine)!;
          const lo = box.lo.map((v) => v - 0.5);
          const hi = box.hi.map((v) => v - 0.5);
          return {
            region: { kind: "label", affine: Array.from(affine), labels, origin: box.lo, size: [0, 1, 2].map((k) => box.hi[k] - box.lo[k]), value },
            box: voxelBox(corners(lo, hi).map((p) => apply(toImage, p)), Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), levels[level].size),
          };
        };
      }
      const voxelsOf = (b: { lo: number[]; hi: number[] } | undefined) => (b ? (b.hi[0] - b.lo[0]) * (b.hi[1] - b.lo[1]) * (b.hi[2] - b.lo[2]) : 0);
      const level = levelWithin(levels.length, (l) => (placements[l] ? voxelsOf(regionAt(l).box) : Infinity), maxVoxels);
      const { region, box } = regionAt(level);
      if (region.kind === "segmentation") labelled.level = region.level;
      if (box === undefined) throw new Error(`the label is outside ${image}`);
      if (voxelsOf(box) > maxVoxels) throw new Error(`even the coarsest level needs ${Math.round((voxelsOf(box) * perVoxel) / 2 ** 20)} MB: allow more memory`);
      const summary = await asJob(this.ctx, `Statistics of ${image} in ${title}`, controller, (tell) =>
        this.voxels.stats(store, level, box, region, (done, total) => {
          tell(done, total);
          this.setReport("progress", `Reading: ${Math.round((100 * done) / total)}%`);
        }, controller.signal),
      );
      // Sizes in a unit nobody has given are a guess: left out.
      const told = (mm: number) => (space(this.ctx).noUnit ? NaN : mm);
      const volume = told(summary.count * voxelVolume(placements[level]!.voxelToMm));
      if (controller.signal.aborted) {
        if (this.running === controller) this.report = undefined;
        return;
      }
      this.rows.push({ image, region: title, level, voxelSize: told(levels[level].voxelSize), volume, used: [{ layer: image, source: imageSource, level, voxelSize: known(told(levels[level].voxelSize)) }, labelled], ...summary });
      this.report = undefined;
    } catch (e) {
      // Cancelled, or replaced by a newer request (which reports for itself).
      if (this.running !== controller) return;
      this.report = controller.signal.aborted || (e as DOMException).name === "AbortError" ? undefined : { kind: "error", text: `Could not compute: ${(e as Error).message}` };
    } finally {
      if (this.running === controller) {
        this.running = undefined;
        this.update?.();
      }
    }
  }

  /** Takes the label of the segmentation at the views' position. */
  private async labelHere(): Promise<void> {
    const owner = this.region.split("|")[1];
    const store = layerStore(this.ctx, owner);
    const position = statePart<number[]>(this.ctx, "position");
    if (store === undefined || position === undefined) return;
    try {
      const [finest] = await this.voxels.levels(store);
      const placed = imagePlacement(this.ctx, owner, finest);
      if (placed === undefined) throw new Error(`${owner} is not placed in three dimensions here`);
      const at = toVoxel(placed, position).map(Math.round);
      if (at.some((v, k) => v < 0 || v >= finest.size[k])) throw new Error(`the views' position is outside ${owner}`);
      const value = (await this.voxels.labels(store, 0, at, [1, 1, 1]))[0];
      if (value === 0) this.ctx.ui.toast(`No label of ${owner} at the views' position.`);
      else this.segValue = value;
      this.report = undefined;
    } catch (e) {
      this.report = { kind: "error", text: `Could not read the label: ${(e as Error).message}` };
    }
    this.update?.();
  }

  private setReport(kind: "progress" | "error", text: string): void {
    this.report = { kind, text };
    this.update?.();
  }

  private exportCsv(): void {
    const head = ["image", "region", "level", "voxel_size_mm", "voxels", "volume_mm3", "mean", "sd", "min", "max", "median", "note"];
    const rows = this.rows.map((r) => [r.image, r.region, r.level, blank(r.voxelSize), r.count, blank(r.volume), r.mean, r.sd, r.min, r.max, r.median, incomplete(r.unread)]);
    const record = makeRecord(this.ctx, { tool: "Annotations: label statistics", settings: { regions: [...new Set(this.rows.map((r) => r.region))] }, images: uniqueUses(this.rows.flatMap((r) => r.used)) });
    downloadBlob(new Blob([csv([head, ...rows])], { type: "text/csv" }), "label_statistics.csv");
    void saveRecord(this.ctx, record, "label_statistics.csv");
  }

  /**
   * Drawn once: the choices (or what is missing for them), the results and
   * the status line, the first two regions drawn again only when what they
   * show changes (moving about changes the state too).
   */
  render(host: HTMLElement): Disposer {
    const status = statusLine();
    const choices = region(() => this.choices(), { class: "stack" });
    const results = region(() => this.results(), { class: "stack" });
    host.append(el("div", { class: "stack" }, choices, status, results));
    const draw = () => {
      const images = readableImages(this.ctx);
      const regions = this.regions();
      const selected = this.selection.layer();
      if (selected !== undefined && images.includes(selected)) this.image = selected;
      if (!images.includes(this.image)) this.image = images[0] ?? "";
      if (!regions.some(([k]) => k === this.region)) this.region = regions[0]?.[0] ?? "";
      choices.update([images, regions, this.image, this.region, this.segValue, this.running !== undefined]);
      results.update(this.rows.length);
      const r = this.report;
      if (r === undefined) status.clear();
      else if (r.kind === "progress") status.progress(r.text, () => this.cancel());
      else status.error(r.text, { label: "Retry", run: () => void this.compute() });
    };
    this.update = draw;
    draw();
    const off = onSceneChanged(this.ctx, draw);
    return () => {
      off();
      this.update = undefined;
    };
  }

  /** The image, the region and the memory, and Compute; or what is missing, with the action that supplies it. */
  private choices(): HTMLElement {
    const images = readableImages(this.ctx);
    const regions = this.regions();
    if (images.length === 0) return emptyState("No image whose voxels can be read (OME-Zarr, NIfTI or precomputed).", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });
    if (regions.length === 0) return emptyState("No label to read in: paint one in Segmentation, or add an atlas.");
    const compute = button("Compute", () => void this.compute(), this.running ? "Start again with these choices (the one under way stops)" : "Statistics of the image inside the label", "btn primary small");
    return el(
      "div",
      { class: "grid-2" },
      field("Image", select(images.map((n) => [n, n]), this.image, (v) => {
        this.selection.chosen();
        this.image = v;
      }, "Image")),
      field("Label of", select(regions, this.region, (v) => {
        this.region = v;
        this.update?.();
      }, "Label of")),
      this.region.startsWith("s|") ? field("Its number", el("span", { class: "an-inline" }, numberInput(this.segValue, (v) => (this.segValue = Math.round(v)), { step: 1, "aria-label": "Label number" }), iconButton("target", "The label at the views' position", () => void this.labelHere()))) : null,
      field("Memory", select(BUDGETS, this.budget, (v) => (this.budget = v), "Memory"), { info: "The finest level of the image whose box round the label fits is read; each result says which level it read." }),
      el("div", { class: "row an-end" }, compute),
    );
  }

  /** One card a result (the dock is narrow for eight columns), Save as CSV and Clear. */
  private results(): HTMLElement[] {
    if (this.rows.length === 0) return [];
    return [
      el(
        "div",
        { class: "an-results" },
        ...this.rows.map((r) =>
          el(
            "div",
            { class: "an-result" },
            el("div", { class: "an-result-head" }, el("span", {}, r.region), el("span", { class: "faint" }, `${r.image} · level ${r.level}${known(r.voxelSize) === undefined ? "" : `, ${physical(r.voxelSize)}`}`)),
            el(
              "dl",
              { class: "an-facts" },
              ...([
                ["Voxels", r.count.toLocaleString()],
                ...(known(r.volume) === undefined ? [] : [["Volume", physical(r.volume, 3)]]),
                ["Median", fmt(r.median)],
                ["Mean", fmt(r.mean)],
                ["SD", fmt(r.sd)],
                ["Range", `${fmt(r.min)} – ${fmt(r.max)}`],
              ] as [string, string][]).flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]),
            ),
            r.unread ? el("p", { class: "hint" }, incomplete(r.unread)) : null,
          ),
        ),
      ),
      el(
        "div",
        { class: "row" },
        button("Save as CSV", () => this.exportCsv()),
        button("Clear", () => {
          this.rows = [];
          this.update?.();
        }),
      ),
    ];
  }
}
