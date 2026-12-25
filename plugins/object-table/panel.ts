/** The object table's panel in the Activity dock: the rows, and beside them what colours the objects and a plot. */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, downloadBlob, el, emptyState, field, icon, iconButton, region, safeFileName, select, statusLine, toggle } from "@ngplatform/sdk/dom";
import { COLOUR_BY_COLORMAPS } from "@ngplatform/sdk/colour_by";
import { incomplete } from "@ngplatform/sdk/pieces";
import { cellText, find, type ObjectTable, parseQuery, summary, type TableColumn, unknownColumn } from "@ngplatform/sdk/table";
import { readTable, TABLE_FILES } from "@ngplatform/sdk/table_files";
import { asJob } from "@ngplatform/sdk/work";
import { GIVEN, learnable, MOST_CLASSES } from "./classes.js";
import { classColour, mapSteps, nameColours, NONE, spanOf } from "./colours.js";
import { type Ask, levelFor, type Measuring, MOST_VOXELS } from "./measuring.js";
import { THICKNESS } from "./measure.js";
import type { Look, Objects } from "./model.js";
import { boxes, type Colour, names, numbersOf, scatter, short, spread, textsOf } from "./plots.js";
import { PLACE_UNITS } from "./sources.js";

const ROW = 22;
/** Taller than this and browsers stop placing things rightly: the scroll bar then stands for more than a row a step. */
const TALLEST = 8e6;
/** Columns drawn; a query, a plot and the colours take any. */
const MOST_COLUMNS = 40;
const NUMBER_FORMAT = new Intl.NumberFormat("en-GB");
const count = (n: number) => NUMBER_FORMAT.format(n);

const widthOf = (c: TableColumn) => (c.kind === "number" ? 104 : c.kind === "id" ? 168 : 168);

/** Which rows are in sight: the first, how many, and the empty space above and below them. */
export function inSight(rows: number, scrollTop: number, height: number): { first: number; shown: number; above: number; below: number } {
  const shown = Math.min(rows, Math.ceil(height / ROW) + 2);
  const whole = Math.min(TALLEST, rows * ROW);
  const far = Math.max(1, whole - height);
  const first = Math.min(rows - shown, Math.max(0, whole === rows * ROW ? Math.floor(scrollTop / ROW) : Math.round((Math.min(1, scrollTop / far)) * (rows - shown))));
  const above = whole === rows * ROW ? first * ROW : Math.min(scrollTop, whole - shown * ROW);
  return { first, shown, above, below: Math.max(0, whole - above - shown * ROW) };
}
/** Where to scroll for a row to be in sight; as it is when it is already. */
export function scrollFor(rows: number, at: number, scrollTop: number, height: number): number {
  const whole = Math.min(TALLEST, rows * ROW);
  if (whole < rows * ROW) return (at / Math.max(1, rows - 1)) * Math.max(0, whole - height);
  const body = height - 24;
  return at * ROW < scrollTop ? at * ROW : (at + 1) * ROW > scrollTop + body ? (at + 1) * ROW - body : scrollTop;
}

