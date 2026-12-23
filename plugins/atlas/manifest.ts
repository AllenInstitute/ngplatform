/**
 * The atlas plugin's manifest: a label image's regions as a tree, with
 * their volumes on the left and the right, linked both ways with the views,
 * and which of the app's tables fits an image without names.  Its code is
 * ./plugin.ts; the tree is ./hierarchy.ts, the match ./match.ts, the label
 * counts ./labels.ts (in a worker).
 */
import type { Manifest } from "@ngplatform/sdk";

export const ATLAS_PANEL = "atlas.panel";

export const ATLAS_MANIFEST: Manifest = {
  id: "org.ngplatform.atlas",
  name: "Atlas",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "A label image's regions as a tree (FreeSurfer, Schaefer, Allen CCF…): which table of names fits it, each region's volume on the left and the right, and the regions found from the views and the views from the regions.",
  guide: `The Atlas panel lists the regions of a segmentation layer (a label image: each voxel holds the number of its region), with their names and volumes, while the panel is open.

## Which atlas is this?
Shown for a layer without a table of names. A small level of the image is read, and its values compared with the tables that come with the app (FreeSurfer, Schaefer, Yeo, Harvard-Oxford). Nothing is applied by itself:
- **Use these names** gives the layer the table's names and colours (one undo step). The panel says how many of the image's values the table has, and how many left and right names lie on their own side of the image.
- When several tables fit, or one only has the same numbers (any list of 48 regions has the values 1 to 48), it says so. Point at a region you know in a view: each table shows what it calls it.
- The Allen Mouse CCFv3 table is compared only with **Download and compare**, as it comes from the Allen Institute.
- With no table the regions are listed by number, with their volumes.

**Names from** chooses a table yourself, or none.

## Regions
- Each row is a region with its volume, **left and right side by side** where the names say the side. In a wide enough panel **R − L** is their difference, in per cent of the mean of the two. The caret opens a region: a tissue's regions, or a region's left and right labels under the table's own names.
- **From the views**: point at a region and its name shows, its row (or the closest one open) marked; click it and the tree opens at it.
- **From the tree**: click a region and the views go to its voxel nearest its centre, a box showing how far it reaches on each side. **Both**, **Left** and **Right** choose the side.
- **Show only** hides the layer's other regions (double-click does it too); **Also show** adds the region to those shown; **Show all** brings them all back.
- **Find a region** by name, acronym or value.
- By keyboard: Up and Down move, Right and Left open and close, a letter jumps, Enter chooses.

## Volumes
A volume is a region's voxels times the size of one, as the image's file gives it, with everything under the region. The line under the list says which resolution level was counted: the finest of at most 64 million voxels, then a finer one when it can be read in about a minute. **Measure at the finest level** reads every voxel; its tip says about how long that takes. **Save CSV** writes every region.`,
  license: "Apache-2.0",
  permissions: { network: ["https://api.brain-map.org"] },
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: ATLAS_PANEL, title: "Atlas", slot: "left", group: "Labels", order: 85 }],
    appState: { key: "atlas", version: 1 },
  },
};
