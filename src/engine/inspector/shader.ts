/**
 * A layer's shader, in the inspector: its code (Neuroglancer's GLSL editor,
 * as a component), compile and parse errors as text, the values the shader
 * can read, and its `#uicontrol`s as native controls. Contrast and
 * transfer-function controls keep Neuroglancer's histogram editors.
 */
import {
  channelInvlerpLayerControl,
  getShaderSelectOptionLabel,
  propertyInvlerpLayerControl,
  type RefCounted,
  ShaderCodeWidget,
  type ShaderControlState,
  transferFunctionLayerControl,
  type UserLayer,
} from "../neuroglancer.js";
import { colormapOf, colormapSamples } from "../colormaps.js";
import { button, checkbox, colour, el, embed, type Scope, select, slider, type Watch } from "./ui.js";

export interface ShaderModels {
  /** The heading; "Shader" when there is only one. */
  title?: string;
  fragmentMain: Watch<string>;
  shaderError: Watch<unknown>;
  shaderControlState: ShaderControlState;
  /** Whether the code is shown (the layer's `codeVisible`). */
  codeVisible?: Watch<boolean>;
  /** Whether controls the compiled shader does not use are hidden. */
  hideInactive?: Watch<boolean>;
  legendShaderOptions?: unknown;
  /** Documentation for this kind of shader. */
  help: string;
  /** Per-object values the shader can read, by name and type. */
  properties?: () => { name: string; type: string; range?: string }[];
  propertiesChanged?: Watch<unknown>[];
  /** Controls shown elsewhere (not in the list of the shader's controls). */
  skipControls?: string[];
  /** Rows shown above the code (an image layer's colour map). */
  rows?: HTMLElement[];
}

/** The error text of a compile, link or `#uicontrol` parse failure. */
export function shaderErrorText(error: unknown): string | undefined {
  if (error == null) return undefined;
  const e = error as { errorMessages?: { line: number; message: string }[]; log?: string; message?: string };
  if (Array.isArray(e.errorMessages) && e.errorMessages.length > 0) {
    return e.errorMessages.map((m) => (m.line >= 0 ? `line ${m.line + 1}: ${m.message}` : m.message)).join("\n");
  }
  return e.log ?? e.message ?? String(error);
}

export function shaderSection(scope: Scope, layer: UserLayer, m: ShaderModels): HTMLElement {
  const root = el("section", { class: "ins-section ins-shader" });
  const code = new ShaderCodeWidget({
    fragment: m.fragmentMain as never,
    shaderError: m.shaderError as never,
    shaderControlState: m.shaderControlState,
  });
  scope.ng.registerDisposer(code);
  // Tab moves on, as from every other field, and does not change the code: Ctrl+] and Ctrl+[ indent (⌘ on a Mac).
  code.textEditor?.setOption("extraKeys", { Tab: false, "Shift-Tab": false });
  const editor = embed(code.element, "ins-code");
  // The editor may be gone by the next frame (the inspector closed or moved on).
  const refresh = () => requestAnimationFrame(() => code.textEditor?.refresh());

  const head = el("div", { class: "ins-section-head" }, el("h4", { class: "ins-section-title" }, m.title ?? "Shader"));
  const tools = el("div", { class: "ins-head-tools" });
  if (m.codeVisible !== undefined) {
    const visible = m.codeVisible;
    const toggle = button("Code", () => (visible.value = !visible.value), "Show or hide the shader code");
    scope.watch(visible, () => {
      toggle.setAttribute("aria-pressed", String(visible.value));
      editor.hidden = !visible.value;
      if (visible.value) refresh();
    });
    tools.append(toggle);
  }
  const tall = button("Taller", () => {
    editor.classList.toggle("tall");
    tall.setAttribute("aria-pressed", String(editor.classList.contains("tall")));
    refresh();
  }, "A taller editor");
  tools.append(tall, el("a", { class: "btn outline", href: m.help, target: "_blank", rel: "noopener", title: "Neuroglancer's documentation for this shader" }, "Docs"));
  head.append(tools);

  // What the shader can read.
  const props = el("div", { class: "ins-props" });
  if (m.properties !== undefined) {
    const list = m.properties;
    scope.watch(m.propertiesChanged ?? [], () => {
      const items = list();
      props.hidden = items.length === 0;
      props.replaceChildren(
        el("span", { class: "ins-props-label" }, "Values:"),
        ...items.map((p) => el("code", { class: "ins-prop", title: p.range }, `${p.type} ${p.name}`)),
      );
    });
  } else props.hidden = true;

  // Errors, as text under the code.
  const errors = el("pre", { class: "ins-error" });
  const parseErrors = m.shaderControlState.parseErrors as unknown as Watch<{ line: number; message: string }[]>;
  scope.watch([m.shaderError, parseErrors], () => {
    const lines = [
      ...parseErrors.value.map((e) => (e.line >= 0 ? `line ${e.line + 1}: ${e.message}` : e.message)),
      shaderErrorText(m.shaderError.value),
    ].filter((x): x is string => x !== undefined);
    errors.hidden = lines.length === 0;
    errors.textContent = lines.join("\n");
  });

  // The controls (contrast, colour) above the code: what is changed most shows without scrolling.
  root.append(head, ...(m.rows ?? []), shaderControls(scope, layer, m), props, editor, errors);
  refresh();
  return root;
}

