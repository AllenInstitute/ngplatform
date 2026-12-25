/** The anatomical rendering plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const RENDER_PANEL = "anatomicalRendering.panel";
export const RENDER_STATE_KEY = "anatomicalRendering";

export const ANATOMICAL_RENDERING_MANIFEST: Manifest = {
  id: "org.ngplatform.anatomical-rendering",
  name: "Anatomical rendering",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description:
    "Photorealistic views of an OME-Zarr image in the 3-D view, path-traced on this computer's graphics card or on another computer's: choose a look by its colours, cut and light it, then take a picture.",
  links: [
    { title: "Kroes, Post & Botha 2012: Exposure Render", url: "https://doi.org/10.1371/journal.pone.0038586" },
    { title: "Novák et al. 2018: Monte Carlo methods for volumetric light transport", url: "https://doi.org/10.1111/cgf.13383" },
  ],
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: RENDER_PANEL, title: "Anatomical rendering", slot: "left", group: "Images", order: 52 }],
    commands: [{ id: "anatomicalRendering.toggle", title: "Toggle anatomical rendering", group: "View" }],
    appState: { key: RENDER_STATE_KEY, version: 1 },
  },
};
