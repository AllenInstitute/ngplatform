/**
 * The Atlas panel's card "Cells in each region": which layer the cells are
 * in, how near a border counts, the count (in ./label_worker.ts), and what
 * was found: every cell is accounted for, in a region, where the image has
 * none, or outside it.  The tree shows the numbers beside the regions.
 *
 * Cells are where the views show them, and so are the regions: a layer that
 * was moved (or fitted) is counted where it now lies.
 */
import type { Json, PlatformContext } from "@ngplatform/sdk";
import { button, card, downloadBlob, el, field, region, safeFileName, select, statusLine } from "@ngplatform/sdk/dom";
import { csv, physicalText } from "@ngplatform/sdk/format";
import { invert4 } from "@ngplatform/sdk/mat4";
import { incomplete } from "@ngplatform/sdk/pieces";
import { makeRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { asJob } from "@ngplatform/sdk/work";
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import { annotationLayers } from "../annotations/scene.js";
import { toRasMm } from "../registration/warp_layers.js";
import { storeOf } from "../volume-view/sources.js";
import type { Atlas, Region, Side } from "./hierarchy.js";
import type { CellsFound, CellSource, LabelClient } from "./label_client.js";
import { moved } from "./places.js";

export type CellsClient = Pick<LabelClient, "cells" | "kind">;

/** What the card asks of the panel. */
export interface CellsHost {
  /** The label layer chosen, "" when none, and the store it reads. */
  layer(): string;
  store(): string | undefined;
  atlas(): Atlas | undefined;
  /** The numbers changed: the tree is drawn again. */
  changed(): void;
}

/** Each region's cells with its descendants', by the atlas in force. */
export interface CellTotals {
  cells: Map<Region, number>;
  near: Map<Region, number>;
  sides: Map<Region, Record<Side, number>>;
}

/** The most cells written to a file of one row each. */
const MOST_ROWS = 5e6;
const n = (v: number) => v.toLocaleString("en-GB");
const isAbort = (e: unknown) => (e as Error | undefined)?.name === "AbortError";

/** Every cell accounted for, in words. */
export function foundText(found: Pick<CellsFound, "total" | "beyond" | "empty" | "counts">, what = "cell"): string {
  const { total, beyond, empty, counts } = found;
  const inside = total - beyond - empty;
  const rest = [empty > 0 ? `${n(empty)} where the image has no region` : "", beyond > 0 ? `${n(beyond)} outside the image` : ""].filter(Boolean);
  return `${n(total)} ${what}${total === 1 ? "" : "s"}: ${n(inside)} in ${n(counts.length)} region${counts.length === 1 ? "" : "s"}${rest.length === 0 ? "" : `, ${rest.join(", ")}`}.`;
}

export class CellsCard {
  /** What was counted last, and for which image, cells and places. */
  found: CellsFound | undefined;
  private key = "";
  private from = "";
  private source = "";
  private distance = "";
  private abort: AbortController | undefined;
  /** What each store of the scene holds, once looked at. */
  private readonly kinds = new Map<string, string>();
  private parts: ReturnType<CellsCard["build"]> | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly client: CellsClient,
    private readonly host: CellsHost,
  ) {}

  /** The layers cells can come from: points, drawn points, and other segmentations (an object each). */
  private sources(): string[] {
    const label = this.host.layer();
    const drawn = new Set(annotationLayers(this.ctx).filter((l) => l.annotations.some((a) => a.type === "point" && a.point?.length === 3)).map((l) => l.name));
    const [points, objects]: string[][] = [[], []];
    for (const l of this.ctx.viewer.layers()) {
      if (l.name === label || l.bent) continue;
      const store = this.storeOf(l.name);
      if (drawn.has(l.name) || (store !== undefined && this.kindOf(store) === "point_cloud")) points.push(l.name);
      else if (store === undefined && l.type === "segmentation" && storeOf(layerSourceUrl(this.ctx.viewer.layerSpec(l.name))) !== undefined) objects.push(l.name);
    }
    return [...points, ...objects];
  }

  /** The Zarr Vectors store a layer reads. */
  private storeOf(layer: string): string | undefined {
    const source = layerSourceUrl(this.ctx.viewer.layerSpec(layer));
    return source === undefined ? undefined : storeUrlOfSource(source);
  }

  private kindOf(store: string): string {
    const known = this.kinds.get(store);
    if (known !== undefined) return known;
    this.kinds.set(store, "");
    // (A store that cannot be read is not offered.)
    void this.client.kind(store).then(({ kind }) => (this.kinds.set(store, kind), this.sync()), () => undefined);
    return "";
  }

  /** What is counted: the image, the layer with the cells, and where both are; another key, another count. */
  private keyNow(): string {
    const at = (layer: string) => {
      const t = layer === "" ? undefined : this.ctx.viewer.layerTransform(layer);
      return t && Array.from(toRasMm(t)?.matrix ?? t.matrix, (v) => Number(v.toPrecision(9)));
    };
    const drawn = annotationLayers(this.ctx).find((l) => l.name === this.source)?.annotations;
    return JSON.stringify([this.host.store(), at(this.host.layer()), this.source, this.storeOf(this.source), at(this.source), drawn?.filter((a) => a.type === "point").map((a) => a.point)]);
  }

  private cellSource(name: string): CellSource {
    const t = this.ctx.viewer.layerTransform(name);
    if (t === undefined) throw new Error(`“${name}” is still loading.`);
    const place = toRasMm(t);
    if (place === undefined) throw new Error(`“${name}” has no x, y and z with a unit of length: give it one under the layer's data source.`);
    const store = this.storeOf(name);
    const drawn = store === undefined ? annotationLayers(this.ctx).find((l) => l.name === name) : undefined;
    if (store === undefined && drawn === undefined) return { kind: "objects", store: storeOf(layerSourceUrl(this.ctx.viewer.layerSpec(name))), toViews: Array.from(moved(t)!) };
    // From the layer's own axes, in their order, to x, y and z.
    const toViews = Float64Array.from(place.matrix);
    place.axes.forEach((a, c) => [0, 1, 2].forEach((r) => (toViews[4 * r + a] = place.matrix[4 * r + c])));
    if (store !== undefined) return { kind: "points", store, toViews: Array.from(toViews) };
    return { kind: "given", points: Float64Array.from(drawn!.annotations.flatMap((a) => (a.type === "point" && a.point?.length === 3 ? a.point : []))), toViews: Array.from(toViews) };
  }

  async count(): Promise<void> {
    const [layer, store, source] = [this.host.layer(), this.host.store(), this.source];
    if (store === undefined || source === "" || this.abort !== undefined) return;
    const controller = new AbortController();
    this.abort = controller;
    const line = this.parts?.line;
    const stop = () => controller.abort();
    line?.progress("Counting the cells…", stop);
    this.sync();
    try {
      if ((await askUnit(this.ctx.viewer, [layer, source])) === false) throw new Error("a layer has no unit, so the two cannot be laid over one another.");
      const t = this.ctx.viewer.layerTransform(layer);
      const place = t && moved(t);
      if (place === undefined) throw new Error(`“${layer}” has no x, y and z with a unit of length.`);
      const um = this.distance.trim() === "" ? undefined : Number(this.distance);
      if (um !== undefined && !(um >= 0)) throw new Error("the distance from a border is a number of µm, 0 or more.");
      const key = this.keyNow();
      const cells = this.cellSource(source);
      const found = await asJob(this.ctx, `Counting ${source} by region`, controller, (progress) =>
        this.client.cells(
          store,
          Array.from(invert4(place)),
          cells,
          um === undefined ? undefined : um / 1000,
          (what, done, total) => {
            progress(done, total, what);
            if (this.abort === controller) this.parts?.line.progress(`${what}… ${Math.round((100 * done) / total)}%`, stop);
          },
          controller.signal,
        ),
      );
      this.found = found;
      this.key = key;
      this.from = source;
      this.parts?.line.clear();
    } catch (e) {
      if (controller.signal.aborted || isAbort(e)) this.parts?.line.clear();
      else this.parts?.line.error(`Not counted: ${(e as Error).message}`, { label: "Try again", run: () => void this.count() });
    } finally {
      this.abort = undefined;
      this.sync();
      this.host.changed();
    }
  }

  /** Whether the count still stands: the image, the cells and their places are as they were. */
  get current(): boolean {
    return this.found !== undefined && this.key === this.keyNow();
  }

  /** The cells by region, for the tree and the file: none when nothing was counted for this image. */
  totals(atlas: Atlas): CellTotals | undefined {
    const { found } = this;
    if (found === undefined || JSON.parse(this.key)[0] !== this.host.store()) return undefined;
    const of = (counts: Float64Array) => new Map(Array.from(found.labels, (v, i) => [BigInt(v), counts[i]] as [bigint, number]));
    const cells = of(found.counts);
    // A region too small to be seen by the volumes' count can still hold cells.
    if (atlas.kind !== "values") atlas.addUnnamed([...cells.keys()].filter((v) => atlas.regionOf(v) === undefined).slice(0, 1000));
    return { cells: atlas.totals(cells), near: atlas.totals(of(found.near)), sides: atlas.sides(cells) };
  }

  /** One cell a row: its place in the views, its region, and whether a border is near. */
  private save(): void {
    const { found, from } = this;
    const atlas = this.host.atlas();
    if (found === undefined) return;
    const { places, values, isNear, total } = found;
    const parts: string[] = [csv([["x_mm", "y_mm", "z_mm", "value", "acronym", "region", "near_border"]])];
    const names = new Map<number, [string, string]>();
    const nameOf = (v: number): [string, string] => {
      let known = names.get(v);
      if (known === undefined) {
        const r = Number.isNaN(v) || v === 0 ? undefined : atlas?.regionOf(BigInt(v));
        names.set(v, (known = [r?.acronym ?? "", Number.isNaN(v) ? "(outside the image)" : v === 0 ? "(no region)" : (r?.name ?? "")]));
      }
      return known;
    };
    const round = (v: number) => Number(v.toFixed(5));
    for (let i = 0; i < total; i += 50_000) {
      const rows: (string | number)[][] = [];
      for (let k = i; k < Math.min(total, i + 50_000); ++k) {
        const v = values[k];
        rows.push([round(places[3 * k]), round(places[3 * k + 1]), round(places[3 * k + 2]), Number.isNaN(v) ? "" : v, ...nameOf(v), isNear[k]]);
      }
      parts.push(csv(rows));
    }
    const name = `${safeFileName(from, "cells")}_by_region.csv`;
    downloadBlob(new Blob(parts, { type: "text/csv" }), name);
    void saveRecord(this.ctx, this.record(), name);
  }

  /** How the count was made, for the file saved beside a table. */
  record(): ReturnType<typeof makeRecord> {
    const { found, from } = this;
    const { total, beyond, empty, distance, voxel } = found!;
    const m: Json = { cells: from, counted: total, outside_the_image: beyond, no_region: empty, near_border_within_mm: distance, unread_pieces: found!.unread };
    return makeRecord(this.ctx, { tool: "Atlas: cells in each region", settings: m, images: [{ layer: this.host.layer(), level: 0, voxelSize: voxelSizeOf(Float64Array.from([voxel[0], 0, 0, 0, 0, voxel[1], 0, 0, 0, 0, voxel[2], 0, 0, 0, 0, 1])) }] });
  }

  private build() {
    const which = region((names: string[]) => (names.length === 0 ? el("p", { class: "hint" }, "Open the cells first: a table with x, y and z (CSV), a point cloud, points drawn here, or a segmentation of the cells.") : field("Cells", select(names.map((x) => [x, x]), this.source, (v) => ((this.source = v), this.sync()), "Cells"), { info: "Points: each is a cell. A segmentation: each object is a cell, at its middle." })));
    const near = el("input", { class: "text-input", type: "number", min: 0, step: "any", placeholder: "one voxel", "aria-label": "Near a border within, µm", value: this.distance });
    near.addEventListener("change", () => (this.distance = near.value));
    const start = button("Count the cells", () => void this.count());
    const line = statusLine();
    const said = region((key: { lines: string[]; many: boolean } | null) =>
      key === null ? null : [...key.lines.map((l, i) => el("p", { class: i === 0 ? "readout" : "hint" }, l)), el("div", { class: "row" }, key.many ? null : button("Save each cell", () => this.save(), "One row a cell: its place, its region, and whether a border is near"))],
    );
    const nearField = field("Near a border: within, µm", near, { info: "A cell this near another region, or the edge of the labelled part, may belong on the other side: an atlas is rarely right to the voxel. These cells are counted where they lie, and told apart." });
    const element = card("atlas.cells", "Cells in each region", { open: false, info: "How many cells lie in each region, where the views show the two layers now, and how many a mm³. Every cell is accounted for." }, which, nearField, el("div", { class: "row" }, start), line, said);
    return { element, which, nearField, start, line, said };
  }

  render(): HTMLElement {
    this.parts = this.build();
    return this.parts.element;
  }

  hide(): void {
    this.parts = undefined;
  }

  stop(): void {
    this.abort?.abort();
  }

  sync(): void {
    const p = this.parts;
    if (p === undefined) return;
    p.element.hidden = this.host.layer() === "" || this.host.store() === undefined;
    if (p.element.hidden) return;
    const sources = this.sources();
    if (!sources.includes(this.source)) this.source = sources[0] ?? "";
    p.which.update(sources);
    p.nearField.hidden = p.start.hidden = sources.length === 0;
    p.start.disabled = this.abort !== undefined;
    const { found } = this;
    if (found === undefined || JSON.parse(this.key)[0] !== this.host.store()) return void p.said.update(null);
    const close = found.near.reduce((a, b) => a + b, 0) + found.emptyNear;
    const lines = [
      foundText(found),
      `${n(close)} of them (${found.total === 0 ? 0 : Math.round((100 * close) / found.total)}%) lie within ${physicalText(found.distance)} of a border, ${n(found.emptyNear)} of these outside every region.`,
      this.current ? "" : `Counted from “${this.from}” as it was: something has moved or changed since. Count again.`,
      incomplete(found.unread),
    ];
    p.said.update({ lines: lines.filter(Boolean), many: found.total > MOST_ROWS });
  }
}
