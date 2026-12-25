# Segmentation

![Three segments drawn on SRB 2026a, the tool bar over the views and the segment list](../images/plugins/segmentation.png)

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Segmentation** panel in the
Tools section and a tool bar over the views ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/segmentation)

Masks and labels made in the page: find a whole organ, pick out a structure
from a box or a click, or paint by hand. They go into a new segmentation layer
on the image's grid (or a copy of a segmentation, or a segmentation of any size
edited in place), whose segments can be named, coloured, hidden, merged and
deleted, and saved as NIfTI or OME-Zarr. See
[the survey](segmentation-survey.md) for how it compares with WebKnossos.

## What do you want to do?

The panel asks, and each answer starts at once on the image shown (choose
another under **In** when the scene has several):

- **Find the whole organ**: a mask of everything that is not background, for
  you to check. [See below](#find-the-whole-organ).
- **Pick out a structure**: click it or drag a box round it, and its outline is
  found. [See below](#pick-out-a-structure).
- **Paint by hand**: brush, eraser, lasso and fill, on the finest level of the
  image with up to 512 million voxels.
- **Correct** a segmentation in the scene: paint on a copy of its labels (a
  segmentation too large to copy is edited in place). The original is hidden
  and not changed.

You can go from one to another at any time, at the top of the panel or at the
left of the tool bar: they all paint into the same layer. Under them the panel
shows the segment being painted (its colour, name and volume), and only what
the job in hand needs.

The line under the layer's name always says whether your work is saved:
nothing painted yet, not saved to a file, saved as which file and when, or how
many changes were made since. **Save…** is beside it.

## Choose the grid, or open a file

This card (closed at first; also after **New…**) gives the choices that the
answers above make for you:

- **On the grid of**: an image or a segmentation in the scene, and a
  **Level** of it. The new layer has the same voxels and placement.
- On an image's grid (or **Start: Empty** on a segmentation's), the layer
  starts empty; choose **Labels**: 8-bit (segments up to 255), 16-bit (up
  to 65,535) or 32-bit. **Create** makes it.
- On a segmentation's grid, **Start: A copy of its labels** and **Copy and
  edit** copy its labels at that level into the new layer, with the names
  and colours of its lookup table if it has one. The original is hidden and
  not changed. Copies are limited to 512 million voxels; at a level larger
  than that the button becomes **Edit in place** (below). Labels copy
  exactly up to 4,294,967,295 (32 bits; 64-bit labels within that range
  too); a label past 32 bits stops the copy with an error.
- On a segmentation's grid, **Start: Edit it in place** (or a level too
  large to copy) and **Edit in place** edit the segmentation itself, at its
  finest level, without copying it: see below.
- **Open NIfTI…** reads a label image from your computer to edit.
- **Open saved…** opens an OME-Zarr folder saved here: segments that overlap,
  each layer as it was, or edits (**Save → Edits only**) over the
  segmentation they were made on.

The new layer opens with the tool bar shown and the brush chosen. Each
scene has its own segmentation layers; the panel shows the scene you are in.

## Find the whole organ

**Find the whole organ** makes a 3-D mask of the organ in an image. Nothing is
drawn, and it all runs in this page.

1. Choose **Find the whole organ**. (With a label volume open: **Whole organ**,
   then **Find the organ**; the mask then goes into the segment being painted.)
   The panel and the tool bar show how far it has got. **Stop** ends it and
   leaves nothing behind.
2. The mask shows as an outline over the image. Look through the sections.
   **Click** a piece left out to add it; ++shift++ + click one that does not
   belong to take it away. Either is followed in 3-D, and nothing else changes.
   If the click takes too much or too little, drag a box round the piece (with
   ++shift++ to take it away). **Stop** during a correction leaves the mask as
   it was; **Undo mark** takes back the last few.