/** The shader's `#uicontrol`s, rebuilt when the shader's set of controls changes. */
function shaderControls(scope: Scope, layer: UserLayer, m: ShaderModels): HTMLElement {
  const state = m.shaderControlState;
  const host = el("div", { class: "ins-controls" });
  const list = el("div", { class: "ins-control-list" });
  const hiddenCount = el("span", { class: "ins-faint" });
  const hideRow =
    m.hideInactive !== undefined
      ? el(
          "label",
          { class: "ins-row ins-check-row", title: "Hide controls the compiled shader does not use (for example inside a branch that is off)." },
          checkbox(scope, m.hideInactive),
          el("span", { class: "ins-label" }, "Hide inactive controls "),
          hiddenCount,
        )
      : null;
  if (hideRow) host.append(hideRow);
  host.append(list);

  let built: Scope | undefined;
  const active = state.activeControls.hint as unknown as Watch<Set<string>>;
  const rebuild = () => {
    built?.dispose();
    const sub = (built = scope.child());
    const rows: HTMLElement[] = [];
    let hidden = 0;
    const entries = [...state.state];
    for (const [name, controlState] of entries) {
      if (m.skipControls?.includes(name)) continue;
      if (m.hideInactive?.value && !active.value.has(name)) {
        hidden++;
        continue;
      }
      rows.push(controlRow(sub, layer, m, name, controlState, entries));
    }
    hiddenCount.textContent = hidden > 0 ? `(${hidden} hidden)` : "";
    list.replaceChildren(...rows);
    host.hidden = entries.length === 0;
  };
  scope.watchSoon([state.controls as unknown as Watch<unknown>, active, ...(m.hideInactive ? [m.hideInactive] : [])], rebuild);
  return host;
}

type ControlEntry = [string, { control: any; trackable: any }];

