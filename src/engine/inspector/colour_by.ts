/**
 * The Colour section of a Zarr Vectors layer's card, for points, lines and
 * meshes (a surface has its own Surface section): colour them by direction,
 * each object its own colour, one colour, a group they belong to (a
 * taxonomy's tier, each group in the store's colour or a palette's, with
 * the groups shown chosen from a list), or any value they carry, through a
 * colour map drawn as a bar with the values at its ends, what lies outside
 * hidden if asked.  The choices are written as the layer's shader
 * (../colour_shader.ts), so they are saved and shared with the workspace.
 * A shader written by hand is left alone until another colouring is chosen.
 * A value the layer does not show yet (a store with hundreds, a gene panel)
 * is asked for by name in the source (`#attributes=`), which reloads the
 * layer.
 */
import { attributeRange, attributeShaderId as safeId, type ColourByLook, colourShader, COLOUR_BY_COLORMAPS, groupPalette, MAX_RUNS, runs, unpackRgb, writtenLook } from "../colour_shader.js";
import { colormapSamples } from "../colormaps.js";
import type { SegmentationUserLayer } from "../neuroglancer.js";
import { checkbox, icon, roving, svgEl } from "../../sdk/dom.js";
import { button, colour, el, note, row, type Scope, section, showWhen, toHex, type Watch } from "./ui.js";
import { binCounts, figure } from "./vector_facts.js";
import { colourByViewOf, type Group, objectCount, redrawVectors, type ValueChoice, valuesOf, vectorsViewOf, type VectorsView } from "./vector_layer.js";

/** As many attributes as the layer can show at once (the plugin's MAX_ATTRIBUTES). */
const MAX_SHOWN = 12;
/** Values listed in the menu; past this, those shown, the rest by typing. */
const MENU = 40;
/** Each section's attribute list its own id. */
let lists = 0;
/** Groups listed at once (the rest by searching). */
const LISTED = 300;
/** The histogram's bars. */
const BINS = 48;

type Rgb = [number, number, number];
const DIRECTIONS: [string, Rgb][] = [["x", [1, 0, 0]], ["y", [0, 1, 0]], ["z", [0, 0, 1]]];

/** The layer's shader and its low and high controls. */
function shaderOf(l: SegmentationUserLayer) {
  const options = (l.displayState as any).skeletonRenderingOptions;
  const shader = options.shader as Watch<string> & { defaultValue: string };
  const state = options.shaderControlState as { changed: Watch<unknown>["changed"]; state: Map<string, { trackable: Watch<number> }> };
  return {
    shader,
    /** Changes with the shader and with its controls. */
    changed: [shader, { value: undefined, changed: state.changed }] as Watch<unknown>[],
    control: (name: "low" | "high") => state.state.get(name)?.trackable,
    write: (look: ColourByLook) => {
      // As the layer starts, when that is what is asked: nothing to save then.
      const start = writtenLook(shader.defaultValue);
      const text = start !== undefined && JSON.stringify(start) === JSON.stringify(look) ? shader.defaultValue : colourShader(look);
      if (text !== shader.value) shader.value = text;
    },
  };
}

/** The colouring is the person's own shader, not one the card wrote. */
export function ownShader(l: SegmentationUserLayer): boolean {
  return writtenLook(shaderOf(l).shader.value) === undefined;
}

/** What the colouring hides, in words: what lies outside a value's low and high, or the groups not ticked; undefined when nothing. */
export function hiddenByColour(l: SegmentationUserLayer): string | undefined {
  const s = shaderOf(l);
  const look = writtenLook(s.shader.value);
  if (look?.by === "group" && look.group?.shown !== undefined) return `Only the groups of ${look.group.tier} ticked under Colour: the rest are hidden`;
  if (look?.by !== "attribute" || !look.hideOutside) return undefined;
  const name = vectorsViewOf(l)?.choices.find((c) => c.id === look.attribute)?.name ?? look.attribute;
  return `Only where ${name} is ${figure(s.control("low")?.value ?? look.low ?? 0)} to ${figure(s.control("high")?.value ?? look.high ?? 1)}: the rest is hidden, under Colour`;
}

