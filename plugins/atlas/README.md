# Atlas

![FreeSurfer's aparc+aseg in the Atlas panel](../../docs/images/plugins/atlas.png)

A label image's regions as a tree, with their volumes on the left and the
right: which of the app's tables of names fits the image, and the tree and
the views linked both ways. Off by default.

| File | What |
|---|---|
| `manifest.ts` | The Atlas panel, in the Tools section under *Labels* |
| `plugin.ts` | The panel (`AtlasPanel`): the table (Names from), the tables that fit (Which atlas is this?), the tree with its volumes, the region chosen and the count (Regions) |
| `hierarchy.ts` | The tree a lookup table makes (`Atlas`): left and right paired, paths, descendants, search, totals per region and side |
| `match.ts` | Which tables fit an image's values (`matchTables`) |
| `labels.ts` | Passes over a label volume chunk by chunk: each label's count, position sums and bounds; a region's voxel nearest a point |
| `cells.ts` | Which region each cell lies in and whether a border is near (`CellCounter`), a block of the label image at a time |
| `cells_card.ts` | The card *Cells in each region*: where the cells are, the count, what it found, one row a cell |
| `fit_card.ts` | The card *Fit an atlas to a brain*: the atlases on this computer, aligning, the tool's run, the regions written and opened |
| `places.ts` | Where a layer shows its file (RAS mm), and moving it there |
| `label_worker.ts`, `label_client.ts` | The worker running those passes through the volume view's `VolumeReader`, and its main-thread side |

The panel follows the scene, and reads data, only while it is shown.

## Which table fits

A layer without a table has its values read once (`LabelClient.look`: the
finest level of at most 2 M voxels, else the coarsest; of one over 64 M
voxels, only a box of 256 voxels a side in the middle). `matchTables`
compares them with every table that comes with the app; one that is
downloaded (the Allen's) only when asked. Nothing is applied without a click.

Shared small values are the trap: every atlas numbered from 1 has them,
FreeSurfer names nearly every number up to 255, and Schaefer's tables of 300
parcels and more have every value of an aseg. The rules:

- A table is offered when it has half the values and 80 % of the labelled
  voxels (a coarse level averaged from a finer one has made-up values along
  the borders), and, when it or the image is numbered 1 to N, when over half
  its labels are in the image.
- Its left and right names (at least 12 labels) must lie apart along one
  axis: under 80 % on their own side, it is left out. The axis is found, not
  assumed, as an OME-Zarr need not say which one is left to right; so an
  image flipped left to right is not noticed.
- It is *clear* with 95 % of the values and voxels, and either 90 % of the
  sides right or values that chance would hit less than once in a thousand.
  With a clear one, those that are not are left out.
- Tables that give the image's values the same names count as one, the one
  with the least besides.
- The layer's name and address only order tables that fit equally.

`tests/match.test.ts` holds the cases, 340 images numbered at random among
them: none may be called clear.

## The table and the tree

The atlas is the layer's lookup table, which the platform keeps as a
`lut://` source of the layer (Rendering › Lookup table; see
[`data/lookup-tables/`](../../data/lookup-tables/README.md)). The panel reads and
sets it through `ctx.viewer.lookupTables` (`catalogue`, `load`, `of`,
`apply`), so a table chosen here is the layer's table: its colours become
the segment colours and its names show in the Segments tab and on hover.

`Atlas.fromTable` makes the tree:

| Table | Tree |
|---|---|
| With parents: the Allen structure graph (`lut://AllenCCF2017`, fetched from api.brain-map.org when chosen, read once a visit) | Its own hierarchy. The core parser (`src/core/lookup_table.ts`) gives each structure its `parent`; full names show with acronyms. |
| FreeSurfer's (any table with aseg's or aparc's names) | Grouped by code and name: cerebral cortex (1000–2999, 11000–12999, and aseg's cortex), cerebral white matter (3000–4999, 5001–5002, 13000–14999, white matter, hypointensities, corpus callosum), subcortical grey matter, cerebellum, brain stem, ventricles and CSF, other. |
| Schaefer 2018 (`<N>Networks_<LH/RH>_<network>_…`) | Network, then hemisphere (parcels of one number are not counterparts; networks are). |
| Any other (Harvard-Oxford, Yeo, AAL, a file) | Flat, in the table's order. |
| None | `Atlas.fromValues`: the values in the image, the largest thousand. |

In FreeSurfer's and flat tables, a left label and its right counterpart (the
same name but for the side, `nameSide`) are one region (`paired`), named in
words (`plainName`), with the two labels under it. The side is the name's or
FreeSurfer's code's. Values of the image the table does not name are added
under a group (`addUnnamed`).

