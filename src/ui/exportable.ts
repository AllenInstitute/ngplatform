/**
 * What the page needs of exporting and sharing before anyone asks for either:
 * whether a dataset can be saved in another format (./export.ts, loaded when
 * it is), and a workspace too long for a link as a file.
 */
import type { DatasetRecord } from "../core/workspace.js";
import { safeFileName } from "../sdk/dom.js";
import { pipelineCode } from "../virtual/computed.js";
import { exportKind } from "../virtual/out/kinds.js";
import type { Workbench } from "./workbench.js";

export const sourceOf = (dataset: DatasetRecord) => (typeof dataset.source === "string" ? dataset.source : String((dataset.source as { url?: string } | undefined)?.url ?? ""));

/** What is exported of a dataset: itself, or its selected layer where that is a copy moved by a warp. */
export function chosenOf(wb: Workbench, dataset: DatasetRecord): DatasetRecord {
  const layer = layerOf(wb, dataset);
  const source = wb.engine.layers().find((l) => l.name === layer)?.sources[0];
  return source !== undefined && /\.vbent\/?$/i.test(source.replace(/\|.*$/, "")) ? { ...dataset, name: layer!, source } : dataset;
}

/** The file name a local dataset's source reads ("brain.nii.gz", "tracts.trk"). */
function fileNameOf(wb: Workbench, dataset: DatasetRecord): string | undefined {
  const at = wb.localData.parse(sourceOf(dataset).replace(/^[a-z0-9+]+:\/\/(?=https?:)/, ""));
  return at?.path.replace(/\/$/, "").split("/").pop();
}

/** The http(s) URL of a computed view (a filtered image), if the dataset is one. */
export function computedUrl(dataset: DatasetRecord): string | undefined {
  const source = sourceOf(dataset);
  if (pipelineCode(source) === undefined) return undefined;
  return source.replace(/\|.*$/, "").replace(/^(zarr3?|zarr2|ome-zarr):\/\//, "");
}

/** The URL of a DICOM scan on this computer: its many files are read as the store the app makes of them. */
export function dicomUrl(wb: Workbench, dataset: DatasetRecord): string | undefined {
  return /\.dicom$/i.test(fileNameOf(wb, dataset) ?? "") ? sourceOf(dataset).replace(/\|.*$/, "").replace(/^[a-z0-9+-]+:\/\/(?=https?:)/, "") : undefined;
}

/** The dataset's layer in the scene: the selected one, where it has several. */
export function layerOf(wb: Workbench, dataset: DatasetRecord): string | undefined {
  const layers = wb.store.sceneDatasets().find((d) => d.dataset.id === dataset.id)?.layers ?? [];
  const selected = wb.engine.selectedLayer();
  return selected !== undefined && layers.includes(selected) ? selected : layers[0];
}

/** Whether a dataset can be exported: an image, tractogram, mesh or point table read from a file on this computer, or a computed image. */
export function canExport(wb: Workbench, dataset: DatasetRecord): boolean {
  if (computedUrl(dataset) !== undefined || dicomUrl(wb, dataset) !== undefined) return true;
  const name = fileNameOf(wb, chosenOf(wb, dataset));
  return name !== undefined && exportKind(name) !== undefined;
}

/**
 * The longest workspace link offered as a link (characters).  Browsers take
 * far longer ones, but chat tools and mail clients cut or refuse links
 * beyond a few thousand characters, and a link cut short opens nothing.
 */
export const SHARE_LINK_LIMIT = 8000;

/** Whether a link is too long to share as one (SHARE_LINK_LIMIT). */
export const linkTooLong = (link: string): boolean => link.length > SHARE_LINK_LIMIT;

/** The workspace as a file to share: its JSON, named after the scene shown ("Scene 1.workspace.json"). */
export function workspaceFile(json: string, sceneName: string): { blob: Blob; name: string } {
  const name = `${safeFileName(sceneName, "workspace")}.workspace.json`;
  return { blob: new Blob([json], { type: "application/json" }), name };
}
