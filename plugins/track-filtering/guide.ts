/** The Track filtering plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Pick a tract out of a tractogram by pointing at it, and refine it until it is the one you mean. It works on Zarr Vectors streamlines (and .trk files opened from this computer), skeletons and points, on segmentations, and on annotation layers.

## Picking a bundle
- Press **Pick a bundle** in the Track filtering panel (the Tools dock, under Vectors), then click a streamline in the 3-D view, or a place in a section. A small sphere goes there, and every streamline through it becomes a bundle: a layer of its own, in its own colour. The rest fades so that the bundle shows. Escape gives up; pressing the button again takes the views' centre.
- **Drag the sphere** in any view, or a knob on its edge to size it: the count and the bundle follow. A region also has a card over the view with its exact place and size, and the arrow keys and Alt+wheel move and size it.
- Each bundle has a row: its colour, whether it shows, its name (double-click to rename), **only this one**, delete, and how many streamlines it has, their share of all, and their mean length.
- **The rest** is shown, faint or hidden. **Colour** draws the bundles each in its own colour, or by direction.

## Refining it
- **Add** a Sphere, Box, Disk or **Label**, then click where it goes. A label is an area of a label image (an atlas, a segmentation), chosen by clicking it in a section. **Mask** takes a whole image: every voxel that is not 0, or at or above a value.
- Beside each region is what is asked of it: through it, not through it, an end in it, both ends in it, and so on. A choice that starts with *Or* is needed of one such region among several. The sentence above the regions reads the whole rule back.
- The arrow on a region's row opens its exact place and size. A disk is crossed, and can ask for an angle.
- **Measures**: a minimum and a maximum for what the file has for each streamline (length, FA…). **Stored groups**: keep or leave out the file's own groups.

## Editing its streamlines
**Edit streamlines** does steps to the bundle's streamlines, one after the other, once its regions have chosen them. The file itself is never changed.

- **Remove one**, then click a streamline in any view; every click takes one out until you press Escape. **Cut one** cuts it where you click, and each half can then be removed.
- **Trim** keeps what is inside, or outside, one of the bundle's spheres, boxes or masks, cut exactly at its border. It uses the region as it is at that moment; moving the region later does not change the trim.
- **Smooth over** evens out a jagged path and leaves its two ends where they are. **A point every** sets an even step. **Length** drops what is shorter or longer, such as scraps left by a trim. **Odd ones out** drops those far from the middle of the bundle or much longer than the rest, by the rule pyAFQ uses.
- Each step is listed with what it did. Its cross undoes that step alone, whichever it is, and Ctrl+Z undoes the last.
- **Save .trk**, the density map and the list then hold the edited streamlines: what you see is what is saved. Groups saved into the store, and jobs on this computer, can only choose whole streamlines, so they refuse an edited bundle.
- A bundle of up to about 8 million points can be edited.

## Values along a bundle
The **Tract values** panel, in the dock at the bottom, reads an image along the bundles, such as FA along the arcuate.

- **Values along bundles**: choose the image and the bundles, then press **Read values**. The chart runs from one end of the bundle to the other in 100 steps, counted from its left, back or bottom end; **Turn round** counts from the other. The line is the mean of the streamlines there, those near the bundle's middle counting for more, and the band is one standard deviation. This is the rule pyAFQ uses.
- **Save profiles** writes the chart as the table pyAFQ writes. **Save by streamline** gives each streamline's length and the image's mean, median, least and greatest value along it, as MRtrix3's tcksample does.
- **Open profiles…** opens such tables, from here or from pyAFQ, to compare people. Each file is a group, unless it has a column named group. Show a line for each group, with the spread between its people, or a line for each person, and one of your own bundles beside them.
- **Colour by it** adds the bundle again as a layer whose points hold the values. Choose them under Colour by in that layer's card.
- **Sort a bundle into clusters** puts streamlines that run alike together. Tick the clusters to keep and press **Keep only the ticked** (a step under Edit streamlines, so it can be undone), or make a bundle of each.
- **Compare two bundles** gives how much of the same space they pass through, whether they are dense in the same places, how far apart they run, and their volumes.
- Values are read between voxel centres by linear interpolation. Points outside the image have no value, and the table says how much of each bundle lies inside it. A bundle of up to about 8 million points can be read.

## Saving
- **Save .trk** writes the streamlines, whole, as a TrackVis file. **Save list** writes their ids and measures as a .csv table.
- **Density map, files and jobs**: how many of the streamlines pass through each voxel, as an image layer and a NIfTI file; the same filter as a job on this computer, for a tractogram too large to save from the browser (with the runner paired in Settings → Compute); the groups written into a store opened from this computer.
- **Compare**: every bundle's count and one measure, side by side, and a table of all of them.

## What the count is
Every streamline in the file, tested along its whole length at the file's full detail. On a file with coarser levels a count from a sample comes first, and says "about … in a sample". Only the parts of the file a region touches are read, so a small region is quick in a large tractogram; one that covers the brain reads all of it. A mask or label is looked up at points at most half a voxel apart, so a streamline that only clips a voxel's corner can be missed. Mean lengths are measured along the streamlines, in mm.`;