Groups the table does not number (FreeSurfer's "Cerebral cortex") have no
value; a region's segments are its own value and its descendants', of one
side when asked. A table from a file travels in the link as names,
descriptions and parents (`lut://inline/…`, its parents as `#parents`
lines), so an Allen structure graph loaded from a file keeps its tree when
the link is opened.

## The tree and the views

The region under the pointer is Neuroglancer's selected value for the layer
(`ctx.viewer.cursor().values`), looked up in the tree; its row, or the
closest open one above it, is marked in place. A click in a view that is not
a drag chooses it and opens the tree at it (`onViewClick`: a listener on the
document while the panel is shown, not `ctx.views.pick`, which has one user
at a time).

A region clicked in the tree is gone to: the voxel nearest its centre (the
centre of a region on both sides is on the midline, outside it): the mean
position of its voxels from the counts, then a second pass over the chunks
within the region's bounding box for the nearest voxel of its labels, with
its progress and a Cancel; a new one aborts the one under way. Its bounds
show as boxes (`ctx.views.add`), one a side. Voxels are placed through the
layer's transform with `placement` from the Annotations plugin's
`geometry.ts` (the SDK has no placement of a voxel grid in the global
space); the store a layer reads comes from the volume view's `sources.ts`,
whose reader the worker uses.

**Show only** sets the layer's `segments` to the region's values (as one
undo step, kept in the link); **Also show** adds them to those listed; **Show
all** lists every value of the table and every label counted: an empty
list would show every segment in the slices but no mesh in 3-D, which
draws only the segments listed.

## The tree by keyboard

The tree follows the WAI-ARIA tree pattern: `role="tree"`, each region a
`treeitem` with `aria-level`, `aria-expanded` (when it has children) and
`aria-selected` (the region chosen), named by its own row, and an open
region's children in a `group` inside it. One item is in the tab order
at a time (a roving tabindex: the last focused, else the region chosen,
else the first). Up and Down move; Right opens or goes to the first
child, Left closes or goes to the parent; Home and End; Enter or Space
chooses (and goes there); letters typed together (within 0.7 s) go to the next region
whose name starts with them. Opening or closing a region adds or takes
away its children's items in place; the tree is drawn again only when
what it lists changes (the atlas, the counts, the search, Only regions in
the image), and the focused region keeps the focus.

## Counting

The label image of a layer with a table is counted in a worker, at its
finest level of at most 64 M voxels (2^26), as a job in Activity (with
Cancel): per label, its voxel count, the sums of its voxels' x, y, z and its
bounds. When regions of the table are not seen, a finer level that the same
speed reads in a minute follows. An image with no level under 268 M voxels
(2^28) waits to be asked. The last four stores' counts are kept (the SDK's
`Lru`); a look that read the level a count would is one. A count cancelled or
failed is forgotten and starts again only when asked (Count again or Retry, a
region gone to, choosing the layer, or ticking Only regions in the image),
not on every change of the view. Runs of one label along x are added at once.
Volumes are counts times the level's voxel volume (the determinant of its
voxel-to-RAS matrix, not the layer's transform); a region's volume includes
its descendants'. One unit serves the whole list (`volumeUnit`). **Save CSV**
writes every region: value, acronym, name, path, voxels and mm³ of its own,
with its descendants, the level, and the mm³ on the left and the right.

The reader is the volume view's `VolumeReader`: OME-Zarr (uint64 labels as
32-bit), NIfTI and MGH read as virtual Zarr, and precomputed segmentations
(raw or compressed_segmentation, uint32 or uint64, sharded or not, read as
32-bit), which this plugin added to it, with `eachRawChunk` (a level's own
values chunk by chunk). Labels past 2^32 are refused.

## Cells

`toRasMm` (Registration's `warp_layers.ts`) takes a store's or a drawn
point's own coordinates to RAS mm in the views; the inverse of `moved` takes
those to the label image's file, and its voxel matrix to voxels. The worker
sorts the cells by block (whole chunks of the label image, about 128 voxels a
side), so only blocks with cells are read, each with a margin of the voxels a
border is looked for in. `near` is measured to the faces of the voxels that
differ, not their middles. A count is kept with a key of both images, both
places and the drawn points; when the key changes the card says so.

## Fitting

The atlas's image *moves* and the brain *stays*, so the warp takes places of
the brain's file to the atlas's, which is what looking up the atlas's regions
at each voxel of the brain needs. The runner's jobs are `fit`, then `bring`
(runner/README.md). The regions are written on the brain's voxels, so they
are shown where the brain is (`movedTo`). The tool's part of the card is
`plugins/tools/run_tool.ts`, shared with Registration.

## Tests

`tests/cells.test.ts`: a count against one by hand, however the image is cut
into blocks, and the distance to a border against every voxel.
`tests/fit_card.test.ts`: from the atlas opened to its regions where the
brain is.

`tests/hierarchy.test.ts`: the Allen tree from a 22-structure excerpt of the
structure graph (`tests/fixtures/allen_structure_graph.json`, from
`structure_graph_download/1.json`; Allen Institute data, used under its
terms of use for non-commercial research), paths, descendants, search,
totals; FreeSurfer's grouping and pairs on the bundled tables; Schaefer's; a
flat table; no table. `tests/match.test.ts`: the bundled tables against
images made as each atlas would be, and as none would. `tests/labels.test.ts`:
counting and the nearest voxel on a small volume, chunk by chunk in another
array order, and through the reader on a NIfTI (ids past 2^24) and a
precomputed uint64 segmentation. `tests/panel.test.ts`: the panel against a
fake context and counter: the table offered, chosen and taken off, the
choice between equals, the download asked for, the tree's ARIA roles and
keys, the counts (progress, cancel, finer, kept, too large), a region gone to
and boxed, by side, and found from a click in a view.
