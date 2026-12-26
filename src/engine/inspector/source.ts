/**
 * The Source, part of a dataset's card above its tabs: a layer's data
 * sources, each with its URL (completed as Neuroglancer completes it),
 * whether it loaded, its messages, which of its parts (subsources) are on,
 * and its coordinate transform as an editable table. Sources can be added
 * and removed.
 */
import { omeBase, summariseOme } from "./ome.js";
import { isOfFailure, shortFailure, whyNotLoaded } from "../../core/load_failure.js";
import {
  type CoordinateSpace,
  DataType,
  formatScaleWithUnitAsString,
  type LayerDataSource,
  type LoadedDataSubsource,
  type LoadedLayerDataSource,
  LocalDataSource,
  makeCoordinateSpace,
  MeshSource,
  MultiscaleMeshSource,
  MultiscaleVolumeChunkSource,
  parseScale,
  SkeletonSource,
  type UserLayer,
  type WatchableCoordinateSpaceTransform,
} from "../neuroglancer.js";
import { signal } from "./render.js";
import { icon, iconButton } from "../../sdk/dom.js";
import { splitAddress } from "../../sdk/format.js";
import { button, el, growingInput, messagesView, type Scope, textInput, type Watch } from "./ui.js";

/** What kind of data a subsource holds, in words. */
export function subsourceKind(subsource: any): string {
  const { volume, mesh } = subsource;
  if (volume instanceof MultiscaleVolumeChunkSource) return `${DataType[volume.dataType].toLowerCase()} volume`;
  if (mesh instanceof MeshSource) return "meshes (single resolution)";
  if (mesh instanceof MultiscaleMeshSource) return "meshes (multiresolution)";
  if (mesh instanceof SkeletonSource) return "skeletons";
  if (subsource.segmentPropertyMap !== undefined) return "segment properties";
  if (subsource.local === LocalDataSource.annotations) return "local annotations";
  if (subsource.local === LocalDataSource.equivalences) return "local segment graph";
  if (subsource.staticAnnotations !== undefined) return "default annotations";
  if (subsource.annotation !== undefined) return "annotations";
  if (subsource.singleMesh !== undefined) return "single mesh";
  if (subsource.segmentationGraph !== undefined) return "segmentation graph";
  return "";
}

export function sourceTab(scope: Scope, layer: UserLayer): HTMLElement[] {
  const list = el("div", { class: "ins-sources" });
  const cards = new Map<LayerDataSource, { element: HTMLElement; scope: Scope; focus: () => void }>();
  let focusNext: LayerDataSource | undefined;
  scope.watchSoon([signal(layer.dataSourcesChanged)], () => {
    const sources = layer.dataSources;
    for (const [source, card] of cards) {
      if (!sources.includes(source)) {
        card.scope.dispose();
        cards.delete(source);
      }
    }
    list.replaceChildren(
      ...sources.map((source, i) => {
        let card = cards.get(source);
        if (card === undefined) {
          const sub = scope.child();
          card = { scope: sub, ...sourceCard(sub, layer, source) };
          cards.set(source, card);
        }
        card.element.dataset.index = String(i + 1);
        return card.element;
      }),
    );
    if (focusNext !== undefined) {
      cards.get(focusNext)?.focus();
      focusNext = undefined;
    }
  });
  const add = button("Add a data source", () => {
    focusNext = layer.addDataSource(undefined);
  }, "Another source of data for this layer (each with its own transform)");
  // A source that did not load says so in its own card, once.
  const layerMessages = messagesView(scope, layer.messages as never, (text) => layer.dataSources.some((s) => isOfFailure(text, failureOf(s))));
  return [list, el("div", { class: "ins-actions" }, add), layerMessages];
}

/** Why a source did not load, in Neuroglancer's words; undefined when it loaded or is loading. */
function failureOf(source: LayerDataSource): string | undefined {
  const error = source.loadState?.error as Error | undefined;
  return error === undefined ? undefined : (error.message ?? String(error));
}

