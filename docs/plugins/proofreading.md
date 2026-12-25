# Proofreading

![Previewing a split: two places clicked, red and blue, and the side each supervoxel would fall on](../images/plugins/proofreading.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Proofreading** panel in the Tools section ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/proofreading)

Corrects a reconstruction in a Zarr Vectors store, alone or with other
people. Traced **skeletons** are edited a node at a time, as in CATMAID.
**Segments** made of supervoxels are merged and split, as in CAVE, which
the MICrONS and FlyWire projects use. Each edit is saved as it is made, with
who made it, and can be undone.

## Using it

1. The edits are kept by a small service beside the store, from
   zarr-vectors-tools. It needs a version newer than 0.3.0, which is not on
   PyPI yet: until then, install it from the zarr-vectors-tools repository. To
   try it on made-up data:

    ```bash
    pip install "zarr-vectors-tools[proofread]"
    zvtools proofread example trial
    zvtools proofread serve trial
    ```

    For your own data, run `zvtools proofread init` on the store first; the
    zarr-vectors-tools page *Proofread skeletons and segments* has the steps.

2. In the **Project** card, type the service's address (`http://localhost:8767`)
   and press **Connect**. A service for several people asks who you are: press
   **Sign in with …** if it takes accounts, or paste the token you were given.
   The sign-in is kept in this browser and never put in a link.
3. Choose the **Project**. Its layers, with the image if it has one, are added
   to the scene. The link keeps the project, so a colleague who opens it only
   has to sign in.
4. **Next task** goes to a place that needs a look. **History** lists
   everybody's edits. Undo one there, or your own last with **Ctrl+Z**.

A computer paired in Settings → Compute can run the service too. Start its
runner with `--service proofread='zvtools proofread serve FOLDER'`; it is then
listed in the Project card.

### Skeletons

**A click** sets what a click in a view does:

| Mode | A click |
|---|---|
| Off | is the viewer's, as usual |
| Select | picks a node, which you can then drag; on a skeleton, picks its nearest node |
| Add | puts a node in the section, joined to the selected one; on a node, goes on from that node |
| Trace | finds the way there from the selected node, along the branch in the image |
| Insert | puts a node on a link |
| Join | joins another skeleton, at that node, to the selected node |
| Synapse | puts a synapse there, linked to the selected node; on a node, links it to that synapse |

For the selected node, the panel sets the radius, the confidence and tags, and can cut
the skeleton above it, make it the root, delete it, or mark the way from
it to the root as reviewed. An **open end** is an end that nobody has marked
as a true one. **It ends here** marks it.

The same can be done from the keyboard, at the mouse, in any mode:

| Key | Does |
|---|---|
| Alt+A, Alt+I | Add a node; insert one on the nearest link |
| Alt+T | Find the way along the branch to the mouse |
| Alt+K, Alt+D | Keep the way found; drop it |
| Alt+Y | Put a synapse at the mouse |
| Alt+G, Alt+J | Select the nearest node; join the skeleton under the mouse |
| Alt+X, Alt+Backspace | Cut above the selected node; delete it |
| Alt+E | Mark the selected node as an end, or not |
| Alt+[, Alt+] | Go to the last branch; to the next branch or end |
| Alt+O, Alt+C | Go to the next open end; centre on the selected node |
| Ctrl+Z, Ctrl+Y | Undo; redo: your edits and the workspace's changes, whichever came last |

#### Trace along a branch

1. Select the node to go on from and choose **Trace**.
2. Click further along the same branch, a millimetre away if you like. The way
   found is drawn dashed, with its length.
3. Where it took a wrong turn, click the right branch there. The way then goes
   through your click.
4. **Keep** it (Alt+K). It becomes one edit, with a radius for each node, and
   one undo takes it back.

The way keeps to a branch as bright as the places you clicked. Another branch that
touches it can still lead it off, most of all one that looks the same. On
made-up images with noise, a way of 1.2 mm in voxels of 1 µm was right at once in
three of six. Where a neighbour came within 2 µm it took one or two more clicks, and where
one ran through the branch itself, four.

#### Widths from the image

**Radius from the image** measures the selected node, and **Read all widths from
the image** all of them, up to 5,000 nodes. A node where the image shows
no clear edge keeps the radius it had. In the same made-up images half the
radii were within 0.1 of a voxel.

#### Worth a look

This card lists places that are often mistakes, the most striking of each kind
first: sharp turns, a branch that comes back to itself, long jumps, and thin
bridges between two thick parts. Click one to go there. Tick it when it is
right, and nobody is shown it again: the node gets the tag `checked`.

#### Synapses

Select a node, choose **Synapse**, say whether the node is before or after it, and click
the place. While the panel says *Linking*, clicks on nodes of other skeletons link them to the
same synapse. **Done** ends that. The panel lists a node's synapses and the
skeletons on the other side.

#### SWC files and CATMAID

**Save as SWC** writes the skeleton in micrometres. **Add SWC files…** adds each
tree of a file as a new skeleton. Files that say no unit are read in the one
beside the button. `zvtools proofread export --swc` writes a whole
project, with tables of its synapses and tags, and `import-catmaid` copies one
from a CATMAID server.

### Segments

- **Merge**: click the two places that should be one segment, then **Merge the
  two**.
- **Split**: click places on one side (red), change group, and click the other
  side (blue). **Preview** colours each supervoxel by the side it would fall on.
  Add places until it is right, then **Split the segment**.
- **Path**: click two places to see how they are joined, and how far it is. In a
  wrong merger, the path runs through the wrong link.

Neuroglancer's own merge and multicut tools, in the layer's **Graph** tab,
work on the same project.

**When one supervoxel lies in two cells**, click it once for each side, in a
2-D section if you can. The panel then says that the supervoxel will be divided
between the two places, where it is narrowest. **Split the segment** does both. They are two edits in
the history, and each can be undone. This needs a project that keeps its edits apart
from its store (`zvtools proofread init --layered`).

**Show surfaces** appears when a project's surfaces were made beforehand
(`zvtools proofread mesh`). It adds a layer that reads them from their store, and
asks the service only for the pieces that edits changed. The segments' own
layer stays: only that one can colour the 2-D sections by segment.

### Releases

A release is a project as it was at one moment, in a folder that needs no service
(`zvtools proofread release`). Type the folder's address in the **Releases** card
and press **Open** to add its surfaces, supervoxels, skeletons and tables as
layers. This works without connecting to a service.

## Good to know

- Where a service asks for tokens, Neuroglancer can load its layers over
  **https** only. Over plain http, start the service with `--public`, which
  lets anyone look; edits still need a token. The panel says so when this is
  the reason that layers are empty.
- A project has one level of detail, since an edit would leave coarser ones out
  of date. When you have finished, `zvtools proofread export` writes a clean
  store to build a pyramid on.
- The plugin edits projects of this service. It does not connect to a CATMAID
  or CAVE server. `zvtools proofread import-cave` copies a box of a CAVE
  dataset to work on, and `send-cave` makes the edits there afterwards.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
