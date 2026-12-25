# Object table

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Objects** tab of the Activity dock ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/object-table)

A row for each object: segments, regions, cells, streamlines, neurons. The table is in the **Activity** dock, under **Objects**.

## Which table
- **A layer's own.** Many segmentations and Zarr Vectors stores carry values for their objects (volume, type, names). Choose the layer at the left of the bar.
- **Yours.** Press **Open a table…** and choose a CSV or Parquet file with a row for each object. One column has to hold the object's number in the layer (`label`, `segment_id`, `id`…). The layer's own columns are added beside yours. The file stays on this computer: it is not in the link, and whoever opens the link is asked for it.

## Measuring
**Measure…** makes a table of every object of a segmentation, painted ones too, with an image's brightness in each if you choose one. (Labels that opened as an image become a segmentation by **Show as labels** in the **⋯** menu under **Layers**.)
- **Size, surface, roundness, three axes, thickness.** Surfaces of balls read about 1 % large and those of boxes about 2 % small (small boxes more). Roundness is 1 for a ball and 0.81 for a cube. Thickness is the largest ball that fits, to one or two voxels; it is measured when you choose **Thickness up to**, and objects thicker than that have none.
- **Mean, SD, smallest, largest, range, sum** of the image's values, as FreeSurfer's `mri_segstats` gives them. The image's nearest voxel is taken where the two differ in size.
- **at edge** is 1 where an object reaches the image's edge and may go on beyond it.

The page reads up to 512 million voxels, the finest level that fits. For larger ones, and for 95 texture features (IBSI), use the block runner in Python, then open its table here:

```
import blockrunner as br
br.describe_objects("cells.ome.zarr", "shapes.csv", image="brain.ome.zarr").run()
br.texture_objects("cells.ome.zarr", "brain.ome.zarr", "texture.csv", largest=60).run()
```

Both give the same numbers. A link holds how the objects were measured, not the numbers; whoever opens it can measure them again.

## Classes by example
**Class by example…** sorts the objects into classes of your own from a few that you point at. The table needs columns of numbers: press **Measure…** first if it has none.
- Name the classes, choose one, and click a few objects of it: in the views, or under **Example** in the rows. A click on the same object again takes it back. In the rows, the keys 1 to 9 give the marked object a class.
- As soon as two classes have an example, a random forest learns from the numbers, and every object has a **Class** and how **Sure** it is. The views show the classes' colours.
- **Least sure first** puts those worth an example at the top.
- The score is of your examples, each judged by the trees that had not seen it. It holds for the other objects only if the examples are like them: choose them from all over the image.
- Where an object is (x, y, z) is not learnt from. Leave out other columns under **Learns from**.

The classes are columns like any other: find, plot, colour and save them. The link holds your examples, not the answer, which is learnt again.

## Finding
Type in the box: any word, or a column's name with a condition. Every word has to hold.
- `basket`: the word anywhere in the row's text
- `size>200`, `size<=1e3`: numbers
- `type=basket`, `type:bask`: the text is this, or holds this. `type=` finds the rows without one
- `-basket`: rows that do not match
- `"layer 4"`: words with a space between them

Names of columns are written without spaces and in any case, and their unit can be left out. Click a column's title to sort by it.

## In the views
- **Click a row** to light its object up and go to it. The table needs x, y and z columns for that, or the layer a mesh. If the table does not say what its positions count, say it at the right.
- **Show only these** hides every other object.
- **Colour by** gives each object the colour of its value. The layer's own colours come back when you choose them. The link stays short: it holds the column's name, not the colours.
- The object under the mouse is named at the right of the bar.

## Plots
At the right: one column's spread, two columns against each other, or a column for each name of another (for this the table needs a column of text, such as a type). Drag across a plot to keep a range, or click a name to keep it. What is kept is listed above the plot; click it to let go.

The summary under a plot is of the objects found. Its middle half runs from the first to the third quarter of them.

## Saving
**Save CSV** writes the rows found, in the order shown, with every column in full, and a record of what was asked beside it.
