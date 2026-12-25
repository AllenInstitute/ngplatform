/**
 * What a panel that runs an installed tool is made of, beside its form's
 * rules (./form.ts): a setting's control, what the tool's card says of it,
 * where it runs, and the path of an image of the scene.  Used by the Outside
 * tools panel, and by Registration for the tools that bend.
 */
import type { InstalledTool, PlatformContext, ToolSetting } from "@ngplatform/sdk";
import { checkbox, el, field, numberInput, select } from "@ngplatform/sdk/dom";
import { type Input, limits, needsText, numberFor, size, unreadBy, type Value } from "./form.js";

/** One setting's control. `told` hears a wrong value ("" when it is right again). */
export function control(s: ToolSetting, value: Value, change: (value: Value) => void, told: (wrong: string) => void): HTMLElement {
  if (s.type === "bool") return el("div", {}, checkbox(s.title, value === true, change, s.help ? { info: s.help } : {}));
  const extra = s.help ? { info: s.help } : undefined;
  if (s.type === "choice") return field(s.title, select((s.choices ?? []).map((c) => [c, c]), String(value), change, s.title), extra);
  const { low, high, unit } = limits(s);
  const shown = s.type === "size" ? (size(value)?.value ?? 0) : Number(value);
  const box = numberInput(shown, (v) => {
    const got = numberFor(s, v);
    if ("wrong" in got) return told(got.wrong);
    told("");
    change(got.value);
  }, { min: low, max: high, step: s.type === "int" ? 1 : "any", "aria-label": s.title });
  const range = low !== undefined && high !== undefined ? `${low} to ${high}${unit === undefined ? "" : ` ${unit === "um" ? "µm" : unit}`}` : undefined;
  return field(s.title, box, { hint: range, ...extra });
}

/** What a tool's card says of it: what it is made for and not, what it takes, its licence and how it is cited. */
export function aboutTool(tool: InstalledTool): (HTMLElement | null)[] {
  const l = tool.licence;
  return [
    tool.problem ? el("p", { class: "error" }, tool.problem) : null,
    tool.about ? el("p", { class: "note first" }, tool.about) : null,
    tool.made_for ? el("p", { class: "note" }, el("strong", {}, "Made for: "), tool.made_for) : null,
    tool.not_for ? el("p", { class: "note" }, el("strong", {}, "Not for: "), tool.not_for) : null,
    needsText(tool) ? el("p", { class: "note" }, needsText(tool)) : null,
    l
      ? el(
          "details",
          { class: "tools-licence" },
          el("summary", {}, `Licence and citing: ${l.name}`),
          l.terms ? el("p", { class: "note" }, l.terms) : null,
          l.url && /^https:\/\//.test(l.url) ? el("p", { class: "note" }, el("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, "The licence")) : null,
          ...(tool.cite ?? []).map((c) => el("p", { class: "note" }, `Cite: ${c}`)),
        )
      : null,
  ];
}

/**
 * Where a tool can run on this computer, as a select's options: the processor
 * ("") unless it needs a card, and each graphics card that works.  None for a
 * tool that uses no card.
 */
export function placesFor(ctx: Pick<PlatformContext, "hosts">, tool: InstalledTool | undefined): [string, string][] {
  if (tool === undefined || !(tool.needs_card || tool.can_use_card)) return [];
  const cards = (ctx.hosts?.list().find((h) => h.name === "This computer")?.info?.gpus ?? []).filter((g) => g.ok);
  const gib = (mib: number) => Math.round(mib / 1024);
  const named = cards.map((g): [string, string] => [String(g.index), `Card ${g.index}: ${g.name.replace(/^NVIDIA\s+/, "")}${g.memoryUsed !== null && g.memoryTotal !== null ? `, ${gib(g.memoryUsed)} of ${gib(g.memoryTotal)} GB in use` : ""}`]);
  return tool.needs_card ? named : [["", "The processor"], ...named];
}

/** Whether the runner itself serves a source (its stores have addresses on this computer). */
const served = (source: string) => /^(?:[a-z0-9+-]+:\/\/)?https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/stores\//.test(source);

/** Why no tool can be run on a layer's source; undefined when one can. */
export function whyUnread(ctx: PlatformContext, source: string): string | undefined {
  if (ctx.workspace.local.locate(source) === undefined && !served(source)) return "This image is read from the web, and tools run on images on this computer. Save it here first: in the Layers panel, its row's ⋯, Export as…";
  const ending = unreadBy(source);
  return ending === undefined ? undefined : `Tools read NIfTI and OME-Zarr, not ${ending}. Write it as one first: in the Layers panel, its row's ⋯, Export as….`;
}

/** The places given for files opened in the browser, by their source here: not asked for twice in a visit. */
const places = new Map<string, string>();

/** Where an image of the scene is on this computer; asked for when it was opened in the browser. Undefined when that is cancelled. */
export async function pathOfInput(ctx: PlatformContext, input: Pick<Input, "label" | "path" | "source">): Promise<string | undefined> {
  const known = input.path ?? places.get(input.source!) ?? (await ctx.runner.pathOf(input.source!));
  if (known !== undefined) return known;
  // A file opened in the browser: the page has its name and size, not its place.
  const file = await ctx.workspace.local.sourceFile(input.source!);
  const name = file?.name ?? input.label;
  const path = await ctx.runner.choose({ title: `Where is ${name}?`, mode: "open", find: { name, size: file?.size }, note: "The browser does not tell the page where an opened file is: choose it under the runner's folders." });
  if (path !== undefined) places.set(input.source!, path);
  return path;
}
