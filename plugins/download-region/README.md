# Download region

![A tilted section with the box to save outlined over it, and the panel](../../docs/images/plugins/download-region.png)

A tool plugin, off by default, that saves a turned box of a large image as
NIfTI or a TIFF stack at one of the image's own voxel sizes, reading only the
chunks the box meets.

User guide: [docs/plugins/download-region.md](../../docs/plugins/download-region.md)
(and the manifest's `guide`, behind **About** in the Plugins panel).

## Files

| File | What it does |
|---|---|
| `manifest.ts` | Id, commands, the Layers menu entry (`datasetActions`), the panel, the user guide. |
| `plugin.ts` | The panel, the box in the views (a `frame` of `ctx.views`), asking what each level costs, the save and its record. |
| `box.ts` | Pure: the box lined up with a section, set along the image's axes, the grid it is saved on, the share outside the image. |
| `cost.ts` | Pure: the chunks a grid meets, what they take to download, and every limit. |
| `region.ts` | The voxels, made in bands so that memory goes by a cross-section of the box. |
| `tiff_out.ts` | What comes before the voxels in a TIFF stack. |
| `region_worker.ts` | The worker: opens the store, answers the cost, writes the file. |

## How it works

**The box** is in millimetres along x, y and z as the image is shown (the
layer's transform included). Its axes are across, down and into the screen, so
the file is right-handed and its middle slice is the section. The number of
slices is odd, so there is a middle one.

**The chunks** are found with the separating-axis test between the box of
output voxels and each chunk (grown by the reach of the interpolation), on
blocks of chunks first and then their halves.

**The download's size** comes from what the chunks take as stored: a shard's
index says it of its chunks; for chunks that are files of their own, HEAD
requests for up to 96, scaled up to all. The indexes of some of the shards
(about 4 MB of them, `INDEX_BYTES`, or `FEWEST_SHARDS` when each is large) are
read to work it out; every index is part of the figure, and none is read twice,
so a second save of the same image can take less than shown. The reader fetches nothing between the chunks it needs (its `gap`
is 0), so the figure is what is fetched.

**The file** is a header, then the voxels, x fastest. Each band of up to 128
slices (or rows, whichever holds less) reads the chunks it needs that are not
held already, and lets go of those no later band needs. The header is written
last, when it is known whether anything is missing.

The resampling is Registration's (`../registration/volume_io.ts`), and the
readers are `../volume-view`'s.

Tests: `plugins/download-region/tests` (random boxes against the whole image,
upright copies, the predicted download against the bytes read from four kinds
of store, the files' bytes, the panel).
