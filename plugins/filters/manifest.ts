/**
 * The filters plugin's manifest: an image computed as it is viewed (a
 * pipeline of filters run by chunkmirage's browser engine), as another
 * layer.  Its panel is ./plugin.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const FILTERS_PANEL = "filters.panel";

export const FILTERS_MANIFEST: Manifest = {
  id: "org.ngplatform.filters",
  name: "Filters",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description:
    "Any image filtered as it is viewed (smoothed, sharpened, its edges or vessels found, its background evened out, a mask of its bright parts, or steps of one's own), chosen by a picture of what each does and compared before and after, run by chunkmirage's engine in the page as a layer of its own.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: FILTERS_PANEL, title: "Filters", slot: "left", group: "Images", order: 80 }],
    // The panel's image and steps, kept in the workspace and its link.
    appState: { key: "filters", version: 1 },
  },
};
