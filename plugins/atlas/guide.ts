/** The Atlas plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `The Atlas panel lists the regions of a segmentation layer (a label image: each voxel holds the number of its region), with their names and volumes, while the panel is open.

## Which atlas is this?
Shown for a layer without a table of names. A small level of the image is read, and its values compared with the tables that come with the app (FreeSurfer, Schaefer, Yeo, Harvard-Oxford). Nothing is applied by itself:
- **Use these names** gives the layer the table's names and colours (one undo step). The panel says how many of the image's values the table has, and how many left and right names lie on their own side of the image.
- When several tables fit, or one only has the same numbers (any list of 48 regions has the values 1 to 48), it says so. Point at a region you know in a view: each table shows what it calls it.
- The Allen Mouse CCFv3 table is compared only with **Download and compare**, as it comes from the Allen Institute.
- With no table the regions are listed by number, with their volumes.

**Names from** chooses a table yourself, or none.

## Regions
- Each row is a region with its volume, **left and right side by side** where the names say the side. In a wide enough panel **R − L** is their difference, in per cent of the mean of the two. The caret opens a region: a tissue's regions, or a region's left and right labels under the table's own names.
- **From the views**: point at a region and its name shows, its row (or the closest one open) marked; click it and the tree opens at it.
- **From the tree**: click a region and the views go to its voxel nearest its centre, a box showing how far it reaches on each side. **Both**, **Left** and **Right** choose the side.
- **Show only** hides the layer's other regions (double-click does it too); **Also show** adds the region to those shown; **Show all** brings them all back.
- **Find a region** by name, acronym or value.
- By keyboard: Up and Down move, Right and Left open and close, a letter jumps, Enter chooses.

## Volumes
A volume is a region's voxels times the size of one, as the image's file gives it, with everything under the region. The line under the list says which resolution level was counted: the finest of at most 64 million voxels, then a finer one when it can be read in about a minute. **Measure at the finest level** reads every voxel; its tip says about how long that takes. **Save CSV** writes every region.

## Cells in each region
Open the cells: a table with x, y and z (CSV), a point cloud, points drawn here, or a segmentation of the cells (each object is one, at its middle). **Count the cells** says which region each lies in, where the views show the two layers now. Every cell is accounted for: in a region, where the image has none, or outside it.
- The tree then shows **Cells** beside **Volumes**: how many, and how many a mm³.
- A cell near a border may belong on the other side of it. Those within the distance you give (one voxel unless you change it) are counted where they lie, and told apart.
- **Save CSV** gains the cells of every region; **Save each cell** writes a row for each.

## Fit an atlas to a brain
Brings an atlas's regions onto your own brain image. It needs the runner on your computer, with a tool that bends (ANTs or chunkreg).
1. Open your brain, then choose an **Atlas**: those BrainGlobe keeps on this computer are listed. Or open an atlas's image and its regions yourself, and choose **In this scene**.
2. **Open the atlas**, then **Align it to the brain**: the atlas moves, your brain stays. Look at the two together.
3. **Fit it, and write the regions…** bends the atlas onto the brain and writes its regions on your brain's voxels, with their names.

Look at the borders on your brain before using them. Regions are only as sharp as the atlas, and damaged or missing tissue is fitted as if it were whole.`;
