/**
 * The atlas plugin's manifest: a label image's regions as a tree, with
 * their volumes on the left and the right, linked both ways with the views,
 * and which of the app's tables fits an image without names.  Its code is
 * ./plugin.ts; the tree is ./hierarchy.ts, the match ./match.ts, the label
 * counts ./labels.ts (in a worker).
 */
import type { Manifest } from "@ngplatform/sdk";

export const ATLAS_PANEL = "atlas.panel";

export const ATLAS_MANIFEST: Manifest = {
  id: "org.ngplatform.atlas",
  name: "Atlas",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "A label image's regions as a tree (FreeSurfer, Schaefer, Allen CCF…): which table of names fits it, each region's volume on the left and the right, and the regions found from the views and the views from the regions. Fits an atlas to your own brain, and counts the cells in each region.",
  license: "Apache-2.0",
  permissions: { network: ["https://api.brain-map.org"] },
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: ATLAS_PANEL, title: "Atlas", slot: "left", group: "Labels", order: 85 }],
    appState: { key: "atlas", version: 1 },
  },
};
