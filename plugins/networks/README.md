# Networks

A network laid out by forces on the graphics card and drawn beside the views.

| File | What it does |
|---|---|
| `manifest.ts`, `guide.ts` | What the Plugins panel shows |
| `network.ts` | A network from tables: whose columns are the ends, the pairs, what is counted, where points start. Pure |
| `files.ts` | Tables from files: CSV, TSV, Parquet, Arrow, JSON, JSON lines, GraphML |
| `store_worker.ts`, `store_client.ts` | A network from one level of a Zarr Vectors store |
| `simulation.ts` | The forces and the moves, in WebGL2 |
| `drawing.ts`, `camera.ts` | Points, links, arrows and pictures, straight from the texture the positions are in; what is under the mouse |
| `look.ts` | What the link keeps, and the colours, sizes and states it makes. Pure |
| `model.ts` | What is open, found and chosen; between the files, the picture and the panel |
| `view.ts` | The canvas, the mouse and keys, labels |
| `panel.ts`, `timeline.ts`, `save.ts`, `style.ts` | The controls, a column played through, files written |

The code is our own. The list of what such a tool should do was drawn up from the public documentation of Cosmograph, whose
library may not be used commercially (CC-BY-NC-4.0): nothing of it is used or copied here. Of its functions, those that need its
servers are left out (accounts, sharing in their cloud, discussions, the AI assistant), and so is SQL: the search is the object table's.

## The forces
Positions never leave the card while a layout runs. Up to 1,024 points, repulsion is the sum over every pair. Beyond that a step is: how
far the points reach, found in one draw; every point added into a pyramid of grids over that, in one draw; every link's
pull added into a texture with a texel a point; then one pass that moves the points. A point is pushed by far points as whole cells,
each distance once (the cells its parent's neighbours hold that are not its own neighbours), so a step costs about 27 (2-D) or 189 (3-D)
reads a point for each of the grid's levels, however many points there are. The grid stops at 2,048 cells a side in 2-D and 128 in 3-D:
where many points are in one cell of the finest, they push as a disc or ball of that size.

Checked against an exact sum over all pairs of 3,000 points, drawn in software (rms error over the rms force):

| | 2-D | 3-D |
|---|---|---|
| Spread evenly over the space | 0.3 % | 1.0 % |
| One round cloud, a thirtieth of the space across | 0.8 % | 1.7 % |
| The same, with five points far away | 1.0 % | 1.9 % |
| In five heaps | 5.6 % | 6.0 % |

Springs, gravity and the pull into groups are exact to within the card's rounding. Parting overlapping points gives what looking at every
pair does, for 700 circles in 2-D and 400 balls in 3-D. The speed on a graphics card has not been measured yet.

Tests: `npx vitest run plugins/networks`. They cover what is pure; the forces and the drawing need WebGL2 and are checked in a browser.
