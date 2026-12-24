/** The Luxar rendering plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const LUXAR_PANEL = "luxar.panel";
export const LUXAR_STATE_KEY = "luxar";
/** Context key: the selected layer is one Luxar can draw (a Zarr Vectors layer, an image, a segmentation with meshes). */
export const LUXAR_CAN_DRAW = "luxar.canDraw";

export const LUXAR_MANIFEST: Manifest = {
  id: "org.ngplatform.luxar",
  name: "Luxar rendering",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Draws tractograms, skeletons, points, meshes and images as smooth light, in Neuroglancer's own sections and 3-D view: glowing, as solid tubes, or thin enough to see through to deep bundles.",
  links: [
    { title: "Luxar (royerlab/luxar)", url: "https://github.com/royerlab/luxar" },
    { title: "This plugin's source", url: "https://github.com/AllenInstitute/ngplatform/tree/main/plugins/luxar" },
  ],
  license: "Apache-2.0",
  requires: { plugins: ["org.ngplatform.zarr-vectors"] },
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: LUXAR_PANEL, title: "Luxar", slot: "left", group: "Vectors", order: 55 }],
    commands: [
      { id: "luxar.toggle", title: "Toggle Luxar for the selected layer", group: "View", when: LUXAR_CAN_DRAW },
      { id: "luxar.show", title: "Show the Luxar rendering settings", group: "View" },
    ],
    appState: { key: LUXAR_STATE_KEY, version: 1 },
    contextKeys: [LUXAR_CAN_DRAW],
  },
};
