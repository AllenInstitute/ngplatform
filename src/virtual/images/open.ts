/** Opens an image file as its virtual store, by its name: TIFF, NumPy, MGH/MGZ, NRRD, MetaImage, MRtrix, AFNI, MINC, MRC, HDF5, DICOM or NIfTI. */
import { AFNI_FILE, afniRaster } from "./afni.js";
import { DICOM_FILE, openDicom } from "./dicom.js";
import { openHdfImage } from "./hdf_images.js";
import { HDF_FILE, HDF_PART } from "./hdf_names.js";
import { METAIMAGE_FILE, metaImageRaster } from "./metaimage.js";
import { MGH_FILE, openMgh } from "./mgh.js";
import { MIF_FILE, mifRaster } from "./mif.js";
import { MINC_FILE, mincRaster } from "./minc.js";
import { openNifti } from "./nifti.js";
import { NPY_FILE, openNpy } from "./npy.js";
import { MRC_FILE, mrcRaster } from "./mrc.js";
import { NRRD_FILE, nrrdRaster } from "./nrrd.js";
import { type Raster, rasterStore } from "./raster.js";
import { FilteredStore, parseFilterName } from "./filters.js";
import { SlideStore, slideOf } from "./slide.js";
import { AS_LABELS, LABEL_NAME, type VirtualStore } from "./store.js";
import { openTiff, TIFF_FILE } from "./tiff.js";
import { BadData } from "../../sdk/data_problems.js";
import { isWebPage } from "../../sdk/piece_bytes.js";
import { openVzip } from "../refkv/store.js";
import { WARP_FILE } from "../warp_field.js";
import { WarpStore } from "./warps.js";

export const VZIP_FILE = /\.vzip$/i;

/**
 * A filtered view of an image is a file named `<image's file name>~<filter>.vfilter`
 * holding the image's own bytes: opened as the image, filtered on the fly (filters.ts).
 */
export const FILTER_FILE = /^(.*)~([^~]+)\.vfilter$/;

/** Other programs' scans: each read as a `Raster` (raster.ts). */
const SCANS: [pattern: RegExp, read: (file: Blob & { name: string }, related: Record<string, File>) => Promise<Raster>][] = [
  [NRRD_FILE, nrrdRaster],
  [METAIMAGE_FILE, metaImageRaster],
  [MIF_FILE, mifRaster],
  [AFNI_FILE, afniRaster],
  [MINC_FILE, mincRaster],
  [MRC_FILE, mrcRaster],
];

export async function openImage(file: Blob & { name: string }, related: Record<string, File> = {}): Promise<VirtualStore & { name: string }> {
  // Labels by the user's word: the file's own bytes, its overview not kept (it would be taken for the image's).
  if (AS_LABELS.test(file.name)) {
    const own = Object.assign(file.slice(), { name: file.name.replace(AS_LABELS, "") });
    return HDF_FILE.test(own.name) || HDF_PART.test(own.name) ? openHdfImage(own, related, true) : openUnfiltered(own, related, true);
  }
  // A Zarr hierarchy in a refkv vzip archive, its references read from the files beside it.
  if (VZIP_FILE.test(file.name)) return openVzip(file, related);
  if (HDF_FILE.test(file.name) || HDF_PART.test(file.name)) return openHdfImage(file, related);
  if (DICOM_FILE.test(file.name)) return openDicom(file, related);
  if (WARP_FILE.test(file.name)) return WarpStore.open(file, file.name.replace(WARP_FILE, ""));
  const filtered = FILTER_FILE.exec(file.name);
  if (filtered !== null) {
    // A Blob, not a File: no date of its own, so nothing kept between visits under it.
    const source = await openImage(Object.assign(file.slice(), { name: filtered[1] }), related);
    return FilteredStore.open(source, parseFilterName(filtered[2]), `${source.name} (${filtered[2].split("-")[0]})`);
  }
  return openUnfiltered(file, related);
}

async function openUnfiltered(file: Blob & { name: string }, related: Record<string, File>, asked = false): Promise<VirtualStore & { name: string }> {
  const label = asked || LABEL_NAME.test(file.name);
  if (TIFF_FILE.test(file.name)) {
    const name = file.name.replace(/(\.ome)?\.\w+$/i, "");
    const slide = label ? undefined : await slideOf(file).catch((error: unknown) => {
      // (A file that ends too early: said in words when it is opened as a stack.)
      if (error instanceof RangeError) return undefined;
      throw error;
    });
    return slide === undefined ? openTiff(file, name, { label }) : new SlideStore(slide, name);
  }
  if (NPY_FILE.test(file.name)) return openNpy(file, file.name.replace(NPY_FILE, ""), { label });
  if (MGH_FILE.test(file.name)) return openMgh(file, file.name.replace(MGH_FILE, ""), { label });
  for (const [pattern, read] of SCANS) {
    if (!pattern.test(file.name)) continue;
    if (isWebPage(new Uint8Array(await file.slice(0, 540).arrayBuffer()))) throw new BadData({ code: "web-page", where: file.name });
    return rasterStore(await read(file, related), file.name.replace(pattern, ""), file, { label });
  }
  return openNifti(file, file.name.replace(/\.(nii(\.gz)?|hdr)$/i, ""), { label });
}
