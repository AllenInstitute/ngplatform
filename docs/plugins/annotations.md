# Annotations

![Labels pinned to structures, in 2-D and 3-D](../images/plugins/labels.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Annotations** panel in the Tools section and the **Annotation table** (Activity dock) ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/annotations)

Draw in the views, and read what you drew: its size, and the image's values
at it. Name it, group it, comment on it, label it for a figure. Label volumes
painted by hand have a panel of their own: see [Segmentation](segmentation.md).

## Draw

Press a tool, or its key while the panel is in sight, then **click** in a
view. Dragging still moves the views, and ++ctrl++ + click works too. The size
shows beside the pointer as you draw. The first shape makes an annotation
layer by itself, kept in the link. If the image's file gives no unit, you are
asked for it first ([Images without a unit](../guide/data.md#images-without-a-unit)).

| Tool | Key | In the views |
|---|---|---|
| **Point** | ++p++ | Each click is one |
| **Line** | ++l++ | Its two ends |
| **Polyline** | ++y++ | Along it; a double-click or ++enter++ ends it, ++backspace++ takes back a click |
| **Box** | ++b++ | Two opposite corners |
| **Angle** | ++g++ | Along one side, the corner, along the other side. For two lines: select one, and choose the other under **Angle to** |
| **Ellipsoid** | ++o++ | Its middle, then a corner of the box round it |
| **Label** | ++t++ | What to name; then type the name |

- The tool stays on for the next one. ++esc++ drops a shape you have begun,
  and again puts the tool down. ++ctrl+z++ after a shape removes it; before
  its last click, it takes back the click before.
- A box or ellipsoid clicked in one section is flat and has an **area**. Type
  a depth for it under **Sides**, or click its second place in another
  section, and it has a **volume**.
- In the 3-D view a click takes the place Neuroglancer reads there (on a
  section or a surface).
- While Segmentation is painting, the keys the two share (++l++ and ++b++)
  are Segmentation's.

## The list, and the one selected

What is drawn is listed newest first, with its size. Press one to go to it
and select it; ++delete++ deletes it. With more than a dozen there is a box to
find one. With several layers, each has a heading. Labels are at the end.

Below the list is everything about the one selected:

- **Name**: type it. ++enter++ keeps it, ++esc++ leaves it as it was.
- **Length, area or volume**, in physical units through the layer's
  transform, the place of its middle, and a box's or ellipsoid's **sides**,
  which can be typed: the shape changes about its middle.
- **The image at it**, read at once from the image named beside the heading
  (choose, when there are several):
    - at a point, the value of its voxel;
    - along a line or polyline, a plot. Point at it to read a value and see
      the place in the views. **Values from** takes the nearest voxel, or
      interpolates between voxels. **Save profile** writes distance, position,
      voxel and value as CSV;
    - inside a box or ellipsoid, the mean, standard deviation (n − 1),
      minimum, maximum, median and number of voxels whose centre is inside.
- **Read at** says which level of the image was read. By size takes the
  finest with at most 8 million voxels round the shape, or 600 samples along
  the line; you can choose another. Where even the coarsest has more in the
  shape, it says how much and waits for **Read it**. A shape over an image that cannot be read
  (a time series, say) says why.
- Its **group** and **fields**, if the layer has them (below).
- **Label it in the views**: its name on the views, following it when it
  changes; its size while it has no name.
- **Comments** (++ctrl+enter++ adds one).

Under the list, **Table** opens the annotation table, **Save CSV** writes
every annotation, **Open CSV…** reads them back, and **Save statistics** writes
the image's statistics inside every box and ellipsoid, each at the level
chosen by its size.

## Labels

Labels on the views for figures, as an anatomy atlas draws them: a pin on
what is named, a thin leader line, and the name beside it or lined up at the
view's side.

- With the **Label** tool, click what to name and type. Buttons under the
  tools label every named annotation, or every group of
  [Track filtering](track-filtering.md).
- Select a label to change its text, colour, placement (beside the pin or at
  the side), whether it shows in 2-D, 3-D or both, whether in 2-D it shows
  only near its section, and its size.
- Drag labels in the views to move them, by the corner to resize them;
  double-click puts one back.
- Labels are kept in the link and painted into screenshots (camera icon).

## Layers, groups and fields

![The annotation table below the views, groups and fields](../images/plugins/annotations-table.png)

A basic, single-user version of how [WebKnossos](https://home.webknossos.org/)
organises its trees and [Neuroglass](https://www.neuroglass.com/) its
annotations. In the card of this name: the **Layer** new shapes go to (**+ New
layer** makes another), its groups and its fields. With several layers, or
groups, **New ones go to** is also under the tools.

### Groups

- **+ Group** makes a group (with none yet, the card offers it beside
  *No groups.*); **+** beside a group makes one within it; the small menu
  beside the count moves a group into another, or to the top; **×**
  removes a group (its annotations go to the group it was in).
- Untick a group to hide its annotations in the views (and those of the
  groups within it); pick its colour, and **Colour by** *Group* to see it.
- **Colour by** also takes a list field (a colour for each value) or a
  number field (blue to yellow from its lowest to its highest value: the
  colour map is shown with both).
  Hiding and colours are the layer's shader: a shader you wrote yourself is
  replaced while they are on, and put back when they are off.

### Fields

**+ Field** adds a value every annotation of the layer has (with none yet,
the card offers it beside *No fields.*):

- **List of values**: a value a line (cell types, say).
- **Number**: a measurement, a count (0 when not set).
- **Text**: a note.
- **Ontology term**: a term from a lookup table (the Allen mouse brain
  structures, the Harvard-Oxford atlases, FreeSurfer's tables…) or from a
  file: a plain list (one term a line, or `id` tab `name`), an OBO file, or
  JSON (a list of names, of `{id, name, parent}`, or a tree with
  `children`, as the Allen structure graph is). Type a few letters to find a
  term.

Lists and numbers are kept as Neuroglancer annotation properties (so
Neuroglancer's own selection panel shows them, and shaders can use them);
text and terms are kept by this plugin, in the link. The list of fields
says which. **Edit** renames a field or changes a list's values (each
annotation keeps its value by name; a field's kind cannot be changed);
**×** removes the field and its values, after asking.

## The annotation table

- Every annotation of the scene's local annotation layers: type, name,
  group, the fields' values, size (length, area or volume) and the number
  of comments. Choose one layer, or every layer.
- **Find**: type words found anywhere, or name a column: `celltype:basket`
  (contains), `celltype=basket` (is), `group=` (in no group), `diameter>10`,
  `size<2` (mm, mm² or mm³), `comments>0`, `-axon` (not), `note:"two
  words"`. A term is also found by the structures it is within: `region:cortex`
  finds every term under it.
- Click a heading to sort by it (again for the other way). Click a row to
  go to the annotation and select it.
- Beside the table, edit the selected annotation: its **name**, its **group**, its values, and its
  **comments** (++ctrl+enter++ adds one); **Go to**, **Delete**.
- ++ctrl++ + right-click an annotation in a view selects it in the table
  too. Pointing at one shows its group, values and latest comments beside
  the pointer.
- **Save CSV** writes the rows found, with coordinates and comments. Coordinates count in the image's own steps, which the last column (`steps`) states: `x 1 mm, y 1 mm, z 1.3 mm`.
  **Open CSV…** reads one back: rows naming an annotation of the scene update
  it, others are added (to the layer chosen, if theirs is not in the scene, or a
  new one if there is none);
  missing groups and fields are made. **Delete found…** deletes the
  annotations found (not track filtering's regions).
- Track filtering's regions show in the table too; set them in the
  Track filtering panel (here they can be gone to, commented and deleted).
- With no annotation yet, the table says so, with **Draw…**, which opens the
  Annotations panel.

Undo (++ctrl+z++) undoes each change. Groups, fields, values and comments
are the scene's: each scene has its own.

## An image inside a label

With a segmentation in the scene (an atlas in NIfTI or OME-Zarr, or a volume
painted in the [Segmentation](segmentation.md) panel), this card gives an
image's statistics inside one of its labels, as Freeview's label statistics.
Choose the **image**, the segmentation under **Label of**, and the label's
number, or press the target beside it to take the label at the views' position.
**Compute** gives the voxel count, volume (mm³), mean, standard deviation
(n − 1), minimum, maximum and median. The finest level of the image whose box
round the label fits the **memory** chosen is read (the result says which).
**Cancel** stops it. Results gather as cards; **Save as CSV** writes them,
**Clear** empties the list.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
