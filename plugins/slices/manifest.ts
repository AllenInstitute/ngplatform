/**
 * Slabs and curves' manifest: the brightest, darkest or mean value through
 * a thick slab in the sections (a layer computed as it is viewed:
 * src/virtual/slab.ts), and a section straightened along a drawn line
 * (./curve.ts).  Their panels are ./slab_panel.ts and ./curve_panel.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const SLAB_PANEL = "slices.slab";
export const CURVE_PANEL = "slices.curve";

export const SLICES_MANIFEST: Manifest = {
  id: "org.ngplatform.slices",
  name: "Slabs and curves",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "The brightest, darkest or mean value through a thick slab in the sections, and a section straightened along a vessel, canal or any line you draw.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [
      { id: SLAB_PANEL, title: "Slabs and curves", slot: "left", group: "Images", order: 45 },
      { id: CURVE_PANEL, title: "Straightened", slot: "bottom", order: 20, minSize: 260 },
    ],
    commands: [
      { id: "slices.slab", title: "Slab: the brightest or mean value through a thickness", group: "Images" },
      { id: "slices.curve", title: "Straighten a section along a line", group: "Images" },
    ],
  },
};
