/**
 * Every plugin the app ships, one folder each beside this file. This list is
 * how plugins are installed: a plugin is a manifest plus its code, added
 * here (and, for a data type, its worker modules in ./workers.ts), and built
 * with the app. The Plugins panel switches each on or off (a tool plugin
 * switches on at once; a data type, or switching off, reloads the page with
 * the same link). Zarr Vectors and the view aids are on by default; the
 * others are offered when data they serve is opened (./offers.ts). See ./README.md.
 */
import type { Manifest, PluginModule, VirtualFormat } from "@ngplatform/sdk";
import { ANATOMICAL_RENDERING_MANIFEST } from "./anatomical-rendering/manifest.js";
import { ANNOTATIONS_MANIFEST } from "./annotations/manifest.js";
import { DICOM_MANIFEST } from "./dicom/manifest.js";
import { COMPARE_LABELS_MANIFEST } from "./compare-labels/manifest.js";
import { CONNECTIONS_MANIFEST } from "./connections/manifest.js";
import { NETWORKS_MANIFEST } from "./networks/manifest.js";
import { OBJECT_TABLE_MANIFEST } from "./object-table/manifest.js";
import { ATLAS_MANIFEST } from "./atlas/manifest.js";
import { COLLECTIONS_MANIFEST } from "./collections/manifest.js";
import { DOWNLOAD_REGION_MANIFEST } from "./download-region/manifest.js";
import { FILTERS_MANIFEST } from "./filters/manifest.js";
import { SLICES_MANIFEST } from "./slices/manifest.js";
import { LUXAR_MANIFEST } from "./luxar/manifest.js";
import { ORIENTATIONS_MANIFEST } from "./orientations/manifest.js";
import { PROOFREADING_MANIFEST } from "./proofreading/manifest.js";
import { REGISTRATION_MANIFEST } from "./registration/manifest.js";
import { SEGMENTATION_MANIFEST } from "./segmentation/manifest.js";
import { LABEL_STORE_FORMAT } from "./segmentation/store_format.js";
import { TIME_SERIES_MANIFEST } from "./time-series/manifest.js";
import { TOOLS_MANIFEST } from "./tools/manifest.js";
import { TRACK_FILTERING_MANIFEST } from "./track-filtering/manifest.js";
import { VIEW_AIDS_MANIFEST } from "./view-aids/manifest.js";
import { SCALE_NAVIGATOR_MANIFEST } from "./scale-navigator/manifest.js";
import { ZARR_VECTORS_MANIFEST } from "./zarr-vectors/manifest.js";
import { type Offer, OFFERS } from "./offers.js";

/** What a plugin does, for grouping the Plugins panel. */
export type PluginGroup = "data" | "views" | "vectors" | "images" | "labels" | "annotation";

export const GROUP_TITLES: Record<PluginGroup, string> = {
  data: "Data types",
  views: "Views",
  vectors: "Tractograms and other vectors",
  images: "Images",
  labels: "Segmentations and atlases",
  annotation: "Annotation",
};

export interface CatalogueEntry {
  manifest: Manifest;
  /** A tool plugin's platform module, loaded the first time it is used. */
  load?: () => Promise<PluginModule>;
  /** A data type plugin's Neuroglancer main-thread module, loaded at start when it is on. */
  neuroglancer?: () => Promise<unknown>;
  /** Files a data type plugin reads in place as virtual stores, when it is on. */
  virtualFormats?: () => VirtualFormat[];
  /** Its user guide in Markdown, read when "About" is opened (not in the manifest, which loads with the page). */
  guide?: () => Promise<string>;
  /** One line in the Plugins panel. */
  summary: string;
  group: PluginGroup;
  /** When to offer it while it is off. */
  offer?: Offer;
}

const offer = (id: string) => OFFERS[id];

