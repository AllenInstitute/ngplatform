/**
 * The "Edit streamlines" card: steps done to a bundle's streamlines, each
 * listed and each removable, and the clicks in the views that take one out
 * or cut it.  What a step does is `edits.ts`; which streamlines a bundle has,
 * and how they are drawn and saved, is `plugin.ts`.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, type Child, el, field, iconButton, numberInput, region, select, statusLine } from "@ngplatform/sdk/dom";
import { type Edit, nearestLine } from "./edits.js";
import type { Roi } from "./roi.js";
import type { EditedLines } from "./roi_client.js";
import { capital, regionName } from "./words.js";

/** What the card needs of the bundles. */
export interface EditHost {
  ctx: PlatformContext;
  group(): { id: string; name: string; rois: Roi[]; edits: Edit[] } | undefined;
  setEdits(id: string, edits: Edit[]): void;
  /** Its streamlines after its edits, worked out once. */
  lines(id: string): Promise<EditedLines>;
  /** The same if worked out already. */
  known(id: string): EditedLines | undefined;
  /** Why it cannot be edited now; undefined when it can. */
  whyNot(id: string): string | undefined;
  /** Where a click is in the file's own coordinates, the mm of one of its units, and how near a click must be, in mm. */
  place(at: number[]): { at: number[]; scale: [number, number, number]; reach: number } | undefined;
  /** Another click being waited for in the views is given up. */
  stopOthers(): void;
  updated(): void;
}

const some = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
const short = (v: number) => String(Number(v.toPrecision(4)));

/** A step as the list says it. */
export function editText(edit: Edit): string {
  switch (edit.op) {
    case "remove":
      return `${some(edit.lines.length, "streamline")} removed by hand`;
    case "cut":
      return "One cut in two";
    case "trim":
      return `Trimmed: what is ${edit.keep} a ${edit.region.shape === "mask" ? `mask (${edit.region.mask?.name ?? edit.region.mask?.layer ?? ""})` : edit.region.shape} kept`;
    case "smooth":
      return `Smoothed over ${short(edit.mm)} mm`;
    case "step":
      return `A point every ${short(edit.mm)} mm`;
    case "clean":
      return `Odd ones out dropped (${short(edit.spreads)} spreads, ${short(edit.longer)} SD of length)`;
    case "length":
      return edit.max === undefined ? `Shorter than ${short(edit.min ?? 0)} mm dropped` : edit.min === undefined ? `Longer than ${short(edit.max)} mm dropped` : `Only ${short(edit.min)} to ${short(edit.max)} mm kept`;
    case "cluster":
      return `Cluster ${edit.keep.map((k) => k + 1).join(", ")} kept (${short(edit.mm)} mm apart)`;
  }
}

/** What a step did, beside it. */
function didText(edit: Edit, changed: number): string {
  if (changed === 0) return edit.op === "remove" || edit.op === "cut" ? "not there now" : "nothing to do";
  if (edit.op === "remove" || edit.op === "cut") return "";
  return edit.op === "trim" || edit.op === "smooth" || edit.op === "step" ? `${changed.toLocaleString()} changed` : `${changed.toLocaleString()} dropped`;
}

type Tool = "remove" | "cut";