function controlRow(scope: Scope, layer: UserLayer, m: ShaderModels, name: string, controlState: ControlEntry[1], all: ControlEntry[]): HTMLElement {
  const { control, trackable } = controlState;
  const label = el("span", { class: "ins-label" }, name);
  const wrap = (body: Node, wide = false) => el("div", { class: `ins-row${wide ? " ins-wide" : ""}` }, label, el("div", { class: "ins-control" }, body));
  switch (control.type) {
    case "slider":
      return wrap(slider(scope, trackable, { min: control.min, max: control.max, step: control.step }));
    case "checkbox":
      return wrap(checkbox(scope, trackable));
    case "color":
      return wrap(colour(scope, trackable));
    case "select":
      return wrap(
        select(
          scope,
          control.options.map((o: { value: unknown }) => ({ value: o.value, label: getShaderSelectOptionLabel(o as never) })),
          () => trackable.value,
          (v) => (trackable.value = v),
          [trackable],
        ),
      );
    case "property":
      return wrap(propertySelect(scope, control.segmentProperties, trackable));
  }
  // Histogram editors: Neuroglancer's own, as components.
  const histogramIndex = (() => {
    const imageLike = (t: string) => t === "imageInvlerp" || t === "transferFunction";
    const same = (t: string) => (control.type === "propertyInvlerp" ? t === "propertyInvlerp" : imageLike(t));
    let index = 0;
    for (const [other, { control: c }] of all) {
      if (other === name) break;
      if (same(c.type)) index++;
    }
    return index;
  })();
  const state = m.shaderControlState;
  let factory: { makeControl: (layer: never, context: RefCounted, options: never) => { controlElement: HTMLElement } } | undefined;
  if (control.type === "imageInvlerp") {
    factory = channelInvlerpLayerControl(() => ({
      dataType: control.dataType,
      defaultChannel: control.default.channel,
      watchableValue: trackable,
      channelCoordinateSpaceCombiner: state.channelCoordinateSpaceCombiner,
      histogramSpecifications: state.histogramSpecifications,
      histogramIndex,
      legendShaderOptions: m.legendShaderOptions as never,
    })) as never;
  } else if (control.type === "propertyInvlerp") {
    factory = propertyInvlerpLayerControl(() => ({
      properties: control.properties,
      values: control.values,
      watchableValue: trackable,
      histogramSpecifications: state.histogramSpecifications,
      histogramIndex,
      legendShaderOptions: m.legendShaderOptions as never,
    })) as never;
  } else if (control.type === "transferFunction") {
    factory = transferFunctionLayerControl(() => ({
      dataType: control.dataType,
      watchableValue: trackable,
      channelCoordinateSpaceCombiner: state.channelCoordinateSpaceCombiner,
      defaultChannel: control.default.channel,
      histogramSpecifications: state.histogramSpecifications,
      histogramIndex,
    })) as never;
  }
  if (factory === undefined) return wrap(el("span", { class: "ins-faint" }, `(${control.type})`));
  // Neuroglancer puts the channel picker (multi-channel contrast and
  // transfer functions) or the property picker (property contrast) in the
  // label container: shown beside the control's name.
  const pickers = el("div", { class: "ins-pickers" });
  const made = factory.makeControl(layer as never, scope.ng, {
    labelContainer: pickers,
    labelTextContainer: el("div"),
    display: layer.manager.root.display,
    visibility: scope.visibility,
  } as never) as { controlElement: HTMLElement; control?: unknown };
  const host = embed(made.controlElement, "ins-histogram");
  if (control.type === "imageInvlerp" || control.type === "propertyInvlerp") {
    contrastRamp(scope, host, trackable, m.fragmentMain);
    rangePreset(scope, made.controlElement, made.control, trackable);
  }
  return el("div", { class: "ins-row ins-wide" }, el("div", { class: "ins-label-with-pickers" }, label, pickers), host);
}

/** Which of the segments' properties a control stands for. */
function propertySelect(scope: Scope, properties: { tags: string[]; numericalProperties: Map<string, unknown>; stringProperties: string[] }, chosen: Watch<{ type: string; id: string } | undefined>): HTMLElement {
  const of = (type: string, ids: Iterable<string>) => Array.from(ids, (id) => ({ value: JSON.stringify([type, id]), label: id }));
  const options = [...of("tag", properties.tags), ...of("numerical", properties.numericalProperties.keys()), ...of("string", properties.stringProperties)];
  if (options.length === 0) return el("span", { class: "ins-faint" }, "The segments have no such property.");
  return select(
    scope,
    options,
    () => (chosen.value === undefined ? "" : JSON.stringify([chosen.value.type, chosen.value.id])),
    (v) => {
      const [type, id] = JSON.parse(v) as [string, string];
      chosen.value = { type, id };
    },
    [chosen],
  );
}

