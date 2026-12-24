# Object table

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Objects** tab of the Activity dock ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/object-table)

A row for each object: segments, regions, cells, streamlines, neurons. The table is in the **Activity** dock, under **Objects**.

## Which table
- **A layer's own.** Many segmentations and Zarr Vectors stores carry values for their objects (volume, type, names). Choose the layer at the left of the bar.
- **Yours.** Press **Open a table…** and choose a CSV or Parquet file with a row for each object. One column has to hold the object's number in the layer (`label`, `segment_id`, `id`…). The layer's own columns are added beside yours. The file stays on this computer: it is not in the link, and whoever opens the link is asked for it.

## Finding
Type in the box: any word, or a column's name with a condition. Every word has to hold.
- `basket`: the word anywhere in the row's text
- `volume>200`, `volume<=1e3`: numbers
- `type=basket`, `type:bask`: the text is this, or holds this. `type=` finds the rows without one
- `-basket`: rows that do not match
- `"layer 4"`: words with a space between them

Names of columns are written without spaces and in any case. Click a column's title to sort by it.

## In the views
- **Click a row** to light its object up and go to it. The table needs x, y and z columns for that, or the layer a mesh. If the table does not say what its positions count, say it at the right.
- **Show only these** hides every other object.
- **Colour by** gives each object the colour of its value. The layer's own colours come back when you choose them. The link stays short: it holds the column's name, not the colours.
- The object under the mouse is named at the right of the bar.

## Plots
At the right: one column's spread, two columns against each other, or a column for each name of another. Drag across a plot to keep a range, or click a name to keep it. What is kept is listed above the plot; click it to let go.

The summary under a plot is of the objects found. Its middle half runs from the first to the third quarter of them.

## Saving
**Save CSV** writes the rows found, in the order shown, with every column in full, and a record of what was asked beside it.
