# Filters

![Gaussian smoothing and Frangi vesselness of a T1, computed as viewed](../images/plugins/filters.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the
**Filters** panel ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/filters)

Any image filtered as you view it, drawn over the original as a layer of
its own. Nothing is saved: each piece of the view is computed when it is
needed, at the resolution being shown, by
[chunkmirage](https://github.com/JaneliaSciComp/chunkmirage)'s engine
running in the page.

## Using it

1. Add an image: a file from this computer (NIfTI, FreeSurfer `.mgz`,
   TIFF, NumPy) or an OME-Zarr, N5 or precomputed volume at a URL. It
   must be 3-D, with one channel and one time point: the panel lists
   the images it cannot filter (2-D, several channels such as RGB, a
   time series) and why.
2. The Filters panel shows a small picture of what each filter does to the
   image at the centre of the views. Press one:

   | Picture | What it does | Settings |
   |---|---|---|
   | **Smooth noise** | Averages each voxel with those round it (Gaussian) | sigma |
   | **Remove specks** | The middle value of the cube round each voxel (median): specks go, edges stay | radius |
   | **Sharpen** | Makes fine detail stronger, and noise with it (unsharp mask) | strength, size of the detail |
   | **Find edges** | How fast the image changes, in its units per voxel | smoothing first |
   | **Even background** | Each voxel less the average of its surroundings, so slow shading goes. 0 is as bright as around it: the values are no longer the image's | size of the surroundings |
   | **Find vessels** | How much each voxel looks like part of a tube (vessels, fibres, axons), 0 to 1 (Frangi's vesselness) | thinnest, thickest, bright or dark |
   | **Bright parts** | A mask of the voxels in a range of values, as a segmentation. It starts at the value that best splits what is in view in two | from, below |

   The first filter of a visit loads Python in the page, which takes some
   seconds; the line under the pictures says what is being done.
3. Its settings are under the pictures. The picture follows a slider as you
   drag it, and the views change when you let go. Press another picture to
   change the filter, or **As it is** to take it away. Each change is one
   step to undo.

**Before and after.** A line over each section has the image as it was on
its left and filtered on its right: drag it, or click it and use the arrow
keys (Shift for larger steps). **Hold for before** shows the image as it
was in every view, the 3-D view too, for as long as you press it. The
switch turns the line off. Neither is kept in the link, and both need the
panel to be in sight: close it, and the filtered view is drawn whole.

**Sizes are in voxels of the resolution shown.** The line under the
pictures says how large those are ("Voxels of 1 mm, level 1 of 3").
Zoomed out, where a coarser level with larger voxels is shown, the same
setting covers more of the image, so set it at the zoom you read it at.
Sizes have upper limits (sigma 10 voxels, 6 for a difference of Gaussians;
radius 15), so that no step reads more than half a 64-voxel piece around
each piece.

**The pictures** are the filters themselves, not drawings of them: the
same values as the views show, at the same voxels. **Find vessels** has
its picture once a first filter has been applied. It is the slowest, and
its values are scaled by the strongest response in each 64-voxel piece:
they can step where two pieces meet, and are not for comparing one place
with another far from it.

## In a box only

**Use a box…**, under the image, lists the boxes drawn in the scene: in
**Annotations**, or in another tool. The filter is then worked out inside a
copy of that box alone, with the image as it was round it, which is quicker
on a large image. **Whole image** takes it back. The box lies along the
image's own axes; a turned one is taken as the upright box round it, and the
panel says so. A filter kept to a box is computed in the browser.

## Several steps, and your own Python

**Own steps** shows the filter as a list of steps, run in order. **Add
step** adds one, and a step's **Filter** can also be:

- **Mean** (radius): plain smoothing.
- **Difference of Gaussians** (sigma): blobs and edges about that size.
- **Morphology** (open or close, radius): cleans a mask.
- **Python (your own)**: code with `apply(block)`, run on each block
  (a NumPy array, z, y, x). Its first lines say what it needs:
  `#halo 2` (voxels of context on each side), `#output float32 image`
  (what it returns: a dtype, then image, label or mask). NumPy is `np`;
  SciPy and scikit-image can be imported.

With nothing applied yet, **Add filtered view** applies the steps; after
that each change acts at once. Someone opening a link with your own Python
is shown the code and asked before it runs.

To keep a view and change a copy of it, press **Add as a new view**; the
one kept is hidden, as the new one would cover it. Selecting a filtered
layer in the Layers panel brings its filter back to the panel.

## Computing on another computer

Filters are computed in your browser. A slow one (Frangi over a large view)
can be computed on another computer instead: a workstation, or a cluster
node in an interactive job. It needs no GPU.

1. There, start a runner with the filter service, from a copy of the
   ngplatform source:
   ```
   pip install './runner[filters]'
   cd runner
   python -m ngplatform_runner --root ~/data --public-url http://localhost:7000 \
     --service filters="python -m ngplatform_filters.server"
   ```
2. Pair the app with it, over SSH if it is another computer
   ([how](../guide/local-jobs.md#a-gpu-on-another-computer)).
   It can be the computer you are on, too: leave out `--public-url`.
3. **Runs on**, under the image in the Filters panel, now lists it. The
   choice holds for every filtered layer, in this browser.

Only what is in view is computed, as before, and what you scroll away from
is dropped. The values are those the browser computes, and the layer's
link does not change: whoever opens it computes it where they choose.

Some images are still computed in the browser whatever you choose, and the
panel says why: a file opened from this computer's disk, an image read with
your Google or AWS sign-in, and one served by a different computer. So are
**Sharpen**, **Find edges** and **Even background**, which the filter
service does not have yet. **Your
own Python** also stays in the browser, unless the service was started with
`--allow-code`. That lets a layer's code do whatever your account can on
that computer, so code that came in a link is shown to you and asked about
for each computer, even if you had let it run in the page.

If the computer stops answering, filtered layers show the error rather
than being computed in the browser without saying so. They come back when
it does; to carry on without it, choose **This browser**.

## Keeping and saving

A filtered layer's link carries its steps, so it opens wherever the image can
be read; a reload or undo brings it back too. To save a filtered view as a file, use the
Layers panel: the row's ⋯ → **Export as…** (NIfTI, `.mgz` or OME-Zarr). A filtered layer lies where
its image does, oblique and flipped files included.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
