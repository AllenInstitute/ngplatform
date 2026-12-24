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
  guide: `Draws a tractogram (or skeletons, points, meshes, or an image) as smooth light **in Neuroglancer's own sections and 3-D view**, over the image, in the manner of the Luxar viewer.

## Drawing a layer
1. Select the layer. The **Luxar** panel (Tools, under Vectors) shows it; with several layers, **Layer** chooses.
2. Press a look: it is drawn at once, in place of Neuroglancer's own drawing.
   - **Glow**: light adds up where lines crowd, so dense bundles stand out.
   - **Solid tubes**: shaded, the nearest in front. Shows shape.
   - **See through**: thin and faint, over everything, so deep bundles show.
3. Set its **Width** and **Brightness**.

Switch **Draw with Luxar** off and Neuroglancer's drawing comes back as it was. Hiding the layer hides both, and the layer's own opacity (its Rendering tab, or **Faint** in Track filtering) makes both fainter. Without this plugin, the same link shows the layer as Neuroglancer draws it.

## Colour
**Direction** shows x, y and z in red, green and blue (left–right, front–back and up–down, when the file says so). **A value stored with the lines** goes through a colour map, shown as a bar with the values at its ends; type other values there. Or one colour, a colour each, the layer's segment colours, or the colours set in the layer's card.

## More
- **Thickness** (sections): a section shows what lies within half this on either side, fainter the further away. It follows the data's size until you set it.
- **Detail**: about how much each view reads. The coarsest level comes first, finer ones as you zoom in, only for what is in view.
- **How light combines**, soft or hard **Edges**, a **Halo** around bright parts.

## Other layers
- An **image** is drawn as a cloud of soft spots, one for every few voxels.
- A **segmentation with meshes** (an EM segmentation such as MICrONS') has the meshes of the segments it shows drawn, up to 2,000.

Nothing is converted and no files are written.`,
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
