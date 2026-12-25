/**
 * An image shown as labels, or labels as an image.  A file on this computer
 * opens as labels when its name says so ("aseg", "dseg", "labels"); any other
 * is an image until someone says what it is.  Its file is then read again:
 * the coarser levels pick a voxel's label rather than average them.
 */
import type { Workbench } from "./workbench.js";
import { toast } from "./overlays.js";

const LABELS = /~labels(?=\/*(\||$))/;

/** What showing `layer` as the other of the two would do; undefined for one that is neither, or cannot be. */
export function otherType(wb: Workbench, layer: string): { type: "image" | "segmentation"; label: string; source: unknown } | undefined {
  const type = wb.engine.layers().find((l) => l.name === layer)?.type;
  const voxels = wb.engine.voxelType(layer);
  const spec = wb.engine.layerSpec(layer) as { source?: unknown } | undefined;
  if (voxels === undefined || spec === undefined || (type !== "image" && type !== "segmentation")) return undefined;
  const { source } = spec;
  const many = Array.isArray(source);
  const first = many ? (source as unknown[])[0] : source;
  const url = typeof first === "string" ? first : (first as { url?: string } | undefined)?.url;
  if (url === undefined || /zarr-vectors:/.test(url)) return undefined;
  const file = wb.localData.readFrom(url);
  // (Floats that no reader of ours can read as whole numbers.)
  if (type === "image" && voxels === "float32" && !file) return undefined;
  const next = !file ? url : type === "image" ? (LABELS.test(url) ? url : url.replace(/\/*(\||$)/, "~labels/$1")) : url.replace(LABELS, "");
  const one = typeof first === "string" ? next : { ...(first as object), url: next };
  return {
    type: type === "image" ? "segmentation" : "image",
    label: type === "image" ? "Show as labels" : "Show as an image",
    source: many ? [one, ...(source as unknown[]).slice(1)] : one,
  };
}

export function changeType(wb: Workbench, layer: string): void {
  const to = otherType(wb, layer);
  if (to === undefined) return toast(`${layer} cannot be shown as labels: its voxels are not whole numbers, or it has none.`);
  wb.store.setLayerType(layer, to.type, to.source, to.label);
}
