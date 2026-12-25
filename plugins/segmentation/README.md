# Segmentation

![Three segments drawn on SRB 2026a, the tool bar over the views and the segment list](../../docs/images/plugins/segmentation.png)

Masks and labels made in the page: a panel in the Tools section
(**Segmentation**) and a tool bar over the views.

- **Three jobs** (`JOBS`, `tools.ts`): find the whole organ, pick out a
  structure, paint by hand. With no label volume the panel asks which, and
  the choice starts at once (`Editor.start`: a new layer on the level that
  suits it, or a copy of a segmentation, and the job's tool); after that the
  panel and the bar show that job's part only. The tools' keys work in any
  job and go to their tool's (`jobOf`).

- **A new segmentation layer**: an empty label volume on the grid of an
  image or a segmentation, at one of its levels (the same voxels and
  placement); or a copy of a segmentation's labels at a level, to edit (the
  original is hidden, not changed); or a segmentation of any size **edited
  in place** (copy-on-write: its chunks read from it until changed, only
  the changed ones kept); or a NIfTI label image opened from this
  computer; or edits saved earlier, opened over their original again.
- **The tool bar** over the 2-D views while a volume is edited (centred
  over the top row of 2-D views, so it never covers the 3-D view): the job,
  its tools and what it waits for (progress and Stop, a mask to accept); the
  active segment and New segment; Undo, Redo, Save; and a button that hides
  it. Narrower than 800 px it leaves out hints, so it stays on one line.
- **The segment list**: each segment's colour, name, voxels (and volume, on
  hover) and visibility; the active one marked; Go to, Merge into the
  active segment, Delete. **Segment groups**: named groups (made, renamed,
  coloured, folded, deleted), segments put in one by dragging or by the
  active segment's **Group**, a whole group hidden or shown.
- **Save** as NIfTI or OME-Zarr (only painted chunks written), the whole
  grid or the painted box; the panel, the tool bar and the command. The panel
  always says whether what is painted is saved, and where (`Session.savedTo`).
  A segmentation edited in place saves its edits alone (an OME-Zarr that
  names the original) or the whole volume (an OME-Zarr folder, as a job).
  Progress and a failure show in the panel's status line; a save done or failed is also a toast and a line in
  Activity.
- **Kept in this browser**: the copies kept while drawing (OPFS), written
  a moment after strokes stop and at once when the page is hidden; the
  browser asked once to keep them for good (`navigator.storage.persist()`,
  a toast if it refuses). Those not open are listed with their size and
  age, to open again or remove (after a confirm), with the site's storage
  use.
- Each scene shows its own label volumes: the panel and the tool bar follow
  the scene shown.

See the [user page](../../docs/plugins/segmentation.md) and
[the survey](../../docs/plugins/segmentation-survey.md) for how it compares
with WebKnossos.

