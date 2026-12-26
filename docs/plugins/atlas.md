# Atlas

![FreeSurfer's aparc+aseg in the Atlas panel](../images/plugins/atlas.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the
**Atlas** panel in the Tools section, under *Labels* ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/atlas)

The regions of a segmentation (a label image: each voxel holds the number of
its region) with their names, their volumes on the left and the right, and
where they are. The panel finds which table of names fits the image, and the
list and the views follow each other. It also fits an atlas to a brain image
of your own, and counts the cells in each region.

## Using it

1. Open a segmentation: a FreeSurfer `aparc+aseg.mgz` or `aseg.mgz`, a
   NIfTI label image, an OME-Zarr, N5 or precomputed segmentation. With
   none, the panel offers **Open data…**; an image layer that looks like
   labels can be made a segmentation there (any other, by **Show as
   labels** in its **⋯** menu under **Layers**). With several, choose the
   **Layer**.
2. **Which atlas is this?** shows when the layer has no table of names. The
   panel reads which values the image has, at a small level, and compares
   them with the tables that come with the app (FreeSurfer, Schaefer, Yeo,
   Harvard-Oxford). It applies nothing by itself; **Use these names** gives
   the layer a table's names and colours, as one undo step. How to read what
   it says:
   - *The values in this image fit one table*: the table has at least 95 %
     of the values, and something besides says it is the one: its left and
     right names lie on opposite sides of the image, or its numbers are ones
     few images would have by chance.
   - *N tables fit*: the image can't tell between them (Schaefer's 100
     parcels in 7 or in 17 networks have the same numbers and sides). Point
     at a region you know in a view: each table shows what it calls it.
   - *One table has these values, but…*: only the numbers agree. Any list of
     48 regions has the values 1 to 48. Check a region you know first.
   - *None fits*: the regions are listed by number. The Allen Mouse CCFv3
     structures are compared with **Download and compare** (from the Allen
     Institute); a table of your own is read in the layer's Rendering tab,
     **File…** beside *Lookup table*.
     (A label image you add is given its table without asking when one
     [clearly fits](../guide/interface.md#lookup-tables).)
   - A mask or a few objects (one or two values) are not compared.

   **Names from** chooses a table yourself at any time (the same as Rendering
   › Lookup table). If it names less than the whole image, a line says how
   many of the values it has, with **Which table fits?**, and the values it
   does not name are listed in a group of their own.
3. **Regions** lists them (its badge is how many the image has):
   - **FreeSurfer's labels** by tissue, a region's left and right labels in
     one row (*Hippocampus*); open the row for the two under FreeSurfer's own
     names. **Schaefer's parcellations** by network, then hemisphere. **Allen
     CCF** by the ontology's hierarchy, with acronyms. **Other tables** as a
     list, left and right names in one row where they come in pairs.
   - The volumes: **Left** and **Right** where the names say the side, one
     number between the two for a region on neither. In a panel wide enough,
     **R − L** is the difference in per cent of the mean of the two. Left and
     right are as the names say, not measured from the image.
   - **From a view to the list**: point at a region to read its name and
     path; its row, or the closest one open, is marked. Click it (without
     dragging) and the list opens at it.
   - **From the list to the views**: click a region and the views go to its
     voxel nearest its centre, with a box showing how far it reaches, one for
     each side. The boxes are drawn while the panel is open.
   - Under the list, the region chosen: its volumes, and **Both**, **Left**
     or **Right** for what the buttons act on. **Show only** hides the
     layer's other regions (so does a double-click), **Also show** adds this
     one to those shown, and **Show all** shows them all, meshes too.
   - **Find a region** filters by name, acronym or value. **Only regions in
     the image** hides the table's others.
   - By keyboard, Tab reaches the list; Up and Down move, Right opens a
     region or goes to its first child, Left closes it or goes to its
     parent, Home and End go to the first and last, typing a letter goes to
     the next region starting with it, and Enter chooses.

## Fit an atlas to a brain

![The Allen atlas aligned to a mouse brain, before it is bent](../images/plugins/atlas-fit.png)

The card **Fit an atlas to a brain** brings an atlas's regions onto your own
brain image. The bending is done by a tool installed on your computer,
through [the runner](../guide/local-jobs.md); see [Registration](registration.md)
for the tools and how to add one.

1. Open your brain from the runner's folders (Activity › **Open a file…**):
   an OME-Zarr or NIfTI image with one channel.
2. Choose the **Atlas**. The list has the atlases
   [BrainGlobe](https://brainglobe.info) keeps on this computer; at a
   terminal, `brainglobe install -a allen_mouse_25um` fetches one. BrainGlobe
   fetches only the voxel size asked for, and only the sizes that are there
   are used. For an atlas of your own, open its image (the standard brain)
   and its regions (the label image made on it), and choose **In this
   scene**.
3. **Open the atlas** adds its image and its regions, with their names.
4. **Align it to the brain** turns, moves and stretches the two together to
   where the image matches your brain best. Look at it: it tells you when another
   placement matches about as well. If it is wrong, place
   the atlas's image by hand or with landmarks in Registration, with **Apply
   to all visible volumes** so that the regions follow.
5. **Fit it, and write the regions…** bends the atlas's image onto the brain,
   then writes the regions on your brain's own voxels, as a new label image
   beside it. **Regions on** says how fine: about the atlas's own voxels, or
   the brain's finest. The result opens with the atlas's names, and the
   warp is kept beside it.

**Look at the borders on your brain before using them**, in several places.
An atlas is one brain, or the mean of many. Damaged, missing or swollen
tissue is fitted as if it were whole, and no tool says where that happened.
The left and the right of a brain look alike, so an image whose file is
mirrored fits as well as one that is not.

**What to expect.** Three mouse brains imaged by light-sheet microscopy
(SmartSPIM brains 649098, 741224 and 681008, Allen Institute, CC-BY 4.0)
were fitted here to the Allen atlas with ANTs and the settings the card
begins with, in 3 to 7 minutes each, and compared with the regions that the
Allen Institute published for the same brains.

- On all three, the borders follow the edges that can be seen: the outline,
  the cortex, the white matter, the hippocampus and the caudoputamen.
- On 741224 and 681008, large parts (cerebellum, cortex, thalamus, midbrain,
  olfactory bulb) overlap theirs by 0.81 to 0.96, where 1 is the same. Single
  regions of 0.02 mm³ and more overlap by 0.44 and 0.32 (the middle one of
  about 575), and their centres lie 0.19 and 0.26 mm apart. A thin layer or a
  small nucleus is therefore less certain than its sharp border looks. Some
  of the difference is that the two atlas versions divide the hippocampus
  differently.
- On 681008, which is dim on one side, part of the cortex there was left
  outside by up to about half a millimetre, and the Allen Institute's borders
  are the better ones. Neither *The images look: different* nor *much*
  bending mended that.
- On 649098 the published regions lie back to front (the olfactory bulbs in
  the cerebellum), though their outline fits: an outline that fits does not
  show that the inside does.

## Cells in each region

The card **Cells in each region** counts cells by the region they lie in.

- **Cells** is the layer they are in: a table with x, y and z (CSV) or
  another point cloud, points drawn in the app, or a segmentation of the
  cells. In a segmentation each object is a cell, at the middle of its
  voxels (which for a curved object can lie outside it), and every voxel of
  its finest level is read.
- Both layers are taken **where the views show them now**. If one is moved
  after the count, the card says that the count no longer stands.
- **Every cell is accounted for**: so many in regions, so many where the
  image has no region, so many outside the image; together, all of them.
  Each is looked up in the finest level of the label image, in the voxel it
  lies in.
- **Near a border**: a cell close to another region, or to the edge of the
  labelled part, may belong on the other side. Those within the distance
  given (one voxel to begin with, at most five) are counted where they lie
  and reported apart, for the whole image and for each region.

A detection program often finds false cells along the edges of an image. They
are counted under *no region*, so look at that number too: for brain 649098
it was 39,468 of 109,739.

The tree then has **Volumes** and **Cells**: each region's cells with
everything under it, and how many a mm³ (or the left and the right, where the
names say the side). The density divides by the volume at the level counted,
which the line under the list gives. **Save CSV** gains the columns `cells`,
`cells_near_border`, both with everything under the region, and the density,
with rows for the cells in no region and outside, so that `cells` adds up to
all of them. **Save each cell** writes one row a cell: its place in the views
(mm), its region, and whether a border is near. At most 20 million cells are
counted at once, and 5 million written one by one.

## The volumes

A volume is the number of voxels times the size of one, with everything
under the region. The size is the image file's own: stretching the layer in
the scene does not change it. The line under the list says which resolution
level was counted. That is the finest level of at most 64 million voxels
first; when regions of the table are not seen there, a finer level that can
be read in about a minute follows and replaces it. **Measure at the finest
level** reads every voxel, however long that takes (its tip says about how
long). At a coarser level a region smaller than a voxel may be missed, and is
said to be not seen, not absent. An image whose smallest level is over 268
million voxels is not counted until you press **Count them all**, and only
the middle of it is read to find its table.

The progress shows in the panel, with **Cancel**, and in Activity. **Save
CSV** writes every region: its value, name and path, its own voxels and
volume, those with everything under it, the level counted, and its left and
right volumes.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