function sourceCard(scope: Scope, layer: UserLayer, source: LayerDataSource): { element: HTMLElement; focus: () => void } {
  const element = el("section", { class: "ins-section ins-source" });
  const url = urlField(scope, layer, source);
  const status = el("p", { class: "ins-note" });
  const body = el("div", { class: "ins-source-body" });
  const remove = button("Remove", () => {
    source.spec = { ...source.spec, url: "" };
  }, "Remove this data source from the layer", "outline ins-remove");
  element.append(el("div", { class: "ins-section-head" }, el("h4", { class: "ins-section-title" }, "Data source"), el("div", { class: "ins-head-tools" }, remove)), url.element, status, messagesView(scope, source.messages as never, (text) => isOfFailure(text, failureOf(source))), body);

  let loadedFor: unknown = null;
  let loadedScope: Scope | undefined;
  scope.watchSoon([signal(source.changed), signal(layer.dataSourcesChanged)], () => {
    remove.hidden = layer.dataSources.length < 2;
    url.sync();
    const state = source.loadState;
    if (state === loadedFor) return;
    loadedFor = state;
    loadedScope?.dispose();
    loadedScope = undefined;
    body.replaceChildren();
    if (source.spec.url === "") {
      status.textContent = "Paste a data URL above.";
      return;
    }
    if (state === undefined) {
      status.textContent = "Loading…";
      return;
    }
    if (state.error !== undefined) {
      status.textContent = "";
      const message = failureOf(source)!;
      const why = el("p", { class: "ins-message sev-2", role: "status" }, shortFailure(message));
      body.append(why);
      if (shortFailure(message) !== message) body.append(el("details", { class: "ins-details" }, el("summary", {}, "Details"), el("p", { class: "ins-message" }, message)));
      void whyNotLoaded(source.spec.url, message).then((text) => {
        if (text !== undefined && loadedFor === state) why.textContent = text;
      });
      return;
    }
    status.textContent = "";
    loadedScope = scope.child();
    // Parts, transform, the image's coordinate systems and levels: rarely changed, so folded away.
    const details = el("details", { class: "ins-details" }, el("summary", {}, "Details"), ...loadedSource(loadedScope, state as LoadedLayerDataSource));
    const base = omeBase(source.spec.url);
    if (base !== undefined) details.append(omeSection(base));
    body.append(details);
  });
  return { element, focus: () => url.input.focus() };
}

/**
 * The image's own coordinate systems and transforms, as its OME-Zarr
 * metadata gives them (ome.ts): what Neuroglancer folds into the one
 * transform above.  Read once, when the source loads.
 */
function omeSection(base: string): HTMLElement {
  const host = el("div", { class: "ins-ome" });
  void (async () => {
    const read = async (key: string) => {
      const response = await fetch(`${base}/${key}`);
      return response.ok ? response.json() : undefined;
    };
    const attributes = (await read("zarr.json").catch(() => undefined))?.attributes ?? (await read(".zattrs").catch(() => undefined));
    const s = attributes === undefined ? undefined : summariseOme(attributes);
    if (s === undefined) return;
    const rows = (items: [string, string][]) => el("div", { class: "ins-ome-rows" }, ...items.flatMap(([k, v]) => [el("span", { class: "ins-label" }, k), el("span", { class: "ins-ome-value" }, v)]));
    host.append(
      el("h5", { class: "ins-subhead" }, `OME-Zarr ${s.version}: coordinate systems`),
      rows(s.systems.map((c) => [c.name, c.axes])),
      ...(s.transforms.length ? [el("h5", { class: "ins-subhead" }, "Transforms between them"), rows(s.transforms.map((x) => [`${x.from} → ${x.to}`, x.what]))] : []),
      el("h5", { class: "ins-subhead" }, `Levels (${s.levels.length})`),
      rows(s.levels.map((l) => [l.path, l.what || "none"])),
    );
  })();
  return host;
}

