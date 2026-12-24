# Filters

![Gaussian smoothing and Frangi vesselness of a T1, computed as viewed](../../docs/images/plugins/filters.png)

Any image filtered as it is viewed, as a layer of its own: chosen by a
picture of what each filter does at the views' centre, compared before and
after in the views, and run by
[chunkmirage](https://github.com/JaneliaSciComp/chunkmirage)'s browser
engine in the page. Nothing is written. Each chunk Neuroglancer asks for is
the pipeline run on the image's voxels around it, at the level shown;
chunks the viewer stops waiting for are dropped. The image can be any 3-D
image layer (one channel, one time point): a file on this computer, or an
OME-Zarr, N5 or precomputed volume at a URL. The new layer's source carries
the whole pipeline, so its link works wherever the image can be read.

| File | What |
|---|---|
| `manifest.ts` | The Filters panel |
| `plugin.ts` | The panel, built from the SDK's controls and updated in place: an image (3-D images only, `unfilterable` saying why the others are not offered), a picture for each purpose, the filter's settings, own steps. Pressing a picture adds a filtered layer right over its image, or changes the one there (one undo step each); it is opaque, and shown as the image is when its values are the image's, else in a range of its own (`displayOf`). The panel follows the filtered layer selected, else the one showing over the image; looking writes nothing. The image and steps are kept in the workspace (`appState` `filters`) |
| `purposes.ts` | The pictures: what a person wants, the one step that does it, and its first settings |
| `pipeline.ts` | Steps as chunkmirage ops, their sizes within `LIMITS` (no step reads more than half a 64-voxel `CHUNK` around each chunk): its own (`gaussian`, `uniform`, `dog`, `threshold`, `morphology`); median, Frangi, sharpen, edges and background as `python` ops (SciPy, scikit-image) whose code is the plugin's (`OWN_CODE`), their settings as the code's sliders and their `#halo` set from them; and a Python step of one's own (the code as written). Ops back to steps (`stepsOf`), and steps read back from the workspace (`readSteps`) |
| `previews.ts`, `region.ts`, `preview_worker.ts` | The pictures' data: a patch one voxel thick at the views' centre, at the level the sections show, with the voxels round it a filter needs, read through the engine (an image it serves with no steps) and filtered in a worker; read again as the views move |
| `preview.ts` | The filters on a patch, the same as the engine's to rounding (checked against SciPy, `tests/scipy.json`), and painting it. Frangi is not here: scikit-image scales it by each chunk's own maximum, so its picture is read from the filtered layer's chunks, once a filtered layer has been drawn |
| `compare.ts` | Before and after: the line over the sections (`viewer.wipeLayer`) and holding a button (`viewer.hideLayerDrawing`); nothing is saved or read again |
| `tests/` | Steps to ops and back and their limits; the patch's filters against SciPy; the images offered, how a layer is shown, and the panel |

A filter added to `OWN_CODE` runs on another computer only once the
service has its digest too (`runner/ngplatform_filters/own_python.json`);
until then it is computed in the browser and the panel says so. That is so
now for sharpen, edges and background.

The engine is the platform's (`workspace.computed`, `src/virtual/computed.ts`).
**Compute on** (shown once a computer with the filter service is paired) has
the pieces computed there instead, by `runner/ngplatform_filters`, through
`src/virtual/compute_host.ts`; the layer's source stays the same.
A file on this computer (NIfTI, MGH, NumPy, TIFF) is read through its
store's z, y, x view (`src/virtual/images/zyx.ts`), as chunkmirage reads
only images whose last axes are z, y, x, and the filtered layer is placed
by the file's own affine.
Sizes are in voxels of the level computed (chunkmirage runs each level's own
voxels), not millimetres kept from level to level as the earlier filters
were; old `.vfilter` layers still open.
