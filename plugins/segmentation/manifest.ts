/**
 * The Segmentation plugin's manifest: label volumes drawn by hand, as
 * WebKnossos's volume annotation, in a panel of their own with a tool bar
 * over the views.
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
  description: "Label volumes drawn by hand, as in WebKnossos: a new segmentation layer on an image's grid or a copy of a segmentation, a tool bar over the views (brush, erase, lasso, fill, pick, quick select by threshold or by a Segment Anything model), a segment list, undo, saving as NIfTI or OME-Zarr.",
  guide: `Label volumes drawn by hand, in the **Segmentation** panel (Tools dock), shown as a segmentation layer that updates as you draw.

## A new segmentation layer
- **On the grid of** an image, at one of its levels (the same voxels and placement), empty; 8, 16 or 32 bits.
- Or on the grid of a **segmentation** layer, as a copy of its labels to edit (the original is hidden; it is not changed).
- **Open NIfTI…** reads a label image from this computer to edit.

## Mask the organ
**Mask the organ** proposes a 3-D mask of the whole organ in an image, with nothing drawn: MobileSAM (44.7 MB, Apache-2.0, downloaded on first use and kept in the browser) masks 72 sections in three directions, all in this page. Look through it; click a piece left out to add it, \`Shift+click\` one that does not belong to take it away (or drag a box round it); **Accept** (\`Enter\`) paints it as one stroke. **Edge** is how closely it keeps to the organ: **Keep tissue** leaves a little background rather than cut tissue. If it missed much of the organ, **Draw boxes…** round it in about five sections of one view.

## Use as a mask
**Use as a mask** shows an image only inside the active segment (or every segment), as Freeview does: in the sections, and in renders made in this browser. Choose the image, then **Apply**; **Remove** shows the whole image again. The image is not changed, and keeps its colours and render settings; the mask follows later edits. A render computer cannot draw an image shown through a mask.

## The tool bar
While a label volume is edited, a tool bar shows at the top of the views:
- **Move** (\`M\`): the views as usual. **Brush** (\`B\`) and **Erase** (\`E\`): the left button paints the active segment, or 0; a ring shows the brush; **Alt+wheel** or \`[\` \`]\` change its size. **Lasso** (\`L\`): draw a closed outline in a 2-D view; inside it is painted (or erased) in that section. **Fill** (\`F\`): the region clicked, in its section (2-D) or in a box round it (3-D, \`Shift+F\`). **Pick segment** (\`I\`). **Quick select** (\`Q\`): drag a box round a structure, or click it; its mask shows first, \`Enter\` paints it and \`Escape\` drops it (or paint at once, in the panel). Its method is **Threshold** or **AI (MobileSAM)**, a Segment Anything model run in the page (44.7 MB, Apache-2.0, downloaded on first use and kept in the browser): click what you want, \`Shift+click\` or \`Alt+click\` what you do not, each click refining the mask; **Spread** proposes it in the next sections too, painted as one stroke.
- \`W\` and \`Shift+W\` step through the tools; hold **Space** to move the view with the left button while a drawing tool is on; \`Escape\` goes back to Move.
- **New segment** (\`C\`), the active segment's colour and name; **Undo** and **Redo** (\`Ctrl+Z\`, \`Ctrl+Y\`: strokes and workspace changes as one history); **Interpolate** (\`V\`) fills the sections between two where the segment is drawn; **Save**.

## Segments
Each segment's colour, name, voxels and volume; the active one is marked. **+ New group** makes a named group: drag segments onto it (or choose the active segment's **Group**); a group's eye shows or hides all its segments, its colour square colours them all, and its name can be typed. Click one to paint with it; the eye shows or hides it; **Go to** moves the views to it; **Merge** gives its voxels to the active segment; **Delete** erases it. **Grow**, **Shrink** and **Smooth** change the active segment by the millimetres given (Smooth: a Gaussian of that σ), in 3-D or in the section in view. All undoable.

## Saving
The panel's **Save** card, or the tool bar's save button: NIfTI (.nii.gz) or an OME-Zarr folder (only painted chunks written), the whole grid or only the painted box. Progress and failures show in the panel's status line; a save done or failed is also a message and a line in Activity.

## Kept in this browser
A label volume lives in this page until saved; it is also kept in this browser while you draw (and at once when the page is hidden), so a reload brings it back. Copies not open are listed with their size and age: **Open** or **Remove…**. The browser may clear them when short of space (you are told if it will not promise to keep them): save to keep them.`,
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
      { id: "segmentation.maskOrgan", title: "Mask the whole organ in an image", group: "Segmentation" },
      { id: "segmentation.openNifti", title: "Open a NIfTI label image to edit", group: "Segmentation" },
      { id: "segmentation.save", title: "Save the label volume", group: "Segmentation" },
      { id: "segmentation.tool", title: "Segmentation tool", group: "Segmentation", args: { type: "object", properties: { tool: { type: "string" }, fill3d: { type: "boolean" } }, required: ["tool"] } },
      { id: "segmentation.cycleTool", title: "Next segmentation tool", group: "Segmentation", args: { type: "object", properties: { step: { type: "number", default: 1 } } }, when: EDITING },
      { id: "segmentation.brushSize", title: "Brush size", group: "Segmentation", args: { type: "object", properties: { notches: { type: "number", default: 1 } } } },
      { id: "segmentation.newSegment", title: "New segment", group: "Segmentation", when: EDITING },
      { id: "segmentation.interpolate", title: "Interpolate the segment between drawn sections", group: "Segmentation", when: EDITING },
      { id: "segmentation.grow", title: "Grow the active segment (dilate)", group: "Segmentation", when: EDITING },
      { id: "segmentation.shrink", title: "Shrink the active segment (erode)", group: "Segmentation", when: EDITING },
      { id: "segmentation.smooth", title: "Smooth the active segment", group: "Segmentation", when: EDITING },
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
