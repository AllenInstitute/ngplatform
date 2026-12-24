# Annotations

![Labels pinned to structures, in 2-D and 3-D](../../docs/images/plugins/labels.png)

Shapes and labels drawn in the views, each with its size, an image's values
at it, a name, a group, values and comments: in the **Annotations** panel in
the Tools section, and in the **Annotation table** in the Activity dock.
Label volumes painted by hand are the
[Segmentation plugin](../segmentation/README.md).

The panel, from the top:

- **The tools** (point, line, polyline, box, ellipsoid, label), each with a
  key while the panel is in sight. A tool draws by itself: the first shape
  makes a local annotation layer. It stays on until Escape.
- **The list** of what is drawn, newest first within each layer, with its
  size; 200 rows at a time. Labels follow (an annotation's own label is with
  the annotation).
- **The one selected**: its name, size and place; a box's or ellipsoid's
  sides, typed; the image at it (a point's value, a line's profile, the
  statistics inside a box or ellipsoid); its group and fields; a label in
  the views; comments.
- Two cards: **Layers, groups and fields**, and (with a segmentation in the
  scene) **An image inside a label**.

Each part is built from the SDK's parts (`@ngplatform/sdk/dom`) and drawn
again only when what it shows changes: moving about changes the viewer's
state, which would otherwise redraw them. A part someone is typing in waits
until they leave it.

## Drawing

Neuroglancer's own tools draw with Ctrl+click in the layer selected, once a
tool of that layer is on. The panel's tools (`drawing.ts`) take a plain
click (a press let go where it was made, so a drag still moves the view) or
Ctrl+click, and need no layer. The shapes are Neuroglancer's annotations, as its tools would
make them (`draw.ts`): a box clicked in one section is one coordinate deep
along the axis its corners share. Here such a box counts as flat: its area
is measured, and the image is read in the section shown.

- In a 2-D view the place is worked out from the pixel through the view's
  projection, on the section; in the 3-D view it is the place Neuroglancer
  reads under the pointer.
- The shape begun is held here and drawn in an overlay, with its size;
  nothing is written until its last place is clicked. Then the shape, and its
  layer if it needs one, are written as one undo step.
- The tool is not part of the workspace. It is put down when the panel goes
  out of sight; a shape begun is dropped when the scene changes. While one is
  on, Neuroglancer's scales and depth range (which open over a view's corner)
  stay closed and take no clicks.
- Coordinates are the layer's, through the inverse of its transform. A layer
  with a dimension the scene lacks cannot be drawn in, and says so.

## Reading an image

`readings.ts` reads the image at the shape selected, in the worker, 0.2 s
after it last changed; selecting another, or changing it, stops the reading
under way. The level is the finest with at most 8 million voxels in the box
round a shape, or 600 samples along a line; the person can choose another
(up to 1 GB, or 4,096 samples). A coarsest level over 8 million voxels in a
box is read only once asked for. A voxel is inside when its centre is. A flat
shape takes the voxels of the section it lies in; half way between two
sections, the farther one, as Neuroglancer shows. A profile takes the
nearest voxel, about one sample a voxel, or interpolates between voxels, two
a voxel. The volume reader takes single 3-D images: a time series says that
it cannot be read.

It was the Labels plugin: the id (`org.ngplatform.annotations`), the panel's
id (`annotations.labels`) and the state's key (`labels`, version 1) are
unchanged, so links and docked panels from then still open. The slice holds
the labels (`labels`) and the record of groups, fields and comments
(`annotate`).

