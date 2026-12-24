/**
 * The collections plugin's manifest: OME-Zarr collections (RFC-8, draft),
 * their members, coordinate systems and transforms, and a scene of them.
 * Its code is ./plugin.ts and ./collection.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const COLLECTIONS_PANEL = "collections.panel";
/** The kind of a collection's tab (a scene). */
export const COLLECTION_KIND = "collection";
/** Opens the sheet that adds a collection's tab (the scene bar's Add collection tab runs it). */
export const ADD_COLLECTION = "collections.add";

export const COLLECTIONS_MANIFEST: Manifest = {
  id: "org.ngplatform.collections",
  name: "OME Collections",
  version: "0.3.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Keeps images and labels together with where each lies, as OME-Zarr collections (RFC-8, draft): make one of the scene's images, or open one, see how its images are joined, change it and save it.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    commands: [{ id: ADD_COLLECTION, title: "Add a collection…", group: "Collections" }],
    panels: [{ id: COLLECTIONS_PANEL, title: "Collection", slot: "left", group: "Space", order: 75 }],
    sceneKinds: [{ kind: COLLECTION_KIND, title: "Collection", panel: COLLECTIONS_PANEL, add: { title: "Add collection", command: ADD_COLLECTION } }],
    appState: { key: "collections", version: 1 },
  },
};
