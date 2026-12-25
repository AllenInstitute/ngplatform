/** The Networks panel: opening, the layout, how points and links look, finding, charts and saving. */
import type { PlatformContext } from "@ngplatform/sdk";
import { COLOUR_BY_COLORMAPS } from "@ngplatform/sdk/colour_by";
import { button, card, checkbox, type Child, el, emptyState, field, iconButton, region, select, slider, type Slider, statusLine } from "@ngplatform/sdk/dom";
import { counts, type ObjectTable, type TableColumn, unknownColumn, parseQuery } from "@ngplatform/sdk/table";
import { mapSteps, spanOf } from "../object-table/colours.js";
import { names, short, spread } from "../object-table/plots.js";
import { SHAPES, type Style } from "./drawing.js";
import { NETWORK_FILES } from "./files.js";
import { type ColourBy, type Look, LOOK, namesColours, type SizeBy } from "./look.js";
import type { Networks } from "./model.js";
import { guessId, guessLinks } from "./network.js";
import { exampleFile, saveCsv, saveGraphml, saveLayer } from "./save.js";
import type { Forces } from "./simulation.js";
import { Timeline } from "./timeline.js";

const NOTHING = "";
const some = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
const titled = (columns: TableColumn[]): [string, string][] => columns.map((c) => [c.key, c.title]);
const every = (n: number) => Uint32Array.from({ length: n }, (_, i) => i);

