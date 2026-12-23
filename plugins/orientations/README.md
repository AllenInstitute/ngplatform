# Orientations

![Fibre ODFs from DIPY's Stanford HARDI sample over the 2-D views and on their sections in the 3-D view](../../docs/images/plugins/orientations.png)

A tool plugin (off by default) that draws orientation glyphs over an image:
fibre ODFs from spherical harmonics, diffusion tensors as ellipsoids, and
peaks or vectors as lines, one per voxel, over Neuroglancer's 2-D views and
on their sections in the 3-D view. Neuroglancer still shows the image itself,
as a map of how directional it is or of its directions (a shader the plugin
writes, below); the plugin reads the same store and draws the glyphs. In a multiscale store each level holds
coarser glyphs: zoomed out, a view shows the coarse level's; zoom in and the
finer level's load in and replace them.

User guide: [docs/plugins/orientations.md](../../docs/plugins/orientations.md)
(and the manifest's `guide`, shown behind **About** in the Plugins panel).

## Files

| File | What it does |
|---|---|
| `manifest.ts` | Id, panel, command, the user guide. |
| `plugin.ts` | Which image is drawn; opening it, retried; which level and voxels each view wants; the map behind; the voxel read; the 3-D drawing. |
| `panel.ts` | The panel, drawn once and updated in place from `Orientations.model()`. |
| `settings.ts` | The settings a workspace keeps; how an image is read (set, said by the file, or assumed) and in what words. |
| `probe.ts` | From metadata only: whether an image plausibly holds directions. |
| `split.ts` | An image Neuroglancer opened as a layer per value, made one again. |
| `check.ts` | Whether a block of voxels is read the right way (below). |
| `view.ts` | A 2-D view's section in RAS mm (from `panel.project`), the level for its zoom, the voxel box and slab to read. |
| `overlay.ts` | The WebGL2 canvas over the 2-D views (one context, a viewport per view; a lost context reported and restored). |
| `render.ts` | Drawing glyph sets, in that canvas and in Neuroglancer's 3-D view (`draw3d`): ODFs and tensor ellipsoids ray-cast, lines as quads. |
| `glyphs.ts` | Voxels to glyphs: SH as polynomials (normalised, with a radius each stays within), tensor ellipsoids (their semi-axes), lines. |
| `sh.ts` | Real symmetric spherical harmonics in four bases; least-squares fit; the order-2 quadratic forms; the same functions as one polynomial in x, y, z (what the shader sums). |
| `tensor.ts` | Tensor component orders, closed-form eigen-decomposition, FA, MD. (Log-Euclidean means, for coarser levels, are the app's: `src/virtual/images/tensors.ts`.) |
| `sphere.ts` | Icospheres with each vertex's ring of neighbours (for an ODF's range and its peaks). |
| `reader.ts`, `ome4.ts` | The pyramid (x, y, z and the components, other axes size 1): levels, and the voxels of a box within slabs, as float32. |
| `worker.ts`, `client.ts` | The reader and glyph computation in a worker. |
| `shader.ts` | The shaders for the image behind the glyphs. |
| `readout.ts`, `words.ts` | What one voxel holds: its directions and measures; a direction in words. |
| `picture.ts` | That voxel's glyph, large, drawn without WebGL. |
| `tools/make_dipy_example.py` | A real example from DIPY's sample data (below). |
| `tests/` | The maths against DIPY, synthetic multiscale stores read end to end, the panel against a fake context (`panel.test.ts`), and the GL code against a stand-in WebGL2 context (`render.test.ts`, `fake_gl.ts`). |

## Design notes

### How other software draws these

- **FURY** (`fury.actor`), which DIPY uses for its pictures:
  - `odf_slicer(odfs, sphere, scale=0.5, norm=True, radial_scale=True, colormap=None, B_matrix=…)`:
    a sphere mesh (default `repulsion724`) per voxel of a slice, each vertex
    pushed out to the ODF's value there. Given SH coefficients and a
    `B_matrix`, the values are the matrix times the coefficients, computed
    on the CPU for the slice shown. `norm` normalises each voxel's values
    (min-max), so every glyph is the same size and only its shape varies.
    With no colour map each vertex is coloured by its direction
    (|x|, |y|, |z|). `display_extent` / `display(x, y, z)` choose the slice.
  - `peak_slicer(peaks_dirs, peaks_values)`: a line through the voxel's
    centre for each peak, both ways (`symmetric=True`), coloured by direction.
  - `tensor_slicer(evals, evecs, scalar_colors=…)`: the sphere transformed
    by `evecs · diag(evals)`, an ellipsoid per voxel, coloured by default
    with `color_fa` (FA × |principal eigenvector|).
  - The newer SH glyphs (FURY's GSoC 2023 work, `fury.actors.odf`, after
    Peters et al., *Ray tracing spherical harmonics glyphs*, VMV 2023):
    a billboard per voxel and a fragment shader that ray-marches the SH
    function itself; no mesh, so far more glyphs per frame.
- **MRtrix `mrview`**: the ODF tool overlays SH glyphs (tournier07 basis,
  directions in scanner space) on the current slice, one per voxel, with
  options for lmax, level of detail, scale, "colour by direction",
  "hide negative lobes"; the fixel tool draws each fixel as a line, coloured
  by direction or a value; peaks images (3 × N) draw as lines too.
- **DSI Studio**: per-voxel ODF glyphs on the slice from its fib file
  (sampled ODFs on its own sphere), coloured by direction, and fibre
  directions as lines; a "flip x/y/z" for bad b-vectors.
- **Freeview**: `-v dti_V1.nii:colormap=... ` with `-dti V1 FA`: a colour
  map of the principal direction weighted by FA; lines for vectors.

The plugin follows FURY's slicer: one glyph per voxel of the section,
min-max normalised by default, coloured by direction; peaks and vectors as
lines through the centre; tensors as ellipsoids coloured by the principal
direction, dimmed by FA. ODFs and ellipsoids are both ray-cast (below), as
FURY's newer SH glyphs are: a quad per glyph and the surface found per
pixel, no mesh.

### Ray-cast ODFs

An ODF glyph is its coefficients (45 for order 8), not a mesh. In the
worker (`glyphs.ts`):

- The function's values at an icosphere's 162 vertices give its lowest and
  highest, as the meshes had them (min-max normalisation, FURY's); then
  each vertex that is a local maximum within the top 30 % of the range is
  climbed to the peak near it (two-dimensional Newton steps on the sphere,
  the gradient and curvature from five values around; about a dozen
  evaluations a peak). A mesh drawn through the vertices cut each lobe's
  tip flat; the ray-cast surface is the function itself, so its true peak
  is what normalises (radius 1), and 1.02 times it bounds the glyph.
- The coefficients become one homogeneous polynomial of degree lmax in
  x, y and z (`sh.ts`, `monomialMatrix`): each term P_l^m(cos θ)·cos mφ is
  a polynomial on the unit sphere (sin^m θ cos mφ = Re (x + iy)^m),
  and lower orders are raised to degree lmax by (x² + y² + z²)^k, which is 1
  there. A degree-8 polynomial in three variables has 45 monomials, as many
  as the coefficients, so nothing grows. The normalisation (radius =
  a·f + b) is folded in, so the glyph's radius towards a direction d is
  max(0, f(toData d)). This works for all four bases alike; the shader
  never sees the basis.

In the renderer (`render.ts`) each glyph is a quad covering its bounding
sphere (the same projection as the ellipsoids'). The fragment shader reads
the glyph's coefficients (12 RGBA texels for order 8) and walks the pixel's
ray through the sphere in steps of about two pixels (10 to 48 steps),
testing |p| − r(p/|p|): outside positive, inside negative. At the first
step inside it narrows the crossing by six bisections and a secant. The
polynomial is written out term by term for the glyph set's order (the
shader is made per order), with x², x³, … computed once: about 140
multiplications an evaluation and no loops. The normal is the gradient of
|p| − r(p/|p|), r's part by differences along the sphere (two more
evaluations); the colour is the point's direction (|x|, |y|, |z|), the
lighting the meshes' (`0.3 + 0.7 |n·v|` and a small highlight), the depth
written (so glyphs hide each other and sit in the 3-D view among
Neuroglancer's own drawing, lifted towards the eye as before). On the 2-D
views' canvas a ray that misses but passes within a pixel of the surface
(radially) covers part of the pixel (alpha to coverage); in the 3-D view
the edge is hard.

The shader's polynomial gives DIPY's values (through `shMatrix`, itself
tested against DIPY) to within 7 × 10⁻⁷ for every basis and order 2 to 12,
run on the GPU (SwiftShader) at 256 directions; `tests/sh.test.ts` checks
the same sums in JavaScript (`evaluateMonomials`), and that each glyph's
true peak (on 6 000 directions) is within its bound.

Measured as the ellipsoids were (the same random-crossing ODFs, order 8,
in a grid filling a 1000 × 700 canvas, each frame timed to a `readPixels`,
headless Chrome on SwiftShader, so only ratios mean anything; the meshes
as they were before):

| Glyphs | Mesh, 162 vertices | Mesh, 642 vertices | Ray-cast |
|---|---|---|---|
| 1 000 (26 px) | 121 ms | 474 ms | 49 ms |
| 4 000 (13 px) | 470 ms | 1 830 ms | 99 ms |
| 16 000 (7 px) | 1 895 ms | | 320 ms |
| 50 000 (4 px) | 5 730 ms | | 950 ms |

So 2.5 to 6 times the glyphs per frame of the coarse mesh, and about 10 to
18 times those of the fine mesh used for big glyphs, with a smoother
surface. The worker's time per glyph rises (finding the peaks and the
polynomial): 66 ms for 1 000 glyphs and 335 ms for 16 000, against 12 and
206 ms for the meshes' radii; what it sends is 46 numbers a glyph instead
of 162 or 642. A first version that evaluated the harmonics in the shader
by their recurrences (loops over l and m) was slower than the coarse mesh
(594 ms for 1 000); the polynomial is what made it pay. In the app (the
Stanford HARDI CSD store, four panels at 2 mm, and the 3-D layout at 8 mm
with about 740 glyphs) the pictures match the meshes'.

### Ray-cast ellipsoids

A tensor glyph is its three semi-axes (9 numbers, from `glyphs.ts`), not a
mesh. `render.ts` draws one quad per glyph: the vertex shader takes the
projection's derivative at the glyph's centre and gives the quad the axes
of the ellipse the ellipsoid projects to (exact for the 2-D views, which
are orthographic; under the 3-D view's perspective a little larger, by the
glyph's size over its distance, plus two pixels). The fragment shader casts
the pixel's ray (the inverse projection of the pixel at the near and far
planes, and at the centre's depth for a point near the glyph) into the
frame where the ellipsoid is the unit sphere, solves the quadratic, and
from the nearer meeting gets the surface normal (the inverse semi-axes'
transpose times the point) and the depth, which it writes, so glyphs hide
each other and sit in Neuroglancer's 3-D view as a mesh did (the same lift
towards the eye). Lighting and colour are the mesh's: the colour by
principal direction dimmed by FA, `0.3 + 0.7 |n·v|` and a small highlight.
On the 2-D views' canvas (multisampled) the edge is smoothed by alpha to
coverage, from how far the ray passes from the ellipsoid in pixels; in
the 3-D view, whose buffers Neuroglancer owns, the edge is hard, as the
mesh's was.

Measured on a page drawing the same random tensors, in a grid filling a
1000 × 700 canvas, with the mesh renderer as it was and with ray-casting,
each frame timed to a `readPixels`, in headless Chrome on SwiftShader (a
CPU renderer, so only the ratios mean anything):

| Glyphs | Mesh, 162 vertices | Mesh, 642 vertices | Ray-cast |
|---|---|---|---|
| 1 000 (26 px) | 120 ms | 460 ms | 22 ms |
| 4 000 (13 px) | 500 ms | 1 810 ms | 56 ms |
| 16 000 (7 px) | 1 850 ms | | 210 ms |
| 50 000 (4 px) | 5 630 ms | | 760 ms |
| 100 000 (3 px) | 11 200 ms | | 1 240 ms |

So in the time the mesh drew 1 000 glyphs, ray-casting draws about 9 000;
against the finer mesh used for big glyphs (642 vertices), about 20 times
as many. On a GPU both are far faster; the vertex work the ray-cast saves
is the larger part there too. The worker's work per glyph also drops (9
numbers instead of a radius per sphere vertex). In the app (a DTI NIfTI of
DIPY's Stanford HARDI sample, four panels, about 240 glyphs at 2 mm, the
same scene before and after) the plugin's five draws took 302 ms with
meshes and 19 ms ray-cast, and the pictures match.

### Spherical harmonic bases

Symmetric (even orders only) real SH, coefficients ordered l = 0, 2, 4, …
and m = -l … l within each order: 6, 15, 28, 45, 66, 91 coefficients for
lmax 2, 4, 6, 8, 10, 12. On the complex Y_l^m of scipy (Condon-Shortley
phase included):

| Basis | m < 0 | m = 0 | m > 0 | Who writes it |
|---|---|---|---|---|
| `descoteaux07` legacy | √2 Re Y_l^\|m\| | Y_l^0 | √2 Im Y_l^m | DIPY by default (`legacy=True`) |
| `descoteaux07` | √2 Re Y_l^m (= (-1)^m × legacy) | Y_l^0 | √2 Im Y_l^m | DIPY with `legacy=False` |
| `tournier07` | √2 Im Y_l^\|m\| | Y_l^0 | √2 Re Y_l^m | MRtrix3; DIPY with `legacy=False` |
| `tournier07` legacy | Im Y_l^\|m\| | Y_l^0 | Re Y_l^m | MRtrix 0.2 (not orthonormal) |

`sh.ts` gives DIPY's values in all four to 1e-6 (`tests/sh.test.ts`,
against `dipy.reconst.shm` 1.12). The two families differ in which of
sin and cos goes with negative m, so reading a file in the wrong one gives
glyphs mirrored or scrambled, not merely flipped.

