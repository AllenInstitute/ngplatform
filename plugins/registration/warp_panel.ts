/**
 * The panel's part for warp files: the files chosen (or an address), what
 * they are, and the layers to bend with them (./warp_layers.ts).
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { button, checkbox, el, field, info, region, type StatusLine, select, statusLine } from "@ngplatform/sdk/dom";
import { mmText } from "@ngplatform/sdk/format";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import type { Mat4 } from "@ngplatform/sdk/mat4";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { withSharedChunks } from "../volume-view/chunk_host.js";
import { storeOf } from "../volume-view/sources.js";
import { type Ask, bendLayer, type Transformation, type WarpAnswer, wayOf } from "./warp_layers.js";
import { AFFINE_FILE, type NamedFile } from "./warps.js";

/** What the worker does, for a test to stand in for. */
export interface WarpWorker {
  ask: Ask;
  dispose(): void;
}

function startWorker(): WarpWorker {
  const rpc = new WorkerRpc(() => withSharedChunks(new Worker(new URL("./warp_worker.ts", import.meta.url), { type: "module", name: "warps" })), {
    stopped: (why) => `the worker that reads warps stopped: ${why}`,
    restart: true,
  });
  return { ask: (message, progress) => rpc.request(message, { progress: progress && ((m) => progress(m.what, m.done, m.total)) }), dispose: () => rpc.dispose() };
}

/** Where the views show a warp's two images: each file's places (RAS mm) to the views'. */
export interface WarpPlace {
  moving: Mat4;
  fixed: Mat4;
}

type Read = Exclude<WarpAnswer, { needs: unknown }>;

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** What a warp read is, in the panel's words. */
export function described({ what, size, spacing, summary }: Read): string[] {
  const samples = new Set(spacing.map((s) => mmText(s))).size === 1 ? mmText(spacing[0]) : spacing.map((s) => mmText(s)).join(" × ");
  const lines = [`${what}: ${size.join(" × ")} samples, ${samples} apart. Beyond its linear part it bends 99 in 100 places by less than ${mmText(summary.nearly)}, half of them by less than ${mmText(summary.half)}. The most is ${mmText(summary.most)}, which may lie in the empty space round the image.`];
  if (summary.folded > 0) lines.push(`It folds in ${count(summary.folded, "place")}: tissue there is turned inside out, so do not trust it there.`);
  if (summary.without > 0) lines.push(`${count(summary.without, "sample")} of the file say nothing; the linear part is used there.`);
  return lines;
}