| File | What |
|---|---|
| `manifest.ts` | The panel, commands, keys (while a volume is edited), context keys |
| `plugin.ts` | Activation: the editor, the panel, the tool bar |
| `editor.ts` | The volumes open and the current one; tools, drawing, segments, new layers (empty, copied, opened), save |
| `panel.ts` | The panel: cards drawn once, each body a region drawn again when what it shows changes; the status line |
| `toolbar.ts`, `icons.ts` | The tool bar over the views, its icons |
| `tools.ts` | The tools, cycling through them, the brush's size steps (pure) |
| `segments.ts` | The segment list's rows, new ids, which segments a layer shows (pure) |
| `segment_groups.ts` | Segment groups: made, renamed, coloured, folded, removed, segments assigned, the list in sections (pure) |
| `painter.ts` | The mouse in the 2-D views: drawing, the brush ring, Alt+wheel, the quick-select box, the lasso's outline |
| `label_volume.ts` | The label volume held in the page: chunks, counts by chunk, a segment's centre, its pyramid, the OME-Zarr store it answers |
| `cow_volume.ts` | A segmentation edited in place: chunks read from the original until edited, edits spilled to the browser past a budget, coarse levels the original's except over edits |
| `store_format.ts` | Serving those stores to Neuroglancer through local data (loaded with the catalogue) |
| `session.ts` | A volume being drawn: its layer, history, colours, the image that limits the tools |
| `kernels.ts`, `history.ts` | Brush, fills and their limits, the lasso's inside (`polygonRuns`, `fillOutline`), interpolation between sections (signed distances); strokes, undo and redo (pure) |
| `quick_select.ts` | The quick select interface, the threshold method, the registry other plugins add to |
| `sam.ts` | Around the model (pure): the crop round a prompt, the layer's window, the model's image, prompt coordinates, the mask back on the grid, the parts kept, masks of several sections put together |
| `sam_model.ts` | The AI (MobileSAM) method: the model's files (pinned URLs, size, licence), kept in the browser, the worker it runs in, the embeddings kept by section |
| `sam_worker.ts` | ONNX Runtime Web (loaded from jsDelivr at 1.30.0), WebGPU or WASM; the downloads and Cache Storage; the encoder and the decoder |
| `model_files.ts` | A model's files downloaded with their progress and kept in Cache Storage (both workers) |
| `medsam2.ts` | MedSAM2's tracking (pure): the bookkeeping of SAM 2's video predictor over its four graphs (memory bank, object pointers, mask choice), its image and prompt |
| `medsam2_graphs.ts` | The four ONNX graphs behind the tracker's interface, on ONNX Runtime Web |
| `medsam2_worker.ts` | MedSAM2's worker: its files (manifest.json), sessions, sections' features, the track |
| `medsam2_model.ts` | The AI 3-D (MedSAM2) method: a section from a prompt, and `propagate` (Spread tracks) |
| `hosted_model.ts` | A model whose files are served from an address and run in a worker of its own (MedSAM2's, SAM-Med3D's): its state, download, calls |
| `organ_mask.ts`, `organ_worker.ts` | The whole organ's mask (pure; [plan and measurements](../../plans/organ-mask.md)): sections in three directions, their masks put together, Keep tissue, marks that correct it; the worker it runs in |
| `organ_model.ts`, `organ_flow.ts` | MobileSAM run over those sections, by several workers without a GPU; its states for the editor (running, to check, boxes, failed), stopping and trying again |
| `masks.ts`, `mask_grid.ts`, `mask_worker.ts` | Use as a mask: an image served from the page with what is outside hidden |
| `morphology.ts` | Grow, Shrink and Smooth (pure): an exact anisotropic distance transform, a Gaussian blur, tiles with halos so a segment of any size is done in bounded memory |
| `pieces.ts` | A segment's pieces and holes (pure): read as runs along rows across the chunks, joined where they touch; followed chunk by chunk in a volume edited in place |
| `split.ts`, `split_client.ts`, `split_worker.ts` | Touching objects cut apart (watershed on the depth), piece by piece, in a worker |
| `edge.ts`, `edge_method.ts`, `edge_worker.ts` | **To its edge**: a structure grown from clicks (a flood by brightness, an active contour, a random walk between clicks wanted and not), as a Quick select method, in a worker |
| `superpixels.ts` | The section's superpixels (SLIC), a tile at a time, for the brush that paints them (pure) |
| `cut.ts` | A segment cut by a line or an outline drawn over a view, by where each voxel shows (pure) |
| `sammed3d.ts` | SAM-Med3D's cube, image, points and mask back on the label grid (pure) |
| `sammed3d_worker.ts` | SAM-Med3D's worker: its files, the cubes' embeddings, the decoder with the last mask fed back |
| `sammed3d_model.ts` | The AI 3-D (SAM-Med3D) method: where the prompts put the cube (`cubePrompts`), a 3-D mask from them |
| `preview.ts` | Quick select's proposed mask over the 2-D views (its sections, tinted with an outline), until Enter or Escape |
| `save.ts` | NIfTI and OME-Zarr out, the painted box; edits alone, the whole of a volume edited in place, edits read back |
| `keep.ts` | Volumes kept in the browser (OPFS) while drawn, brought back after a reload; edits let go from memory read back |
| `style.ts` | The panel's and the tool bar's own styles (the rest are the app's shared classes) |
| `tests/` | `npm test` runs them |

It reads images through Annotations' worker (`../annotations/voxels.ts`, a
`Voxels` of its own) and uses Annotations' geometry and form helpers
(`geometry.ts`, `scene.ts`, `ui.ts`, `style.ts`); Annotations' Statistics
reads the volumes drawn here through the `segmentation.labelVolumes`
service.

## The tools and Neuroglancer

The lasso keeps the points of its outline in the voxels of the section it
started in (the voxel axis nearest the view's normal, at the position
there), a quarter voxel apart or more, while the painter draws the outline
on the screen. When the button is let go the outline closes back to its
start and `fillOutline` paints the voxels whose centres are inside it (the
even-odd rule, row by row), as one stroke: the active segment over what
**Paint over** allows, or (Erase) 0 over what **Erase** allows; with
**Brush, eraser and lasso only within the range** on, only where the
image's values (read for the outline's box in that section) are in range.

Quick select shows its mask before painting it (**Result**, under **More
settings** in the panel, chooses): the mask waits in the
editor (`pending`), `preview.ts` draws its sections over the 2-D views on
a canvas (each view the section along the voxel axis nearest its normal,
at its position; a pixel a voxel, placed by the screen's affine map of the
section's voxels from the view's projection, so it follows panning, zoom
and rotation), and the context key `segmentation.previewing` gives
`Enter` (paint it with the active segment, as **Paint over** says) and
`Escape` (drop it) to the editor. A new prompt replaces it; another tool,
another volume or hiding the bar drops it.