How a file says its basis: mostly it does not. NIfTI has no field; MRtrix's
`.mif` is always tournier07 (and scanner space); DIPY's PAM5 (HDF5) stores
coefficients, sphere and peaks but not the basis name (readers assume
descoteaux07); BIDS' derivatives proposal for diffusion models (BEP016)
gives a sidecar `"OrientationEncoding": {"Type": "sh", "SphericalHarmonicBasis":
"MRtrix3" | "Descoteaux", "SphericalHarmonicDegree": 8, "Reference": "xyz" | "ijk"}`.
This plugin reads the same facts from the store's group attributes:

```json
"orientations": {"type": "sh", "basis": "descoteaux07", "legacy": true, "lmax": 8, "frame": "voxel"}
"orientations": {"type": "tensor", "order": "dipy", "frame": "voxel"}
"orientations": {"type": "vector" | "peaks", "frame": "world"}
```

and otherwise assumes: the kind from the number of components (3 a vector,
6 a tensor, 15/28/45/… SH, other multiples of 3 peaks), the basis as DIPY's
default, the frame as the voxel axes (world for tournier07). The panel says
what was assumed, and each can be set there.

### Whether it is read the right way

`check.ts` looks at a 48³ block of the finest level about the position, by
itself when something was assumed and the block decodes to at most 64 MB,
or when asked (512 MB). Two signs:

