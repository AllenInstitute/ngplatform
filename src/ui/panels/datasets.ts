/**
 * The Layers panel: what the active scene shows.
 *
 * One card per dataset: a row with its visibility, load state and where it
 * is (a dataset shown through several layers lists them beneath it), and,
 * opened, the card grown to hold the dataset's settings: its source, then
 * its layer's tabs (Rendering, Annotations…; ./layer.ts), inside the one
 * box with its row.  Selecting a dataset opens its card; clicking the
 * selected one again, or its arrow, opens and closes it, and several may be
 * open.  Datasets that other
 * scenes show are offered in the Open sheet and the Add a dataset sheet,
 * not here.  Tools are not recommended here (the Plugins panel lists them).
 *
 * Each row is drawn again only when what it shows changes (not on every
 * move of the views, and not when another dataset changes), and the
 * control that had the keyboard keeps it.
 */
import { changeType, otherType } from "../as_labels.js";
import { shortFailure } from "../../core/load_failure.js";
import { told } from "../../sdk/data_problems.js";
import { DERIVED_LOCAL } from "../../core/workspace.js";
import { evaluateWhen } from "../../core/when.js";
import type { LayerInfo } from "../../engine/engine.js";
import { checkbox, emptyState, type OnOff } from "../../sdk/dom.js";
import { clear, h, iconButton } from "../dom.js";
import { promptDialog, showMenu } from "../overlays.js";
import type { Workbench } from "../workbench.js";
import { sourceName } from "./format.js";
import { datasetBody } from "./layer.js";
import { canExport } from "../exportable.js";
import { buildOverview, clearOverview, overviewUrl } from "../overview.js";

/** A tick box that shows or hides a dataset or a view, drawn as Neuroglancer's eye; a click on it does not select its row. */
function visibility(label: string, visible: boolean, onChange: (value: boolean) => void): OnOff {
  const box = checkbox(label, visible, onChange, { hideLabel: true });
  box.addEventListener("click", (e) => e.stopPropagation());
  return box;
}

/** The mark of a dataset's or a view's load state, after its name: none when ready, a turning ring loading, a red triangle failed (its error on hover). */
type Status = { state: "ok" | "busy" | "err" | "look" | "put-right"; text: string; source?: string };

/** What the layers of a dataset are at, and what is wrong with their data (`wb.data`): the more serious of the two. */
function statusOf(wb: Pick<Workbench, "data">, layers: LayerInfo[]): Status {
  const source = layers[0]?.sources[0];
  const [first, ...more] = wb.data.of(source).filter((p) => told(p).level !== "note");
  const about = first === undefined ? undefined : { level: told(first).level, text: `${told(first).what}${more.length > 0 ? ` And ${more.length} more.` : ""}`, source };
  const error = layers.find((l) => l.error !== undefined)?.error;
  if (error !== undefined) return about?.level === "stopped" || about?.level === "missing" ? { state: "err", text: about.text, source } : { state: "err", text: shortFailure(error) };
  if (!layers.every((l) => l.ready)) return { state: "busy", text: "Loading" };
  if (about === undefined) return { state: "ok", text: "Ready" };
  return { state: about.level === "stopped" || about.level === "missing" ? "err" : about.level === "unsure" ? "look" : "put-right", text: about.text, source };
}

/** Its mark; for a problem with the data, one that opens what is known of it. */
const statusDot = (wb: Pick<Workbench, "showData">, { state, text, source }: Status) =>
  source === undefined
    ? h("span", { class: `dot ${state}`, title: text })
    : h("button", {
        class: `dot ${state}`,
        type: "button",
        title: `${text} Click for more.`,
        "aria-label": `About its data: ${text}`,
        onclick: (e: Event) => {
          e.stopPropagation();
          wb.showData(source);
        },
        onkeydown: (e: Event) => e.stopPropagation(),
      });

/** A dataset's source URL, whether stored as a string or as Neuroglancer's {url, …}. */
function sourceText(source: unknown): string {
  if (typeof source === "string") return source;
  const first = Array.isArray(source) ? source[0] : source;
  if (typeof first === "string") return first;
  const url = (first as { url?: unknown } | undefined)?.url;
  return typeof url === "string" ? url : "";
}

/** A dataset's row in the list, and its views when it is shown through several layers. */
interface Row {
  id: string;
  name: string;
  visible: boolean;
  selected: boolean;
  /** Its card is open (its settings shown). */
  expanded: boolean;
  status: Status;
  where: string;
  url: string;
  sub: string;
  /** Its (first) layer's number in the scene, as Neuroglancer numbers layers (1, 2, … in draw order). */
  number: number | undefined;
  /** What kind of data its layer shows ("image", "segmentation", "vectors", …), with "local" before it for data on this computer. */
  kind: string;
  views: { name: string; number: number | undefined; visible: boolean; selected: boolean; status: Status; kind: string }[];
}

