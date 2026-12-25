# Registration

![Registration: rotating a template by hand, and the saved image overlaid](../images/plugins/registration.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the
**Registration** panel in the Tools section ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/registration)

Places one layer onto another: automatically, by their brightness; by hand,
as Freeview's Transform Volume tool; from landmark pairs; or from a
transform file. Bends one image onto another with a tool on your computer,
and layers with a warp file from ANTs, FSL, SPM or FreeSurfer. Compares the two in the views, then saves the transform, or
the moved image.

Only 3-D layers can be moved. A 2-D section, an image with channels or a
time series is not offered; the panel names the layers it leaves out and
why ("“movie” is 4-D").

## Using it

- **Moves** and **Stays:** until you choose, the layer that moves is the
  image added last (with two images or more: a scan opened onto a template
  opened first, say), and the one that stays the first other image shown.
  The first change you make keeps the choice. The file formats you pick for
  saving are remembered in this browser.
- **Align:** press **Align** and the layer is moved to where the brightness
  of one image best predicts the other's (mutual information), so the two
  may differ in contrast. It starts from where the layer is now, reads a
  level of each image of at most 256 × 256 × 256 voxels and says which, and
  runs in your browser; **Cancel** stops it, and the result is one undo
  step.
    - *May change* sets whether size, or size and shear, may change as well
      as position and angle. When the two images show different parts,
      size and shear can stretch one wrongly, so the image is then also
      placed by position and angle only.
    - *Search* looks every way round, or only near where the layer is.
    - **Before** and **Aligned** switch between the two placements, each
      switch one undo step. When the size changed and that puts the image
      clearly elsewhere, there are three: **Before**, **Position, angle**
      and **With size**, and the panel says how many mm the last two are
      apart. The size is applied first only if the images match better
      with it away from their outlines. When the images show different
      parts, they cannot say which is right: look at both.
    - *Match* runs from 0 to 1 and gives no error in mm: a better match is not
      proof of the right place, so check it in the views. *Two searches*
      is how far apart a second search from another start ended.
    - When no place can be trusted (little overlap, unrelated images, or
      another place that matches about as well), the layer stays where it
      was and the panel says why. Place it roughly by hand or from a few
      pairs, then align again near where it is.
- **Check:** **Blend** shows both images at once, **Squares** alternates
  them as a checkerboard, and **Wipe** puts the image that moves left of a
  line you drag in the views (or move with the arrow keys) and the one that
  stays right of it. Edges both show should run on across the line. **Off**,
  or turning the plugin off, draws them as before.
- **In the views:** the moving layer's box is drawn in each 2-D view. Drag
  inside it or on its edge to move the layer in the section's plane; drag
  the ring about the *Rotate around* point to turn it about the section's
  normal; drag a corner to scale it along its own axes (hold Shift for all
  three alike). The layer follows the mouse, and each drag is one undo
  step. Click its edge (or press **Edit in views**) to select it: a card over
  the view gives the rotation (°), translation (mm) and scale as readouts,
  **Flip** along each axis and **Restore**. While placing pairs the box is
  not drawn, so a click inside it is a landmark.
- **By hand, exactly:** *Exact values* (closed at first) has the
  Rotate, Translate, Scale and Flip tabs, along X (L-R), Y (P-A) and Z
  (I-S), each a slider and a typed value: the same transform the box sets.
  The layer moves as you drag. Rotate about the volume's centre or the cursor (the views' centre); **Move centre to
  cursor**; **Restore to original**. **Apply to all visible volumes** moves
  every other visible image and segmentation with it (clear it to put them
  back).
- **Straighten** (as Freeview's landmarks): mark four points at the
  views' centre (**#1 here** to **#4 here**), choose where the two lines
  go, then **Straighten**: the line #1 → #2 is turned onto an axis (the AC
  to the PC onto P → A, say) and #3 → #4 as near another as it can, about
  the volume's centre.
