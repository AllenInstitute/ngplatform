/**
 * The object table's manifest: a row for each object of a layer (segments,
 * regions, cells, streamlines, neurons) or of a table opened from this
 * computer, linked to the views.  Its panel is ./panel.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const OBJECTS_PANEL = "objects.table";

export const OBJECT_TABLE_MANIFEST: Manifest = {
  id: "org.ngplatform.object-table",
  name: "Object table",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "A row for each object of a layer, or of your own CSV or Parquet table: measure their size, shape and brightness, find, sort and plot them, go to one, show only some, and colour them by any column.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: OBJECTS_PANEL, title: "Objects", slot: "bottom", order: 16, minSize: 320 }],
    appState: { key: "objects", version: 1 },
    commands: [{ id: "objects.show", title: "Show the object table", group: "Objects" }],
  },
};
