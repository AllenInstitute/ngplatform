/**
 * Compare labels' manifest: scores one segmentation against another, and
 * combines several people's labels of an image into one.  Its panel is
 * ./panel.ts, its sums ./scores.ts and ./agreement.ts.
 */
import type { Manifest } from "@ngplatform/sdk";

export const COMPARE_PANEL = "compare-labels.panel";

export const COMPARE_LABELS_MANIFEST: Manifest = {
  id: "org.ngplatform.compare-labels",
  name: "Compare labels",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Score one segmentation against another: overlap and the distance between surfaces, label by label, and where they differ. Combine several people's labels of an image into one, with how sure it is and how each person did.",
  license: "Apache-2.0",
  activation: ["onStartup"],
  contributes: {
    panels: [{ id: COMPARE_PANEL, title: "Compare labels", slot: "bottom", order: 17, minSize: 300 }],
    commands: [{ id: "compare-labels.show", title: "Compare labels: scores and agreement", group: "Objects" }],
  },
};