- **What is negative.** A tensor's eigenvalues and a fibre ODF's values
  should not be. For each order, the share of tensors with a negative
  eigenvalue; for each basis, how much of the ODFs is below zero. Another
  reading is offered when its share is less than 0.6 times the present one's
  and at least 0.02 lower.
- **Whether directions run on.** From each voxel, the next one along its
  main direction should point much the same way; with an axis mirrored it
  does so less. A mirrored axis is offered when it scores more than 1.04
  times the present reading.

On DIPY's Stanford HARDI sample, computed apart in Python over the finest
level, tensors score 0.53 as they are against 0.45 to 0.48 with an axis
mirrored, and the ODFs 0.54 against 0.48 at best; 4.5 % of the ODFs is
negative in their own basis, against 8.5 to 14.5 % in the others. Read in
FSL's order, 86 % of DIPY's tensors have a negative eigenvalue. The limits
were set on that one subject and on synthetic fields, so they are a first
setting, not a calibration. How well directions run on does not find a wrong
tensor order (a wrong one can score higher), and `tournier07` legacy is
never offered: it is `tournier07` with most terms smaller, so it looks less
negative whichever the file was written in. A field of straight
parallel fibres scores the same mirrored, and the panel then says it cannot
tell.

### Directions and frames

DIPY and FSL give directions along the image's voxel axes (b-vectors in
voxel space, with FSL's x flip for neurological images); MRtrix in world
(scanner) coordinates. The plugin places glyphs in RAS millimetres and turns
each sphere direction into the data's frame before evaluating (the voxel
frame is the level's voxel-to-RAS matrix with its columns normalised), so
glyphs stay aligned on oblique or flipped images. **Mirror** x, y or z negates a
data axis, as mrview and DSI Studio offer, for b-vectors with the wrong
sign.

