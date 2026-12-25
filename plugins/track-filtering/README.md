# Track filtering

![Three track groups of the S-21-46 tractogram](../../docs/images/plugins/track-filtering.png)

Picks bundles out of a tractogram: click a streamline or a place in a
section, and the streamlines through a small sphere there become a layer of
their own, with their count, share and mean length; the rest fades. More
regions (spheres, boxes, disks, labels and masks) refine it, each passed
through, avoided or ended in, with ranges of the file's measures and its
stored groups, as in TrackVis. It works on any dataset that is not an
image: skeletons, points, segmentations and annotation layers too (there
the panel says "group", not "bundle"). Bundles save to TrackVis `.trk`, density maps and CSV, run on this
computer as a filter job, and write into their store. Requires the Zarr
Vectors plugin. The user's guide is
[docs/plugins/track-filtering.md](../../docs/plugins/track-filtering.md).

| File | What |
|---|---|
| `manifest.ts` | The Track filtering panel (Tools section, under Vectors), its commands and keys, its state slice, the guide |
| `plugin.ts` | `TrackGroups`: the groups, their answers, their layers and own stores, saving; the panel, built from the SDK's cards and controls and updated in place; provides the `trackFiltering.groups` service (the volume view draws groups through it) |
| `words.ts` | What the panel says: a region's name and choice, a bundle's rule as a sentence, counts and lengths (pure, unit-tested) |
| `filter.ts` | Attribute ranges and tags as a mask, counts and statistics (pure, unit-tested) |
| `roi.ts` | Region tests on chunks, and combining regions' answers (pure, unit-tested) |
| `roi_client.ts`, `roi_worker.ts` | Region tests, streamline reads and each group's own `.trk` in a worker, against the store; answers kept within a byte bound, superseded tests cancelled, a dead worker started again |
| `labels.ts`, `labels_client.ts`, `labels_worker.ts` | Region tests on a segmentation's voxels and on precomputed annotations, in a worker |
| `annotation_regions.ts` | Region tests on an annotation layer's own annotations |
| `density.ts` | Track density maps: the grid (a voxel size chosen, or the store's default), counting, the NIfTI file |
| `trk.ts` | TrackVis v2 writing, and streamlines' lengths |
| `runner_job.ts` | A group as a filter job for the runner on this computer ("Run on this computer"): its regions and ranges as a zvf-predicate tree, masks as voxels, tags as the objects they choose |
| `zv_groups.ts` | Groups written into a Zarr Vectors store's level 0, the new chunks beside the old and the zarr.json files swapped in last |
| `edits.ts`, `editing.ts` | What each editing step does (pure, unit-tested), and its card |
| `bundles.ts`, `tract_maths.ts` | The measures of bundles, and what the Tract values panel asks of them (pure, unit-tested); `tract_worker.ts` runs them off the page |
| `profiles.ts` | Profiles as pyAFQ's table, written and read, and people's brought together (pure, unit-tested) |
| `tracts.ts`, `tracts_panel.ts` | The Tract values panel: reading an image along bundles, saving, layers; what it shows. The plugin hands it bundles through `TractHost` |
| `tests/` | `npm test` runs them; `fake_context.ts` is a context with a fake reader and files, `workspace.ts` one over the real workspace store (for undo steps) |

On a tractogram opened from this computer, a group's own streamlines (the
store its layer draws, and **Save .trk**) are read from the file by id
through the store's `curves` message, not from the chunks every streamline
passes through. A group of more than 8 million points is drawn from the
finest sample level that fits, and its note says so; making track files from
such a group at full size is the runner's filter job (**Run on this
computer**, with the runner paired in Settings › Compute; the job shows in
Activity). Regions read only the chunks they touch, a sample level first.

How a pick works: `place()` waits for `ctx.views.pick`, `addRoi()` makes the
region and its bundle in one undo step, and the first exact answer that holds
something fades the dataset's own layers as part of that step (their
opacities are kept in the state, `faint`, and put back). While a region is
dragged over an area already read, one count follows another
(`evaluateGroup`, `dragging`); letting go is the undo step. A store of one
level draws its bundles from the dataset's own source; one with coarser
levels leaves most of a bundle out when zoomed out, so there each bundle is
drawn from a `.trk` of its own, made in the page.

`edits.ts` is what each editing step does, `editing.ts` its card. A bundle's
edits are steps in the plugin's state, done again by the region worker on the
streamlines its regions chose; a line is named by its id in the file, its
pieces `.1`, `.2`. `bundles.ts` holds the measures of bundles, by the rules of
DIPY 1.12, pyAFQ 3.4 and scilpy: on pyAFQ's example people the clusters of
10,000 streamlines, the ones cleaning keeps, the streamlines a voxel, overlap
and distance are the same as theirs, and values along streamlines are MRtrix3's
`tcksample` within its printed rounding, both from given values and read by the
panel from the image itself.