/** The URL box, with Neuroglancer's completions (schemes, buckets, paths) as a list under it. */
function urlField(scope: Scope, layer: UserLayer, source: LayerDataSource) {
  const commit = (value: string) => {
    const existing = source.spec;
    if (value !== "" && value === existing.url) return;
    source.spec = { ...existing, url: value, setManually: true } as never;
  };
  // The whole address while it is edited, growing to show all of it.
  const input = growingInput(source.spec.url, commit, { class: "text-input mono ins-grow", placeholder: "Data source URL, e.g. zarr://https://…", "aria-label": "Data source URL" });
  const line = sourceLine(source.spec.url, () => {
    edit(true);
    input.focus();
    input.select();
  });
  // Not edited, it is one line; empty (a new source), the box itself.
  const edit = (on: boolean) => {
    const editing = on || source.spec.url === "";
    line.element.hidden = editing;
    input.hidden = !editing;
  };
  // Left with Enter or Escape, the keyboard goes back to the line.
  let byKey = false;
  input.addEventListener("keydown", (e) => (byKey = e.key === "Enter" || e.key === "Escape"));
  input.addEventListener("blur", () =>
    setTimeout(() => {
      edit(false);
      if (byKey && !line.element.hidden) line.element.querySelector<HTMLElement>(".source-edit")?.focus();
      byKey = false;
    }),
  );
  const menu = el("ul", { class: "ins-completions", role: "listbox" });
  menu.hidden = true;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const registry = (layer.manager as any).dataSourceProviderRegistry;
  const complete = () => {
    controller?.abort();
    const value = input.value;
    const own = (controller = new AbortController());
    registry
      .completeUrl({ url: value, signal: own.signal })
      .then((result: { offset: number; completions: { value: string; description?: string }[] }) => {
        if (own.signal.aborted || document.activeElement !== input) return;
        const items = result.completions.slice(0, 60);
        menu.hidden = items.length === 0;
        menu.replaceChildren(
          ...items.map((c) =>
            el(
              "li",
              {
                class: "ins-completion",
                role: "option",
                onmousedown: (e: MouseEvent) => {
                  e.preventDefault();
                  input.value = value.slice(0, result.offset) + c.value;
                  input.dispatchEvent(new Event("input"));
                  input.focus();
                  complete();
                },
              },
              el("span", {}, c.value),
              c.description ? el("span", { class: "ins-faint" }, c.description) : null,
            ),
          ),
        );
      })
      .catch(() => (menu.hidden = true));
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(complete, 150);
  });
  input.addEventListener("focus", complete);
  input.addEventListener("blur", () => {
    controller?.abort();
    menu.hidden = true;
  });
  scope.add(() => {
    controller?.abort();
    clearTimeout(timer);
  });
  edit(false);
  return {
    element: el("div", { class: "ins-url-field" }, line.element, input, menu),
    input: {
      focus: () => {
        edit(true);
        input.focus();
      },
    },
    sync: () => {
      if (document.activeElement === input) return;
      (input as unknown as { setValue(v: string): void }).setValue(source.spec.url);
      line.set(source.spec.url);
      edit(false);
    },
  };
}

/**
 * A source, compact: the end of its path (the store's name) on one line,
 * under it where it is (schemes and host, quiet) and the path between, cut
 * short at its start; a button to copy the whole address and one to edit
 * it (as a click on the text does).  The whole address is its tooltip.
 */
function sourceLine(url: string, onEdit: () => void): { element: HTMLElement; set(url: string): void } {
  const name = el("span", { class: "source-name" });
  const where = el("span", { class: "source-where" });
  const path = el("span", { class: "source-path" });
  // A click on the text edits it; from the keyboard, the Edit button does.
  const text = el("div", { class: "source-text", onclick: onEdit }, name, el("span", { class: "source-at" }, where, path));
  let current = url;
  const copy = iconButton("copy", "Copy the address", () => {
    void navigator.clipboard?.writeText(current).then(
      () => {
        copy.replaceChildren(icon("check"));
        setTimeout(() => copy.replaceChildren(icon("copy")), 1200);
      },
      () => {},
    );
  });
  const editButton = iconButton("edit", "Edit the address", onEdit, { class: "btn icon source-edit" });
  const set = (u: string) => {
    current = u;
    const parts = splitAddress(u);
    name.textContent = parts.name;
    where.textContent = parts.where;
    // Cut short at its start (right to left), the marks keeping the slashes where they are.
    path.textContent = parts.path === "" ? "" : `\u200e${parts.path}\u200e`;
    text.title = u;
  };
  set(url);
  return { element: el("div", { class: "source-line" }, text, copy, editButton), set };
}