- **Landmarks:** **Place pairs** (as BigWarp's landmark mode): each click in
  a view places a landmark, a fixed point and then the same feature in
  the moving layer, until **Stop placing**; the panel says which comes
  next. Or ++alt+f++ places a fixed point at the mouse and ++alt+m++ the
  matching moving point. Landmarks show in the views as numbered points
  (fixed ones in Neuroglancer's annotation yellow, moving ones in its cyan, where the layer puts them): drag
  one to move it, and its pair is fitted again; its card (*Pair 1*) shows
  both points and, once fitted, the pair's error, and goes to the pair or
  removes it. Fit as translation, rigid, similarity or affine, with the
  residual of each pair; with **Live** the layer moves with each pair,
  otherwise **Apply**. Each pair has a button that goes to it, and a point
  dragged in the *landmarks (fixed)* or *landmarks (moving)* layer moves
  its pair too.
- **Warp through the pairs:** a new layer of the moving image bent so each
  fixed point lands exactly on its pair and smoothly between (a thin-plate
  spline; four pairs or more, not all in one plane). It is computed as you
  view it, nothing written, and its link carries the pairs. The moving
  layer stays as it was.
- **Transform files:** save or import FreeSurfer `.lta` (RAS to RAS with
  both volumes' geometry; if a volume's geometry cannot be read, it asks
  before saving without it), ITK / ANTs `.txt`, or a plain 4 × 4 matrix;
  import MNI `.xfm` (FreeSurfer's `talairach.xfm`), ANTs' binary `.mat`
  (`0GenericAffine.mat`), FreeSurfer `register.dat` (tkregister,
  bbregister) and FSL FLIRT `.mat` too. The last two are relative to both
  images' voxel grids: they are read against the image that stays, or the
  one chosen under *Onto the grid of*.
- **Moved image:** NIfTI, FreeSurfer `.mgz`/`.mgh` or OME-Zarr, resampled
  (nearest, trilinear or cubic; onto its own grid, its own grid enlarged to
  hold all of the moved image, or another image's) or with the voxels
  unchanged and the new placement in the header. Saved into a file or
  folder you choose (Chrome, Edge), the image is made at full resolution
  however large: NIfTI and FreeSurfer files slab by slab, gzipped as they
  are written, and OME-Zarr block by block, each part reading only the
  source it needs. Downloaded instead, it is made from the finest level
  whose save fits in 512 MB of memory (cubic needs more than trilinear);
  one that would need more than 2 GB is refused, saying what to do
  instead. **Cancel** stops a save and removes the OME-Zarr folder it had
  started.

Aligning was measured on one brain and a copy of it with inverted contrast,
turned 12°, shifted and shrunk to 0.95: about 0.05 mm from the known
placement, from starts up to 145 mm and any turn away. Two different scans
have no such known answer: look at them.

Checked against FreeSurfer 7: `lta_convert` reads the transforms, and
`mri_vol2vol` resamples to the same image.

## Bending one image onto another

A placement moves an image as a whole. Two brains differ from place to place, so one has to be bent. The **Bend** part does
that with a tool installed on your own computer.

1. Start the [runner](../guide/local-jobs.md) and pair it, then add a tool at a terminal:

    ```
    python -m ngplatform_runner tools add ants-fit
    ```

    | Tool | For |
    |---|---|
    | `ants-fit` | One image onto another, with [ANTs](https://github.com/ANTsX/ANTsPy). Works on copies of up to 2, 8 or 40 million voxels (**Detail**) |
    | `chunkreg-fit` | Large images, piece by piece, with chunkreg. The image that stays needs voxels as long as they are wide |
    | `ants-template` | The average of several images, each bent onto it |

2. Place the two images roughly on one another: **Align**, by hand or from pairs. The fit begins there.
3. Press **Bend it onto the one that stays…** and choose where the warp goes. The run goes on if you close the panel.
4. Look. The bent image is a new layer, compared with the one that stays. **Look at**, under Check, goes between the image as
   placed and as bent.

Neither image is changed. The warp is one NIfTI file, a displacement field as ANTs writes them, holding the whole way from one
file to the other; `NAME.made.json` beside it says what made it and the command that makes it again.

**Is it right?** Two images can be made alike by bending tissue where it does not belong, so how alike they look proves little.
Mark a few pairs on small features inside the brain before bending. The fit does not use them, and the panel says how far
apart they were before and are after. The panel also says how far the warp bends, and whether it folds.

The new warp is also the one of the **Warp file** part below: use it to take labels, tracts and points along, or, the other way
round, to bring an atlas's labels onto your image.

**Template from several images** makes the common shape of a group: the average of the images ticked, each bent onto it, over
several rounds. A warp for each image goes into a folder beside it, and **Show each image bent** adds them all.

Checked on two heads, a person's scan and the MNI template: 31 brain regions found separately in each (by SynthSeg, which neither
tool saw) lay 3.6 mm apart after **Align**, and 1.1 mm after bending, with ANTs and with chunkreg alike (medians). On a mouse brain
bent by a known amount and turned, chunkreg came within 49 µm of the truth in half of the places and ANTs' *quick* setting within
55 µm, from 268 µm. chunkreg was run on the processor only, comparing by brightness: its learned features and graphics cards were not
tried here. A template of six public heads came out as near to each of them as the one ANTs' own `build_template` makes (mean
correlation 0.955 and 0.953) and as sharp, while the heads bend a little farther to it (3.4 mm and 3.1 mm).

Not offered: elastix. Images must be on your computer, as NIfTI or OME-Zarr with one channel.

## Warp files

- **Open warp files…** reads the bending another program found between two
  images. ANTs: choose `1Warp.nii.gz` and `0GenericAffine.mat` together, or
  the composite `.h5`. FSL: FNIRT's coefficients (`--cout`) or a field
  (`--fout`, `convertwarp`); its millimetres are along the voxels of the
  images, so choose the image that was moved, and for coefficients the one
  that stayed. SPM: `y_….nii`. FreeSurfer: `.m3z`, or a warp as `.mgz`. The
  panel says how far it bends, and whether it folds anywhere.
- **Add warped layers** puts a warped layer beside each one ticked, starting
  from where that layer is now. Images, labels, and precomputed meshes,
  skeletons and annotations are bent as you view them, nothing written.
  Tracts, surfaces, neurons, points and drawn annotations are copied, with
  every point moved. A box becomes the box round its moved corners.
- **The other way round** takes layers of the image that stayed (its labels,
  an atlas) onto the image that moved.
- **Or an address**: an OME-Zarr transformation on a server, for layers bent
  as you view them.
- Tools that read an image's voxels (aligning, filters, segmentation, saving)
  do not take a layer bent as you view it, for its voxels are elsewhere than
  it shows them. The copies and the warp last for this visit: open the files
  again next time.
- Read against each program's own answer for 1,000 places in one head: within
  0.0002 mm for ANTs, FSL, SPM 12 and FreeSurfer. That says the files are read
  rightly, not that the program found the right bending: look at both images
  (**Check**, with the warped layer as the one that stays).
- Not read: ANTs' `1InverseWarp` (open `1Warp` and tick the other way round),
  warps in 2-D, FNIRT's cosine coefficients, TOPUP's and NiftyReg's files. A
  surface or a table on a server is moved from its own file, not its store.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