A layer moved from where its store puts it (Registration, or its transform
edited) moves its glyphs too: the change from the layer's default transform
to its current one (`ViewerApi.layerTransform`) is applied after placing
each glyph from the store, in the 2-D views and the 3-D view.

### ODF shapes and peaks

An ODF is drawn as its shape (the default) or as lines along its peaks:
the sphere's vertices (642, about 8° apart) at least as high as all their
neighbours, positive, at least half the highest, one of each opposite pair,
up to three, each as long as its value over the voxel's highest (as MRtrix's
`sh2peaks` with its defaults, roughly). **Hide the less directional** leaves out
voxels whose GFA (SH) or FA (tensors) is lower, for a quieter picture
outside the white matter.

### Tensors

Six components in one of three orders: FSL `dtifit` (Dxx Dxy Dxz Dyy Dyz
Dzz, the default), DIPY `lower_triangular` (Dxx Dxy Dyy Dxz Dyz Dzz),
MRtrix `dwi2tensor` (Dxx Dyy Dzz Dxy Dxz Dyz). Eigen-decomposition in
closed form (Smith's eigenvalues; the most distinct one's eigenvector from
cross products, the other two by one rotation in the plane across it), the
same code as the app's NIfTI reader uses for log-Euclidean levels (copied:
plugins import the platform only through the SDK; a test keeps the two
identical, and checks both against Jacobi rotations, `tests/jacobi.ts`).
It was Jacobi rotations, about 3–4 µs a tensor, which once ellipsoids were
ray-cast was most of the worker's time for a tensor read; closed form is
about 0.25 µs, and 100 000 tensors' glyphs take about 140 ms in Node
instead of 390. The ellipsoid's semi-axes are the eigenvalues over
the largest (never under 0.08, so a disc still shows).