function loadedSource(scope: Scope, loaded: LoadedLayerDataSource): HTMLElement[] {
  const enabledChanged = signal(loaded.enabledSubsourcesChanged);
  const defaults = el("input", { type: "checkbox", class: "ins-check" }) as HTMLInputElement;
  defaults.addEventListener("change", () => {
    if (loaded.enableDefaultSubsources === defaults.checked) return;
    loaded.enableDefaultSubsources = defaults.checked;
    if (defaults.checked) for (const s of loaded.subsources) s.enabled = s.subsourceEntry.default;
    loaded.enabledSubsourcesChanged.dispatch();
  });
  scope.watch(enabledChanged, () => (defaults.checked = loaded.enableDefaultSubsources));
  const parts = el(
    "div",
    { class: "ins-subsources" },
    el("label", { class: "ins-row ins-check-row", title: "The source's own choice of which parts to show" }, defaults, el("span", { class: "ins-label" }, "Default parts")),
    ...loaded.subsources.map((s) => subsourceRow(scope, loaded, s)),
  );
  return [el("h5", { class: "ins-subhead" }, "Parts"), parts, el("h5", { class: "ins-subhead" }, "Transform"), transformTable(scope, loaded.transform)];
}

function subsourceRow(scope: Scope, loaded: LoadedLayerDataSource, s: LoadedDataSubsource): HTMLElement {
  const box = el("input", { type: "checkbox", class: "ins-check" }) as HTMLInputElement;
  box.addEventListener("change", () => {
    if (s.enabled === box.checked) return;
    s.enabled = box.checked;
    loaded.enableDefaultSubsources = false;
    loaded.enabledSubsourcesChanged.dispatch();
  });
  const active = el("span", { class: "ins-dot" });
  scope.watch([signal(loaded.enabledSubsourcesChanged), signal(loaded.activatedSubsourcesChanged)], () => {
    box.checked = s.enabled;
    active.classList.toggle("on", s.activated !== undefined);
    active.title = s.activated !== undefined ? "In use" : s.enabled ? "On, not in use by this layer type" : "Off";
  });
  return el(
    "div",
    { class: "ins-subsource" },
    el("label", { class: "ins-row ins-check-row" }, box, active, el("code", { class: "ins-id" }, s.subsourceEntry.id || "default"), el("span", { class: "ins-faint" }, subsourceKind(s.subsourceEntry.subsource))),
    messagesView(scope, s.messages as never),
  );
}

// --------------------------------------------------------------- transform

/** A scale with its unit, e.g. "1 mm" (Neuroglancer writes 1 mm as "mm"). */
function scaleText(scale: number, unit: string, precision: number): string {
  const text = formatScaleWithUnitAsString(scale, unit, { precision });
  return /^[a-zµ]/i.test(text) ? `1 ${text}` : text;
}

function fmt(v: number): string {
  if (Number.isInteger(v)) return String(v);
  return Number(v.toPrecision(6)).toString();
}

function boundsText(space: CoordinateSpace, i: number): string {
  const lo = space.bounds.lowerBounds[i];
  const hi = space.bounds.upperBounds[i];
  if (!Number.isFinite(lo) && !Number.isFinite(hi)) return "";
  return `[${fmt(lo)}, ${fmt(hi)})`;
}

/**
 * The source-to-layer transform: one row per output dimension (its name,
 * which may end in ' for a local or ^ for a channel dimension, and its
 * scale), one column per source dimension, and a translation column.
 */
