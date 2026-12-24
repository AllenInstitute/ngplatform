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