3. **Accept** (++enter++) paints it as one stroke, which one undo takes back.
   Then **Show … only inside it** hides the background of the image, in the
   sections and in renders ([Use as a mask](#use-as-a-mask)).

- **Edge**, in the panel and on the tool bar: **Keep tissue** leaves a little
  background (about 1 mm) rather than cut tissue; **Wider** leaves about 3 mm;
  **Tighter** is the mask as the model made it, which can cut faint tissue.
- If the panel says that the three directions disagreed, part of the organ is
  probably missing. Click on that part, or **Draw boxes…**: drag a tight box
  round the organ in about five sections of one view, from end to end.
- It uses MobileSAM (44.7 MB, downloaded on first use; below). 72 sections of
  a coarse level are encoded once: about 1.5 minutes on 8 processor cores and
  3 on 4; less with WebGPU.
- The mask is worked out at about 1/200 of the image's length. A finer label
  volume gives a smoother edge, not a more exact one; to choose its level,
  make the layer under **Choose the grid, or open a file** first.
- Tissue must be brighter than what surrounds it. Where the background was
  taken away before (exactly 0 all round, as in a skull-stripped brain), every
  value beside the organ counts as tissue, however dim. On the MNI152 T1 at
  1 mm the mask leaves out 0.04 % of the brain's voxels and adds 4.6 %.
- If the model cannot be downloaded, the panel says so, with **Try again**.

## Use as a mask

**Use as a mask** shows an image only inside a segment, as FreeSurfer's
Freeview does: in the sections, and in renders made in this browser.

1. With something painted, choose what is **inside** (the segment being
   painted, or any segment), then tick the image. It need not be the one the
   mask was drawn on, only lie in the same place.
2. The image keeps its name, colours and render settings. The labels are
   hidden, so that their colour does not cover it.
3. Untick it to see the whole image again.

- The rest of the image is hidden, not deleted. It is not read either where a
  whole block of it is outside the mask.
- The mask follows later edits of the segment, a second or so after each.
- At a coarse level, a voxel that touches the mask at all is kept, so that no
  tissue is cut.
- A render's contrast is still worked out from the whole image.
- It takes one 3-D image (OME-Zarr, N5, Neuroglancer precomputed or NIfTI)
  and a label volume open in this panel. A render computer cannot draw an
  image shown through a mask: remove the mask, or render in this browser.
- The masked image is made in this page. After a reload it comes back once
  Segmentation has opened the label volume again; someone sent the link,
  without your label volume, sees the whole image.

## The tool bar

While a segmentation layer is edited, a tool bar shows at the top of the
2-D views (in a layout with a 3-D view, such as xy-3d, it stays over the
2-D view). At its left is what you are doing (**Whole organ**, **Structure**
or **Paint**), then that job's tools only; hover a button for its name and key.
The keys work whichever is chosen, and go to their tool's job.

| Tool | Key | What it does |
|---|---|---|
| **Move** | ++m++ | The views as usual: drag to move, wheel through sections. ++escape++ comes back here |
| **Brush** | ++b++ | The left button paints the active segment: a disc in the section (or a ball). A ring shows its size |
| **Erase** | ++e++ | Paints 0: any segment, or only the active one |
| **Lasso** | ++l++ | Hold the left button and draw round a structure in a 2-D view: when you let go, the outline closes and its inside is painted with the active segment in that section (as **Paint over** says, and within the image's range when that is on). **Erase** on the bar erases inside it instead |
| **Fill** | ++f++, ++shift+f++ | Fills the region clicked with the active segment: **2-D** in its section (++f++), or **3-D** in a box round the click (++shift+f++) |
| **Cut** | ++x++ | Takes the active segment apart: **Line**, dragged across it, or **Outline**, drawn round a part. It goes all the way through along the line of sight |
| **Pick segment** | ++i++ | The segment clicked becomes the active one. ++alt++ + click does the same with any painting tool |
| **Quick select** | ++q++ | Drag a box round a structure in a 2-D view, or click it: Otsu's threshold inside the box, or values near the one clicked. The mask shows first, tinted with its outline: ++enter++ (or ✓ on the bar) paints it with the active segment, ++escape++ (or ×) drops it; pressed while it is still being worked out, they apply as soon as it is |
| **AI segment** | ++a++ | Pick out a structure with a model run in the page ([see below](#pick-out-a-structure)). A box or clicks in a 2-D view; ++shift++ + click or ++alt++ + click marks what is not wanted. The mask shows first, as with Quick select (see below) |

- **Brush size**: ++alt++ + wheel over a 2-D view, ++bracket-left++ and
  ++bracket-right++, or **−** and **+** on the tool bar. The ring is the
  brush's size and has the segment's colour (dashed for **Erase**); the new
  size shows beside it for a moment. The size is in voxels by default (in mm
  or µm in the panel).
- ++w++ and ++shift+w++ step through the tools.
- Hold ++space++ to move the view with the left button while a drawing
  tool is on.
- The tools draw in the 2-D views only; the 3-D view rotates as usual.
- On the right of the bar: the **active segment** (its colour, and a
  search box: type an id or part of a name to list the segments found,
  at most 50 at a time; ++enter++ takes the first, or the id typed) and
  **New segment** (++c++); **Undo** (++ctrl+z++) and
  **Redo** (++ctrl+y++); **Save**; and **×**,
  which hides the bar. **Edit** in the panel shows it again.

**Undo and redo** while the tool bar shows: ++ctrl+z++ undoes whichever
came last, the last stroke or the last change to the workspace (a layer
hidden, the view moved, a segment hidden), so strokes and other changes
undo as one history; ++ctrl+y++ (or ++ctrl+shift+z++) redoes them in the
order they were undone. Hover **Undo** on the bar to see what it will
take back. Merge, Delete, fills, quick select and interpolation are
strokes too. Strokes are the volume's own and are not in the workspace's
history tree (the ⋯ beside redo): going to another branch there changes
the workspace's state and leaves the painted voxels as they are.

**Quick select** shows its mask before painting it, as WebKnossos does:
check it, then ++enter++ paints it and ++escape++ drops it; a new box or
click replaces it, and the active segment can be changed (++c++, or the
list) before ++enter++. **Result**, under **More settings** in the panel,
switches to painting at once; undo takes a mask painted at once back.

### Pick out a structure

Choose **How** in the panel or on the tool bar:

| How | What it does | Model |
|---|---|---|
| **Section by section** (first) | Drag a box round the structure in one section, then **Follow** carries it through the sections each way until it ends | MedSAM2, 86 MB. **Research and education only** |
| **In 3-D at once** | Drag a box round it on a section through its middle, or click there | SAM-Med3D, 202 MB |
| **One section** | A box or clicks, in that section | MobileSAM, 44.7 MB |
| **To its edge** | A click: the structure in 3-D, up to where its brightness steps; click again to add, Shift+click to cut a part off | none |
| **By brightness** | A box or a click: what is about as bright | none |

The models run in this page with ONNX Runtime Web; each is downloaded on first
use. What each found from one box on a T1 brain at 1 mm, against
FreeSurfer's labels (Dice, 1 is the same; following 15 sections each way):

| | Thalamus | Putamen | Hippocampus |
|---|---|---|---|
| Section by section | 0.86 | 0.80 | 0.58 |
| In 3-D at once | 0.40 | 0.54 | 0.06 |
| One section, followed | 0.22 | 0.11 | not tried |

**In 3-D at once** does better on the organs of the trunk in CT (a mean Dice of
0.65 over 15 organs of one scan). One scan each: try another way when the first does badly, and check what is
found before you accept it.

**To its edge** suits what stands out clearly from everything round it: a
ventricle, a vessel, a cavity, a stained cell.

- **Click** in it, in any 2-D view. It is grown in 3-D, up to 80 voxels
  each way, first by brightness and then as an outline that moves until
  what is just inside and just outside differ most. It takes about two
  seconds. ++enter++ paints it.
- **Click** again to add another part. ++shift++ + click a part that is not
  wanted: it is cut off where the shape is narrow or the brightness steps.
- One click in a lateral ventricle, on three T1 brains at 1 mm (18 clicks
  in all), agreed with labels made by software (FreeSurfer, SynthSeg) with a
  Dice of 0.89 to 0.93. It has not been measured against outlines drawn by
  hand. In two of the three, averages of many brains, the wall between the
  ventricles is blurred away, and a click in one found both.
- It does badly where the edge is faint: the thalamus, putamen and brain
  stem on the same scans were not found. Use a model for those.

**In 3-D at once** uses
[SAM-Med3D](https://github.com/uni-medical/SAM-Med3D)-turbo (Apache-2.0),
trained on CT and MRI of many organs and lesions.

- **Drag a box** round the structure on a slice **through its middle**, or
  **click near its middle**: the model looks at a cube of 19 cm (128 voxels
  of 1.5 mm, coarser for a box larger than 15 cm) centred there, and does
  well only when the structure is near the cube's centre. A box drawn on a
  slice near the structure's end, or a click at its edge, gives a poor mask.
- With a box, a click inside the structure as well helps (++shift++ + click
  marks what is not wanted).
- More clicks, in any section or view, refine the mask in 3-D (the last mask
  is fed back). ++enter++ paints it; ++escape++ drops it.
- Long structures (the aorta, a vessel) do better with a click on their
  middle than a box. The cube is 19 cm: a larger structure is cut at its
  faces.
- The model is two ONNX files (202 MB) from
  [Hugging Face](https://huggingface.co/akeenlyside/ngplatform-models), downloaded on first use and kept in this browser.
  To use a copy elsewhere, put its address in localStorage
  `ngplatform.sammed3d.url`. `tools/sammed3d/` makes them.
- The first prompt in a place reads the cube from the image (it needs
  **Image values**) and encodes it: about 17 s on the CPU (WebAssembly, one
  thread), less with threads or WebGPU. Refining clicks take about 0.1 s.
- Its voxels are 1.5 mm: on a much finer label volume the mask is blocky,
  and a mask that would span more than 256 million label voxels (a 6 cm
  structure on a 0.1 mm label volume) is refused: make a coarser label
  volume (0.25–0.5 mm) to segment with it.

**One section** uses [MobileSAM](https://github.com/ChaoningZhang/MobileSAM), a
small Segment Anything model (Apache-2.0), run in this page with ONNX
Runtime Web.

- **First use**: the model (44.7 MB: an image encoder and a prompt
  decoder, from [Hugging Face](https://huggingface.co/Acly/MobileSAM)) is
  downloaded with a progress bar and kept in this browser; **More settings**
  in the panel shows the size kept and **Forget**, or **Download now** before
  the first prompt. The runtime (ONNX Runtime Web 1.30.0, MIT, 14 MB, or 27 MB with
  WebGPU) comes from jsDelivr.
- **Click** what you want in a 2-D view; ++shift++ + click or ++alt++ +
  click what you do not; each click redraws the mask in that section
  (green and red dots show the clicks). Or **drag a box** round it.
- The first prompt in a region computes the image's embedding ("Computing
  the image's embedding…" on the bar): a few seconds on the CPU, much less
  on a GPU. Further clicks near it take a fraction of a second.
- Half a minute after you leave AI segment (another tool, or editing
  stopped), the model is let go from memory with its embeddings; the next
  prompt loads it again from this browser.
- The model sees the section round the prompt, at least **Context**
  voxels across (256; in the panel), with the image's values as its layer
  shows them (the layer's window).
- **Runs on** (in the panel): this browser, with WebGPU when there is a GPU, else WASM (the
  CPU); the panel shows which, and the last timings.
- ++escape++ drops the clicks and the mask; ++enter++ paints it.

**Follow** (while the mask of one section shows): the mask is proposed in the
next sections each way too (at most as many as **Sections each way** says; 15
at first). **Stop** goes back to the one section. With **One section** and **By brightness**, each
section prompted with the box round the mask in the one before; it stops
where nothing is found or the size jumps. ++enter++ paints all the
sections as one stroke, which one undo takes back.

**Section by section** uses
[MedSAM2](https://github.com/bowang-lab/MedSAM2), SAM 2 fine-tuned
on CT, MRI and other medical images. Drag a box round an organ (or click it;
++shift++ + click excludes) in a 2-D view: its section is segmented as with
MobileSAM. Then **Follow** carries it through the sections each way, as MedSAM2 follows an organ
through a scan: each section is segmented from the memory of the ones before
it, not from a box, until the object ends or the count (**Sections each
way**) is reached. ++enter++ paints it all as one stroke.

- **Research and education only.** Its authors'
  [page for the weights](https://huggingface.co/wanglab/MedSAM2) gives the
  licence as `cc-by-sa-4.0` and says: "The model weights can only be used for
  research and education purposes." For other work, choose another way.
- The model is four ONNX files (86 MB) from
  [Hugging Face](https://huggingface.co/akeenlyside/ngplatform-models), downloaded on first use and kept in this browser.
  To use a copy elsewhere, put its address in localStorage
  `ngplatform.medsam2.url`. `tools/medsam2/` makes them.
- Each section costs one encoding: about 0.7 s on the CPU with threads
  (2 s on one), less with WebGPU. A track of 100 sections takes a minute or
  two on the CPU.
- What the model sees is a square of the section round the box (at least
  **Context** voxels across, twice the box): a larger context shows more of
  the anatomy, which MedSAM2 was trained on whole slices of.

**Fill between sections** (++v++, or under **Tidy up**): draw the active segment in two sections a few apart (in
the same 2-D view), then press ++v++: each section between gets a shape
between the two drawn. Check the result, as with any interpolation.

**A structure in 3-D from a few sections**: box it in one section, **Follow**
it, **Fill between sections** where there are gaps, then **Smooth** it (under
**Tidy up**) by about an image voxel. The plan for
doing better (`plans/ai-3d-segmentation.md`) is a protocol built on this and
nnInteractive on the render computer.

While the tool bar shows, the keys above are the tools'. Some are
Neuroglancer's otherwise (++b++ scale bar, ++e++ rotate, ++l++ new segment
colours, ++v++ default
annotations, ++space++ layout, ++escape++, ++alt++ + wheel); hide the tool
bar to have them back.

## Editing a segmentation in place

For a segmentation too large to copy (an OME-Zarr or precomputed
segmentation at a URL, or one opened from your computer, of any size),
**Edit in place** makes a new layer over it in which nothing is copied
first:

- The new layer reads the segmentation's chunks (blocks of 64 × 64 × 64
  voxels) as they are shown, and shows them as they are. When zoomed out it
  shows the segmentation's own coarser levels.
- The first time you change a chunk, it is copied (as the segmentation has
  it) and the copy is changed. Only changed chunks are kept: in the page
  (up to 512 MB), and in this browser's storage a moment after each stroke;
  past 512 MB the oldest are read back from the browser's storage when
  needed.
- The original layer is hidden and never written.
- Every tool works. Before a tool paints, it reads the chunks it can reach,
  which can take a moment on a slow connection. A tool reads at most
  256 MB of chunks at once: a 2-D fill stays in a square about 1,000
  voxels wide round the click at 32 bits (2,000 at 8 bits), a 3-D fill as far as its
  **Reach** within that; a fill that stops at that edge says so, and you
  can fill again from beyond it. A lasso or quick select box larger than
  that is refused with a message.
- Undo and redo work as usual; undoing the first change to a chunk makes it
  the segmentation's again.
- The segment list counts voxels in the changed chunks only. **+ New
  segment** gives one more than the largest label seen so far (in the
  changed chunks and those read); **Delete** and **Merge** act on the
  changed chunks. Hiding a segment hides the segmentation's other segments
  too (those not in the list).

## Segments

The **Segments** list shows each segment of the layer: whether it shows
(the eye), its colour, id, name and voxels (hover for the volume). The
active segment, the one the tools paint, is marked; its name can be typed
in its row.

- Click a row to paint with that segment; **+ New segment** (++c++) makes
  one with the next id (one more than the largest used).
- The colour square changes its colour.
- **Go to** moves the views to the segment (its voxel nearest its centre).
- **Merge** gives a segment's voxels to the active segment; **Delete**
  erases them. Both can be undone.
- The padlock **locks** a segment: no tool takes a voxel from it or gives it
  one, whatever **Paint over** says, until it is unlocked. Undo still takes
  back what was done before. Locks are kept in this browser with the volume.
- **Grow**, **Shrink** and **Smooth**, under **Tidy up**, change the active
  segment by **By (mm)** (at first 1 mm, or two voxels where they are finer
  than half a millimetre), in **3-D** or in **This section** (the section in
  view, across the view last drawn in). Grow (dilate) adds every voxel within
  that distance of the segment, painting over what **Paint over** allows;
  Shrink (erode) takes away every voxel of it within that distance of its
  edge (not at the volume's edge); Smooth blurs it by a Gaussian of that σ
  and keeps what is over half, so corners round off and specks and pinholes
  smaller than about the distance go. Distances are in millimetres, so a
  ball on voxels longer one way. One undo each; also in the command palette.
  A segment of any size works (in tiles); a distance of more than about 95
  voxels at once is refused: use several steps.
- **Fill holes**, **Keep largest**, **Remove small** and **Separate**, beside
  them, work on the active segment's pieces, in **3-D** or in **This
  section**. Voxels hang together through their faces, as in SciPy's
  `ndimage.label`, and a hole is what no way through faces leads out of. Fill
  holes paints over what **Paint over** allows. Separate makes each piece a
  segment of its own (at most 100,000); the largest keeps the number. In a
  segmentation edited in place the segment is followed from where it was
  edited and from the middle of the views, through at most 2,048 chunks of
  64³ voxels; pieces that hang on neither are left as they are.
- **Split touching** makes each object in the active segment a segment:
  its pieces, and objects that touch, such as cells found by brightness and
  drawn as one. Each voxel's distance to the edge is worked out; two middles
  are two objects when the way from one to the other narrows by **By (mm)**
  or more, and the cut is where scikit-image's `watershed` puts it. A smaller
  distance cuts more. Each piece is done whole, so nothing is cut at a
  chunk's border; the box round one piece can hold at most 33 million voxels.
- A segmentation too large for the page has the same four as jobs of the
  block runner, in Python: `br.number_parts`, `br.leave_out_small`,
  `br.fill_holes` and `br.split_touching`, each with the files to read and
  write. The first three give SciPy's and scikit-image's answer at any size;
  splitting does where no clump is larger than the margin given.
- **+ Overlapping**, under the list, makes a segment that may hold voxels
  the others hold too. A label volume has one number in each voxel, so the
  new segment is in a layer of its own over this one, on the same grid;
  choose which to work on at the top of the panel. Numbers go on from one
  layer to the next, so none is used twice. Saved as OME-Zarr, the layers go
  into one folder (each a label image in its `labels` group, as OME-NGFF
  has it), and **Open saved…** opens them together again. A NIfTI file
  holds one layer; the message after saving says which it left out. With one
  of them edited in place, each is saved on its own.
- The brush's (and eraser's) **Shape** can be **Patches along edges**: a
  click or a stroke then paints whole patches of the section that follow the
  image's edges (superpixels, made with SLIC), and the one under the pointer
  is drawn round first. A patch is about as wide as the brush, 3 to 64
  voxels: make the brush smaller, with Alt+wheel, for finer detail. It
  needs **Image values**.
- The **Cut** tool (`X`, under Paint) cuts the active segment by hand, in
  any view: **Line**, dragged across it, cuts it in two (the line goes on
  past its ends); **Outline** cuts out what is drawn round. The cut goes all
  the way through along the line of sight: choose the 2-D view in which the
  join is seen from its side. (A segment painted here shows as sections in the
  3-D view until you [make its surface](#3-d-surface).) The smaller side, or what is inside, becomes a new
  segment, and one undo puts it back.
- A long list (a copied segmentation can have 100,000 segments) draws only
  the rows in view as it scrolls. A layer opened with more than 1,000
  segments keeps Neuroglancer's own colours for them, not one each in the
  link; past 1,000 segments, those hidden are kept by the plugin (in the
  link, as a short list) rather than the layer listing every other one.
  Neuroglancer's own Segments tab then does not show which are hidden.
  Hiding or recolouring a row leaves the list where it is scrolled; it
  moves to the active segment only when another one is made active.

**Groups**, as in WebKnossos's segment list:

- **+ New group** makes an empty group (*Group 1*, …); type in its name to
  rename it.
- Drag a segment's row onto a group to put it there (onto *No group* to
  take it out), or choose the active segment's group under the list. A
  segment is in one group at most.
- The group's eye hides or shows all its segments; its colour square gives
  them all that colour; ▾ folds its rows away; the bin deletes the group
  (its segments stay, in no group).
- Groups belong to the scene, are kept in the link, and can be undone like
  other changes. A saved OME-Zarr keeps each segment's group, with its
  name and colour; a NIfTI file has no place for them.

## 3-D surface

What is painted shows in the 3-D view as sections. **3-D surface** makes the
active segment's surface, from its voxels, as triangles:

- **Show in 3-D** adds it to the scene as a layer of its own, in the segment's
  colour. It does not follow later edits: the button then says **Update in
  3-D**. It is in this tab only; make it again after a reload.
- **Save…** writes it as PLY, STL (for printing) or OBJ, in RAS millimetres,
  for 3D Slicer, MeshLab or Blender, with a record beside it.
- **Smoothing** takes away the steps of the voxels: none, light or strong. No
  point is moved by more than about half a voxel, so that thin parts stay.

The surface is closed (every edge has two triangles, all facing outwards) and
holds the segment's own volume, counted in voxels, to a thousandth, however it
is smoothed. A segment whose box is over 300 million voxels is made from
coarser ones, and the panel says so.

3D Slicer takes a mesh file for LPS unless it says otherwise; these say
`SPACE=RAS`, and it follows that. Files that say `SPACE=LPS`, as Slicer's own
do, are turned the right way round when opened here.

## Classify the rest

Paint a few strokes, and every other voxel is classed like them.

1. Paint a little of one thing, for example two or three nuclei.
2. Press **+ New segment** and paint a little of what is around them.
3. Tick **Show the answer as I paint** under **Classify the rest**. The answer
   lies over the sections in view, in the segments' colours. Paint more where
   it is wrong; it learns again after each stroke.
4. **Classify the whole volume** makes a new segmentation. Your strokes stay
   as they are.

What it looks at is what [ilastik](https://www.ilastik.org) looks at: how
bright a voxel is, how steep, how grainy, and which way things run, at several
sizes. A random forest of 100 trees learns from that. On 13 images of nuclei
with known outlines, from the same strokes, the two did equally well (an
overlap with the truth of 0.883 here and 0.884 in ilastik; on single images
they differed by up to 0.025, either way).

- **Looks** is how far round a voxel it looks. Further tells more by texture
  and shape, and takes longer.
- **Each section by itself** leaves out what is above and below, for sections
  that do not line up.
- **Leave empty** is the class that is only what is around the others.
- **With a map of how likely each class is** adds an image for each class,
  hidden, kept as the class's [probability map](#probability-map).
- **Save classifier…** and **Use a saved one…** carry it to another image of
  the same kind, with voxels of about the same size. It says so if they are
  not.

It learns from one image, or one channel of it. At most 40,000 of the painted
voxels are used. It does not work on a segmentation edited in place.

For an image of any size, the block runner uses the saved file and gives the
same classes:

```
import blockrunner as br
br.classify_voxels("brain.ome.zarr", "classes.ome.zarr", "cells_classifier.json", level=1).run()
br.classify_voxels("brain.ome.zarr", "chance.ome.zarr", "cells_classifier.json", level=1, chance_of=1).run()
```

## Probability map

A segment can have an image of how likely each voxel is to be it, on any
scale: from [Compare labels](compare-labels.md) (how sure several people's
labels are), a network, or an atlas. Choose it under **Probability map**.

- **Set the border** makes the segment the voxels whose value is **Border at**
  or more, over the whole volume. Undo puts the old border back, and another
  value sets it elsewhere. It paints over what **Paint over** allows.
- The map moves when the labels' layer is moved, for example by the
  Registration plugin.
- Which map is whose is kept in the link, and with OME-Zarr the maps are
  saved in the labels' folder (`maps/3` for segment 3, up to 134 million
  voxels each). **Correct** on such a folder brings them back, hidden. A NIfTI
  file has no place for them.

## Tool settings and image values

In the job's part of the panel, the tool's settings: the brush's radius, unit
and shape and whether it **paints over** other segments or only empty voxels;
what a fill follows (the segment clicked, or a range of the image's
values) and a 3-D fill's reach; whether the lasso paints or erases
inside, and over what. For a structure, **More settings** has the result
(shown first, or painted at once), what it paints over, the tolerance of **By
brightness**, and the model.

**Image values**: the image whose values limit the tools (by default the
one the grid came from), a **range**, and whether the brush, eraser and
lasso keep to it. **Range from the cursor** sets it round the value under the pointer.

## Saving

**Save…**, near the top of the panel, saves to your computer; so do
the tool bar's save button and the command *Save the label volume*. The line
above it says what is not saved yet. Choose the format beside it: NIfTI (.nii.gz, marked
as labels) or an OME-Zarr folder (in a zip where the browser cannot write
folders). **Only the painted box** saves the box round what is painted,
placed where it was. OME-Zarr writes only the painted chunks, so it suits
large grids, and carries the segments' names and colours (past 1,000
segments, or edited in place, only the colours given by hand: Neuroglancer
gives the rest again, and 100,000 of them would make its metadata
megabytes); NIfTI holds every voxel, without the segments' names and colours.

A **colour image** (a pathology slide, an RGB photograph) is read as its
brightness by the tools that look at the image: fills, patches, quick select
and the models.

Labels drawn on a **DICOM scan** (one opened from this computer) can also be
saved as DICOM, for other viewers and for an archive:

- **DICOM segmentation (.dcm)**: every voxel, with each segment's name and
  colour. **With a report of the measures** adds a second file with each
  segment's volume, and the mean, spread, smallest and largest of the scan's
  values in it.
- **DICOM outlines (RT structure set)**: an outline round each segment on
  each image, as radiotherapy planning uses. A segment one voxel wide has an
  outline round that voxel.

Both name the scan, the patient and the study they belong to, as the scan's
files do, so treat them as you treat the scan. Layers that overlap are saved
together in one file. 3D Slicer opens both in the right place (its Quantitative
Reporting and SlicerRT extensions read them). The [DICOM plugin](dicom.md)
sends them to an archive.

Saves are compressed off the page's main thread and written as they are
made: a NIfTI a few sections at a time straight into its file, an
OME-Zarr folder a chunk at a time, so a large volume is never held whole
twice and the page stays responsive. (A zip, where the browser cannot
write folders, and a NIfTI downloaded rather than written into a file
chosen, are built in memory, compressed.)

While it saves, the panel's status line shows how far it has got. A save
done is said in a message and in Activity. A save that fails says why in
the status line, with **Save again**, and is also
said in a message and in Activity (so a save from the tool bar with
the panel hidden is not missed).

A segmentation edited in place saves as OME-Zarr in one of two ways:

- **Edits only**: the changed chunks, on the segmentation's grid and
  levels, and a note of where the segmentation is (its URL). It is small.
  **Open saved…** (under **New…**) opens it over the segmentation again;
  if the segmentation is no longer at that URL (or has changed size), it
  says so. On its own, the folder shows the changed chunks and nothing
  else.
- **The whole volume**: every chunk, the segmentation's copied a block at
  a time and the changed ones as changed, written into a folder you
  choose, as a job (in Activity, where it can be cancelled). Edits made
while it runs may or may not be in it. It can take long
  for a large segmentation, and needs a browser that can write folders
  (Chrome, Edge).

## Kept in this browser

While you draw, a segmentation layer is also kept in this browser, a
moment after each stroke and at once when the page is hidden or closed
(another tab, the window minimised), so a reload brings it back into its
layer. The first time something is kept, the app asks the browser to keep
it for good rather than clear it when short of space; if the browser
refuses, a message says so.

Removing a segmentation layer in Neuroglancer's layer list closes its
volume once it is kept, to free the memory it held (a large volume and its
undo history can take a gigabyte); Activity says so. Undo brings the layer
back from the copy kept here. If the browser could not keep it (its
storage full), the volume stays open and Activity says that instead.

One whose page was closed, or whose layer was removed, is listed in the
**Kept in this browser** card,
with its size and how long ago it was kept; its title shows the total.
**Open** opens it again as a new layer; **Remove…** (or **Remove all…**)
deletes it from the browser, after asking. Under the list: how much this
site holds in the browser's storage and how much it may.

!!! warning "Save before you leave"
    A copy kept in this browser is not a save: the browser may clear it,
    and the link does not carry it to another computer. **Close** forgets
    it. A segmentation edited in place is kept the same way (its changed
    chunks, and where the segmentation is).

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