### Levels and what is read

For each 2-D view: the view's projection (four points through
`panel.project`) gives an affine map from RAS mm to the screen; the level is
the finest whose voxels are at least **Spacing** pixels apart (the coarsest
when none is, then every second, third … voxel of it, each glyph drawn that
much larger, so that they stay apart); the voxels read are those of a box around what the view
shows (with a quarter's margin, so panning does not read again at once)
that lie in the section's slab (the plane's voxels: one per line across
it). Where that level would give more than **Most glyphs in a view**, the
next coarser that does not is used, and none when even the coarsest would
("zoom in"); nor are glyphs drawn under 4 pixels apart. A read starts once the view has settled for 100 ms; the
glyphs shown stay until the new ones arrive, so zooming in shows the coarse
glyphs until the finer load in below. Chunks are cached in the worker. A
read that fails is said in the panel's status line and not tried again for
that view until **Retry** (or the view wants something else).

Ellipsoids and ODFs are ray-cast (above), so the cap limits reading and the
worker's work more than drawing.

Each 2-D view's glyphs are redrawn, on the plugin's canvas, only when the
view moves or new glyphs arrive (Neuroglancer draws many frames while
chunks load), and into Neuroglancer's screenshots (`ui.screenshotOverlay`).

The plugin never coarsens: a store's levels are taken as they are. For SH
the mean of a box's coefficients is the mean ODF of the box (SH are linear),
so a pyramid of means (as `tools/make_dipy_example.py` writes, and as the
app's NIfTI reader makes for a 4-D NIfTI read in place) gives sensible
coarse glyphs.

Tensors are not averaged that way. A plain mean of the six components
swells tensors that point different ways: two cigars crossing at right
angles average to a fat disc of twice their volume (its determinant
larger than either's), and FA drops. The log-Euclidean mean (Arsigny et
al., 2006: the mean of the matrix logarithms, exponentiated) keeps the
determinant at the geometric mean of the box's determinants. Tensors that
are not positive definite (the zeros around a brain, a fit with a negative
eigenvalue) have no logarithm and are left out of a box's mean; a box with
none is zeros (no glyph). So:

- `tools/make_dipy_example.py` and the synthetic stores in `tests/` write
  tensor pyramids of log-Euclidean means.
- The app's NIfTI reader (`src/virtual/images/nifti.ts`, the maths in
  `src/virtual/images/tensors.ts`) makes coarser levels log-Euclidean when
  the image holds six float components a voxel, all in each chunk, and
  either its header's intent is NIFTI_INTENT_SYMMATRIX (1005; NIfTI stores
  the lower triangle by rows, which is DIPY's order, as DIPY's
  `nifti1_symmat` writes) or the page asks. The plugin asks: when it draws
  such a NIfTI as tensors it sends the store `{ tensor: <order> }`
  (`WorkspaceApi.local.send`), and `{ tensor: null }` when it draws it as
  something else; when that changes the levels, the worker forgets its
  chunks and Neuroglancer reads the image again (`reloadData`). Most DTI
  NIfTIs (FSL's `dtifit`, MRtrix, DIPY's plain `save_nifti`) set no intent,
  so this is how they get log-Euclidean levels; it follows the **Tensor
  order** setting (a wrong order gives wrong means, as it gives wrong
  glyphs). A 6-volume NIfTI marked as a time series (one volume per chunk)
  keeps plain means.
