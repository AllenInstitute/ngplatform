/** The view aids' manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const VIEW_AIDS_STATE_KEY = "viewAids";

export const VIEW_AIDS_MANIFEST: Manifest = {
  id: "org.ngplatform.view-aids",
  name: "View aids",
  version: "0.2.0",
  kind: "tool",
  enabledByDefault: true,
  description: "In the 3-D view: a cube that turns it, views kept as pictures and played as a tour, labels with leader lines, and one switch for a clean view.",
  guide: `Finding your way in the 3-D view, and keeping the views you find, in every scene.

## The cube
In the 3-D view's top right, turned as the view is. **Drag it** to turn the view; **press a side, an edge or a corner** to look from there. Its sides are named by the data's (**R**ight/**L**eft, **A**nterior/**P**osterior, **S**uperior/**I**nferior) when the scene has x, y and z in micrometres or more: they are taken as pointing right, anterior and superior, which the data itself does not say. Else they are ±x, ±y and ±z. With the pointer on the cube, arrows round it turn the view by 90°, and the button in the corner straightens it to the nearest standard view.

## Keeping views
**Keep this view** (bottom left) keeps the position, zoom, turn and layout, with a picture. **Press a picture** to come back. Drag pictures to reorder them; double-click a name to rename it; the button on a picture (or a right press) replaces or deletes it.

**Play** goes through them in order as a tour, resting 2.5 s at each. **Pause**, or anything you do in the views, stops it where it is; Play goes on from there.

Which layers are shown is not part of a view, unless you ask on its menu: *Bring back the layers shown now, too*. Contrast, colours and chosen segments never are.

The views are in the scene: in its link, and undone with undo. Each picture makes the link about 3 to 5 kB longer.

## The View menu
**View**, bottom right of the 3-D view, holds its switches: this plugin's **Orientation cube**, **Labels** and **Graphics**, and other plugins'. **Graphics** off leaves the data alone: no axis lines, bounding box, scale bar, cube, pictures or tools' shapes; on puts back exactly what was shown.

## Labels
Every point annotation with a description, in the visible annotation layers, is named at the 3-D view's side with a thin line to its point. They are in captures and screenshots; the cube and the pictures are not. Points behind tissue are not greyed.

With reduced motion asked for in the system, views change at once instead of turning or flying.`,
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    commands: [
      { id: "viewAids.realign", title: "3-D view: straighten to the nearest standard view", group: "View" },
      { id: "viewAids.cube", title: "3-D view: show or hide the orientation cube", group: "View" },
      { id: "viewAids.labels", title: "3-D view: show or hide point labels", group: "View" },
      { id: "viewAids.graphics", title: "Hide or show graphics (axis lines, box, scale bar, aids)", group: "View" },
      { id: "viewAids.bookmark", title: "Keep this view (bookmark)", group: "Bookmarks" },
      { id: "viewAids.play", title: "Play the bookmarks as a tour, or pause", group: "Bookmarks" },
      { id: "viewAids.next", title: "Go to the next bookmark", group: "Bookmarks" },
      { id: "viewAids.previous", title: "Go to the previous bookmark", group: "Bookmarks" },
      { id: "viewAids.rename", title: "Rename a bookmark…", group: "Bookmarks" },
      { id: "viewAids.delete", title: "Delete a bookmark…", group: "Bookmarks" },
    ],
    appState: { key: VIEW_AIDS_STATE_KEY, version: 1 },
  },
};