A method that `refines` (the model) keeps the prompts given in a section
(`quickPrompts`: a box, and clicks wanted or not, Shift or Alt marking
the latter) and is handed them all with each click, so each click redraws
the mask; the clicks are drawn over the views as dots (green +, red −) by
`preview.ts`. Accepting, dropping, a box, or a click in another section
starts again. **Follow** (`spread`) takes a mask proposed in one section
and runs the method chosen in the next sections each way, each with the
box round the mask before it (a tenth larger each side) as its prompt,
stopping where the mask is empty or changes size more than four times; the
masks are put together (`stackMasks`) and proposed as one, so Enter paints
them as one stroke and one undo takes them back. It works with any
method that takes boxes (Threshold too).

The editor keeps the tool and whether a volume is edited; `Painter`
(`painter.ts`) takes the mouse in the 2-D views while a tool that draws is
on, and gives everything else to Neuroglancer:

| Neuroglancer's | While a drawing tool is on |
|---|---|
| Left drag in a 2-D view (move the view) | Draws. Hold **Space** to move the view; Move (`M`, `Escape`) gives it back |
| Space (change the layout) | Held back (Space moves the view instead) |
| Shift+left drag in a 2-D view (rotate) | Draws |
| Double-click (select a segment), the click after a stroke | Held back in the 2-D views |
| Alt+wheel (depth of annotations shown) | Brush size, over a 2-D view with Brush or Erase |
| Wheel, Shift+wheel (sections), Ctrl+wheel (zoom), Ctrl+click (annotate), right button (move to the point) | Unchanged |
| The 3-D view | Unchanged: tools draw in the 2-D views only |

While a volume is edited (the tool bar shows), these keys are the tools'
rather than Neuroglancer's or the workspace's: `B` (Neuroglancer: scale
bar), `E` (rotate), `L` (new colours for segments), `V` (default
annotations), `F`, `I`, `M`, `Q`, `W`,
`C`, `Ctrl+Z` and `Ctrl+Y` (the workspace's undo and redo; here the
last stroke or the last workspace change, whichever came last, see
below); `[` and `]`
(time steps) with Brush or Erase; `Escape` (Neuroglancer's tool) with a
drawing tool; `Enter` and `Escape` while quick select's mask waits. Hiding the tool bar (its ×, or **Editing** in the panel) gives
them back.

Strokes have an undo of their own (`history.ts`, chunk copies within a
memory budget), beside the workspace's (state snapshots). While the tool
bar shows, `Ctrl+Z` undoes whichever came last: each stroke is timed when
kept, and `workspace.undoSteps()` says when the workspace's change undo
would take back was made (`chooseUndo`). `Ctrl+Y` redoes whichever of the
two undone came first, so they redo in the order they were undone. The
quiet changes a stroke makes to the layer (its segment's colour, its
visibility) amend the workspace's current step, not a new one; a change of
the user's still settling when a stroke ends is recorded before the stroke
is timed.

A segment's visibility is Neuroglancer's own list of visible segments
(`segments`, with `!id` for one listed but hidden): with nothing hidden the
list is empty and every segment shows; hiding one lists the others and sets
`ignoreNullVisibleSet` to false, so a segment painted later is added as it
is painted.

## Segment groups

A volume's groups are kept in the plugin's slice of the workspace state
(`appState` key `segmentation`): `{ groups: { [volume id]: { groups:
[{ id, name, colour, collapsed? }], of: { [segment]: group id } } } }`,
by the volume's id (`Session.id`, which a volume kept in the browser keeps
through a reload). The slice is per scene, so each scene has its own
groups; it is in the link, and each edit is a workspace undo step (so
`Ctrl+Z` with the tool bar showing undoes it in turn with strokes). A
segment is in one group at most. Hiding a group sets each of its segments
hidden in Neuroglancer's list of visible segments, as one change; a
group's colour is given to each of its segments (their own colours, which
can then be changed one by one). Deleting or merging away a segment takes
it out of its group. A saved OME-Zarr keeps each segment's group as a
property of its label (`image-label` → `properties`, `group`); NIfTI has no
place for it.

## How a label volume reaches Neuroglancer

The volume is held in the page in 64³ chunks, made only where something is
painted (a mask on a whole-brain grid costs what is drawn on it). It answers
as an OME-Zarr store: Zarr v3, raw little-endian chunks, a pyramid whose
coarser levels are made from the level below when asked for (a coarse voxel
takes the first label of the eight under it, so thin strokes still show;
it is placed at their centre, so a stroke one section thick shows in that
section when zoomed out) and kept until a stroke changes them.

Neuroglancer reads it as it reads a file on this computer:

1. The catalogue entry (`plugins/index.ts`) declares a virtual format,
   `*.ngplabels`, whose "worker" is an object in the page
   (`store_format.ts`). Local data hands it every key under such a file.
