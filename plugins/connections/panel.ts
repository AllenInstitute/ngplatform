/** The Connections panel: what to make a matrix from at the left, the matrix in the middle, the regions' measures at the right. */
import type { PlatformContext } from "@ngplatform/sdk";
import { button, checkbox, downloadBlob, el, emptyState, field, numberInput, region, safeFileName, select, statusLine } from "@ngplatform/sdk/dom";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import { asJob } from "@ngplatform/sdk/work";
import { READ_AGAIN } from "@ngplatform/sdk/pieces";
import type { ObjectTable } from "@ngplatform/sdk/table";
import { readTable, TABLE_FILES } from "@ngplatform/sdk/table_files";
import type { Connecting, Progress, SeriesAsk } from "./connecting.js";
import { colourBar, MatrixView } from "./matrix_view.js";
import { type Look, type Model, type RegionColumn } from "./model.js";
import { COLUMNS, linksCsv, matrixCsv, measuresCsv, nameOf, type Network, readMatrix } from "./network.js";

type From = "tracks" | "series" | "file";

export const fmt = (v: number): string => (Number.isNaN(v) ? "–" : v === 0 ? "0" : Math.abs(v) >= 1000 || Number.isInteger(v) ? Math.round(v).toLocaleString("en-GB") : Math.abs(v) < 0.001 ? v.toExponential(1) : String(+v.toPrecision(3)));

/** The columns of a confounds file taken off unless others are chosen: head movement, and the signal of fluid and white matter. */
export function usualColumns(names: string[]): string[] {
  const usual = names.filter((n) => /^(trans|rot)_[xyz]$|^csf$|^white_matter$/i.test(n));
  return usual.length > 0 ? usual : names.slice(0, 40);
}

/** The regions' order: as they are, or a measure's largest first (groups together). */
export function orderOf(n: number, by?: ArrayLike<number>, rising = false): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  return by === undefined ? order : order.sort((a, b) => (rising ? by[a] - by[b] : by[b] - by[a]) || a - b);
}

