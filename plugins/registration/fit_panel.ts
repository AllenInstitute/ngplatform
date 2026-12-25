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
import type { InstalledTool, InstalledTools, PlatformContext, RunnerJob } from "@ngplatform/sdk";
import { button, card, checkbox, el, field, info, region, type StatusLine, select, statusLine } from "@ngplatform/sdk/dom";
import { identity4, invert4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { aboutTool, control, pathOfInput, placesFor, whyUnread } from "../tools/controls.js";
import { changedSettings, defaults, suggestedWarp, type Value, type Values } from "../tools/form.js";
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

type How = "fit" | "template";

const ADD = "python -m ngplatform_runner tools add";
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
}

/** One kind of tool: which, its settings, its run. */
class Kind {
  tool = "";
  place = "";
  job: RunnerJob | undefined;
  made: Made | undefined;
  readonly values = new Map<string, Values>();
  readonly wrong = new Map<string, string>();
  constructor(readonly how: How) {}
  valuesOf(tool: InstalledTool): Values {
    return { ...defaults(tool), ...this.values.get(tool.name) };
  }
}

export class Fits {
  private list: InstalledTools | undefined;
  private why: string | undefined;
  private asking = false;
  private readonly fit = new Kind("fit");
  private readonly template = new Kind("template");
  /** Images left out of the template, by name. */
  private readonly without = new Set<string>();
  private lines: Record<How, StatusLine> | undefined;
  private update: (() => void) | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly warps: Warps,
    private readonly host: FitHost,
  ) {}

  /** Asks which tools are installed: once, when the panel is first shown with a runner, and by "Look again". */
  private async ask(fresh = false): Promise<void> {
    if (this.asking || !this.ctx.runner.available() || (this.list !== undefined && !fresh)) return;
    this.asking = true;
    this.why = undefined;
    try {
      this.list = await this.ctx.runner.tools(fresh);
    } catch (e) {
      this.why = (e as Error).message;
    } finally {
      this.asking = false;
      this.update?.();
    }
  }

  private toolsOf(how: How): InstalledTool[] {
    return (this.list?.tools ?? []).filter((t) => t.how === how);
  }
  private toolOf(kind: Kind): InstalledTool | undefined {
    const tools = this.toolsOf(kind.how);
    return tools.find((t) => t.name === kind.tool) ?? tools[0];
  }

  private problem(how: How, text: string): void {
    if (this.lines) this.lines[how].error(text);
    else this.ctx.ui.toast(text, "error");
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
  private hindrance(kind: Kind): string | undefined {
    const tool = this.toolOf(kind);
    if (tool === undefined) return "";
    if (tool.problem) return tool.problem;
    if (tool.needs_card && placesFor(this.ctx, tool).length === 0) return "This tool needs a graphics card, and none that works was found on this computer.";
    const names = kind.how === "fit" ? [this.host.layer(), this.host.stays()] : this.chosen();
    if (kind.how === "fit") {
      if (names[0] === undefined) return "Choose the layer that moves.";
      if (names[1] === undefined) return "Open the image it should match.";
    } else if (names.length < 2) return "Choose two images or more.";
    return names.map((n) => this.unread(n!)).find((w) => w !== undefined) ?? [...kind.wrong.values()][0];
  }

  /** The images a template is made from. */
  private chosen(): string[] {
    return this.host.images().filter((n) => !this.without.has(n));
  }

  private settings(kind: Kind, tool: InstalledTool): Record<string, unknown> {
    return { settings: changedSettings(tool, kind.valuesOf(tool)), ...(kind.place === "" ? {} : { cards: [kind.place] }) };
  }

  private busy = false;

  /** Runs a job to its end; the finished job, or undefined when it failed or was cancelled (which is said). */
  private async run(kind: Kind, tool: InstalledTool, args: Record<string, unknown>): Promise<RunnerJob | undefined> {
    kind.made = undefined;
    const keep = (job: RunnerJob | undefined) => {
      kind.job = job;
      this.update?.();
    };
    try {
      const started = await this.ctx.runner.start(kind.how, { tool: tool.name, ...args, ...this.settings(kind, tool) });
      keep(started);
      const done = await this.ctx.runner.wait(started.id, keep);
      if (done.state === "failed") this.problem(kind.how, `${tool.title} failed: ${done.message}`);
      return done.state === "done" ? done : undefined;
    } finally {
      keep(undefined);
    }
  }

  private async guarded(kind: Kind, work: (tool: InstalledTool) => Promise<void>): Promise<void> {
    const tool = this.toolOf(kind);
    if (tool === undefined || this.busy || this.hindrance(kind) !== undefined) return;
    this.busy = true;
    this.lines?.[kind.how].clear();
    this.update?.();
    try {
      await work(tool);
    } catch (e) {
      this.problem(kind.how, (e as Error).message);
    } finally {
      this.busy = false;
      this.update?.();
    }
  }

  /** Bends the image that moves onto the one that stays, from where they are now. */
  async bend(): Promise<void> {
    await this.guarded(this.fit, async (tool) => {
      const [moving, fixed] = [this.host.layer()!, this.host.stays()!];
      if ((await askUnit(this.ctx.viewer, [moving, fixed])) === false) throw new Error("Not bent: a warp is in millimetres, and a layer has no unit. Give it one under the layer's data source.");
      const from = await pathOfInput(this.ctx, { label: moving, source: this.source(moving) });
      const to = from && (await pathOfInput(this.ctx, { label: fixed, source: this.source(fixed) }));
      const output = from && to && (await this.ctx.runner.choose({ title: "Where the warp goes", mode: "save", suggested: suggestedWarp(from, to), note: "The images are left as they are. The warp is a file ANTs' tools read too." }));
      if (!output) return;
      const done = await this.run(this.fit, tool, { moving: from, fixed: to, output, start: startOf(this.host.place(moving)!, this.host.place(fixed)!) });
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
    });
  }

  /** Makes the average of the images chosen, each bent onto it. */
  async average(): Promise<void> {
    await this.guarded(this.template, async (tool) => {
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
      const done = await this.run(this.template, tool, { images, output, starts: names.map((n) => Array.from(invert4(this.host.place(n)!))) });
      if (done === undefined) return;
      const folder = output.replace(/\.nii\.gz$/i, "_warps");
      this.template.made = {
        lines: [`${done.message[0]?.toUpperCase() ?? ""}${done.message.slice(1)}.`, `The warps, one for each image: ${folder}`],
        layers: [],
        bend: names.map((layer, i) => ({ layer, path: `${folder}/${String(i + 1).padStart(2, "0")}_${stem(images[i].replace(/[\\/]+$/, "").split(/[\\/]/).pop()!)}_warp.nii.gz` })),
      };
      const label = stem(output.split(/[\\/]/).pop()!);
      await this.ctx.runner.open(output, { name: label, show: "image" });
      this.ctx.ui.toast(`${tool.title}: added ${label}`);
    });
  }

  /** Shows each of a template's images bent onto it. */
  private async bendAll(made: Made): Promise<void> {
    if (this.busy || made.bend === undefined) return;
    this.busy = true;
    const failed: string[] = [];
    try {
      for (const { layer, path } of made.bend) {
        this.lines?.template.progress(`Bending ${layer}…`);
        this.update?.();
        try {
          const moving = this.host.place(layer);
          if (moving === undefined) throw new Error("it is no longer in the scene");
          const file = await this.ctx.runner.read(path);
          // The template lies where its file says, so only the image has a place of its own.
          made.layers.push((await this.warps.bendBy({ name: file.name, file }, { moving, fixed: identity4() }, layer, { quiet: made.layers.length > 0 })).name);
        } catch (e) {
          failed.push(`${layer}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
      if (failed.length > 0) this.problem("template", `Not bent: ${failed.join("; ")}.`);
      else this.lines?.template.clear();
      this.update?.();
    }
  }

  private takeOff(kind: Kind): void {
    const here = new Set(this.ctx.viewer.layers().map((l) => l.name));
    for (const name of kind.made?.layers ?? []) if (here.has(name)) this.ctx.workspace.removeLayer(name);
    if (kind.made !== undefined) kind.made = kind.how === "fit" ? undefined : { ...kind.made, layers: [] };
    this.update?.();
  }

  /** The controls of one kind: its tool, settings, run and result. */
  private part(kind: Kind, go: string, run: () => Promise<void>) {
    const line = statusLine();
    const chooser = region((tools: [string, string][]) => (tools.length < 2 ? null : field("With", select(tools, kind.tool, (v) => ((kind.tool = v), kind.wrong.clear(), this.update?.()), "Tool"))));
    const about = region((tool: InstalledTool | null) => (tool === null ? null : el("details", { class: "tools-licence" }, el("summary", {}, `About ${tool.title}`), ...aboutTool(tool))));
    const settings = region((key: { name: string; settings: InstalledTool["settings"] } | null) => {
      const tool = this.toolOf(kind);
      if (key === null || tool === undefined) return null;
      const values = kind.valuesOf(tool);
      const change = (name: string) => (v: Value) => (kind.values.set(tool.name, { ...kind.valuesOf(tool), [name]: v }), this.update?.());
      const told = (name: string) => (text: string) => (kind.wrong[text === "" ? "delete" : "set"](name, text), this.update?.());
      return Object.entries(tool.settings ?? {}).map(([name, s]) => control(s, values[name], change(name), told(name)));
    }, { class: "grid-2" });
    const where = region((options: [string, string][]) => (options.length === 0 ? null : field("Runs on", select(options, kind.place, (v) => (kind.place = v), "Runs on"), { info: "A graphics card is much faster. Others may be using it: its memory in use says so." })));
    const start = button(go, () => void run());
    const why = el("p", { class: "hint", hidden: true });
    const running = region((job: { id: string; message: string; progress: number | null } | null) =>
      job === null
        ? null
        : el(
            "div",
            { class: "tools-job" },
            el("progress", { max: 1, value: job.progress !== null && job.progress > 0 ? job.progress : undefined, "aria-label": go }),
            el("p", { class: "note" }, job.message),
            button("Cancel", () => void this.ctx.runner.cancel(job.id).catch((e) => this.problem(kind.how, (e as Error).message))),
          ),
    );
    const made = region((key: Made | null) => {
      if (key === null || kind.made === undefined) return null;
      const now = kind.made;
      return [
        ...key.lines.map((l, i) => el("p", { class: `rg-said ${i === 0 ? "readout" : "hint"}` }, l)),
        el(
          "div",
          { class: "row" },
          key.bend !== undefined && key.layers.length === 0 ? button("Show each image bent", () => void this.bendAll(now)) : null,
          key.layers.length > 0 ? button("Take off again", () => this.takeOff(kind), "Removes the bent layers from the scene. The files stay.") : null,
        ),
      ];
    });
    return {
      line,
      elements: [chooser, settings, where, about, el("div", { class: "row" }, start), why, running, line, made],
      sync: () => {
        const tools = this.toolsOf(kind.how);
        const tool = this.toolOf(kind);
        kind.tool = tool?.name ?? "";
        chooser.update(tools.map((t) => [t.name, t.title]));
        about.update(tool ?? null);
        settings.update(tool === undefined ? null : { name: tool.name, settings: tool.settings });
        const at = placesFor(this.ctx, tool);
        if (!at.some(([v]) => v === kind.place)) kind.place = at[0]?.[0] ?? "";
        where.update(at);
        const not = this.hindrance(kind);
        start.disabled = this.busy || not !== undefined;
        why.hidden = !not || kind.job !== undefined;
        why.textContent = not ?? "";
        running.update(kind.job === undefined ? null : { id: kind.job.id, progress: kind.job.progress, message: kind.job.state === "queued" ? "Waiting for another job to end" : kind.job.message || "Starting…" });
        made.update(kind.made ?? null);
      },
    };
  }

  render(): { element: HTMLElement; sync(): void } {
    const fit = this.part(this.fit, "Bend it onto the one that stays…", () => this.bend());
    const template = this.part(this.template, "Make the template…", () => this.average());
    this.lines = { fit: fit.line, template: template.line };
    const images = region((names: { name: string; on: boolean }[]) => names.map(({ name, on }) => checkbox(name, on, (now) => (this.without[now ? "delete" : "add"](name), this.update?.()))), { class: "stack" });
    // Nothing to bend with: what is missing, and how to have it.
    const missing = region((state: string) => {
      if (state === "") return null;
      const again = button("Look again", () => void this.ask(true));
      if (state === "unpaired") return [el("p", { class: "hint" }, "Bending runs on your own computer, through the runner. None is paired."), el("div", { class: "row" }, button("Pair this computer…", () => void this.ctx.commands.invoke("settings.open", { section: "compute" })))];
      if (state === "asking") return el("p", { class: "hint" }, "Asking which tools are installed…");
      if (state === "none") {
        const offered = (this.list?.offered ?? []).filter((t) => t.how === "fit" || t.how === "template");
        return [
          el("p", { class: "hint" }, offered.length === 0 ? "No tool that bends is installed on this computer, and its block runner has none to offer: update it." : "No tool that bends is installed on this computer. Add one at a terminal there, then look again:"),
          offered.length === 0 ? null : el("ul", { class: "list" }, ...offered.map((t) => el("li", { class: "tools-offered" }, el("div", {}, t.title), el("code", { class: "mono" }, `${ADD} ${t.name}`)))),
          el("div", { class: "row" }, again),
        ];
      }
      return [el("p", { class: "error" }, state), el("div", { class: "row" }, again)];
    });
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
      missing,
      one,
      many,
    );
    const sync = () => {
      const paired = this.ctx.runner.available();
      if (paired) void this.ask();
      const [fits, templates] = [this.toolsOf("fit").length, this.toolsOf("template").length];
      missing.update(!paired ? "unpaired" : this.why !== undefined ? this.why : this.list === undefined ? "asking" : (this.list.why ?? (fits + templates === 0 ? "none" : "")));
      one.hidden = !paired || fits === 0;
      many.hidden = !paired || templates === 0;
      images.update(this.host.images().map((name) => ({ name, on: !this.without.has(name) })));
      fit.sync();
      template.sync();
    };
    this.update = sync;
    sync();
    const off = this.ctx.runner.onChanged(sync);
    this.off = off;
    return { element, sync };
  }

  private off: (() => void) | undefined;

  /** The panel is gone: a run goes on, and says how it ended in a message. */
  hide(): void {
    this.off?.();
    this.off = this.lines = this.update = undefined;
  }
}