2. A new volume registers itself under a unique file name and opens an
   empty file of that name with `workspace.local.open`; the dataset's
   source is `zarr3://<app>/local/<id>/<name>.ngplabels/`.
3. After each stroke (a few times a second while it lasts, once when it
   ends) the plugin calls `viewer.reloadData(url)`: Neuroglancer drops
   every chunk it holds from the store and asks for those on screen again,
   which the page answers from memory at once. Metadata is kept.

Painting runs in the page; a dab limited to an image's range first reads
the image's values on the label grid (chunk-sized blocks, cached) from the
worker, so a stroke's dabs are queued in order and keep the settings they
started with. Segment counts are kept per chunk and counted again only for
the chunks a stroke changed.

In a 2-D view the point under the pointer is found from the view's own
projection (`ViewPanelInfo.project`, inverted near the position, so it is
exact and immediate at any zoom); its depth gradient gives the section's
normal in the volume's voxels, so a disc brush and a 2-D fill take the
section shown.

### A copy of a segmentation

**Copy and edit** reads a level of a segmentation layer (anything the volume
view's reader reads: OME-Zarr, NIfTI, MGH, precomputed) into a new label
volume, in blocks of 256 × 256 × 64 voxels as a job that can be cancelled,
up to 512 M voxels; chunks with no label are not made. The type follows the
source's (8 and 16 bits as they are, anything else 32). Labels are read
exactly (`Voxels.labels`: the reader's `exactRegion`, 64-bit floats, which
hold every 32-bit label), so labels above 2²⁴ copy as they are; 64-bit
labels (uint64, int64, precomputed) are narrowed to 32 bits as the volume
view's reader does (`narrow`), and one past 32 bits, or a negative or
fractional value, stops the copy with an error. Names and colours come from the source's lookup table when it has
one, otherwise from its layer's segment colours. The source is hidden and
not changed. A level past 512 M voxels is edited in place instead (next
section).

### Edited in place (copy-on-write)

**Edit in place** (the panel's **Start**, and what **Copy and edit**
becomes when the level is too large to copy) makes a `CowVolume`
(`cow_volume.ts`) over the segmentation's finest level. Nothing is copied
first:

- **Unedited chunks** (64³ voxels on level 0's grid) are the original's.
  The store served to Neuroglancer answers them asynchronously: it reads
  the original through the volume view's reader (`Voxels.labels`, exactly,
  64-bit labels narrowed to 32 as for a copy) and caches what it read (up
  to 256 MB, oldest first).
- **The first change to a chunk copies it**: the original's labels there,
  as the volume's type (8 and 16 bits as they are, anything else 32), into
  the volume's own chunk, which is changed from then on. A stroke that
  leaves a chunk as the original has it drops the copy.
- **Edited chunks** stay in memory up to 512 MB (`memoryBudget`). Each is
  written to the browser's storage (`keep.ts`, as any volume drawn here) a
  moment after the stroke; past the budget the least recently used ones
  already written there are let go from memory and read back from there
  (`readKept`) when a tool, the store or a save needs them.
- **Coarser levels** are the original's own levels, as many as divide the
  level before by whole numbers (2, or 1 along an axis not halved) with
  matching voxel sizes; the first that does not ends the pyramid. A coarse
  chunk with nothing edited under it is read from the original's level as
  it is; one over edits is made again from the level below (each coarse
  voxel the commonest label of the 2 × 2 × 2 under it, a tie going to a
  label that is not 0), and made again after each stroke under it.
- **Tools** read and write synchronously, so before each one runs the
  editor reads the chunks it may reach (`Editor.ready`, `CowVolume.prepare`)
  and keeps them in memory until it is done; reading a chunk not prepared
  is an error, never a silent 0. A tool reads at most 256 MB of chunks at
  once (256 at 32 bits, 1,024 at 8): a brush dab its ball's box; a fill
  (2-D or 3-D) a box round the click cut to that size (`capBox`; a fill
  that reaches its edge says so); the lasso its outline's box; quick
  select its mask's box; interpolation the box of the segment in the
  edited chunks; pick one chunk. Undo and redo put back the chunk copies a
  stroke kept (none before the first edit: the chunk goes back to being
  the original's).
- **Segments** are counted in the edited chunks only (the original is not
  counted). Names and colours come from the original's lookup table if it
  has one (given to the new layer too), otherwise its layer's colours and
  colour seed are given to the new layer, and segments without a colour of
  their own keep Neuroglancer's (`hashColour`, as `SegmentColorHash`). New
  segment gives one more than the largest label read so far, from edits or
  from the original (its coarsest level is read for this when editing
  starts); a label only in parts never read may be reused. Delete and
  Merge act on the edited chunks. Hiding a segment lists the others known
  (those in the edits) as shown, so the original's other segments hide
  too.
- **Saving**: **Edits only** writes an OME-Zarr on the original's levels
  holding each edited chunk of level 0 and each coarse chunk over edits
  (all written, even all 0, since the original may not be 0 there), with
  `attributes.ngplatform.edits` naming the original (`store`, `layer`,
  `source`), the size and type; chunks absent are the original's.
  **The whole volume** writes every chunk that is not all 0 into a folder
  (`writeWhole`), as a job that can be cancelled: each level a block of
  256 × 256 × 64 voxels of the original at a time, chunks over edits as
  edited or made again; it needs a browser that writes folders.
- **Opening again**: **Open saved…** reads an edits folder (`readEdits`:
  its note, segments and level-0 chunks; coarse chunks are made again),
  opens the original named there and puts the edits over it. A volume
  kept in the browser records its original too, so a reload brings it
  back over it. If the original cannot be read, or is no longer the size
  the edits were made on, it says so and opens nothing.

The original is never written. Statistics (Annotations) sees the edited
chunks only.

### Kept in the browser

While a volume is drawn, its painted chunks and description are written to
the browser's origin private file system (`keep.ts`), a moment after
strokes stop. The store's file is opened as a *derived* local file, so its
layer is a dataset known by its name rather than by the visit's URL: after
a reload, a layer whose volume is not in the page is pointed at the kept
copy (served under a new URL) in place, and the workspace keeps one
dataset. Volumes kept but not in the scene are offered under **New**.
**Close** forgets the copy.

### Large data

Today's limits: a label volume costs 256 KB (8-bit) to 1 MB (32-bit) per
painted chunk; undo keeps up to 512 MB of chunk copies; a fill stops at
64 M voxels; a copy or an opened NIfTI is at most 512 M voxels; NIfTI saves
are capped at 2 GB, so for a large grid save the painted box or as OME-Zarr
(painted chunks only).

A segmentation larger than a copy holds is edited in place (above): its
size is not limited; what is held is its edited chunks (512 MB in memory,
the rest in the browser's storage, which the browser may limit), 256 MB of
the original's chunks read, and what a single tool reads (256 MB). Edits
are not yet written to a folder on this computer as they are made: they
live in the browser until saved.

## What it uses from the platform

`ui.overlay()` (the tool bar, the brush ring, quick select's preview), `viewer.panels()`,
`viewer.onRendered()`, `viewer.cursor()`, `viewer.layerTransform()`,
`viewer.patchState()`, `viewer.setPosition()`, `viewer.lookupTables`,
`viewer.reloadData(url)`, `state` (segment groups), `workspace.local.open/close`,
`workspace.undoSteps()`, `commands.invoke` (`edit.undo`, `edit.redo`), `services`
(`segmentation.quickSelect` and `segmentation.labelVolumes`, which it
provides), `context` (`segmentation.editing`, `segmentation.drawing`,
`segmentation.brushing`, `segmentation.previewing`), `jobs`.

`viewer.reloadData(url)` (`src/sdk/types.ts`, `src/ui/apis.ts`) has
Neuroglancer invalidate every chunk source in its chunk manager whose key
names the URL (each held for two seconds, so the worker's answer never
finds it let go). A finer reload would re-read only the chunks a stroke
changed (today every chunk of the store on screen is read again; from
memory, so it is quick, but a large view flickers for a frame); that needs
a per-chunk invalidation in Neuroglancer's chunk worker, which the fork
does not have yet.

It also uses the volume view's reader (`../volume-view/volume_reader.ts`)
and Registration's writers (`../registration/volume_io.ts`).

## Classify the rest

`features.ts` (what each voxel looks like: ilastik's features, with vigra's
kernels) and `forest.ts` (a random forest) are pure; `classify_worker.ts` runs
them, up to eight at once; `classifier.ts` gathers the examples, keeps the
features of the tiles in view, draws the answer over the 2-D views and
classifies the whole volume. The saved file (`taughtFile`) is read by the block
runner's `classify.py`, which goes by the same rules: its test holds a file and
an answer made here. Change one, change both.

## AI quick select (MobileSAM)

**AI (MobileSAM)** is a quick select method registered by the editor
beside Threshold. MobileSAM (Zhang et al. 2023,
[github.com/ChaoningZhang/MobileSAM](https://github.com/ChaoningZhang/MobileSAM),
Apache-2.0) is Segment Anything with a small image encoder (TinyViT, 5.8 M
parameters) in place of SAM's ViT-H, and SAM's own prompt decoder. The
ONNX files are the ones published at
[huggingface.co/Acly/MobileSAM](https://huggingface.co/Acly/MobileSAM)
(an export of those weights; the repository's card says MIT, the weights
are MobileSAM's, Apache-2.0), fetched from a pinned commit:
`mobile_sam_image_encoder.onnx` (28.2 MB; it takes an image of height ×
width × 3 values 0 … 255, its longest side 1024, and normalises and pads
it itself) and `sam_mask_decoder_single.onnx` (16.5 MB; SAM's ONNX
decoder, one mask). Nothing is converted in our build and no weights are
in the repository. Other models looked at: EfficientSAM-Ti (Apache-2.0;
its repository publishes an ONNX encoder, 24.8 MB, and decoder, 16.6 MB,
with a decoder interface of its own), SAM 2.1 tiny (Apache-2.0; ONNX
exports on Hugging Face, but its encoder is 134 MB in 32 bits, 28.5 MB
only at 4 bits), SlimSAM (Apache-2.0; 23.3 + 16.6 MB). MobileSAM was
chosen for SAM's standard ONNX decoder (the inputs SAM's own browser
demo uses) and a small encoder.

The first prompt downloads the two files (44.7 MB) with a progress bar
(the panel and the tool bar) and keeps them in the browser's Cache Storage
(`ngplatform-models`, under their URLs); later visits read them from
there. The panel shows the size kept and **Forget** (deletes them).

The runtime is ONNX Runtime Web 1.30.0, the version chunkmirage's ONNX
stage is built against (`vendor/chunkmirage/web/package.json`); it is not
installed here, so the worker imports it from jsDelivr at that pinned
version when the method first runs (as the Python console loads Pyodide),
and points its `wasmPaths` there too. With a GPU adapter (and **Runs on**
left at Auto or set to WebGPU) it loads the WebGPU build
(`ort.webgpu.bundle.min.mjs` and its 27 MB runtime) and builds the
sessions on WebGPU, falling back to WASM if they fail; otherwise the WASM
build (14 MB runtime), with threads when the page is cross-origin
isolated, else one. Calls into the runtime are made one at a time in the
worker, as chunkmirage's `exclusive` does (`vendor/chunkmirage/web/src/onnx.ts`:
its WebGPU build allows one suspended call at a time); its session code
could not be imported as it is, since it imports `onnxruntime-web` as a
package.

A prompt, in a 2-D view (`SamModel.segment`):

1. **The crop** (`cropFor`): a square of the section round the prompt, on
   the label grid, at least **Context** voxels across (256 by default; in
   the panel) and 1.5 times a box's longest side, square in millimetres,
   moved inside the volume where it fits (where it does not, the image
   outside reads as 0).
2. **The image** (`modelImage`): the crop read with `session.imageBox`
   (the reference image's values on the label grid), mapped through the
   layer's window (its `normalized` control's range, set or in its
   shader; else the crop's 0.5 and 99.5 % quantiles) to 0 … 255,
   resampled bilinearly to 1024 × 1024, three equal channels.
3. **The embedding**: the encoder, once per crop; kept in the worker (the
   last 12, about 4 MB each) under a key of the image (store, level,
   placement), section, crop and window. A later prompt in the same
   section whose extent sits in the middle 80 % of a kept crop (not more
   than twice the size a fresh crop would be) uses it: the decoder alone
   runs.
4. **The prompt** (`promptTensors`): clicks as points labelled 1 (wanted)
   or 0 (not), a box as two corners labelled 2 and 3, in the model's
   pixels (`pointToModel`: a voxel's centre, less SAM's half pixel;
   `boxToModel`: the box's edges); without a box a padding point labelled
   -1, as SAM's decoder expects.
5. **The mask** (`maskOnGrid`): the decoder's 256 × 256 low-resolution
   logits, over the 1024 input, sampled bilinearly at each label voxel's
   centre in the crop; above 0 is selected; voxels outside the volume are
   left out. Of its connected parts, those holding a wanted click are
   kept (`keepParts`): the decoder sometimes adds a like structure
   elsewhere (the other ventricle).

It is checked in `tests/sam.test.ts` (the crop, the window, the image
resampled and windowed, prompt coordinates, the mask on the grid for each
axis, a round trip, the parts kept, sections put together). With the
real model, outside the tests (it is not in the repository): a synthetic
section with a disc, a square and an ellipse, each found from a click or
a box with an IoU of 0.996 to 1.

**Timings** (headless Chrome on this machine's CPU: WASM, one thread, as
the page is not cross-origin isolated; there is no real GPU headless, so
WebGPU was not measured): the encoder about 3.8 s per crop, the decoder
about 0.2 s per prompt. Over three runs on SRB 2026a: the first prompt
took 8 to 62 s, nearly all of it the download (4 to 38 s from Hugging
Face, as the network allowed) and one embedding; a second click in the
same crop about 0.2 s (the decoder); a box elsewhere 5 to 7 s (a new
embedding); Spread to 3 sections each way 27 to 91 s (an embedding per
section, and each section's image read over the network). On a GPU through WebGPU the
encoder should take a small fraction of that.

**On SRB 2026a** (the default workspace's image), a click in the left
lateral ventricle's frontal horn (an axial section, the layer's window
0 … 255): the model's mask covered 98 % of the threshold method's mask
from the same click (tolerance 0.1) and was larger (the horn's edges, which
the tolerance leaves out); IoU 0.73. A box round the horn: IoU 0.84
with Threshold's box (Otsu). The masks are in
the run's screenshots (`sam_quick.mjs`, kept outside the repository).

## AI 3-D quick select (MedSAM2)

**AI 3-D (MedSAM2)** segments a section from a box or clicks, and tracks it
through the volume with Spread. [MedSAM2](https://github.com/bowang-lab/MedSAM2)
(Ma et al. 2025) is SAM 2.1 Hiera-tiny at 512 × 512 fine-tuned on
medical images; it tracks an object through a scan as SAM 2 tracks one
through a video.

- **Research and education only.** The
  [weights' page](https://huggingface.co/wanglab/MedSAM2) gives the licence as
  `cc-by-sa-4.0` and says: "The model weights can only be used for research
  and education purposes." The code is Apache-2.0. The list of ways, the
  panel and the download say so (`WAYS` in `tools.ts`, `MEDSAM2`).
- **The model**: four ONNX graphs made by `tools/medsam2/` (its README has
  the export and every check): the image encoder, the memory attention, the
  heads (prompt encoder, mask decoder, object pointers) and the memory
  encoder. With float16 weights, 86 MB; `manifest.json` lists them and a
  version (their hash) the browser keeps them under. They load from
  `medsam2Base()`: localStorage `ngplatform.medsam2.url`, else
  `MODELS_HOME` (`hosted_model.ts`: akeenlyside/ngplatform-models on
  Hugging Face) `medsam2/`. For files being made, `npm run dev` serves the
  repository's git-ignored `models/` at `/models/` (vite.config.ts
  `localModels`; never built into the app): set the key to
  `/models/medsam2/`.
- **The tracker** (`medsam2.ts`) is the bookkeeping of MedSAM2's PyTorch
  video predictor: the prompted section conditioned on its features plus
  `no_mem_embed` (one mask for a box, falling back to the best of three when
  it is unstable; the best of three for one click); each tracked section
  attends to the prompted one and the up to 6 before it in the direction of
  travel, and to up to 16 object pointers with their signed distances; the
  best of three masks; its memory encoded (bfloat16, as the predictor keeps
  it). Each direction starts again from the prompt, as MedSAM2's 3-D
  inference does.
- **In the app**: the crop round the prompt (`cropFor`, twice the prompt,
  at least the context), through the layer's window, at 512 × 512 with
  ImageNet's normalisation; the 128 × 128 masks back on the grid
  (`maskOnGrid`). Spread calls the method's `propagate` (the
  `QuickSelectMethod` interface's, for methods that track): the same crop and
  window in each section, a direction ending where the model's object score
  falls to 0. The worker keeps the last 8 sections' features (3.5 MB each).

**Checked** (tools/medsam2/README.md for the numbers):

- Each graph against MedSAM2's PyTorch modules (within 2e-5), and in
  headless Chrome on ONNX Runtime Web 1.30.0's WebAssembly backend (within
  2e-6).
- The tracker in Python against MedSAM2's own predictor on a 160-section
  MRI from a box, forward and back: 1 voxel in 22,919 differs (fp32 graphs);
  with float16 weights, Dice 0.9988.
- This TypeScript tracker on the real graphs against the Python one: the
  same masks to the pixel over 12 sections.
- The whole method in headless Chrome (worker, ONNX Runtime from jsDelivr,
  WebAssembly, one thread): a box and 5 sections tracked each way, against
  the Python tracker given the same crop: 0 to 4 voxels differ a section.
  Encoding 2.1 s and a step 1.5 s on one thread.
- `tests/medsam2.test.ts`: the memory slots and pointer distances each step
  takes, the mask choices, bfloat16, the prompt and the image (stand-in
  graphs).

Not done: SAM 2's filling of small holes (`fill_hole_area`), refining a
tracked section with clicks, WebGPU timings.

## AI 3-D segmentation (SAM-Med3D)

**AI 3-D (SAM-Med3D)** (**In 3-D at once** under How) segments in 3-D at
once. [SAM-Med3D](https://github.com/uni-medical/SAM-Med3D)-turbo
(Wang et al., Apache-2.0) is a ViT-B Segment Anything on 128³ crops of CT
and MRI at 1.5 mm, with point prompts and the last mask fed back.

- **The model**: two ONNX graphs made by `tools/sammed3d/` (its README has
  the export, the checks and the measurements): the encoder (a cube to its
  embedding) and the decoder (points, labels and the last 32³ logits to
  new ones). 202 MB with float16 weights; `manifest.json` as MedSAM2's.
  They load from `sammed3dBase()`: localStorage `ngplatform.sammed3d.url`,
  else `MODELS_HOME` `sammed3d/` (as MedSAM2's).
- **The cube** (`sammed3d.ts`): 128 voxels a side in the world's axes (RAS,
  as the model's training canonicalised them), read through the session's
  `imageGrid` (`QuickSelectRequest.grid`: any level of the image, any grid)
  from the coarsest level no coarser than its spacing, nearest; NaN as 0;
  z-normalised over the values above 0 (torchio's `ZNormalization` with
  `x > 0`), x slowest as the tensor is. Points are cube voxel coordinates.
  The 32³ logits are taken to 128³ trilinearly (align_corners false), above
  0 selected, and put on the label grid nearest, within the box round
  them; more than 256 M label voxels in that box is refused.
- **Where the cube goes** (`cubePrompts`): the model was trained on crops
  centred on the structure, and does well only within about a tenth of the
  cube of that (tools/sammed3d/README.md: a kidney Dice 0.92 centred, 0.08
  20 mm off; its IoU output does not tell them apart). So a box centres it
  (its middle on its slice; its extent sets the spacing, the model's 1.5 mm
  or coarser so the box fills at most 80 %), with the clicks as the points,
  else the box's middle; without a box the first click wanted centres it.
- **Refining**: the method is `volumetric` (clicks in any section add to
  the prompt), and the worker keeps the last two cubes' embeddings and each
  one's last logits; a click on the same cube runs the decoder alone with
  them fed back, as SAM-Med3D's inference does click by click.

**Checked**:

- The graphs against the model in PyTorch (encoder within 2.5e-6, decoder
  within 1e-6 for 1, 2 and 5 points).
- The app's image against the official pipeline's on the same grid
  (correlation 0.96–0.98; Dice within 0.02 of the official).
- The app's path in Python (`tools/sammed3d/quality.py`, fp16 graphs) on
  AMOS amos_0013: mean Dice 0.652 over 15 organs from a box on each organ's
  middle slice with a click, 0.714 for the official pipeline (crop centred
  on the true 3-D box), 0.422 from a click alone at each organ's innermost
  voxel.
- The whole method in headless Chrome (`SamMed3dModel.segment`, its
  worker, ONNX Runtime from jsDelivr, WebAssembly on one thread, the
  files from `models/sammed3d/`), on a kidney's cube from that scan: the
  same voxels as Python's ONNX run, 0 of 38,289 differing, and after a
  refining click 0 of 39,082. Encoding 17 s, a click 0.1 s.
- `tests/sammed3d.test.ts`: the cube's geometry on a flipped anisotropic
  grid, the level read, the image's layout and normalisation, the
  upsampling, the mask on the label grid, the budget, where the prompts put
  the cube.

Not done: WebGPU and threaded timings.

## Which way first

**Section by section** (MedSAM2) is the first way offered to pick out a
structure. On one T1 at 1 mm (256³) with FreeSurfer's labels, from one box on
the structure's middle axial section, 15 sections followed each way, in
headless Chrome on WebAssembly with one thread:

| Way | Thalamus | Putamen | Hippocampus | Time |
|---|---|---|---|---|
| MedSAM2, followed | 0.86 | 0.80 | 0.58 | about 50 s for the first section, with the model's download from this computer, then 107 s |
| SAM-Med3D | 0.40 | 0.54 | 0.06 | 28 s in all, with the same |
| MobileSAM, followed | 0.22 | 0.11 | | about 20 s, then 138 s |

SAM-Med3D was trained mostly on organs of the trunk in CT, where it does better
(above). Not compared: MedSAM2 on the same CT, and any of them with WebGPU.

## Adding a quick select method

```ts
import type { QuickSelectService } from "../segmentation/quick_select.js";

const qs = await ctx.services.get<QuickSelectService>("segmentation.quickSelect");
ctx.subscriptions.push(
  qs.register({
    id: "sam",
    title: "Segment Anything",
    prompts: ["box", "point"],
    // request.image: the image's values round the prompt on the label grid;
    // return a mask on that grid (1 = selected).
    async run(request, signal) { /* … */ return { lo: request.image.lo, size: request.image.size, data }; },
  }),
);
```

A method may also use `request.read(lo, hi)` (the image's values over any
box of label voxels), `request.source` (a key naming the image, the
window its layer shows, the label voxel's sides, the grid's size),
`request.context` (how much of the section round the prompt to look at)
and `request.progress(text, fraction)` (shown on the tool bar and in the
panel while it works). With `refines: true`, clicks add to the section's
prompt rather than replacing it, and `request.prompts` holds them all
(and the box), each marked wanted or not. Throwing an `Error` shows its
message; `signal` is aborted by Escape. A method that tracks through the
volume (as MedSAM2 does) gives `propagate(request, count, signal)`: the
masks of up to `count` sections each way from the request's prompts, which
Spread then uses in place of prompting each section with a box. A method
with `ai: true` is listed under the AI segment tool rather than Quick
select; `volumetric: true` keeps clicks in other sections in its prompt
(a 3-D model), and such a method may read the image itself through
`request.grid` (`read(level, gridToLabel, size)`: any level of the image
sampled on any grid).
