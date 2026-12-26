# Loading and exporting data

## Data from a URL

**Open** (or **+** in the Layers panel) takes the
address of anything Neuroglancer reads, with its usual prefixes, plus
Zarr Vectors stores:

| Data | Example source |
|---|---|
| OME-Zarr (0.4 to 0.6), Zarr v2 and v3, N5 | `zarr://https://example.org/brain.ome.zarr/` |
| Neuroglancer precomputed: images, segmentations, meshes, skeletons, annotations | `precomputed://gs://bucket/dataset` |
| NIfTI on a web server | `nifti://https://example.org/t1.nii.gz` |
| Zarr Vectors: streamlines, meshes, skeletons, points, graphs | `https://example.org/tracts.zarrvectors/` |
| Others Neuroglancer supports (graphene, DVID, BOSS, render, deep zoom) | as in Neuroglancer |

Or paste it: ++ctrl+v++ anywhere on the window but a text field. A data
URL that says what it is (a format prefix such as `zarr://`, a `gs://` or
`s3://` bucket, or a path ending in `.zarr`, `.n5`, `.nii.gz`, `.trk` and
the like) is added to the scene at once; another web address is asked
about first. A pasted Neuroglancer link or state asks whether to open it beside
the open scenes (the default) or in their place (Undo brings them
back).

`gs://` and `s3://` buckets are read directly. Private Google Cloud buckets
are read with a sign-in from **Settings › Sign-in** (`gs+google://` with a
Google account, or `gs+ngauth+https://` with an ngauth server), private S3
folders you are invited to with the AWS sign-in (`s3+aws://`; the AWS card
lists your folders and adds their datasets), and CAVE-style servers with
middleauth (`middleauth+https://`): see [Signing in](signing-in.md).

### Images without a unit

Some files give no unit of length, and some no voxel size. Nothing is asked
while you look at such an image. The first time you measure on it, or save
something that needs a length, you are asked for its unit, and for the size of
a voxel if the file has none.

- The answer is remembered for that image in this browser, and goes into the
  links you share.
- Change it under the layer's data source in the **Layers** panel (**Unit**), or
  with *Unit of an image that states none…* in **Commands**. A label image
  already painted on it keeps the size it was made with.
- Until you answer, no length is shown: a line has no length, regions are
  counted in voxels, and tables leave sizes empty. A label image or a transform
  file cannot be made without the unit.
- Images that lie on it and have no unit either get the same one.
- Neuroglancer takes an N5 image without a unit to be in nanometres, and its
  scale bar says so until you answer.
- With the unit, the views may turn to anatomy's way up, as for any image of
  that size (Settings › View › **Orientation of the views…**).

### When a file states the wrong size

Some files state a voxel size that is not theirs. In the **Layers** panel, the
dataset's **⋯ → Voxel size…** (or *Voxel size of an image…* in **Commands**)
changes it for this scene: the views, the measurements and what you export use
the size you give. The file is not changed.

### Images with something wrong

Every image is checked as it opens, against a few of its own files. A mark
beside its name in **Layers** says what was found; click it for the whole
story, and to copy a report for whoever keeps the data.

| Mark | What it means | What happens |
| --- | --- | --- |
| A small **i** | The description is wrong, and the files show what is right: another number type, order of axes or compression, a level that is not there. | It is read as the files show. |
| A white triangle | The image can be read in two ways, or something about it looks odd. | It is read as described, or as makes sense, and you are asked once which is right. |
| A red triangle | The image cannot be read, or some of its files are damaged. | A damaged part is left out and counted, not shown as empty tissue. |

- The image's files are never changed.
- The slice views draw no float64, float16, int64 or true/false (bool) numbers,
  so these are converted as they are read, and a small **i** says so. float64 is
  shown to about seven digits; int64 as int32, or as uint64 in an image that
  says it is a label image; numbers too large for that show as the largest there
  is, and the mark says so. Tools and renders read the numbers as they are.
  (Precomputed images in these types are told of, and not drawn.)
- Under **How it is read** you can set each dimension, the number type and the
  order of bytes yourself, or read the image exactly as it is described. Your
  choice is remembered in this browser.
- **Check more of its files** reads up to 60 files of each level and lists the
  damaged ones.