/** What changes when the colouring does (its shader, its low and high). */
export function colouringChanged(l: SegmentationUserLayer): Watch<unknown>[] {
  return shaderOf(l).changed;
}

/** The section, rebuilt as the layer loads (its attributes come with its data). `own`: shown with a shader of the person's own (its controls). */
export function colourBySection(scope: Scope, l: SegmentationUserLayer, title: string, own?: HTMLElement): HTMLElement {
  const host = el("div", { class: "ins-deferred" });
  let inner: Scope | undefined;
  let shownFor = "";
  scope.add(shaderOf(l).changed[1].changed.add(() => redrawVectors(l)));
  scope.watchSoon([{ value: undefined, changed: (l as any).layersChanged }, (l.displayState as any).segmentPropertyMap], () => {
    const view = vectorsViewOf(l);
    // While the layer reloads (a value asked for), the section stays as it is.
    if (view === undefined) return;
    const key = view.surface ? "" : JSON.stringify([view.storeUrl, view.kind, view.objectPerPoint, view.attributes.map((a) => a.id), view.groups.length]);
    if (key === shownFor) return;
    shownFor = key;
    inner?.dispose();
    inner = undefined;
    host.replaceChildren();
    if (key === "") return;
    inner = scope.child();
    host.append(build(inner, l, view, title, own));
  });
  return host;
}

/** The value last asked for, by layer: an earlier one still being read is then dropped. */
const asked = new WeakMap<SegmentationUserLayer, ValueChoice>();
/** What the section says of it, by layer: the section is built anew when the value comes, and goes on saying it. */
const said = new WeakMap<SegmentationUserLayer, { text: string; show?: (text: string) => void }>();

function sayOf(l: SegmentationUserLayer, text: string): void {
  const now = said.get(l) ?? { text };
  now.text = text;
  said.set(l, now);
  now.show?.(text);
}

