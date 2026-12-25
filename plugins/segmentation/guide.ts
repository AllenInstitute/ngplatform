/** The Segmentation plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Masks and labels made in the page, in the **Segmentation** panel (Tools dock), shown as a segmentation layer that updates as you work.

## What do you want to do?
- **Find the whole organ**: a 3-D mask of everything that is not background, with nothing drawn: MobileSAM (44.7 MB, Apache-2.0, downloaded on first use and kept in the browser) looks at 72 sections in three directions, all in this page. Look through it; click a piece left out to add it, \`Shift+click\` one that does not belong to take it away (or drag a box round it); **Accept** (\`Enter\`) paints it as one stroke. **Edge** is how closely it keeps to the organ: **Keep tissue** leaves a little background rather than cut tissue. If it missed much of the organ, **Draw boxes…** round it in about five sections of one view. **Stop** at any time.
- **Pick out a structure**: drag a box round it in one section, then **Follow** carries it through the sections each way (MedSAM2, 86 MB: research and education only). **How** has the other ways: in 3-D at once (SAM-Med3D, 202 MB), one section (MobileSAM), or by brightness (no model). What is found shows first: \`Enter\` paints it, \`Escape\` drops it. With a model, more clicks refine it; \`Shift+click\` marks what you do not want. **To its edge** needs no model: one click grows the structure in 3-D until its brightness ends.
- **Paint by hand**: brush, eraser, lasso and fill. **Shape** can be patches that follow the image's edges; **Cut** takes a segment apart along a line drawn in any view.
- **Correct** a segmentation in the scene, on a copy of its labels (one too large to copy is edited in place); the original is hidden and not changed.

They paint into the same layer: go from one to another at the top of the panel or at the left of the tool bar. **Choose the grid, or open a file** has the choices made for you: another level, 16 or 32-bit labels, a NIfTI or edits from this computer.

## Use as a mask
With something painted, tick an image to show it only inside the segment (or any segment), as Freeview does: in the sections, and in renders made in this browser. Untick it to see the whole image. The image is not changed, and keeps its colours and render settings; the mask follows later edits. A render computer cannot draw an image shown through a mask.

## The tool bar
At the top of the views while a layer is edited: what you are doing, that job's tools, the segment being painted, undo, redo and save. The keys work whichever job is chosen:
- **Move** (\`M\`): the views as usual. **Brush** (\`B\`) and **Erase** (\`E\`): the ring is the brush's size; **Alt+wheel** or \`[\` \`]\` change it. **Lasso** (\`L\`): draw round something in a 2-D view. **Fill** (\`F\`): the region clicked, in its section or in a box round it (3-D, \`Shift+F\`). **Pick segment** (\`I\`, or \`Alt+click\` with a painting tool): paint with the segment clicked.
- **AI segment** (\`A\`) and **Quick select** (\`Q\`, by brightness) pick out a structure.
- **New segment** (\`C\`). **Undo** and **Redo** (\`Ctrl+Z\`, \`Ctrl+Y\`: strokes and workspace changes as one history). \`V\` fills the sections between two where the segment is drawn.
- \`W\` and \`Shift+W\` step through the tools; hold **Space** to move the view with the left button while a drawing tool is on; \`Escape\` goes back to Move.

## Segments
Each segment's colour, name, voxels and volume; the active one is marked. **+ New group** makes a named group: drag segments onto it (or choose the active segment's **Group**); a group's eye shows or hides all its segments, its colour square colours them all, and its name can be typed. Click one to paint with it; the eye shows or hides it; **Go to** moves the views to it; **Merge** gives its voxels to the active segment; **Delete** erases it; the padlock locks it, so that no tool changes it. **+ Overlapping** makes a segment that may hold the same voxels as these, in a layer of its own that is saved with this one. Under **Tidy up**, **Grow**, **Shrink** and **Smooth** change the active segment by the millimetres given (Smooth: a Gaussian of that σ), in 3-D or in the section in view. **Fill holes** paints what the segment closes in, **Keep largest** and **Remove small** take away stray pieces, **Separate** makes each piece a segment of its own, and **Split touching** also cuts apart objects that touch, where the segment narrows between them by the distance given. The **Cut** tool (X) cuts the active segment in two along a line dragged across it in any view, 3-D too, or cuts out what is inside an outline; hold Space to turn the view. All undoable.

**3-D surface** makes the active segment's surface as triangles: closed, and with the volume of its voxels. **Show in 3-D** adds it to the scene as a layer of its own (make it again after an edit); **Save…** writes it as PLY, STL or OBJ in RAS millimetres.

**Classify the rest** learns from a few strokes. Paint a little of each thing with a segment of its own, and a little of what is around them with another; tick **Show the answer as I paint** and paint more where it is wrong. **Classify the whole volume** makes a new segmentation of it, with maps of how likely each class is if you ask for them. **Save classifier…** keeps what was learnt for another image, or for one of any size with the block runner:

\`\`\`
import blockrunner as br
br.classify_voxels("brain.ome.zarr", "classes.ome.zarr", "cells_classifier.json", level=1).run()
\`\`\`

**Probability map** keeps an image of how likely each voxel is to be the active segment (from **Compare labels**, a network, an atlas). **Set the border** makes the segment the voxels of that value or more; undo puts it back. The map moves with the labels, and is saved with them as OME-Zarr.

## Saving
The line under the layer's name says whether your work is saved, and where. **Save…** beside it, or the tool bar's save button: NIfTI (.nii.gz) or an OME-Zarr folder (only painted chunks written), the whole grid or only the painted box. Labels drawn on a DICOM scan can also be saved as a DICOM segmentation, with a report of each segment's volume and brightness, or as radiotherapy outlines: both name the scan and its patient. Progress and failures show in the panel's status line; a save done or failed is also a message and a line in Activity.

## Kept in this browser
A label volume lives in this page until saved; it is also kept in this browser while you draw (and at once when the page is hidden), so a reload brings it back. Copies not open are listed with their size and age: **Open** or **Remove…**. The browser may clear them when short of space (you are told if it will not promise to keep them): save to keep them.`;
