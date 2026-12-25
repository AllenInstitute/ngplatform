/** The orientations plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const ORIENTATIONS_PANEL = "orientations.panel";
export const ORIENTATIONS_STATE_KEY = "orientations";

export const ORIENTATIONS_MANIFEST: Manifest = {
  id: "org.ngplatform.orientations",
  name: "Orientations",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Shows the directions an image holds: a glyph per voxel for ODFs, diffusion tensors, peaks and vectors, over a map made from them, and one voxel read out in words.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  links: [
    { title: "FURY: odf_slicer and tensor_slicer", url: "https://fury.gl" },
    { title: "DIPY: spherical harmonic bases", url: "https://docs.dipy.org/stable/theory/sh_basis.html" },
    { title: "MRtrix3: spherical harmonics", url: "https://mrtrix.readthedocs.io/en/latest/concepts/spherical_harmonics.html" },
  ],
  provides: { services: ["orientations.status"] },
  contributes: {
    panels: [{ id: ORIENTATIONS_PANEL, title: "Orientations", slot: "left", group: "Images", order: 55 }],
    commands: [{ id: "orientations.toggle", title: "Show or hide direction glyphs", group: "View" }],
    appState: { key: ORIENTATIONS_STATE_KEY, version: 1 },
  },
};
