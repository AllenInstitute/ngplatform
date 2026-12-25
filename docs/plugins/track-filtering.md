# Track filtering

![The Track filtering panel with three groups of the S-21-46 tractogram](../images/plugins/track-filtering.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Track filtering** panel in the Tools section, under *Vectors*, and the **Tract values** panel in the dock at the bottom ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/track-filtering)

Pick a tract out of a tractogram by pointing at it, and refine it until it is
the one you mean, as in TrackVis. It works on Zarr Vectors streamlines (local
`.trk` files included), skeletons and points, on precomputed segmentations,
and on annotation layers; there the panel says *group* where it says *bundle*
here.

## Picking a bundle

1. Press **Pick a bundle**, then click a streamline in the 3-D view, or a
   place in a section. A small sphere goes there, and every streamline through
   it becomes a bundle: a layer of its own, in its own colour. The rest fades
   so that the bundle shows (above 200,000 streamlines it is hidden, as
   drawing them twice would be slow). ++escape++ gives up; pressing the button
   again takes the views' centre.
2. Drag the sphere, in any view: the count and the bundle follow. Its centre
   moves it and the knobs on its edge size it (a box: its corners and face
   centres); Alt+wheel over it scales it; the arrow keys move it a millimetre
   (Shift: ten) while the mouse is over a view. The card over the view, while
   it is selected, has its exact place and size, in the view's steps (it says
   how many millimetres one is). ++escape++, or a click on an
   empty part of a view, lets it go. A drag is one undo step.
3. If nothing passes, the panel says so, with **Make it larger**.

Each bundle has a row: its colour, whether it shows, its name (double-click or
the pencil to rename), *only this one*, delete, and under them how many
streamlines it has, their share of all, and their mean length. Click a row to
work on that bundle. **The rest** is shown, faint or hidden. **Colour** draws
the bundles each in its own colour, or by direction.

With the mouse over a view, ++alt+shift+s++ adds a sphere there and
++alt+shift+b++ a box, to the bundle being worked on (or a new one).

## Refining it

**Add** a region, then click where it goes:

- **Use a box…** takes a copy of a box drawn before, in **Annotations** or in
  another tool; a turned one is taken as the upright box round it.
- **Sphere** and **Box**.
- **Disk**, TrackVis's: a flat region across x, y or z that a streamline must
  cross within its radius. An *angle limit* keeps only those that cross it
  within that angle of its normal (90° or more: any). On segmentations and
  annotations it is tested as a flat box half of its radius thick.
- **Label** (when a label image is open: an atlas, a segmentation, one painted
  in Annotations): click an area in a section to take that label. It is called
  by its name when a lookup table is applied to the image.
- **Mask**: a whole image. Voxels at or above the value typed (blank: not 0);
  of a label image, any label but 0, or the one typed.

Labels and masks are for Zarr Vectors stores. They are read once, at the
finest level of at most 64 M voxels, where the layer places them, and looked
up at points at most half a voxel apart along each streamline: one that only
clips a voxel's corner can be missed.

Beside each region is what is asked of it: *Through it*, *Not through it*, *An
end in it*, *Both ends in it*, *No end in it*, *Not both ends in it*. The
choices that start with *Or* are needed of one such region among several. The
sentence above the regions reads the whole rule back: "Streamlines through
sphere A and Left-Thalamus, not through box C." The arrow on a region's row
opens its exact values.

**Measures** (Zarr Vectors): a minimum and a maximum for each of the values the
file has for a streamline or object (length, FA, …), over a histogram of all of
them. **Stored groups** (stores with groups or categories): for each, **Keep**
(only what is in at least one kept group), **Leave out** (nothing in a left-out
group) or **Either**.

## What the count is

Every streamline in the file, tested along its whole length at the file's full
detail. On a file with coarser levels, a count from a sample comes first and
says "about … in a sample". The mean length is measured along the bundle's
streamlines, in mm. For a bundle too large to read whole in the page it is a
sample's, and says so.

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

- **Save .trk** (streamlines): the bundle's streamlines, whole, as TrackVis.
  In Chrome and Edge it is written straight to the file you choose, in batches,
  so a large bundle takes time but not memory. Other browsers build it in
  memory and download it, up to 1 GB; a larger one is refused before anything
  is read (use Chrome or Edge, or **Run on this computer**). A file with
  coarser levels can save a sample instead (*Streamlines saved and mapped*).
- **Save list**: ids and measures, as a .csv table.

Under **Density map, files and jobs**:

- **Make density map** (streamlines): streamlines per voxel, at the
  *Density voxel* size you choose (1 mm for a brain by default), shown as a
  heat map; **Save .nii** keeps it as a NIfTI file.
- **Run on this computer** (streamlines, with the runner on this computer
  paired in Settings › Compute): a Python job filters the whole tractogram
  there, with the group's regions, attribute ranges and tags, and writes a
  new `.trk`, a Zarr Vectors store with coarser levels and/or a density map
  (at the voxel size you give), then opens them here. The job shows in
  Activity. Use it for tractograms too large to save from the browser.
- **Save groups into the store** (a Zarr Vectors folder opened from this
  computer, in Chrome or Edge): every group with its exact answer is written
  into the store's level 0 `groups`, where other tools, and the viewer as
  tags, see them. A stored group of the same name is replaced. The new
  groups are written beside the old ones and swapped in last, so a failed
  save leaves the old groups as they were.

**Compare**: each bundle's count and one measure's mean ± SD and median, side
by side; **Save table** writes each one's count and each measure's n, mean, SD,
median and range.

## Speed

The first exact answer in a new area takes seconds (the download); moving a
region around an area already read is exact at 10–20 updates a second. The
corpus callosum box on S-21-46 (3.3 M streamlines) is exact in about 20 s
from a cold start.

Moving a region stops the tests for where it was. Answers are kept for
asking again, up to about 200 MB. If the region reader stops (out of
memory, say), it is started again and the count runs once more; if that
fails too, the panel shows why, with **Retry**. On a file with coarser
levels each bundle's own store is written off the page's thread, made again
only when its streamlines change, and let go when Track filtering is switched
off (its layer goes back to the dataset, showing the same streamlines).

## Files

The plugin's files, for developers: see the
[developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/track-filtering)
for each (`plugin.ts`, `words.ts`, `filter.ts`, `roi*.ts`, `labels*.ts`,
`annotation_regions.ts`, `density.ts`, `trk.ts`, `runner_job.ts`,
`zv_groups.ts`, `edits.ts`, `editing.ts`, `bundles.ts`, `tract*.ts`,
`profiles.ts`). The runner's side of **Run on this computer** is
`runner/ngplatform_runner/tasks/filter.py`.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