/** Asks the source for values the layer does not show yet, by name; the layer reloads. */
function show(l: SegmentationUserLayer, view: VectorsView, names: string[]): void {
  const shown = new Set(view.attributes.map((a) => a.name));
  if (names.every((n) => shown.has(n))) return;
  const source = (l as any).dataSources?.[0];
  if (source === undefined) return;
  const list = [...[...shown].filter((n) => !names.includes(n)), ...names].slice(-MAX_SHOWN);
  const base = String(source.spec.url).replace(/#.*$/, "");
  source.spec = { ...source.spec, url: `${base}#attributes=${list.map(encodeURIComponent).join(",")}`, setManually: true };
}

/** Colours by a value once its numbers are known (they give the colour map its ends), saying what it waits for meanwhile. */
function colourByValue(l: SegmentationUserLayer, view: VectorsView, choice: ValueChoice): void {
  const say = (text: string) => sayOf(l, text);
  asked.set(l, choice);
  show(l, view, [choice.attribute]);
  const { shader, write } = shaderOf(l);
  const before = shader.value;
  let tries = 0;
  const attempt = () => {
    // Another colouring was chosen (or undone to) meanwhile, or the layer is gone.
    if (asked.get(l) !== choice || shader.value !== before || (l as any).wasDisposed) return say("");
    const loaded = colourByViewOf(l)?.attributes.find((a) => a.name === choice.attribute);
    const values = loaded === undefined ? [] : valuesOf(l, { ...choice, id: loaded.id });
    // An object's value that is not among the properties is read only once the shader asks for it: coloured from 0 to 1 first.
    const wait = loaded === undefined || choice.of === "point" || objectCount(l) === undefined;
    if (values.length === 0 && wait && ++tries < 120) {
      say(`Reading ${choice.name}…`);
      setTimeout(attempt, 250);
      return;
    }
    asked.delete(l);
    const was = writtenLook(before);
    write({ by: "attribute", attribute: loaded?.id ?? choice.id, colormap: was?.colormap ?? "viridis", ...attributeRange(values) });
    say(values.length === 0 ? `No ${choice.name} drawn here yet, so the colours run from 0 to 1. Fit sets them once there is.` : "");
  };
  attempt();
}

function build(scope: Scope, l: SegmentationUserLayer, view: VectorsView, title: string, own: HTMLElement | undefined): HTMLElement {
  const ds = l.displayState as any;
  const s = shaderOf(l);
  const { shader, write } = s;
  const fixed = ds.segmentDefaultColor as Watch<Float32Array | undefined>;
  const look = () => writtenLook(shader.value);
  const nouns = view.nouns;
  const when = (test: (k: ColourByLook | undefined) => boolean): Watch<boolean> => ({
    get value() {
      return test(look());
    },
    changed: {
      add: (f) => {
        const offs = [shader.changed.add(f), fixed.changed.add(f)];
        return () => offs.forEach((off) => off());
      },
    },
  });

  // A tier whose groups the store does not count (an object's group): as many as the largest index drawn.
  for (const g of view.groups) {
    if (g.count > 0 || g.attributeId === undefined) continue;
    let top = -1;
    for (const v of view.values(g.attributeId)) if (Number.isFinite(v) && v > top) top = v;
    g.count = Math.max(0, Math.round(top) + 1);
  }

  // ------------------------------------------------------------ what by
  const status = el("p", { class: "ins-note", role: "status" });
  const say = (text: string) => sayOf(l, text);
  const saying = {
    text: said.get(l)?.text ?? "",
    show: (text: string) => {
      status.textContent = text;
      status.hidden = text === "";
    },
  };
  said.set(l, saying);
  saying.show(saying.text);
  const few = view.choices.length <= MENU;
  const inMenu = few ? view.choices : view.choices.filter((c) => view.attributes.some((a) => a.name === c.attribute));
  const option = (value: string, label: string) => el("option", { value }, label);
  const valueOptions = (of: ValueChoice["of"], label: string) => {
    const list = inMenu.filter((c) => c.of === of);
    return list.length > 0 ? el("optgroup", { label }, ...list.map((c) => option(`value:${c.attribute}`, c.name))) : null;
  };
  const by = el(
    "select",
    { class: "text-input", "aria-label": "Colour by" },
    view.directed ? option("direction", "Direction") : null,
    option("segment", `Each ${nouns.one}`),
    option("one", "One colour"),
    view.groups.length > 0 ? el("optgroup", { label: "Groups" }, ...view.groups.map((g) => option(`group:${g.name}`, `${g.name} (${g.count})`))) : null,
    valueOptions("point", view.objectPerPoint ? "Values of each point" : "Values at each point"),
    valueOptions("object", `Values of each ${nouns.one}`),
  );
  const other = option("other", "");
  const nameOf = (id: string | undefined) => view.attributes.find((a) => a.id === id)?.name ?? view.choices.find((c) => c.id === id)?.attribute;
  const mode = (): string => {
    const k = look();
    if (k === undefined) return "own";
    if (k.by === "group") return `group:${k.group?.tier ?? ""}`;
    if (k.by === "attribute") return `value:${nameOf(k.attribute) ?? k.attribute ?? ""}`;
    return k.by === "segment" && fixed.value !== undefined ? "one" : k.by;
  };
  scope.watch([shader, fixed], () => {
    const now = mode();
    // A colouring the menu does not hold (the person's own shader, a value not listed): shown first, as it is.
    const known = [...by.querySelectorAll("option")].some((o) => o !== other && o.value === now);
    if (known) other.remove();
    else {
      other.value = now;
      other.textContent = now === "own" ? "A shader written by hand" : now.replace(/^(value|group):(obj:)?/, "");
      by.prepend(other);
    }
    by.value = now;
  });
  const tierOf = (name: string) => view.groups.find((g) => g.name === name);
  by.addEventListener("change", () => {
    const v = by.value;
    asked.delete(l);
    say("");
    if (v === "direction") write({ by: "direction" });
    else if (v === "segment" || v === "one") {
      fixed.value = v === "one" ? Float32Array.of(1, 0, 0) : undefined;
      write({ by: "segment" });
    } else if (v.startsWith("group:")) {
      const g = tierOf(v.slice(6));
      if (g === undefined) return;
      write({
        by: "group",
        group: { tier: g.name, attribute: g.attributeId ?? safeId(g.attribute), ...(g.colorAttribute ? { colorAttribute: safeId(g.colorAttribute) } : {}), colours: g.colorAttribute ? "stored" : "palette" },
      });
      show(l, view, [g.attribute, ...(g.colorAttribute ? [g.colorAttribute] : [])]);
    } else if (v.startsWith("value:")) {
      const choice = view.choices.find((c) => c.attribute === v.slice(6));
      if (choice !== undefined) colourByValue(l, view, choice);
      // Until its values are read, what is drawn is what is said.
      if (mode() !== v) by.value = mode();
    }
  });
  const rows: HTMLElement[] = [row("Colour by", by)];
  if (!few) {
    const typed = el("input", { class: "text-input", type: "search", list: `zv-attrs-${++lists}`, placeholder: `Search ${view.choices.length} values`, "aria-label": "Another value" }) as HTMLInputElement;
    typed.addEventListener("change", () => {
      const choice = view.choices.find((c) => c.attribute === typed.value.trim()) ?? view.choices.find((c) => c.name === typed.value.trim());
      if (choice === undefined) return;
      typed.value = "";
      colourByValue(l, view, choice);
    });
    rows.push(row("Another value", el("div", { class: "stack" }, typed, el("datalist", { id: typed.getAttribute("list")! }, ...view.choices.map((c) => el("option", { value: c.attribute })))), "Any value the store holds: type to find it"));
  }
  rows.push(status);

  // ------------------------------------------------ direction, own, one
  const direction = el(
    "div",
    { class: "ins-directions", role: "img", "aria-label": "Lines along x are red, along y green, along z blue; between them, a mix" },
    ...DIRECTIONS.map(([axis, rgb]) => el("div", {}, bar([rgb]), el("span", {}, axis))),
  );
  direction.title = "The colour of a line running along each of the store's axes; between them, a mix";
  rows.push(showWhen(scope, direction, when((k) => k?.by === "direction")));
  rows.push(
    showWhen(
      scope,
      row("", button("Other colours", () => ds.segmentationColorGroupState.value.segmentColorHash.randomize(), `Give every ${nouns.one} another colour, at random`)),
      when((k) => k?.by === "segment" && fixed.value === undefined),
    ),
  );
  rows.push(showWhen(scope, row("Colour", colour(scope, fixed)), when((k) => k?.by === "segment" && fixed.value !== undefined)));
  if (own !== undefined) {
    rows.push(
      showWhen(
        scope,
        el("div", { class: "ins-own-shader" }, note("The colours come from a shader written or edited by hand, below. Choosing another colouring replaces it; Undo brings it back."), own),
        when((k) => k === undefined),
      ),
    );
  }

  rows.push(...valueRows(scope, l, view, when, say), ...groupRows(scope, l, view, when));
  return section(title, ...rows);
}

// ------------------------------------------------------------- by a value

/** A colour map (or one colour) as a bar: its own colours, evenly from low to high. */
function bar(colours: readonly Rgb[]): HTMLCanvasElement {
  const canvas = el("canvas", { class: "ins-bar", width: colours.length, height: 1, "aria-hidden": "true" });
  const context = canvas.getContext?.("2d");
  colours.forEach((c, i) => {
    if (!context) return;
    context.fillStyle = toHex(c);
    context.fillRect(i, 0, 1, 1);
  });
  return canvas;
}

const mapColours = (id: string | undefined, n = 256) => colormapSamples(id ?? "viridis", n) ?? colormapSamples("viridis", n)!;
const mapLabel = (id: string | undefined) => COLOUR_BY_COLORMAPS.find((m) => m.id === (id ?? "viridis"))?.label ?? id ?? "";

/** The colour map in use as a bar with its values, the maps to choose from as bars, where the values lie, and the low and high. */
function valueRows(scope: Scope, l: SegmentationUserLayer, view: VectorsView, when: (test: (k: ColourByLook | undefined) => boolean) => Watch<boolean>, say: (text: string) => void): HTMLElement[] {
  const s = shaderOf(l);
  const look = () => {
    const k = writtenLook(s.shader.value);
    return k?.by === "attribute" ? k : undefined;
  };
  const choiceOf = (id: string | undefined) => view.choices.find((c) => c.id === id);
  const values = (k: ColourByLook) => valuesOf(l, choiceOf(k.attribute) ?? { id: k.attribute ?? "", name: k.attribute ?? "", of: "point" });
  const window = (k: ColourByLook): [number, number] => [s.control("low")?.value ?? k.low ?? k.range?.[0] ?? 0, s.control("high")?.value ?? k.high ?? k.range?.[1] ?? 1];

  /** Sets the low and high: as the shader's controls, which recompiles nothing, or, past their range, with a wider range. */
  const setWindow = (low: number, high: number, range?: [number, number]) => {
    const k = look();
    if (k === undefined || !Number.isFinite(low) || !Number.isFinite(high)) return;
    const [lo, hi] = range ?? k.range ?? [0, 1];
    const wide: [number, number] = [Math.min(lo, low), Math.max(hi, high)];
    if (range !== undefined || wide[0] !== k.range?.[0] || wide[1] !== k.range?.[1]) s.write({ ...k, range: wide, low, high });
    for (const [name, v] of [["low", low], ["high", high]] as const) {
      const control = s.control(name);
      if (control !== undefined && control.value !== v) control.value = v;
    }
  };

  // The map in use, and the others under it.
  const used = el("span", { class: "ins-bar-used" });
  const name = el("span", { class: "ins-bar-name" });
  const ends = [el("span", { class: "ins-bar-end" }), el("span", { class: "ins-bar-end" })];
  const choose = el("button", { type: "button", class: "ins-map", "aria-expanded": "false", title: "Choose another colour map" }, used, icon("chevron-down"));
  const maps = COLOUR_BY_COLORMAPS.map((m) => {
    const b = el("button", { type: "button", class: "ins-map-row", title: m.label }, el("span", {}, m.label), bar(mapColours(m.id, 128)));
    b.addEventListener("click", () => {
      const k = look();
      if (k !== undefined) s.write({ ...k, colormap: m.id });
    });
    return { id: m.id, b };
  });
  const list = el("div", { class: "ins-maps", role: "group", "aria-label": "Colour map" }, ...maps.map((m) => m.b));
  list.hidden = true;
  const keys = roving(list, { items: () => maps.map((m) => m.b), orientation: "vertical", tabStop: true, current: () => maps.find((m) => m.b.getAttribute("aria-pressed") === "true")?.b });
  scope.add(() => keys.dispose());
  const open = (on: boolean) => {
    list.hidden = !on;
    choose.setAttribute("aria-expanded", String(on));
    if (on) keys.sync();
  };
  choose.addEventListener("click", () => {
    open(list.hidden);
    if (!list.hidden) maps.find((m) => m.b.getAttribute("aria-pressed") === "true")?.b.focus();
  });
  list.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    open(false);
    choose.focus();
  });

  // Where the values lie, each bar in the colour its values are drawn in.
  const histogram = svgEl("svg", { class: "ins-value-histogram", viewBox: `0 0 ${BINS} 20`, preserveAspectRatio: "none", "aria-hidden": "true" });
  let binned: { key: string; counts: number[] } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let tries = 60;
  scope.add(() => clearTimeout(retry));
  const drawHistogram = (k: ColourByLook, [low, high]: readonly number[]) => {
    const [lo, hi] = k.range ?? [0, 1];
    const key = JSON.stringify([k.attribute, lo, hi]);
    if (binned?.key !== key) {
      const v = values(k);
      const counts = binCounts(v, lo, hi, BINS);
      // Not read yet: looked at again the next time.
      binned = v.length > 0 ? { key, counts } : undefined;
      histogram.toggleAttribute("hidden", binned === undefined);
      if (binned === undefined) {
        // Asked again as the points come (a scene just opened).
        clearTimeout(retry);
        if (tries-- > 0) retry = setTimeout(update, 1000);
        return;
      }
    }
    const { counts } = binned!;
    const most = Math.max(1, ...counts);
    const colours = mapColours(k.colormap, 64);
    histogram.replaceChildren(
      ...counts.flatMap((n, i) => {
        if (n === 0) return [];
        const mid = lo + ((i + 0.5) / BINS) * (hi - lo);
        const h = Math.max(1, 20 * Math.sqrt(n / most));
        const outside = k.hideOutside === true && (mid < low || mid > high);
        const at = Math.min(1, Math.max(0, (mid - low) / Math.max(high - low, 1e-12)));
        return [svgEl("rect", { x: i, y: 20 - h, width: 0.9, height: h, ...(outside ? { class: "hidden" } : { fill: toHex(colours[Math.round(at * 63)]) }) })];
      }),
    );
  };

  // The low and the high, each a slider over the values' range with its number.
  const STEPS = 1000;
  const end = (which: 0 | 1, label: string) => {
    const range = el("input", { type: "range", class: "ins-range", min: 0, max: STEPS, step: 1, "aria-label": label });
    const number = el("input", { type: "number", class: "text-input num-input", step: "any", "aria-label": label });
    const set = (v: number) => {
      const k = look();
      if (k === undefined) return;
      const now = window(k);
      // Never past the other end: it is moved along.
      if (which === 0) setWindow(v, Math.max(v, now[1]));
      else setWindow(Math.min(v, now[0]), v);
    };
    range.addEventListener("input", () => {
      const [lo, hi] = look()?.range ?? [0, 1];
      const t = Number(range.value) / STEPS;
      set(t === 0 ? lo : t === 1 ? hi : Math.min(hi, Math.max(lo, Number((lo + t * (hi - lo)).toPrecision(5)))));
    });
    number.addEventListener("change", () => {
      if (number.value.trim() !== "") set(Number(number.value));
      update();
    });
    return { element: el("div", { class: "ins-slider" }, range, number), range, number };
  };
  const low = end(0, "Low");
  const high = end(1, "High");
  const hide = checkbox("Hide what lies outside", false, (on) => {
    const k = look();
    if (k !== undefined) s.write({ ...k, hideOutside: on });
  });
  const fit = button("Fit", () => {
    const k = look();
    if (k === undefined) return;
    const v = values(k);
    if (v.length === 0) return say("No values are drawn here yet to fit to.");
    say("");
    binned = undefined;
    const r = attributeRange(v);
    setWindow(r.low, r.high, r.range);
    update();
  }, "Set low and high to where most values lie (the 2nd to the 98th percentile): every object's, or the points drawn now");

  let drawnMap: string | undefined;
  const update = () => {
    const k = look();
    if (k === undefined) {
      open(false);
      return;
    }
    const w = window(k);
    const map = k.colormap ?? "viridis";
    if (drawnMap !== map) {
      drawnMap = map;
      used.replaceChildren(bar(mapColours(map)));
      name.textContent = mapLabel(map);
      choose.setAttribute("aria-label", `Colour map: ${mapLabel(map)}`);
      for (const m of maps) m.b.setAttribute("aria-pressed", String(m.id === map));
      keys.sync();
    }
    ends.forEach((e, i) => (e.textContent = figure(w[i])));
    drawHistogram(k, w);
    const [lo, hi] = k.range ?? [0, 1];
    [low, high].forEach((part, i) => {
      part.range.value = String(Math.round((STEPS * (w[i] - lo)) / (hi - lo || 1)));
      part.range.setAttribute("aria-valuetext", figure(w[i]));
      if (document.activeElement !== part.number) part.number.value = String(Number(w[i].toPrecision(4)));
    });
    hide.set(k.hideOutside === true);
  };
  scope.watchSoon([...s.changed, { value: undefined, changed: (l as any).layersChanged }, (l.displayState as any).segmentPropertyMap], update);

  const legend = el("div", { class: "ins-legend" }, choose, el("div", { class: "ins-bar-ends" }, ends[0], name, ends[1]));
  const block = el("div", { class: "ins-by-value" }, legend, list, histogram, row("Low", low.element), row("High", high.element), el("div", { class: "ins-window-actions" }, hide, fit));
  return [showWhen(scope, block, when((k) => k?.by === "attribute"))];
}

