/** The track filtering plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const FILTERING_PANEL = "trackFiltering.panel";
export const TRACTS_PANEL = "trackFiltering.tracts";
export const FILTERING_STATE_KEY = "trackFiltering";

export const TRACK_FILTERING_MANIFEST: Manifest = {
  id: "org.ngplatform.track-filtering",
  name: "Track filtering",
  version: "0.5.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Pick a bundle out of a tractogram by clicking it, and refine it with regions. Works on segments and annotations too.",

  links: [
    { title: "zarr-vectors-tools (convert TRK, TRX, TCK and skeletons)", url: "https://github.com/AllenInstitute/zarr-vectors-tools" },
    { title: "This plugin's source", url: "https://github.com/AllenInstitute/ngplatform/tree/main/plugins/track-filtering" },
  ],
  license: "Apache-2.0",
  requires: { plugins: ["org.ngplatform.zarr-vectors"] },
  activation: ["onView:trackFiltering.panel", "onView:trackFiltering.tracts", "onCommand:trackFiltering.tracts", "onCommand:trackFiltering.pick", "onCommand:trackFiltering.sphereAtMouse", "onCommand:trackFiltering.boxAtMouse"],
  contributes: {
    panels: [
      { id: FILTERING_PANEL, title: "Filtering", slot: "left", group: "Vectors", order: 40 },
      { id: TRACTS_PANEL, title: "Tract values", slot: "bottom", order: 18, minSize: 320 },
    ],
    commands: [
      { id: "trackFiltering.show", title: "Show the bundles", group: "Filtering" },
      { id: "trackFiltering.pick", title: "Pick a bundle: click a streamline, or a place in a section", group: "Filtering" },
      { id: "trackFiltering.newGroup", title: "New empty bundle (or group)", group: "Filtering" },
      { id: "trackFiltering.addSphere", title: "Add a sphere where you are looking, to the bundle being edited", group: "Filtering" },
      { id: "trackFiltering.addBox", title: "Add a box where you are looking, to the bundle being edited", group: "Filtering" },
      { id: "trackFiltering.sphereAtMouse", title: "Add a sphere at the mouse, to the bundle being edited or a new one", group: "Filtering" },
      { id: "trackFiltering.boxAtMouse", title: "Add a box at the mouse, to the bundle being edited or a new one", group: "Filtering" },
      { id: "trackFiltering.exportCsv", title: "Save the edited bundle's list as .csv", group: "Filtering" },
      { id: "trackFiltering.saveTrk", title: "Save the edited bundle's streamlines as .trk", group: "Filtering" },
      { id: "trackFiltering.densityMap", title: "Make a density map of the edited bundle", group: "Filtering" },
      { id: "trackFiltering.runOnComputer", title: "Filter the edited bundle on this computer (a job writing a .trk, store or density map)", group: "Filtering" },
      { id: "trackFiltering.tracts", title: "Values along bundles, clusters, and two bundles compared", group: "Filtering" },
      { id: "trackFiltering.exportStatistics", title: "Save the table comparing every bundle, as .csv", group: "Filtering" },
    ],
    keybindings: [
      { key: "alt+shift+s", command: "trackFiltering.sphereAtMouse" },
      { key: "alt+shift+b", command: "trackFiltering.boxAtMouse" },
    ],
    appState: { key: FILTERING_STATE_KEY, version: 2 },
  },
};
