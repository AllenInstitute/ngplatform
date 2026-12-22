# Filters

![Gaussian smoothing and Frangi vesselness of a T1, computed as viewed](../images/plugins/filters.png)

**Kind:** tool · **Off by default** (offered when you open an image; or turn it on in the Plugins panel) · the
**Filters** panel ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/filters)

Any image filtered as you view it, added as a layer of its own beside the
original. Nothing is saved: each piece of the view is computed when it is
needed, at the resolution being shown, by
[chunkmirage](https://github.com/JaneliaSciComp/chunkmirage)'s engine
running in the page, so zooming in computes only what is in view. Sizes are
in voxels of the resolution shown, so a zoomed-out view is a preview of the
full-resolution result.

## Using it

1. Add an image: a file from this computer (NIfTI, FreeSurfer `.mgz`,
   TIFF, NumPy) or an OME-Zarr, N5 or precomputed volume at a URL. It
   must be 3-D, with one channel and one time point: the panel lists
   the images it cannot filter (2-D, several channels such as RGB, a
   time series) and why.
2. In the Filters panel choose it, then one or more steps, run in order:
   - **Gaussian** (sigma) and **Mean** (radius): smoothing.
   - **Median** (radius): removes speckle and keeps edges.
   - **Difference of Gaussians** (sigma): blobs and edges about that size.
   - **Frangi vesselness** (sigma from, to; bright or dark): how much each
     voxel looks like part of a tube (vessels, fibres, axons), 0 to 1.
   - **Threshold** (from, below): a mask, added as a segmentation.
   - **Morphology** (open or close, radius): cleans a mask.
   - **Python (your own)**: code with `apply(block)`, run on each block
     (a NumPy array, z, y, x). Its first lines say what it needs:
     `#halo 2` (voxels of context on each side), `#output float32 image`
     (what it returns: a dtype, then image, label or mask). NumPy is `np`;
     SciPy and scikit-image can be imported.
   Sizes have upper limits (sigma 10 voxels, 6 for a difference of
   Gaussians and 10 for Frangi; radius 15), so that no step reads more
   than half a 64-voxel chunk around each chunk.
3. **Add filtered view**. The layer's link carries the steps, so it opens
   wherever the image can be read. Median and Frangi load Python (SciPy,
   scikit-image) in the page the first time, which takes a few seconds.
   Someone opening a link with your own Python is shown the code and asked
   before it runs.

To tune a filtered view, select its layer: the panel shows its image and
steps, and **Update the view** changes that layer in place (one step to
undo) rather than adding another. **Add as a new view** keeps it and adds
one beside it.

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
3. **Compute on**, under the image in the Filters panel, now lists it. The
   choice holds for every filtered layer, in this browser.

Only what is in view is computed, as before, and what you scroll away from
is dropped. The values are those the browser computes, and the layer's
link does not change: whoever opens it computes it where they choose.

Some images are still computed in the browser whatever you choose, and the
panel says why: a file opened from this computer's disk, an image read with
your Google or AWS sign-in, and one served by a different computer. **Your
own Python** also stays in the browser, unless the service was started with
`--allow-code`. That lets a layer's code do whatever your account can on
that computer, so code that came in a link is shown to you and asked about
for each computer, even if you had let it run in the page.

If the computer stops answering, filtered layers show the error rather
than being computed in the browser without saying so. They come back when
it does; to carry on without it, choose **This browser**.

## Keeping and saving

The panel's image and steps are kept with the workspace: a reload, undo or a
shared link brings them back. To save a filtered view as a file, use the
Layers panel: the row's ⋯ → **Export as…** (NIfTI, `.mgz` or OME-Zarr). Opening a link from before that, the panel
shows the steps of its newest filtered layer. A filtered layer lies where
its image does, oblique and flipped files included.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
