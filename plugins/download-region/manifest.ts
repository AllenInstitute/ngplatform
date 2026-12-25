/** Download region's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const DOWNLOAD_REGION_PANEL = "org.ngplatform.download-region.panel";
export const DOWNLOAD_REGION_STATE_KEY = "downloadRegion";

export const DOWNLOAD_REGION_MANIFEST: Manifest = {
  id: "org.ngplatform.download-region",
  name: "Download region",
  version: "0.1.0",
  kind: "tool",
  description: "Saves a piece of a large image, turned as a section is turned, at a voxel size you choose, as NIfTI or a TIFF stack.",
  license: "Apache-2.0",
  // From the start (only when it is on), to know which section was last used.
  activation: ["onStartup"],
  contributes: {
    commands: [
      { id: "downloadRegion.open", title: "Download region…", group: "Data", args: { type: "object", properties: { layer: { type: "string" } } } },
      { id: "downloadRegion.lineUp", title: "Download region: line the box up with the section", group: "Data" },
    ],
    datasetActions: [{ command: "downloadRegion.open", title: "Download region…", when: "selectedLayerType == image" }],
    panels: [{ id: DOWNLOAD_REGION_PANEL, title: "Download region", slot: "left", group: "Images", order: 80 }],
    appState: { key: DOWNLOAD_REGION_STATE_KEY, version: 1 },
  },
};
