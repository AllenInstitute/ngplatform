/** The Proofreading plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Corrects a reconstruction, alone or with other people. Every edit is saved as it is made, with who made it, and can be undone.

## The service
Edits are kept by a small service, \`zvtools proofread\`, from zarr-vectors-tools. It is the only writer of the store. To try it, with a zarr-vectors-tools newer than 0.3.0 (the first to have the service; not on PyPI yet, so from its repository until then):

\`\`\`
pip install "zarr-vectors-tools[proofread]"
zvtools proofread example trial
zvtools proofread serve trial
\`\`\`

then **Connect** to \`http://localhost:8767\`. A computer paired in Settings → Compute can run it too, and is then listed in the panel. A service for several people gives each a token, asked for when you connect.

## Skeletons
**A click** says what a click in a view does. **Select** picks a node, which can then be dragged; **Add** puts a node in the section, joined to the selected one; **Insert** puts one on a link; **Join** joins another skeleton to the selected node. The panel changes the selected node's radius, confidence and tags, cuts above it, and marks the way to the root as reviewed. An **open end** is one not yet marked as a true end: Alt+O goes through them.

**Trace** finds the way along a branch from the image. Select the node to go on from, choose **Trace** and click further along the same branch, a millimetre away if you like. The way found is dashed until you keep it (Alt+K) or drop it (Alt+D). Where it took a wrong turn, click the right branch there: the way then goes through your click. Two branches that touch and look alike may need several clicks. What you keep is one edit, with a radius for each node.

**Widths** are read from the image too: for one node with **Radius from the image**, or for all with **Read all widths from the image**, up to 5,000 nodes at once. A node where the image shows no clear edge keeps the radius it had.

**Worth a look** lists places in the skeleton that are often mistakes: sharp turns, a branch that comes back to itself, long jumps, and thin bridges between two thick parts. Click one to go there, and tick it when it is right.

**Synapse** puts a synapse where you click and links the selected node to it. Then click nodes of other skeletons to link them to the same synapse. The panel lists a node's synapses and the skeletons on the other side.

**Save as SWC** writes the skeleton to a file that most programs for neurons read. **Add SWC files…** adds each tree of a file as a new skeleton. A whole CATMAID project can be copied with \`zvtools proofread import-catmaid\`.

## Segments
**Merge**: click the two places that should be one segment. **Split**: click places on one side (red), change group, click the other (blue); **Preview** shows which side each supervoxel would fall on. **Path** shows how two places are joined, which finds the wrong link in a merger. If one supervoxel lies in two cells, click it on both sides: it is divided where it is narrowest. **Show surfaces** draws surfaces made beforehand. Neuroglancer's own merge and multicut tools, in the layer's Graph tab, work on the same service.

## Tasks and history
**Next task** gives you a place that needs a look and goes there. **History** lists everyone's edits; one can be undone on its own while nothing later changed the same objects.

## Releases
A release is a project at one moment, in a folder that needs no service. Give its address in **Releases** to add its layers.`;
