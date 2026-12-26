# Changelog

What changed in each version of ngplatform, newest first. A version is a
tag `vX.Y.Z` on `main` with the same version in `package.json`; how to
make one is in [docs/contributing.md](docs/contributing.md#releases).
Settings › About shows the version, the commit and the date of the build
you are using.

## Unreleased

The production polish: the work of an audit of every panel and plugin
(`plans/`), from the crashes up to the release process.

### Label images drawn whole

- A label image no longer opens with holes, its pieces called damaged. The
  part of the app that decodes images said it was ready before all of it had
  loaded, and what was asked of it in between failed.

### Security

- A sign-in lasts until you close the tab. The app's web address is shared
  with other sites, which can read what a browser keeps for it, so Google,
  AWS and CAVE (middleauth) sign-ins and the pairings with runners are no
  longer kept between visits, and those kept before are removed at the first
  start. A reload keeps them; each new tab signs in, or opens the runner's
  link, again.
- Luxar's segment meshes send a CAVE (middleauth) token only to the data
  servers its sign-in server lists, as Neuroglancer does. Before, a server
  that named that sign-in server as its own could be sent the token.
- A runner on a Linux computer that several people use answers only its own
  account's programs. Before, others could read a served file if they had
  its address, and a tractogram or table served by a process of its own
  without one.
- The page no longer sends a runner its pairing token. The runner proves
  that it has it, and requests carry a key that ends with that run of the
  runner, so a program that takes a stopped runner's port gets nothing it
  can use. A runner must be updated together with the app (runner API 2).
- `ngplatform` no longer puts its token on the browser's command line, which
  other users of the computer can list, and the runner's job folders and
  list of served files can be read by its own account only.

### Names and colours for label images

- **SynthSeg** has a lookup table, for its output with and without `--parc`.
  It and the Allen Mouse CCFv3 come first in every list of tables, under
  *Default*.
- A label image you add, or an image you show as labels, is given the names
  and colours of the table its values clearly fit: SynthSeg's or the Allen
  Institute's where they fit, otherwise the atlas that does. A message says
  which, with **Take them off**, and Undo takes them off too. Nothing is
  given when it would be a guess, and scenes opened from a link stay as they
  were sent. The Allen Institute is asked for its table only when an image
  has its region numbers.
- Files called `synthseg`, `annotation_25` or `registered_atlas` open as
  labels.

### Atlases and cells

- **Atlas** fits an atlas to your own brain image: an atlas that BrainGlobe
  keeps on this computer (or an image and its regions in the scene) is
  aligned, bent onto the brain by an installed tool, and its regions are
  written on the brain's own voxels, with their names.
- **Atlas** counts the cells in each region, from a table, a point cloud,
  drawn points or a segmentation of cells. Every cell is accounted for, and
  those near a border are reported apart.
- BrainGlobe's tables of region names (`terminology.csv`) are read as lookup
  tables, with the regions above each.
- The runner lists BrainGlobe's atlases (`GET /atlases`), and a new job,
  `bring`, writes what a warp shows as an image of its own.
- A NIfTI opened by its web address, or by the runner, can be read by the
  plugins (aligning, volumes of regions, the volume view…), as one opened
  from this computer can. Before, only the views showed it.
- An OME-Zarr that says it is a label image opens from the runner as a
  segmentation, not as an image.

### Warps

- **Registration** opens warp files from ANTs, FSL, SPM and FreeSurfer and
  bends layers with them: images, labels and precomputed meshes as you view
  them; tracts, surfaces, neurons, points and drawn annotations as copies with
  every point moved. It works both ways, and with an OME-Zarr transformation
  at an address.
- **Registration** bends one image onto another, and makes a template from
  several, with a tool you installed on your own computer: ANTs, or chunkreg
  for large images. It begins where the views show the two, and says how far
  apart your landmark pairs are after a fit that did not use them.
- FSL's `.mat` and FreeSurfer's `register.dat` were read wrongly against an
  image whose file does not store its voxels along x, y and z (a sagittal
  scan, say): the image was put in the wrong place. Mended. Transforms saved
  as LTA now give such a volume's geometry as its file has it.
- **Align** compares more points, so it finds the right place between two
  people's heads more closely. It refused about half of such pairs as
  uncertain; it now looks again before it does.
- **Export as…** writes tracts, surfaces and points moved by a warp.

### Tools other people made

- **Outside tools**, a new plugin, runs a program made elsewhere on an image,
  on your own computer, and adds the result as a layer. Only tools you
  installed at a terminal are offered (`python -m ngplatform_runner tools add
  NAME`); the page sends a tool's name and checked settings, never a command.
  Described so far: SynthSeg, SynthStrip, StarDist for nuclei, and two
  converters of microscope makers' files.
- A tool is not run on an image it would misread, such as one of several
  channels: the panel says what to export first.

### The tools work alike

- **A box drawn once** is used by any tool: **Use a box…** in Download region,
  Filters, the Anatomical cut and Track filtering lists the boxes in
  annotation layers and in those tools.
- **Filters** can be kept to a box; the image shows as it was round it.
- The tools are listed under **Images**, **Vectors** and **Labels**, each by one
  name, and every one has a **Show …** command. *Filtering* is now **Track
  filtering**.
- A tool works on the layer selected in Layers, and always names it.
- Work that takes time is listed in Activity, and **Stop** ends it there or in
  the panel.
- An error is shown in the panel it is about, with what to do next.
- **Ctrl+Z** takes back the last change in Proofreading too (it was Alt+Z).
- **Runs on** is the one name for where work is done.
- Networks' files, DICOM report text and a classifier saved from Segmentation
  have the record of how they were made.
- Download region no longer leaves its box in the views when another tool is
  open, nor changes the workspace by being opened.
- The command search finds a tool that is on by its name.

### A table of every object

- **Object table**, a new plugin, lists the objects of a segmentation: find,
  sort, colour, plot, save as CSV, with a table of your own beside them. It
  measures size, shape and brightness, in the page for small images and as a
  job for large ones.
- **Class by example**: click a few objects of each class, and the others are
  classed like them by their size, shape and brightness, with a score.
- Large structures are told in millimetres, and a search may leave a column's
  unit out (`size>200`).

### Scores and agreement

- **Compare labels**, a new plugin, scores one segmentation against another:
  Dice, Jaccard, and the mean, 95 % and largest distance between their
  borders, label by label, with a layer of where they differ. The numbers are
  those of MONAI and SimpleITK.
- It also combines several people's labels of an image into one, by STAPLE or
  by most votes, says how each person did, and makes a map of how likely a
  label is at each voxel.

### Files that open

- Scans saved by 3D Slicer, ITK-SNAP, MRtrix3, AFNI and the MINC tools open
  as they are, from this computer: NRRD (`.nrrd`, `.nhdr`), MetaImage
  (`.mha`, `.mhd`), MRtrix (`.mif`, `.mih`), AFNI (`.HEAD` with its `.BRIK`)
  and MINC (`.mnc`), packed or not, each placed where its file says.
- Images in HDF5 files open from this computer, a piece at a time and so at
  any size: BigDataViewer's (`.h5` with its `.xml`), Imaris's (`.ims`), the
  recordings in NWB files, and plain arrays such as ilastik's exports. A
  file of several images lists each. MRC volumes and stacks open too.
- Tracts from DSI Studio (`.tt.gz`), AFNI (`.niml.tract`) and VTK (`.vtk`,
  `.vtp`) open, and surfaces from VTK and Surf Ice (`.mz3`), each with the
  values the file holds.
- DICOM: a folder of scans or a single file, compressed ones too. The
  **DICOM** plugin searches an archive, reads outlines and reports, and
  Segmentation reads and writes DICOM segmentations.
- Pathology slides (Aperio, Hamamatsu, Philips, tiled TIFF) are read a tile at
  a time, in colour. TIFF files compressed with JPEG or JPEG 2000 open.
- CZI, ND2 and LIF files, and by Bio-Formats OIR, VSI and others, are
  converted to OME-Zarr by an outside tool on your computer.
- AnnData and SpatialData open from this computer, and point tables keep their
  text columns, such as gene names and cell types.
- A local TIFF of several channels opens as a layer for each, and one whose
  pixel size is in centimetres or inches opens at its true size.
- **Voxel size…**, in a dataset's ⋯ menu, corrects a size the file states wrongly.
- **Export as…** and **Download region** write OME-TIFF, and Export a TIFF
  stack for Fiji. A tract is saved as TRX too, and keeps the values at its
  points and of its streamlines, which `.trk` lost.
- **Export as…** writes the channel and time point you choose, at the size and
  place shown in the scene. It wrote the first channel without saying so.
- DICOM scans opened from this computer can be exported too.
- A single plane with pixels under 50 µm is shown as it was taken, not turned
  as a body scan is.
- An image of several channels keeps the first channel's colour and contrast.
  Both could be lost while it loaded.

### Networks

- **Networks**, a new plugin: lays out a table of links, or a graph, by forces
  worked out on the graphics card, in 2-D or 3-D, and shows it beside the views.
  Colour, size, shape and label by any column; choose with a click, a box or a
  lasso; filter with charts and a timeline. It reads CSV, Parquet, Arrow, JSON,
  GraphML and Zarr Vectors layers, and saves the layout as CSV, GraphML or a
  Zarr Vectors layer.

### Streamlines

- **Edit streamlines**: take one out or cut it in two with a click, trim at a
  region, smooth, space points evenly, drop strays or short ones, keep the
  largest group. Each step can be undone, the file is not changed, and
  **Save .trk** writes what is shown.
- **Track filtering** missed streamlines, a few in a hundred for a small
  region: those with a single point in one of the file's cells, and those that
  pass a region between two cells. It now finds every one.
- Undo works through several edits of a bundle in turn, and the bundle's row
  says how many streamlines are left after them.
- **Tract values**: an image's values along each bundle and for each
  streamline, saved as pyAFQ's table; tables of other people opened beside
  them, by group or by person. Bundles sorted into clusters, and two bundles
  compared: overlap, distance, volume.

### Connections

- **Connections**, a new plugin, shows how regions are connected: from
  streamlines (how many join two regions, by MRtrix3's rules), from time
  courses (correlation and partial correlation, as nilearn finds them) or
  from a matrix in a file. It gives each region's measures and the network's,
  and draws balls and sticks in the 3-D view.

### Segmentation

- **3-D surface**: a painted segment's surface, shown in the 3-D view or saved
  as PLY, STL or OBJ. It is closed and holds the volume of the segment's
  voxels, however much it is smoothed.
- **Classify the rest**: paint a few strokes of each thing, and a classifier
  learned from them shows its answer over the views as you paint. It makes a
  segmentation of the whole volume, with maps of how likely each class is, and
  can be saved for other images and for the block runner.
- **Probability map**: an image of how likely each voxel is to be a segment is
  kept with it. It moves with the labels, is saved with them as OME-Zarr, and
  can set the segment's border.
- Mesh files say that they are in RAS, which 3D Slicer needs to place them,
  and those that say LPS, as 3D Slicer's do, open the right way round.
- A segment's holes are filled, stray pieces removed, and pieces made segments
  of their own. **Split touching** parts objects drawn as one; **Cut** parts one
  by hand along a line or an outline.
- One channel of an image that has several can be painted on, measured and shown
  in the corner map; before, the tools refused the whole image.
- Slides and other colour images can be painted on and measured; the tools read
  their brightness. Strokes on a very large slide show at once.
- The brush's ring follows the zoom while the mouse is still.
- A segment can be locked, so that no tool changes it. Segments may overlap.
- **To its edge** grows a structure in 3-D from a click, without a model, and
  the brush can paint patches that follow the image's edges.

### Slabs, curves and angles

- A new plugin, Slabs and curves. A section can show the brightest, darkest
  or mean value through a thick slab, in the views you choose, computed as you
  move. And a section can be straightened along a line you draw: along a
  vessel, a canal or a layer, with lengths along the picture those along the
  line, saved as a picture or as values.
- The camera icon has a **page of slices**: a section at even places in rows
  and columns, each labelled, with one scale bar, at the width and dots an
  inch a journal asks for.
- **Scenes side by side**: two to four scenes, a view each, moving, turning and
  zooming together. Any of them can be let go, moved to its own place, and set
  moving along again.
- Annotations has an **Angle** tool (three clicks), and tells the angle
  between two lines, in millimetres whatever the shape of the voxels.

### Tracing neurons

- **Trace**, in Proofreading: click further along a branch and the way there is
  found from the image, with a radius for each node. A click on the right branch
  corrects a wrong turn. Widths can be read for a whole skeleton.
- **Worth a look** lists sharp turns, branches that come back to themselves,
  long jumps and thin bridges.
- **Synapses** can be placed and linked to skeletons, and SWC files read and
  written. The service copies whole CATMAID projects.

### A newer Neuroglancer

- Neuroglancer of 21 December 2026, with the Allen Institute's branch that
  bends images, meshes and points in the browser.
- **Colour by code**, in a segmentation's Rendering tab: a few lines of code
  that set each segment's colour and opacity, and can read its properties.
- Skeletons can be drawn in 3-D as **cylinders**, with or without spheres, lit
  like solid things.
- The plain Neuroglancer page can paint into images on a server that lets it.
  The AWS sign-in stays for reading only.
- The first download is 173 KiB larger for it (60 KiB compressed).

### The views

- **Show as labels**, in the menu of an image under **Layers**: an atlas or
  a segmentation that opened as a picture becomes one, its file read as
  labels (whole numbers, coarser levels picked rather than averaged).
  Labels kept as floats are read too, and TIFF and NumPy labels no longer
  show made-up numbers at coarser levels.
- An image whose type is found out as it opens (one opened through the runner,
  say) is drawn over the others. Two scans no longer add up to white.
- An image from a Zarr ends where its finest level ends. Its coarser levels
  no longer show as large blocks past its edge.
- Slabs, the filters' previews and the small map are right for images whose
  file lists its axes in another order than x, y, z.
- The position under the mouse names the voxel whose value is shown beside it.
- The voxel size of a tilted scan is the scan's own.
- A header opened without the file its voxels are in says which file that is.
- The names of layers over the views no longer cover one another.
- The values under the mouse are shown beside its position.

### A smaller start

- The page downloads about 200 KB less before it starts: the shader's code
  editor comes when a layer's shader code is first shown, and is a plain text
  box until then.

### Data with something wrong

- Every image is checked against its own files as it opens. A wrong number
  type, compression, order of axes, or place for the numbers of a vector or a
  colour is put right when the files show plainly what is right, and a mark on
  the image says so. When it could be either, you are asked once. An image that
  cannot be read says why in words.
- A damaged file is left out, named and counted. Before, the views left it
  blank and said "Ready", and did not look at the checksums Zarr stores.
- The record saved with a result says what was wrong with each image's files,
  what was done about it, and how you chose to have the image read.
- A TIFF that ends too early, holds fewer images than it says, holds images of
  several sizes, is damaged in places or is in a compression that cannot be
  read says so. Before, a file cut in half opened as if it were whole, and a
  damaged LZW tile was drawn as noise; it is now 0, and the rest is right.
- TIFFs compressed with zstd, and of 16-bit floats, are read.
- Every kind of file on your computer that is empty, damaged or a web page
  under another name says so. Streamlines, point clouds and graphs that end too
  early open with what they hold, and say how much that is.
- Why something did not load is said once, without its address.
- Opening Collections over a scene of many streamlines no longer freezes the page
  where drawing is slow.
- Zarr Vectors data with a damaged cell, or one that is listed and has no file,
  says which. Before, what lay there was left out without a word.
- A tool that cannot use a file on your computer says what is wrong with the
  file, not "422".
- The mark opens a sheet with what was found, how the image is read, which you
  can change, a check of more of its files, and a report to copy. The image's
  own files are never changed.
- NIfTI files tell of a placement that cannot be used, two that disagree, a
  file cut short, and sizes no image has.
- The render computer reads and tells of the same images in the same way. One
  damaged file no longer stops a render. `python -m ngplatform_render.examine
  IMAGE` checks an image, and `movie check` the images of a plan.
- Images in float64, float16, int64 and true/false (bool) numbers show in the
  slice views, which stayed blank before: they are converted as they are read,
  and the mark says so.
- A plugin added from a web address asks once on each visit before it runs.

### Movies that flow through their keyframes

- The camera no longer stops at every keyframe: it flies through them, and a
  steady turn stays steady. Half a turn goes round the specimen; it went over
  the top. A zoom keeps what it flies to in view.
- Cuts and crops move with the camera. One that only some keyframes have
  drifts in from outside the specimen and out again; it used to appear at its
  keyframe.
- Fading the image out, a region, another preset or another light map is a
  dissolve between two pictures. The image stayed solid to the last step.
- Movies made in the browser move the cuts, crops, densities, exposure and
  light too, along the same curves.

### A piece of a large image

- **Download region**, a new plugin, saves a piece of an image too large to
  download whole. Turn a section, line the box up with it, and choose a voxel
  size: the file and the download are both sized before anything starts. The
  values are recalculated along the box, or the stored voxels copied. NIfTI or
  a TIFF stack, up to 2 GB downloaded a save.
- A dataset's menu in Layers lists what plugins add to it (`datasetActions` in
  a manifest, until now shown nowhere).

### Close views and long movies on the render computer

- A close view of a streamed image comes to rest. It started again whenever
  a late piece of the image arrived, and never got past a few samples.
- A movie can be drawn in parts, on several GPUs, and goes on after it was
  stopped: `movie render plan.json --into FOLDER --part 2/8`, then
  `movie join FOLDER`. A frame's grain is its own, whichever part draws it.
- `python -m ngplatform_runner cluster movie NAME PLAN --parts N --dry-run`
  writes a Grid Engine job for it, one GPU a part. It submits nothing.
- Streamed views draw thin things floating in fluid, such as loose vessels and
  debris. The coarse level averages them away, and they came or went with
  what else was in the GPU's memory.
- Movies rendered with `--streaming` and no size give the image its share of
  the GPU's memory. They took the least there is, and drew every frame in
  many tiles.
- Neuroglancer precomputed images are streamed too, sharded or not, so a movie
  can go from a whole EM volume to its finest voxels.
- What a streamed view needs of the GPU's memory no longer grows with the
  image: the list of pieces it asks for took 20 GB for an EM volume of
  5·10¹⁴ voxels, and takes 64 MB.
- The first pieces of a streamed image stay in the GPU's memory. On a busy GPU
  the emptying of that memory could run after they were loaded, and the image was
  drawn dark, or from its coarse level, until the session was opened again.
- A streamed movie that has faded its image out draws its objects alone. It went
  on looking for the image's finest pieces, and such frames took many times longer.
- A movie asked to stream an image that cannot be streamed stops and says why.
  It drew every frame from the coarse level alone.
- The runner installed with pip has the parts for streaming and splats.

### The same place and value in every reader

- The sections, the tools and the runner place an image alike, checked on one
  set of small test images. N5 images rendered by the runner were half a voxel
  off, and OME-Zarr 0.6 ones could be the wrong size with axes swapped. An N5
  store's own axis order is followed, and one with several channels is refused.
- Every reader knows the same units. Inches were read as millimetres; an
  unknown unit is now an error that names it.
- A filtered image keeps the affine or rotation of its source.
- Private images (`gs+google://`, `s3+aws://`, ngauth and middleauth) can be
  measured, segmented and registered.

### Images that state no unit

- The first time you measure on an image whose file gives no unit (or save
  something that needs a length), you are asked for it, and for the voxel size
  if that is missing too. It is remembered for that image, and can be changed
  under the layer's data source. Until then no length is shown; a line used to
  read 0 mm.
- An N5 image without a unit was in micrometres to the tools and in nanometres
  to Neuroglancer. It is asked about like any other, and both use the answer.

### Pieces of an image that could not be read

- A file on your computer, or an image a tool makes, no longer now and then
  opens blank just after the app's first start or an update. The process
  that reads images could be started before the part of the app that hands it
  local files was in charge of it, was told by the web server that there
  were no such files, and drew every piece as empty. It now asks the page.
A lost connection or a server in trouble is no longer taken for an empty
piece of the image. It is asked again, then Activity says which image has
parts missing and how many, with **Try again**. Numbers and saved images made
with pieces the server refused (403) are marked as incomplete; when it
refused them all, or the connection was lost, they fail and say why.

### Licence

ngplatform now has its licence text, Apache-2.0, in `LICENSE`, and a `NOTICE`.
The guide's *Licences and notices* page lists the software, fonts, colour maps,
label tables and models it uses, each with its own licence. Settings › About
links to it, and the copy for your own computer carries all three.

MedSAM2, the first model in Segmentation, is marked **Research and education
only** where it is chosen and when it is downloaded: that is what its authors
allow the weights for. We had called it Apache-2.0, which only its code is.

### Installing ngplatform on your computer

- The guide installs it from the repository. It said `pip install ngplatform`,
  but that name is not registered on PyPI yet, so it could one day have
  fetched someone else's package.
- `ngplatform update` works. It refused every deployed app it downloaded.

### Where a result came from

A saved table, tractogram, transform, image, picture or movie has a record of
its app version, time (UTC), tool and settings, and each image's address
(never its sign-in), level, voxel size and, when its store says, DOI, licence
and citation: in `<name>.record.json` beside it, or inside an OME-Zarr or PNG.
Settings › Storage turns the files beside off.
Settings › Developer › **Save problem report…** writes the facts for a bug
report, shown first and sent nowhere.

### First use

- **Show me round**, a short walk through the window, from the **?** beside
  the GitHub logo. Each step points at the control it describes, and the last
  opens an example or leaves the page as it is. It never starts by itself.
  The Help menu now has a book icon.
- **Commands** (Ctrl+K) also finds the tools that are off, for what is typed:
  *measure* finds Annotations, marked **off**, and choosing it turns it on and
  opens it.
- A link that does not open says why, once: the server did not answer or
  refused, nothing is at the address, it is a web page, or it does not let
  other sites read it. Zarr Vectors links open without naming their format.
- Every tool writes a length the same way: "138 mm", not "0.1379 m".
- A cross-section saved alone as a picture has its own scale bar, and the
  views to choose from no longer count a layer's brightness chart as one.
- Tab moves on from the shader code box instead of typing into it
  (Ctrl+] and Ctrl+[ indent).
- **Export as…** is listed for every dataset, greyed with the reason where
  it cannot be used. The guide has a First steps page.

### Every plugin reviewed

Each plugin was gone through for what it is for and how it is used, and its
panel made again round that. Colour schemes are shown as the colour maps
themselves, everywhere.

- **Atlas** says which table of names fits a label image and applies it in
  one click. Left and right volumes stand side by side with the level they
  were measured at. Click a region in a view to find it in the tree, or in
  the tree to go to it. Label images without a table are listed by number.
- **Filters** shows what each filter does to the image in view; pressing one
  applies it. New: sharpen, find edges, even background (in the browser
  only for now). A line over the sections, or a button held, compares before
  and after.
- **Scale navigator** has a map of the whole image in the corner of the first
  section once zoomed in, with the view and the finer images outlined: press
  or drag to go there.
- **Registration** aligns one image to another by their brightness, whatever
  their contrasts. A result it cannot trust is not applied, and the panel
  says why. Check compares the two blended, in squares, or either side of a
  line you drag.
- **Time series** plots the voxel at the crosshair from the start. A map
  shows the voxels whose curves change like it, a region's mean or blocks of
  a stimulus.
- **View aids**: a cube with the directions named turns the 3-D view. Kept
  views are pictures to press, reorder and play as a tour. The 3-D view's
  switches are in one **View** menu.
- **Orientations** shows directions as soon as an image that holds them is
  open, reads one voxel out in words, says how the file is read, and offers a
  fix when an axis, the order or the basis looks wrong.
- **Segmentation** asks what you want to do (find the whole organ, pick out a
  structure, paint, correct labels) and shows only that job's tools. It
  always says whether your work is saved. The organ mask no longer cuts the
  rim of a brain whose background was already removed. A structure is
  followed section by section (MedSAM2) unless you choose another way.
- **Anatomical rendering**: Take a picture path-traces the view, says how
  long is left and saves it. The looks are listed by name with their colour
  maps. Without a graphics card the 3-D view is drawn simply, and the panel
  says so.
- **Annotations** has one row of tools (P, L, Y, B, O, T) that draw at once,
  with the size shown as you draw. Selecting one shows the image's value,
  profile or statistics there. The statistics of all of them save as CSV.
- **Collections** shows the scene's images as a collection and makes it with
  one button. Each image says where it lies and what is wrong with it. Links
  between spaces in different units are now scaled correctly, so an old file
  that has them opens at its true size.
- **Luxar**: pick a layer and press Glow, Solid tubes or See through. Lines
  can be coloured by a stored value such as FA. Lines keep their colour over
  bright tissue and on white. The layer's own opacity makes its light
  fainter, so an old link whose layer had a low opacity looks fainter.
- **Track filtering**: press Pick a bundle and click a streamline. Those
  through that place become a bundle, with their count, share and mean
  length, and the rest fades. Counts follow a region as it is dragged.
- **Zarr Vectors**: a layer of streamlines, neurons, points or meshes has a
  card of its own: how many it holds, its colours (by direction, object,
  group or any value, with the colour map, its ends and a histogram), how it
  is drawn and what shows. A shader written by hand is kept until you choose
  another colouring.

For plugin authors: a drawer added with `draw3d(…, { afterSections: true })`
is drawn among Neuroglancer's annotations, so the two hide one another
correctly.

### Mask the organ

- Segmentation has a new card, **Mask the organ**: a 3-D mask of the whole
  organ in an image, with nothing drawn, from MobileSAM run in the page (no
  runner). It masks 72 sections in three directions and puts them together;
  its edge is set to keep tissue rather than cut it. A click adds a piece
  left out, Shift+click takes one away, each followed in 3-D; boxes drawn in
  a few sections start it again where it missed the organ.
- Without WebGPU the model runs in several workers at once for this, as a
  page on a plain web host has one thread a worker.
- **Use as a mask**, below it, shows an image only inside a segment, as
  Freeview does: in the sections and in this browser's renders. The image is
  not changed, and Remove shows all of it again.
- The range of values an image is rendered over no longer counts what fills
  its last blocks past its edge. A scan whose coarsest level is smaller than
  its block (HiP-CT brain: 14,200 to 14,800) was rendered from 0 up, with too
  few steps left to tell tissue from the fluid round it.

### Filters and rendering on another computer

- **Filters** can be computed on another computer: a runner started with
  the new filter service (`--service filters=…`) appears in the panel as
  **Compute on**. The pieces in view are computed there and are the same as
  the browser's, so the layer and its link do not change. The browser stays
  the default. The service runs the panel's own steps only; other Python
  needs `--allow-code` there, and is shown to you first.
- An image on a workstation's own disk can be viewed and rendered through
  an SSH tunnel. Before, the render service was sent an address that worked
  only on the browser's computer. `--same-as ADDRESS=FOLDER` has a computer
  read its own copy of a public image.
- An image the render service is refused (403, 401) is reported, not drawn
  empty. OME-Zarr images the runner serves are no longer labelled as Zarr
  Vectors.
- `tunnel` has the runner prove that it knows its token before sending the
  token, so another person's program at that port gets nothing.
- `tunnel --start-remote` no longer hangs when the other computer's shell is
  bash, and the log it writes there, which holds the pairing link, can be
  read by your account only.
- A layer that failed because its computer was away opens again when the
  computer answers. **Reload the scene's layers** now really asks again for
  layers that had failed; before, the first failure was remembered until
  the page was reloaded.
- `python -m ngplatform_runner cluster start NAME --dry-run` prints a Grid
  Engine job script that runs the runner on a cluster node, from a settings
  file of yours. It submits nothing.
- `--idle-stop 0:30:00` makes a runner stop by itself, and free the GPU,
  after 30 minutes without use. The cluster script has it. An open page that
  nobody touches is not use; a running job, movie or filter is. Settings ›
  Compute says so in the last five minutes.
- `--socket PATH` makes a runner listen on a file only your account can
  open, in place of a port, for computers others use too. `tunnel` reaches it
  with `--remote-socket PATH`, and the cluster script uses it.
- `--stop-at TIME` ends a runner at a set time. The page shows the time and
  warns 10 minutes before; the cluster script sets it from the wall time.

### Streamed detail on the render computer

- Anatomical rendering's **Finer detail** on a render computer is now
  **Off**, **Box** or **Streamed**. Streamed reads every finer level in
  pages of 16³ voxels where the rays reach them, each sample at the level
  its size on screen calls for. A level switch is spread over a band of
  distances. Stills and movie frames find their pages first, then render
  with them unchanged. Pages are shared by the views of an image and
  counted once in the GPU budget (`volume.streaming` in the service's API).
  The browser does not stream. Streamed samples cost 4–5 times the whole
  volume's alone.
- Streamed views no longer show a regular pattern of stripes over surfaces:
  shadow rays and scattered light keep their collision's level until they
  are 2 voxels of the next coarser level away from the surface.
- A surface's colour is read at the same depth beneath it at every level
  (Box and Streamed), so finer levels no longer turn whiter than the
  whole volume's level.
- Stills that need more pages than the GPU holds, or whose page search
  ends without settling while the pool is nearly full, are drawn in tiles. Movies
  stream every frame and keep their pages between frames
  (`movie render plan.json --streaming`). The pages' GPU memory is by
  default a share of what the render computer has free.
- The live view's first samples are denoised with Intel Open Image Denoise
  (`pyoidn`, in the runner's `render` extra) when the render computer has it,
  guided by the colour and surface normal where each ray first scatters, and
  less with each sample, as before. **Smoothing** (Quality, render
  computer; 0 by default) mixes in that share of the denoised image at any
  number of samples, in the view at rest, stills and movies. At 0 nothing
  past the first samples is denoised: a denoiser also takes away a scan's
  grain and fine structure.
- A still or movie frame whose samples missed pages now renders again only
  the pixels that missed them, once the pages are loaded, not the whole
  frame. A movie's frames after the first search for pages in at most 4
  rounds and leave the rest to that.
- A view's `detail_ratio` (and `movie render --detail-ratio`) sets how fine
  a level streamed samples read: 1 reads no finer than the pixel, with far
  fewer pages.
- A still that is cancelled part way saves what it has (`_partial.png`,
  marked `partial`). A cancel is honoured between a page search's rounds,
  and a plan's summary counts a turn's frames. `movie render --from-frame N`
  goes on with a movie stopped part way.

### AWS sign-in for private S3 folders

- A new sign-in, **AWS**, reads private S3 data a folder at a time: the
  data's owner invites people by email to folders of a bucket
  (`tools/aws/invite.py`), and each reads only those. Sources are
  `s3+aws://bucket/path`; layers' drop-downs and rules offer **None
  (public)** and **AWS** for `s3://` data.
- Settings › Sign-in has an **AWS** card: sign in (the project's own
  sign-in page, in a window), the folders you are invited to, and **Open**
  to find their datasets and **Add** them. An **AWS sign-in setup** card
  takes the project's settings; the site can have them built in
  (`VITE_AWS_*`).
- Requests are signed in their query string with keys that last an hour
  and read one folder; no AWS SDK. Zarr Vectors stores list their folders
  in S3 too (link arrays and attributes are found as from Cloud Storage),
  and filtered views, meshes and the Zarr Vectors tools read through the
  service worker's new `s3-aws/` route.
- `tools/aws/` makes the AWS side in one CloudFormation stack (user pool,
  invitations, key service) and checks it (`check_sign_in.py`).
- A layer from a bucket whose name contains "zarr-vectors" is no longer
  tagged "vectors" unless it is a Zarr Vectors store.
- Private data opens again: a request is signed for its own method. S3
  refused the `HEAD` requests that ask whether an object is there, as they
  were signed as `GET`.

### Multiscale from what the camera sees

- Anatomical rendering's **Multiscale** now refines only what the camera
  sees. At rest, rays are cast from the camera at a quarter of the view's
  resolution through the level drawn, with the look, crop and cuts, to
  find the tissue they meet and how far light gets into it
  (`visibility.ts`). Only those parts are refined, and of each part only
  the bricks near what was seen are read; the rest stays at the level
  drawn (a brick marked so in the table is sampled from it by both
  renderers). The rays are cast again whenever the view, crop or cuts
  change. **Refine what the camera sees** (on by default) switches back to
  size on screen alone for comparison.
- Bricks are read a store chunk at a time, so each chunk is downloaded
  once, and a view reads within a budget of the store's bytes (chunks read
  lately count nothing).
- **Max GPU usage (GB)** sets how much a view may hold and read: the
  bricks' GPU memory, decimals allowed from 0.1 to 5.7 GB (whole layers of
  94 MB within it), and ten times that read from the store. It is a
  ceiling: the pool grows a layer at a time as views need it, and bricks
  of earlier views are let go first when it is full. A GPU that cannot
  grow the pool keeps the size it has (half the size asked for when it
  has none), in both renderers. The panel says what the view needs at
  full detail, what is being read, and how much of the pool this view
  made. (It replaces the Effort list of 8 December; an Effort chosen
  before carries over as its pool's size.)
- Multiscale uses less memory: bricks have a 1-voxel border (34³, was
  36³: 19 % less a brick); a brick's bytes are let go in the tab once
  every renderer's pool has them (switching renderer reads them again);
  the image chunk worker sends a tool only the part of a chunk it asked
  for, handed over rather than copied; and the path tracer's buffers take
  40 bytes a pixel (were 64). Free slots are found from a heap instead of
  a scan of the whole pool, and the WebGL renderer no longer asks the GPU
  for state while drawing (each query waited for the GPU).
- An image download that gets no data for 30 seconds fails rather than
  waiting for ever; a brick whose read fails or stalls is tried again
  twice.
- **Movie plans**: the Movie card's **Save plan…** writes the keyframes,
  the movie's settings and the scene as one JSON file, and
  `python -m ngplatform_render.movie render plan.json` renders it on any
  computer with the render package and a GPU, with no browser or service
  (`check` says what it makes and which stores cannot be read there;
  `--voxels` reads finer). **Load plan…** takes one back.
- Movies on a render computer blend layers switched on or off between
  keyframes (the image, the labels and each region, the objects) and their
  tint and surfaces: **Layers** chooses a fade (eased or even), a switch
  halfway, or a switch at the next keyframe; a keyframe in a plan may have
  its own, over part of the way. Crop boxes and the light's surroundings
  now move between keyframes too.
- **Cinematic** presets for each HiP-CT organ (`Cinematic: heart`, …):
  illustration colours rather than photographed ones, after cinematic
  anatomy renders. Each tissue band of the scan's histogram has its own
  hue ramp (dark, middle and light colours in OKLab), lightness follows
  the equalised histogram, and opacity comes from a mean free path per
  tissue. The colours are calibrated so that a cut face renders as
  designed. `python -m ngplatform_render.cinematic build` remakes them.
  On the heart's cut faces the spread of hue in the rendered pixels went
  from 8° to 16°.
- Presets may set a **tone** curve: `filmic` keeps the hue of bright
  colours (the default, `aces`, washes bright reds out to pink), and
  **edge colours**: each stop may have an `edge` colour, used where the
  scan changes quickly (the outside of tissue, vessel walls), by
  `edge_mix` and `edge_scale`. The render computer and the browser both
  do this.
- The render service no longer closes a session that still has a still,
  a movie or a splat queued or running.
- Multiscale's status line no longer stays on "1 to go" after the last
  brick is read (the last update could be dropped when it came within
  half a second of the one before).
- **Complete, then render once** reads every brick the view needs, each
  part straight at its level, before the light and the path tracer start,
  then path-traces once to the end with no restarts.
- **Composite** in the Rendering card opens the image as Multiscale sees
  the view, as an OME-Zarr any viewer reads (served by the tab): its levels
  from the finest down to the one drawn, each part the store's own detail
  where the camera's rays saw it, elsewhere the coarser level scaled up,
  with a second layer saying which level each part truly holds. Plugins
  can serve stores of their own the same way
  (`@ngplatform/sdk/page_store`).
- **Surface map** in the Rendering card shows a map of the tissue's
  surface beside the image (the level at each voxel, each region's depth),
  made from the level drawn and the look, crop and cuts.

### The render computer and 16-bit scans with values close together

- The render computer draws 16-bit scans whose values lie close together
  (the LADAF-2021-17 brain at 7.72 µm: tissue and its medium a few tens of
  values apart about 14 000) as tissue, not a block of medium. Their
  values are spread by a whole factor (up to 16) before the transfer
  function's table is applied, and finer detail is put on the same scale.

### Tools column, per-image anatomical rendering, a true view cube

- Tools is a second column beside Layers (folds to its tabs, drags to
  width). Panels with several cards have Collapse all / Expand all at the
  top. Clicking a selected layer folds its row again.
- Anatomical rendering follows the layer selected in Layers: its own
  Render on / Render off, preset, window, colourmap and density. Up to five
  images render together as one volume, the finest drawn where they
  overlap (an overview with its VOIs, placed by their transforms); cuts and
  crops apply to all of them. The Images list, the Centre and view buttons
  are gone (the view cube does that); Remote is the last card, closed.
- The view cube is drawn in perspective, as the 3-D view is, without the
  extra tilt, so its faces match the view.
- Luxar places images by their source transforms.

### Crops and light per image, quarter turns, gliding columns

- Anatomical rendering's crops, camera planes and axis planes belong to
  the image selected; **All layers** beside one cuts every image switched
  on. Images drawn together are both there where they overlap (their
  opacities add), so cutting the overview leaves a volume of interest
  whole. Older links' crops apply to all layers.
- Lighting: **Soft**, **Strong** and **Studio** styles, now in the browser
  too; the key light from the **Front** or **Back** (turning with the
  camera) or a direction fixed in the scene (**Fix it in the scene**).
- Quarter-turn buttons under the view cube (left, right, up, down,
  clockwise, anticlockwise). **Labels** off also hides the names beside
  shapes in the views (the zoom boxes').
- The left columns ease open and shut, the views gliding with them.
- Luxar on a large point store (Zarr Vectors with many small cells) reads
  its cells in groups and no longer freezes the browser; and while Luxar
  draws a Zarr Vectors layer, Neuroglancer no longer reads it as well.
- Anatomical rendering draws a Zarr Vectors point cloud on its own (a cell
  atlas) in this browser: each point a small lit, path-traced sphere in
  its group's colour as the layer colours it; no render computer needed.
- Point clouds, Zarr Vectors layers and a segmentation's chosen segments'
  meshes each have a Render on / off switch, as images do, and are drawn
  in this browser together with the images switched on (meshes as
  surfaces in their segment colours).
- Points and surfaces are drawn at their size: a grid of each voxel's
  distance to the nearest point (fitted to the points, up to 128 M
  voxels) draws a point a voxel in radius and a surface as a shell about a
  voxel thick, where blobs three voxels wide made dendrites and cells
  look bulky; opaque by default.
- A segmentation's meshes are traced as real surfaces in this browser, not voxelised. The BVH is built in a worker with the render computer's algorithm and layout, and is tested against it bit for bit. Dendrites keep their mesh's own thickness, are lit with shadows, are cut by planes, and are drawn with images such as EM. They are path-traced with the volumes: they shadow each other and the volume, take light bounced off them into the held light, and thin branches are blended by how much of a pixel they cover. `npm run e2e:geometry` checks the shader's traversal against the CPU's on a GPU.
- Points and lines are traced too:
  - point clouds as spheres (a quarter of their spacing in radius);
  - streamlines, skeletons and SWC as tubes (the store's radii, else a sixth of a segment).

  Each layer has a Size in the Rendering card. Lines no longer need a render computer.
- Geometry layers have a Surface material in the Rendering card: Opacity (see-through surfaces, path-traced as such), Roughness, Specular and Emission. A change redraws without building again.
- Quality › Geometry sets how many triangles, spheres and tubes this browser reads and traces (2 million unless set, up to 8 million), shared by the geometry layers on; the ABC atlas's finer level can now be read.
- The voxel grid that stood in for points and meshes in this browser is gone; geometry layers no longer take a share of the images' voxels.
- Geometry in this browser takes half the GPU memory (about 55 MB a million triangles, spheres or tubes): vertices shared between triangles and tubes, and a 4-wide BVH with 8-bit boxes.
- **Save still** works in this browser too: the view path-traced at the Output card's size and twice its samples, the geometry read at four times its budget for it, saved as a PNG (transparent where nothing is met). Movies still need a render computer.
- A large segment's mesh is read finer near the camera and coarser away from it, within the same budget: its chunks chosen across the store's levels once the camera rests somewhere new.
- Choosing which groups of a points or lines layer show, or their colours, takes effect at once: every group is kept in the geometry, and nothing is read or built again.
- `npm run e2e:golden` draws one scene (a volume and a mesh) in this browser and on the render computer's CUDA, and compares their depths pixel by pixel (allowing for the computer's float16 depth) and how the light falls across each object (rank correlation of the two pictures' brightness).
- Cut objects are closed: where a cut or crop goes through a traced object, a flat face in its colour closes it (Close cut objects, on by default; off leaves it open). Meshes are wound outward when built so the tracers can tell inside from out.
- Movies in this browser: Render movie and Render rotation path-trace every frame here and save an MP4 (WebCodecs H.264), the camera moving as on a render computer. The MP4 encoder is shared with the capture tool as `@ngplatform/sdk/video`.
- Detail by distance also for Zarr Vectors mesh stores with several levels, and for levels whose chunks do not nest.
- Zarr Vectors: format 0.10.0 stores are read (their metadata moved onto the Zarr Vectors convention; the data is 0.9.4's), and volume meshes (0.10's `element`: tetrahedra, pyramids, wedges, hexahedra; zarr-vectors-py#61) are drawn as their surface, in Neuroglancer's views and in both path tracers, exact across chunks: the faces only one cell has, wound outward, each drawn once. The render computer's reader (runner/ngplatform_render/vectors.py) reads 0.10 metadata too, and splits polygon faces into triangles where it had taken every three indices as one (quads came out scrambled).
- Filtering: a group drawn whole is read from a level small enough to read whole (at most 16 M points), since its streamlines run through most chunks and each chunk is decoded whole. On S-21-46 (38,000 streamlines) it ran the page out of memory at level 1 (744 M points); now level 4. Small shares of points read "~0.39%", not "~0%". plans/track-filtering-scale.md reviews filtering for 50 to 150 GB stores.
- Filtering (and every reader of zstd data): the zstd decoder no longer breaks for good. numcodecs' WebAssembly decoder, once a large array leaves it aborted (out of memory), failed every later decode with "getArg is not a function"; a failed decode is now done again in JavaScript (fzstd), which decodes from then on. Sharded columns read every row in a request per shard, not one per inner chunk: a Zarr Vectors store's object attributes (S-21-46's streamlines, ten million objects) read in about 30 s, not three and a half minutes, before filtering can start.
- Anatomical rendering in this browser: segments' meshes (MICrONS cells, say) are read once. Each segment is first read at its coarsest level (its levels, bounds and a first look), not at an equal share of the budget; every read of a segment goes through its kept pieces, so choosing levels and then chunks by distance reads only what is new; and readers' workers are handed on from read to read, keeping the shards' indexes and segments' manifests read. On the MICrONS example: 209 requests and 5 repeated (the `info` files), against 598 and 238.
- Anatomical rendering in this browser: **Multiscale**, beside Render (in progress, off by default). Each part of an image is drawn at the level its size on screen calls for: the level read whole stays as the base, and regions of it near the camera are drawn from finer levels' bricks (32³ with an apron, in one pool shared by the images), coarse to fine as they arrive. The light and the path tracer start once they have. The Resolution chart shows the mix. Both renderers draw it: the WebGL object and the WebGPU picture at rest share one set of bricks (`adaptive_bricks.ts`: the choice, the reads, the slots and the table, held on the CPU; each renderer copies the slots it lacks into its own pool). WebGPU takes the table as a storage buffer (the depth now shares the picture's buffer, keeping within 8 storage buffers), samples refined regions from the pool, takes the gradient over the finer voxel, and widens the majorants where finer bricks hold values the base does not. plans/adaptive-multiscale.md has the design; `adaptive.ts` the levels' mapping and choice. Hardened: a picture draws with the table it took until it starts again (that table's slots pinned, so new bricks never change it mid-picture, and samples are not mixed); neighbouring regions in view differ by at most a level (the coarser raised while the bricks fit, else the finer lowered); a region keeps its level until its error is well under the threshold (hysteresis); bricks of levels a region has passed through are reused once nothing draws or waits for them, so a full pool no longer stalls refinement; with WebGPU's picture drawing Multiscale, the object gives its pool back (the bricks held on the GPU once). `tableSample` is the CPU's copy of the shaders' lookup, tested against each level's values.
- Anatomical rendering: **Resolution** in the Rendering card, a chart of the image's levels (as Neuroglancer's resolution charts): a column a level, finest on the left, its bar how much of the image is drawn at it, and the levels drawn in words (in this browser one level over all of it; on a render computer its level and, with Finer detail, the finer region where the view looks). The render computer reports its store's levels and the region it holds (`X-Detail-Held`).
- Atlas: an image layer that looks like labels (its name or store says labels, seg, dseg, aseg, aparc, parc, atlas or synthseg; an atlas opened as an image) is offered with **Use as segmentation**, which makes it a segmentation layer (one undo step) and shows its regions. Before, the panel said there was no segmentation.
- Anatomical rendering: a layer hidden in Layers (its eye off) is not rendered.
- Anatomical rendering in the browser: a segmentation's meshes are no longer downloaded twice. Neuroglancer's own drawing of the layer is hidden from when the renderer starts reading it, not once it has finished: MICrONS cells made 300 requests of Neuroglancer's beside the renderer's own, each waiting on the other. More of a mesh store's cells and fragments are read at once (16 cells, 24 fragments each).
- Anatomical rendering in the browser: segments' meshes (MICrONS cells, say) no longer restart the path tracer as they come in. Their meshes are read in stages (an equal share each, then levels shared out, then chunks by distance once the camera rests); the light is held and the view path-traced once the last stage is read, the preview showing meanwhile. Before, each stage started them again.
- Anatomical rendering in the browser: an image switched off (or replaced) has its read cancelled, so the next one does not sit at "waiting to read the image" until a large read it no longer needs (a whole-organ overview) ends.
- N5 images (`n5://…`, as the Human Organ Atlas serves them) are read in the browser: anatomical rendering with "This browser" and the other tools on the image reader (raw, gzip, zlib, blosc and zstd blocks; edge blocks padded; big-endian values). Before, only the render computer read them, and the browser said it "reads stores over http(s), gs:// and s3:// only".
- Anatomical rendering in the browser: a surface less than opaque (a mesh at opacity 0.42, say) is path-traced smooth, not speckled: the camera's first hit met it by a fixed chance per pixel, so the same pixels were left out in every pass; and the picture is blended by how much each pixel is covered, not cut at half (in two passes where the GPU cannot blend one output alone). Light gathered at such a surface is no longer dropped where the ray goes on to the background.
- Anatomical rendering in the browser: thin lines and edges in an image stay sharp as the path-traced picture comes in. The tracer coloured every point near an edge by the tissue on its more opaque side, so a thin bright line spread to both sides and the volume blurred; now only within a surface's thin fringe, as the WebGPU and render-computer tracers already did.
- Interface: quiet surfaces instead of all black, so the parts read as parts: the views stay black, the bars and docks a step lighter, each card (and a dataset's open settings) a step lighter again with a slight shadow, its head lighter still, and fields dark wells inside them; menus and sheets above all of it. In the light theme a white chrome with light grey cards and white fields in them. Cards in the side columns (and a dataset's open settings) sit 6 px in from the column's edges, their content on its usual edge. The error red is a step lighter to stay legible on them. (DESIGN.md has the new rule.)
- Segmentation: **Grow**, **Shrink** and **Smooth** the active segment (dilate, erode, and a Gaussian of σ), by a distance in millimetres, in 3-D or in the section in view; under the segment list and in the command palette, one undo each. Done in tiles, so a segment of any size (on a 0.1 mm volume, a 24 mm structure grown by 1 mm in about a second).
- Plan for 3-D AI segmentation (`plans/ai-3d-segmentation.md`): a MobileSAM volume protocol built on Spread, and nnInteractive on the render computer, after SAM-Med3D and MedSAM2 underperformed on SRB 2026a.
- Segmentation: the AI models' files (SAM-Med3D, MedSAM2) are published on Hugging Face ([akeenlyside/ngplatform-models](https://huggingface.co/akeenlyside/ngplatform-models)) and download from there on first use; localStorage `ngplatform.sammed3d.url` / `ngplatform.medsam2.url` still point elsewhere.
- Open no longer closes the scenes open: a link, a state or an example opens as new scenes beside them (into an empty workspace, in its place), with its plugins' state and datasets; a state of several scenes adds them all. **Beside the open scenes** (on by default) in the Open sheet, or **Replace** when pasting a link, replaces the workspace as before.
- The repository clones on every system: the Zarr Vectors test store no longer has the columns `length` and `Length` side by side (a case-insensitive file system, as on macOS and Windows, kept only one, which broke forks); the case-only collision is tested in memory instead. A test (`tests/repo_paths.test.ts`) fails on paths that differ only in case, names Windows refuses, paths over 180 characters and files over 100 MB. The unused test store `pyr_zstd` is gone.
- Segmentation: the tool bar's tools are in two groups, **Draw** (Move, Brush, Erase, Lasso, Fill, Pick segment, Quick select by threshold) and **AI segmentation**: the new **AI segment** tool (++a++), which runs a model in the page (SAM-Med3D, MedSAM2 or MobileSAM, chosen on the bar or in the panel). Quick select keeps the threshold method.
- Segmentation: **AI 3-D (SAM-Med3D)**, AI segment's default model, segments a structure in 3-D at once from a box or a click in a 2-D view, in a 19 cm cube at 1.5 mm, and refines it with more clicks in any section. SAM-Med3D-turbo (Apache-2.0) runs in the page as two ONNX graphs (tools/sammed3d/ makes them and checks them against PyTorch). It does well when the cube is centred on the structure, so draw the box on a slice through the structure's middle (on an abdominal CT, mean Dice 0.65 over 15 organs so, against 0.71 for SAM-Med3D's own pipeline). The model files (202 MB) download from Hugging Face on first use.
- Segmentation: **AI 3-D (MedSAM2)**, a quick select method that segments a section from a box or clicks and, with Spread (Track), follows it through the volume as MedSAM2 follows an organ through a scan. MedSAM2 runs in the page as four ONNX graphs on ONNX Runtime Web (tools/medsam2/ makes them and checks each against MedSAM2's PyTorch; the tracker matches MedSAM2's own to a voxel in tens of thousands). The model files (86 MB) download from Hugging Face on first use. Quick select methods may now give `propagate`, which Spread uses.
- ngplatform on your computer (docs/guide/local-app.md): installed from the repository, `ngplatform [FILE …]` opens the app in a window of its own (Chrome, Chromium or Edge in app mode), served by its runner at `http://127.0.0.1:8766/app/` with the CUDA renderer when it is installed; the files named open as layers. It follows the deployed site: each build now writes `build.json` and `files.json`, and `ngplatform` downloads a newer deployed build (each file checked) for its next start, or now with `ngplatform update`, unless that build needs a newer runner (`RUNNER_API`). The Python package is now named `ngplatform` and versioned with the app; the Deploy workflow builds its wheel from the deployed build.
- The browser path tracer's batches of GPU work are kept short and sent one at a time, and a lost WebGL context is said as such. Debugging switches: `localStorage ngplatform.gputiming` logs each batch's GPU time, `ngplatform.gpucut` leaves parts of the trace out; `npm run e2e:gpu-timing` times the surface traversal alone (it uses the hardware GPU: not on a GPU that drives a display you are using).
- With WebGPU, an image with geometry layers (EM and its cells, say) gets its path-traced picture at rest from the WebGPU tracer, with the surfaces in it.
- Surfaces less than opaque are drawn whole: blended front to back while the view moves (they showed as a dither of specks), and path-traced at their opacity without rays dropping through them by chance.
- A segmentation's segments are read and built one by one: choosing another reads only it, switching one off takes it out at once, and the levels are shared out so small cells come finer. Hovering a traced cell shows its segment, and a double-click selects it, as with Neuroglancer's own meshes.
- The anatomical renderer draws a scene whose first layer is hidden in Neuroglancer; the layer shown in the views is rendered when none is switched.
- A Zarr Vectors layer can be coloured by any of its attributes again, for example a gene: the attribute search box was hidden by a style that hid every empty element in a stack, inputs included.
- Annotation layers have Point size and Line width sliders (Display), in
  fractions of a pixel; skeleton line widths and label sizes take
  fractions too.

### One left column, views first

- The Tools dock on the right is gone: the tools that are on are a section
  of the left column, below Layers and Plugins, behind a divider that drags
  (or moves with the arrow keys). The views take the width the dock took.
  The section is there only while a tool is on (and listed for the data
  selected), folds to its row of tabs, and opens with its column when a
  tool is turned on.
- The status line (the collapsed Activity dock) takes items on its right:
  plugins add one with `ctx.ui.statusItem(element, { order })`.

### One look, Neuroglancer's chrome included

- The views are a black stage: a new scene, an example or a blank viewer
  draws the margin around the sections near black, and an image's or a
  segmentation's bounding box in a dim grey rather than yellow; links keep
  what they carry. Panel frames are 1 px grey (the focused one light grey),
  the axis labels and the scale bar are captions in the readouts' face.
  Neuroglancer's axis lines keep their red, green and blue.
- Greyscale in Neuroglancer's materials: black panels divided by 1 px
  lines, white at fixed opacities, one hue (Neuroglancer's error red) for
  errors and what deletes. What is chosen or on is inverted, white with
  black words; switches that are on are white, no longer green. The focus
  is a 1 px white outline. The Layers panel numbers its layers as
  Neuroglancer does.
- Values are readouts (`readout()` in `@ngplatform/sdk/dom`): Source Code
  Pro, tabular digits, the unit quiet. A layer's source in the Layers panel
  is a compact line (the store's name, where it is beneath) with copy and
  edit buttons, the whole address in the box while editing.
- What is selected in a list is outlined in 1 px of the text's colour, its
  words strong, no fill and no bar down the left; the item the keyboard is
  on in a menu, and the palette's highlighted command, are inverted. One
  floating style (`float-surface`) for menus, the palette, toasts and tips;
  motion tokens, none with reduced motion; one 16 px icon set in place of
  characters (×, ▸, ✓); selected text, scrollbars and number fields in the
  app's greys.

### The review's fixes

- The left column on one inset: everything 12 px in from either side, one
  step of 12 px for what is nested (a dataset's settings and views, a
  card's body); cards and the plugins there are open at their sides.
- A layer's row tags its kind (`image`, `segmentation`, `vectors`) in the
  muted mono face; labels in the inspector wrap rather than being cut.
- The contrast control: its colour bar drawn in CSS from the colour map and
  range (Neuroglancer draws it in the views' canvas, which the left column
  is not over), the bounds as readouts, Min-Max, 1-99% and 5-95% as one
  segmented control with the preset that set the range inverted.
- A resolution histogram not drawn says so in the theme's words, the
  target's line kept off them.
- No title over the tools' tabs; the palette names each group once, above
  its commands, in sentence case; links and menu items that open a new tab
  end in the external-link icon instead of ↗.
- The status line: "Undo history for this link restored" on opening a link
  whose history was kept; messages that are not errors fade from the line
  after a few seconds; the level chip stays in every layout, the 3-D view
  alone included; the pointer's position after the position bar has units.
- At phone width nothing scrolls sideways: Open is its icon, GitHub is in
  the Help menu, the scene's tab shrinks, and the level chip stays whole.

### A light theme

- Settings › View › Theme: **Dark** (the default), **Light** or **Match
  system**, kept in this browser (not in links) and set before the page is
  first drawn; the palette's **Theme: switch between dark and light** and
  **Black views in the light theme: on or off** change it too. The light theme mirrors
  the dark one: white panels, black type at fixed strengths (each at least
  4.8:1 on its surface), black for what is chosen, the error red a step
  darker (#c53929).
- In the light theme the views are white (the section margin the lightest
  grey), shown in this browser only: never written into the workspace or
  the link, and the dark theme shows the scene's own backgrounds again.
  **Black views in the light theme** (off by default) keeps them black.
- What is drawn over the views follows the views' ground, not the theme:
  in-view handles and their card, the orientation cube, point labels,
  bookmarks and switches, Neuroglancer's axis labels and panel frames.
  Plugins drawing over the views read the colours with `viewInk()` from
  `@ngplatform/sdk/dom`.
- Neuroglancer's own panels shown in the app (its tabs, the key reference,
  dropdowns, completions, tool chips) and the shader editor are covered in
  both: the editor's syntax in greys, told apart by weight and opacity.
- `npm run ui:audit` takes `UI_AUDIT_THEME=light` and `UI_AUDIT_BLACK_VIEWS=1`.

### Fixes that lost data or crashed (Phase 0 and 1)

- The app starts when a plugin fails to load (marked failed in Plugins),
  reloads once for a stale chunk after a redeploy, and reports uncaught
  errors in Activity with their stack; Settings › Developer saves the log.
- Links from other releases: a newer workspace or plugin state is reported,
  not read as if current.
- Sheets stack: a dialog opened from a sheet returns to it; Escape closes
  the top one only.
- Shared image readers: Zarr v2 / OME-Zarr 0.4 (Fortran-order chunk keys
  fixed), size-1 time and channel axes, fill values in the array's type.
- Render service: stills as jobs, views and movies checked before
  rendering, out of GPU memory frees the session, idle sessions closed.
- Segmentation: saving again into a folder no longer brings back erased
  labels. Luxar, Track filtering and Zarr Vectors: late answers ignored,
  undo steps joined, cell caches within their limits.

### One style (Phase 2)

- Type, spacing, control heights and colours as tokens; every control in
  IBM Plex Sans; square corners; `--faint` at 4.5:1 contrast.
- Every panel built from the SDK's shared parts (toggle, checkbox, info,
  slider, empty state, status line, cards), drawn once and updated in
  place.
- Neuroglancer's own controls restyled with the same tokens.
- The docs, the user guide and its figures on the new layout.

### Scale (Phase 3)

- Render service: one GPU budget with admission, a job queue, streamed
  downloads; channel and time point chosen for volumes.
- Track filtering: a million streamlines through a region change, cancelled
  superseded tests, region answers within 192 MB.
- Layers panel: one dataset's change redraws its row only.
- Segmentation: 100,000 segments keep the state small; saves compressed in
  a worker and written as made.
- Zarr Vectors, precomputed meshes and Luxar: shared byte budgets, cancelled
  reads, retries with backoff, one WebGL context for every layer.
- Exports outside Chrome and Edge capped at 1 GB with the reason; a long
  workspace link shared as a file.
- Runners and hosts: requests given up after a deadline, with the
  computer's name.

### Accessibility (Phase 4)

- Sheets are modal dialogs: focus kept inside, given back to what opened
  them. Menus, dock tabs, the Settings sections, the Tools picker and
  Registration's tabs move with the arrow keys; dock resizers and the
  view split move with them too.
- The command palette is a combobox for screen readers; error toasts are
  alerts and stay while hovered; Share is named on narrow screens.
- Reduced motion: transitions, the progress bar and the 3-D views' glide
  (Neuroglancer's and Luxar's) stop.
- OME Collections' graph grouped by coordinate system, readable at 100
  members and usable by keyboard; the Atlas tree by keyboard, and Show
  all keeps the 3-D meshes.
- `npm run ui:audit` checks names, roles, tab order and alt text.

### Checks (Phase 5A)

- CI on pull requests and by hand only: typecheck, both test suites, the
  runner's tests, the build and a bundle-size budget.
- The browser smoke test waits on the app's state and serves its own data
  and runner; UI modules have unit tests in a DOM.
- Docks open on the tab last chosen; a menu closes on an Escape pressed at
  once.

### Security and release (Phase 5B)

- A Content Security Policy in the built page: no inline script, no
  `<object>`, no `<base>`; what it allows and why is in
  [docs/dev/security.md](docs/dev/security.md).
- The console's `window.viewer`, `window.engine` and `window.workbench`
  only from the dev server or with `?debug` in the address.
- A plugin from a URL says plainly what it can reach before it runs.
- Settings › About: the version, the build's commit and date, the
  Neuroglancer commit, each runner's version. A runner older than the app
  needs is reported, with what to do.
- IBM Plex served with the app instead of from Google Fonts; Pyodide's
  scripts checked with Subresource Integrity.
- The app opens offline once it has been opened online: the service worker
  keeps the page and its startup code.
- A loading screen while the startup code downloads.
- A deploy workflow (by hand), this changelog, `npm run lint` (ESLint),
  `npm run check:neuroglancer` for the Neuroglancer pin.

### Loading big chunks (performance step 2, Neuroglancer fork)

- Downloads are limited by the size of the chunks in flight as well as their
  number: on a 50 Mbit/s link a quarter of an SRB 2026a view (192³ chunks)
  shows after 8 s instead of 26 s, and the view fills in steps instead of all
  at once at the end. Small-chunk stores load as before; on a fast link the
  limit rises by itself. Settings › View › Loading: "Data downloading at
  once".
- While a 2-D view moves it asks for one level coarser, and a download that
  is mostly done is finished rather than cancelled: a fast pan over
  S-21-46 makes 75 requests instead of 332 (7% cancelled instead of 58%) and
  shows 93% of the view during the move instead of 60%. On by default;
  Settings › View › Loading: "Download a coarser level while moving".
- Sub-chunks of one shard needed together are read with one request.
- At most six decode workers, and a worker that decoded a very large chunk
  is replaced, so its memory is given back.

### View aids in the 3-D view

- A new plugin, on by default, after Siemens' Cinematic Anatomy: an
  orientation cube in the 3-D view's top right (lettered R/L, A/P, S/I for
  anatomical data, else by axis; click a face, edge or corner to look from
  there; Realign to the nearest standard view), labels at the view's sides
  with leader lines for point annotations that have a description (painted
  into captures), a Graphics switch that hides the axis lines, the box, the
  scale bar and the aids and puts back what was on, and camera bookmarks in
  a strip of thumbnails along the view's bottom edge (fly to one, rename,
  replace, delete, Play), kept in the scene. Every action is in the command
  palette. See docs/plugins/view-aids.md.
- Plugins can ask for a small picture of the 3-D view (`viewer.thumbnail`;
  with `"3d"`, of the 3-D view only, whatever the layout, once what it
  shows has loaded): a bookmark made in a four-panel layout, or just after
  the view changed, has its picture; with no 3-D view, its name alone.
- The orientation cube is drawn turned a little more than the view (12°
  to the side and from above), so face-on it still reads as a cube; its
  edges, thin, carry the axis colours.
- On a 3-D panel narrower than 560 px the switches beside Sections (Cube,
  Labels, Graphics, Zoom boxes, any plugin's) fold into one View menu, so
  the row never wraps.

### Scale navigator for nested images

- A new plugin, on by default, for image layers that lie inside one
  another, as a HiP-CT overview and its zooms do: the status line shows the
  layers holding the position, coarse to fine with their voxel sizes
  (click one to frame it), and the level of the selected layer's pyramid
  Neuroglancer draws at this zoom (`level 4/7 · 323 µm`, read from what it
  drew; worked out and marked ≈ when no section draws the layer). The
  views show a grey box, with its name and voxel size, where each finer
  layer lies; clicking it frames that layer. Alt+↑ and Alt+↓ step to the
  coarser and the finer layer. See docs/plugins/scale-navigator.md.
- Plugins can read a layer's box, voxel size and pyramid levels
  (`viewer.layerBounds`) and the level drawn (`viewer.renderedLevel`);
  shapes in the views can have a caption, be links (`onClick`) and hide
  when small (`minSize`); switches beside Sections take an `order`.

### Anatomical rendering as an object in the 3-D view

- The rendered image is an object in the 3-D view, drawn in this browser
  with every frame's camera: it turns, pans and zooms with the view at once
  (no picture stuck to the screen while the camera moves), and other layers
  go behind and in front of it by its depth.
- Its light is path-traced into it in this browser over a few seconds after
  the light, preset or cuts change, and stays fixed to it as the view turns;
  the host's stills and movies are lit the same way.
- Quality › "Path-traced picture when still" (off by default) shows the
  host's full-detail picture of the view when the camera rests.
- At rest, the object is path-traced where it is, in this browser, as the
  render computer path-traces (it starts speckled and clears within a second
  or two), and is drawn quickly again as soon as the camera moves.
- Quality › Object: how much of the image the object holds (64 million
  voxels by default, up to 512).
- Camera planes (Crops) stay where they are set, several of them, each set
  again from the view by its camera button.
- Rendering in this browser reads `gs://` images (it asked for a `gs://`
  address, which a browser cannot fetch: "Failed to fetch"), and the
  colourmap editor (histogram, stops, shift and compression, window) works
  there too, from the level of the image it holds.
- Anatomical rendering renders in this browser by default; a render
  computer is chosen in its Remote card. A browser without WebGPU still
  draws and path-traces the object (WebGL), with a note, not an error.
- The light held in the object comes in as its paths gather, so it is never
  blotchy while it is worked out.

### The Layers panel: a card per dataset

- Each dataset in the scene is a card: its row, and, opened, the card grown
  to hold its settings in one box with the row (the selected dataset's in
  green). Its source (URL, details, transform) is part of the card, at its
  top; below it the layer's tabs (Rendering, as Display is now called,
  Annotations, Segments, Schema, as its type has them). Selecting a dataset
  opens its card; its arrow opens and closes it, and several may be open.
  The selected layer's controls no longer sit under the list.
- The Tools dock shows its tools as tabs (kept together by kind), in
  place of the menu that picked one.
- On/off switches are round again (a round knob in a round track); the
  other controls stay square.
- The 3-D view starts radiological for anatomy, as the cross-sections do:
  from the front, superior up, the patient's right on the screen's left
  (neurological: from behind). Reset the rotation goes back to it.
- The top bar's Neuroglancer button is back: this scene in Neuroglancer,
  in a new tab.
- The colourmap editor: the colourmap (a bar under the histogram) and
  the histogram are each dragged to move them and compressed in place
  (the bar's ends, Shift-drag, or the wheel), not with sliders only; a
  black-to-white strip of the image's own grey values under the
  histogram; the view stays put while you tune (Ctrl-wheel zooms,
  double-click fits); each drag one step to undo. In this browser the
  image is read over all its values for rendering, as the render
  computer reads it: the densest tissue was cut off at the 99.5th
  percentile, so presets fell partly past the histogram's end. The
  histogram's bins are centred on their values.
- Every preset is offered when rendering in this browser too: the HiP-CT
  organs (kidney, heart, lung, liver and the rest), their colours placed
  through each scan's tissue histogram as the render computer places them,
  with the photographs they come from.
- The presets have contrast: the organ presets spread their lightness over
  each organ's own tissue values (most organs had shown their tissue in one
  colour), hues as photographed; the brain, histology and translucent
  presets run from dark to light. New **General** presets suit any scan:
  greyscale (black to white), greyscale inverted (white to black), anatomy,
  thermal, viridis, soft tissue and bone, and glass. The Preset box groups
  them: General, HiP-CT organs, by modality, from a file.
- Brain presets show grey and white matter apart: each class of the preset
  is matched to the same class of the scan (found from the scan's own
  tissue), not one histogram to another, which put most of some brains'
  white matter in grey matter's colours. The HiP-CT brain, MR T1, BigBrain
  and HiP-CT organ brains, on the computer and in this browser alike.
- Brain presets show the tissue's whole spread, not two tones: lightness
  from a contrast-limited equalisation of the tissue's histogram, hue along
  the photographed shades, the dense tail in the vessels' hue; and cuts
  are shaded as cut tissue (less surface shading, no inset, more exposure),
  so deep nuclei, the internal capsule, cerebellar folia and the cortical
  ribbon all show on a cut.
- The HiP-CT organ presets are made the same way: lightness from the
  organ's own tissue histogram, hue along the photographed tissues, the
  dense tail (valves, capsule, calcification, lens) in its own hue, and
  cuts shaded as cut tissue; kidney pyramids, liver lobules, splenic
  nodules, placental cotyledons and testicular septa show on a cut.
- Surfaces show their tissue's colour, not the partial volume's: the
  partial-volume tail holds its colour while it fades, and a preset's
  inset now applies only where a collision lies in a surface's partial
  volume (never inside tissue, so cuts keep their colours), on the
  computer and in this browser alike. Brain exteriors are no longer
  nearly black.
- Percentile presets (HiP-CT brain, the default; Translucent tissue; MR
  T1; histology) on a specimen in a mounting medium take percentiles of the
  tissue alone and are clear outside it, so an organ in its jar is no
  longer rendered as a block of medium; scans without a medium are placed
  as before.
- Tools are no longer recommended for the data (the Layers panel's Tools
  for this data, its toasts and their setting are gone); a workspace that
  uses a tool that is off still says so.
- An empty scene is an empty viewer, with no card over it; **+** beside
  Data (and Add data… in an empty list) opens the Open sheet rather than a
  menu. A new annotation layer is in the palette.

### A quieter look

- Neuroglancer's black and neutral greys with a light-grey accent: what is
  selected (a bar down the left and a tint), the primary button, tick
  boxes, sliders, the chosen tab, progress and the focus ring. Green only
  for an on/off switch that is on; red and amber appear as words and an
  edge (a delete is grey with red words until the pointer is on it).
- Source Sans 3 and Source Code Pro (Adobe, SIL OFL) in place of IBM Plex,
  set at one x-height; numbers, units and captions in the UI font with
  tabular figures, monospace only for addresses, paths, code and logs.
- Fields are black wells, cards a raised head with no outline, menus,
  tips, toasts and sheets a step lighter than what they float over; hover
  and pressed are white layers; the chosen tab is underlined.
- One heading style in a panel, in sentence case; type, spacing (a 4 px
  grid) and pointer targets (at least 24 px) as tokens.
- A dataset's row: an eye shows or hides it, and its state follows its
  name only when it is not ready (a turning ring loading, a red triangle
  failed).

- Zarr Vectors layers (points, lines, meshes) are coloured by their
  segments, by a group the vertex belongs to, or by an attribute, in the
  Display tab's Vertex colour section: a store's taxonomy (its tiers, the
  groups' names from its AnnData header, the store's colours or a
  palette) with the groups shown chosen from a searchable list; any of a
  store's attributes (a gene panel's hundreds: type to search, loaded
  when chosen) through a colour map between a low and a high control,
  outside them hidden if asked. A store with a taxonomy opens coloured by
  its coarsest tier; one with more attributes than load at once says so
  and loads that tier's.
- Objects (on a render computer; the first step of
  `plans/path-traced-geometry.md`): a precomputed segmentation's chosen
  segments drawn as their meshes, path traced as exact geometry, and the
  image within them at the finest stored level within a voxel budget, with
  no bounding box: only the pages the meshes pass through or enclose are
  read, each voxel kept by the parity of a ray's crossings, and held as
  bricks found through a page table. Surfaces from clear to opaque, the
  image within on or off, tinted by the segment's colour. The Objects
  card; the meshes' reader (multi-resolution Draco, sharded or not, and
  legacy) and a BVH built on the GPU.
- Anatomical rendering reads Neuroglancer precomputed images too (the
  MICrONS EM, `precomputed://gs://iarpa_microns/minnie/minnie65/em`), in
  this browser and on the render computer: raw or JPEG chunks, sharded or
  not, a scale within the budget.
- Rendering's window ends, cut and plane offsets and box edges render live
  (the object at low resolution) while their sliders are dragged, as the
  colourmap, density and light already did; one undo step when let go.
- Luxar and Anatomical rendering colour a Zarr Vectors layer as the layer
  is coloured (its Vertex colour): by a group, in the store's colours or a
  palette's, the groups not chosen hidden; or by an attribute through the
  layer's colour map between its low and high, outside hidden if asked.
  The store's default (a cell atlas's coarsest tier) counts too. Luxar's
  Colour *As the layer*; the render computer reads only the attributes the
  colouring needs and re-colours a view without reading again.
- Anatomical rendering of a Zarr Vectors layer alone (points, lines or a
  surface in a scene with no image), on a render computer: the layer is
  the scene, in an empty volume about it.
- 3-D views of a store whose coarsest level is sparse (the ABC atlas's 913
  cells) load evenly: a region under an empty coarsest cell is refined
  like any other, where it stayed at the near-empty stand-in (dense
  patches beside holes); a sparse stand-in no longer sets its region's
  estimated size, and thousands of chunks are chosen in a heap.

- Cloud Storage is read through its JSON API in the browser (volume view,
  precomputed reads, collections, orientations, time series, plugin
  offers), so buckets without CORS settings read as they do in Neuroglancer.

### Tools in the views

- Plugins put shapes with handles in Neuroglancer's 2-D and 3-D views
  (`ctx.views`: points, spheres, boxes, planes): a cross-section shows
  where it cuts each, the 3-D view a wireframe. Click one to select it;
  drag its centre to move it, a box's corners and faces or a sphere's
  knobs to size it, a plane's ring to turn it; Alt+scroll scales, arrow
  keys nudge, Escape lets go. A small card over the view's corner, shown
  only while a shape is selected, holds its exact values and actions.
  Drawn over the views with their own canvas, so captures leave them out;
  Neuroglancer's own mouse use is untouched off the handles.
- Track filtering: regions are dragged and sized in any view, their card
  sets AND, OR or NOT, what tracks must do, exact numbers, and deletes; a
  new region starts where the mouse last was in a view, selected.
- Anatomical rendering: crop boxes have corner and face handles, camera
  planes a centre that moves them along their normal and a ring that
  turns them, axis planes a centre; a new camera plane starts at the
  tissue's centre, facing the camera, selected.
- Registration: **Place pairs**, clicks in the views alternating fixed
  and moving landmarks (as BigWarp); landmarks show as numbered points
  that drag. A landmark's card is headed *Pair 1* and shows both points
  and the pair's error after the fit as readouts.
- Registration moves the layer in the views: its box in each 2-D view
  drags to translate it in the section's plane, a ring about the *Rotate
  around* point turns it about the section's normal, and the corners scale
  it (Shift: alike); the same transform the sliders set, one undo step a
  drag. Selected, its card gives the rotation, translation and scale as
  readouts, with Flip and Restore. The panel leads with the moving layer,
  the landmarks (pair count, Place pairs, Save LTA) and Edit in views; the
  sliders are in the Transform section, closed at first.
- Shapes in the views can be frames (`kind: "frame"`: a box turned any
  way, with a ring about a pivot and corner knobs, its drags reported as a
  move, a turn or a scale) and have a card heading apart from their label
  (`title`). The card floats on the overlay grey, 8 px right of the axis
  labels, its values as rows of readouts.

## 0.2.0 — 2026-10-31

The platform around Neuroglancer: datasets, scenes and plugins around a
viewer that shows only data. Deployed to GitHub Pages up to `3c48aba`
(8 November 2026).

- The shell: Open, Share, undo and redo, the command palette, docks and
  sheets; workspaces kept in the browser and shared as links.
- Data type plugins (Zarr Vectors, with GraphML, Parquet, Arrow, LAS/LAZ,
  CIFTI and EM meshes) and tool plugins (Anatomical rendering, Track
  filtering, Luxar, Registration, Filters, Orientations, Time series, Atlas,
  Segmentation, Annotations, OME Collections), on and off in Plugins.
- Google sign-in with several accounts and sign-in rules per bucket.
- The runner on this computer and others over SSH: jobs, serving local
  files, the render service.
- Python in the page (Pyodide), plugins from a file or a URL.

## 0.1.0 — 2026-10-30

The first platform shell around Neuroglancer: open, share, undo, commands
and docks.
