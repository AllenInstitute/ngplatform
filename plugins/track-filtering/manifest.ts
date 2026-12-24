/** The track filtering plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const FILTERING_PANEL = "trackFiltering.panel";
export const FILTERING_STATE_KEY = "trackFiltering";

export const TRACK_FILTERING_MANIFEST: Manifest = {
  id: "org.ngplatform.track-filtering",
  name: "Track filtering",
  version: "0.4.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Pick a bundle out of a tractogram by clicking it, and refine it with regions. Works on segments and annotations too.",
  guide: `Pick a tract out of a tractogram by pointing at it, and refine it until it is the one you mean. It works on Zarr Vectors streamlines (and .trk files opened from this computer), skeletons and points, on segmentations, and on annotation layers.

## Picking a bundle
- Press **Pick a bundle** in the Filtering panel (the Tools dock, under Vectors), then click a streamline in the 3-D view, or a place in a section. A small sphere goes there, and every streamline through it becomes a bundle: a layer of its own, in its own colour. The rest fades so that the bundle shows. Escape gives up; pressing the button again takes the views' centre.
- **Drag the sphere** in any view, or a knob on its edge to size it: the count and the bundle follow. A region also has a card over the view with its exact place and size, and the arrow keys and Alt+wheel move and size it.
- Each bundle has a row: its colour, whether it shows, its name (double-click to rename), **only this one**, delete, and how many streamlines it has, their share of all, and their mean length.
- **The rest** is shown, faint or hidden. **Colour** draws the bundles each in its own colour, or by direction.

## Refining it
- **Add** a Sphere, Box, Disk or **Label**, then click where it goes. A label is an area of a label image (an atlas, a segmentation), chosen by clicking it in a section. **Mask** takes a whole image: every voxel that is not 0, or at or above a value.
- Beside each region is what is asked of it: through it, not through it, an end in it, both ends in it, and so on. A choice that starts with *Or* is needed of one such region among several. The sentence above the regions reads the whole rule back.
- The arrow on a region's row opens its exact place and size. A disk is crossed, and can ask for an angle.
- **Measures**: a minimum and a maximum for what the file has for each streamline (length, FA…). **Stored groups**: keep or leave out the file's own groups.

## Saving
- **Save .trk** writes the streamlines, whole, as a TrackVis file. **Save list** writes their ids and measures as a .csv table.
- **Density map, files and jobs**: how many of the streamlines pass through each voxel, as an image layer and a NIfTI file; the same filter as a job on this computer, for a tractogram too large to save from the browser (with the runner paired in Settings → Compute); the groups written into a store opened from this computer.
- **Compare**: every bundle's count and one measure, side by side, and a table of all of them.

## What the count is
Every streamline in the file, tested along its whole length at the file's full detail. On a file with coarser levels a count from a sample comes first, and says "about … in a sample". Only the parts of the file a region touches are read, so a small region is quick in a large tractogram; one that covers the brain reads all of it. A mask or label is looked up at points at most half a voxel apart, so a streamline that only clips a voxel's corner can be missed. Mean lengths are measured along the streamlines, in mm.`,

  links: [
    { title: "zarr-vectors-tools (convert TRK, TRX, TCK and skeletons)", url: "https://github.com/AllenInstitute/zarr-vectors-tools" },
    { title: "This plugin's source", url: "https://github.com/AllenInstitute/ngplatform/tree/main/plugins/track-filtering" },
  ],
  license: "Apache-2.0",
  requires: { plugins: ["org.ngplatform.zarr-vectors"] },
  activation: ["onView:trackFiltering.panel", "onCommand:trackFiltering.pick", "onCommand:trackFiltering.sphereAtMouse", "onCommand:trackFiltering.boxAtMouse"],
  contributes: {
    panels: [{ id: FILTERING_PANEL, title: "Filtering", slot: "left", group: "Vectors", order: 40 }],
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
      { id: "trackFiltering.exportStatistics", title: "Save the table comparing every bundle, as .csv", group: "Filtering" },
    ],
    keybindings: [
      { key: "alt+shift+s", command: "trackFiltering.sphereAtMouse" },
      { key: "alt+shift+b", command: "trackFiltering.boxAtMouse" },
    ],
    appState: { key: FILTERING_STATE_KEY, version: 2 },
  },
};
