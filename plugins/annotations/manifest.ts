/**
 * The Annotations plugin's manifest: shapes and labels drawn in the views,
 * in one panel: each with its size, an image's values at it, its group,
 * values and comments; and the annotation table in the bottom dock.  Label
 * volumes drawn by hand are the Segmentation plugin (../segmentation/).
 *
 * It was the Labels plugin: its id, its panel's id and its state's key are
 * unchanged, so links and docked panels from then still open.
 */
import type { Manifest } from "@ngplatform/sdk";
import { TOOLS } from "./tools.js";

/** The panel (its id from when it held only labels). */
export const ANNOTATIONS_PANEL = "annotations.labels";

/** The annotation table, in the Activity dock. */
export const TABLE_PANEL = "annotations.table";

/** Set while the panel is in sight. */
export const SHOWN = "annotations.shown";

/** Set while a shape is begun. */
export const DRAFTING = "annotations.drafting";

export const ANNOTATIONS_MANIFEST: Manifest = {
  id: "org.ngplatform.annotations",
  name: "Annotations",
  version: "0.4.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Draw points, lines, boxes, ellipsoids and labels in the views; read their size and the image at them; name, group and comment them, in a list or a table.",
  guide: `Draw in the views, and read what you drew: its size, and the image's values at it. Everything is in the **Annotations** panel, with an **Annotation table** in the Activity dock for many. Label volumes painted by hand are in the **Segmentation** panel (the Segmentation plugin).

## Draw
Press a tool, or its key, then **click** in the views (dragging still moves them; Ctrl+click works too). The size shows beside the pointer as you draw. The tool stays on for the next one until **Esc**.
- **Point** (P): each click is one.
- **Line** (L): its two ends. **Polyline** (Y): click along it; a double-click or Enter ends it, Backspace takes back a click.
- **Box** (B): two opposite corners. **Ellipsoid** (O): its middle, then a corner of the box round it. Clicked in one section they are flat (an area): type a depth in the panel, or click the second place in another section, for a volume.
- **Label** (T): click what to name, then type: a pin, a thin line and the name, for figures. Drag a label to move it, by its corner to resize it; double-click puts it back.

The first shape makes an annotation layer by itself, kept in the link.

## The list, and the one selected
What is drawn is listed newest first, with its size; press one to go to it. Below the list is everything about the one selected:
- its **name**, its length, area or volume, and a box's or ellipsoid's **sides**, which can be typed (a depth typed for a flat one makes it three-dimensional);
- the **image** at it: the value at a point; the profile along a line, as a plot (point at it to see the place in the views); the mean, SD, range and median inside a box or ellipsoid. The level read is chosen by size and shown: **Read at** changes it;
- its group and values, if the layer has them, a **label** in the views, and **comments**.

**Save CSV** writes every annotation, **Open CSV…** reads them back, **Save statistics** writes the image's statistics inside every box and ellipsoid.

## Layers, groups and fields
In a card below: the **layer** new shapes go to; **groups**, named and nested, shown or hidden and coloured; and **fields**, values each annotation has: a list of values (cell types, say), a number, text, or an ontology term (from a lookup table such as the Allen structures, or a list, OBO or JSON file).

## An image inside a label
With an atlas, or a volume painted in Segmentation, in the scene: an image's statistics inside one of its labels, by number, or the label at the views' position. The finest level that fits the memory chosen is read. **Save as CSV** writes the results.

## Annotation table
Every annotation of the scene: sort by a heading, press a row to go to it, edit it beside the table.
- **Find**: words anywhere, or \`column:text\`, \`column=text\` (\`group=\` for none), \`column>n\`, \`-word\`; a column is its title without spaces (\`celltype:basket\`, \`size>2\`). A term is also found by the structures it is within.
- **Save CSV** writes the rows found; **Open CSV…** updates the annotations a CSV names and adds the others.
`,
  links: [
    { title: "WebKnossos skeleton annotation: trees, groups, comments", url: "https://docs.webknossos.org/webknossos/skeleton_annotation/index.html" },
    { title: "Neuroglass (annotation table, values from ontologies)", url: "https://www.neuroglass.com/" },
  ],
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [
      { id: ANNOTATIONS_PANEL, title: "Annotations", slot: "left", group: "Labels", order: 60 },
      { id: TABLE_PANEL, title: "Annotation table", slot: "bottom", order: 15, minSize: 300 },
    ],
    appState: { key: "labels", version: 1 },
    // (The last is Segmentation's: read here, for the keys the two share.)
    contextKeys: [SHOWN, DRAFTING, "segmentation.editing"],
    commands: [
      { id: "annotations.tool", title: "Drawing tool", group: "Annotations", args: { type: "object", properties: { tool: { type: "string", enum: TOOLS.map((t) => t.id) } }, required: ["tool"] } },
      { id: "annotations.takeBack", title: "Take back the last click of the shape being drawn", group: "Annotations", when: DRAFTING },
      { id: "annotations.exportMeasurements", title: "Save measurements as CSV", group: "Annotations" },
      { id: "annotations.exportStatistics", title: "Save an image's statistics inside every box and ellipsoid as CSV", group: "Annotations" },
      { id: "annotations.showTable", title: "Show the annotation table", group: "Annotations" },
    ],
    // While the panel is in sight. The line's and the box's keys are Segmentation's while it paints.
    keybindings: [
      ...TOOLS.map((t) => ({ key: t.key, command: "annotations.tool", args: { tool: t.id }, when: t.id === "line" || t.id === "box" ? `${SHOWN} && !segmentation.editing` : SHOWN })),
      { key: "mod+z", command: "annotations.takeBack", when: DRAFTING },
    ],
  },
};
