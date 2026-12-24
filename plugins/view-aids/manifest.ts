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