- The panel says which the open NIfTI's coarser levels are.

The decomposition is closed form (Smith's eigenvalues, the most distinct
one's eigenvector from cross products, the other two by one rotation), no
iterations: about 0.25 µs a tensor, so a 128³ level of six components
averages to 64³ in under a second in one thread (`tests/virtual_zarr.test.ts`
times it).

### The 3-D view

The glyph sets of the 2-D views are drawn in the 3-D view too (draw3d,
depth-tested with Neuroglancer's own drawing): the same voxels on the same
sections Neuroglancer shows there. Each glyph's depth is lifted towards the
eye by its radius, so the half behind its section is not hidden by the
section. With no 2-D views (the 3-D layout), three planes along the level's
axes through the position, within a box that keeps under the cap.

### Behind the glyphs

A tensor's or an ODF's first component means little by itself, so the plugin
writes the image layer's shader (`shader.ts`), after renaming its component
axis to a channel dimension (`c^`) so the shader sees all components:

- **How directional**: tensors, FA; SH, the root of the sum of squares of
  every coefficient but the first, over the image's strongest (the 98th
  percentile of a 32³ block from the middle, at the finest level that is
  cheap to read and not nearly empty there); vectors, their length. GFA is not used for SH: in a sharp (CSD) ODF it is high
  nearly everywhere, noise included, and the map would be all white.
- **Direction**: |x|, |y|, |z| of the principal direction (vectors: the
  vector; tensors: the principal eigenvector by power iteration; SH: the
  principal eigenvector of the order-2 terms' quadratic form, which between
  crossing fibres is neither's), times the same strength.
- **Nothing**, so that an image beneath shows.

An image with no shader of its own is given one when it opens, as part of
the same undo step: the first; the second when its strength is the same
everywhere (unit vectors); the third when another image is in view.
Workspaces saved before this (no `autoBackground` in their state) are left
as they were. The map follows a change of how the image is read.

Neuroglancer shows a channel dimension only when each chunk holds all of
it, so the maps need stores chunked whole along `c` (as
`make_dipy_example.py` and the synthetic stores are). A 4-D NIfTI read in
place keeps its fourth axis whole in each chunk when it is short (≤ 128)
and the header does not mark it as time; a time series stores one volume per
chunk and gets glyphs only. Its fourth axis, `t`, is made a local dimension
of the layer (`t'`) when the plugin opens it, so the views do not step
through components.

### One image, not one per value

Neuroglancer opens an image with channels, added by its address, as a
coloured layer per channel (`multi_channel_setup.ts` in the fork): 45 for
an ODF. `split.ts` knows them by the shader Neuroglancer writes; while glyphs
are on and the file says it holds directions, or has 15 values or more, the
plugin keeps the first and takes the rest away, as part of the step that
opened it. Six or nine unsaid values could be dyes: the panel offers it.

### One voxel

The panel reads the voxel under the pointer (else at the position), of the
finest level now drawn: its peaks refined on the sphere, or its principal
axis; FA, MD and eigenvalues as Freeview and mrview report them; GFA; all in
RAS after the frame and mirroring. The words name the nearest axis, the
angle from it, and where it leans at that axis's right, front or top end.
Sides come from the axes' OME-Zarr `orientation` when all three give one.

### Stores

OME-Zarr 0.5 (Zarr v3) and 0.4 (Zarr v2, `.zarray`, C or Fortran order:
the shared readers' `zarr2.ts` presents each array's metadata as v3's),
0.6 coordinate systems (through the shared readers' `ome.ts`), and 4-D NIfTI read in place by the
app. Axes: one component axis (`type: "channel"`, or named `c`, or a
NIfTI's `t`) beside x, y and z. Any other axis is read at index 0 when it
is size 1, as the shared readers read one (bioformats2raw's tczyx with one
time point); when the channel axis is size 1 and one other axis is not,
the components are taken along that one. A time axis of more than one
point beside the components is refused, with what it has.

An image that cannot be opened is tried three times (after 2 s, then 4 s),
then its error is shown with **Retry**. The 2-D glyphs' canvas holds a
WebGL2 context of its own; when the browser takes it back (it keeps only so
many, and Neuroglancer, Luxar and Anatomical rendering hold some), the
panel says so, the glyphs return when the context is given back, and
**Retry** asks for a new one on a new canvas.

## A real example

`tools/make_dipy_example.py` fits DIPY's Stanford HARDI sample (2 mm, 150
directions; downloaded by DIPY) with CSD (lmax 8) and a tensor model, and
writes each as a four-level OME-Zarr with `orientations` attributes:

```sh
python3 -m venv dipy-env && dipy-env/bin/pip install dipy zarr
dipy-env/bin/python plugins/orientations/tools/make_dipy_example.py OUT [--slab]
```

(about 40 MB for the whole brain, in a minute or so; `--slab` fits 24
axial slices). Serve
`OUT` over http with CORS and add `zarr3://http://…/stanford_hardi_csd.ome.zarr/`.

## Tests

`npx vitest run plugins/orientations`: SH against DIPY in all four bases,
fits, quadratic forms and GFA; tensor orders, eigenvectors, FA; a coarse
tensor level keeping the geometric mean of its box's determinants; synthetic
multiscale stores (crossing fibres as SH, a tensor field, a vector field;
`tests/synthetic.ts`) read through the reader by slab, and their glyphs; the
level chosen by zoom and the cap, a section's geometry, a moved layer, ODF
peaks. With
`ORIENTATIONS_WRITE=<folder>` the synthetic stores are also written to disk,
to serve and look at. `tests/tensors.test.ts` and the tensor cases in
`tests/virtual_zarr.test.ts` check the log-Euclidean means: two diagonal
tensors give the geometric mean of their eigenvalues, determinants are
kept where the plain mean swells them, tensors that are not positive
definite are left out with no NaN, the three orders agree, and the NIfTI
reader's levels (by intent, and by message) match.

The plugin also offers a service, `orientations.status`, with the lines its
panel shows and counts of reads and draws, which is how the headless browser
checks read what each view shows.

## Owner

The ngplatform maintainers.