export const CATALOGUE: CatalogueEntry[] = [
  {
    manifest: ZARR_VECTORS_MANIFEST,
    guide: async () => (await import("./zarr-vectors/guide.js")).GUIDE,
    neuroglancer: () => import("neuroglancer-zarr-vectors"),
    summary: "Opens Zarr Vectors stores, and tractograms, meshes, neurons and point tables as if they were one.",
    group: "data",
  },
  {
    manifest: VIEW_AIDS_MANIFEST,
    guide: async () => (await import("./view-aids/guide.js")).GUIDE,
    load: async () => (await import("./view-aids/plugin.js")).plugin,
    summary: "In the 3-D view: a cube to turn it, views kept as pictures and played as a tour, labels for points, and one switch for a clean view.",
    group: "views",
    offer: offer(VIEW_AIDS_MANIFEST.id),
  },
  {
    manifest: SCALE_NAVIGATOR_MANIFEST,
    guide: async () => (await import("./scale-navigator/guide.js")).GUIDE,
    load: async () => (await import("./scale-navigator/plugin.js")).plugin,
    summary: "Where you are in a large image: a map of the whole and the zoom, in a view's corner; boxes and steps between images that lie inside one another.",
    group: "views",
    offer: offer(SCALE_NAVIGATOR_MANIFEST.id),
  },
  {
    manifest: TRACK_FILTERING_MANIFEST,
    guide: async () => (await import("./track-filtering/guide.js")).GUIDE,
    load: async () => (await import("./track-filtering/plugin.js")).plugin,
    summary: "Picks a bundle out of a tractogram by clicking it, and refines it with regions.",
    group: "vectors",
    offer: offer(TRACK_FILTERING_MANIFEST.id),
  },
  {
    manifest: PROOFREADING_MANIFEST,
    guide: async () => (await import("./proofreading/guide.js")).GUIDE,
    load: async () => (await import("./proofreading/plugin.js")).plugin,
    summary: "Corrects skeletons and segmentations with other people: trace, join, cut, merge, split.",
    group: "vectors",
    offer: offer(PROOFREADING_MANIFEST.id),
  },
  {
    manifest: LUXAR_MANIFEST,
    guide: async () => (await import("./luxar/guide.js")).GUIDE,
    load: async () => (await import("./luxar/plugin.js")).plugin,
    summary: "Draws tractograms, points and meshes as smooth light: glowing, solid, or see-through.",
    group: "vectors",
    offer: offer(LUXAR_MANIFEST.id),
  },
  {
    manifest: FILTERS_MANIFEST,
    guide: async () => (await import("./filters/guide.js")).GUIDE,
    load: async () => (await import("./filters/plugin.js")).plugin,
    summary: "Smooths, sharpens, finds edges or vessels in an image as it is viewed, with a picture of each and a before and after.",
    group: "images",
    offer: offer(FILTERS_MANIFEST.id),
  },
  {
    manifest: SLICES_MANIFEST,
    guide: async () => (await import("./slices/guide.js")).GUIDE,
    load: async () => (await import("./slices/plugin.js")).plugin,
    summary: "The brightest or mean value through a thick slab, and a section straightened along a vessel, canal or drawn line.",
    group: "images",
    offer: offer(SLICES_MANIFEST.id),
  },
  {
    manifest: TOOLS_MANIFEST,
    guide: async () => (await import("./tools/guide.js")).GUIDE,
    load: async () => (await import("./tools/plugin.js")).plugin,
    summary: "Runs tools installed on your own computer (brain regions, skull stripping, trained networks) on an image and shows the result.",
    group: "images",
    offer: offer(TOOLS_MANIFEST.id),
  },
  {
    manifest: ANATOMICAL_RENDERING_MANIFEST,
    guide: async () => (await import("./anatomical-rendering/guide.js")).GUIDE,
    load: async () => (await import("./anatomical-rendering/plugin.js")).plugin,
    summary: "Path-traced pictures of an image: choose its look by its colours, cut and light it, then take the picture.",
    group: "images",
    offer: offer(ANATOMICAL_RENDERING_MANIFEST.id),
  },
  {
    manifest: REGISTRATION_MANIFEST,
    guide: async () => (await import("./registration/guide.js")).GUIDE,
    load: async () => (await import("./registration/plugin.js")).plugin,
    summary: "Aligns an image to another by their brightness, by hand or from landmarks, and compares them in the views.",
    group: "images",
    offer: offer(REGISTRATION_MANIFEST.id),
  },
  {
    manifest: TIME_SERIES_MANIFEST,
    guide: async () => (await import("./time-series/guide.js")).GUIDE,
    load: async () => (await import("./time-series/plugin.js")).plugin,
    summary: "Plots a voxel's values over time, plays through time, and maps the voxels that change alike.",
    group: "images",
    offer: offer(TIME_SERIES_MANIFEST.id),
  },
  {
    manifest: ORIENTATIONS_MANIFEST,
    guide: async () => (await import("./orientations/guide.js")).GUIDE,
    load: async () => (await import("./orientations/plugin.js")).plugin,
    summary: "Draws diffusion tensors, ODFs and peaks as glyphs over an image.",
    group: "images",
    offer: offer(ORIENTATIONS_MANIFEST.id),
  },
  {
    manifest: COLLECTIONS_MANIFEST,
    guide: async () => (await import("./collections/guide.js")).GUIDE,
    load: async () => (await import("./collections/plugin.js")).plugin,
    summary: "Keeps images together with where each lies, in one file.",
    group: "images",
    offer: offer(COLLECTIONS_MANIFEST.id),
  },
  {
    manifest: DOWNLOAD_REGION_MANIFEST,
    guide: async () => (await import("./download-region/guide.js")).GUIDE,
    load: async () => (await import("./download-region/plugin.js")).plugin,
    summary: "Saves a piece of a large image, turned as a section is turned, at the voxel size you choose.",
    group: "images",
    offer: offer(DOWNLOAD_REGION_MANIFEST.id),
  },
  {
    manifest: SEGMENTATION_MANIFEST,
    guide: async () => (await import("./segmentation/guide.js")).GUIDE,
    load: async () => (await import("./segmentation/plugin.js")).plugin,
    // Label volumes drawn in the page are served the way local files are (see ./segmentation/store_format.ts).
    virtualFormats: () => [LABEL_STORE_FORMAT],
    summary: "Finds a whole organ, picks out a structure, or paints labels by hand.",
    group: "labels",
    offer: offer(SEGMENTATION_MANIFEST.id),
  },
  {
    manifest: ATLAS_MANIFEST,
    guide: async () => (await import("./atlas/guide.js")).GUIDE,
    load: async () => (await import("./atlas/plugin.js")).plugin,
    summary: "Names a label image's regions: finds the table that fits, lists them with left and right volumes, goes to them.",
    group: "labels",
    offer: offer(ATLAS_MANIFEST.id),
  },
  {
    manifest: DICOM_MANIFEST,
    guide: async () => (await import("./dicom/guide.js")).GUIDE,
    load: async () => (await import("./dicom/plugin.js")).plugin,
    summary: "Searches an archive of scans, opens a series from it, sends files back; and reads DICOM reports.",
    group: "data",
    offer: offer(DICOM_MANIFEST.id),
  },
  {
    manifest: OBJECT_TABLE_MANIFEST,
    guide: async () => (await import("./object-table/guide.js")).GUIDE,
    load: async () => (await import("./object-table/plugin.js")).plugin,
    summary: "A row for each object of a layer, or of your own table: find, sort, plot, go to one, show only some, colour by any column.",
    group: "labels",
    offer: offer(OBJECT_TABLE_MANIFEST.id),
  },
  {
    manifest: NETWORKS_MANIFEST,
    guide: async () => (await import("./networks/guide.js")).GUIDE,
    load: async () => (await import("./networks/plugin.js")).plugin,
    summary: "Lays out large networks by forces on the graphics card, in 2-D or 3-D; colours, sizes, finds, filters and saves them.",
    group: "vectors",
    offer: offer(NETWORKS_MANIFEST.id),
  },
  {
    manifest: CONNECTIONS_MANIFEST,
    guide: async () => (await import("./connections/guide.js")).GUIDE,
    load: async () => (await import("./connections/plugin.js")).plugin,
    summary: "How regions are connected, from streamlines, time courses or a file: a matrix, measures of the network, and balls and sticks in the 3-D view.",
    group: "vectors",
    offer: offer(CONNECTIONS_MANIFEST.id),
  },
  {
    manifest: COMPARE_LABELS_MANIFEST,
    guide: async () => (await import("./compare-labels/guide.js")).GUIDE,
    load: async () => (await import("./compare-labels/plugin.js")).plugin,
    summary: "Scores one segmentation against another, shows where they differ, and combines several people's labels into one.",
    group: "labels",
    offer: offer(COMPARE_LABELS_MANIFEST.id),
  },
  {
    manifest: ANNOTATIONS_MANIFEST,
    guide: async () => (await import("./annotations/guide.js")).GUIDE,
    load: async () => (await import("./annotations/plugin.js")).plugin,
    summary: "Draw points, lines, boxes and labels in the views; read their size and the image at them; name, group and list them.",
    group: "annotation",
    offer: offer(ANNOTATIONS_MANIFEST.id),
  },
];