export function renderPanel(ctx: PlatformContext, model: Objects, host: HTMLElement, measuring?: Pick<Measuring, "layers" | "images" | "levels" | "measure">): Disposer {
  host.classList.add("ob");
  const status = statusLine();
  /** Why the views did not go to a row. */
  const note = el("p", { class: "hint", role: "status", hidden: true });
  let gone = false;

  // ------------------------------------------------------------- opening
  const chooser = el("input", { type: "file", accept: TABLE_FILES, hidden: true, "aria-label": "A table from this computer" }) as HTMLInputElement;
  const open = async (file: File) => {
    status.progress(`Reading ${file.name}…`);
    // Said before the reading, which holds the page for a moment.
    await new Promise((done) => setTimeout(done, 0));
    try {
      const table = await readTable(file);
      if (table.rows === 0) throw new Error("it has no rows");
      if (gone) return;
      status.clear();
      model.add(table);
    } catch (e) {
      status.error(`Could not read ${file.name}: ${(e as Error).message}`);
    }
  };
  chooser.addEventListener("change", () => {
    const file = chooser.files?.[0];
    chooser.value = "";
    if (file) void open(file);
  });

  // ----------------------------------------------------------- measuring
  /** What is asked for in the form, while it is open. */
  let asking: Ask | undefined;
  let running: AbortController | undefined;
  /** The levels of the layers seen, as the form lists them; a text when they could not be read. */
  const levels = new Map<string, { size: readonly number[]; voxelSize: number }[] | string>();
  const readLevels = (layer: string) => {
    if (measuring === undefined || levels.has(layer)) return;
    levels.set(layer, []);
    void measuring.levels(layer).then(
      (l) => levels.set(layer, l),
      (e: Error) => levels.set(layer, e.message),
    ).then(() => !gone && drawForm());
  };
  const measure = async (what: Ask) => {
    if (measuring === undefined || running !== undefined) return;
    const control = (running = new AbortController());
    drawForm();
    const title = `Measuring the objects of ${what.layer}`;
    const stop = () => control.abort();
    status.progress(`${title}…`, stop);
    try {
      const r = await asJob(ctx, title, control, (tell) =>
        measuring.measure(what, (done, total) => {
          tell(done, total);
          status.progress(`${title}: ${Math.floor((100 * done) / total)} %`, stop);
        }, control.signal),
      );
      if (gone) return;
      if (r.table.rows === 0) throw new Error("it has no objects at this level");
      status.clear();
      const missing = incomplete(r.unread);
      if (missing) status.error(`${missing}`);
      asking = undefined;
      model.add(r.table, { layer: what.layer, measured: { ...(what.image !== undefined ? { image: what.image } : {}), level: r.level, ...(r.imageLevel !== undefined ? { imageLevel: r.imageLevel } : {}), thickness: what.thickness } });
    } catch (e) {
      if (control.signal.aborted) status.clear();
      else status.error(`Could not measure ${what.layer}: ${(e as Error).message}`, { label: "Retry", run: () => void measure(what) });
    } finally {
      running = undefined;
      if (!gone) drawForm();
    }
  };
  const form = region((key: string) => {
    if (key === "" || asking === undefined || measuring === undefined) return null;
    const { layer, image, level, thickness } = asking;
    const change = (c: Partial<Ask>) => {
      asking = { ...asking!, ...c };
      drawForm();
    };
    readLevels(layer);
    const known = levels.get(layer);
    const list = Array.isArray(known) ? known : [];
    const voxels = (l: { size: readonly number[] }) => l.size[0] * l.size[1] * l.size[2];
    const auto = levelFor(list);
    const can = list.map((l, i) => [String(i), `${i}: ${l.size.map(count).join(" × ")} voxels`] as [string, string]).filter((_o, i) => voxels(list[i]) <= MOST_VOXELS);
    const why = typeof known === "string" ? known : list.length > 0 && auto === undefined ? `Every level of ${layer} is too large to measure here. The block runner measures it whole: see About.` : auto !== undefined && auto > 0 ? `The finest level, ${count(voxels(list[0]))} voxels, is too large to measure here. The block runner measures it whole: see About.` : "";
    return el(
      "div",
      { class: "ob-measure" },
      field("Objects of", select(measuring.layers().map((l) => [l, l]), layer, (v) => change({ layer: v, level: undefined }), "The layer whose objects are measured")),
      field("Brightness of", select([["", "no image"], ...measuring.images().map((l) => [l, l] as [string, string])], image ?? "", (v) => change({ image: v === "" ? undefined : v }), "The image whose values are taken")),
      can.length > 0 ? field("Level", select(can, String(level ?? auto), (v) => change({ level: Number(v) }), "The level read"), { info: "0 is the finest. A coarser one is quicker, and loses small objects." }) : null,
      field("Thickness up to", select([["0", "not measured"], ["8", "16 voxels"], ["16", "32 voxels"], ["32", "64 voxels"]], String(thickness), (v) => change({ thickness: Number(v) }), "The thickest object whose thickness is measured"), { info: "The largest ball that fits in the object. Following it deeper takes longer; thicker objects have none in the table." }),
      why ? el("p", { class: "hint" }, why) : null,
      el("div", { class: "row" }, running !== undefined ? null : button("Measure", () => void measure(asking!), undefined, "btn primary small"), running === undefined ? button("Close", () => { asking = undefined; drawForm(); }) : null),
    );
  });
  const drawForm = () => form.update(asking === undefined ? "" : JSON.stringify([asking, running !== undefined, measuring?.layers(), measuring?.images(), levels.get(asking.layer)]));
  const openForm = () => {
    if (measuring === undefined || running !== undefined) return;
    const [layers, images] = [measuring.layers(), measuring.images()];
    const now = model.layer() ?? model.segmentations()[0];
    const layer = now !== undefined && layers.includes(now) ? now : layers[0];
    if (layer === undefined) return status.error("No segmentation here has voxels to measure. An image of labels becomes one by its ⋯ menu under Layers: Show as labels.");
    asking = asking === undefined ? { layer, image: images[0], thickness: THICKNESS } : undefined;
    drawForm();
  };

  // ----------------------------------------------------------- by example
  /** Which class a click gives, while the form is open. */
  let teaching: number | undefined;
  let picking: Disposer | undefined;
  const setTeaching = (k: number | undefined) => {
    teaching = k;
    if ((k === undefined) !== (picking === undefined)) {
      picking?.();
      picking =
        k === undefined
          ? undefined
          : ctx.views.pick(async (at) => {
              const row = await model.clicked(at);
              if (row === undefined || teaching === undefined || gone) return;
              model.current = row;
              model.give(row, teaching);
            });
    }
    sync();
  };
  const openClasses = () => {
    if (teaching !== undefined) return setTeaching(undefined);
    if (model.plain() === undefined) return status.error("Measure the objects, or open a table of them, first.");
    asking = undefined;
    drawForm();
    if (model.look.classes === undefined) model.set({ classes: { names: ["Class 1", "Class 2"], examples: {} } });
    setTeaching(0);
  };
  const byExample = region((key: string) => {
    const { classes } = model.look;
    const table = model.plain();
    if (key === "" || classes === undefined || table === undefined || teaching === undefined) return null;
    const { names, examples, without = [] } = classes;
    const of = names.map((_n, k) => Object.values(examples).filter((c) => c === k).length);
    const learnt = model.learnt?.examples ? model.learnt : undefined;
    const rename = (k: number, name: string) => name.trim() !== "" && model.set({ classes: { ...classes, names: names.map((n, i) => (i === k ? name.trim() : n)) } });
    const columns = learnable(table);
    const left = columns.filter((c) => !without.includes(c.key));
    const share = (a: number, b: number) => `${a} of ${b}`;
    return el(
      "div",
      { class: "ob-classes" },
      el("p", { class: "hint" }, "Choose a class, then click a few objects of it: in the views, or under Example in the rows. A click on the same object again takes it back. In the rows, the keys 1 to 9 give the marked object a class."),
      el(
        "div",
        { class: "row", role: "radiogroup", "aria-label": "The class a click gives" },
        ...names.map((name, k) => {
          const radio = el("input", { type: "radio", name: "ob-class", "aria-label": `Clicks give ${name}`, onchange: () => setTeaching(k) }) as HTMLInputElement;
          radio.checked = k === teaching;
          const box = el("input", { class: "text-input", type: "text", value: name, "aria-label": `Name of class ${k + 1}`, onchange: () => rename(k, box.value) }) as HTMLInputElement;
          box.value = name;
          return el("span", { class: "ob-class" }, radio, el("span", { class: "ob-swatch", style: `background: rgb(${classColour(k).join(",")})` }), box, el("span", { class: "ob-count faint" }, String(of[k])), iconButton("close", `Remove ${name} and its examples`, () => {
            model.dropClass(k);
            setTeaching(model.look.classes === undefined ? undefined : Math.min(teaching ?? 0, model.look.classes.names.length - 1));
          }));
        }),
        names.length < MOST_CLASSES
          ? button("Add a class", () => {
              model.set({ classes: { ...classes, names: [...names, `Class ${names.length + 1}`] } });
              setTeaching(names.length);
            })
          : null,
      ),
      el(
        "p",
        { class: "hint", role: "status" },
        learnt === undefined
          ? left.length === 0
            ? "Nothing to learn from: tick a column below. A table of names only has to be measured first."
            : "Two classes with an example each are needed to learn from."
          : learnt.held.judged === 0
            ? `Learnt from ${learnt.examples} examples.`
            : `Learnt from ${learnt.examples} examples. Each judged by the trees that had not seen it: ${share(learnt.held.right, learnt.held.judged)} right (${learnt.held.classes.map((c, k) => (c.judged === 0 ? "" : `${names[k]} ${share(c.right, c.judged)}`)).filter((t) => t !== "").join(", ")}).`,
      ),
      el(
        "details",
        { open: shownColumns, ontoggle: (e: Event) => void (shownColumns = (e.currentTarget as HTMLDetailsElement).open) },
        el("summary", {}, `Learns from ${left.length} of ${columns.length} columns`),
        el("div", { class: "ob-learnt" }, ...columns.map((c) => toggle(c.title, !without.includes(c.key), (on) => model.set({ classes: { ...model.look.classes!, without: on ? without.filter((k) => k !== c.key) : [...without, c.key] } })))),
      ),
      el(
        "div",
        { class: "row" },
        learnt === undefined ? null : button("Least sure first", () => model.set({ sort: { key: "class:sure", descending: false } }), "Sorts the rows so that those worth an example come first"),
        button("Close", () => setTeaching(undefined), "The classes stay in the table"),
        button("Remove the classes", () => {
          model.set(model.unclassed());
          setTeaching(undefined);
        }),
      ),
    );
  });
  let shownColumns = false;

  // ------------------------------------------------------------- toolbar
  const search = el("input", { class: "text-input ob-search", type: "search", placeholder: "Find: text, or size>200, type=basket, -word", "aria-label": "Find objects", value: model.look.query ?? "" }) as HTMLInputElement;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  /** Asks for what is typed: a moment after the last key, or at once when the box is left. */
  const ask = () => {
    clearTimeout(waiting);
    waiting = undefined;
    if (search.value !== (model.look.query ?? "")) model.set({ query: search.value });
  };
  search.addEventListener("input", () => {
    clearTimeout(waiting);
    waiting = setTimeout(ask, 150);
  });
  search.addEventListener("change", ask);
  const source = region((key: string) => {
    const { layers, files, now } = JSON.parse(key) as { layers: string[]; files: string[]; now: string };
    const options: [string, string][] = [...layers.map((l) => [`layer:${l}`, l] as [string, string]), ...files.map((f) => [`file:${f}`, `${f} (file)`] as [string, string])];
    if (!options.some(([v]) => v === now)) options.unshift([now, now === "" ? "No table" : `${now.slice(5)} (not open)`]);
    return select(options, now, (v) => model.choose(v.startsWith("file:") ? { file: v.slice(5), layer: model.look.layer } : { layer: v.slice(6) }), "Table");
  });
  const only = toggle("Show only these", model.look.only === true, (on) => model.set({ only: on }), { info: "Hides every other object of the layer in the views, while this is on." });
  const total = el("span", { class: "faint ob-count" });
  const saveButton = button("Save CSV", () => {
    const blob = model.csv();
    if (blob === undefined) return;
    const name = `${safeFileName(model.table()!.name, "objects")}.csv`;
    downloadBlob(blob, name);
    model.record(name);
  }, "The rows found, in the order shown, every column in full");

  // ---------------------------------------------------------------- rows
  const rowsHost = el("div", { class: "ob-rows", tabindex: "0", role: "region", "aria-label": "Objects" });
  const [aboveCell, belowCell] = [el("td", {}), el("td", {})];
  const above = el("tr", { class: "ob-space" }, aboveCell);
  const below = el("tr", { class: "ob-space" }, belowCell);
  const body = el("tbody", {});
  const head = el("tr", {});
  const columnWidths = el("colgroup", {});
  const grid = el("table", {}, columnWidths, el("thead", {}, head), body);
  let drawn = "";
  const columnsOf = (table: ObjectTable) => table.columns.slice(0, MOST_COLUMNS);

  const go = (row: number) => {
    const why = model.go(row);
    note.textContent = why ?? "";
    note.hidden = why === undefined;
  };
  const drawHead = (table: ObjectTable) => {
    const { sort } = model.look;
    const columns = columnsOf(table);
    columnWidths.replaceChildren(...columns.map((c) => el("col", { style: `width: ${widthOf(c)}px` })));
    grid.style.width = `${columns.reduce((n, c) => n + widthOf(c), 0)}px`;
    head.replaceChildren(
      ...columns.map((c) => {
        const on = sort?.key === c.key;
        const next = on ? (sort.descending ? undefined : { key: c.key, descending: true }) : { key: c.key, descending: false };
        const press = () => model.set({ sort: next });
        return el(
          "th",
          {
            class: c.kind === "text" ? "" : "num",
            title: `${c.title}${c.description ? `: ${c.description}` : ""}. Click to sort.`,
            tabindex: "0",
            "aria-sort": on ? (sort.descending ? "descending" : "ascending") : undefined,
            onclick: press,
            onkeydown: (e: KeyboardEvent) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              press();
            },
          },
          c.title,
          on ? icon(sort.descending ? "arrow-down" : "arrow-up") : "",
        );
      }),
    );
  };
  const drawRows = (force = false) => {
    const table = model.table();
    if (table === undefined) return;
    const { rows } = model.rows();
    const s = inSight(rows.length, rowsHost.scrollTop || 0, rowsHost.clientHeight || 400);
    const key = `${s.first} ${s.shown} ${s.above}`;
    if (key === drawn && !force) return;
    drawn = key;
    const columns = columnsOf(table);
    aboveCell.style.height = `${s.above}px`;
    belowCell.style.height = `${s.below}px`;
    const lines: HTMLElement[] = [];
    for (let i = s.first; i < s.first + s.shown; ++i) {
      const r = rows[i];
      lines.push(
        el(
          "tr",
          { "data-row": String(r), class: r === model.current ? "ob-current" : "", "aria-current": r === model.current ? "true" : undefined, onclick: () => go(r) },
          ...columns.map((c) => {
            const t = cellText(c, r, 5);
            if (c.key === GIVEN && teaching !== undefined) {
              const give = (e: Event) => {
                e.stopPropagation();
                model.current = r;
                model.give(r, teaching!);
              };
              return el("td", { class: "ob-give" }, el("button", { type: "button", onclick: give, title: `Make it ${model.look.classes?.names[teaching]}, or take that back` }, t || "+"));
            }
            return el("td", { class: c.kind === "text" ? "" : "num", ...(c.kind === "text" && t.length > 20 ? { title: t } : {}) }, t);
          }),
        ),
      );
    }
    body.replaceChildren(...(s.above > 0 ? [above] : []), ...lines, ...(s.below > 0 ? [below] : []));
  };
  rowsHost.addEventListener("scroll", () => drawRows(), { passive: true });
  rowsHost.addEventListener("keydown", (e) => {
    const k = Number(e.key) - 1;
    if (teaching !== undefined && k >= 0 && k < (model.look.classes?.names.length ?? 0) && model.current !== undefined && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      return model.give(model.current, k);
    }
    if (e.target !== rowsHost) return;
    const by = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
    if (by === undefined) return;
    e.preventDefault();
    const { rows } = model.rows();
    if (rows.length === 0) return;
    const now = model.current === undefined ? -1 : rows.indexOf(model.current);
    const next = Math.min(rows.length - 1, Math.max(0, now < 0 ? 0 : now + by));
    rowsHost.scrollTop = scrollFor(rows.length, next, rowsHost.scrollTop || 0, rowsHost.clientHeight || 400);
    go(rows[next]);
  });
  const noColumn = () => {
    const table = model.table();
    const name = table && unknownColumn(table, parseQuery(model.look.query ?? ""));
    return name === undefined ? "" : ` There is no column called ${name}: use a title above the table, without its unit.`;
  };
  const rowsRegion = region((state: string) => {
    if (state === "rows") return [grid];
    if (state === "none") return emptyState(`No object matches.${noColumn()}`, { label: "Clear", run: () => model.set({ query: undefined, ranges: undefined, picks: undefined }) });
    if (state.startsWith("measured:")) {
      const { layer, measured } = JSON.parse(state.slice(9)) as { layer: string; measured: NonNullable<Look["measured"]> };
      return emptyState(`This view was made with measurements of the objects of ${layer}. They are not in the link: measure them again to see the rows.`, { label: "Measure", run: () => void measureAgain(layer, measured) });
    }
    if (state.startsWith("closed:")) return emptyState(`This view was made with the table ${state.slice(7)}, a file on somebody's computer. Open it to see its rows.`, { label: "Open a table…", run: () => chooser.click() });
    return emptyState("No layer here comes with a table of its objects. Measure them, or open one (CSV or Parquet) with a row for each object, and a column that holds its number in the layer.", { label: "Open a table…", run: () => chooser.click() });
  });
  rowsHost.append(rowsRegion);

  /** As the link says; what it found, sorted, plotted and coloured is kept. */
  const measureAgain = async (layer: string, m: NonNullable<Look["measured"]>) => {
    const { look } = model;
    await measure({ layer, image: m.image, level: m.level, thickness: m.thickness });
    if (model.look.file === look.file && model.table() !== undefined) model.set(look);
  };

  // ---------------------------------------------------------------- side
  const colourOf = (table: ObjectTable): { row(r: number): Colour; name?(key: string): ((n: string) => Colour) | undefined; number?(key: string): ((v: number) => Colour) | undefined } | undefined => {
    const { colour } = model.look;
    const c = table.column(colour?.key);
    if (colour === undefined || c === undefined || c.kind === "id" || model.layer() === undefined) return undefined;
    if (c.kind === "text") {
      const all = nameColours(c);
      const of = new Map(c.names.map((n, i) => [n, all[i]]));
      return { row: (r) => (c.codes[r] < 0 ? NONE : all[c.codes[r]]), name: (key) => (key === c.key ? (n) => of.get(n) ?? NONE : undefined) };
    }
    const steps = mapSteps(colour.map);
    const [lo, hi] = colour.span ?? spanOf(c);
    const of = (v: number): Colour => (v !== v ? NONE : steps[Math.min(steps.length - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * steps.length)))]);
    return { row: (r) => of(c.values[r]), number: (key) => (key === c.key ? of : undefined) };
  };
  const titled = (cs: TableColumn[]): [string, string][] => cs.map((c) => [c.key, c.title]);

  const setup = region((_key: string) => {
    const table = model.table();
    if (table === undefined) return null;
    const { look } = model;
    const layer = model.layer();
    const parts: (HTMLElement | null)[] = [];
    if (look.file !== undefined && table.ids !== undefined) {
      const layers = model.segmentations();
      parts.push(field("Objects of", select([...(layer === undefined ? [["", "no layer"] as [string, string]] : []), ...layers.map((l) => [l, l] as [string, string])], layer ?? "", (v) => model.set({ layer: v }), "The layer the rows are objects of"), { info: "The layer whose objects these rows are, matched by their numbers. Its own columns are added to the table." }));
    }
    if (table.place !== undefined) parts.push(field("Positions in", select(PLACE_UNITS.filter(([v]) => v !== "voxel" || layer !== undefined), model.unit(), (v) => model.set({ unit: v }), "What the positions count"), { info: "What the table's x, y and z count. Wrongly said, the views go to the wrong place." }));
    const can = table.columns.filter((c) => model.canColour(c));
    if (can.length > 0) {
      const c = table.column(look.colour?.key);
      parts.push(field("Colour by", select([["", "the layer's own colours"], ...titled(can)], c?.key ?? "", (key) => model.set({ colour: key === "" ? undefined : { key, map: look.colour?.map ?? "viridis" } }), "Colour by")));
      if (c?.kind === "number") {
        const { map, span } = look.colour!;
        const [lo, hi] = span ?? spanOf(c);
        parts.push(
          field("Colour map", select(COLOUR_BY_COLORMAPS.map((m) => [m.id, m.label]), map, (id) => model.set({ colour: { ...look.colour!, map: id } }), "Colour map")),
          el("div", {}, el("div", { class: "ob-map", role: "img", "aria-label": `${map}, from ${short(lo)} to ${short(hi)}`, style: `background-image: linear-gradient(to right, ${mapSteps(map, 24).map((s) => `rgb(${s.join(",")})`).join(", ")})` }), el("div", { class: "ob-ends" }, el("span", {}, short(lo)), el("span", {}, short(hi)))),
        );
      }
    }
    return parts;
  });

  const kept = region((key: string) => {
    const table = model.table();
    const { ranges = {}, picks = {} } = JSON.parse(key) as Look;
    const title = (k: string) => table?.column(k)?.title ?? k;
    const drop = (from: "ranges" | "picks", k: string) => {
      const { [k]: _gone, ...rest } = (model.look[from] ?? {}) as Record<string, never>;
      model.set({ [from]: rest });
    };
    return el(
      "div",
      { class: "ob-kepts" },
      ...Object.entries(ranges).map(([k, [a, b]]) => button(`${title(k)} ${short(a, 3)} to ${short(b, 3)} ×`, () => drop("ranges", k), "Let go of this range")),
      ...Object.entries(picks).map(([k, n]) => button(`${title(k)}: ${n.map((x) => x || "(none)").join(", ")} ×`, () => drop("picks", k), "Let go of these names")),
    );
  });

  const plot = region((_key: string) => {
    const table = model.table();
    if (table === undefined) return null;
    const [numbers, texts] = [numbersOf(table), textsOf(table)];
    if (numbers.length + texts.length === 0) return null;
    const { look } = model;
    const now = look.plot ?? { kind: "values" as const };
    const kinds: [string, string][] = [["values", "One column"], ...(numbers.length > 1 ? [["scatter", "Two columns"] as [string, string]] : []), ...(numbers.length > 0 && texts.length > 0 ? [["boxes", "A column for each name"] as [string, string]] : [])];
    const kind = kinds.some(([k]) => k === now.kind) ? now.kind : "values";
    const change = (p: Partial<NonNullable<Look["plot"]>>) => model.set({ plot: { ...now, kind, ...p } });
    const { found } = model.rows();
    const colours = colourOf(table);
    const choice = select(kinds, kind, (k) => model.set({ plot: { kind: k as "values" } }), "Plot");
    const parts: (HTMLElement | null)[] = [];
    const keep = (r: Record<string, [number, number]>) => model.set({ ranges: { ...look.ranges, ...r } });
    // The rows but for what this plot itself leaves out.
    const others = (key: string) => find(table, model.wanted(key));
    if (kind === "scatter") {
      const x = numbers.find((c) => c.key === now.x) ?? numbers[0];
      const y = numbers.find((c) => c.key === now.y) ?? numbers.find((c) => c !== x)!;
      parts.push(
        el("div", { class: "ob-pair" }, choice, select(titled(numbers), x.key, (v) => change({ x: v, y: y.key }), "Across"), select(titled(numbers), y.key, (v) => change({ x: x.key, y: v }), "Up")),
        scatter(x, y, find(table, { terms: [] }), found, (a, b) => keep({ [x.key]: a, [y.key]: b }), colours && ((r) => colours.row(r))),
      );
    } else if (kind === "boxes") {
      const x = numbers.find((c) => c.key === now.x) ?? numbers[0];
      const by = texts.find((c) => c.key === now.y) ?? texts.find((c) => c.names.length < table.rows / 2) ?? texts[0];
      parts.push(el("div", { class: "ob-pair" }, choice, select(titled(numbers), x.key, (v) => change({ x: v, y: by.key }), "Column"), select(titled(texts), by.key, (v) => change({ x: x.key, y: v }), "For each")), boxes(x, by, found, colours?.name?.(by.key)));
    } else {
      const all = table.columns.filter((c) => c.kind !== "id");
      const c = all.find((k) => k.key === now.x) ?? numbers.find((n) => n.key !== table.place?.x && n.key !== table.place?.y && n.key !== table.place?.z) ?? all[0];
      parts.push(el("div", { class: "ob-pair" }, choice, select(titled(all), c.key, (v) => change({ x: v }), "Column")));
      if (c.kind === "number") parts.push(spread(c, others(c.key), found, look.ranges?.[c.key], (r) => keep({ [c.key]: r }), colours?.number?.(c.key)), summaryLine(table, c, found));
      else if (c.kind === "text") {
        const picked = look.picks?.[c.key] ?? [];
        parts.push(names(c, others(c.key), found, picked, (n) => model.set({ picks: { ...look.picks, ...(picked.includes(n) && picked.length === 1 ? { [c.key]: undefined as never } : { [c.key]: picked.includes(n) ? picked.filter((p) => p !== n) : [...picked, n] }) } }), colours?.name?.(c.key)));
      }
    }
    return parts;
  });

  const side = el("div", { class: "ob-side" }, el("div", {}, setup, kept), plot);
  const under = el("span", { class: "faint ob-count", role: "status" });
  host.append(el("div", { class: "row ob-bar" }, source, search, total, only, el("span", { class: "spacer" }), under, ...(measuring === undefined ? [] : [button("Measure…", openForm, "Size, shape and brightness of every object")]), button("Class by example…", openClasses, "Click a few objects of each class; the rest are classed like them"), button("Open a table…", () => chooser.click(), "A CSV or Parquet file with a row for each object"), saveButton, chooser), status, note, form, byExample, el("div", { class: "ob-body" }, rowsHost, side));

  // ------------------------------------------------------------- drawing
  let lastTable: ObjectTable | undefined;
  let lastPlain: ObjectTable | undefined;
  let lastRows: Uint32Array | undefined;
  let lastCurrent: string | undefined;
  let lastHead = "";
  const sync = () => {
    if (gone || host.offsetParent === null) return;
    const table = model.table();
    const { look } = model;
    source.update(JSON.stringify({ layers: model.layers(), files: model.fileNames(), now: look.file !== undefined ? `file:${look.file}` : model.layer() !== undefined && table !== undefined ? `layer:${model.layer()}` : "" }));
    if (waiting === undefined && document.activeElement !== search && search.value !== (look.query ?? "")) search.value = look.query ?? "";
    const { rows } = model.rows();
    rowsRegion.update(table === undefined ? (look.file !== undefined ? (measuring !== undefined && look.measured !== undefined && look.layer !== undefined ? `measured:${JSON.stringify({ layer: look.layer, measured: look.measured })}` : `closed:${look.file}`) : "empty") : rows.length === 0 ? "none" : "rows");
    total.textContent = table === undefined ? "" : rows.length === table.rows ? `${count(table.rows)} object${table.rows === 1 ? "" : "s"}` : `${count(rows.length)} of ${count(table.rows)}`;
    only.set(look.only === true);
    only.input.disabled = table?.ids === undefined || model.layer() === undefined;
    saveButton.disabled = rows.length === 0;
    if (table !== undefined) {
      const headKey = JSON.stringify(look.sort ?? null);
      if (table !== lastTable || headKey !== lastHead) drawHead(table);
      // Classes learnt anew are the same rows: they stay where they are.
      if (model.plain() !== lastPlain) rowsHost.scrollTop = 0;
      const rowsKey = `${teaching ?? ""} ${model.current ?? ""}`;
      drawRows(table !== lastTable || rows !== lastRows || rowsKey !== lastCurrent);
      [lastTable, lastPlain, lastRows, lastCurrent, lastHead] = [table, model.plain(), rows, rowsKey, headKey];
    } else lastTable = undefined;
    const of = table === undefined ? "" : `${table.name} ${table.rows} ${table.columns.map((c) => c.key).join("\t")}`;
    setup.update(JSON.stringify([of, look.file, model.layer(), model.segmentations(), look.unit, look.colour, look.classes?.names]));
    kept.update(JSON.stringify({ ranges: look.ranges, picks: look.picks }));
    // The classes may have gone by an undo, or with another table.
    if (teaching !== undefined && (look.classes === undefined || table === undefined)) {
      picking?.();
      teaching = picking = undefined;
    }
    byExample.update(teaching === undefined ? "" : JSON.stringify([of, teaching, look.classes, model.learnt?.key]));
    plot.update(JSON.stringify([of, look.plot, look.query, look.ranges, look.picks, look.colour, model.layer(), look.classes, model.learnt?.key]));
  };
  sync();
  const offs = [
    model.onChange(sync),
    ctx.viewer.onCursorChanged(() => {
      if (host.offsetParent === null) return;
      const row = model.underMouse();
      const table = model.table();
      const said = row === undefined || table === undefined ? "" : table.columns.filter((c) => c.kind !== "number").slice(0, 3).map((c) => cellText(c, row)).filter((t) => t !== "").join(" · ");
      if (under.textContent !== said) under.textContent = said;
    }),
  ];
  const visible = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && sync());
  visible?.observe(host);
  const sized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => drawRows());
  sized?.observe(rowsHost);
  return () => {
    gone = true;
    picking?.();
    running?.abort();
    clearTimeout(waiting);
    offs.forEach((off) => off());
    visible?.disconnect();
    sized?.disconnect();
  };
}

function summaryLine(table: ObjectTable, c: Extract<TableColumn, { kind: "number" }>, found: Uint32Array): HTMLElement {
  const s = summary(c, found);
  const without = found.length - s.count;
  return el("p", { class: "hint" }, `Mean ${short(s.mean)}, SD ${short(s.sd)}, median ${short(s.median)}, middle half ${short(s.q1)} to ${short(s.q3)}${without > 0 ? `; ${count(without)} without a value` : ""}${found.length < table.rows ? `. Of the ${count(found.length)} found` : ""}.`);
}
