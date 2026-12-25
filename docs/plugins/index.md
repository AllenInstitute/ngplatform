# Plugins

Everything in ngplatform beyond viewing is a plugin: a folder in
[`plugins/`](https://github.com/AllenInstitute/ngplatform/tree/main/plugins)
with a manifest (what the platform shows before loading any code) and its
code. The **Plugins** panel (left column) lists them by what they do, each with a one-line
description, a switch and an *About* guide.

Zarr Vectors, the View aids and the Scale navigator are on by default. The others stay out of the way until
you need them: turn one on in the Plugins panel, or find it by what it does in
**Commands**. The app does not recommend any for the data you open.

## Two kinds

- **Data types** teach Neuroglancer a new format. They run inside
  Neuroglancer's workers and add a source prefix (for example
  `|zarr-vectors:`). They can also declare files they read in place from
  your computer, as virtual stores.
- **Tools** add panels, commands, overlays and views around Neuroglancer: track
  filtering, annotations, segmentation, registration, volume rendering. They work through the
  platform's SDK (`@ngplatform/sdk`): the workspace, the viewer, the docks,
  jobs, storage and sign-in.

## The plugins

| Plugin | Kind | For | What it does |
|---|---|---|---|
| [Zarr Vectors](zarr-vectors.md) | data type | (on by default) | Points, streamlines, skeletons, graphs and meshes from Zarr Vectors stores, and local tractograms, meshes, neurons and point tables as virtual stores. |
| [View aids](view-aids.md) | tool | (on by default) | In the 3-D view: a cube to turn it, views kept as pictures and played as a tour, labels with leader lines for point annotations, and one switch for a clean view. |
| [Scale navigator](scale-navigator.md) | tool | (on by default) | For image layers nested in space (a HiP-CT overview and its zooms): a breadcrumb and the pyramid level drawn in the status line, zoom boxes in the views, Alt+↑ and Alt+↓ to step coarser and finer. |
| [Track filtering](track-filtering.md) | tool | a tractogram or Zarr Vectors store | TrackVis-style groups of the objects that pass through regions. |
| [Proofreading](proofreading.md) | tool | a store set up for proofreading, or a graphene segmentation | Skeletons corrected a node at a time, as in CATMAID, or traced along a branch from the image; synapses; SWC files; segments merged and split, as in CAVE; with other people, a history and undo. |
| [Annotations](annotations.md) | tool | an annotation layer | Labels on the views for figures, measurements, and statistics in a region. |
| [Object table](object-table.md) | tool | a segmentation or Zarr Vectors layer | A row for each object of a layer, or of your own CSV or Parquet table: measure size, shape and brightness, find, sort, plot, go to one, show only some, colour by any column. |
| [Networks](networks.md) | tool | a table of links, a graph file, or a Zarr Vectors layer | A network laid out by forces on the graphics card, in 2-D or 3-D: colour, size, find, choose, filter with charts, and save the layout. |
| [Compare labels](compare-labels.md) | tool | two segmentations of one image | One segmentation scored against another (overlap, distance between borders, where they differ), and several people's labels combined into one (STAPLE, most votes). |
| [Connections](connections.md) | tool | a map of regions, with streamlines or an image over time | How regions are connected: a matrix, measures of the network, and balls and sticks in the 3-D view. |
| [Segmentation](segmentation.md) | tool | a segmentation (label volume) | Label volumes drawn by hand, as in WebKnossos: a new segmentation layer on an image's grid or a copy of a segmentation, a tool bar over the views, a segment list, saving as NIfTI or OME-Zarr. |
| [Registration](registration.md) | tool | two images | Move a layer by hand (as Freeview) or by landmarks; save the transform or the moved image; bend layers with a warp file (ANTs, FSL, SPM, FreeSurfer). |
| [Anatomical rendering](anatomical-rendering.md) | tool | an image | Photorealistic, path-traced views of an image on a GPU: this computer, another over SSH, or WebGPU in the page. |
| [Filters](filters.md) | tool | an image | An image filtered on the fly (mean, median, Gaussian, Frangi vesselness) as a layer of its own. |
| [Slabs and curves](slices.md) | tool | an image | The brightest or mean value through a thick slab in a section, and a section straightened along a drawn line. |
| [Outside tools](tools.md) | tool | an image | Tools installed on your own computer (brain regions, skull stripping, trained networks) run on an image, the result as a layer. |
| [Download region](download-region.md) | tool | an image on a server | A piece of a large image, turned as a section is turned, saved at the voxel size you choose as NIfTI or a TIFF stack, with the size of the download shown first. |
| [DICOM](dicom.md) | tool | a DICOM scan | An archive of scans (DICOMweb) searched, a series opened from it, files sent back; DICOM reports read as a list. |
| [OME Collections](collections.md) | tool | an image inside an OME collection | OME-Zarr collections (RFC-8, draft): open one or make one of a scene's images, each in a tab; see and build how its images relate. |
| [Luxar rendering](luxar.md) | tool | a tractogram or Zarr Vectors store | Chosen Zarr Vectors layers drawn as Luxar draws lines (HDR glow, mitred joins), in the 2-D and 3-D views. |
| [Orientations](orientations.md) | tool | a tensor, SH or peaks image | ODF glyphs from spherical harmonics, tensor ellipsoids and peak lines over an image, finer as you zoom in; direction colour. |
| [Atlas](atlas.md) | tool | a segmentation with a lookup table | A segmentation's regions as a tree (Allen CCF hierarchy, FreeSurfer grouped): search, show a region with its parts, go to it, the region under the cursor, volumes. Fit an atlas to your own brain; count the cells in each region. |
| [Time series](time-series.md) | tool | a 4-D image, or a CIFTI series on a surface | The time course of the voxel under the mouse, pinned voxels and region means in a 4-D image; playing through time; CSV. |

## Switching, adding and writing plugins

- **Turn on** a plugin in the Plugins panel: a tool comes
  on at once, without a reload, and its panel opens in the Tools section. Turning one off reloads
  the page with the same link, so your workspace stays. The choice is kept
  in this browser.
- **Shared links.** A link whose workspace uses a plugin that is off (track
  groups, annotation groups and comments, a Luxar style) says "This
  workspace uses Track filtering, which is off", with **Turn on**. Its
  state is kept in the workspace whether or not you turn it on.
- **The examples.** The S-21-46 and HCP-1065 examples turn Track filtering
  on for the browser tab, for their track groups, unless you turned it off; the
  Plugins panel then offers to *Keep it on*.
- **Try** a plugin without building the app: Plugins → **Add** loads a
  JavaScript module or a Python file from your computer, and reloads it
  after each edit. A plugin from a URL shows its manifest and asks before
  any of its code runs.
- **Write** one: copy the folder of the plugin closest to what you need, give
  it a unique id, and add one line to `plugins/index.ts`. The full guide,
  with the manifest, the SDK and examples, is
  [`plugins/README.md`](https://github.com/AllenInstitute/ngplatform/blob/main/plugins/README.md);
  the [SDK reference](sdk.md) lists what a plugin can import.

## Plugin pages

Each plugin has a page here, written for users: what it is for, how to use
it, and a **Notes from users** section at the end. Anyone can add tips,
workflows, problems and figures there; the edit (pencil) icon at the top
of each page opens it on GitHub. New plugins start from the
[page template](template.md). For what might come next, see
[Ideas for new plugins](ideas.md).