export function transformTable(scope: Scope, t: WatchableCoordinateSpaceTransform): HTMLElement {
  const host = el("div", { class: "ins-transform" });
  const identity = () => {
    const stride = t.value.rank + 1;
    return Float64Array.from({ length: stride * stride }, (_, k) => (k % stride === Math.floor(k / stride) ? 1 : 0));
  };
  const toIdentity = button("Reset to identity", () => (t.transform = identity()), "Identity matrix and no offset; names and scales stay");
  const toDefault = button("Reset to the source's own", () => t.reset(), "The transform, names and scales the source itself gives");
  const editing = () => host.contains(document.activeElement);
  const render = () => {
    if (editing()) return;
    const value = t.value;
    const { rank, inputSpace, outputSpace, transform } = value;
    const stride = rank + 1;
    const cells: HTMLElement[] = [];
    cells.push(el("div", { class: "ins-tx-corner" }, "out \\ in"));
    for (let j = 0; j < rank; ++j) {
      cells.push(
        el(
          "div",
          { class: "ins-tx-in", title: boundsText(inputSpace, j) ? `Source bounds ${boundsText(inputSpace, j)}` : undefined },
          el("span", { class: "ins-tx-name" }, inputSpace.names[j] || `${j}`),
          el("span", { class: "ins-faint" }, scaleText(inputSpace.scales[j], inputSpace.units[j], 2)),
          el("span", { class: "ins-faint ins-tx-bounds" }, boundsText(inputSpace, j)),
        ),
      );
    }
    cells.push(el("div", { class: "ins-tx-in" }, el("span", { class: "ins-tx-name" }, "offset")));
    for (let i = 0; i < rank; ++i) {
      const name = textInput(outputSpace.names[i], (v) => setOutput(t, i, { name: v.trim() }), { class: "text-input ins-tx-cell", "aria-label": `Name of output dimension ${i + 1}` });
      const scale = textInput(scaleText(outputSpace.scales[i], outputSpace.units[i], 6), (v) => setOutput(t, i, { scale: v.replace(/\s+/g, "") }), {
        class: "text-input ins-tx-cell",
        "aria-label": `Scale of ${outputSpace.names[i]}`,
      });
      cells.push(el("div", { class: "ins-tx-out" }, name, scale));
      for (let j = 0; j <= rank; ++j) {
        const k = j * stride + i;
        cells.push(
          textInput(fmt(transform[k]), (v) => {
            const n = Number(v);
            if (!Number.isFinite(n)) return render();
            const next = Float64Array.from(t.value.transform);
            next[k] = n;
            t.transform = next;
          }, { class: "text-input mono num ins-tx-cell", "aria-label": `${outputSpace.names[i]} from ${j < rank ? inputSpace.names[j] : "offset"}` }),
        );
      }
    }
    const grid = el("div", { class: "ins-tx-grid" }, ...cells);
    // A column per input dimension and one for the offset (styles.css, .ins-tx-grid[data-cols]).
    grid.dataset.cols = String(Math.min(rank + 1, 8));
    const id = identity();
    toIdentity.hidden = transform.length === id.length && transform.every((v, k) => v === id[k]);
    toDefault.hidden = t.spec === undefined;
    host.replaceChildren(grid, el("div", { class: "ins-actions" }, toIdentity, toDefault));
  };
  host.addEventListener("focusout", () => setTimeout(() => !editing() && render(), 0));
  scope.watch(t as unknown as Watch<unknown>, render);
  return host;
}

/** Renames or rescales one output dimension. */
function setOutput(t: WatchableCoordinateSpaceTransform, i: number, change: { name?: string; scale?: string }): void {
  const space = t.outputSpace.value;
  const names = [...space.names];
  const scales = Float64Array.from(space.scales);
  const units = [...space.units];
  const timestamps = [...space.timestamps];
  if (change.name !== undefined) {
    if (change.name === "" || names.some((n, k) => k !== i && n === change.name)) return void (t.outputSpace.value = space);
    names[i] = change.name;
  }
  if (change.scale !== undefined) {
    const parsed = parseScale(change.scale);
    if (parsed === undefined) return void (t.outputSpace.value = space);
    scales[i] = parsed.scale;
    units[i] = parsed.unit;
  }
  timestamps[i] = Date.now();
  t.outputSpace.value = makeCoordinateSpace({ ...space, names, scales, units, timestamps, ids: space.ids, boundingBoxes: space.boundingBoxes } as never);
}