export function renderPanel(ctx: PlatformContext, connecting: Connecting, model: Model, host: HTMLElement): () => void {
  let from: From | undefined;
  let regions: string | undefined;
  let tracks: string | undefined;
  let radius = 4;
  let image: string | undefined;
  let series: string | undefined;
  /** Seconds between time points: what the image says until another is given. */
  let step: number | undefined;
  let line = true;
  let slower = 128;
  let partial = false;
  let shrink = true;
  let others: ObjectTable | undefined;
  let columns = new Set<string>();
  let running: AbortController | undefined;
  let sort: { by: RegionColumn | "region"; rising: boolean } = { by: "strength", rising: false };
  let grouped = false;
  let log = true;
  let gone = false;
  const steps = new Map<string, number | "reading" | "none">();
  const status = statusLine();

  const file = (accept: string, take: (f: File) => Promise<void>) => {
    const input = el("input", { type: "file", accept });
    input.addEventListener("change", () => {
      const f = input.files?.[0];
      if (f !== undefined) void take(f).catch((e: Error) => !gone && status.error(`${f.name} could not be read: ${e.message}`, { label: "Choose another file…", run: () => file(accept, take) }));
    });
    input.click();
  };

  const run = async (what: string, work: (progress: Progress, signal: AbortSignal) => Promise<Network>) => {
    if (running !== undefined) return;
    const control = (running = new AbortController());
    draw();
    const stop = () => control.abort();
    status.progress("Reading…", stop);
    try {
      const network = await asJob(ctx, `Connections from ${what}`, control, (progress) =>
        work((doing, done, total) => {
          progress(done, total, doing);
          if (!gone && !control.signal.aborted) status.progress(`${doing}: ${Math.floor((100 * done) / Math.max(1, total))} %`, stop);
        }, control.signal),
      );
      if (gone) return;
      status.clear();
      model.show(network);
    } catch (e) {
      if (gone) return;
      if (control.signal.aborted) status.clear();
      else status.error(`No connections made: ${(e as Error).message}`, { label: "Try again", run: () => void run(what, work) });
    } finally {
      running = undefined;
      if (!gone) draw();
    }
  };

  const readStep = (layer: string) => {
    if (steps.has(layer)) return;
    steps.set(layer, "reading");
    void connecting.stepOf(layer).then((s) => steps.set(layer, s ?? "none"), () => steps.set(layer, "none")).then(() => !gone && draw());
  };

  const start = () => {
    if (from === "tracks") void run(tracks!, (p, s) => connecting.fromTracks({ regions: regions!, tracks: tracks!, radius, image }, p, s));
    else if (from === "series") {
      const told = steps.get(series!);
      const ask: SeriesAsk = { regions: regions!, image: series!, step: step ?? (typeof told === "number" ? told : 1), line, slower, partial, shrink };
      if (others !== undefined && columns.size > 0) {
        const used = others.columns.filter((c) => columns.has(c.title) && c.kind === "number");
        ask.others = { name: others.name, columns: used.map((c) => c.title), courses: used.map((c) => (c.kind === "number" ? Float64Array.from(c.values) : new Float64Array(0))) };
      }
      void run(series!, (p, s) => connecting.fromSeries(ask, p, s));
    } else {
      const layer = regions;
      file(".csv,.tsv,.txt", async (f) => {
        const read = readMatrix(await f.text());
        await run(f.name, (p, s) => connecting.fromFile(f.name, read, layer, p, s));
      });
    }
  };

  // ------------------------------------------------------------- what to make

  const choose = <T extends string>(names: string[], value: T | undefined, set: (v: T | undefined) => void, label: string, none?: string) =>
    select([...(none === undefined ? [] : [["", none] as [string, string]]), ...names.map((l): [string, string] => [l, l])], value ?? "", (v) => {
      set((v || undefined) as T | undefined);
      draw();
    }, label);

  const ask = region(() => {
    const labels = connecting.regionLayers();
    const lines = connecting.trackLayers();
    const times = connecting.seriesLayers();
    const missing = labels.length === 0 && from !== "file" ? "Open a map of regions first: a segmentation of the brain's areas. If yours opened as an image, choose “Show as labels” in its menu under Layers." : from === "tracks" && lines.length === 0 ? "Open streamlines first." : from === "series" && times.length === 0 ? "Open an image with a time axis first." : undefined;
    const told = series === undefined ? undefined : steps.get(series);
    if (from === "series" && series !== undefined) readStep(series);
    const go = button(from === "file" ? "Choose a file…" : "Make the matrix", start, undefined, "btn primary small");
    const seconds = step ?? (typeof told === "number" ? told : undefined);
    go.disabled = running !== undefined || missing !== undefined || (from === "series" && slower > 0 && seconds === undefined);
    return [
      field("From", select([["tracks", "Streamlines"], ["series", "Time courses"], ["file", "A matrix in a file"]], from!, (v) => {
        from = v as From;
        draw();
      }, "What the connections are from")),
      field("Regions", choose(labels, regions, (v) => (follows[0].chosen(), (regions = v)), "The layer of regions", from === "file" ? "None" : undefined), { info: "Regions are a segmentation layer's labels. Those the layer shows are taken: all, or the ones chosen in it." }),
      ...(from === "tracks"
        ? [
            field("Streamlines", choose(lines, tracks, (v) => (follows[1].chosen(), (tracks = v)), "The streamlines"), { info: "Those the layer shows, whole." }),
            field("An end is in a region within (mm)", numberInput(radius, (v) => {
              if (!(v >= 0)) return;
              radius = v;
              draw();
            }, { min: 0, step: 1, "aria-label": "An end is in a region within (mm)" }), { info: "Streamlines often stop just short of the grey matter: an end belongs to the nearest region this close to it. 0 takes only the voxel it is in. A streamline with an end in none is left out." }),
            field("Mean along them of", choose(connecting.images(), image, (v) => (image = v), "An image to average along the streamlines", "Nothing"), { info: "Makes one more matrix: this image's mean along the streamlines between two regions, such as FA." }),
          ]
        : from === "series"
          ? [
              field("Time courses", choose(times, series, (v) => {
                follows[2].chosen();
                series = v;
                step = undefined;
              }, "The image over time")),
              field("Measure", select([["r", "Correlation"], ["partial", "Partial correlation"]], partial ? "partial" : "r", (v) => {
                partial = v === "partial";
                draw();
              }, "How alike two time courses are"), { info: "Partial correlation is what is left between two regions once every other region is accounted for." }),
              checkbox("Shrink towards none", shrink, (on) => {
                shrink = on;
                draw();
              }, { info: "Steadies the result when there are few time points for the regions there are (Ledoit and Wolf's method). Switch it off for plain correlation." }),
              checkbox("Take a straight line off", line, (on) => {
                line = on;
                draw();
              }),
              field("Take off drifts slower than (s)", numberInput(slower, (v) => {
                if (!(v >= 0)) return;
                slower = v;
                draw();
              }, { min: 0, step: 8, "aria-label": "Take off drifts slower than (s)" }), { info: "Scanners drift slowly. 0 leaves drifts in." }),
              field("Between time points (s)", numberInput(seconds ?? NaN, (v) => {
                if (!(v > 0)) return;
                step = v;
                draw();
              }, { min: 0, step: 0.1, "aria-label": "Between time points (s)" }), { info: "The time from one volume to the next, as the image says. Many files say 1 when they do not know: check it." }),
              el("div", { class: "row" }, button(others === undefined ? "Take off other courses…" : "Another file…", () => file(TABLE_FILES, async (f) => {
                others = await readTable(f);
                columns = new Set(usualColumns(others.columns.filter((c) => c.kind === "number").map((c) => c.title)));
                draw();
              }), "A table with a row a time point: head movement, the signal of white matter"), others === undefined ? null : button("None", () => {
                others = undefined;
                draw();
              })),
              others === undefined ? null : el("div", { class: "cn-columns", role: "group", "aria-label": `Columns of ${others.name} to take off` }, ...others.columns.filter((c) => c.kind === "number").map((c) => checkbox(c.title, columns.has(c.title), (on) => {
                if (on) columns.add(c.title);
                else columns.delete(c.title);
              }))),
            ]
          : [el("p", { class: "hint" }, "Numbers in a square, with the regions' names or without. Rows are matched to the layer's regions by name, else by number.")]),
      missing === undefined ? null : emptyState(missing, { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") }),
      el("div", { class: "row" }, go),
    ];
  }, { class: "cn-ask" });

  // ------------------------------------------------------------- the matrix

  const save = (text: string, name: string, of: Network, what: string, settings: object = {}) => {
    const full = `${safeFileName(`${of.title} ${what}`, "connections")}.csv`;
    downloadBlob(new Blob([text], { type: "text/csv" }), full);
    void saveRecord(ctx, makeRecord(ctx, { tool: "Connections", settings: { ...of.made, saved: name, ...settings }, images: of.images }), full);
  };
  const keptText = () => (model.kept.least !== undefined ? `weight of at least ${model.kept.least}` : `strongest ${fmt(100 * (model.kept.share ?? 1))} % of all there could be`);

  const hint = el("div", { class: "cn-hint" });
  const view = new MatrixView({
    onHover: (row, column) => {
      const { network, matrix } = model;
      if (network === undefined || matrix === undefined || row === undefined) return void hint.replaceChildren(chosenText());
      const v = matrix.values[row * network.regions.length + column!];
      hint.replaceChildren(`${nameOf(network.regions[row])} – ${nameOf(network.regions[column!])}: ${fmt(v)}${matrix.unit ? ` ${matrix.unit}` : ""}`);
    },
    onChoose: (row, column) => model.choose(row === column ? [row] : [row, column]),
  });
  const chosenText = () => {
    const { network, matrix, chosen } = model;
    if (network === undefined || matrix === undefined || chosen.length === 0) return "Point at an entry; click to choose its two regions.";
    if (chosen.length === 1) return nameOf(network.regions[chosen[0]]);
    return `${chosen.map((i) => nameOf(network.regions[i])).join(" – ")}: ${fmt(matrix.values[chosen[0] * network.regions.length + chosen[1]])}`;
  };

  const top = region(() => {
    const { network, matrix } = model;
    if (network === undefined || matrix === undefined) return [];
    const by = model.kept.least !== undefined ? "least" : "share";
    return [
      el("div", { class: "row" },
        network.matrices.length > 1 ? select(network.matrices.map((m) => [m.id, m.label]), matrix.id, (v) => model.useMatrix(v), "What the matrix shows") : el("span", {}, matrix.label),
        checkbox("By group", grouped, (on) => {
          grouped = on;
          draw();
        }),
        matrix.signed ? null : checkbox("Logarithmic", log, (on) => {
          log = on;
          draw();
        }),
        button("Save CSV", () => save(matrixCsv(network.regions, matrix), "matrix", network, matrix.label, { matrix: matrix.label })),
      ),
      el("div", { class: "row" },
        el("span", { class: "faint" }, "Links:"),
        select([["share", "the strongest (%)"], ["least", "at least"]], by, (v) => {
          model.keep(v === "share" ? { share: 0.1 } : { least: 0 });
        }, "Which entries are links"),
        numberInput(by === "share" ? +(100 * model.kept.share!).toPrecision(4) : model.kept.least!, (v) => {
          if (by === "share" ? v > 0 && v <= 100 : v >= 0) model.keep(by === "share" ? { share: v / 100 } : { least: v });
        }, { min: 0, step: by === "share" ? 1 : 0.05, "aria-label": by === "share" ? "The strongest, in %" : "At least" }),
        button("Save links", () => save(linksCsv(network.regions, model.links!), "links", network, "links", { links: keptText(), matrix: matrix.label }), "The links kept, one a row"),
      ),
      colourBar(matrix, network.regions.length, log, fmt),
    ];
  });
  const notes = region(() => [...(model.network?.notes ?? []), ...(model.told === "" ? [] : [model.told]), ...(model.matrix?.signed ? ["Values below 0 are no links: the measures are of those above it."] : [])].map((t) => el("p", { class: "hint" }, t)));

  // ------------------------------------------------------------- the regions

  let rows: HTMLTableRowElement[] = [];
  const table = region(() => {
    const { network, measures } = model;
    rows = [];
    if (network === undefined || measures === undefined) return model.error === "" ? [] : [el("p", { class: "hint" }, model.error)];
    const w = measures.whole;
    const n = network.regions.length;
    const order = sort.by === "region" ? orderOf(n) : orderOf(n, measures.regions[sort.by], sort.rising);
    if (sort.by === "region" && sort.rising === false) order.reverse();
    const head = (by: typeof sort.by, title: string, info: string) => {
      const on = sort.by === by;
      return el("th", { class: by === "region" ? "cn-name" : undefined, "aria-sort": on ? (sort.rising ? "ascending" : "descending") : undefined, title: info }, el("button", { type: "button", class: "cn-sort", onclick: () => {
        sort = { by, rising: on ? !sort.rising : by === "region" || by === "group" };
        draw();
      } }, title, on ? (sort.rising ? " ↑" : " ↓") : ""));
    };
    rows = Array.from({ length: n });
    const body = order.map((i) => {
      const row = el("tr", { tabindex: "0", onclick: () => model.choose([i]), onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter") model.choose([i]);
      } }, el("td", { class: "cn-name", title: nameOf(network.regions[i]) }, nameOf(network.regions[i])), ...COLUMNS.map((c) => el("td", {}, fmt(measures.regions[c.id][i]))));
      return (rows[i] = row);
    });
    const whole: [string, string, string][] = [
      ["Links", fmt(w.links), "Entries kept"],
      ["Density", fmt(w.density), "The share of the links there could be"],
      ["Transitivity", fmt(w.transitivity), "How often two regions linked to a third are linked to each other, weighted"],
      ["Efficiency", fmt(w.efficiency), "The mean, over every two regions, of 1 / the shortest way between them (global efficiency); weights are taken against the largest"],
      ["Mean way", fmt(w.path), "The mean shortest way between two regions that are joined (characteristic path length); weights are taken against the largest"],
      ["Modularity", fmt(w.modularity), "How much more weight lies within the groups than chance would put there"],
      ["Groups", fmt(w.groups - w.alone), "Regions more linked to one another than to the rest"],
      ...(w.alone > 0 ? [["Unlinked", fmt(w.alone), "Regions with no link"] as [string, string, string]] : []),
    ];
    return [
      el("dl", { class: "cn-whole" }, ...whole.map(([k, v, t]) => el("div", { title: t }, el("dt", {}, k), el("dd", {}, v)))),
      el("div", { class: "cn-table" }, el("table", {}, el("thead", {}, el("tr", {}, head("region", "Region", "In the order of their numbers"), ...COLUMNS.map((c) => head(c.id, c.title, c.info)))), el("tbody", {}, ...body))),
    ];
  }, { class: "cn-regions" });

  const look = region(() => {
    const { network, measures, look: l } = model;
    if (network === undefined || measures === undefined) return [];
    const by = COLUMNS.filter((c) => c.id !== "group").map((c): [string, string] => [c.id, c.title]);
    return [
      checkbox("In the 3-D view", l.show, (show) => model.setLook({ show })),
      field("Size by", select([["same", "All alike"], ...by], l.size, (size) => model.setLook({ size: size as Look["size"] }), "What a ball's size is")),
      field("Colour by", select([["group", "Group"], ["layer", "The region layer"], ...by], l.colour, (colour) => model.setLook({ colour: colour as Look["colour"] }), "What a ball's colour is")),
      field("Larger", numberInput(l.scale, (scale) => scale > 0 && model.setLook({ scale }), { min: 0.1, step: 0.1, "aria-label": "Larger: times the size" })),
      button("Save CSV", () => save(measuresCsv(network.regions, measures), "measures", network, "measures", { links: keptText(), matrix: model.matrix?.label }), "Every region's measures"),
    ];
  }, { class: "row cn-look" });

  // ------------------------------------------------------------- all of it

  const result = el("div", { class: "cn-result" }, view.element, el("div", { class: "cn-middle" }, top, hint, notes), el("div", { class: "cn-right" }, look, table));
  const nothing = emptyState("Which regions are connected, and how strongly: from streamlines, from time courses, or from a matrix you have. Shown as a matrix, and as balls and sticks in the 3-D view.");
  const page = el("div", { class: "cn" }, ask, el("div", { class: "cn-side" }, status, nothing, result));

  let drawn = "";
  const draw = () => {
    const [labels, lines, times] = [connecting.regionLayers(), connecting.trackLayers(), connecting.seriesLayers()];
    from ??= lines.length > 0 || times.length === 0 ? "tracks" : "series";
    const known = (value: string | undefined, all: string[], first: boolean) => (value !== undefined && all.includes(value) ? value : first ? all[0] : undefined);
    regions = known(regions, labels, from !== "file" || regions === undefined);
    tracks = known(tracks, lines, true);
    series = known(series, times, true);
    image = known(image, connecting.images(), false);
    ask.update({ from, labels, lines, times, images: from === "tracks" ? connecting.images() : [], regions, tracks, series, image, radius, step, told: series === undefined ? undefined : steps.get(series), line, slower, partial, shrink, others: others?.name, columns: others?.columns.length, running: running !== undefined });
    const { network, matrix, measures, version } = model;
    nothing.hidden = network !== undefined;
    result.hidden = network === undefined;
    result.classList.toggle("cn-working", model.working);
    top.update({ title: network?.title, matrix: matrix?.id, kept: model.kept, grouped, log, version });
    notes.update({ title: network?.title, notes: network?.notes, told: model.told, signed: matrix?.signed });
    look.update({ title: network?.title, look: model.look, version, any: measures !== undefined });
    table.update({ title: network?.title, version, sort, error: model.error, any: measures !== undefined });
    const key = JSON.stringify([network?.title, matrix?.id, grouped && version, log, version]);
    if (key !== drawn) {
      drawn = key;
      view.show(matrix, orderOf(network?.regions.length ?? 0, grouped ? measures?.regions.group : undefined, true), log);
    }
    mark();
  };

  let marked: string | undefined;
  const mark = () => {
    const { chosen } = model;
    rows.forEach((row, i) => row.classList.toggle("cn-chosen", chosen.includes(i)));
    view.mark(chosen);
    hint.replaceChildren(chosenText());
    if (String(chosen) !== marked) {
      marked = String(chosen);
      rows[chosen[0]]?.scrollIntoView({ block: "nearest" });
    }
  };

  // Each choice follows the layer selected in Layers that it can be.
  const follows = [
    new FollowSelection(ctx, (l) => connecting.regionLayers().includes(l), () => ((regions = follows[0].layer()), draw())),
    new FollowSelection(ctx, (l) => connecting.trackLayers().includes(l), () => ((tracks = follows[1].layer()), draw())),
    new FollowSelection(ctx, (l) => connecting.seriesLayers().includes(l), () => {
      if (series !== follows[2].layer()) step = undefined;
      series = follows[2].layer();
      draw();
    }),
  ];
  const again = () => status.clear();
  window.addEventListener(READ_AGAIN, again);
  const offs = [ctx.viewer.onLayersChanged(() => draw()), model.onChanged(() => draw())];
  host.classList.add("cn-host");
  host.replaceChildren(page);
  draw();
  return () => {
    gone = true;
    running?.abort();
    for (const off of offs) off();
    for (const f of follows) f.dispose();
    window.removeEventListener(READ_AGAIN, again);
    view.dispose();
    host.classList.remove("cn-host");
  };
}
