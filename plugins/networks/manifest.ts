/** The Networks plugin's manifest: a network laid out by forces on the graphics card and shown beside the views.  Its panel is ./panel.ts, its picture ./view.ts. */
import type { Manifest } from "@ngplatform/sdk";

export const NETWORKS_PANEL = "networks.panel";

export const NETWORKS_MANIFEST: Manifest = {
  id: "org.ngplatform.networks",
  name: "Networks",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Lay out large networks by forces worked out on the graphics card, in 2-D or 3-D: colour, size and label points and links by any column, find and choose them, filter with charts and a timeline, and save the layout.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: NETWORKS_PANEL, title: "Networks", slot: "left", order: 46, minSize: 300 }],
    appState: { key: "networks", version: 1 },
    commands: [
      { id: "networks.show", title: "Show networks", group: "Networks" },
      { id: "networks.fit", title: "Fit the network in its view", group: "Networks" },
      { id: "networks.run", title: "Run or pause the network's layout", group: "Networks" },
    ],
  },
};
