/**
 * The Segmentation plugin's manifest: whole organs found, structures picked
 * out and labels painted, in a panel of their own with a tool bar over the
 * views.
 */
import type { Manifest } from "@ngplatform/sdk";

export const SEGMENTATION_PANEL = "segmentation.panel";

/** Set while a label volume is edited: its tool bar shows, and the tools' keys work. */
export const EDITING = "segmentation.editing";
/** Set while a tool that draws (not Move) is on. */
export const DRAWING = "segmentation.drawing";
/** Set while the brush or the eraser is the tool. */
export const BRUSHING = "segmentation.brushing";
/** Set while quick select's proposed mask waits for Enter (paint it) or Escape (drop it). */
export const PREVIEWING = "segmentation.previewing";
/** Set while quick select computes a mask: Enter and Escape then say what to do with it when it comes. */
export const SELECTING = "segmentation.selecting";

const tool = (key: string, id: string) => ({ key, command: "segmentation.tool", args: { tool: id }, when: EDITING });

export const SEGMENTATION_MANIFEST: Manifest = {
  id: "org.ngplatform.segmentation",
  name: "Segmentation",
  version: "0.1.0",
  kind: "tool",
  enabledByDefault: false,
  description: "Finds a whole organ in an image, picks out a structure from a box or a click with a Segment Anything model run in the page, or paints labels by hand; shows an image only inside a mask; saves as NIfTI or OME-Zarr.",
  links: [{ title: "WebKnossos volume annotation (what this follows)", url: "https://docs.webknossos.org/webknossos/volume_annotation/index.html" }],
  license: "Apache-2.0",
  activation: ["onStartup"],
  provides: { services: ["segmentation.quickSelect", "segmentation.labelVolumes"] },
  contributes: {
    panels: [{ id: SEGMENTATION_PANEL, title: "Segmentation", slot: "left", group: "Labels", order: 61 }],
    contextKeys: [EDITING, DRAWING, BRUSHING, PREVIEWING, SELECTING],
    // Segment groups, by label volume (./segment_groups.ts).
    appState: { key: "segmentation", version: 1 },
    commands: [
      { id: "segmentation.newLayer", title: "New segmentation layer", group: "Segmentation" },
      { id: "segmentation.maskOrgan", title: "Find the whole organ in an image", group: "Segmentation" },
      { id: "segmentation.openNifti", title: "Open a NIfTI label image to edit", group: "Segmentation" },
      { id: "segmentation.save", title: "Save the label volume", group: "Segmentation" },
      { id: "segmentation.tool", title: "Segmentation tool", group: "Segmentation", args: { type: "object", properties: { tool: { type: "string" }, fill3d: { type: "boolean" } }, required: ["tool"] } },
      { id: "segmentation.cycleTool", title: "Next segmentation tool", group: "Segmentation", args: { type: "object", properties: { step: { type: "number", default: 1 } } }, when: EDITING },
      { id: "segmentation.brushSize", title: "Brush size", group: "Segmentation", args: { type: "object", properties: { notches: { type: "number", default: 1 } } } },
      { id: "segmentation.newSegment", title: "New segment", group: "Segmentation", when: EDITING },
      { id: "segmentation.newOverlap", title: "New segment that may overlap the others", group: "Segmentation", when: EDITING },
      { id: "segmentation.lock", title: "Lock or unlock the active segment", group: "Segmentation", when: EDITING },
      { id: "segmentation.interpolate", title: "Fill the segment between drawn sections", group: "Segmentation", when: EDITING },
      { id: "segmentation.grow", title: "Grow the active segment (dilate)", group: "Segmentation", when: EDITING },
      { id: "segmentation.shrink", title: "Shrink the active segment (erode)", group: "Segmentation", when: EDITING },
      { id: "segmentation.smooth", title: "Smooth the active segment", group: "Segmentation", when: EDITING },
      { id: "segmentation.fillHoles", title: "Fill the active segment's holes", group: "Segmentation", when: EDITING },
      { id: "segmentation.removeSmall", title: "Remove the active segment's small pieces", group: "Segmentation", when: EDITING },
      { id: "segmentation.keepLargest", title: "Keep only the active segment's largest piece", group: "Segmentation", when: EDITING },
      { id: "segmentation.splitTouching", title: "Split the active segment into the objects that touch in it", group: "Segmentation", when: EDITING },
      { id: "segmentation.separateParts", title: "Make each piece of the active segment a segment", group: "Segmentation", when: EDITING },
      { id: "segmentation.undo", title: "Undo the last stroke or workspace change, whichever came last", group: "Segmentation", when: EDITING },
      { id: "segmentation.redo", title: "Redo a stroke or workspace change, in the order undone", group: "Segmentation", when: EDITING },
      { id: "segmentation.stopEditing", title: "Stop editing the label volume (hide the tool bar)", group: "Segmentation", when: EDITING },
      { id: "segmentation.acceptPreview", title: "Paint quick select's proposed mask", group: "Segmentation", when: `${PREVIEWING} || ${SELECTING}` },
      { id: "segmentation.cancelPreview", title: "Drop quick select's proposed mask", group: "Segmentation", when: `${PREVIEWING} || ${SELECTING}` },
    ],
    keybindings: [
      tool("m", "move"),
      tool("b", "brush"),
      tool("e", "erase"),
      tool("l", "lasso"),
      { key: "f", command: "segmentation.tool", args: { tool: "fill", fill3d: false }, when: EDITING },
      { key: "shift+f", command: "segmentation.tool", args: { tool: "fill", fill3d: true }, when: EDITING },
      tool("x", "cut"),
      tool("i", "pick"),
      tool("q", "quick"),
      tool("a", "ai"),
      { key: "escape", command: "segmentation.tool", args: { tool: "move" }, when: DRAWING },
      { key: "w", command: "segmentation.cycleTool", args: { step: 1 }, when: EDITING },
      { key: "shift+w", command: "segmentation.cycleTool", args: { step: -1 }, when: EDITING },
      { key: "c", command: "segmentation.newSegment", when: EDITING },
      { key: "v", command: "segmentation.interpolate", when: EDITING },
      { key: "]", command: "segmentation.brushSize", args: { notches: 1 }, when: BRUSHING },
      { key: "[", command: "segmentation.brushSize", args: { notches: -1 }, when: BRUSHING },
      { key: "mod+z", command: "segmentation.undo", when: EDITING },
      { key: "mod+y", command: "segmentation.redo", when: EDITING },
      { key: "mod+shift+z", command: "segmentation.redo", when: EDITING },
      // After Escape's Move above: a key bound later wins, so Escape drops a proposed mask first.
      { key: "enter", command: "segmentation.acceptPreview", when: `${PREVIEWING} || ${SELECTING}` },
      { key: "escape", command: "segmentation.cancelPreview", when: `${PREVIEWING} || ${SELECTING}` },
    ],
  },
};
