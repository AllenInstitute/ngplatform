# Networks

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Networks** panel at the left ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/networks)

Points and the links between them: a connectome, cells that touch, papers that cite each other. The network is laid out by forces, worked out on your graphics card, and shown beside the views. The controls are in the panel **Networks**.

## Opening one
Press **Open files…** or drop files on the panel. Files stay on this computer.
- **A table of links**: a row for each link, with a column for each end (`source` and `target`, `from` and `to`, `pre` and `post`…). CSV, TSV, Parquet or Arrow (Feather).
- **And a table of points**, if you have one: a row for each point, with its name and whatever else you know of it. Open both together, or add it later with **Add a table…**
- **A graph file**: GraphML; JSON with `nodes` and `links` (or `edges`), as d3, networkx and Cytoscape write it; or a JSON object on each line.
- **Points alone, with x and y (and z)**: an embedding, such as UMAP. The points stay where the table says.
- **From a layer**: a Zarr Vectors layer of the scene. Its points start where they are in the layer, with their values. A store with several levels opens at the finest one of at most 2 million points; choose another under **Level**.

If the wrong columns were taken for the ends or the names, choose them under **Network**.

## The layout
Every point pushes the others away, every link pulls its two ends together, and the forces fade until the layout settles.
- **Run**, **Pause**, **One step**, **Start again**. Space, in the view, runs and pauses.
- **Drawn in** 2-D or 3-D; changing it keeps the layout so far.
- **Repulsion**, **Links pull**, **Link length**, **Gravity**: change them while it runs. The same settings suit small networks and large ones. Low repulsion and short links make tight groups.
- **Groups** draws the points with one value of a column together.
- **More forces**: **Keep apart** stops points from overlapping, **Length by** gives each link a length of its own from a column, and **Settles after** says how long the forces last.
- Drag a point to move it. Its neighbours follow and it settles again; while the layout is paused, only that point moves and it stays there. **Hold chosen** keeps points where they are while the rest move.
- In 2-D, hold the right button to push points away from the mouse.

Up to 1,024 points, every pair is counted. Beyond that, repulsion is worked out from groups of points: 0.3 to 2 % off where they are spread out, and about 6 % where they are heaped up. The picture is a way to see structure: distances in it are not measurements.

## Moving about
Drag to move (in 3-D, to turn; with the right button, to move), scroll to come closer, double-click a point to go to it. **F** fits the whole in the view, **+** and **-** come closer and go further, and the arrows move or turn. **Full screen** and **Hide** are in the corner of the picture.

## Looks
Colour, size, shape and label points by any column; colour and widen links likewise. A column of colours (`#ff8800`) is used as it is, and one of picture addresses can be shown in place of the points. Links can be curved, dashed, faded when long, shaded between their ends' colours, or have arrows. Counted for you: each point's **links**, **links in**, **links out**, and which connected **part** it is in (0 is the largest).

## Finding and choosing
- Type a word, or a condition on a column: `links>20`, `group=A`, `-basket`. Every word has to hold.
- Click a point to choose it and its neighbours, or a link to choose its ends. Ctrl-click adds. **Box** and **Lasso** choose with a drag; so does Shift-drag. Escape clears.
- What is not found or chosen is faint, or not drawn with **Hide the others**.

## Charts and timeline
Add a chart of any column of the points or the links. Drag across it, or click a name, to show only those; every chart follows. **Play** moves the chosen range along the column, for a year or a day number.

## Saving
A picture (PNG), the points shown with their places (CSV), or the whole (GraphML). **Add to the scene** makes a Zarr Vectors layer of the layout, one unit of it as one micrometre.

A shared link keeps the settings and the files' names, not the network. Whoever opens it is asked for the files. A network from a layer opens by itself.

## How large
All positions and links have to be in the graphics card's memory at once: about 300 bytes a point and 30 a link. How many points move smoothly depends on the card. For a store too large for it, read a coarser level.
