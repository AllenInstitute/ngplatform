/**
 * The Luxar panel: one layer (the one selected in the scene) with a switch
 * and a few looks at the top, then its colour, and the rest folded under
 * More.  Drawn once and kept up to date in place, so an open menu, a drag
 * or a number being typed is kept.
 */
import type { LayerInfo, PlatformContext } from "@ngplatform/sdk";
import { type ColourByLook, groupPalette } from "@ngplatform/sdk/colour_by";
import { button, card, type Child, el, emptyState, field, numberInput, type OnOff, region, select, type Settable, type Slider, slider, statusLine, toggle } from "@ngplatform/sdk/dom";
import type { StoreInfo } from "./client.js";
import { axisWords, GIVES, looksFor, lookOfStyle, type SettingsKind } from "./looks.js";
import { barOf, BLENDING_LABELS, type Colormap, COLORMAP_LABELS, COLOUR_LABELS, type ColourBy, colourTable, covers, type LayerStyle, type SlabScale, slabScale, TONE_LABELS } from "./style.js";

/** What the panel shows and does, from the plugin (plugin.ts' Luxar). */
export interface PanelModel {
  readonly ctx: PlatformContext;
  candidates(): LayerInfo[];
  /** The layer whose settings are shown. */
  editing: string | undefined;
  /** The layers drawn here. */
  drawn(): string[];
  kindOf(name: string): SettingsKind;
  styleOf(name: string): LayerStyle;
  setStyle(name: string, patch: Partial<LayerStyle>, save?: boolean): void;
  storeInfoOf(name: string): StoreInfo | undefined;
  /** The lowest and highest value read so far of what it is coloured by. */
  valueRange(name: string): [number, number] | undefined;
  lookOf(name: string): ColourByLook | undefined;
  /** The slab that follows the data, mm; undefined until its size is known. */
  autoSlabOf(name: string): number | undefined;
  status(name: string): { error?: string; signIn?: boolean; warning?: string; progress?: string };
  notes(layer: LayerInfo): string;
  retry(name: string): void;
  signIn(): void;
  momentum: boolean;
}

/** A style's numbers set on a slider. */
type NumberKey = "width" | "exposure" | "sharpness" | "absorption" | "detail" | "bloom" | "glowDepth";

export const PANEL_STYLE = `
.lx-head { margin: 0 0 var(--sp-3); }
.lx-bar { height: 14px; border: 1px solid var(--line); box-sizing: border-box; background-origin: border-box; }
.stack > .lx-bar:empty { display: block; }
.lx-ends { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-3); font: var(--fs-caption) var(--mono); color: var(--muted); }
.lx-ends > .num-input { flex: 0 1 84px; min-width: 0; width: 84px; }
.lx-ends > .num-input:last-child { text-align: right; }
.lx-axes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-1) var(--sp-3); font-size: var(--fs-caption); color: var(--muted); }
.lx-axes b { font: var(--fs-caption) var(--mono); color: var(--text); }
.lx-others { display: grid; gap: var(--sp-1); }
.lx-others > div { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-3); }
.lx-others .link { flex: 1; min-width: 0; min-height: 24px; padding: 0; border: 0; background: none; color: var(--text); font-size: var(--fs-body); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.lx-others .link:hover { background: var(--hover); }
.lx-more { display: grid; gap: var(--sp-4); }
.lx-more > .section-title { margin: var(--sp-3) 0 0; }
.lx-more > .section-title:first-child { margin-top: 0; }
`;

const rgb = (c: ArrayLike<number>) => `rgb(${[0, 1, 2].map((k) => Math.round(255 * c[k])).join(" ")})`;
const short = (v: number) => String(+v.toPrecision(4));

/** A colour bar. */
function bar(background: string, label: string): HTMLElement {
  return el("div", { class: "lx-bar", role: "img", "aria-label": label, style: `background-image: ${background}` });
}

/** The colours objects are given by their number (render_gl's `hue`), as a bar. */
const HUES = Float32Array.from(
  Array.from({ length: 25 }, (_, i) => [0, 4, 2].map((o) => 0.25 + 0.75 * Math.min(1, Math.max(0, Math.abs((((i / 24) * 6 + o) % 6) - 3) - 1)))).flat(),
);

