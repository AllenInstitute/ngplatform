# Registration

![Rotating a template by hand, live](../../docs/images/plugins/registration.png)

Places one layer onto another: automatically by their brightness, by hand
(as Freeview's Transform Volume tool), from landmark pairs, or from a
transform file; compares the two in the views;
straightens it with four landmarks; warps it through the pairs; and saves
the transform, or the moved image as NIfTI, FreeSurfer (`.mgz`, `.mgh`) or
OME-Zarr. After
Freeview (FreeSurfer), the landmark registration of Neuroglancer by Forrest
Collman and Sean Martin (google/neuroglancer pull request 883: pairs
refitted from their raw coordinates after every change) and ngtools by Yaël
Balbastre (transform files, moving-to-fixed RAS mm).

| File | What |
|---|---|
| `manifest.ts` | The Registration panel, Alt+F / Alt+M, the state slice, the user guide |
| `plugin.ts` | The panel (cards drawn once, then updated in place): moving by hand, straightening, pairs, fitting and applying, the landmark layers (and points dragged in them read back), warping, import, saving |
| `align.ts` | Aligning by brightness: normalised mutual information, coarse to fine, and when to refuse a result. No DOM, no Neuroglancer |
| `compare.ts` | The lines put round an image's shader to compare it with another (checkerboard, wipe), and taken off again |
| `wipe_line.ts` | The line dragged over the 2-D views for the wipe |
| `straighten.ts` | Freeview's landmark straightening: the line #1 → #2 onto one axis, #3 → #4 as near another as it can |
| `manual.ts` | Freeview's translate, rotate, scale and flip, composed as `LayerMRI::DoTransform` does; its slider ranges |
| `fit.ts` | Translation, rigid and similarity (Horn's quaternion method), affine (least squares); residuals |
| `formats.ts` | Plain 4 × 4, ITK / ANTs `.txt`, FreeSurfer `.lta` (RAS to RAS with both volumes' geometry; VOX to VOX read); read only: MNI `.xfm`, ANTs binary `.mat`, `register.dat` and FSL `.mat` (with both volumes' geometry) |
| `volume_io.ts` | Resampling (nearest, trilinear, cubic B-spline with its prefilter) and the enlarged grid; the memory a save needs (`saveBytes`); the writers (NIfTI, MGH, OME-Zarr, zip) are the platform's (`src/virtual/out/volume.ts`) |
| `blocks.ts` | Saving at full resolution however large: OME-Zarr in 256³ blocks (levels 0–2 per block, the coarser ones from level 3 in memory), NIfTI and MGH in slabs of z planes made of 256-wide tiles; each part resampled from only the source box it needs |
| `save_worker.ts` | Off the main thread: reads two layers' stores and aligns them (`align`), or reads one and writes it moved |
| `warps.ts` | Warp files of ANTs, FSL, SPM and FreeSurfer into one form (`src/virtual/warp_field.ts`): linear maps with a small displacement field between |
| `warp_layers.ts` | A warp applied to the scene's layers: bent as viewed, or copied with their points moved |
| `fit_panel.ts` | Bending with the tools installed on this computer (`runner` jobs `fit` and `template`; settings and cards from `../tools/{form,controls}.ts`): where a fit begins, and the warp shown where the two images are |
| `warp_panel.ts`, `warp_worker.ts` | The panel's part for warp files; reading them, and whole remote stores of lines, off the main thread |
| `tests/` | `npm test` runs them: the maths and formats, and the Registration class and its panel against a fake context and worker (`panel.test.ts`) |

Only 3-D layers (rank 3) can be moved: `candidates()` leaves out 2-D
sections, images with channels and time series, and the panel names them
with their rank (`notOffered`).

**Aligning.** The worker reads, of each image, the finest level of at most
256 × 256 × 256 voxels; an image whose coarsest level is larger is averaged
down, and refused over 512 MB. The score is `2 (H(A) + H(B) − H(A, B)) /
(H(A) + H(B))` over a jittered grid of points of the smaller image, 0 to 1.
Turned every way round, the image is searched from 24 right-angle turns and
smaller ones about them, position and angle first; the best places are
refined finer and finer, sizes and shear freed after. Nothing moves when
less than 30 % of the points overlap, the score is below 0.02, a second
search from elsewhere ends more than two voxels and half a per cent of the
image's size away, or a placement elsewhere scores over 80 % of the best
one's. The move found is in RAS mm, applied after the layer's present
placement (`multiply4(move, physical(t))`), its axes put in the layer's own
order (`permute`).

When size or shear may change, the search also ends with position and angle
only, refined from the same place. If the two placements are clearly apart
(more than two voxels and half a per cent of the image's size, over the box
the image fills), both are given and the panel offers both. The size makes
the outlines meet whether it truly changed or the images show different
parts, so neither the score nor the overlap says which is right. What tells
them apart is the match of the points well inside both images at both
placements (`inside`): the size is applied first only when that is over 1.1
times better with it (`INSIDE_GAIN`); otherwise, or with too few such
points, position and angle are. In 25 searches on a few pairs of brains whose
placement was known (sizes changed by up to 10 %, or the outer 8 to 14 mm
taken off one), the one chosen was the nearer to it; the 1.1 was set on
these same pairs. It is not proof: when the size
truly changed and the images also show different parts, both were wrong (T1
against FA, shrunk to 0.95: 5 and 8 mm), and two that agree on a wrong place
show nothing more (the same pair, enlarged to 1.077: 8 mm).

Measured on the 1 mm MNI T1 and a copy with its contrast inverted, turned
12°, shifted and shrunk to 0.95, over 2,000 points in the brain, against
the known placement: 0.05 mm root mean square from the start as given
(16.5 mm off), and 0.04 to 0.06 mm from 48 random starts up to 180° and
145 mm off. Searching only near, 0.04 to 0.06 mm from 30 starts turned up
to 60° and shifted 20 mm. That pair is one brain with itself, so these
say the search works, not how well two different scans are aligned. A T1
brain and the FMRIB58 FA template, both in MNI space but covering different
parts, ended about 1 mm from where their files put them with position and
angle (applied first), and 8 to 9 mm from it with size or shear.

**Comparing** changes only the upper of the two layers: its opacity
(blend), or its shader, which `compared()` wraps and `uncompared()` gives
back. What it was is in the state (`compare`), so a link opens as it was
and Off still restores it. Turning the plugin off restores it too, before the
page reloads (`turnedOff`). The matrix last given by aligning, a switch or a
file is in the state as well (`at`): the undo history leaves a layer's
transform out, so without it a switch would not be a step of its own.

**Memory.** Saved into a file or folder chosen in the page, the full
resolution is written in parts (`blocks.ts`). A save made in memory (a
download) needs the source, the output and its file, and for cubic the
B-spline coefficients, a 64-bit float a source voxel (`saveBytes`): the
worker takes the finest level whose save fits in 512 MB, and refuses one
that would need more than four times that. Cancelling stops resampling
at the next plane and removes an OME-Zarr folder the save had started.

**Warp through the pairs** adds a layer computed by chunkmirage's engine
(the platform's `workspace.computed`, with a `warp` in place of ops): a
thin-plate spline from the fixed points to the moving ones
(`src/virtual/warp.ts`), each output voxel (on the moving image's grid and
levels, in the fixed space) sampled trilinearly where the spline takes it;
a chunk reads only the box of the moving level it maps into. The pairs are
taken in x, y, z order (fixed by the layer's output dimensions' names,
moving by its own).

**Warp files.** Whatever the program, a file is read as the place each sample
of a grid on the image that stays goes to in the image that moves. Its linear
part, by least squares, is taken out, so the displacements are small: the
coarser levels and the way back (`PointMover.toFixed`, step by step) rely on
that. The result is kept as a `.vwarp` file for the visit, which the service
worker serves as an OME-Zarr 0.6 transformation
(`src/virtual/images/warps.ts`); a layer names it as its `transformSource`,
with its placement now put before it (`prependTransform`). Neuroglancer bends
such layers itself. Zarr Vectors layers are read again from their file wrapped
with the warp (`.vbent`, `src/virtual/vectors/bent.ts`), each point moved as it
is read. A bent layer has no `sources` for plugins, and `layerSourceUrl` gives
none, so no tool measures its data at the wrong place. FSL counts along the
voxels as a file stores them: `asStored` (`volume-view/volume_reader.ts`)
gives those, for FLIRT's `.mat` and `register.dat` too.

Checked on FreeSurfer's sample head fitted to the MNI 2 mm template (SPM: to
its own): images of x, y and z moved by each program, and 1,000 places
compared. Largest difference 0.0002 mm for ANTs (field and affine, field,
`.h5`), FSL (coefficients, fields of places and of displacements), SPM 12
(`y_`) and FreeSurfer (`mri_synthmorph`'s `.mgz` and `.m3z`,
`talairach.m3z`). There and back again: at most 0.0008 mm.

Neuroglancer keeps a layer transform's linear part as a ratio of physical
lengths and its translation in multiples of the output scales; `physical()`
and `neuroglancer()` in `plugin.ts` convert to and from millimetres.

Checked against FreeSurfer 7: `register.dat` and FSL `.mat` read to the
matrices `lta_convert --inreg` / `--infsl` give (in `tests/fixtures`);
`lta_convert` reads the LTAs written here
(its VOX to VOX and ITK conversions read back to the same matrix), and
`mri_vol2vol --lta` resamples to the same image as Save image (trilinear to
about 1e-6, nearest neighbour identical, cubic B-spline to the rounding of
an integer image: at most 0.5 on FreeSurfer's uchar norm.mgz).
