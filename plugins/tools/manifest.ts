/**
 * The tools plugin's manifest: outside tools (SynthSeg, a trained network, a
 * program of one's own) run on an image by the runner on this computer.  Its
 * panel is ./plugin.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const TOOLS_PANEL = "tools.panel";

export const TOOLS_MANIFEST: Manifest = {
  id: "org.ngplatform.tools",
  name: "Outside tools",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Runs tools other people made (brain regions, skull stripping, trained networks) on an image, on your own computer, and shows the result as a layer.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: TOOLS_PANEL, title: "Outside tools", slot: "left", group: "Images", order: 95 }],
  },
};