export function renderPanel(ctx: PlatformContext, model: Networks, host: HTMLElement): () => void {
  /** Controls that follow the state without being made again: a slider being dragged is left alone. */
  let follow: (() => void)[] = [];
  const slide = (label: string, get: (l: Look) => number, to: (v: number, l: Look) => Partial<Look>, o: { min: number; max: number; step?: number; unit?: string; unbounded?: boolean; info?: string }): HTMLElement => {
    const s: Slider = slider(get(model.look), { ...o, label, oninput: (v) => model.set(to(v, model.look), true), onchange: (v) => model.set(to(v, model.look)) });
    follow.push(() => s.set(get(model.look)));
    return field(label, s, o.info === undefined ? undefined : { info: o.info });
  };
  const force = (label: string, key: keyof Forces, o: { min: number; max: number; step?: number; info?: string }) => slide(label, (l) => l.forces[key], (v, l) => ({ forces: { ...l.forces, [key]: v } }), o);
  const styled = (label: string, key: { [K in keyof Style]: Style[K] extends number ? K : never }[keyof Style], o: { min: number; max: number; step?: number; unit?: string; info?: string }) => slide(label, (l) => (l.style as unknown as Record<string, number>)[key as string], (v, l) => ({ style: { ...l.style, [key]: v } }), o);
  const tick = (label: string, get: (l: Look) => boolean, to: (v: boolean, l: Look) => Partial<Look>, info?: string) => {
    const c = checkbox(label, get(model.look), (v) => model.set(to(v, model.look)), info === undefined ? {} : { info });
    follow.push(() => c.set(get(model.look)));
    return c;
  };
  const styleTick = (label: string, key: { [K in keyof Style]: Style[K] extends boolean ? K : never }[keyof Style], info?: string) => tick(label, (l) => (l.style as unknown as Record<string, boolean>)[key as string], (v, l) => ({ style: { ...l.style, [key]: v } }), info);
  /** Which column, or none. */
  const column = (label: string, columns: TableColumn[], now: string | undefined, none: string, set: (key: string | undefined) => void, info?: string) => field(label, select([[NOTHING, none], ...titled(columns)], now ?? NOTHING, (v) => set(v === NOTHING ? undefined : v), label), info === undefined ? undefined : { info });
  const choice = (label: string, options: [string, string][], now: string, set: (v: string) => void) => field(label, select(options, now, set, label));

  // ------------------------------------------------------------------ open

  const chooser = el("input", { type: "file", multiple: true, accept: NETWORK_FILES, hidden: true, "aria-hidden": "true" });
  chooser.addEventListener("change", () => {
    const files = [...(chooser.files ?? [])];
    chooser.value = "";
    void model.open(files);
  });
  const openFiles = () => chooser.click();
  host.addEventListener("dragover", (e) => e.preventDefault());
  host.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    void model.open([...(e.dataTransfer?.files ?? [])]);
  });
  const status = statusLine();

  const start = region(() => [
    emptyState(model.look.files === undefined ? "Open a table of links (source, target), a table of points, both together, or a graph file." : `This link shows a network from ${model.look.files.join(" and ")}. Open ${model.look.files.length > 1 ? "them" : "it"} to see it; files stay on their computer.`, { label: "Open files…", run: openFiles }),
    model.layers().length > 0 ? field("From a layer", select([[NOTHING, "choose a layer…"], ...model.layers().map((l) => [l, l] as [string, string])], NOTHING, (l) => l !== NOTHING && void model.openLayer(l), "From a layer"), { info: "A Zarr Vectors layer's points and links, with their values." }) : null,
    el("div", { class: "row" }, button("Try an example", () => void model.open([exampleFile()]), "A made-up network of 3,000 points in 12 groups")),
  ]);

  const about = region(() => {
    const { data, tables, look } = model;
    if (data === undefined) return [];
    const { links, points } = tables;
    const ends = links && guessLinks(links);
    const { levels } = model;
    const set = (patch: NonNullable<Look["columns"]>) => model.set({ columns: { ...look.columns, ...patch } });
    return [
      el("p", { class: "nw-count" }, `${some(data.points.rows, "point")}, ${some(data.links.length / 2, "link")}`),
      look.layer !== undefined && levels !== undefined && levels.levels.length > 1 ? field("Level", select(levels.levels.map((l, k) => [String(k), `${l.index}${l.points === undefined ? "" : `: ${some(l.points, "point")}`}`] as [string, string]), String(look.layer.level), (k) => void model.openLayer(look.layer!.name, Number(k)), "Level"), { info: "Coarser levels have fewer points. The finest that the graphics card holds with ease is read first." }) : null,
      data.dropped > 0 ? el("p", { class: "hint" }, `${some(data.dropped, "link")} left out: an end is not among the points, or is empty.`) : null,
      links && field("Links from", select(titled(links.columns), look.columns?.source ?? ends!.source, (source) => set({ source }), "Links from")),
      links && field("Links to", select(titled(links.columns), look.columns?.target ?? ends!.target, (target) => set({ target }), "Links to")),
      points && links && field("Points are named by", select(titled(points.columns), look.columns?.id ?? guessId(points), (id) => set({ id }), "Points are named by"), { info: "The column of the table of points that the links' ends are found in." }),
      el("div", { class: "row" }, button("Open other files…", openFiles), tables.links === undefined !== (tables.points === undefined) ? button("Add a table…", openFiles, "A table of points for these links, or of links for these points") : null, button("Close it", () => model.forget())),
    ];
  }, { class: "stack" });

  // ---------------------------------------------------------------- layout

  const run = el("div", { class: "row" });
  const layout = region(() => {
    const { data, look } = model;
    if (data === undefined) return [];
    const numbers = data.points.columns.filter((c) => c.kind === "number" && !c.key.startsWith("count:"));
    const grouping = data.points.columns.filter((c) => c.key !== data.nameKey && (c.kind === "text" || c.key === "count:part" || (c.kind === "number" && !c.key.startsWith("count:"))));
    const place = (axis: "x" | "y" | "z", label: string) => column(label, numbers, look.places?.[axis], "–", (key) => model.set({ places: { ...look.places!, [axis]: key } }));
    return [
      choice("Drawn in", [["2", "2-D"], ["3", "3-D"]], String(look.dimensions), (v) => model.set({ dimensions: v === "3" ? 3 : 2 })),
      choice("Points are", [["forces", "laid out by forces"], ...(numbers.length > 1 ? [["places", "where the table says"] as [string, string]] : [])], look.places === undefined ? "forces" : "places", (v) => {
        const p = data.points.place;
        model.set({ places: v === "forces" ? undefined : p !== undefined ? { x: p.x, y: p.y, ...(p.z && { z: p.z }) } : { x: numbers[0].key, y: numbers[1].key } });
      }),
      ...(look.places === undefined
        ? [
            run,
            force("Repulsion", "repulsion", { min: 0, max: 10, step: 0.1, info: "How hard every point pushes every other away." }),
            force("Links pull", "spring", { min: 0, max: 2, step: 0.05 }),
            force("Link length", "length", { min: 1, max: 100, step: 1 }),
            force("Gravity", "gravity", { min: 0, max: 2, step: 0.05, info: "A pull to the middle, as strong everywhere. It keeps loose parts from drifting off." }),
            column("Groups", grouping, look.group, "none", (group) => model.set({ group, forces: { ...look.forces, group: group === undefined ? 0 : look.forces.group || 0.1 } }), "Points with the same value are drawn together."),
            look.group === undefined ? null : force("Pull into groups", "group", { min: 0, max: 1, step: 0.01 }),
            el(
              "details",
              { class: "nw-more" },
              el("summary", {}, "More forces"),
              el(
                "div",
                { class: "stack" },
                force("Keep apart", "collide", { min: 0, max: 1, step: 0.05, info: "Points that overlap are parted. Their size is taken as a length of the layout." }),
                force("Pull to the middle", "centre", { min: 0, max: 0.2, step: 0.005, info: "Stronger further out, so the whole becomes a disc or a ball." }),
                force("Friction", "friction", { min: 0.01, max: 0.9, step: 0.01, info: "The part of its speed a point loses each step." }),
                force("Mouse", "mouse", { min: -10, max: 10, step: 0.5, info: "Hold the right button in the 2-D view: points near it are pushed off, or drawn in below 0." }),
                slide("Settles after", (l) => l.steps, (steps) => ({ steps }), { min: 0, max: 5000, step: 50, unit: "steps", info: "The forces fade to a hundredth over this many steps. 0: they never fade." }),
                column("Length by", data.linkTable.columns.filter((c) => c.kind === "number"), look.linkLength, "all alike", (linkLength) => model.set({ linkLength }), "Each link's length, as this column over its mean."),
              ),
            ),
          ]
        : [place("x", "x"), place("y", "y"), look.dimensions === 3 ? place("z", "z") : null]),
    ];
  }, { class: "stack" });
  let ran = "";
  const runRow = () => {
    const { view } = model;
    const key = `${view.running}|${view.holding}|${view.progress > 0 && view.progress < 1}`;
    if (key === ran && run.childNodes.length > 0) return;
    ran = key;
    run.replaceChildren(
      button(view.running ? "Pause" : "Run", () => view.toggle(), "Space, in the view", "btn small primary"),
      button("One step", () => view.once()),
      button("Start again", () => model.restart(), "From the first positions"),
      ...(model.chosen !== undefined ? [button("Hold chosen", () => (view.hold(model.chosen!, true), model.changed()), "They stay where they are while the others move")] : []),
      ...(view.holding > 0 ? [button("Let all go", () => (view.hold([...every(model.data?.points.rows ?? 0)], false), model.changed()))] : []),
    );
  };

  // ----------------------------------------------------------------- looks

  const colouring = (table: ObjectTable, which: "colour" | "linkColour"): Child[] => {
    const by = model.look[which];
    const c = table.column(by.by);
    const put = (patch: Partial<ColourBy>, quiet = false) => model.set({ [which]: { ...model.look[which], ...patch } }, quiet);
    const parts: Child[] = [column("Colour by", table.columns.filter((k) => k.kind !== "id"), by.by, "one colour", (key) => put({ by: key, span: undefined }))];
    if (c === undefined) {
      const input = el("input", { type: "color", value: by.one, "aria-label": "Colour" });
      input.addEventListener("input", () => put({ one: input.value }, true));
      input.addEventListener("change", () => put({ one: input.value }));
      parts.push(field("Colour", input));
    } else if (c.kind === "number") {
      const [lo, hi] = by.span ?? spanOf(c);
      parts.push(field("Colour map", select(COLOUR_BY_COLORMAPS.map((m) => [m.id, m.label] as [string, string]), by.map, (map) => put({ map }), "Colour map")), bar(by.map, lo, hi));
    }
    return parts;
  };
  const sizing = (label: string, table: ObjectTable, which: "size" | "linkWidth", most: number): Child[] => {
    const by = model.look[which];
    const put = (patch: Partial<SizeBy>, l = model.look) => ({ [which]: { ...l[which], ...patch } });
    const o = { min: which === "size" ? 1 : 0.1, max: most, step: which === "size" ? 1 : 0.1, unit: "px" };
    return [
      column(`${label} by`, table.columns.filter((c) => c.kind === "number"), by.by, "all alike", (key) => model.set(put({ by: key }))),
      ...(by.by === undefined ? [slide(label, (l) => l[which].one, (one, l) => put({ one }, l), o)] : [slide("Smallest", (l) => l[which].least, (least, l) => put({ least }, l), o), slide("Largest", (l) => l[which].most, (m, l) => put({ most: m }, l), o)]),
    ];
  };

  const points = region(() => {
    const { data, look } = model;
    if (data === undefined) return [];
    const texts = data.points.columns.filter((c) => c.kind === "text");
    const pictures = texts.filter((c) => c.kind === "text" && c.names.slice(0, 20).some((n) => /^(https?:|data:image\/)/i.test(n)));
    const deep = look.dimensions === 3;
    return [
      ...colouring(data.points, "colour"),
      ...sizing("Size", data.points, "size", 100),
      styled("Opacity", "pointOpacity", { min: 0.05, max: 1, step: 0.05 }),
      deep ? styleTick("Lit as balls", "balls") : null,
      styleTick("Grow as the view comes closer", "growPoints"),
      deep ? styled("Haze", "haze", { min: 0, max: 1, step: 0.05, info: "What is further away is nearer to the background's colour." }) : null,
      column("Label", data.points.columns.filter((c) => !c.key.startsWith("count:")), look.label, "its name", (label) => model.set({ label })),
      slide("Labels at once", (l) => l.labels, (labels) => ({ labels }), { min: 0, max: 200, step: 5, info: "The largest points first; those that would overlap are left out." }),
      look.group === undefined ? null : tick("Name the groups", (l) => l.groupLabels, (groupLabels) => ({ groupLabels })),
      el(
        "details",
        { class: "nw-more" },
        el("summary", {}, "Shapes and pictures"),
        el(
          "div",
          { class: "stack" },
          choice("Shape", SHAPES.map((s) => [s, s[0].toUpperCase() + s.slice(1)]), look.shape.all, (all) => model.set({ shape: { ...look.shape, all: all as Look["shape"]["all"] } })),
          column("Shape by", data.points.columns.filter((c) => c.kind !== "id" && !c.key.startsWith("count:")), look.shape.by, "all alike", (by) => model.set({ shape: { ...look.shape, by } })),
          pictures.length > 0 ? column("Picture", pictures, look.image, "none", (image) => model.set({ image }), "A column of picture addresses. Their site is asked for them, and has to allow it.") : null,
          styled("Outline", "outline", { min: 0, max: 5, step: 0.5, unit: "px" }),
        ),
      ),
    ];
  }, { class: "stack" });

  const links = region(() => {
    const { data, look } = model;
    if (data === undefined || data.links.length === 0) return [];
    const set = (patch: Partial<Style>) => model.set({ style: { ...model.look.style, ...patch } });
    return [
      styleTick("Show links", "links"),
      ...(look.style.links
        ? [
            styleTick("Shade from one end's colour to the other's", "endColours"),
            ...(look.style.endColours ? [] : colouring(data.linkTable, "linkColour")),
            ...sizing("Width", data.linkTable, "linkWidth", 20),
            styled("Opacity", "linkOpacity", { min: 0.01, max: 1, step: 0.01 }),
            styled("Curve", "curve", { min: 0, max: 0.6, step: 0.05 }),
            choice("Line", [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]], look.style.dash, (dash) => set({ dash: dash as Style["dash"] })),
            styleTick("Arrows", "arrows"),
            ...(look.style.arrows ? [styled("Arrow size", "arrowSize", { min: 3, max: 30, step: 1, unit: "px" }), styled("Arrow along the link", "arrowAt", { min: 0.1, max: 1, step: 0.05, info: "1 is at the point it goes to." })] : []),
            el(
              "details",
              { class: "nw-more" },
              el("summary", {}, "More"),
              el(
                "div",
                { class: "stack" },
                tick("Fade long links", (l) => l.style.fadeFrom < 1e8, (on, l) => ({ style: { ...l.style, fadeFrom: on ? 100 : LOOK.style.fadeFrom, fadeTo: on ? 400 : LOOK.style.fadeTo } }), "Links longer than 100 pixels fade, down to the opacity below at 400."),
                look.style.fadeFrom < 1e8 ? styled("Long links' opacity", "farOpacity", { min: 0, max: 1, step: 0.05 }) : null,
                styleTick("Grow as the view comes closer", "growLinks"),
                styleTick("Add light up", "glow", "Where many links cross is brighter. For dark backgrounds."),
              ),
            ),
          ]
        : []),
    ];
  }, { class: "stack" });

  // --------------------------------------------------------------- finding

  const search = el("input", { class: "text-input", type: "search", placeholder: "a name, links>20, group=A", "aria-label": "Find points" });
  let typing: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener("input", () => {
    clearTimeout(typing);
    typing = setTimeout(() => model.ask("points", { query: search.value.trim() === "" ? undefined : search.value }), 200);
  });
  const answer = el("p", { class: "hint" });
  const tools = region((tool: string) => [["move", "Move", "Drag moves the view, or a point"], ["box", "Box", "Drag a box round points (or Shift-drag at any time)"], ["lasso", "Lasso", "Draw round points"]].map(([id, label, title]) => el("button", { type: "button", class: "btn outline small", "aria-pressed": String(tool === id), title, onclick: () => ((now.tool = id as "move"), model.view.setTool(now.tool), update()) }, label)), { class: "row", role: "group", "aria-label": "What a drag in the view does" });
  const now: { tool: "move" | "box" | "lasso" } = { tool: "move" };
  const chosen = region(() => [
    ...(model.chosen === undefined
      ? []
      : [button("Show them", () => model.view.fit(model.chosen)), button("Add their neighbours", () => model.grow()), button("All the others", () => model.invert()), button("Clear", () => model.chose(undefined, "set"), "Escape, in the view")]),
  ], { class: "row nw-wrap" });
  const finding = el(
    "div",
    { class: "stack" },
    search,
    answer,
    tools,
    chosen,
    tick("A click takes its neighbours too", (l) => l.neighbours, (neighbours) => ({ neighbours })),
    tick("Hide the others", (l) => l.hide, (hide) => ({ hide }), "Points not found, or not chosen, are not drawn at all, instead of faintly."),
    styled("How faint the others are", "faded", { min: 0, max: 1, step: 0.02 }),
  );

  // ---------------------------------------------------------------- charts

  const timeline = new Timeline(model);
  const chartsOf = (which: "points" | "links"): Child[] => {
    const { data, look } = model;
    if (data === undefined) return [];
    const table = which === "points" ? data.points : data.linkTable;
    const list = which === "points" ? look.charts : look.linkCharts;
    const all = every(table.rows);
    const put = (charts: string[]) => model.set(which === "points" ? { charts } : { linkCharts: charts });
    const a = look[which];
    const drop = (key: string) => {
      const less = <T>(of: Record<string, T> = {}) => Object.fromEntries(Object.entries(of).filter(([k]) => k !== key));
      model.ask(which, { ranges: less(a?.ranges), picks: less(a?.picks) });
    };
    return list.flatMap((key) => {
      const c = table.column(key);
      if (c === undefined || c.kind === "id") return [];
      const found = (which === "points" ? model.found(key) : model.foundLinks(key)) ?? all;
      const range = a?.ranges?.[key];
      const picked = a?.picks?.[key] ?? [];
      const by = which === "points" ? look.colour : look.linkColour;
      let chart: HTMLElement;
      if (c.kind === "number") {
        const steps = by.by === key ? mapSteps(by.map, 64) : undefined;
        const [lo, hi] = by.span ?? spanOf(c);
        chart = spread(c, all, found, range, (r) => model.ask(which, { ranges: { ...a?.ranges, [key]: r } }), steps && ((v) => steps[Math.min(63, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * 64)))]));
      } else {
        const own = by.by === key ? new Map(namesColours(c).map((k, i) => [c.names[i], k])) : undefined;
        chart = names(c, all, found, picked, (name) => {
          const next = picked.includes(name) ? picked.filter((n) => n !== name) : [...picked, name];
          if (next.length === 0) drop(key);
          else model.ask(which, { picks: { ...a?.picks, [key]: next } });
        }, own && ((name) => own.get(name) ?? [110, 110, 110]));
      }
      return [
        el(
          "div",
          { class: "nw-chart" },
          el("div", { class: "row" }, el("strong", { class: "nw-grow" }, c.title), range !== undefined ? button(`${short(range[0])} to ${short(range[1])} ✕`, () => drop(key), "Show all again") : picked.length > 0 ? button("All again", () => drop(key)) : null, c.kind === "number" ? timeline.button(which, key) : null, iconButton("close", `Take the chart of ${c.title} away`, () => (drop(key), put(list.filter((k) => k !== key))))),
          chart,
        ),
      ];
    });
  };
  const charts = region(() => {
    const { data, look } = model;
    if (data === undefined) return [];
    const adder = (which: "points" | "links", label: string) => {
      const table = which === "points" ? data.points : data.linkTable;
      const list = which === "points" ? look.charts : look.linkCharts;
      const free = table.columns.filter((c) => !list.includes(c.key) && (c.kind === "number" || (c.kind === "text" && c.names.length < table.rows)));
      return free.length === 0 ? null : column(label, free, undefined, "choose a column…", (key) => key !== undefined && model.set(which === "points" ? { charts: [...list, key] } : { linkCharts: [...list, key] }));
    };
    return [...chartsOf("points"), adder("points", "Chart of the points'"), ...chartsOf("links"), data.links.length === 0 ? null : adder("links", "Chart of the links'")];
  }, { class: "stack" });

  // ---------------------------------------------------------------- saving

  const attempt = (work: () => Promise<void> | void) => () => void Promise.resolve().then(work).catch((e: Error) => ctx.ui.toast(`Not saved: ${e.message}`, "error"));
  const saving = el(
    "div",
    { class: "stack" },
    el("div", { class: "row nw-wrap" }, button("Picture (.png)", attempt(() => model.view.save(model.data?.name ?? "network"))), button("Points (.csv)", attempt(() => saveCsv(model)), "The points shown in full, with where they are"), button("Network (.graphml)", attempt(() => saveGraphml(model)))),
    el("div", { class: "row nw-wrap" }, button("Add to the scene", attempt(() => saveLayer(ctx, model)), "As a Zarr Vectors layer, where the points are now, one unit of the layout to one micrometre")),
  );

  // ------------------------------------------------------------------ whole

  const legendTick = tick("Legend in the view", (l) => l.legend, (legend) => ({ legend }));
  const cards = el(
    "div",
    { hidden: true },
    card("networks.about", "Network", { open: true }, about),
    card("networks.layout", "Layout", { open: true }, layout),
    card("networks.find", "Find and choose", { open: true, info: "Every word has to hold: a word anywhere in the row, or a column with a condition, such as links>20 or type=axon." }, finding),
    card("networks.points", "Points", {}, points, legendTick),
    card("networks.links", "Links", {}, links),
    card("networks.charts", "Charts and timeline", { info: "Drag across a chart, or click a name, to show only those. Every chart follows the others." }, timeline.element, charts),
    card("networks.save", "Save", {}, saving),
  );
  const showAgain = el("div", { class: "row", hidden: true }, button("Show the picture", () => (model.show(), model.changed()), undefined, "btn outline"));
  host.classList.add("nw-panel");
  host.append(chooser, status, start, showAgain, cards);

  let last: unknown[] = [];
  let made = 0;
  function update(): void {
    const { data, look } = model;
    if (model.busy) status.progress(model.reading ?? "Reading…");
    else if (model.message !== undefined) status.error(model.message.text);
    else status.clear();
    start.hidden = data !== undefined;
    cards.hidden = data === undefined;
    showAgain.hidden = data === undefined || model.showing;
    start.update([look.files, model.layers()] as never);
    // What the controls are, not where their sliders stand.
    const of = [data, look.columns, look.dimensions, look.places, look.group, { ...look.colour, one: 0 }, look.size.by, look.shape, look.image, look.label, look.linkLength, { ...look.linkColour, one: 0 }, look.linkWidth.by, look.style.links, look.style.endColours, look.style.arrows, look.style.dash, look.style.fadeFrom];
    const same = of.length === last.length && of.every((v, i) => v === last[i] || (i > 0 && JSON.stringify(v) === JSON.stringify(last[i])));
    if (!same) {
      last = of;
      follow = follow.slice(0, fixed);
      ++made;
      for (const r of [about, layout, points, links]) r.update(made as never);
    }
    for (const f of follow) f();
    runRow();
    tools.update(now.tool as never);
    chosen.update((model.chosen === undefined) as never);
    charts.update(JSON.stringify([data === undefined ? 0 : data.name, look.charts, look.linkCharts, look.points, look.links, look.colour, look.linkColour, timeline.key()]) as never);
    if (data !== undefined) {
      if (document.activeElement !== search) search.value = look.points?.query ?? "";
      const unknown = unknownColumn(data.points, parseQuery(look.points?.query ?? ""));
      const n = model.shownPoints().length;
      answer.textContent = unknown !== undefined ? `There is no column called ${unknown}.` : n === data.points.rows ? "All points are shown in full." : `${n.toLocaleString()} of ${some(data.points.rows, "point")}`;
    }
  }
  // Those made once, outside the regions, are kept.
  const fixed = follow.length;
  const off = model.onChanged(update);
  update();
  return () => {
    off();
    host.classList.remove("nw-panel");
    timeline.dispose();
    clearTimeout(typing);
  };
}