/**
 * The kind of data a layer shows, as its tag on the row: Neuroglancer's
 * layer type, "vectors" for a Zarr Vectors store; nothing for a layer not
 * yet typed.
 */
export function layerKind(layer: Pick<LayerInfo, "type" | "sources"> | undefined): string {
  if (layer === undefined) return "";
  // Its format named (`|zarr-vectors:`, `zarr-vectors://`) or a store's folder (`….zarrvectors/`), not a
  // bucket or folder that merely has the word in its name.
  if (layer.sources.some((s) => /\|zarr-vectors:|^zarr-vectors:\/\/|\.zarrvectors\/?(\||$)/i.test(s))) return "vectors";
  return layer.type === "new" || layer.type === "auto" ? "" : layer.type;
}

/** A row's tag: the layer's kind, after "local" for data on this computer. */
const kindTag = (where: string, kind: string) => [where.toLowerCase(), kind].filter(Boolean).join(" ");

/** A layer's number, as Neuroglancer's layer bar shows it: a small square, white while the layer is shown. */
const layerChip = (n: number | undefined) => (n === undefined ? null : h("span", { class: "layer-chip", "aria-hidden": "true" }, String(n)));

/** The Add menu: a dataset by URL, local data, or a new annotation layer. */
export function renderDatasetsPanel(host: HTMLElement, wb: Workbench): () => void {
  const { store, engine } = wb;
  /** "Local" for data on this computer; nothing for data from the web. */
  const where = (url: string) => (wb.localData.parse(url.replace(/^[a-z0-9+]+:\/\/(?=https?:)/, "")) !== undefined ? "Local" : "");
  const list = h("div", { class: "datasets" });
  // Add data: the Open sheet (a file, a folder, a link, another scene's datasets, an example).
  const addButton = iconButton("plus", "Add data", () => wb.run("workspace.open"), { class: "btn icon", "aria-haspopup": "dialog" });
  const permission = h(
    "div",
    { class: "note-bar", hidden: true },
    h("span", {}, "Local data needs your permission again."),
    h("button", { class: "btn small", type: "button", onclick: () => wb.run("dataset.reconnectLocal") }, "Allow access"),
  );
  const gone = h("div", { class: "note-bar", hidden: true });
  const actions = h("div", { class: "panel-actions" }, h("span", { class: "section-title" }, "Data"), addButton);
  host.append(actions, permission, gone, list);

  const render = () => {
    const localBase = `${wb.localData.base}local/`;
    permission.hidden = !(
      wb.localData.list().some((e) => e.needsPermission) && engine.layers().some((l) => l.sources.some((s) => s.includes(localBase)))
    );
    // Layers reading local data this tab no longer has (dropped or opened files are kept
    // only while the tab is open, unless the browser handed over a handle to remember).
    const lost = wb.localData.restored
      ? engine.layers().filter((l) => l.sources.some((s) => {
          const at = wb.localData.parse(s.replace(/^[a-z0-9+]+:\/\/(?=https?:)/, ""));
          return at !== undefined && !DERIVED_LOCAL.test(s) && !wb.localData.has(at.id);
        }))
      : [];
    gone.hidden = lost.length === 0;
    if (lost.length > 0) {
      clear(
        gone,
        h("span", {}, `${lost.map((l) => l.name).join(", ")}: closed with the tab. Open the files again (Add data → Local file or folder…) or drop them here.`),
      );
    }
    // A dataset selected (here, in the views, by a command) opens its card.
    const selectedLayer = engine.selectedLayer();
    const selectedDataset = selectedLayer === undefined ? undefined : store.sceneDatasets().find((e) => e.layers.includes(selectedLayer))?.dataset.id;
    if (selectedDataset !== lastSelected) {
      lastSelected = selectedDataset;
      if (selectedDataset !== undefined) expanded.add(selectedDataset);
    }
    // The rows whose content changed, drawn again; the control that had the keyboard keeps it.
    const focused = [...focusable].find(([, e]) => e === document.activeElement)?.[0];
    if (updateRows(rows()) && focused !== undefined) focusable.get(focused)?.focus();
  };

  /** The datasets whose cards are open, and the dataset selected when the list was last drawn. */
  const expanded = new Set<string>();
  let lastSelected: string | undefined;
  const toggle = (id: string) => {
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
    render();
  };

  /** What the list shows, as plain data. */
  const rows = (): Row[] => {
    const all = engine.layers();
    const layerInfo = new Map(all.map((l) => [l.name, l]));
    const numberOf = new Map(all.map((l, i) => [l.name, i + 1]));
    const selected = engine.selectedLayer();
    return store.sceneDatasets().map((entry) => {
      const { dataset } = entry;
      const layers = entry.layers.map((n) => layerInfo.get(n)).filter((l): l is LayerInfo => l !== undefined);
      const url = layers[0]?.sources[0] ?? sourceText(dataset.source);
      return {
        id: dataset.id,
        name: dataset.name,
        visible: layers.some((l) => l.visible),
        selected: selected !== undefined && entry.layers.includes(selected),
        expanded: expanded.has(dataset.id),
        status: statusOf(wb, layers),
        // Only where the data lives when that is this computer: the type is plain from the views.
        where: where(url),
        url,
        sub: layers[0]?.error !== undefined ? statusOf(wb, layers).text : sourceName(url),
        number: numberOf.get(entry.layers[0]),
        kind: kindTag(where(url), layerKind(layers[0])),
        views:
          entry.layers.length <= 1
            ? []
            : layers.map((layer) => ({ name: layer.name, number: numberOf.get(layer.name), visible: layer.visible, selected: layer.name === selected, status: statusOf(wb, [layer]), kind: kindTag(where(layer.sources[0] ?? ""), layerKind(layer)) })),
      };
    });
  };

  const rename = async (id: string) => {
    const dataset = store.dataset(id);
    if (dataset === undefined) return;
    const name = await promptDialog("Rename dataset", "Name", dataset.name);
    if (name !== undefined) store.renameDataset(id, name);
  };

  /**
   * What the plugins that are on add to a dataset's menu (their manifests'
   * `datasetActions`), each `when` judged as if the dataset were selected.
   * The command is given the dataset's id and its first layer's name.
   */
  const pluginActions = ({ dataset, layers }: { dataset: { id: string; kind: string }; layers: string[] }) => {
    const layer = engine.layers().find((l) => l.name === layers[0]);
    const context = { ...wb.context.all(), datasetKind: dataset.kind, selectedLayer: layer?.name, selectedLayerType: layer?.type };
    return wb.pluginSwitches.manifests
      .filter((m) => wb.pluginSwitches.enabled.has(m.id))
      .flatMap((m) =>
        (m.contributes?.datasetActions ?? [])
          .filter((a) => evaluateWhen(a.when, context))
          .map((a) => ({
            label: a.title ?? m.contributes?.commands?.find((c) => c.id === a.command)?.title ?? m.name,
            run: () => void wb.run(a.command, { dataset: dataset.id, layer: layer?.name }),
          })),
      );
  };

  const entrySource = (layer: string) => engine.layers().find((l) => l.name === layer)?.sources[0];

  /** A dataset's menu, from the state when it is opened. */
  const menu = (id: string, anchor: HTMLElement | { x: number; y: number }) => {
    const entries = store.sceneDatasets();
    const index = entries.findIndex((e) => e.dataset.id === id);
    const dataset = store.dataset(id);
    if (index < 0 || dataset === undefined) return;
    const url = overviewUrl(wb, dataset);
    showMenu(anchor, [
      {
        label: expanded.has(id) ? "Hide settings" : "Show settings",
        run: () => {
          if (expanded.has(id)) return toggle(id);
          expanded.add(id);
          store.selectDataset(id);
          render();
        },
      },
      { label: "Rename…", run: () => void rename(id) },
      { label: "Check its data…", detail: wb.data.of(entrySource(entries[index].layers[0])).length > 0 ? "something to see" : undefined, run: () => wb.showData(entrySource(entries[index].layers[0]) ?? "") },
      { label: "Add another view of it", run: () => store.addLayerView(id, entries[index].layers[0]) },
      // Always listed, so that nobody looks for it elsewhere.
      canExport(wb, dataset)
        ? { label: "Export as…", run: () => void import("../export.js").then((m) => m.exportDataset(wb, dataset)) }
        : { label: "Export as…", disabled: true, detail: "only data on this computer", run: () => {} },
      ...(entries[index].layers.some((l) => wb.engine.layers().some((e) => e.name === l && (e.type === "image" || e.type === "segmentation") && !/zarr-vectors/.test(e.sources[0] ?? "")))
        ? [...asOther(entries[index].layers[0]), { label: "Voxel size…", run: () => void import("../voxel_size.js").then((m) => m.changeVoxelSize(wb, entries[index].layers[0])) }]
        : []),
      ...pluginActions(entries[index]),
      ...(url === undefined
        ? []
        : [
            { label: "Build its overview in the background", run: () => void buildOverview(wb, url, dataset.name) },
            { label: "Clear its kept overview", run: () => void clearOverview(wb, url, dataset.name) },
          ]),
      "-",
      { label: "Move up", disabled: index === 0, run: () => store.moveDataset(id, index - 1) },
      { label: "Move down", disabled: index === entries.length - 1, run: () => store.moveDataset(id, index + 1) },
      "-",
      { label: "Remove from scene", run: () => store.removeDatasetFromScene(id) },
      { label: "Delete from workspace…", danger: true, run: () => wb.run("dataset.delete", { id }) },
    ]);
  };

  /** The image shown as labels, or the other way round. */
  const asOther = (layer: string) => {
    const to = otherType(wb, layer);
    return to === undefined ? [] : [{ label: to.label, run: () => changeType(wb, layer) }];
  };

  const viewMenu = (id: string, name: string, at: { x: number; y: number }) =>
    showMenu(at, [
      {
        label: "Rename view…",
        run: async () => {
          const renamed = await promptDialog("Rename view", "Name", name);
          if (renamed !== undefined) store.renameLayer(name, renamed);
        },
      },
      ...asOther(name),
      { label: "Duplicate view", run: () => store.addLayerView(id, name) },
      { label: "Remove view", danger: true, run: () => store.removeLayer(name) },
    ]);

  const at = (e: Event) => {
    e.preventDefault();
    const m = e as MouseEvent;
    return { x: m.clientX, y: m.clientY };
  };

  const empty = emptyState("No data in this scene.", { label: "Add data…", run: () => wb.run("workspace.open") });

  /** The controls of the list that take the keyboard, by a key that names the dataset or view. */
  const focusable = new Map<string, HTMLElement>();

  /** Each row drawn, by dataset: what it shows (as JSON), its element, and its controls' keys. */
  const drawn = new Map<string, { json: string; element: HTMLElement; keys: string[] }>();
  /** Each dataset's card: the row drawn above, its settings below while it is open (kept as the row is drawn again). */
  const cards = new Map<string, { element: HTMLElement; body: ReturnType<typeof datasetBody> }>();
  const dropCard = (id: string) => {
    const card = cards.get(id);
    card?.body.dispose();
    card?.element.remove();
    cards.delete(id);
  };

  /**
   * The list brought up to `rows`: rows whose content changed drawn again,
   * rows gone removed, new ones added, and all put in order, each moved only
   * when out of place.  Whether anything changed.
   */
  const updateRows = (rows: Row[]): boolean => {
    let changed = false;
    if (rows.length === 0) {
      if (empty.parentNode === list && drawn.size === 0) return false;
      for (const id of [...cards.keys()]) dropCard(id);
      drawn.clear();
      focusable.clear();
      clear(list, empty);
      return true;
    }
    if (empty.parentNode === list) {
      empty.remove();
      changed = true;
    }
    /** Lets go of a row's controls (those it still holds: a key may since name a control of another row). */
    const forget = (drawnRow: { element: HTMLElement; keys: string[] }) =>
      drawnRow.keys.forEach((k) => {
        const e = focusable.get(k);
        if (e !== undefined && drawnRow.element.contains(e)) focusable.delete(k);
      });
    const wanted = new Set(rows.map((r) => r.id));
    for (const [id, row] of drawn) {
      if (wanted.has(id)) continue;
      forget(row);
      dropCard(id);
      drawn.delete(id);
      changed = true;
    }
    rows.forEach((row, i) => {
      let card = cards.get(row.id);
      if (card === undefined) {
        card = { element: h("div", { class: "ds-card" }), body: datasetBody(wb, row.id) };
        cards.set(row.id, card);
      }
      const json = JSON.stringify(row);
      let now = drawn.get(row.id);
      if (now === undefined || now.json !== json) {
        if (now !== undefined) forget(now);
        const keys: string[] = [];
        const element = drawRow(row, (e, key) => {
          focusable.set(key, e);
          keys.push(key);
          return e;
        });
        // In the old row's place, else first in the card.
        const before = now !== undefined && now.element.parentNode === card.element ? now.element : card.element.children[0];
        if (before !== undefined) card.element.insertBefore(element, before);
        else card.element.append(element);
        now?.element.remove();
        now = { json, element, keys };
        drawn.set(row.id, now);
        changed = true;
      }
      // Open: its settings below the row, brought up to the state; closed, let go.
      card.element.classList.toggle("open", row.expanded);
      card.element.classList.toggle("selected", row.selected);
      if (row.expanded) {
        if (card.body.element.parentNode !== card.element) card.element.append(card.body.element);
        card.body.update();
      } else if (card.body.element.parentNode === card.element) {
        card.body.dispose();
        card.body.element.remove();
      }
      const at = list.children[i];
      if (at !== card.element) {
        list.insertBefore(card.element, at ?? null);
        changed = true;
      }
    });
    return changed;
  };

  /** A dataset's row (and its views); `focusKey` records the controls that take the keyboard. */
  const drawRow = (row: Row, focusKey: <E extends HTMLElement>(e: E, key: string) => E): HTMLElement => {
    // Selecting a dataset opens its card; choosing the one selected again opens or closes it. The second click of a
    // double-click (renaming) leaves it as the first left it.
    const select = (e?: Event) => {
      if (((e as MouseEvent | undefined)?.detail ?? 0) > 1) return;
      if (row.selected) return toggle(row.id);
      expanded.add(row.id);
      store.selectDataset(row.id);
      render();
    };
    const shown = visibility(`Show ${row.name}`, row.visible, (v) => store.setDatasetVisible(row.id, v));
    focusKey(shown.input, `vis:${row.id}`);
    const arrow = h("button", {
      class: "ds-expand",
      type: "button",
      "aria-expanded": String(row.expanded),
      "aria-label": `${row.expanded ? "Hide" : "Show"} the settings of ${row.name}`,
      title: row.expanded ? "Hide its settings" : "Show its settings",
      onclick: (e: Event) => {
        e.stopPropagation();
        toggle(row.id);
      },
    });
    focusKey(arrow, `expand:${row.id}`);
    const head = h(
      "div",
      {
        class: `ds-row card-row${row.selected ? " selected" : ""}`,
        tabindex: 0,
        role: "button",
        "aria-pressed": String(row.selected),
        onclick: select,
        ondblclick: (e: Event) => {
          if ((e.target as HTMLElement).closest(".ds-name") !== null) void rename(row.id);
        },
        oncontextmenu: (e: Event) => menu(row.id, at(e)),
        onkeydown: (e: Event) => {
          // Keys on the row itself, not on its tick box or ⋯ button.
          if (e.target !== e.currentTarget) return;
          const k = (e as KeyboardEvent).key;
          if (k === "Enter") select();
          if (k === " ") {
            e.preventDefault();
            store.setDatasetVisible(row.id, !row.visible);
          }
        },
      },
      arrow,
      shown,
      h("span", { class: "ds-name-cell" }, layerChip(row.number), h("span", { class: "ds-name" }, row.name), statusDot(wb, row.status)),
      h("span", { class: "layer-kind" }, row.kind),
      focusKey(
        iconButton("more", "More actions", (e) => {
          e.stopPropagation();
          menu(row.id, e.currentTarget as HTMLElement);
        }),
        `more:${row.id}`,
      ),
      // Open, the card shows the whole source below; an error stays here.
      row.expanded && row.status.state !== "err" ? null : h("span", { class: "sub", title: row.url }, row.sub),
    );
    focusKey(head, `row:${row.id}`);
    if (row.views.length === 0) return head;
    const views = h(
      "div",
      { class: "ds-layers" },
      ...row.views.map((view) => {
        const viewShown = visibility(`Show ${view.name}`, view.visible, (v) => store.setLayerVisible(view.name, v));
        focusKey(viewShown.input, `vis-view:${view.name}`);
        return focusKey(
          h(
            "div",
            {
              class: view.selected ? "layer-row selected" : "layer-row",
              tabindex: 0,
              onclick: () => store.selectLayer(view.name),
              oncontextmenu: (e: Event) => viewMenu(row.id, view.name, at(e)),
            },
            viewShown,
            h("span", { class: "ds-name-cell" }, layerChip(view.number), h("span", { class: "ds-name" }, view.name), statusDot(wb, view.status)),
            h("span", { class: "layer-kind" }, view.kind),
          ),
          `view:${view.name}`,
        );
      }),
    );
    return h("div", { class: "ds-group" }, head, views);
  };

  const offs = [store.onChange(render), engine.onLayersChanged(render), engine.onSelectionChanged(render), wb.localData.onChange(render), wb.data.onChange(render)];
  render();
  return () => {
    offs.forEach((off) => off());
    for (const id of [...cards.keys()]) dropCard(id);
  };
}
