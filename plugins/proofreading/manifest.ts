/** The Proofreading plugin's manifest: read without loading its code. */
import type { Manifest } from "@ngplatform/sdk";

export const PROOFREADING_PANEL = "proofreading.panel";
/** Set while a skeleton project that may be edited is open. */
export const SKELETONS = "proofreading.skeletons";
/** Set while any project that may be edited is open. */
export const EDITING = "proofreading.editing";

/** What each command does to a skeleton, with its key. */
const SKELETON_COMMANDS: [string, string, string][] = [
  ["addHere", "Add a node at the mouse, joined to the selected one", "alt+a"],
  ["traceHere", "Find the way through the image from the selected node to the mouse", "alt+t"],
  ["keep", "Keep the path found", "alt+k"],
  ["drop", "Let go of the path found", "alt+d"],
  ["insertHere", "Insert a node at the mouse, on the nearest link", "alt+i"],
  ["selectHere", "Select the node nearest to the mouse", "alt+g"],
  ["joinHere", "Join the skeleton at the mouse to the selected node", "alt+j"],
  ["synapseHere", "Put a synapse at the mouse, or link the node there to the one just made", "alt+y"],
  ["split", "Cut the skeleton above the selected node", "alt+x"],
  ["remove", "Delete the selected node", "alt+backspace"],
  ["toggleEnd", "Mark the selected node as an end, or not", "alt+e"],
  ["back", "Go to the last branch, towards the root", "alt+["],
  ["branch", "Go to the next branch or end", "alt+]"],
  ["openEnd", "Go to the next open end", "alt+o"],
  ["centre", "Centre the views on the selected node", "alt+c"],
];

export const PROOFREADING_MANIFEST: Manifest = {
  id: "org.ngplatform.proofreading",
  name: "Proofreading",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Corrects skeletons and segmentations with other people: trace skeletons along a branch from the image, join and cut them, and mark synapses, as in CATMAID; merge and split segments, as in the MICrONS project's CAVE. Edits are kept by a service beside the Zarr Vectors store.",
  license: "Apache-2.0",
  links: [
    { title: "CATMAID", url: "https://catmaid.org" },
    { title: "CAVE", url: "https://caveconnectome.github.io/CAVEclient/" },
  ],
  requires: { plugins: ["org.ngplatform.zarr-vectors"] },
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: PROOFREADING_PANEL, title: "Proofreading", slot: "left", group: "Vectors", order: 45 }],
    contextKeys: [EDITING, SKELETONS],
    appState: { key: "proofreading", version: 1 },
    commands: [
      { id: "proofreading.undo", title: "Undo the last change or proofreading edit", group: "Proofreading", when: EDITING },
      { id: "proofreading.redo", title: "Redo the change or proofreading edit undone", group: "Proofreading", when: EDITING },
      { id: "proofreading.nextTask", title: "Next proofreading task", group: "Proofreading", when: EDITING },
      ...SKELETON_COMMANDS.map(([id, title]) => ({ id: `proofreading.${id}`, title, group: "Proofreading", when: SKELETONS })),
    ],
    keybindings: [
      // One history with the workspace's, as in Segmentation.
      { key: "mod+z", command: "proofreading.undo", when: EDITING },
      { key: "mod+y", command: "proofreading.redo", when: EDITING },
      { key: "mod+shift+z", command: "proofreading.redo", when: EDITING },
      ...SKELETON_COMMANDS.map(([id, , key]) => ({ key, command: `proofreading.${id}`, when: SKELETONS })),
    ],
  },
};
