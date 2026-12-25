/**
 * The panel's part for bending one image onto another, and for making a
 * template from several, with the tools installed on this computer (ANTs,
 * chunkreg): the tool, its settings, the run, and the image as bent.
 *
 * A tool fits the files, from where the views show them now: it is given S,
 * places of the image that stays to places of the one that moves (each in its
 * own file, RAS mm).  The warp T it writes is between the files too, and is
 * shown as M T F⁻¹, M and F being where the views show the two.
 */
import type { InstalledTool, PlatformContext } from "@ngplatform/sdk";
import { button, card, checkbox, el, field, info, region } from "@ngplatform/sdk/dom";
import { identity4, invert4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { pathOfInput, whyUnread } from "../tools/controls.js";
import { suggestedWarp } from "../tools/form.js";
import { type Busy, type How, ToolList, ToolRun } from "../tools/run_tool.js";
import type { Warps } from "./warp_panel.js";

/** What this part asks of the panel it is in. */
export interface FitHost {
  layer(): string | undefined;
  stays(): string | undefined;
  /** 3-D images that lie in files or stores of their own. */
  images(): string[];
  /** Where the views show a layer: its file's places to theirs, RAS mm. */
  place(name: string): Mat4 | undefined;
  /** The landmark pairs in use, where the views show them, RAS mm. */
  pairs(): { fixed: Vec3; moving: Vec3 }[];
  /** Compares this layer, bent, with the image that stays. */
  look(name: string): void;
}

const stem = (name: string) => name.replace(/(\.nii(\.gz)?|\.ome\.zarr|\.zarr)$/i, "");
const inFolder = (path: string, name: string) => `${path.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "")}/${name}`;
const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** Where a fit begins: places of the image that stays to those of the one that moves, by where the views show the two; row after row. */
export function startOf(moving: Mat4, fixed: Mat4): number[] {
  return Array.from(multiply4(invert4(moving), fixed));
}

/** How far apart marked pairs are before and after a fit, which did not see them. */
export function pairsText(before: number[], after: number[]): string {
  const n = before.length;
  const nearer = after.filter((d, i) => d < before[i]).length;
  const mm = (v: number) => `${v < 10 ? v.toFixed(2) : v.toFixed(1)} mm`;
  if (n === 1) return `Your pair, which the fit did not use, was ${mm(before[0])} apart and is now ${mm(after[0])}.`;
  return `Your ${n} pairs, which the fit did not use, were ${mm(median(before))} apart and are now ${mm(median(after))} (medians; ${nearer} of ${n} are nearer, the farthest is ${mm(Math.max(...after))}).`;
}

/** What was made last, for the panel to say. */
interface Made {
  lines: string[];
  /** The layers added, which can be taken off again. */
  layers: string[];
  /** A template's images, which can be shown bent onto it. */
  bend?: { layer: string; path: string }[];
  /** The images as they were, hidden while they are shown bent. */
  hidden?: string[];
}

export class Fits {
  private readonly tools: ToolList;
  private readonly fit: ToolRun<Made>;
  private readonly template: ToolRun<Made>;
  private readonly busy: Busy = { now: false };
  /** Images left out of the template, by name. */
  private readonly without = new Set<string>();

  constructor(
    private readonly ctx: PlatformContext,
    private readonly warps: Warps,
    private readonly host: FitHost,
  ) {
    this.tools = new ToolList(ctx, ["fit", "template"], "Bending");
    const kind = (how: How, go: string, work: (tool: InstalledTool) => Promise<void>): ToolRun<Made> => {
      const run: ToolRun<Made> = new ToolRun(ctx, this.tools, { how, go, busy: this.busy, hindrance: () => this.hindrance(how), work, said: (made) => this.said(run, made) });
      return run;
    };
    this.fit = kind("fit", "Bend it onto the one that stays…", (tool) => this.bendNow(tool));
    this.template = kind("template", "Make the template…", (tool) => this.averageNow(tool));
  }

  private update(): void {
    this.tools.update?.();
  }

  private source(name: string): string | undefined {
    return layerSourceUrl(this.ctx.viewer.layerSpec(name));
  }

  /** Why a layer cannot be given to a tool. */
  private unread(name: string): string | undefined {
    const layer = this.ctx.viewer.layers().find((l) => l.name === name);
    if (layer?.type !== "image") return `“${name}” is not an image: tools bend by brightness. Labels follow their image, under Warp file.`;
    if (layer.bent) return `“${name}” is bent as it is viewed: its file is not.`;
    const source = this.source(name);
    if (source === undefined || this.host.place(name) === undefined) return `“${name}” is still loading.`;
    const why = whyUnread(this.ctx, source);
    return why && `“${name}”: ${why}`;
  }

  /** Why a kind cannot be run as things are. */
  private hindrance(how: How): string | undefined {
    const names = how === "fit" ? [this.host.layer(), this.host.stays()] : this.chosen();
    if (how === "fit") {
      if (names[0] === undefined) return "Choose the layer that moves.";
      if (names[1] === undefined) return "Open the image it should match.";
    } else if (names.length < 2) return "Choose two images or more.";
    return names.map((n) => this.unread(n!)).find((w) => w !== undefined);
  }

  /** The images a template is made from. */
  private chosen(): string[] {
    return this.host.images().filter((n) => !this.without.has(n));
  }

  /** Bends the image that moves onto the one that stays, from where they are now. */
  bend(): Promise<void> {
    return this.fit.start();
  }
  private async bendNow(tool: InstalledTool): Promise<void> {
    const [moving, fixed] = [this.host.layer()!, this.host.stays()!];
    if ((await askUnit(this.ctx.viewer, [moving, fixed])) === false) throw new Error("Not bent: a warp is in millimetres, and a layer has no unit. Give it one under the layer's data source.");
    const from = await pathOfInput(this.ctx, { label: moving, source: this.source(moving) });
    const to = from && (await pathOfInput(this.ctx, { label: fixed, source: this.source(fixed) }));
    const output = from && to && (await this.ctx.runner.choose({ title: "Where the warp goes", mode: "save", suggested: suggestedWarp(from, to), note: "The images are left as they are. The warp is a file ANTs' tools read too." }));
    if (!output) return;
    const done = await this.fit.runTool(tool, { moving: from, fixed: to, output, start: startOf(this.host.place(moving)!, this.host.place(fixed)!) });
    if (done === undefined) return;
    const file = await this.ctx.runner.read(output);
    const place = { moving: this.host.place(moving), fixed: this.host.place(fixed) };
    if (place.moving === undefined || place.fixed === undefined) throw new Error(`The warp is written (${output}), but its two images are no longer in the scene: open them, then the warp under Warp file.`);
    const { name, warp } = await this.warps.bendBy({ name: file.name, file }, { moving: place.moving, fixed: place.fixed }, moving, { keep: true });
    const lines = [`${name}: ${done.message}.`, `The warp: ${output}`];
    const pairs = this.host.pairs();
    if (pairs.length > 0) {
      const went = await this.warps.moved(warp, Float64Array.from(pairs.flatMap((p) => p.fixed)));
      const apart = (a: ArrayLike<number>, i: number, b: Vec3) => Math.hypot(a[3 * i] - b[0], a[3 * i + 1] - b[1], a[3 * i + 2] - b[2]);
      lines.splice(1, 0, pairsText(pairs.map((p) => apart(p.fixed, 0, p.moving)), pairs.map((p, i) => apart(went, i, p.moving))));
    }
    this.fit.made = { lines, layers: [name] };
    // (Not onto another pair, should these no longer be the ones chosen.)
    if (this.host.layer() === moving && this.host.stays() === fixed) this.host.look(name);
    this.ctx.ui.toast(`${tool.title}: added ${name}`);
  }

  /** Makes the average of the images chosen, each bent onto it. */
  average(): Promise<void> {
    return this.template.start();
  }
  private async averageNow(tool: InstalledTool): Promise<void> {
    const names = this.chosen();
    if ((await askUnit(this.ctx.viewer, names)) === false) throw new Error("Not made: warps are in millimetres, and a layer has no unit. Give it one under the layer's data source.");
    const images: string[] = [];
    for (const label of names) {
      const path = await pathOfInput(this.ctx, { label, source: this.source(label) });
      if (path === undefined) return;
      images.push(path);
    }
    const output = await this.ctx.runner.choose({ title: "Where the template goes", mode: "save", suggested: inFolder(images[0], "template.nii.gz"), note: "The warps, one for each image, go into a folder beside it." });
    if (output === undefined) return;
    // The template lies in the views' own space; each image begins where they show it.
    const done = await this.template.runTool(tool, { images, output, starts: names.map((n) => Array.from(invert4(this.host.place(n)!))) });
    if (done === undefined) return;
    const folder = output.replace(/\.nii\.gz$/i, "_warps");
    this.template.made = {
      lines: [`${done.message[0]?.toUpperCase() ?? ""}${done.message.slice(1)}.`, `The warps, one for each image: ${folder}`],
      layers: [],
      bend: names.map((layer, i) => ({ layer, path: `${folder}/${String(i + 1).padStart(2, "0")}_${stem(images[i].replace(/[\\/]+$/, "").split(/[\\/]/).pop()!)}_warp.nii.gz` })),
    };
    const label = stem(output.split(/[\\/]/).pop()!);
    const before = new Set(this.host.images());
    await this.ctx.runner.open(output, { name: label, show: "image" });
    // An average is not one of the images of the next.
    for (const name of this.host.images()) if (!before.has(name)) this.without.add(name);
    this.ctx.ui.toast(`${tool.title}: added ${label}`);
  }

  /** Shows each of a template's images bent onto it. */
  private async bendAll(made: Made): Promise<void> {
    if (this.busy.now || made.bend === undefined) return;
    this.busy.now = true;
    const failed: string[] = [];
    try {
      for (const { layer, path } of made.bend) {
        this.template.progress(`Bending ${layer}…`);
        this.update();
        try {
          const moving = this.host.place(layer);
          if (moving === undefined) throw new Error("it is no longer in the scene");
          const file = await this.ctx.runner.read(path);
          // The template lies where its file says, so only the image has a place of its own.
          made.layers.push((await this.warps.bendBy({ name: file.name, file }, { moving, fixed: identity4() }, layer, { quiet: made.layers.length > 0 })).name);
          if (this.ctx.viewer.layers().find((l) => l.name === layer)?.visible) {
            this.ctx.viewer.setLayerVisible(layer, false);
            (made.hidden ??= []).push(layer);
          }
        } catch (e) {
          failed.push(`${layer}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy.now = false;
      if (failed.length > 0) this.template.problem(`Not bent: ${failed.join("; ")}.`);
      else this.template.progress("");
      this.update();
    }
  }

  private takeOff(run: ToolRun<Made>, made: Made): void {
    const here = new Set(this.ctx.viewer.layers().map((l) => l.name));
    for (const name of made.layers) if (here.has(name)) this.ctx.workspace.removeLayer(name);
    for (const name of made.hidden ?? []) if (here.has(name)) this.ctx.viewer.setLayerVisible(name, true);
    run.made = run === this.fit ? undefined : { ...made, layers: [], hidden: [] };
    this.update();
  }

  /** What was made, with what can be done with it. */
  private said(run: ToolRun<Made>, made: Made): HTMLElement[] {
    return [
      ...made.lines.map((l, i) => el("p", { class: `rg-said ${i === 0 ? "readout" : "hint"}` }, l)),
      el(
        "div",
        { class: "row" },
        made.bend !== undefined && made.layers.length === 0 ? button("Show each image bent", () => void this.bendAll(made)) : null,
        made.layers.length > 0 ? button("Take off again", () => this.takeOff(run, made), "Removes the bent layers from the scene. The files stay.") : null,
      ),
    ];
  }

  render(): { element: HTMLElement; sync(): void } {
    const [fit, template] = [this.fit.render(), this.template.render()];
    const images = region((names: { name: string; on: boolean }[]) => names.map(({ name, on }) => checkbox(name, on, (now) => (this.without[now ? "delete" : "add"](name), this.update()))), { class: "stack" });
    const missing = this.tools.missing();
    const many = card(
      "registration.template",
      "Template from several images",
      { open: false, info: "The average of several images, each bent onto it: a template of one's own group. Images begin where the views show them, so place them roughly on one another first." },
      field("Images", images),
      ...template.elements,
    );
    const one = el("div", { class: "stack" }, ...fit.elements);
    const element = el(
      "section",
      { class: "stack" },
      el("h3", { class: "section-title" }, "Bend", info("After Align: bends the image that moves onto the one that stays, place by place, with a tool installed on this computer (ANTs; chunkreg for large images). It begins where the views show the two. Adds a bent layer; the image itself is left as it is.", "About Bend")),
      missing.element,
      one,
      many,
    );
    const sync = () => {
      const paired = this.ctx.runner.available();
      missing.sync();
      one.hidden = !paired || this.tools.of("fit").length === 0;
      many.hidden = !paired || this.tools.of("template").length === 0;
      images.update(this.host.images().map((name) => ({ name, on: !this.without.has(name) })));
      fit.sync();
      template.sync();
    };
    this.tools.update = sync;
    sync();
    this.off = this.ctx.runner.onChanged(sync);
    return { element, sync };
  }

  private off: (() => void) | undefined;

  /** The panel is gone: a run goes on, and says how it ended in a message. */
  hide(): void {
    this.off?.();
    this.fit.hide();
    this.template.hide();
    this.off = this.tools.update = undefined;
  }
}