| File | What |
|---|---|
| `manifest.ts` | The panel and the annotation table, commands, the state slice |
| `plugin.ts` | Activation |
| `panel.ts` | The panel: tools, list, the one selected |
| `tools.ts`, `draw.ts`, `drawing.ts` | The tools; the shapes they make, outlines, sides, inverse transforms (pure); drawing in the views |
| `readings.ts`, `plot.ts` | An image's values at a shape, and their files; the profile's plot |
| `values.ts` | Fields and their values: which are annotation properties, which the plugin keeps (pure) |
| `groups.ts` | Groups: the tree, the `group` property, the shader that hides and colours (pure) |
| `ontology.ts` | Term lists: plain, OBO, JSON, a lookup table; finding a term (pure) |
| `table.ts` | The table's rows, queries, sorting, CSV out and in (pure) |
| `annotate.ts` | The scene's annotation layers and the plugin's record of them: writing both, adding and changing shapes, selection, the tooltip |
| `annotate_panel.ts` | The card *Layers, groups and fields* |
| `table_panel.ts`, `editor.ts`, `csv_files.ts` | The annotation table; the group, values and comments controls it shares with the panel; saving and opening CSV |
| `labels.ts` | Labels: layout (beside the pin, or callouts at the sides), the overlay, screenshots, a label's controls |
| `geometry.ts` | Placing a grid of voxels or an annotation layer in the global space through its layer's transform; lengths in mm; a 2-D view's pixel back to a position |
| `measure.ts` | Lengths, areas, volumes, and where a profile samples (pure) |
| `statistics.ts`, `statistics_panel.ts` | Regions and summaries (pure, run in the worker); the card *An image inside a label* |
| `voxel_worker.ts`, `voxels.ts` | A worker reading images (through the volume view's reader): levels, values at points, blocks on another grid, statistics in a region |
| `scene.ts`, `ui.ts` | Shared helpers (also used by the Segmentation plugin) |
| `style.ts` | The panel's and the table's own styles (the rest are the app's shared classes) |
| `tests/` | `npm test` runs them |

![The annotation table, groups and fields, coloured by cell type](../../docs/images/plugins/annotations-table.png)

## Where annotations, values, groups and comments are kept

Annotations stay Neuroglancer's: each local annotation layer holds them in
the state (`annotations`), and the table reads and writes that list. What
the plugin adds is kept where Neuroglancer can keep it:

| What | Where | As |
|---|---|---|
| A **list** field (cell types…) | the layer's `annotationProperties`, each annotation's `props` | an enum property: `uint8` (or `uint16` past 254 values), 0 for none, 1, 2, … for the values, the values as `enum_labels` |
| A **number** field | the same | a `float32` property; 0 when not set |
| The **group** | the same, property `group` | a `uint16` enum: 0 for none, then each group's number, labelled with its path (`Cortex / Layer 5`); its `default` is the group new annotations go to |
| **Text** and **ontology** fields | the plugin's state (`annotate.layers[<layer>].values[<id>]`) | text; a term as `{id, name}` |
| **Comments** | the plugin's state (`…comments[<id>]`) | `{time, text}`, time in ISO 8601 (UTC) |
| Fields' titles and kinds, the group tree (parents, colours, hidden), the colouring | the plugin's state (`…fields`, `…groups`, `…colourBy`) | |
| Hidden groups, colours by group or value | the layer's `shader` | made here, marked by its first line, rewritten when they change |

So Neuroglancer's own panels show a list's value and the group by name, and
its shaders can use them (`prop_cell_type()`, `prop_group()`). Properties a
layer had already (from Neuroglancer, or another program) are fields too:
an enum as a list, a number as a number, a colour shown only. New
annotations take the properties' defaults, which is how a new annotation
goes to the chosen group without being written again. Changing a field's
list keeps each annotation's value by name.

An edit rewrites the layer's annotations in the state; while an annotation
is being drawn in steps with Neuroglancer's own tools (a polyline, a line, a box: the platform's
`viewer.annotationInProgress()`), edits wait and are applied, with the
annotation drawn added, once it is finished, so drawing is never cut short.

The plugin's state is the scene's (each scene keeps its own slice), keyed by
layer name; a layer renamed (in Neuroglancer or the platform) keeps its
record: the new name holding the same annotations, by id, takes it over. Values and comments of annotations deleted are dropped the
next time the layer is written. Track filtering's regions layer (`<dataset>
regions`, written from its groups) is listed and can be gone to, commented
and deleted, not edited.

An ontology field names a lookup table (`lut://…`, read when first needed:
the Allen structures are fetched from the Allen Institute) or keeps the
terms of a file with it, in the link (up to 5,000 terms). A term found by a
query is also found by the names of the structures it is within.

### The table's queries

Words a row must all match: plain text anywhere; `column:text` (contains),
`column=text` (is; `column=` is empty), `column!=text`, `column>n`,
`column<n`, `>=`, `<=`; `-word` for rows that do not match; quotes round
text with spaces. A column is named by its title without spaces or case
(`celltype`, `group`, `size`, `comments`, `type`, `layer`, `id`). `size`
compares millimetres, mm² or mm³; `comments>0` finds annotations with
comments.

### CSV

Columns: `layer, id, type, description, group, <each field>, size, unit,
comments, point, point_a, point_b, center, radii, points`. Coordinates are
the layer's own, space-separated (`points`: points separated by `;`);
comments are a line each, `time text`. Reading a CSV: a row whose layer and
id the scene has updates that annotation (description, group, values; new
comments are added); any other row with a type and coordinates is added, to
its layer when the scene has it, else to the layer chosen, or a new one when
there is none. Groups are made
from their paths (` / ` between groups), columns without a field become one
(a number when every value is one, a list otherwise), and lists gain the
values they lack.

### Selection and new annotations

A new annotation (drawn here, or with Neuroglancer's own tools: one id more
than the state had) is selected. An annotation pinned in Neuroglancer's
selection (Ctrl+right-click) is selected in the table, and one selected in
the table is pinned there (in the state's `selection`, quietly: it is not an
undo step). The tooltip reads the annotation under the pointer from
Neuroglancer's layer values (`viewer.cursor().values[layer].annotationId`).

## What it uses from the platform

`ui.overlay()`, `ui.screenshotOverlay()`, `ui.showPanel()`, `ui.form()`,
`viewer.panels()`, `viewer.lookupTables` (ontologies),
`views.pick()`, `context.set()` (the tools' keys), `viewer.onRendered()`,
`viewer.cursor()` (and the annotation under the
pointer), `viewer.layerTransform()`, `viewer.patchState()`, `services`
(`segmentation.labelVolumes`, when the Segmentation plugin is on), `jobs`,
`settings`.

The worker (`voxel_worker.ts`) reads through the volume view's reader
(`../volume-view/volume_reader.ts`); the Segmentation plugin uses it too.