- The check needs the files to disagree plainly with the description. A wrong
  voxel size, a flipped axis or a wrong unit that looks reasonable cannot be
  seen this way.
- A NIfTI file says so when its placement cannot be used, or when it does not
  say which side is left.
- A TIFF file says so when it ends too early, holds another number of images
  than its description gives, or is damaged in places. What can be read is
  shown; damaged parts are 0.
- Zarr Vectors data (streamlines, points, meshes) says which cells are damaged,
  or are listed and have no file.
- A render computer checks the images it reads in the same way, and what it
  finds shows on the same mark.

## Data on your computer

**Open → Open a file…** or **Folder…**, **+ → Local file or folder…** in
the Layers panel, or dropping files or folders anywhere on the window,
takes files or a whole folder. Nothing is uploaded: the files are read in place, in your browser,
only where the views need them. Each one is presented to Neuroglancer as a
chunked store made from it on the fly, a *virtual store*, so a large file
is never loaded whole and coarser levels appear first.

![How a file on this computer becomes a virtual Zarr store: the header is read, the metadata written from it, and chunks made when the viewer asks](../images/virtual-zarr.webp)

| You open | It is shown as | Notes |
|---|---|---|
| NIfTI (`.nii`, `.nii.gz`), Analyze (`.hdr` + `.img`), FreeSurfer (`.mgz`, `.mgh`) | a virtual OME-Zarr image, with a pyramid | Placed by the sform (else qform). A `.nii.gz` is decompressed once and kept in the browser's private storage for later visits. Colour (RGB) NIfTI shows in colour. |
| NRRD (`.nrrd`, `.nhdr` with its data file), MetaImage (`.mha`, `.mhd` with its data file), MRtrix (`.mif`, `.mif.gz`, `.mih` with its data file), AFNI (`.HEAD` with its `.BRIK` or `.BRIK.gz`), MINC (`.mnc`) | a virtual OME-Zarr image, with a pyramid | As 3D Slicer, ITK-SNAP, MRtrix3, AFNI and the MINC tools save them, placed where the file says. Where the voxels are in a file of their own, open the folder that holds both, or drop both together. One axis that is not space (time, or several numbers a voxel) is read. A 3D Slicer segmentation (`.seg.nrrd`) opens as labels. |
| DICOM scans: a folder, however its files are named and laid out, or one file (`.dcm`, `.ima`, or no extension) | each series a virtual OME-Zarr image, with a pyramid | See [DICOM scans](#dicom-scans). |
| TIFF stacks (`.tif`, `.tiff`), OME-TIFF, ImageJ hyperstacks | a virtual OME-Zarr image, with a pyramid (the file's own, where it has one) | Classic and BigTIFF; LZW, deflate, zstd and PackBits, with either predictor; JPEG and JPEG 2000; 8 to 64 bits, 16-bit floats among them; channels and time points from OME and ImageJ metadata, with a layer for each channel (up to eight); pixel sizes in micrometres, centimetres or inches; RGB(A) of 8 or 16 bits a sample shown in colour (16-bit by its top 8 bits). |
| Pathology slides: Aperio (`.svs`), Hamamatsu (`.ndpi`), Philips and other tiled TIFF (`.tif`, `.tiff`) | a virtual OME-Zarr image in colour, with the slide's own levels | Read tile by tile, so a slide of any size opens at once. See [Pathology slides](#pathology-slides). |
| HDF5 images: BigDataViewer (`.h5` with its `.xml`), Imaris (`.ims`), NWB recordings (`.nwb`), and arrays in other HDF5 files (`.h5`, `.hdf5`), such as ilastik's exports | a virtual OME-Zarr image; one for each image where a file holds several | Only the chunks in view are read, so a file of any size opens at once. BigDataViewer's and Imaris's own coarser levels are used, with their channels, times and places; open the folder that holds the `.xml` (and the parts, where the image is split over files), or drop them together. Arrays are taken as z, y, x unless they name their axes (`axistags`, dimension labels); a voxel size is read from `element_size_um`. Packed with gzip, LZF, LZ4, Zstandard or Blosc. |
| MRC (`.mrc`, `.rec`, `.st`, `.map`, also gzipped) | a virtual OME-Zarr image, with a pyramid | Electron microscopy's volumes and stacks, placed by the header's voxel size and origin. |
| Microscope makers' files: `.czi`, `.nd2`, `.lif`, `.oir`, `.vsi` and others | an OME-Zarr image written on this computer | Converted first by a tool you install: see [Outside tools](../plugins/tools.md#microscope-makers-files) |
| refkv vzip archives (`.vzip`), opened with the files they reference (the folder that holds both, or both dropped together) | the archive's own Zarr hierarchy | A Zarr hierarchy whose chunks reference byte ranges of other files (TIFF, CZI, ND2, HDF5 … zarrified by [refkv](https://github.com/d-v-b/refkv)). References to local files are found beside the archive by name; http(s) ones are read with range requests. Codecs Neuroglancer does not read (refkv's TIFF deflate and LZW, the TIFF predictor) are decoded on the fly; JPEG and JPEG 2000 chunks are not read yet. Format version 0, as refkv 0.2.0 writes it. |
| NumPy arrays (`.npy`, 2-D to 4-D) | a virtual OME-Zarr image, with a pyramid | Indexed [z, y, x] as Python imaging code does (the last axis is x); 1-unit voxels. |
| A FreeSurfer subject folder (with `mri/` and `surf/`) | its T1, aparc+aseg and white and pial surfaces | Surfaces in Freeview's colours, drawn as outlines on the slices. |
| Tractograms: TrackVis (`.trk`), MRtrix (`.tck`), TRX (`.trx`), DSI Studio (`.tt.gz`), AFNI (`.niml.tract`), and VTK files of lines (`.vtk`, `.vtp`) | a virtual Zarr Vectors streamline store | Split into spatial cells, with sample levels (about one streamline in 10, 100, 1000 …) for large files; track groups work on them. A large file is read once, and its cells kept in the browser's private storage while it is open; see [Large tractograms and meshes](#large-tractograms-and-meshes). |
| Meshes (`.obj`, `.stl`, `.ply`, `.mz3`, and VTK surfaces, `.vtk`, `.vtp`), GIFTI and FreeSurfer surfaces (`lh.pial` …) | a virtual Zarr Vectors mesh store | A mesh of more than a million triangles opens in cells with simplified levels. The values at the points of an MZ3 or VTK surface come with it. A VTK file does not say which way its axes run: it is taken as RAS, unless 3D Slicer wrote in it that it is LPS. Surfaces are placed in scanner RAS. A surface brings the values beside it (curvature, thickness, `.mgh` overlays, `.annot` and `.label` parcellations, GIFTI shape and label files, and CIFTI beside a GIFTI surface whose name gives its hemisphere: each map of a `.dscalar.nii` or `.dlabel.nii`, and a `.dtseries.nii`'s mean and standard deviation over time and its values at one time point, which the Time series plugin steps through, on that hemisphere's cortex); see [Surfaces](interface.md#surfaces). |
| Neurons (`.swc`, or a folder of them) | a virtual Zarr Vectors skeleton store | One object per tree, with cable length and branch points. |
| Graphs: GraphML (`.graphml`), or an edge list (`…edges.csv`, rows of `source, target`) dropped with its node table beside it (`…nodes.csv`, rows of `node_id, x, y, z`) | a virtual Zarr Vectors graph store | One object per connected component, every edge drawn (cycles too); node positions from `x`, `y`, `z`; each node's degree and other numeric values become properties. |
| Point tables (`.csv`, `.tsv`, `.xyz`, `.parquet`, Feather `.feather`/`.arrow`) and LAS point clouds (`.las`, and compressed `.laz`) | a virtual Zarr Vectors point store | x, y, z from columns named so (or `x_location`, `x_um` …, as Xenium writes transcripts); other columns become properties: numbers, and text (a gene, a cell type) as groups to colour by, search and show alone. Large clouds get coarse levels. |
| AnnData tables of cells (`.h5ad`, or the same written as Zarr), as scanpy and squidpy write them | a virtual Zarr Vectors point store | One point per cell, placed by `obsm/spatial3d` where there is one, else `obsm/spatial` (or a key like it, or `x` and `y` columns); without one, on its map (`X_umap`, `X_tsne`, `X_pca`). See [Cells and transcripts](#cells-and-transcripts). |
| A SpatialData set (its `.zarr` folder) | one dataset per part: images, labels, shapes, transcripts, tables | Each lies where its transform to the space all parts share (`global`) puts it. See [Cells and transcripts](#cells-and-transcripts). |
| A folder of OME-Zarr, Zarr Vectors or precomputed data | the stores themselves | Read file by file. |

### DICOM scans

Open the folder that holds the scan: **Open → Folder…**, or drop it on the
window. Where it holds more than eight series, you choose which to add. The files are found by what is in them, in the folder and those
below it, so exports from a scanner, an archive or a CD open as they are.
Each series becomes a dataset named by its number and description; the
patient's name is not shown or put in a link.

- **What is read:** ordinary slices, multi-frame files (enhanced CT and MR,
  dose grids), Siemens mosaics, time series, and colour. Values uncompressed,
  or compressed as JPEG (baseline, 12-bit and lossless), JPEG-LS, JPEG 2000
  or run-length. Progressive JPEG, high-throughput JPEG 2000, JPEG XL and
  video are not read, and it says so.
- **Values** have the file's rescale applied, so CT is in Hounsfield units.
  Philips files also hold a private "precise" scaling, which dcm2niix uses
  unless told not to: it is not used here, so those values differ from
  dcm2niix's by that factor.
- **Contrast** starts at the window the file suggests for CT only; for other
  scans it is fitted to the values.
- **Place** is where the files say each slice is, in scanner RAS. A CT taken
  with a tilted gantry is shown sheared, as it was taken.
- **A series that is not whole** opens, and a message says what was done. A
  missing slice is left empty. Where slices are not evenly apart, each place
  shows the nearest slice, and the message says how far off that is at most.
  A file cut short keeps the pixels it has.
- Two echoes, or magnitude and phase, open as separate datasets.
- **Segmentations and radiotherapy outlines** open as label layers with the
  names and colours they hold. Open them with their scan (all in one
  folder), and outlines are filled on the scan's own voxels; alone, on a
  grid of 500 voxels across. Segments that overlap go in a second layer. A
  segmentation of a slide (tiled microscopy) is not read.
- **Reports** in the folder are listed by the [DICOM plugin](../plugins/dicom.md),
  which also searches archives of scans.
- **Saving** as DICOM is in [Segmentation](../plugins/segmentation.md#saving).

### Pathology slides

**Open → Open a file…** and choose the slide. Only the tiles in view are read, at the
level that fits the zoom, and nothing is copied or converted.

- **Scale.** The pixel size comes from the file, so rulers and scale bars are in
  micrometres. A file without one shows one unit a pixel.
- **The label and the photograph of the glass are not shown**, because they
  often name the patient. They are still in the file: take care whom you
  give it to.
- **The way up** is as the scanner took it. The views' left and right of a body
  (**Settings › View**) do not apply to a single plane with pixels under 50 µm.
- **Several depths.** A slide scanned at several depths shows the one in focus
  (depth 0).
- **Not read:** NDPI files compressed as JPEG XR, slides with more than 8 bits a
  colour, and other scanners' files (`.mrxs`, `.scn`, `.bif`, …).
- To keep a slide as OME-Zarr: **⋯ → Export as…**.

### Cells and transcripts

Open an `.h5ad` file, or drop a folder that holds AnnData or SpatialData
written as Zarr (versions 2 and 3). Nothing is uploaded or converted.

- **What each cell has.** Every column of `obs` comes with it: categories
  and text as groups (**Colour by** lists them, finds one by name and shows
  it alone), numbers as values, and a cell without a value stays without
  one, drawn grey. The colours scanpy kept (`uns/cell_type_colors`) are used.
  Up to four maps (UMAP, t-SNE) come as pairs of columns to plot in the
  object table.
- **Not read:** the genes' values (`X`, `layers`), `var`, and graphs between
  cells (`obsp`).
- **A SpatialData set's shapes** are points where they are circles, with the
  radius as a column, and closed lines where they are outlines, one object to
  a shape. What a table says of a set's shapes comes with the shapes. A
  table of cells that are in the labels is a dataset of its own, laid on them.
- **Units.** Neither format says what unit its places are in, so they have
  none here (unless columns are named so, as `x_um`): a set's parts line up
  with each other, but not with data in micrometres.
- **Limits.** Transcripts over 30 million rows, and transforms that are not
  affine, are refused with a message. The columns are held in memory.

### Large tractograms and meshes

A tractogram is read once when it is opened, in a worker. The pass copies
the points into spatial cells in the browser's private storage (OPFS),
kept while the file is open and deleted when it is closed or its browser tab is.
Memory holds an index of the cells (about 25 MB for 20 million
streamlines) and the cells last used, up to a budget: 1/32 of this
device's memory, between 64 and 512 MB, or what **Settings › Storage → Local
tractograms → Memory for cells** sets. While the pass runs the
layer waits (its reads are answered "still reading the file" and asked
again).

**How much is copied.** Copying every streamline takes about 1.5 times the
file's size. **Settings › Storage → Local tractograms → Storage per tractogram**
sets the most a tractogram may copy: 4 GB by default (never more than 10 %
of the browser's quota or 80 % of what is free; 0 copies nothing to disk).
Within it, every streamline is copied. Past it, only a sample is: about 1
in 10 streamlines, or 1 in 100, 1 000 or 10 000, the first that fits
(in memory when it is 256 MB or less). The rest of the file is not copied.

| A 4.6 GB `.trk`, 17 million streamlines (measured headless, file in memory) | Copied | Open |
|---|---|---|
| Every streamline (limit set to 10 GB) | 7.3 GB | 73 s |
| 1 in 10 (the default 4 GB limit) | 0.8 GB | 22 s |
| 1 in 100 (limit 0: in memory) | 0.23 GB | 19 s |

A dropped tractogram past the limit asks first: **Open 1 in 10** (the
dataset is named so, `t17m (1 in 10)`), **Convert it** or **Serve it**
with the runner on this computer (see [Jobs on this computer](local-jobs.md)).
Opened another way (Open from device, a folder, a reload), it opens as the
sample and a notice offers the conversion. With a sample, the view,
regions and groups use only the sampled streamlines; Track filtering's
**Run on this computer** reads the whole file. For every streamline of a
large file without the copy, convert it: the store is read a chunk at a
time.

Coarse views come from sample levels (about one streamline in 10, 100,
1000 …, chosen by a hash of each streamline's number, so each level is a
subset of the one before). Track filtering's regions read only the cells
they touch, a sample level first, then level 0. A group's own streamlines,
and **Save .trk**, read just those streamlines from the file. A group of
more points than the page draws whole (8 million) is drawn from a sample
level, and its note says so.

When the browser's storage refuses to grow (a private window keeps it in
memory, with less room), opening fails with a message to open the file
through the runner on this computer instead (Settings › Compute → This
computer).

A mesh of more than a million triangles opens in cells with simplified
levels (by vertex clustering), so the view shows a coarse level first and
finer cells load as you zoom in on a selected object. Surfaces with values
beside them (curvature, labels, time series) are kept whole as one cell.
Binary PLY reads fastest; very large OBJ and STL files still read slowly.

Chrome and Edge remember local files between visits (you are asked to allow
reading them again); links to them work in the same browser while the
browser tab is open. Firefox and Safari open files and folders too, but
forget them when the page closes: see
[Supported browsers](../index.md#supported-browsers).

### Large images: overviews

A large TIFF or NIfTI is shown without converting it. Its coarser levels
are made when a zoomed-out view asks for them, reading the file once
across. A pyramid the file already holds (a pyramidal OME-TIFF's SubIFDs,
or reduced-resolution pages) is read as it is, not made again.

- **Kept between visits, within a budget.** The coarsest levels are kept in
  the browser's private storage: 2 % of the file by default, at most 2 GB
  an image and 10 GB in all. A 1 TB TIFF keeps 2 GB, a 16 GB one about
  330 MB. Coarse levels cost the most to make again and the least to keep,
  so they are kept first. Finer levels are made again from the file when
  you zoom in. Files under 64 MB keep nothing.
- **Building the overview.** When an image of 1 GB or more is first shown,
  you are offered **Build the overview in the background**. It reads the file
  once and keeps what the budget allows, and it appears in the **Activity** dock
  with its progress (you can cancel it). It is also in the Layers panel, in the
  dataset's **⋯** menu (**Build its overview in the background**), beside
  **Clear its kept overview**. A 5 GB uncompressed TIFF (4096 × 4096
  × 160, 16-bit) builds in about 21 s (245 MB/s; reading the file alone
  takes 7 s), and its first zoomed-out view, without the build, takes
  about 21 s; measured headless with the file in memory.
- **Settings.** **Settings › Storage → Overviews of local images** sets
  the budget, lists what each image keeps, and clears it.

Converting to OME-Zarr (Export, below) is still the fastest to view. An
overview is for looking at a TIFF straight away, without waiting for a
conversion or making a full copy.

## Exporting

What can be saved today, and where:

| What | How | Format |
|---|---|---|
| A local image | Layers → the dataset's **⋯** → **Export as…** | NIfTI (`.nii.gz`, `.nii`), FreeSurfer (`.mgz`, `.mgh`), a TIFF stack for Fiji (`.tif`), OME-TIFF (`.ome.tif`) or an OME-Zarr folder (a TIFF holds the voxel size, but not where the image lies): the whole image at full resolution or a coarser level (up to 2 GB), or a box of 256 voxels a side around the position at any level; or, at any size, every level written into a folder chunk by chunk as OME-Zarr in one pass over the file (gzip-compressed; in browsers that can write folders, such as Chrome and Edge) |
| A piece of an image on a server, turned or straight | [Download region](../plugins/download-region.md) | NIfTI (`.nii`) or a TIFF stack, at one of the image's own voxel sizes; the file and the download are sized first (up to 2 GB downloaded) |
| A filtered view (Filters) | the same | As a local image. Each chunk is computed as it is written, so a large view takes a while; the Activity dock shows progress and Cancel |
| A local tractogram | the same | TrackVis `.trk` or TRX `.trx`, with the values at points and of streamlines (a `.trk` holds ten of each at most), or MRtrix `.tck`, the lines alone |
| A local mesh or surface | the same | OBJ, PLY, STL, or its vertices as CSV |
| A local point table or SWC | the same | CSV |
| A local graph (GraphML or edge list) | the same | GraphML, or its nodes as CSV |
| A track group's streamlines | Track filtering → a group, **Output** card → **Save .trk** | TrackVis `.trk` |
| A track group's density | Track filtering → a group, **Output** card → **Make density map**, then **Save .nii** | NIfTI |
| Group statistics | Track filtering → **Statistics** card → **Export CSV** | CSV |
| A transform | Registration → **Save transform** | FreeSurfer `.lta`, ITK / ANTs `.txt`, plain 4 × 4 |
| A moved (registered) image | Registration → **Save image…** | NIfTI (`.nii`, `.nii.gz`) or OME-Zarr |
| A picture of the views | Camera icon → **Picture…** (the Capture sheet): magnified, trimmed | PNG |
| A movie of the views | Camera icon → **Movie: sweep slices or time…** or **Movie: turn the 3-D view…**: a sweep through slices or time, or a turn of the 3-D view | GIF, WebM, MP4, PNG frames (zip or folder); MP4 and a folder in Chrome and Edge only |
| The workspace itself | the link in the address bar, or **Share** | link or JSON |

### Where a result came from

Each file saved has a record of what made it: the version of ngplatform, the
time (UTC), the tool and its settings, and for each image its name, address,
the level read, the voxel size and, when the store's own metadata says, its
DOI, licence and citation. If its files had something wrong, the record says
what, what was done about it, and how you chose to have the image read. An address never has its sign-in, a token or a
signed ending; a file on your computer is given by its name.

- **OME-Zarr**: in the store's attributes, as `ngplatform.record`.
- **PNG**: in the picture's text (`exiftool picture.png` shows it).
- **Every other file**: beside it, as `<name>.record.json`. It is not written
  into a table as `#` lines, which spreadsheets and most readers of CSV take
  for rows. The browser may ask once to allow several downloads. When you
  choose where to save a file, its record still goes to your downloads. To
  save without these files, turn off **Settings › Storage › Save a record
  beside each file**; OME-Zarr, PNG and a zip of a movie's frames hold their
  record inside, and keep it.

The runner writes the files of its own jobs, without a record.

!!! note "Coming"
    Saving large data without making terabyte files: only your edits as a
    small layer over the original (Segmentation does this for label
    volumes).