export function renderPanel(host: HTMLElement, model: PanelModel): { sync(): void; news(): void } {
  const { ctx } = model;
  const style = el("style");
  style.textContent = PANEL_STYLE;
  const empty = emptyState("Nothing here Luxar can draw.", { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") });

  // ---- Which layer, and whether it is drawn here.
  let chooser: Settable<HTMLSelectElement, string> | undefined;
  const choose = region((names: string[]) => {
    if (names.length < 2) return (chooser = undefined);
    chooser = select(
      names.map((n) => [n, n]),
      model.editing ?? names[0],
      (name) => {
        model.editing = name;
        sync();
      },
      "Layer",
    );
    return field("Layer", chooser);
  });
  const draw: OnOff = toggle("Draw with Luxar", false, (on) => model.editing !== undefined && model.setStyle(model.editing, { on }), { info: "In place of Neuroglancer's own drawing of this layer, in the sections and the 3-D view. Switched off, Neuroglancer's drawing comes back as it was." });
  const gives = el("p", { class: "hint" });
  const note = el("p", { class: "hint", hidden: true, "data-part": "note" });
  const status = statusLine();

  // ---- The other layers drawn here, when there are any.
  const others = region((names: string[]) =>
    names.length === 0
      ? []
      : [
          el("span", { class: "hint" }, "Also drawn with Luxar"),
          ...names.map((name) =>
            el(
              "div",
              {},
              el("button", { type: "button", class: "link", title: `Settings of ${name}`, onclick: () => {
                model.editing = name;
                sync();
              } }, name),
              button("Stop", () => model.setStyle(name, { on: false }), `Draw ${name} as Neuroglancer does`),
            ),
          ),
        ],
    { class: "lx-others" },
  );

  let settingsSync: (() => void) | undefined;
  const settings = region((key: [string, SettingsKind] | null) => {
    if (key === null) return (settingsSync = undefined);
    const built = settingsCards(model, key[0], key[1]);
    settingsSync = built.sync;
    return built.cards;
  });
  const head = el("div", { class: "stack lx-head" }, choose, draw, gives, status, note, others);
  host.append(style, empty, head, settings);

  let shownStatus = "";
  const updateStatus = () => {
    const name = model.editing;
    const report = name === undefined ? {} : model.status(name);
    const key = JSON.stringify([name, report]);
    if (key === shownStatus) return;
    shownStatus = key;
    if (report.error !== undefined && report.signIn) status.error(report.error, { label: "Sign in…", run: () => model.signIn() });
    else if (report.error !== undefined && name !== undefined) status.error(report.error, { label: "Retry", run: () => model.retry(name) });
    else if (report.warning !== undefined) status.error(report.warning);
    else if (report.progress !== undefined) status.progress(report.progress);
    else status.clear();
  };
  const updateSettings = (candidates: LayerInfo[]) => {
    const name = model.editing;
    const layer = candidates.find((c) => c.name === name);
    const said = layer === undefined ? "" : model.notes(layer);
    note.hidden = said === "";
    if (note.textContent !== said) note.textContent = said;
    settings.update(name === undefined ? null : [name, model.kindOf(name)]);
    if (name !== undefined) {
      const text = GIVES[model.kindOf(name)];
      if (gives.textContent !== text) gives.textContent = text;
    }
    settingsSync?.();
    updateStatus();
  };

  let selected: string | undefined;
  const sync = () => {
    const candidates = model.candidates();
    const names = candidates.map((c) => c.name);
    // The layer selected in the scene is the one shown, until another is chosen here.
    const now = ctx.workspace.selectedLayer();
    if (now !== selected) {
      selected = now;
      if (now !== undefined && names.includes(now)) model.editing = now;
    }
    if (model.editing === undefined || !names.includes(model.editing)) model.editing = candidates.find((c) => model.styleOf(c.name).on)?.name ?? names[0];
    const on = model.editing !== undefined && model.styleOf(model.editing).on;
    empty.hidden = names.length > 0;
    head.hidden = names.length === 0;
    choose.update(names);
    choose.hidden = names.length < 2;
    if (model.editing !== undefined) chooser?.set(model.editing);
    draw.set(on);
    gives.hidden = on;
    others.update(model.drawn().filter((n) => n !== model.editing));
    updateSettings(candidates);
  };
  // A view's news (its store opened, a chunk read: often) changes only the shown layer's settings, the status and the note.
  const news = () => updateSettings(model.candidates());
  sync();
  return { sync, news };
}

/** One layer's settings, drawn once for the layer and its kind, and `sync`, which sets them from its style and its store. */
function settingsCards(model: PanelModel, name: string, kind: SettingsKind): { cards: Child[]; sync: () => void } {
  const style = () => model.styleOf(name);
  const set = (patch: Partial<LayerStyle>, save = true) => model.setStyle(name, patch, save);
  const splats = kind === "splats";
  const mesh = kind === "mesh";
  const syncs: (() => void)[] = [];
  /** Shown only while `when` holds. */
  const shownWhen = <E extends HTMLElement>(e: E, when: () => boolean): E => {
    syncs.push(() => void (e.hidden = !when()));
    return e;
  };
  const drawn = () => style().on;
  const solid = () => style().blending === "solid";
  /** A style's number on the one slider: drawn as it moves, saved when let go; `scale` shows it in other units. */
  const number = (label: string, key: NumberKey, o: { min: number; max: number; step: number; unit?: string; scale?: number; info?: string }) => {
    const k = o.scale ?? 1;
    const control = slider(style()[key] * k, { min: o.min, max: o.max, step: o.step, unit: o.unit, label, oninput: (v) => set({ [key]: v / k }, false), onchange: (v) => set({ [key]: v / k }) });
    syncs.push(() => control.set(style()[key] * k));
    return field(label, control, o.info === undefined ? undefined : { info: o.info });
  };
  const choice = <T extends string>(label: string, options: [T, string][], value: () => T, change: (v: T) => void, info?: string) => {
    const control = select(options, value(), (v) => change(v as T), label);
    syncs.push(() => control.set(value()));
    return field(label, control, info === undefined ? undefined : { info });
  };

  // ---- Look: pressing one draws the layer that way, switching it on.
  const looks = looksFor(kind);
  const current = () => lookOfStyle(style(), kind);
  const buttons = looks.map((l) => {
    const b = el("button", { type: "button", "data-look": l.id, title: l.about, onclick: () => set({ ...l.set, on: true }) }, l.name);
    syncs.push(() => b.setAttribute("aria-pressed", String(drawn() && current()?.id === l.id)));
    return b;
  });
  const about = shownWhen(el("p", { class: "hint" }), drawn);
  syncs.push(() => {
    const look = current();
    const text = look !== undefined ? look.about : `None of these. Under More, How light combines is: ${BLENDING_LABELS.find(([b]) => b === style().blending)![1].toLowerCase()}.`;
    if (about.textContent !== text) about.textContent = text;
  });
  const width = splats
    ? null
    : kind === "points"
      ? number("Point size", "width", { min: 1.5, max: 36, step: 0.75, unit: "px", scale: 3, info: "On the screen, whatever the zoom." })
      : number(mesh ? "Outline width" : "Width", "width", { min: 0.5, max: 12, step: 0.25, unit: "px", info: mesh ? "Of the outline where a section cuts the surface, on the screen." : "On the screen, whatever the zoom, from edge to edge. The edges are soft (More, Edges), so a line looks thinner than this." });
  const lookCard = card(
    "luxar.look",
    "Look",
    { open: true },
    el("div", { class: "segmented", role: "group", "aria-label": "Look" }, ...buttons),
    about,
    width === null ? null : shownWhen(width, drawn),
    shownWhen(number("Brightness", "exposure", { min: -8, max: 8, step: 0.25, unit: "stops", info: "Each step of 1 doubles the light, or halves it." }), () => drawn() && !solid()),
  );

  // ---- Colour: what colours it, with the colours themselves.
  const colour = splats ? splatColour(model, name, choice, set, shownWhen) : lineColour(model, name, kind, set, syncs, shownWhen);
  const picker = el("input", { type: "color", value: style().colour, "aria-label": "One colour" });
  picker.addEventListener("input", () => set({ colour: picker.value }, false));
  picker.addEventListener("change", () => set({ colour: picker.value }));
  syncs.push(() => {
    if (picker.ownerDocument.activeElement !== picker && picker.value !== style().colour) picker.value = style().colour;
  });
  const colourCard = shownWhen(card("luxar.colour", "Colour", { open: true }, ...colour, shownWhen(picker, () => style().colourBy === "solid")), drawn);

  // ---- Everything else.
  const heading = (text: string) => el("h4", { class: "section-title" }, text);
  const auto = toggle("Even out crowded views", style().autoBrightness, (autoBrightness) => set({ autoBrightness }), { info: "Dims every line where many crowd the view, so a whole brain does not fill in, and brightens them as you zoom in." });
  syncs.push(() => auto.set(style().autoBrightness));
  const momentum = toggle("Keep turning", model.momentum, (v) => (model.momentum = v), { info: "The 3-D view goes on turning after a drag, slowing to a stop. For the whole view, not this layer alone." });
  syncs.push(() => momentum.set(model.momentum));
  const blendings: [LayerStyle["blending"], string][] = splats
    ? [
        ["emission", "Dense tissue hides what is behind"],
        ["glow", "Light added up"],
      ]
    : BLENDING_LABELS;
  const more = shownWhen(
    card(
      "luxar.more",
      "More",
      {},
      el(
        "div",
        { class: "lx-more" },
        number("Detail", "detail", { min: 0.25, max: 12, step: 0.25, unit: splats ? "M spots" : "M vertices", info: "About how much each view reads and draws, in millions: more is finer and slower." }),
        ...(splats ? [] : [heading("Sections"), slabField(model, name, syncs)]),
        heading("Light"),
        choice("How light combines", blendings, () => (splats && style().blending !== "emission" ? "glow" : style().blending), (blending) => set({ blending })),
        ...(splats ? [] : [shownWhen(auto, () => !solid()), shownWhen(number("Edges", "sharpness", { min: 0, max: 1, step: 0.05, info: "From soft (0) to hard (1). At 0.5 a line looks about two fifths as wide as its width." }), () => !solid())]),
        ...(mesh ? [shownWhen(number("Depth of glow", "glowDepth", { min: 0, max: 50, step: 0.5, unit: "%", scale: 100, info: "How far behind the nearest surface light still shows, as a share of the layer's size; 0 adds every fold up." }), () => !solid() && style().blending !== "emission")] : []),
        shownWhen(number("Hiding", "absorption", { min: 0, max: 8, step: 0.05, info: "How much what is dense hides what is behind it." }), () => style().blending === "emission"),
        shownWhen(number("Halo", "bloom", { min: 0, max: 3, step: 0.05, info: "A soft halo around the brightest parts. 0 is none." }), () => !solid()),
        shownWhen(choice("Very bright light", TONE_LABELS, () => style().toneMap, (toneMap) => set({ toneMap })), () => !solid() && !covers(style().blending)),
        heading("3-D view"),
        momentum,
      ),
    ),
    drawn,
  );
  return { cards: [lookCard, colourCard, more], sync: () => syncs.forEach((f) => f()) };
}

type Choice = <T extends string>(label: string, options: [T, string][], value: () => T, change: (v: T) => void) => HTMLElement;
type ShownWhen = <E extends HTMLElement>(e: E, when: () => boolean) => E;

/** An image's colour: its brightness through a colour map, or one colour. */
function splatColour(model: PanelModel, name: string, choice: Choice, set: (patch: Partial<LayerStyle>) => void, shownWhen: ShownWhen): Child[] {
  const style = () => model.styleOf(name);
  const shown = region((map: Colormap) => [bar(barOf(colourTable(map)), `Colour map ${map}, from dark to bright`), el("div", { class: "lx-ends" }, el("span", {}, "dark"), el("span", {}, "bright"))], { class: "stack" });
  const byValue = () => style().colourBy !== "solid";
  return [
    choice<"attribute" | "solid">("Colour by", [["attribute", "How bright the image is"], ["solid", "One colour"]], () => (byValue() ? "attribute" : "solid"), (colourBy) => set({ colourBy })),
    shownWhen(shown, () => {
      shown.update(style().colormap);
      return byValue();
    }),
    shownWhen(choice("Colour map", COLORMAP_LABELS, () => style().colormap, (colormap) => set({ colormap })), byValue),
  ];
}

/** A store's colour: what colours it, and the colours: the axes', a colour map between its values, or the layer's own. */
function lineColour(model: PanelModel, name: string, kind: SettingsKind, set: (patch: Partial<LayerStyle>, save?: boolean) => void, syncs: (() => void)[], shownWhen: ShownWhen): Child[] {
  const { ctx } = model;
  const style = () => model.styleOf(name);
  // Points have no direction: each object its own colour instead (render_gl).
  const colourBy = (): ColourBy => (kind === "points" && style().colourBy === "direction" ? "object" : style().colourBy);
  const attributes = () => model.storeInfoOf(name)?.attributes ?? [];

  let chosen: Settable<HTMLSelectElement, string> | undefined;
  const by = region((options: [ColourBy, string][]) => {
    chosen = select(options, colourBy(), (v) => set({ colourBy: v as ColourBy, attribute: v === "attribute" ? (style().attribute ?? attributes()[0]?.id) : style().attribute }), "Colour by");
    return field("Colour by", chosen);
  });
  syncs.push(() => {
    // Only what this layer has: values stored with it, a colouring of its own.
    by.update(
      COLOUR_LABELS.filter(([c]) => c === colourBy() || (c === "direction" ? kind !== "points" : c === "attribute" ? attributes().length > 0 : c === "layer" ? model.lookOf(name) !== undefined : true)).map(([c, label]) =>
        c === "direction" && kind === "mesh" ? [c, "The way the surface faces"] : c === "attribute" && kind !== "lines" ? [c, "A value stored with it"] : [c, label],
      ),
    );
    chosen?.set(colourBy());
  });

  // Direction: the three axes' colours, by name when it is known which is which.
  const axes = region(
    (words: string[]) =>
      ["x", "y", "z"].map((axis, k) => el("div", {}, bar(`linear-gradient(${rgb([0, 1, 2].map((i) => (i === k ? 1 : 0)))}, ${rgb([0, 1, 2].map((i) => (i === k ? 1 : 0)))})`, `${axis}'s colour`), el("b", {}, axis), words.length > 0 ? ` ${words[k]}` : "")),
    { class: "lx-axes", role: "note", "aria-label": "What the colours mean" },
  );
  const axesHint = el("p", { class: "hint" }, "A line between two axes mixes their colours.");

  // A value: which, its colour map, and the values at the map's ends.
  let attribute: Settable<HTMLSelectElement, string> | undefined;
  const which = region((list: [string, string][]) => {
    attribute = select(list, style().attribute ?? list[0]?.[0] ?? "", (id) => set({ attribute: id, range: undefined }), "Value");
    return field("Value", attribute);
  });
  const map = region((id: Colormap) => bar(barOf(colourTable(id)), `Colour map ${id}`));
  const apply = () => {
    const a = Number(lo.value);
    const b = Number(hi.value);
    if (lo.value !== "" && hi.value !== "" && Number.isFinite(a) && Number.isFinite(b) && a !== b) set({ range: [a, b] });
  };
  const lo = numberInput(NaN, apply, { step: "any", "aria-label": "Value at the left end" });
  const hi = numberInput(NaN, apply, { step: "any", "aria-label": "Value at the right end" });
  lo.value = hi.value = "";
  const reset = shownWhen(button("Whole range", () => set({ range: undefined }), "From the lowest to the highest value read"), () => style().range !== undefined);
  const colormap = select(COLORMAP_LABELS, style().colormap, (v) => set({ colormap: v as Colormap }), "Colour map");
  const value = el("div", { class: "stack" }, which, map, el("div", { class: "lx-ends" }, lo, reset, hi), field("Colour map", colormap));
  syncs.push(() => {
    const list = attributes();
    which.hidden = list.length === 0;
    which.update(list.map((a) => [a.id, a.name]));
    if (list.length > 0) attribute?.set(style().attribute ?? list[0].id);
    map.update(style().colormap);
    colormap.set(style().colormap);
    const r = style().range ?? model.valueRange(name);
    if (r !== undefined) {
      lo.set(+short(r[0]));
      hi.set(+short(r[1]));
    }
  });

  // As the layer: what its Vertex colour is (its Rendering tab), and those colours.
  const own = region((l: ColourByLook | null) => {
    const change = "Change it in the layer's Rendering tab, Vertex colour.";
    if (l?.by === "attribute") {
      return [
        bar(barOf(colourTable(l.colormap ?? "viridis")), `Colour map ${l.colormap ?? "viridis"}`),
        el("div", { class: "lx-ends" }, el("span", {}, l.low === undefined ? "lowest" : short(l.low)), el("span", {}, l.high === undefined ? "highest" : short(l.high))),
        el("p", { class: "hint" }, `By ${l.attribute}${l.hideOutside ? "; values outside are hidden" : ""}. ${change}`),
      ];
    }
    if (l?.by === "group" && l.group !== undefined) {
      const { shown, colours, tier } = l.group;
      const table = colours === "palette" && shown !== undefined && shown.length > 0 && shown.length <= 24 ? shown.map((g) => groupPalette(g)) : undefined;
      const steps = table?.map((c, i) => `${rgb(c)} ${(100 * i) / table.length}% ${(100 * (i + 1)) / table.length}%`).join(", ");
      return [
        steps === undefined ? null : bar(`linear-gradient(to right, ${steps})`, "The groups' colours"),
        el("p", { class: "hint" }, `By ${tier}, ${colours === "stored" ? "in the store's own colours" : "one colour a group"}${shown === undefined ? "" : `, ${shown.length} shown`}. ${change}`),
      ];
    }
    return el("p", { class: "hint" }, `The layer is coloured by segment. ${change}`);
  }, { class: "stack" });
  const objects = el("div", { class: "stack" }, bar(barOf(HUES), "The colours given"), el("p", { class: "hint" }, "One of these each, by its number: to tell neighbours apart, nothing more."));
  const segment = el("p", { class: "hint" }, "The colours the layer's Rendering and Segments tabs give.");
  const show = <E extends HTMLElement>(e: E, c: ColourBy) => shownWhen(e, () => colourBy() === c);
  syncs.push(() => {
    if (colourBy() === "direction") axes.update(axisWords(model.storeInfoOf(name), ctx.viewer.layers().find((l) => l.name === name)?.sources.join("|"), ctx.viewer.layerTransform(name)) ?? []);
    if (colourBy() === "layer") own.update(model.lookOf(name) ?? null);
  });
  return [by, show(axes, "direction"), show(axesHint, "direction"), show(value, "attribute"), show(objects, "object"), show(segment, "segment"), show(own, "layer")];
}

/**
 * The slab's thickness, in the unit that suits the layer's data (mm for a
 * brain, µm or nm for EM): drawn again when that changes.  It follows the
 * data until it is set.  Shown once the layer's store has been open (its
 * size is known), or once it is set.
 */
function slabField(model: PanelModel, name: string, syncs: (() => void)[]): HTMLElement {
  let control: Slider | undefined;
  let reset: HTMLButtonElement | undefined;
  let shown: SlabScale | undefined;
  const slab = () => model.styleOf(name).slab;
  const now = () => slab() ?? model.autoSlabOf(name);
  const part = region((scale: SlabScale | null) => {
    shown = scale ?? undefined;
    if (scale === null) return (control = reset = undefined);
    const toMm = (v: number) => v * scale.perUnit;
    control = slider(now()! / scale.perUnit, {
      min: scale.min,
      max: scale.max,
      step: scale.step,
      unit: scale.unit,
      label: "Thickness",
      unbounded: true,
      oninput: (v) => model.setStyle(name, { slab: toMm(v) }, false),
      // Kept above zero (style.readStyle).
      onchange: (v) => model.setStyle(name, { slab: toMm(v) }),
    });
    reset = button("Reset", () => model.setStyle(name, { slab: undefined }), "Follow the data's size again");
    return field("Thickness", el("div", { class: "row" }, control, reset), { info: "A section shows what lies within half this on either side of it, fainter the further away: half as bright at a fifth of it. It follows the data's size until you set it." });
  }, { "data-part": "slab" });
  syncs.push(() => {
    const auto = model.autoSlabOf(name);
    // The unit and range follow the data; before its store is open, a slab set is shown in its own.
    const mm = now();
    part.update(auto !== undefined ? slabScale(auto) : mm !== undefined ? slabScale(mm) : null);
    if (reset !== undefined) reset.hidden = slab() === undefined;
    if (control !== undefined && shown !== undefined && mm !== undefined) control.set(mm / shown.perUnit);
  });
  return part;
}
