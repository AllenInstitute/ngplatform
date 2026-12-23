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
  guide: `Open an image whose voxels hold directions: an OME-Zarr with a channel axis \`c\`, or a 4-D NIfTI, whose fourth axis holds them. One glyph per voxel shows by itself, over a map made from the same values; zoom in and finer ones replace them. **Glyphs** in the panel switches them off and on.

## What it reads
- **Spherical harmonics** (ODFs): 6, 15, 28, 45, 66 or 91 values per voxel, in DIPY's or MRtrix's basis.
- **Diffusion tensors**: 6 values, in FSL's, DIPY's or MRtrix's order.
- **Vectors and peaks**: 3 values per direction.

The panel says what the values were taken for, and what it assumed because the file does not say.

## Behind the glyphs
**How directional** in grey (a tensor's FA, the size of an ODF's directional part), the main **direction** as colour (red left–right, green front–back, blue up–down), or nothing, so that another image shows beneath.

## One voxel
The voxel under the pointer, or at the crosshair: its glyph large, its main directions in words with their sizes beside the largest, and a tensor's FA, mean diffusivity and eigenvalues or an ODF's GFA. It is of the level the glyphs come from.

## Look
Shapes or lines, their size and spacing, and **Hide the less directional** to leave out glyphs of low FA or GFA. Each view shows the finest level that keeps glyphs **Spacing** pixels apart.

## When directions look wrong
Open **How the file is read**. **Check against the data** looks for signs that the order, basis or an axis is wrong, and offers what fits better; it runs by itself when something was assumed. It can miss a mistake where fibres are straight or few. You can also choose each by hand, and **Mirror** x, y or z.`,
  license: "Apache-2.0",
  activation: ["onStartup"],
  links: [
    { title: "FURY: odf_slicer and tensor_slicer", url: "https://fury.gl" },
    { title: "DIPY: spherical harmonic bases", url: "https://docs.dipy.org/stable/theory/sh_basis.html" },
    { title: "MRtrix3: spherical harmonics", url: "https://mrtrix.readthedocs.io/en/latest/concepts/spherical_harmonics.html" },
  ],
  provides: { services: ["orientations.status"] },
  contributes: {
    panels: [{ id: ORIENTATIONS_PANEL, title: "Orientations", slot: "left", group: "Image", order: 55 }],
    commands: [{ id: "orientations.toggle", title: "Show or hide direction glyphs", group: "View" }],
    appState: { key: ORIENTATIONS_STATE_KEY, version: 1 },
  },
};
