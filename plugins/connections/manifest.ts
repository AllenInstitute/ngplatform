/**
 * Connections' manifest: matrices of how regions are connected, from
 * streamlines, time courses or a file; measures of the network they make;
 * and balls and sticks in the 3-D view.  Its panel is ./panel.ts, what is
 * read ./connecting.ts, the sums ./assign.ts, ./correlate.ts and ./measures.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const CONNECTIONS_PANEL = "connections.panel";

export const CONNECTIONS_MANIFEST: Manifest = {
  id: "org.ngplatform.connections",
  name: "Connections",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "How regions are connected: a matrix from streamlines, from time courses or from a file, measures of the network it makes, and balls and sticks in the 3-D view.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: CONNECTIONS_PANEL, title: "Connections", slot: "bottom", order: 19, minSize: 340 }],
    commands: [{ id: "connections.show", title: "Connections: a matrix between regions", group: "Objects" }],
  },
};
