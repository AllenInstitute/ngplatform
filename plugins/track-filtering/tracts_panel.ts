/** The Tract values panel: what to work out at the left, what came of it at the right. ./tracts.ts reads and works out. */
import { button, checkbox, clear, el, emptyState, field, numberInput, region, select, statusLine } from "@ngplatform/sdk/dom";
import { incomplete } from "@ngplatform/sdk/pieces";
import { asJob } from "@ngplatform/sdk/work";
import type { ImageLevel } from "../annotations/voxels.js";
import { fmt, Plot, type PlotSeries, swatch } from "../time-series/plot.js";
import { type GroupProfile, type PersonProfile, readProfiles, together } from "./profiles.js";
import { type Clustered, type Compared, NODES } from "./tract_maths.js";
import { type Bundle, levelFor, type Tracts, type ValuesResult } from "./tracts.js";

/** Clusters a table lists. */
const MOST_ROWS = 100;
/** Lines told apart in the chart; those after are thin. */
const COLOURS = ["#e69f00", "#56b4e9", "#cc79a7", "#009e73", "#d55e00", "#0072b2", "#f0e442"];
const NODE = Float64Array.from({ length: NODES }, (_, i) => i);

const count = (n: number) => n.toLocaleString("en-GB");
const counted = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? "" : "s"}`;
const middle = (v: Float64Array) => {
  const known = v.filter(Number.isFinite);
  return known.length === 0 ? NaN : known.reduce((a, b) => a + b, 0) / known.length;
};

function table(head: [title: string, tip?: string][], rows: (string | Node)[][]): HTMLElement {
  return el(
    "table",
    {},
    el("thead", {}, el("tr", {}, ...head.map(([title, tip]) => el("th", { title: tip }, title)))),
    el("tbody", {}, ...rows.map((r) => el("tr", {}, ...r.map((c) => el("td", {}, c))))),
  );
}

type Kind = "values" | "clusters" | "compare";

export function renderTracts(tracts: Tracts, host: HTMLElement): () => void {
  const { ctx } = tracts.host;
  let kind: Kind = "values";
  /** Bundles left out of those measured. */
  const out = new Set<string>();
  let image: string | undefined;
  let level: number | undefined;
  let [one, other]: (string | undefined)[] = [];
  let apart = 10;
  let voxel = 2;
  let person = "";
  const turned = new Set<string>();
  let running: AbortController | undefined;
  let gone = false;
  const levels = new Map<string, ImageLevel[] | string>();
  let measured: ValuesResult | undefined;
  let sorted: { bundle: Bundle; mm: number; made: Clustered; keep: Set<number> } | undefined;
  let compared: { a: Bundle; b: Bundle; made: Compared } | undefined;
  /** Profiles from files: each file a group, unless it names groups itself. */
  let opened: (PersonProfile & { file: string })[] = [];
  let [tract, measure, beside]: (string | undefined)[] = [];
  let each = false;
  const status = statusLine();
  const plot = new Plot(() => {});

  const bundles = () => tracts.host.bundles();
  const ready = () => bundles().filter((b) => b.why === undefined);
  const chosen = () => ready().filter((b) => !out.has(b.id));
  const who = () => person.trim() || ctx.workspace.sceneDatasets().find((d) => d.kind === "segmentation")?.name || "this scene";
  /** Whether a bundle still holds what a result was made from. */
  const same = (was: Bundle) => bundles().some((b) => b.id === was.id && b.version === was.version);

  const readLevels = (name: string) => {
    if (levels.has(name)) return;
    levels.set(name, []);
    void tracts.levels(name).then((l) => levels.set(name, l), (e: Error) => levels.set(name, e.message)).then(() => !gone && draw());
  };

  /** Runs one thing at a time, with its progress and what went wrong. */
  const run = async (what: string, work: (signal: AbortSignal, progress: (share: number, text: string) => void) => Promise<void>) => {
    if (running !== undefined) return;
    const control = (running = new AbortController());
    const say = (text: string) => !gone && status.progress(text, () => control.abort());
    say(`${what}…`);
    draw();
    try {
      await asJob(ctx, what, control, (tell) => work(control.signal, (share, text) => (tell(share, 1), say(text))));
      if (!gone && !control.signal.aborted) status.clear();
    } catch (e) {
      if (gone) return;
      if (control.signal.aborted) status.clear();
      else status.error((e as Error).message);
    } finally {
      running = undefined;
      if (!gone) draw();
    }
  };

  const measure_ = () => run("Reading the streamlines", async (signal, progress) => {
    const r = await tracts.values({ bundles: chosen().map((b) => b.id), image: image!, level, turned: [...turned] }, (share) => progress(share, `Reading ${image}: ${Math.floor(100 * share)} %`), signal);
    measured = r;
    const missing = incomplete(r.unread);
    if (missing) queueMicrotask(() => !gone && status.error(missing));
  });
  const sort = () => run("Sorting the streamlines", async () => {
    const bundle = ready().find((b) => b.id === one)!;
    sorted = undefined;
    sorted = { bundle, mm: apart, made: await tracts.clusters(bundle.id, apart), keep: new Set([0]) };
  });
  const compare = () => run("Comparing", async () => {
    const [a, b] = [one, other].map((id) => ready().find((x) => x.id === id)!);
    compared = undefined;
    compared = { a, b, made: await tracts.compare(a.id, b.id, voxel) };
  });

  const chooser = el("input", { type: "file", accept: ".csv,.tsv,.txt", multiple: true, hidden: true, "aria-label": "Profiles from this computer" }) as HTMLInputElement;
  chooser.addEventListener("change", () => {
    const files = [...(chooser.files ?? [])];
    chooser.value = "";
    void run("Reading the profiles", async () => {
      for (const file of files) {
        // pyAFQ gives every person's file the same name: those after the first are numbered.
        const stem = file.name.replace(/\.[^.]+$/, "");
        let name = stem;
        for (let k = 2; opened.some((p) => p.file === name); ++k) name = `${stem} ${k}`;
        let found: PersonProfile[];
        try {
          found = readProfiles(name, await file.text());
          if (found.some((p) => p.values.length !== NODES)) throw new Error(`it needs ${NODES} points along each bundle`);
        } catch (e) {
          throw new Error(`${file.name}: ${(e as Error).message}`);
        }
        opened = [...opened, ...found.map((p) => ({ ...p, file: name, group: p.group ? `${name}: ${p.group}` : name }))];
      }
    });
  });

  // ------------------------------------------------------------ what to do

  const pickOne = (label: string, value: string | undefined, set: (id: string) => void) =>
    field(label, select(ready().map((b) => [b.id, b.name]), value ?? "", (v) => {
      set(v);
      draw();
    }, label));
  const start = (label: string, work: () => void, can: boolean) => {
    const b = button(label, work, undefined, "btn primary small");
    b.disabled = !can;
    return el("div", { class: "row" }, running === undefined ? b : null);
  };

  const ask = region(() => {
    const parts: (HTMLElement | null)[] = [
      field("Do", select([["values", "Values along bundles"], ["clusters", "Sort a bundle into clusters"], ["compare", "Compare two bundles"]], kind, (v) => {
        kind = v as Kind;
        status.clear();
        draw();
      }, "What to do")),
    ];
    if (kind === "values") {
      const images = tracts.images();
      if (image !== undefined) readLevels(image);
      const known = image === undefined ? undefined : levels.get(image);
      const list = Array.isArray(known) ? known : [];
      parts.push(
        images.length === 0
          ? el("p", { class: "hint" }, "Open an image to read its values along the bundles.")
          : field("Image", select(images.map((l) => [l, l]), image!, (v) => {
              image = v;
              level = undefined;
              draw();
            }, "The image read")),
        list.length > 1 ? field("Level", select(list.map((l, i) => [String(i), `${i}: ${fmt(l.voxelSize, 3)} mm voxels`]), String(level ?? levelFor(list)), (v) => {
          level = Number(v);
          draw();
        }, "The level read"), { info: "0 is the finest. A coarser one is quicker, and its values are averages over larger voxels." }) : null,
        typeof known === "string" ? el("p", { class: "hint" }, known) : null,
        el("div", { class: "tv-bundles", role: "group", "aria-label": "Bundles to measure" }, ...bundles().map((b) => (b.why !== undefined ? el("p", { class: "hint" }, `${b.name}: ${b.why}`) : checkbox(b.name, !out.has(b.id), (on) => {
          if (on) out.delete(b.id);
          else out.add(b.id);
          draw();
        })))),
        field("Person", el("input", { class: "text-input", value: person, placeholder: who(), "aria-label": "Person", onchange: (e: Event) => void (person = (e.target as HTMLInputElement).value) }), { info: "Who the bundles are of: the subjectID in the saved table, by which people are told apart when tables are opened together." }),
        start("Read values", () => void measure_(), list.length > 0 && chosen().length > 0),
        el("div", { class: "row" }, button("Open profiles…", () => chooser.click(), "Tables saved here or by pyAFQ (tractID, nodeID, measures, subjectID), to compare people or groups"), opened.length > 0 ? button("Close them", () => {
          opened = [];
          draw();
        }) : null),
      );
    } else {
      parts.push(pickOne(kind === "clusters" ? "Bundle" : "One", one, (v) => (one = v)));
      if (kind === "clusters") {
        parts.push(
          field("Apart by (mm)", numberInput(apart, (v) => {
            if (v > 0) apart = v;
            draw();
          }, { min: 1, step: 1, "aria-label": "Apart by (mm)" }), { info: "A streamline joins the cluster whose centre line is nearest, if it is nearer than this on average along its length; otherwise it begins a new one. Smaller gives more, tighter clusters. (QuickBundles.)" }),
          start("Sort", () => void sort(), one !== undefined),
        );
      } else {
        parts.push(
          pickOne("The other", other, (v) => (other = v)),
          field("Voxels (mm)", numberInput(voxel, (v) => {
            if (v > 0) voxel = v;
            draw();
          }, { min: 0.1, step: 0.5, "aria-label": "Voxels (mm)" }), { info: "The size of voxel on which the space the two pass through is compared." }),
          start("Compare", () => void compare(), one !== undefined && other !== undefined && one !== other),
        );
      }
    }
    return parts;
  }, { class: "tv-ask" });

  // -------------------------------------------------------------- results

  const old = el("p", { class: "hint" }, "The bundle has changed since: do it again for what it holds now.");
  const legend = el("div", { class: "ts-legend" });
  const chart = el("div", { class: "tv-chart" }, legend, plot.element);

  /** The chart's lines: the bundles measured; with files open, one bundle's people or groups. */
  const lines = (): PlotSeries[] => {
    const here = (measured?.tracts ?? []).map((t): PlotSeries => ({ label: t.bundle.name, colour: t.bundle.colour, values: t.profile.mean, sd: t.profile.sd }));
    if (opened.length === 0) return here;
    const of = opened.filter((p) => p.tract === tract && p.measure === measure);
    const groups = [...new Set(of.map((p) => p.group!))];
    const mine = (measured?.tracts ?? []).filter((t) => t.bundle.id === beside).map((t): PlotSeries => ({ label: `${t.bundle.name}, here`, colour: "currentColor", values: t.profile.mean, sd: t.profile.sd }));
    if (each) return [...of.map((p) => ({ label: p.person, colour: COLOURS[groups.indexOf(p.group!) % COLOURS.length], values: p.values, passing: of.length > 12 })), ...mine];
    const all = groups.map((g): [string, GroupProfile] => [g, together(of.filter((p) => p.group === g))]);
    return [...all.map(([g, p], i) => ({ label: `${g} (${counted(p.people, "person").replace("persons", "people")})`, colour: COLOURS[i % COLOURS.length], values: p.mean, sd: p.sd })), ...mine];
  };

  const mine = (): PersonProfile[] => (measured?.tracts ?? []).map((t) => ({ tract: t.bundle.name, person: who(), measure: measured!.image, values: t.profile.mean, sd: t.profile.sd }));

  const turnRound = (r: ValuesResult, id: string) => {
    if (turned.has(id)) turned.delete(id);
    else turned.add(id);
    measured = {
      ...r,
      turned: r.tracts.map((t) => t.bundle.id).filter((b) => turned.has(b)),
      // The same streamlines from the other end.
      tracts: r.tracts.map((t) => (t.bundle.id !== id ? t : { ...t, ends: [t.ends[1], t.ends[0]], profile: { mean: t.profile.mean.slice().reverse(), sd: t.profile.sd.slice().reverse() } })),
    };
    draw();
  };

  const values = () => {
    const r = measured;
    if (r === undefined && opened.length === 0) return [el("p", { class: "hint" }, "An image's values along each bundle, from one end to the other, and for each streamline: how FA changes along the arcuate, say. Tables of other people open beside them.")];
    const names = [...new Set(opened.map((p) => p.tract))];
    const measures = [...new Set(opened.filter((p) => p.tract === tract).map((p) => p.measure))];
    const pick = (label: string, options: [string, string][], value: string, set: (v: string) => void) => select(options, value, (v) => {
      set(v);
      draw();
    }, label);
    return [
      el(
        "div",
        { class: "row" },
        r && button("Save profiles", () => tracts.saveProfiles([...mine(), ...opened], r), "A table as pyAFQ writes it: a row for each of the 100 points along each bundle of each person"),
        r && button("Save by streamline", () => tracts.saveLines(r), "Each streamline's length, and the image's mean, median, least and greatest value along it"),
        ...(opened.length === 0
          ? []
          : [
              pick("Bundle in the tables", names.map((n) => [n, n]), tract!, (v) => (tract = v)),
              pick("Measure in the tables", measures.map((n) => [n, n]), measure!, (v) => (measure = v)),
              pick("Lines", [["groups", "A line a group"], ["people", "A line a person"]], each ? "people" : "groups", (v) => (each = v === "people")),
              r && pick("Beside them", [["", "Nothing from here"], ...r.tracts.map((t): [string, string] => [t.bundle.id, `${t.bundle.name}, here`])], beside ?? "", (v) => (beside = v)),
            ]),
      ),
      chart,
      el("p", { class: "hint" }, opened.length > 0 && !each ? "Bands: one standard deviation between people." : "Bands: one standard deviation between streamlines, those near the bundle's middle counting for more."),
      r &&
        table(
          [["Bundle"], ["Streamlines"], [`Mean of ${r.image}`, "The mean of the streamlines' own means"], ["Median", "The mean of the streamlines' own medians"], ["Inside the image", "The share of the streamlines' points where the image has a value"], ["Runs", "From point 0 to point 99"], [""]],
          r.tracts.map((t) => [
            el("span", { class: "ts-key" }, swatch(t.bundle.colour), t.bundle.name),
            count(t.names.length),
            fmt(middle(t.lines.mean)),
            fmt(middle(t.lines.median)),
            `${Math.floor(1000 * t.reached) / 10} %`,
            t.ends.join(" to "),
            el("span", { class: "row" }, button("Turn round", () => turnRound(r, t.bundle.id), `Count ${t.bundle.name}'s points from its other end`), button("Colour by it", () => void run("Making the layer", () => tracts.showValues(t, r.image)), `Add ${t.bundle.name} as a layer whose points hold the values, to colour it by them`)),
          ]),
        ),
      r?.tracts.some((t) => !same(t.bundle)) ? old : null,
    ];
  };

  const clusters = () => {
    const s = sorted;
    if (s === undefined) return [el("p", { class: "hint" }, "Streamlines that run alike, together: to find a bundle's parts, or its strays, and keep only some.")];
    const { sizes } = s.made;
    const total = sizes.reduce((a, b) => a + b, 0);
    const keep = [...s.keep].sort((a, b) => a - b);
    const fresh = same(s.bundle);
    const can = (b: HTMLButtonElement, on: boolean) => {
      b.disabled = !on;
      return b;
    };
    return [
      el(
        "div",
        { class: "row" },
        can(button("Keep only the ticked", () => {
          tracts.host.keepClusters(s.bundle.id, s.mm, keep);
          sorted = undefined;
          draw();
        }, "Takes the others out of the bundle: a step in its list, which can be undone"), fresh && keep.length > 0 && keep.length < sizes.length),
        can(button("A bundle of each ticked", () => tracts.host.split(s.bundle.id, s.mm, keep), "Leaves this bundle as it is, and adds one for each"), fresh && keep.length > 0 && keep.length <= 20),
        button("Show centre lines", () => void run("Making the layer", () => tracts.showCentres(s.bundle, s.made)), "A layer with one line for each cluster"),
      ),
      fresh ? null : old,
      el("p", { class: "hint" }, `${s.bundle.name}: ${counted(total, "streamline")} in ${counted(sizes.length, "cluster")}, ${s.mm} mm apart.${sizes.length > MOST_ROWS ? ` The largest ${MOST_ROWS} are listed.` : ""}`),
      table(
        [["Cluster"], ["Streamlines"], ["Share"]],
        sizes.slice(0, MOST_ROWS).map((n, k) => [
          checkbox(String(k + 1), s.keep.has(k), (on) => {
            if (on) s.keep.add(k);
            else s.keep.delete(k);
            draw();
          }),
          count(n),
          `${((100 * n) / total).toFixed(1)} %`,
        ]),
      ),
    ];
  };

  const comparison = () => {
    const c = compared;
    if (c === undefined) return [el("p", { class: "hint" }, "How much of the same space two bundles pass through, and how far apart they run: one person's bundle found twice, or a tract drawn by two people.")];
    const { made } = c;
    const volume = (n: number) => `${fmt((n * made.voxel ** 3) / 1000)} ml`;
    return [
      el("div", { class: "row" }, button("Save CSV", () => tracts.saveComparison(c.a, c.b, made))),
      same(c.a) && same(c.b) ? null : old,
      table(
        [[`${c.a.name} and ${c.b.name}`], [""]],
        [
          [el("span", { title: "Twice the voxels both pass through, over the voxels of each added up: 1 is the same, 0 is nothing in common" }, "Overlap (Dice)"), made.overlap.toFixed(3)],
          [el("span", { title: "The same, each voxel counted by the streamlines through it, so that strays count for little" }, "Overlap by streamlines"), made.weighted.toFixed(3)],
          [el("span", { title: "Whether many streamlines of one pass where many of the other do: 1 is the same pattern" }, "Correlation of the density"), made.alike.toFixed(3)],
          [el("span", { title: "From each centre line of one to the nearest of the other, both ways, averaged" }, "Distance between them"), `${fmt(made.distance, 3)} mm`],
          [`Volume of ${c.a.name}`, volume(made.voxels[0])],
          [`Volume of ${c.b.name}`, volume(made.voxels[1])],
          ["Volume of both", volume(made.voxels[2])],
        ],
      ),
    ];
  };

  const results = region(() => (kind === "values" ? values() : kind === "clusters" ? clusters() : comparison()).filter((x) => x !== undefined), { class: "tv-result" });

  const empty = emptyState("Pick a bundle first: click a streamline with Track filtering.", { label: "Pick a bundle", run: () => void ctx.commands.invoke("trackFiltering.pick") });
  const body = el("div", { class: "tv" }, ask, el("div", { class: "tv-side" }, status, results), chooser);
  host.append(empty, body);

  function draw() {
    const all = bundles();
    const can = ready().map((b) => b.id);
    if (one === undefined || !can.includes(one)) one = can[0];
    if (other === undefined || !can.includes(other) || other === one) other = can.find((id) => id !== one);
    const images = tracts.images();
    if (image === undefined || !images.includes(image)) [image, level] = [images.at(-1), undefined];
    if (opened.length > 0) {
      const names = opened.map((p) => p.tract);
      if (tract === undefined || !names.includes(tract)) tract = names.find((n) => all.some((b) => b.name === n)) ?? names[0];
      const measures = opened.filter((p) => p.tract === tract).map((p) => p.measure);
      if (measure === undefined || !measures.includes(measure)) measure = measures[0];
      beside ??= measured?.tracts.find((t) => t.bundle.name === tract)?.bundle.id;
    }
    empty.hidden = all.length > 0 || opened.length > 0;
    body.hidden = !empty.hidden;
    ask.update([kind, all, [...out], images, image, image && levels.get(image), level, one, other, apart, voxel, running !== undefined, opened.length]);
    if (kind === "values") {
      const drawn = lines();
      plot.set({ times: NODE, unit: "", axis: "point", series: drawn });
      clear(legend, ...drawn.slice(0, 12).map((s) => el("span", { class: "ts-key" }, swatch(s.colour), s.label)), drawn.length > 12 ? `and ${drawn.length - 12} more` : null);
    }
    results.update([
      kind,
      all.map((b) => [b.id, b.version]),
      measured && [measured.image, measured.level, measured.turned, measured.tracts.map((t) => [t.bundle, t.names.length, t.reached, Array.from(t.profile.mean.subarray(0, 4))])],
      opened.length,
      tract,
      measure,
      beside,
      each,
      sorted && [sorted.bundle, sorted.mm, sorted.made.sizes, [...sorted.keep]],
      compared,
    ]);
  }
  const offs = [tracts.host.onChanged(() => draw()), ctx.viewer.onLayersChanged(() => draw())];
  draw();
  return () => {
    gone = true;
    running?.abort();
    plot.dispose();
    offs.forEach((off) => off());
  };
}

export const TRACTS_STYLE = `
.tv { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 14px; height: 100%; min-height: 0; }
.tv[hidden] { display: none; }
.tv-ask, .tv-result { display: grid; gap: var(--sp-3); align-content: start; }
.tv-ask, .tv-side { overflow: auto; min-height: 0; }
.tv-side { border-left: 1px solid var(--line); padding-left: 14px; }
.tv-bundles { display: grid; gap: var(--sp-1); }
.tv-result .row select { width: auto; max-width: 220px; }
.tv-chart { display: flex; flex-direction: column; height: 200px; min-width: 0; }
.tv-chart .ts-legend { flex: none; }
.tv table { border-collapse: collapse; justify-self: start; }
.tv th { color: var(--faint); font-weight: 500; text-align: left; padding: 0 var(--sp-5) 0 0; height: 24px; white-space: nowrap; }
.tv td { padding: 0 var(--sp-5) 0 0; height: 24px; border-top: 1px solid var(--line); white-space: nowrap; font: var(--fs-caption) var(--mono); }
.tv td:first-child { font: var(--fs-body) var(--ui); }
.tv td .row { flex-wrap: nowrap; }
`;
