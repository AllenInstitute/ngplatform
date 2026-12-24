# Atlas

![FreeSurfer's aparc+aseg in the Atlas panel](../images/plugins/atlas.png)

**Kind:** tool · **Off by default** (offered when you open a segmentation with a lookup table; or turn it on in the Plugins panel) · the
**Atlas** panel in the Tools section, under *Labels* ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/atlas)

The regions of a segmentation (a label image: each voxel holds the number of
its region) with their names, their volumes on the left and the right, and
where they are. The panel finds which table of names fits the image, and the
list and the views follow each other.

## Using it

1. Open a segmentation: a FreeSurfer `aparc+aseg.mgz` or `aseg.mgz`, a
   NIfTI label image, an OME-Zarr, N5 or precomputed segmentation. With
   none, the panel offers **Open data…**; an image layer that looks like
   labels can be made a segmentation there. With several, choose the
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