// -------------------------------------------------------------- by group

function groupRows(scope: Scope, l: SegmentationUserLayer, view: VectorsView, when: (test: (k: ColourByLook | undefined) => boolean) => Watch<boolean>): HTMLElement[] {
  const { shader, write } = shaderOf(l);
  const look = () => {
    const k = writtenLook(shader.value);
    return k?.by === "group" && k.group !== undefined ? { ...k, group: k.group } : undefined;
  };
  const tierOf = (name: string) => view.groups.find((g) => g.name === name);
  const current = () => {
    const k = look();
    return k === undefined ? undefined : tierOf(k.group.tier);
  };
  const stored = button("The store's", () => paint("stored"), "Each group in the colour the store gives it");
  const palette = button("A palette", () => paint("palette"), "Each group in a colour of its own");
  const paint = (colours: "stored" | "palette") => {
    const k = look();
    if (k !== undefined) write({ ...k, group: { ...k.group, colours } });
  };
  scope.watch(shader, () => {
    stored.setAttribute("aria-pressed", String(look()?.group.colours === "stored"));
    palette.setAttribute("aria-pressed", String(look()?.group.colours === "palette"));
  });
  const colours = showWhen(scope, row("Colours", el("div", { class: "segmented" }, stored, palette)), when((k) => k?.by === "group" && k.group?.colorAttribute !== undefined));

  const search = el("input", { class: "text-input", type: "search", placeholder: "Search groups", "aria-label": "Search groups" }) as HTMLInputElement;
  const list = el("div", { class: "ins-group-list" });
  const shownNote = el("div", { class: "ins-faint" });
  const setShown = (shown: number[] | undefined) => {
    const k = look();
    if (k !== undefined) write({ ...k, group: { ...k.group, shown } });
  };
  // Within a group of a coarser tier (the clusters of one class): each group's ancestor there, through the parents.
  const within = el("select", { class: "text-input", "aria-label": "Within" }) as HTMLSelectElement;
  const ancestors = (g: Group): Group[] => {
    const out: Group[] = [];
    for (let p = g.parent ? tierOf(g.parent) : undefined; p !== undefined && out.length < 8; p = p.parent ? tierOf(p.parent) : undefined) out.push(p);
    return out;
  };
  const ancestorOf = (g: Group, i: number, tier: string): number | undefined => {
    let at: Group | undefined = g;
    let k: number | undefined = i;
    while (at !== undefined && k !== undefined && at.name !== tier) {
      k = at.parentIndex?.[k];
      at = at.parent ? tierOf(at.parent) : undefined;
    }
    return at?.name === tier ? k : undefined;
  };
  const fillWithin = () => {
    const g = current();
    const up = g ? ancestors(g).filter((p) => p.count > 0) : [];
    const key = up.map((p) => p.name).join(",");
    within.hidden = up.length === 0;
    if (within.dataset.key === key) return;
    within.dataset.key = key;
    within.replaceChildren(
      el("option", { value: "" }, "Any"),
      ...up.map((p) => el("optgroup", { label: p.name }, ...Array.from({ length: p.count }, (_, i) => el("option", { value: `${p.name}:${i}` }, p.names?.[i] ?? `Group ${i}`)))),
    );
  };
  const nameOf = (g: Group, i: number) => g.names?.[i] ?? `Group ${i}`;
  const matching = (g: Group): number[] => {
    const q = search.value.trim().toLowerCase();
    const [tier, index] = [within.value.slice(0, within.value.lastIndexOf(":")), Number(within.value.slice(within.value.lastIndexOf(":") + 1))];
    return Array.from({ length: g.count }, (_, i) => i).filter((i) => (q === "" || nameOf(g, i).toLowerCase().includes(q)) && (within.value === "" || ancestorOf(g, i, tier) === index));
  };
  /** Each group's colour as it is drawn: a palette's, or the store's, as the vertices drawn carry it. */
  let storedColours: { tier: string; of: Map<number, number> } | undefined;
  const colourOf = (g: Group, i: number, from: "stored" | "palette"): Rgb | undefined => {
    if (from === "palette" || g.colorAttribute === undefined) return groupPalette(i);
    if (storedColours?.tier !== g.name || storedColours.of.size === 0) {
      const [index, packed] = [view.values(g.attributeId ?? safeId(g.attribute)), view.values(safeId(g.colorAttribute))];
      storedColours = { tier: g.name, of: new Map() };
      for (let v = 0; v < index.length && v < packed.length; ++v) if (!storedColours.of.has(index[v])) storedColours.of.set(index[v], packed[v]);
    }
    const packed = storedColours.of.get(i);
    return packed === undefined ? undefined : unpackRgb(packed);
  };
  const paintSwatch = (s: SVGElement, rgb: Rgb | undefined) => {
    if (rgb !== undefined) s.replaceChildren(svgEl("rect", { width: 10, height: 10, fill: toHex(rgb) }));
    return rgb !== undefined;
  };
  /** Squares whose colour the points drawn have not told yet: filled in as they come. */
  let blank: { square: SVGElement; colour: () => Rgb | undefined }[] = [];
  let later: ReturnType<typeof setTimeout> | undefined;
  scope.add(() => clearTimeout(later));
  const fillSwatches = (tries: number) => {
    clearTimeout(later);
    storedColours = undefined;
    blank = blank.filter((b) => !paintSwatch(b.square, b.colour()));
    if (blank.length > 0 && tries > 0) later = setTimeout(() => fillSwatches(tries - 1), 1000);
  };
  const drawList = () => {
    const k = look();
    const g = current();
    list.replaceChildren();
    blank = [];
    clearTimeout(later);
    fillWithin();
    if (k === undefined || g === undefined) return;
    const shown = k.group.shown === undefined ? undefined : new Set(k.group.shown);
    const found = matching(g);
    for (const i of found.slice(0, LISTED)) {
      const box = el("input", { type: "checkbox" }) as HTMLInputElement;
      box.checked = shown === undefined || shown.has(i);
      box.addEventListener("change", () => {
        const set = new Set(look()?.group.shown ?? Array.from({ length: g.count }, (_, j) => j));
        if (box.checked) set.add(i);
        else set.delete(i);
        setShown(set.size === g.count ? undefined : [...set]);
      });
      const square = svgEl("svg", { class: "ins-group-colour", viewBox: "0 0 10 10", "aria-hidden": "true" });
      const colour = () => colourOf(g, i, k.group.colours);
      if (!paintSwatch(square, colour())) blank.push({ square, colour });
      list.append(el("label", { class: "ins-check-row" }, box, square, el("span", { class: "ins-label" }, nameOf(g, i))));
    }
    if (blank.length > 0) later = setTimeout(() => fillSwatches(30), 1000);
    shownNote.textContent =
      `${shown === undefined ? g.count : shown.size} of ${g.count} shown` +
      (found.length > LISTED ? `; the first ${LISTED} of ${found.length} listed (search for others)` : "") +
      (k.group.shown !== undefined && runs(k.group.shown).length > MAX_RUNS ? `; too scattered to hide the rest (at most ${MAX_RUNS} runs)` : "");
  };
  search.addEventListener("input", drawList);
  within.addEventListener("change", drawList);
  scope.watch(shader, drawList);
  const groups = row(
    "Groups",
    el(
      "div",
      { class: "stack" },
      within,
      search,
      el(
        "div",
        { class: "row" },
        button("Show these", () => {
          const g = current();
          if (g !== undefined) setShown(search.value.trim() === "" && within.value === "" ? undefined : matching(g));
        }, "Show the groups listed (all, or those the search finds) and hide the rest"),
        button("Add these", () => {
          const [g, now] = [current(), look()?.group.shown];
          if (g !== undefined && now !== undefined) setShown([...new Set([...now, ...matching(g)])]);
        }, "Show the groups listed as well"),
        button("Hide these", () => {
          const g = current();
          if (g === undefined) return;
          const drop = new Set(matching(g));
          setShown((look()?.group.shown ?? Array.from({ length: g.count }, (_, i) => i)).filter((i) => !drop.has(i)));
        }, "Hide the groups listed"),
      ),
      list,
      shownNote,
    ),
    "Which groups show: tick them, or narrow the list (within a group of a coarser tier, by name) and show, add or hide those listed",
  );
  return [colours, showWhen(scope, groups, when((k) => k?.by === "group"))];
}