/** A colour map as a bar, with its ends. */
export const bar = (map: string, lo: number, hi: number): HTMLElement =>
  el("div", {}, el("div", { class: "ob-map", role: "img", "aria-label": `${map}, from ${short(lo)} to ${short(hi)}`, style: `background-image: linear-gradient(to right, ${mapSteps(map, 24).map((s) => `rgb(${s.join(",")})`).join(", ")})` }), el("div", { class: "ob-ends" }, el("span", {}, short(lo)), el("span", {}, short(hi))));

/** What the colours and sizes mean, over the picture. */
export function legend(model: Networks): Child[] {
  const { data, look } = model;
  if (data === undefined || !look.legend) return [];
  const parts: Child[] = [];
  const c = data.points.column(look.colour.by);
  if (c?.kind === "number") parts.push(el("strong", {}, c.title), bar(look.colour.map, ...(look.colour.span ?? spanOf(c))));
  else if (c?.kind === "text") {
    const own = namesColours(c);
    const code = new Map(c.names.map((n, i) => [n, i]));
    const all = counts(c, every(data.points.rows)).filter((n) => n.name !== "");
    const picked = look.points?.picks?.[c.key] ?? [];
    const pick = (name: string) => {
      const next = picked.includes(name) ? picked.filter((n) => n !== name) : [...picked, name];
      const { [c.key]: _was, ...rest } = look.points?.picks ?? {};
      model.ask("points", { picks: next.length === 0 ? rest : { ...rest, [c.key]: next } });
    };
    parts.push(el("strong", {}, c.title), ...all.slice(0, 12).map(({ name }) => el("button", { type: "button", class: "nw-name", "aria-pressed": String(picked.includes(name)), title: `Show only ${name}`, onclick: () => pick(name) }, el("span", { class: "nw-swatch", style: `background: rgb(${own[code.get(name)!].join(",")})` }), name.slice(0, 40))), all.length > 12 ? el("span", { class: "nw-rest" }, `and ${all.length - 12} more`) : null);
  }
  const s = data.points.column(look.size.by);
  if (s?.kind === "number") {
    let [lo, hi] = [Infinity, -Infinity];
    for (const v of s.values) if (Number.isFinite(v)) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
    if (hi > lo) parts.push(el("strong", {}, `Size: ${s.title}`), el("div", { class: "nw-sizes" }, el("span", { class: "nw-dot", style: `width:${look.size.least}px;height:${look.size.least}px` }), short(lo), el("span", { class: "nw-dot", style: `width:${Math.min(40, look.size.most)}px;height:${Math.min(40, look.size.most)}px` }), short(hi)));
  }
  return parts;
}
