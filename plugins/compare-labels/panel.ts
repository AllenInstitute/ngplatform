/** The Compare labels panel: what to compare at the left, what came of it at the right. */
import type { PlatformContext } from "@ngplatform/sdk";
import { button, checkbox, el, emptyState, field, numberInput, region, safeFileName, select, statusLine } from "@ngplatform/sdk/dom";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { incomplete } from "@ngplatform/sdk/pieces";
import { asJob } from "@ngplatform/sdk/work";
import type { ImageLevel } from "../annotations/voxels.js";
import { agreementCsv, type Combination, type Comparing, levelFor, mean, type Method, MOST_VOXELS, type Scored, scoresCsv } from "./comparing.js";
import { dice, jaccard } from "./scores.js";

/** Rows a table lists; a file holds them all. */
const MOST_ROWS = 200;
/** Where two differ: only the reference, only the other, both but not the same. */
const DIFFERENCE_COLOURS = { "1": "#e69f00", "2": "#56b4e9", "3": "#cc79a7" };
/** Dark where a label is unlikely, white where it is sure. */
const CHANCE_SHADER = "#uicontrol invlerp normalized(range=[0, 1])\nvoid main() {\n  emitGrayscale(normalized());\n}\n";

const count = (n: number) => n.toLocaleString("en-GB");
const share = (v: number | undefined) => (v === undefined || Number.isNaN(v) ? "–" : v.toFixed(3));
const length = (v: number | undefined) => (v === undefined || Number.isNaN(v) ? "–" : String(+v.toPrecision(3)));
const UNITS: Record<string, [string, string]> = { mm: ["mm", "mm³"], um: ["µm", "µm³"], voxel: ["voxels", "voxels"] };

function table(caption: string, head: [title: string, tip?: string][], rows: { cells: (string | HTMLElement)[]; mean?: boolean }[], names = 1): HTMLElement {
  const isName = (i: number) => (i < names ? "cl-name" : undefined);
  return el(
    "table",
    {},
    el("caption", {}, caption),
    el("thead", {}, el("tr", {}, ...head.map(([title, tip], i) => el("th", { class: isName(i), title: tip }, title)))),
    el("tbody", {}, ...rows.map((r) => el("tr", { class: r.mean ? "cl-mean" : undefined }, ...r.cells.map((c, i) => el("td", { class: isName(i), title: i < names && typeof c === "string" ? c : undefined }, c))))),
  );
}

