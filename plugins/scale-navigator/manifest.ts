/** The scale navigator's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const SCALE_NAVIGATOR_STATE_KEY = "scaleNavigator";

export const SCALE_NAVIGATOR_MANIFEST: Manifest = {
  id: "org.ngplatform.scale-navigator",
  name: "Scale navigator",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: true,
  description: "Shows where you are in a large image and how far you are zoomed in: a map of the whole in the corner of a view. For images inside one another (a HiP-CT overview and its zooms), boxes where they lie and steps between them.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    commands: [
      { id: "scaleNavigator.coarser", title: "Go to the coarser layer of the hierarchy", group: "View" },
      { id: "scaleNavigator.finer", title: "Go to a finer layer of the hierarchy", group: "View" },
      { id: "scaleNavigator.frame", title: "Frame the selected layer", group: "View" },
      { id: "scaleNavigator.full", title: "Zoom to full resolution", group: "View" },
      { id: "scaleNavigator.boxes", title: "Show or hide zoom boxes", group: "View" },
      { id: "scaleNavigator.map", title: "Show or hide the map of the whole image", group: "View" },
    ],
    keybindings: [
      { key: "alt+arrowup", command: "scaleNavigator.coarser" },
      { key: "alt+arrowdown", command: "scaleNavigator.finer" },
    ],
    appState: { key: SCALE_NAVIGATOR_STATE_KEY, version: 1 },
  },
};
