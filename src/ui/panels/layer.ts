/**
 * A dataset's controls in its card in the Layers panel (`datasetBody`), and
 * the layer selected (`layerTarget`, for the commands that act on it).
 */
import type { DatasetInfo, LayerInfo } from "../../sdk/types.js";
import { region } from "../../sdk/dom.js";
import { mmText } from "../../sdk/format.js";
import { h } from "../dom.js";
import type { Workbench } from "../workbench.js";
import { signInControl } from "./auth.js";

export interface LayerTarget {
  dataset: DatasetInfo | undefined;
  layer: LayerInfo | undefined;
}

/** The selected layer and the dataset it shows. */
export function layerTarget(wb: Workbench): LayerTarget {
  const name = wb.engine.selectedLayer();
  const layer = name === undefined ? undefined : wb.engine.layers().find((l) => l.name === name);
  const dataset = name === undefined ? undefined : wb.store.datasetOfLayer(name);
  return {
    dataset: dataset && { id: dataset.id, name: dataset.name, source: dataset.source, kind: dataset.kind },
    layer: layer && { ...layer, dataset: dataset?.id },
  };
}

/**
 * A dataset's card body (./datasets.ts), for the layer it is shown through
 * (the selected one of its views, else its first): first its source (the
 * data's URL, its details, Add a data source), as part of the card; then,
 * only when the data is not public (or failed to load), the sign-in the
 * layer reads it with, as in Settings → Sign-in; then the layer's other
 * controls as its tabs (Rendering, Annotations…).  `update` brings it up to
 * the state; the sign-in is drawn again only when what it shows changes, so
 * a move of the views does not close its drop-down.
 */
export function datasetBody(wb: Workbench, datasetId: string): { element: HTMLElement; update(): void; dispose(): void } {
  const { engine, store } = wb;
  const signIn = region((key: SignInKey | undefined) => {
    if (key === undefined) return null;
    const control = signInControl(wb, key.layer, key.ok);
    return control === null ? null : h("div", { class: "layer-sign-in" }, h("span", {}, "Sign-in"), control);
  }, { class: "layer-sign-in-host" });
  // An image whose file states no unit says so here, where what its file says is; and where it is given one, or another.
  const unit = region((key: UnitKey | undefined) => {
    if (key === undefined) return null;
    const size = key.voxel && [...new Set(key.voxel.map(mmText))].length === 1 ? mmText(key.voxel[0]) : key.voxel?.map(mmText).join(" × ");
    return h(
      "div",
      { class: "layer-sign-in" },
      h("span", {}, "Unit"),
      h("span", { class: "layer-unit-text" }, size === undefined ? `Not in its file${key.n5 ? ". The views show nanometres" : ""}` : `Given here: voxels of ${size}`),
      h("button", { class: "btn small", type: "button", onclick: () => void wb.units.change(key.layer) }, size === undefined ? "Give it…" : "Change…"),
    );
  }, { class: "layer-unit-host" });
  const source = h("div", { class: "ng-host layer-source-host" });
  const controls = h("div", { class: "ng-host layer-controls-host" });
  const element = h("div", { class: "ds-body" }, source, unit, signIn, controls);

  let mountedFor: { name: string; token: object | undefined } | undefined;
  let unmount: (() => void) | undefined;
  const mount = (name: string | undefined) => {
    const token = name === undefined ? undefined : engine.layerToken(name);
    if (mountedFor?.name === name && mountedFor?.token === token) return;
    unmount?.();
    unmount = undefined;
    source.replaceChildren();
    controls.replaceChildren();
    mountedFor = name === undefined ? undefined : { name, token };
    if (name !== undefined && token !== undefined) {
      const offs = [engine.mountLayerSource(source, name), engine.mountLayerControls(controls, name, ["source"])];
      unmount = () => offs.forEach((off) => off());
    }
  };

  /** What the sign-in drop-down is made from. */
  interface SignInKey {
    layer: string;
    ok: boolean;
    source: unknown;
    signIns: unknown;
  }

  /** An image whose file states no unit, and its voxel's sides in mm once it was given one. */
  interface UnitKey {
    layer: string;
    voxel?: number[];
    n5: boolean;
  }

  const update = () => {
    const entry = store.sceneDatasets().find((d) => d.dataset.id === datasetId);
    const selected = engine.selectedLayer();
    const name = entry === undefined ? undefined : selected !== undefined && entry.layers.includes(selected) ? selected : entry.layers[0];
    const layer = name === undefined ? undefined : engine.layers().find((l) => l.name === name);
    signIn.update(
      layer === undefined
        ? undefined
        : {
            layer: layer.name,
            ok: layer.error === undefined,
            source: engine.layerSpec(layer.name)?.source,
            // The sign-ins the drop-down offers: the rules, the Google accounts and the providers.
            signIns: [wb.rules.list(), wb.google.accounts().map((a) => a.email), wb.google.defaultAccount(), wb.auth.list().map((p) => p.id)],
          },
    );
    const about = layer && wb.units.about(layer.name);
    unit.update(about && { layer: layer.name, ...about });
    mount(layer?.name);
  };
  const offUnits = wb.units.onChanged(update);

  return {
    element,
    update,
    dispose: () => {
      offUnits();
      unmount?.();
      unmount = undefined;
      mountedFor = undefined;
    },
  };
}