export class StreamlineEditing {
  private picking: { tool: Tool; id: string; off: Disposer } | undefined;
  private message: { text: string; error: boolean } | undefined;
  private smooth = 2;
  private step = 1;
  private spreads = 4;
  private longer = 4;
  private least: number | undefined;
  private most: number | undefined;
  private region = "";
  private keep: "inside" | "outside" = "inside";
  /** Clicks are answered one after the other: each looks at the streamlines the one before left. */
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly host: EditHost) {}

  private add(edit: Edit): void {
    const group = this.host.group();
    if (group === undefined || this.host.whyNot(group.id) !== undefined) return;
    this.message = undefined;
    const before = group.edits[group.edits.length - 1];
    // Taken out one after the other: one line in the list.
    const edits = edit.op === "remove" && before?.op === "remove" ? [...group.edits.slice(0, -1), { op: "remove" as const, lines: [...before.lines, ...edit.lines] }] : [...group.edits, edit];
    this.host.setEdits(group.id, edits);
  }

  /** Waits for clicks in the views: each takes out, or cuts, the streamline nearest it. */
  pick(tool: Tool): void {
    const was = this.picking?.tool;
    this.stop();
    const group = this.host.group();
    if (was === tool || group === undefined || this.host.whyNot(group.id) !== undefined) return;
    this.host.stopOthers();
    const { id } = group;
    const pick = this.host.ctx.views.pick((at) => {
      this.last = this.last.then(() => this.clicked(tool, id, at)).catch((e) => {
        this.message = { text: `That did not work: ${(e as Error).message}`, error: true };
        this.host.updated();
      });
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      this.stop();
    };
    window.addEventListener("keydown", onKey, true);
    this.message = undefined;
    this.picking = {
      tool,
      id,
      off: () => {
        pick();
        window.removeEventListener("keydown", onKey, true);
      },
    };
    this.host.updated();
  }

  /** Whether clicks in the views are for streamlines. */
  get waiting(): boolean {
    return this.picking !== undefined;
  }

  /** Waits for clicks no more. */
  stop(): void {
    if (this.picking === undefined) return;
    this.picking.off();
    this.picking = undefined;
    this.host.updated();
  }

  private async clicked(tool: Tool, id: string, at: number[]): Promise<void> {
    if (this.host.group()?.id !== id) return this.stop();
    const place = at.length < 3 || !at.slice(0, 3).every(Number.isFinite) ? undefined : this.host.place(at);
    if (place === undefined) return;
    const lines = await this.host.lines(id);
    if (this.host.group()?.id !== id) return;
    const nearest = nearestLine(lines, place.at, place.scale);
    if (nearest === undefined || nearest.mm > place.reach) {
      this.message = { text: "No streamline of this bundle there: click on one.", error: false };
      this.host.updated();
      return;
    }
    const name = lines.names[nearest.index];
    if (tool === "remove") this.add({ op: "remove", lines: [name] });
    else if (nearest.share <= 0 || nearest.share >= 1) {
      this.message = { text: "That is its end: click further along it.", error: false };
      this.host.updated();
    } else this.add({ op: "cut", line: name, at: nearest.share });
  }

  /** The card's content; `on` adds what keeps it up to date. */
  controls(on: (update: () => void) => void): Child[] {
    const { host } = this;
    const act = (label: string, run: () => void, title: string) => {
      const b = button(label, run, title);
      on(() => {
        const group = host.group();
        b.disabled = group === undefined || host.whyNot(group.id) !== undefined;
      });
      return b;
    };
    const remove = act("Remove one", () => this.pick("remove"), "Then click a streamline in any view; each click takes one out");
    const cut = act("Cut one", () => this.pick("cut"), "Then click a streamline where it is to be cut; each half can be removed by itself");
    const status = statusLine();
    on(() => {
      const group = host.group();
      if (this.picking !== undefined && this.picking.id !== group?.id) this.stop();
      remove.setAttribute("aria-pressed", String(this.picking?.tool === "remove"));
      cut.setAttribute("aria-pressed", String(this.picking?.tool === "cut"));
      const why = group && host.whyNot(group.id);
      if (this.message?.error) status.error(this.message.text);
      else if (this.message !== undefined) status.progress(this.message.text);
      else if (this.picking !== undefined) status.progress(this.picking.tool === "remove" ? "Click a streamline to take it out. Escape stops." : "Click a streamline where to cut it. Escape stops.");
      else if (why !== undefined) status.progress(why);
      else status.clear();
    });

    const regions = region<[string, string][]>((options) => {
      if (options.length === 0) return el("p", { class: "hint" }, "To trim, add a sphere, a box or a mask to the bundle first.");
      if (!options.some(([id]) => id === this.region)) this.region = options[0][0];
      const which = select(options, this.region, (v) => (this.region = v), "Region to trim by");
      const side = select([["inside", "Keep inside"], ["outside", "Keep outside"]], this.keep, (v) => (this.keep = v as "inside" | "outside"), "What is kept");
      const trim = button("Trim", () => {
        const roi = host.group()?.rois.find((r) => r.id === this.region);
        if (roi !== undefined) this.add({ op: "trim", region: roi, keep: this.keep });
      }, "Cuts every streamline exactly at the region's border");
      return field("Trim", el("div", { class: "row tf-trim" }, side, which, trim), { info: "Every streamline is cut exactly where it crosses the region's border. The region is taken as it is now: moving it later does not change this step." });
    });
    on(() => {
      const group = host.group();
      regions.update((group?.rois ?? []).flatMap((r, i): [string, string][] => (r.shape === "disk" ? [] : [[r.id, regionName(r, i)]])));
    });

    const mm = (value: number, set: (v: number) => void, label: string) => numberInput(value, (v) => v > 0 && set(v), { step: "any", min: 0.001, "aria-label": label });
    const optional = (get: () => number | undefined, set: (v: number | undefined) => void, label: string) => {
      const input = el("input", { class: "text-input num-input", type: "number", step: "any", min: "0", "aria-label": label, placeholder: "any", value: get() === undefined ? "" : String(get()) }) as HTMLInputElement;
      input.addEventListener("change", () => set(input.value.trim() === "" || !(Number(input.value) >= 0) ? undefined : Number(input.value)));
      return input;
    };

    const list = region<[Edit[], number[] | undefined]>(([edits, changed]) =>
      edits.length === 0
        ? null
        : [
            el(
              "ol",
              { class: "tf-edits", "aria-label": "Edits, in the order they are done" },
              ...edits.map((edit, i) =>
                el(
                  "li",
                  {},
                  el("span", { class: "tf-name", title: editText(edit) }, editText(edit)),
                  el("span", { class: "muted" }, changed === undefined ? "" : didText(edit, changed[i])),
                  iconButton("close", `Undo this step: ${editText(edit)}`, () => {
                    const group = host.group();
                    if (group !== undefined) host.setEdits(group.id, group.edits.filter((_, k) => k !== i));
                  }),
                ),
              ),
            ),
            el("div", { class: "row" }, button("Undo all of them", () => {
              const group = host.group();
              if (group !== undefined) host.setEdits(group.id, []);
            })),
          ],
    );
    const total = el("p", { class: "readout" });
    on(() => {
      const group = host.group();
      const known = group && host.known(group.id);
      list.update([group?.edits ?? [], known?.changed]);
      total.textContent = group === undefined || group.edits.length === 0 ? "" : known === undefined ? "Working…" : `${capital(some(known.names.length, "streamline"))} after ${some(group.edits.length, "step")}.`;
      total.hidden = total.textContent === "";
    });

    return [
      el("div", { class: "row tf-add" }, remove, cut),
      status,
      regions,
      field("Smooth over (mm)", el("div", { class: "row" }, mm(this.smooth, (v) => (this.smooth = v), "Smooth over, mm"), act("Smooth", () => this.add({ op: "smooth", mm: this.smooth }), "Each point moves to the mean of those near it along the streamline")), {
        info: "Each point moves to the mean of the points near it on the same streamline, those nearest counting most (a Gaussian with this standard deviation). The two ends stay where they are.",
      }),
      field("A point every (mm)", el("div", { class: "row" }, mm(this.step, (v) => (this.step = v), "A point every, mm"), act("Set", () => this.add({ op: "step", mm: this.step }), "Points equally far apart along each streamline, its ends kept"))),
      field(
        "Length (mm)",
        el(
          "div",
          { class: "row" },
          optional(() => this.least, (v) => (this.least = v), "Shortest kept, mm"),
          el("span", { class: "muted" }, "to"),
          optional(() => this.most, (v) => (this.most = v), "Longest kept, mm"),
          act("Keep", () => {
            if (this.least === undefined && this.most === undefined) {
              this.message = { text: "Give a shortest or a longest length first.", error: false };
              host.updated();
            } else this.add({ op: "length", ...(this.least === undefined ? {} : { min: this.least }), ...(this.most === undefined ? {} : { max: this.most }) });
          }, "Drops those shorter or longer; pieces left by a cut or a trim too"),
        ),
      ),
      field(
        "Odd ones out",
        el(
          "div",
          { class: "row" },
          mm(this.spreads, (v) => (this.spreads = v), "Spreads from the middle"),
          mm(this.longer, (v) => (this.longer = v), "Standard deviations of length"),
          act("Drop", () => this.add({ op: "clean", spreads: this.spreads, longer: this.longer }), "Drops those far from the middle of the bundle, or much longer than the rest"),
        ),
        {
          info: "Drops a streamline that is anywhere this many spreads (first number) or more from the middle of the bundle, judged over its middle three fifths, or this many standard deviations (second number) longer than the mean; then again without them, five times. The rule pyAFQ cleans bundles by. At least 20 are always kept; with fewer than 20, nothing is dropped.",
        },
      ),
      list,
      total,
    ];
  }

  dispose(): void {
    this.stop();
  }
}