export class Warps {
  private client: WarpWorker | undefined;
  private files: NamedFile[] = [];
  private read: (Read & { url: string }) | undefined;
  /** The images the files are relative to, once a file has asked for one. */
  private needs = false;
  /** Where the views show the two images of a warp made between their files. */
  private place: WarpPlace | undefined;
  private moving = "";
  private fixed = "";
  private address = "";
  private inverse = false;
  /** The layers left out, by name. */
  private readonly without = new Set<string>();
  private busy = false;
  private line: StatusLine | undefined;
  private update: (() => void) | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly makeWorker: () => WarpWorker = startWorker,
  ) {
    ctx.subscriptions.push(() => this.client?.dispose());
  }

  private get worker(): WarpWorker {
    return (this.client ??= this.makeWorker());
  }

  /** The layers that can be bent, and those that only a warp file moves. */
  private layers(): { name: string; viewed: boolean }[] {
    return this.ctx.viewer.layers().flatMap(({ name, type }) => {
      const way = wayOf(type, this.ctx.viewer.layerSpec(name));
      return way === undefined ? [] : [{ name, viewed: way === "viewed" }];
    });
  }

  private images(): string[] {
    return this.ctx.viewer
      .layers()
      .filter((l) => (l.type === "image" || l.type === "segmentation") && this.store(l.name) !== undefined)
      .map((l) => l.name);
  }

  private store(name: string): string | undefined {
    const spec = this.ctx.viewer.layerSpec(name);
    return storeOf(layerSourceUrl(spec), spec);
  }

  /** Reads a warp and serves it to the views. */
  private async load(files: NamedFile[], stores: { moving?: string; fixed?: string }, place?: WarpPlace): Promise<(Read & { url: string }) | { needs: string }> {
    const got = await this.worker.ask<WarpAnswer>({ type: "read", files, stores, place: place && { moving: Array.from(place.moving), fixed: Array.from(place.fixed) } });
    if ("needs" in got) return got;
    const [found] = await this.ctx.workspace.local.open(new File([got.warp], `${(files.find((f) => !AFFINE_FILE.test(f.name)) ?? files[0]).name.replace(/[^\w.-]+/g, "_")}.vwarp`), { derived: true });
    if (found === undefined) throw new Error("it could not be opened");
    return { ...got, url: found.source };
  }

  /** Bends one layer with a warp a tool made between two images' files, shown where `place` says; the new layer's name. */
  async bendBy(file: NamedFile, place: WarpPlace, name: string, options: { keep?: boolean; quiet?: boolean } = {}): Promise<{ name: string; warp: Blob }> {
    const read = await this.load([file], {}, place);
    if ("needs" in read) throw new Error(`${file.name} does not say where it lies`);
    const got = await bendLayer(this.ctx, this.worker.ask, name, { url: read.url, warp: read.warp, inverse: false }, { quiet: options.quiet });
    this.without.add(got.name);
    if (options.keep) {
      // It is now the warp of this part, for the other layers that go with the image.
      [this.files, this.read, this.place, this.needs, this.address, this.inverse] = [[file], read, place, false, "", false];
      // (Which of them do is for the person to say.)
      for (const l of this.layers()) this.without.add(l.name);
      this.line?.clear();
    }
    this.update?.();
    return { name: got.name, warp: read.warp };
  }

  /** Points of the image that stays (RAS mm, x y z after each other), where the warp puts them in the one that moves. */
  async moved(warp: Blob, points: Float64Array): Promise<Float64Array> {
    return (await this.worker.ask<{ points: Float64Array }>({ type: "points", warp, way: "toMoving", points })).points;
  }

  async choose(files: NamedFile[]): Promise<void> {
    this.files = files;
    this.place = undefined;
    this.read = undefined;
    this.needs = false;
    this.address = "";
    await this.open();
  }

  /** Reads the files chosen, with the images they are relative to when those are known. */
  private async open(): Promise<void> {
    if (this.files.length === 0 || this.busy) return;
    this.busy = true;
    this.read = undefined;
    this.line?.progress("Reading the warp…");
    this.update?.();
    try {
      const stores = { moving: this.moving === "" ? undefined : this.store(this.moving), fixed: this.fixed === "" ? undefined : this.store(this.fixed) };
      const got = await this.load(this.files, this.needs ? stores : {}, this.place);
      if ("needs" in got) {
        this.needs = true;
        this.line?.progress(got.needs === "moving" ? "FSL's warps are along the voxels of the image that was moved: choose it below." : "This file does not say where the image that stays lies: choose it below.");
      } else {
        this.read = got;
        this.line?.clear();
      }
    } catch (e) {
      this.line?.error(`Could not read ${this.files.map((f) => f.name).join(" and ")}: ${(e as Error).message}`);
    } finally {
      this.busy = false;
      this.update?.();
    }
  }

  private transformation(): Transformation | undefined {
    if (this.address !== "") return { url: this.address, inverse: this.inverse };
    return this.read === undefined ? undefined : { url: this.read.url, warp: this.read.warp, inverse: this.inverse };
  }

  async bend(): Promise<void> {
    const how = this.transformation();
    if (how === undefined || this.busy) return;
    const names = this.layers()
      .filter((l) => (l.viewed || how.warp !== undefined) && !this.without.has(l.name))
      .map((l) => l.name);
    if ((await askUnit(this.ctx.viewer, names)) === false) return this.line?.error("Not bent: a warp is in millimetres, and a layer has no unit. Give it one under the layer's data source.");
    this.busy = true;
    this.update?.();
    const failed: string[] = [];
    const made: string[] = [];
    for (const name of names) {
      try {
        this.line?.progress(`Bending ${name}…`);
        const got = await bendLayer(this.ctx, this.worker.ask, name, how, { quiet: made.length > 0, progress: (what, done, total) => this.line?.progress(`${what} ${name}: ${Math.round((100 * done) / Math.max(1, total))} %`) });
        // (Not to be bent again by the next press.)
        this.without.add(got.name);
        made.push(got.note === undefined ? got.name : `${got.name}, ${got.note}`);
      } catch (e) {
        failed.push(`${name}: ${(e as Error).message}`);
      }
    }
    this.busy = false;
    if (failed.length > 0) this.line?.error(`Not bent: ${failed.join("; ")}.`);
    else this.line?.clear();
    if (made.length > 0) this.ctx.log.info(`Added ${made.join("; ")}.`);
    this.update?.();
  }

  /** The panel's part, and what brings it up to date with the scene. */
  render(): { element: HTMLElement; sync(): void } {
    const line = (this.line = statusLine());
    const input = el("input", { type: "file", multiple: true, accept: ".nii,.gz,.h5,.m3z,.mgz,.mgh,.mat,.txt,.tfm,.lta,.xfm", hidden: true, "aria-label": "Warp files" }) as HTMLInputElement;
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? [], (file) => ({ name: file.name, file }));
      input.value = "";
      if (files.length > 0) void this.choose(files);
    });
    const open = button("Open warp files…", () => input.click());
    const image = (label: string, get: () => string, set: (v: string) => void) => {
      const s = select([], "", (v) => (set(v), void this.open()), label);
      return { row: field(label, s), sync: () => (s.replaceChildren(el("option", { value: "" }, "Choose…"), ...this.images().map((n) => el("option", { value: n }, n))), (s.value = get())) };
    };
    const moving = image("Image that was moved", () => this.moving, (v) => (this.moving = v));
    const fixed = image("Image that stayed", () => this.fixed, (v) => (this.fixed = v));
    const images = el("div", { class: "grid-2" }, moving.row, fixed.row);
    const address = el("input", { type: "text", class: "text-input", placeholder: "https://…/scene.zarr", "aria-label": "Address of a transformation" }) as HTMLInputElement;
    address.addEventListener("change", () => {
      this.address = address.value.trim();
      if (this.address !== "") [this.read, this.files, this.needs] = [undefined, [], false];
      line.clear();
      this.update?.();
    });
    const about = region((lines: string[]) => lines.map((l, i) => el("p", { class: i === 0 ? "readout" : "hint" }, l)));
    const inverse = checkbox("The other way round", this.inverse, (on) => (this.inverse = on), { info: "Takes layers of the image that stays (its labels, an atlas) onto the image that moves." });
    const rows = region((layers: { name: string; can: boolean; on: boolean }[]) =>
      layers.map((l) => {
        const box = checkbox(l.name, l.on && l.can, (on) => (this.without[on ? "delete" : "add"](l.name), this.update?.()));
        box.input.disabled = !l.can;
        return box;
      }),
      { class: "stack" },
    );
    const bend = button("Add warped layers", () => void this.bend());
    const chosen = el("div", { class: "stack" }, inverse, field("Layers", rows, { info: "Each gets a warped layer beside it. Images and labels are bent as you view them. Tracts, surfaces and points are copied with their points moved." }), el("div", { class: "row" }, bend));
    const element = el(
      "section",
      { class: "stack" },
      el(
        "h3",
        { class: "section-title" },
        "Warp file",
        info("The bending another program found between two images: ANTs (choose 1Warp.nii.gz and 0GenericAffine.mat together, or the composite .h5), FSL (FNIRT's coefficients or field), SPM (y_….nii) or FreeSurfer (.m3z, .mgz). Or the address of an OME-Zarr transformation.", "About Warp file"),
      ),
      el("div", { class: "row" }, open, input),
      field("Or an address", address),
      line,
      images,
      about,
      chosen,
    );
    const sync = () => {
      const layers = this.layers();
      element.hidden = layers.length === 0;
      open.disabled = this.busy;
      images.hidden = !this.needs;
      if (this.needs) [moving, fixed].forEach((s) => s.sync());
      if (document.activeElement !== address) address.value = this.address;
      about.update(this.read === undefined ? [] : described(this.read));
      const how = this.transformation();
      chosen.hidden = how === undefined;
      inverse.input.checked = this.inverse;
      const shown = layers.map((l) => ({ name: l.name, can: l.viewed || how?.warp !== undefined, on: !this.without.has(l.name) }));
      rows.update(shown);
      bend.disabled = this.busy || !shown.some((l) => l.can && l.on);
    };
    this.update = sync;
    sync();
    return { element, sync };
  }

  /** The panel is gone: reports go nowhere. */
  hide(element: HTMLElement): void {
    if (this.line !== undefined && element.contains(this.line)) this.line = this.update = undefined;
  }
}
