# Orientations

![Fibre ODFs from DIPY's Stanford HARDI sample over the 2-D views and on their sections in the 3-D view](../images/plugins/orientations.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · an **Orientations**
panel in the Tools section, and a **Glyphs** switch under **View** in the 3-D view ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/orientations)

Shows the directions an image's voxels hold: fibre ODFs from spherical
harmonics (as DIPY and MRtrix write them), diffusion tensors, peaks or
vectors. One glyph is drawn per voxel, as FURY's slicers and MRtrix's
`mrview` do, over a map made from the same values, and one voxel is read out
in words. With an image of several levels, zooming in replaces coarse glyphs
by finer ones.

## Using it

Turn the plugin on and open an image that holds directions: an OME-Zarr with
a channel axis `c` (c, z, y, x), or a 4-D NIfTI, whose fourth axis holds
them. Glyphs show by themselves when the file says it holds directions, or
when it has as many values per voxel as directions need (6, 9, 15, 28, 45,
66 or 91, signed, and no channel names). For any other image with several
values the panel offers **Draw them as directions**. **Glyphs**, at the top
of the panel, switches them off and on.

Added by its address, an image with channels is opened by Neuroglancer as
one coloured layer per value (45 of them for ODFs of order 8). While glyphs
are on, the plugin makes them one image again; while they are off, or when
the file does not say what its six or nine values are, the panel offers
**Make them one image**.

Under the switch a line says what the values were taken for, and what was
assumed because the file does not say it.

### Behind the glyphs

The first of a tensor's or an ODF's numbers says little by itself, so the
image shows something made from all of them:

- **How directional (grey)**: a tensor's FA; for an ODF the size of its
  directional part, white for the strongest in a block from the middle of
  the image; a vector's length.
- **Direction (colour)**: red left–right, green front–back, blue up–down,
  brighter where more directional. For an ODF it is the overall lean (its
  order-2 terms): right for one fibre, but between two that cross it is
  neither's.
- **Nothing, or other images**: only the glyphs, over any image beneath
  (what you get by itself when another image is open).
- **The first value, as stored**.

Their brightness is in the image's Display tab. A layer with colours of its
own keeps them until you choose here. The maps need each voxel's values
together in one chunk; the panel says when a file keeps them apart.

### One voxel

The voxel under the pointer, or at the crosshair when the pointer is off the
views, drawn large as seen in that view, with its main directions in words
("front–back, 17° to the left and down at the front") and their sizes beside
the largest. Below are a tensor's FA, mean diffusivity and eigenvalues, an
ODF's GFA and largest value, or a vector's length, in the file's units. The
voxel is of the level the glyphs come from: zoom in for a finer one. Sides
are as the file names them, else x runs left to right, y back to front and z
bottom to top.

### Look

- **Shape**: for an ODF its whole shape, or lines along its peaks (up to
  three, each at least half the largest); for a tensor an ellipsoid, or a
  line along the main direction.
- **Size** (1 fills a voxel) and **Spacing** (glyphs at least this many
  pixels apart). Each view shows the finest level that keeps the spacing;
  past the coarsest level, every second, third … voxel.
- **Hide the less directional**: leaves out glyphs whose FA (tensors) or GFA
  (ODFs) is lower.
- **Sizes**: every glyph fills its voxel, so shapes are easy to see, or each
  is as large as its values beside the largest in the view.
- **Most glyphs in a view**: beyond it a coarser level is shown.
- **Shown in**: the sections, the 3-D view (on its sections; with only a 3-D
  view, on three planes through the position), or both.

### How the file is read

Automatic goes by the file's own `orientations` attributes, else by the
number of values, and the panel says what it assumed.

- **Voxels hold**: 3 values are a vector, 6 a tensor, 15, 28, 45 …
  harmonics, other multiples of 3 peaks. Six can also be harmonics of order
  2: choose them here.
- **SH basis**: DIPY writes `descoteaux07` (its legacy form unless told
  otherwise), MRtrix3 `tournier07`.
- **Tensor order**: FSL (Dxx Dxy Dxz Dyy Dyz Dzz), DIPY (Dxx Dxy Dyy Dxz Dyz
  Dzz) or MRtrix (Dxx Dyy Dzz Dxy Dxz Dyz). A NIfTI whose header says
  symmetric matrix (intent 1005) is in DIPY's; FSL's is assumed otherwise.
- **Directions are along**: the image's own axes (DIPY, FSL) or the
  scanner's (MRtrix). They differ only when the image lies turned or
  mirrored in space.
- **Mirror** reverses the directions along an axis; the image stays.

**Check against the data** reads a block about the crosshair (48 voxels a
side) and looks for two signs of a mistake: tensor axes or ODF values that
are negative (a wrong order or basis), and directions that do not lead on to
the next voxel's (a mirrored axis). It runs by itself when something was
assumed, unless it would read more than 64 MB. When another way of reading
fits better, the panel says so, with the numbers, and a button that puts it
right. It was tried on one subject's diffusion data (DIPY's Stanford sample)
and on made-up fields. It can miss a mistake where fibres are straight or
few, and it cannot tell the scanner's axes from the image's own.

### When something fails

An image that cannot be read is tried again twice, after a few seconds;
then the panel shows the error with **Retry**. A read of glyphs that fails
shows its error with **Retry** too. The glyphs over the sections use a WebGL
context of their own; if the browser takes it back (it allows only so many),
the panel says so, and they return when the browser gives it back, or on
**Retry**.

### Also

- Glyphs are drawn into screenshots taken with Neuroglancer's screenshot
  button, and follow the layer when it is moved (Registration).
- They lie over the views' own scale bar and corner buttons, which still
  work.
- The coarser levels of a 4-D NIfTI opened from this computer are made by
  the app: means (for harmonics, mean ODFs), and for tensors log-Euclidean
  means, which do not swell crossing tensors into fat discs as plain means
  do. **How the file is read** says which. Voxels that are not positive
  definite (the background) are left out of a tensor mean.
- Such a NIfTI's fourth axis becomes the layer's own (`t'`), so the views do
  not step through its values. The maps behind the glyphs work on it when
  its header does not mark that axis as time; otherwise write it as OME-Zarr
  with whole chunks along `c` (the plugin's README says how).

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