export function renderPanel(ctx: PlatformContext, comparing: Comparing, host: HTMLElement): () => void {
  let kind: "score" | "combine" = "score";
  let [a, b]: (string | undefined)[] = [];
  let level: number | undefined;
  let tolerance = 1;
  let method: Method = "staple";
  /** Whose labels are left out of those combined; what is made here is nobody's. */
  const out = new Set<string>();
  let result: Scored | Combination | undefined;
  let running: AbortController | undefined;
  let gone = false;
  const levels = new Map<string, ImageLevel[] | string>();
  const status = statusLine();

  const people = (layers: string[]) => layers.filter((l) => !out.has(l));
  const first = (layers: string[]) => (kind === "score" ? a : people(layers)[0]);

  const readLevels = (layer: string) => {
    if (levels.has(layer)) return;
    levels.set(layer, []);
    void comparing.levels(layer).then(
      (l) => levels.set(layer, l),
      (e: Error) => levels.set(layer, e.message),
    ).then(() => !gone && draw());
  };

  const run = async () => {
    if (running !== undefined) return;
    const layers = comparing.layers();
    const control = (running = new AbortController());
    result = undefined;
    draw();
    const stop = () => control.abort();
    status.progress("Reading the labels…", stop);
    try {
      const r = await asJob<Scored | Combination>(ctx, kind === "score" ? `Comparing ${a} and ${b}` : "Combining labels", control, (tell) => {
        const progress = (done: number, total: number) => {
          tell(done, total);
          if (!gone) status.progress(`Comparing: ${Math.floor((100 * done) / total)} %`, stop);
        };
        return kind === "score" ? comparing.score({ kind, a: a!, b: b!, level, tolerance }, progress, control.signal) : comparing.combine({ kind, layers: people(layers), level, method }, progress, control.signal);
      });
      if (gone) return;
      status.clear();
      if (r.labels.length === 1) throw new Error("they have no labels at this level");
      result = r;
      if ("voxels" in r) out.add(await comparing.show(r.map, method === "staple" ? "Combined labels (STAPLE)" : "Combined labels (votes)", r.ask.layers[0], { type: "segmentation" }));
      const missing = incomplete(r.unread);
      if (missing) status.error(missing);
    } catch (e) {
      if (gone) return;
      if (control.signal.aborted) status.clear();
      else status.error(`Could not compare them: ${(e as Error).message}`, { label: "Retry", run: () => void run() });
    } finally {
      running = undefined;
      if (!gone) draw();
    }
  };
  const attempt = (work: () => Promise<unknown>) => void work().catch((e: Error) => !gone && status.error(e.message));

  const ask = region(() => {
    const layers = comparing.layers();
    const names = layers.map((l): [string, string] => [l, l]);
    const of = first(layers);
    if (of !== undefined) readLevels(of);
    const known = of === undefined ? undefined : levels.get(of);
    const list = Array.isArray(known) ? known : [];
    const images = kind === "score" ? 2 : people(layers).length;
    const auto = levelFor(list, images);
    const can = list.map((l, i): [string, string] => [String(i), `${i}: ${l.size.map(count).join(" × ")} voxels`]).filter((_, i) => list[i].size.reduce((x, y) => x * y, 1) * images <= MOST_VOXELS);
    const start = button(kind === "score" ? "Score" : "Combine", () => void run(), undefined, "btn primary small");
    start.disabled = images < 2 || (kind === "score" && a === b) || auto === undefined;
    return [
      field("Do", select([["score", "Score one against another"], ["combine", "Combine several people's"]], kind, (v) => {
        kind = v as typeof kind;
        level = undefined;
        draw();
      }, "What to do")),
      ...(kind === "score"
        ? [
            field("Reference", select(names, a!, (v) => {
              a = v;
              level = undefined;
              draw();
            }, "The segmentation taken as right")),
            field("Scored", select(names, b!, (v) => {
              b = v;
              draw();
            }, "The segmentation scored against it")),
            field("Surfaces count as one within", numberInput(tolerance, (v) => {
              if (!(v >= 0)) return;
              tolerance = v;
              draw();
            }, { min: 0, step: 0.5, "aria-label": "Surfaces count as one within" }), { info: "For the surface Dice: how far apart two borders may be and still count as the same, such as how far two people's usually are. In millimetres, or micrometres for an image of voxels under 50 µm." }),
          ]
        : [
            el("div", { class: "cl-people", role: "group", "aria-label": "Labels to combine" }, ...layers.map((l) => checkbox(l, !out.has(l), (on) => {
              if (on) out.delete(l);
              else out.add(l);
              level = undefined;
              draw();
            }))),
            field("By", select([["staple", "STAPLE"], ["votes", "Most votes"]], method, (v) => {
              method = v as Method;
              draw();
            }, "How they are combined"), { info: "STAPLE finds how reliable each person is for each label, and weighs their labels by it. Most votes counts everybody alike, and leaves a voxel empty where labels tie." }),
          ]),
      can.length > 1 ? field("Level", select(can, String(level ?? auto), (v) => {
        level = Number(v);
        draw();
      }, "The level read"), { info: "0 is the finest. A coarser one is quicker, and its borders are coarser." }) : null,
      typeof known === "string" ? el("p", { class: "hint" }, known) : list.length > 0 && auto === undefined ? el("p", { class: "hint" }, "Too large to compare here, even at the coarsest level.") : null,
      el("div", { class: "row" }, running === undefined ? start : null),
    ];
  }, { class: "cl-ask" });

  const scored = (r: Scored) => {
    const nameOf = comparing.names([r.ask.a, r.ask.b]);
    const [unit, cubed] = UNITS[r.grid.unit];
    const all = r.scores;
    const { voxel } = r.grid;
    const means = [dice, jaccard, ...(["mean", "hausdorff95", "hausdorff", "surfaceDice"] as const).map((k) => (s: (typeof all)[number]) => s[k])].map((f) => mean(all.map(f)));
    const missing = all.filter((s) => s.a === 0 || s.b === 0).length;
    const [onlyA, onlyB, other] = r.differ;
    return [
      el(
        "div",
        { class: "row" },
        button("Save CSV", () => comparing.save(scoresCsv(r, nameOf), `${safeFileName(`${r.ask.b} against ${r.ask.a}`, "scores")}.csv`, r), "Every label, with sensitivity and precision too"),
        button("Show where they differ", () => attempt(async () => {
          out.add(await comparing.show(r.map, "Differences", r.ask.a, { type: "segmentation", segmentColors: DIFFERENCE_COLOURS, selectedAlpha: 1 }));
          draw();
        }), "Add a layer of the voxels that have not the same label"),
        el("span", { class: "faint" }, `${count(onlyA)} voxels only in the reference (orange), ${count(onlyB)} only in the other (blue), ${count(other)} with another label (pink)`),
      ),
      table(
        `${r.ask.b} against ${r.ask.a}${r.grid.level > 0 ? `, level ${r.grid.level}` : ""}`,
        [
          ["Label"],
          ["Name"],
          ["Dice", "Twice the voxels both have, over the voxels of each added up: 1 is the same, 0 is nothing in common"],
          ["Jaccard", "The voxels both have over those either has"],
          [`Mean distance (${unit})`, "From each surface to the nearest point of the other, both ways, averaged"],
          [`95 % (${unit})`, "Nineteen in twenty of those distances are no larger"],
          [`Largest (${unit})`, "The Hausdorff distance"],
          ["Surface Dice", `The share of both surfaces within ${r.ask.tolerance} ${unit} of the other`],
          [`Reference (${cubed})`],
          [`Scored (${cubed})`],
          ["Volume", "The scored one's volume against the reference's"],
        ],
        [
          ...all.slice(0, MOST_ROWS).map((s) => ({
            cells: [String(r.labels[s.label]), nameOf(r.labels[s.label]), share(dice(s)), share(jaccard(s)), length(s.mean), length(s.hausdorff95), length(s.hausdorff), share(s.surfaceDice), length(s.a * voxel), length(s.b * voxel), s.a === 0 ? "–" : `${s.b >= s.a ? "+" : "−"}${Math.abs((100 * (s.b - s.a)) / s.a).toFixed(1)} %`],
          })),
          { mean: true, cells: ["Mean", "", share(means[0]), share(means[1]), length(means[2]), length(means[3]), length(means[4]), share(means[5]), "", "", ""] },
        ],
        2,
      ),
      all.length > MOST_ROWS ? el("p", { class: "hint" }, `The first ${MOST_ROWS} of ${count(all.length)} labels; the file has them all.`) : null,
      missing > 0 ? el("p", { class: "hint" }, `${missing === 1 ? "One label is" : `${missing} labels are`} in one of the two only: a Dice of 0, and no distances, which the means of the distances leave out.`) : null,
    ];
  };

  const combined = (r: Combination) => {
    const { layers } = r.ask;
    const nameOf = comparing.names(layers);
    const real = r.labels.map((l, k): [string, string] => [String(k), `${l}${nameOf(l) ? ` ${nameOf(l)}` : ""}`]).slice(1);
    let chosen = real[0][0];
    const total = r.voxels.reduce((x, y) => x + y, 0);
    return [
      el(
        "div",
        { class: "row" },
        button("Save CSV", () => comparing.save(agreementCsv(r, nameOf), "agreement.csv", r), "How each person did, label by label"),
        el("span", { class: "faint" }, r.ask.method === "staple" ? "How likely is" : "The share of votes for"),
        select(real, chosen, (v) => (chosen = v), "Label of the map"),
        button("Add as an image", () => attempt(async () => {
          const label = Number(chosen);
          await comparing.show(await comparing.chance(label), `Chance of ${real[label - 1][1]}`, layers[0], { type: "image", shader: CHANCE_SHADER });
        }), "A map of values from 0 to 1. Segmentation can take one for a segment, and set its border by it."),
      ),
      el(
        "div",
        { class: "cl-tables" },
        table(
          "How each did against the combined labels, all labels averaged",
          [["Layer"], ["Sensitivity", "Of the voxels that are a label, the share they gave it to"], ["Precision", "Of the voxels they gave a label to, the share that is it"]],
          layers.map((l, i) => ({ cells: [l, share(mean(r.raters[i].sensitivity.subarray(1))), share(mean(r.raters[i].precision.subarray(1)))] })),
        ),
        table("Dice of each two, all labels together", [["Layer"], ...layers.map((_, i): [string, string] => [String(i + 1), layers[i]])], layers.map((l, i) => ({ cells: [`${i + 1}. ${l}`, ...r.pairs[i].map(share)] }))),
      ),
      el(
        "p",
        { class: "hint" },
        `The combined labels are a layer of the scene${r.ask.method === "staple" ? `, settled in ${r.rounds} rounds` : ""}.${r.tied > 0 ? ` ${count(r.tied)} of ${count(total)} voxels tied, and are left empty.` : ""}${layers.length === 2 ? " Two people's cannot show who is right: STAPLE needs three or more to weigh them well." : ""}`,
      ),
    ];
  };

  const results = region(() => {
    if (result === undefined) return el("p", { class: "hint" }, kind === "score" ? "How much two segmentations of the same image overlap, and how far apart their borders lie, label by label." : "One segmentation from several people's, how sure it is at each voxel, and how each person did.");
    return "scores" in result ? scored(result) : combined(result);
  }, { class: "cl-result" });

  const empty = emptyState("Two segmentations are needed: open them, or draw one with the Segmentation plugin. One that opened as an image becomes labels by its ⋯ menu under Layers: Show as labels.", { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") });
  const body = el("div", { class: "cl" }, ask, el("div", { class: "cl-side" }, status, results));
  host.append(empty, body);

  let made = 0;
  let of: unknown;
  function draw() {
    const layers = comparing.layers();
    if (a === undefined || !layers.includes(a)) a = layers[0];
    if (b === undefined || !layers.includes(b) || b === a) b = layers.find((l) => l !== a) ?? layers[0];
    empty.hidden = layers.length >= 2 || result !== undefined;
    body.hidden = !empty.hidden;
    const list = first(layers);
    ask.update([layers, kind, a, b, level, tolerance, method, [...out], running !== undefined, list !== undefined && levels.get(list)]);
    if (result !== of) {
      of = result;
      ++made;
    }
    results.update([made, kind]);
  }
  // The segmentation selected in Layers is the first of the two (they change places when it was the second).
  const follow = new FollowSelection(ctx, (name) => comparing.layers().includes(name), () => {
    const chosen = follow.layer();
    if (running !== undefined || chosen === undefined || chosen === a) return;
    if (chosen === b) b = a;
    a = chosen;
    draw();
  });
  const offs = [ctx.viewer.onLayersChanged(() => draw()), () => follow.dispose()];
  draw();
  return () => {
    gone = true;
    running?.abort();
    offs.forEach((off) => off());
  };
}
