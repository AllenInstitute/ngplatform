/** The Annotations plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Draw in the views, and read what you drew: its size, and the image's values at it. Everything is in the **Annotations** panel, with an **Annotation table** in the Activity dock for many. Label volumes painted by hand are in the **Segmentation** panel (the Segmentation plugin).

## Draw
Press a tool, or its key, then **click** in the views (dragging still moves them; Ctrl+click works too). The size shows beside the pointer as you draw. The tool stays on for the next one until **Esc**.
- **Point** (P): each click is one.
- **Line** (L): its two ends. **Polyline** (Y): click along it; a double-click or Enter ends it, Backspace takes back a click.
- **Angle** (G): three clicks, along one side, the corner, along the other side. It is kept as a polyline of three points: any of those has its angle. For the angle **between two lines**, select one and choose the other under **Angle to**.
- **Box** (B): two opposite corners. **Ellipsoid** (O): its middle, then a corner of the box round it. Clicked in one section they are flat (an area): type a depth in the panel, or click the second place in another section, for a volume.
- **Label** (T): click what to name, then type: a pin, a thin line and the name, for figures. Drag a label to move it, by its corner to resize it; double-click puts it back.

The first shape makes an annotation layer by itself, kept in the link.

## The list, and the one selected
What is drawn is listed newest first, with its size; press one to go to it. Below the list is everything about the one selected:
- its **name**, its length, area or volume, and a box's or ellipsoid's **sides**, which can be typed (a depth typed for a flat one makes it three-dimensional);
- the **image** at it: the value at a point; the profile along a line, as a plot (point at it to see the place in the views); the mean, SD, range and median inside a box or ellipsoid. The level read is chosen by size and shown: **Read at** changes it;
- its group and values, if the layer has them, a **label** in the views, and **comments**.

**Save CSV** writes every annotation (the measurements, with the angles, are the command "Save measurements as CSV"), **Open CSV…** reads them back, **Save statistics** writes the image's statistics inside every box and ellipsoid.

## Layers, groups and fields
In a card below: the **layer** new shapes go to; **groups**, named and nested, shown or hidden and coloured; and **fields**, values each annotation has: a list of values (cell types, say), a number, text, or an ontology term (from a lookup table such as the Allen structures, or a list, OBO or JSON file).

## An image inside a label
With an atlas, or a volume painted in Segmentation, in the scene: an image's statistics inside one of its labels, by number, or the label at the views' position. The finest level that fits the memory chosen is read. **Save as CSV** writes the results.

## Annotation table
Every annotation of the scene: sort by a heading, press a row to go to it, edit it beside the table.
- **Find**: words anywhere, or \`column:text\`, \`column=text\` (\`group=\` for none), \`column>n\`, \`-word\`; a column is its title without spaces (\`celltype:basket\`, \`size>2\`). A term is also found by the structures it is within.
- **Save CSV** writes the rows found; **Open CSV…** updates the annotations a CSV names and adds the others.
`;