/** An invlerp's range and window, as Neuroglancer keeps them (numbers, or big integers for 64-bit data). */
interface InvlerpValue {
  range?: readonly [unknown, unknown];
  window: readonly [unknown, unknown];
}

const sameInterval = (a: readonly [unknown, unknown] | null | undefined, b: readonly [unknown, unknown] | null | undefined) =>
  a != null && b != null && String(a[0]) === String(b[0]) && String(a[1]) === String(b[1]);

/**
 * The contrast editor's colour bar, drawn in CSS: Neuroglancer draws it with
 * WebGL into the views' canvas, which the left column is not over.  The
 * shader's colour map (a known one: ../colormaps.ts) across the range, within
 * the window, as Neuroglancer's bar shows it; for a shader of its own, no bar.
 */
function contrastRamp(scope: Scope, host: HTMLElement, trackable: Watch<InvlerpValue>, shader: Watch<string>): void {
  scope.watch([trackable, shader], () => {
    const id = colormapOf(shader.value);
    const samples = id === undefined ? undefined : colormapSamples(id, 16);
    const { range, window } = trackable.value;
    host.classList.toggle("no-ramp", samples === undefined || range === undefined);
    if (samples === undefined || range === undefined) return host.style.removeProperty("--ins-ramp");
    const [w0, w1] = [Number(window[0]), Number(window[1])];
    const at = (v: unknown) => (w1 === w0 ? 0 : ((Number(v) - w0) / (w1 - w0)) * 100);
    let stops = samples.map((c, i) => ({ colour: `rgb(${c.map((v) => Math.round(v * 255)).join(" ")})`, at: at(range[0]) + ((at(range[1]) - at(range[0])) * i) / (samples.length - 1) }));
    // A range turned round (high to low) runs the map the other way.
    if (stops[0].at > stops[stops.length - 1].at) stops = stops.reverse();
    host.style.setProperty("--ins-ramp", `linear-gradient(90deg, ${stops.map((s) => `${s.colour} ${s.at.toFixed(2)}%`).join(", ")})`);
  });
}

/**
 * Min-Max, 1-99% and 5-95% as one segmented control, the one that applies
 * pressed: the preset last computed by this editor's range finder, while the
 * range is still the one it found (moved by hand, or set by a link, none is).
 * Neuroglancer's range finder keeps which percentiles it last used and what
 * it found; a new editor (the inspector drawn again) knows of none.
 */
function rangePreset(scope: Scope, element: HTMLElement, control: unknown, trackable: Watch<InvlerpValue>): void {
  interface Finder {
    autoRangeData?: { inputPercentileBounds: [number, number]; autoComputeInProgress: boolean; finishedLerpRange: readonly [unknown, unknown] | null };
  }
  const c = control as { autoRangeFinder?: Finder; invlerpWidget?: { autoRangeFinder?: Finder } } | undefined;
  const presets = [
    [0, 1],
    [0.01, 0.99],
    [0.05, 0.95],
  ];
  const update = () => {
    const data = (c?.autoRangeFinder ?? c?.invlerpWidget?.autoRangeFinder)?.autoRangeData;
    const applies =
      data !== undefined && !data.autoComputeInProgress && sameInterval(data.finishedLerpRange, trackable.value.range)
        ? presets.findIndex(([lo, hi]) => data.inputPercentileBounds[0] === lo && data.inputPercentileBounds[1] === hi)
        : -1;
    element.querySelectorAll(".neuroglancer-invlerp-range-finder-button").forEach((b, i) => b.setAttribute("aria-pressed", String(i === applies)));
  };
  // The range finder sets the range a few times while it searches, the last once it has finished: seen again a frame on.
  scope.watch(trackable, () => {
    update();
    requestAnimationFrame(() => !scope.disposed && update());
  });
}
