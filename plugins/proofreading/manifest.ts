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
  ["insertHere", "Insert a node at the mouse, on the nearest link", "alt+i"],
  ["selectHere", "Select the node nearest to the mouse", "alt+g"],
  ["joinHere", "Join the skeleton at the mouse to the selected node", "alt+j"],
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
  description: "Corrects skeletons and segmentations with other people: trace, join and cut skeletons a node at a time, as in CATMAID; merge and split segments, as in the MICrONS project's CAVE. Edits are kept by a service beside the Zarr Vectors store.",
  guide: `Corrects a reconstruction, alone or with other people. Every edit is saved as it is made, with who made it, and can be undone.

## The service
Edits are kept by a small service, \`zvtools proofread\`, from zarr-vectors-tools. It is the only writer of the store. To try it:

\`\`\`
pip install "zarr-vectors-tools[proofread]"
zvtools proofread example trial
zvtools proofread serve trial
\`\`\`

then **Connect** to \`http://localhost:8767\`. A computer paired in Settings → Compute can run it too, and is then listed in the panel. A service for several people gives each a token, asked for when you connect.

## Skeletons
**A click** says what a click in a view does. **Select** picks a node, which can then be dragged; **Add** puts a node in the section, joined to the selected one; **Insert** puts one on a link; **Join** joins another skeleton to the selected node. The panel changes the selected node's radius, confidence and tags, cuts above it, and marks the way to the root as reviewed. An **open end** is one not yet marked as a true end: Alt+O goes through them.

## Segments
**Merge**: click the two places that should be one segment. **Split**: click places on one side (red), change group, click the other (blue); **Preview** shows which side each supervoxel would fall on. **Path** shows how two places are joined, which finds the wrong link in a merger. If one supervoxel lies in two cells, click it on both sides: it is divided where it is narrowest. **Show surfaces** draws surfaces made beforehand. Neuroglancer's own merge and multicut tools, in the layer's Graph tab, work on the same service.

## Tasks and history
**Next task** gives you a place that needs a look and goes there. **History** lists everyone's edits; one can be undone on its own while nothing later changed the same objects.

## Releases
A release is a project at one moment, in a folder that needs no service. Give its address in **Releases** to add its layers.`,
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
      { id: "proofreading.show", title: "Show Proofreading", group: "Proofreading" },
      { id: "proofreading.undo", title: "Undo your last proofreading edit", group: "Proofreading", when: EDITING },
      { id: "proofreading.redo", title: "Redo the proofreading edit you undid", group: "Proofreading", when: EDITING },
      { id: "proofreading.nextTask", title: "Next proofreading task", group: "Proofreading", when: EDITING },
      ...SKELETON_COMMANDS.map(([id, title]) => ({ id: `proofreading.${id}`, title, group: "Proofreading", when: SKELETONS })),
    ],
    keybindings: [
      { key: "alt+z", command: "proofreading.undo", when: EDITING },
      { key: "alt+shift+z", command: "proofreading.redo", when: EDITING },
      ...SKELETON_COMMANDS.map(([id, , key]) => ({ key, command: `proofreading.${id}`, when: SKELETONS })),
    ],
  },
};
